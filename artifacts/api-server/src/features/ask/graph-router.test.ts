/**
 * The router step in the graph (ASK_ROUTER, router.ts) — routing and state
 * with every IO step mocked, the router's LLM call included (classifyRoute).
 * Flag off is the pre-router graph; flag on: the parallel router node, the
 * two-key edit skip and its escape hatch (answer + validator, once), the
 * two-key agent handoff, and the why/comparison labels OR-ed in.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return { ...real, loadContextStep: vi.fn(), buildContents: vi.fn(), writeAnswerStep: vi.fn(), reviewStep: vi.fn(), deepDiveStep: vi.fn() };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
vi.mock("./rca-graph.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-graph.js")>();
  return { ...real, invokeRcaGraph: vi.fn() };
});
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./agent-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-engine.js")>();
  return { ...real, agentTurn: vi.fn() };
});
// The router's model call is the seam; the guard, the skip plan and the
// overturn helpers run for real.
vi.mock("./router.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./router.js")>();
  return { ...real, classifyRoute: vi.fn() };
});
const flags = vi.hoisted(() => ({ router: true, recovery: false, designReview: false, whyAgent: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_ROUTER() {
      return flags.router;
    },
    get ASK_AGENT_RECOVERY() {
      return flags.recovery;
    },
    get ASK_DESIGN_REVIEW() {
      return flags.designReview;
    },
    get ASK_ROUTER_WHY_AGENT() {
      return flags.whyAgent;
    },
    ASK_GATE_V2: false,
  };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { runAskGraph, resetAskGraphForTests, buildAskGraph } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { agentTurn } from "./agent-engine.js";
import { classifyRoute, type PreviousAnswer, type RouteDecision } from "./router.js";

const mGen = vi.mocked(ai.models.generateContent);
const mRoute = vi.mocked(classifyRoute);
const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mRca = vi.mocked(invokeRcaGraph);
const mExec = vi.mocked(executeMetricCalls);
const mAgent = vi.mocked(agentTurn);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const plan = (over: Partial<PlannerResult> = {}): PlannerResult => ({
  intent: "question",
  tables: ["v4_trading_day"],
  metrics: [{ table: "v4_trading_day", metricName: "net_sales" }],
  metricCalls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 30 } }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  usage: usageOf("plan"),
  ...over,
});

const draft = (answer = "Indiranagar led with ₹44.1L."): AskResult => ({
  answer,
  confidence: "high",
  sourceFunction: "net_sales",
  grain: "store",
  supportingData: null,
  answerType: "table",
  chartType: null,
  tableData: null,
  chartData: null,
  working: { metricName: "net_sales", dateRange: "Last 7 days", filters: "none", joinPath: "n/a" },
  spec: { name: "Sales", shortDescription: "", grain: "store", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics: [] },
  intent: "question",
  matchedRegistryId: null,
  matchedReportType: null,
  matchedReportName: null,
  multiEntity: false,
  entityDimension: null,
  entityCount: 0,
  subQuestions: [],
  followUps: [],
});

const prevCalls = [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }];
const previousAnswer: PreviousAnswer = {
  question: "Net sales by store for the last 7 days",
  lastMetricCalls: prevCalls,
  intent: "table",
  answerType: "table",
  tableData: [
    { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
    { Store: "Whitefield", "Net Sales (₹)": 4390000 },
  ],
  chartData: null,
};
const reused: MetricResult = { call: prevCalls[0]!, status: "ok", value: 8802000, label: "v4_trading_day.net_sales by store_id (last 7d)" };
const planned: MetricResult = { call: plan().metricCalls[0]!, status: "ok", value: 17900000, label: "v4_trading_day.net_sales by store_id (last 30d)" };
const UNTRACEABLE = 'answer states "₹9.9L" which does not trace to any gathered metric result or snapshot figure — replace it with a real gathered number';

const routed = (label: RouteDecision["label"], reason = "because") => {
  mRoute.mockResolvedValue({ decision: { label, reason, by: "llm" }, usage: usageOf("router") });
};

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockImplementation(async (calls) => (JSON.stringify(calls) === JSON.stringify(prevCalls) ? [reused] : [planned]));
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
  routed("lookup", "a number");
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.router = true;
  flags.recovery = false;
  flags.designReview = false;
  flags.whyAgent = false;
});

const tools = (r: AskResult) => (r.trace ?? []).map((t) => t.tool);
const nodes = (r: AskResult) => r.usage?.calls.map((c) => c.node);

describe("flag off — the pre-router graph", () => {
  it("builds exactly today's graph: no router nodes, loadContext is START's only edge", async () => {
    flags.router = false;
    const mermaid = (await buildAskGraph().compile().getGraphAsync({})).drawMermaid();
    expect(mermaid).toBe((await buildAskGraph({ router: false }).compile().getGraphAsync({})).drawMermaid());
    for (const n of ["router", "dispatch", "overturnSkip"]) expect(mermaid).not.toMatch(new RegExp(`\\b${n}\\(`));
    expect(mermaid).toContain("__start__ --> loadContext;");
    expect(mermaid).toContain("loadContext -.-> planQuestion;");

    const on = (await buildAskGraph({ router: true }).compile().getGraphAsync({})).drawMermaid();
    expect(on).toContain("__start__ --> router;");
    expect(on).toContain("loadContext --> dispatch;");
    expect(on).toContain("router --> dispatch;");
    expect(on).toContain("dispatch -.-> executeMetrics;");
    expect(on).toContain("answer -.-> overturnSkip;");
    expect(on).toContain("validate -.-> overturnSkip;");
    expect(on).toContain("overturnSkip --> planQuestion;");
  });

  it("routes an edit-shaped follow-up through the planner with no router call, no route on the result, no router trace", async () => {
    flags.router = false;
    arm();
    const stages: string[] = [];
    const result = await runAskGraph("Make it a bar chart instead.", { previousAnswer, onEvent: (s) => stages.push(s) });

    expect(mRoute).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(stages).toEqual(["planning", "planned", "executing", "answering", "review"]);
    expect(result.route).toBeUndefined();
    expect(tools(result)).toEqual(["run_metric"]);
    expect(nodes(result)).toEqual(["plan", "answer"]);
    expect(Object.keys(result.timing?.stages ?? {})).not.toContain("router");
  });
});

describe("the router node", () => {
  it("runs beside loadContext, records its label on the trace and its usage under node 'router', and changes nothing for a lookup", async () => {
    arm();
    const result = await runAskGraph("Net sales by store yesterday");

    expect(mRoute).toHaveBeenCalledWith("Net sales by store yesterday", undefined, undefined, undefined); // question, previous answer, options, attachments
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.route).toEqual({ label: "lookup", type: "lookup", reason: "a number", by: "llm", skippedPlanner: false });
    expect(result.trace?.[0]).toMatchObject({ tool: "route", args: "lookup", ok: true, note: "router · type lookup: a number" });
    expect(nodes(result)).toEqual(["router", "plan", "answer"]);
    expect(result.timing?.stages).toHaveProperty("router");
    expect(result.timing?.stages).toHaveProperty("dispatch");
  });

  it("a router error is the normal path (label unknown)", async () => {
    arm();
    mRoute.mockRejectedValue(new Error("boom"));
    const result = await runAskGraph("Make it a bar chart instead.", { previousAnswer });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.failed).toBeUndefined();
    expect(result.route).toMatchObject({ label: "unknown", by: "llm", skippedPlanner: false });
    expect(result.route?.reason).toMatch(/router failed: boom/);
    expect(result.route).not.toHaveProperty("type");
    expect(result.trace?.[0]).toMatchObject({ tool: "route", args: "unknown", ok: false });
    expect(result.trace?.[0]?.note).toMatch(/^router · type none: router failed: boom/);
  });

  it("ranking and trend (question types) change no routing; the route row and AskResult.route carry the type", async () => {
    for (const label of ["ranking", "trend"] as const) {
      vi.resetAllMocks();
      resetAskGraphForTests();
      arm();
      routed(label, "a shape");
      const result = await runAskGraph("Top 5 stores by net sales over the last 8 weeks");
      expect(mPlan).toHaveBeenCalledTimes(1);
      expect(mAgent).not.toHaveBeenCalled();
      expect(mRca).not.toHaveBeenCalled();
      expect(result.route).toEqual({ label, type: label, reason: "a shape", by: "llm", skippedPlanner: false });
      expect(result.trace?.[0]).toMatchObject({ tool: "route", args: label, note: `router · type ${label}: a shape` });
      expect(nodes(result)).toEqual(["router", "plan", "answer"]);
    }
  });

  it("a routing label carries no type (the finish check falls back to the code rules): 'type none' on the row, no route.type", async () => {
    arm();
    routed("needs_new_data", "names a campaign");
    const result = await runAskGraph("How did the Rakhi SMS campaign do?");
    expect(result.route).not.toHaveProperty("type");
    expect(result.trace?.[0]).toMatchObject({ tool: "route", args: "needs_new_data", note: "router · type none: names a campaign" });
  });

  it("pulse is logged only", async () => {
    arm();
    routed("pulse", "a delivered report");
    const result = await runAskGraph("Send me this every morning");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.route?.label).toBe("pulse");
    expect(result.route?.skippedPlanner).toBe(false);
  });

  describe("board_edit → the agent's propose_card (spec §8)", () => {
    const finishAgent = () =>
      mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan({ intent: "board" }), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });

    it("with a board in context: no planner, the agent runs, entered through the router", async () => {
      arm();
      finishAgent();
      routed("board_edit", "remove a tile");
      const result = await runAskGraph("Remove the stock tile", { destination: "board", editTarget: { kind: "board", ref: "wip" } });
      expect(mPlan).not.toHaveBeenCalled();
      expect(mAgent).toHaveBeenCalledTimes(1);
      expect(result.agent?.entry).toBe("router");
    });

    it("with a previous answer whose card was attachable", async () => {
      arm();
      finishAgent();
      routed("board_edit", "pin it");
      const result = await runAskGraph("Add this to my board", { previousAnswer: { ...previousAnswer, boardCardAttachable: true } });
      expect(mAgent).toHaveBeenCalledTimes(1);
      expect(result.agent?.entry).toBe("router");
    });

    it("the label alone never hands over: no board in context and no attachable card → the planner", async () => {
      arm();
      routed("board_edit", "pin it");
      await runAskGraph("Add this to my board", { previousAnswer });
      expect(mAgent).not.toHaveBeenCalled();
      expect(mPlan).toHaveBeenCalledTimes(1);
    });

    it("a tile turn is never routed by the model and never skipped: on the workflow engine the stored plan runs; with the agent header the agent runs", async () => {
      arm();
      const tilePlan = { sourceQuestion: "Net sales by store", metricCalls: prevCalls };
      const onWorkflow = await runAskGraph("Make it a bar chart instead.", { previousAnswer, tilePlan, editTarget: { kind: "tile", ref: "wip:c1" } });
      expect(mRoute).not.toHaveBeenCalled();
      expect(mAgent).not.toHaveBeenCalled();
      expect(onWorkflow.route?.skippedPlanner).toBe(false);

      vi.resetAllMocks();
      resetAskGraphForTests();
      arm();
      finishAgent();
      const onAgent = await runAskGraph("Make it a bar chart instead.", { engine: "agent", previousAnswer, tilePlan, editTarget: { kind: "tile", ref: "wip:c1" } });
      expect(mRoute).not.toHaveBeenCalled();
      expect(mAgent).toHaveBeenCalledTimes(1);
      expect(onAgent.agent?.entry).toBe("header");
      expect(onAgent.route?.skippedPlanner).toBe(false);
    });
  });
});

describe("the edit skip (edit_previous AND the code guard)", () => {
  it("both keys pass → no planner; the previous answer's calls re-execute; the answer gets the edit block and the previous table", async () => {
    arm();
    routed("edit_previous", "chart type only");
    const stages: string[] = [];
    const result = await runAskGraph("Make it a bar chart instead.", { previousAnswer, onEvent: (s) => stages.push(s) });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledWith(prevCalls, undefined, expect.any(Object));
    const input = mWrite.mock.calls[0]![0];
    expect(input.plan.metricCalls).toEqual(prevCalls);
    expect(input.plan.tables).toEqual(["v4_trading_day"]);
    expect(input.plan.intent).toBe("table");
    expect(input.opts.contextBlock).toContain("EDIT OF THE PREVIOUS ANSWER");
    expect(input.opts.contextBlock).toContain("Make it a bar chart instead.");
    expect(input.opts.contextBlock).toContain('"Store":"Indiranagar"');
    expect(result.route).toMatchObject({ label: "edit_previous", skippedPlanner: true });
    expect(result.route?.guard).toMatch(/^every term is covered/);
    expect(tools(result)).toEqual(["route", "skip_planner", "run_metric"]);
    expect(nodes(result)).toEqual(["router", "answer"]);
    expect(result.lastMetricCalls).toEqual(prevCalls); // a chain of edits keeps working
    expect(stages.slice(0, 3)).toEqual(["planning", "planned", "executing"]);
  });

  it("carries a board intent through, so design review still sees an attachable card", async () => {
    arm();
    routed("edit_previous");
    await runAskGraph("Show it as a table.", { previousAnswer: { ...previousAnswer, intent: "board" } });
    expect(mWrite.mock.calls[0]![0].plan.intent).toBe("board");
  });

  for (const [msg, why] of [
    ["Show that for last month.", /new window/],
    ["Only Koramangala.", /new store/],
    ["Units instead.", /new metric/],
  ] as const) {
    it(`edit_previous but the message brings something new ("${msg}") → the planner runs`, async () => {
      arm();
      routed("edit_previous");
      const result = await runAskGraph(msg, { previousAnswer });

      expect(mPlan).toHaveBeenCalledTimes(1);
      expect(mExec).toHaveBeenCalledWith(plan().metricCalls, undefined, expect.any(Object));
      expect(result.route).toMatchObject({ label: "edit_previous", skippedPlanner: false });
      expect(result.route?.guard).toMatch(why);
      expect(result.trace?.find((t) => t.tool === "skip_planner")).toMatchObject({ ok: false });
      expect(mWrite.mock.calls[0]![0].opts.contextBlock ?? "").not.toContain("EDIT OF THE PREVIOUS ANSWER");
    });
  }

  it("no previous answer with executed calls → the planner runs", async () => {
    arm();
    routed("edit_previous");
    const result = await runAskGraph("Make it a bar chart instead.");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.route?.guard).toBe("no previous answer with executed metric calls");
  });

  it("a tile turn never skips: the router is not consulted and the tile's stored plan runs", async () => {
    arm();
    routed("edit_previous");
    const tilePlan = { sourceQuestion: "Net sales by store", metricCalls: prevCalls };
    const result = await runAskGraph("Make it a bar chart instead.", { previousAnswer, tilePlan });

    expect(mRoute).not.toHaveBeenCalled();
    expect(mPlan).not.toHaveBeenCalled(); // the tile-edit branch, not the skip
    expect(result.route).toMatchObject({ label: "unknown", by: "off", skippedPlanner: false });
    expect(tools(result)).not.toContain("skip_planner");
  });
});

describe("the escape hatch — a wrong skip still reaches the planner, once", () => {
  it("the answer sets needsNewData → the draft is discarded, the planner runs once (usage 'replan'), the final answer uses the new data", async () => {
    arm();
    routed("edit_previous");
    mWrite
      .mockResolvedValueOnce({ result: draft("The gathered data does not hold last month."), usage: usageOf("answer"), needsNewData: { reason: "needs the previous period" } })
      .mockResolvedValueOnce({ result: draft("Indiranagar grew fastest (₹1.79Cr over 30 days)."), usage: usageOf("answer") });
    const result = await runAskGraph("Which store improved the most?", { previousAnswer });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mPlan.mock.calls[0]![5]).toMatch(/could not answer it \(answer: the answer asked for new data: needs the previous period\)/);
    expect(mReview).toHaveBeenCalledTimes(1); // the discarded draft is never validated
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].gathered).toContainEqual(planned);
    expect(mWrite.mock.calls[1]![0].opts.contextBlock ?? "").not.toContain("EDIT OF THE PREVIOUS ANSWER");
    expect(result.answer).toBe("Indiranagar grew fastest (₹1.79Cr over 30 days).");
    expect(result.route).toMatchObject({ skippedPlanner: false, skipOverturned: "answer" });
    expect(nodes(result)).toEqual(["router", "answer", "replan", "answer"]);
    expect(tools(result)).toContain("skip_overturned");
  });

  it("the validator flags an untraceable figure on a skipped turn → the planner, not an answer rewrite", async () => {
    arm();
    routed("edit_previous");
    mReview.mockReturnValueOnce([UNTRACEABLE]).mockReturnValue([]);
    const result = await runAskGraph("Rank them by growth.", { previousAnswer });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mPlan.mock.calls[0]![5]).toMatch(/validator: 1 finding with no source in the reused data/);
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toBeUndefined(); // a fresh answer, not a revise pass
    expect(result.route).toMatchObject({ skippedPlanner: false, skipOverturned: "validator" });
    expect(result.iterations).toBeUndefined();
    expect(nodes(result)).toEqual(["router", "answer", "replan", "answer"]);
  });

  it("residual untraceable figures after the revision pass also overturn the skip", async () => {
    arm();
    routed("edit_previous");
    mReview
      .mockReturnValueOnce(['tableData column "Sales": the 2 rows shown sum to 8,802,000, but the "Total" row states 8,900,000 — recompute'])
      .mockReturnValueOnce([UNTRACEABLE])
      .mockReturnValue([]);
    const result = await runAskGraph("Round to lakhs.", { previousAnswer });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(3); // answer, revise (wording), then the planned answer
    expect(result.route?.skipOverturned).toBe("validator");
  });

  it("a second overturn in the same turn is impossible", async () => {
    arm();
    routed("edit_previous");
    mWrite.mockResolvedValue({ result: draft("still missing"), usage: usageOf("answer"), needsNewData: { reason: "still missing" } });
    mReview.mockReturnValue([UNTRACEABLE]);
    const result = await runAskGraph("Which store improved the most?", { previousAnswer });

    expect(mPlan).toHaveBeenCalledTimes(1); // once, never twice
    expect(result.route?.skipOverturned).toBe("answer");
    expect(result.failed).toBeUndefined();
    expect(result.iterations?.passes).toBe(2); // the normal review gate took over after the replan
  });
});

describe("the two-key agent handoff (needs_new_data AND the first plan rejected)", () => {
  const rejected: MetricResult = {
    call: { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "campaign", op: "eq", value: "Rakhi SMS" }] },
    status: "error",
    reason: 'column "campaign" is not on v4_trading_day',
    label: "v4_trading_day.net_sales where campaign",
    errorKind: "plan",
  };

  it("goes straight to the agent (entry 'router'), no replan, seeded as a one-attempt recovery", async () => {
    flags.recovery = true;
    arm();
    routed("needs_new_data", "names a campaign");
    mExec.mockResolvedValue([rejected]);
    mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });
    const result = await runAskGraph("How did the Rakhi SMS campaign do?");

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0].recovery).toContain("RECOVERY. The planner tried this question once and the executor rejected its calls");
    expect(result.agent?.entry).toBe("router");
    expect(result.route?.agentEntry).toBe("router");
    expect(nodes(result)).toEqual(["router", "plan", "agent", "answer"]);
  });

  it("needs_new_data with a working plan answers normally", async () => {
    flags.recovery = true;
    arm();
    routed("needs_new_data");
    const result = await runAskGraph("How did the Rakhi SMS campaign do?");
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
    expect(result.route?.label).toBe("needs_new_data");
  });

  it("the label alone never hands over: an unlabelled first-plan rejection takes the bounded replan, then the existing recovery", async () => {
    flags.recovery = true;
    arm();
    routed("lookup");
    mExec.mockResolvedValue([rejected]);
    mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });
    const result = await runAskGraph("How did the Rakhi SMS campaign do?");

    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(result.agent?.entry).toBe("recovery");
    expect(mAgent.mock.calls[0]![0].recovery).toContain("tried this question twice");
  });
});

describe("why / comparison labels OR-ed into the causal and comparison decisions", () => {
  it("a 'why' label makes a heuristic-plain question causal (rca runs); a lookup label does not", async () => {
    arm();
    routed("why", "asks what is behind it");
    await runAskGraph("Tell me about Whitefield's sales this week");
    expect(mRca).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    resetAskGraphForTests();
    arm();
    await runAskGraph("Tell me about Whitefield's sales this week");
    expect(mRca).not.toHaveBeenCalled();
  });

  it("a 'comparison' label sends the answer to design review; without it the same question finalizes", async () => {
    flags.designReview = true;
    arm();
    mGen.mockResolvedValue({ text: '{"issues":[]}' } as never);
    routed("comparison", "two stores side by side");
    const withLabel = await runAskGraph("Koramangala and Indiranagar last weekend");
    expect(withLabel.timing?.stages).toHaveProperty("designReview");

    vi.clearAllMocks();
    resetAskGraphForTests();
    arm();
    mGen.mockResolvedValue({ text: '{"issues":[]}' } as never);
    const without = await runAskGraph("Koramangala and Indiranagar last weekend");
    expect(without.timing?.stages).not.toHaveProperty("designReview");
  });

  it("the new types are not why / comparison: a 'ranking' label neither makes the turn causal nor sends it to design review", async () => {
    flags.designReview = true;
    arm();
    mGen.mockResolvedValue({ text: '{"issues":[]}' } as never);
    routed("ranking", "top stores");
    const result = await runAskGraph("Koramangala and Indiranagar last weekend");
    expect(mRca).not.toHaveBeenCalled();
    expect(result.timing?.stages).not.toHaveProperty("designReview");
  });
});

describe("ASK_ROUTER_WHY_AGENT — a 'why' turn starts in the agent loop", () => {
  const finishes = () =>
    mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan({ intent: "rca" }), causal: true, stop: "finished", coverage: [], usage: usageOf("agent") });

  it("why + flag on → the agent from the start (entry 'router-why'): no planner, no workflow RCA, no recovery preamble", async () => {
    flags.whyAgent = true;
    arm();
    routed("why", "asks for a cause");
    finishes();
    const result = await runAskGraph("Why did Whitefield trade below baseline last week?");

    expect(mPlan).not.toHaveBeenCalled();
    expect(mRca).not.toHaveBeenCalled();
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0].recovery).toBeUndefined();
    expect(result.agent?.entry).toBe("router-why");
    expect(result.route?.agentEntry).toBe("router-why");
    expect(tools(result)).toContain("route_agent");
    expect(nodes(result)).not.toContain("plan");
  });

  it("flag off → the planner and the workflow RCA, as before", async () => {
    arm();
    routed("why", "asks for a cause");
    mPlan.mockResolvedValue(plan({ intent: "rca" }));
    const result = await runAskGraph("Why did Whitefield trade below baseline last week?");

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).not.toHaveBeenCalled();
    expect(mRca).toHaveBeenCalledTimes(1);
    expect(result.agent).toBeUndefined();
  });

  it("flag on, a lookup label → the planner", async () => {
    flags.whyAgent = true;
    arm();
    routed("lookup");
    const result = await runAskGraph("Net sales by store last week");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
  });

  it("flag on, a card with its investigation on record → the planner (the workflow returns the record)", async () => {
    flags.whyAgent = true;
    arm();
    routed("why", "asks for a cause");
    await runAskGraph("Why did it drop?", { investigationOnRecord: { outcome: "explained" } as never });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });
});
