/**
 * ASK_AGENT_VERIFY in the graph — the finish guard's graph-side paths (a
 * rejected finish loops back to `agent`; finish sent beside calls is checked
 * on the merged ledger) and the validator re-entry (validate -.-> agentReentry
 * --> agent, once per turn). Every IO step is mocked, the agent's model turn
 * included (agentTurn), as graph-router.test.ts does.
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
// anomaly_check's v1 baseline (agent-engine → rca-engine) is the seam for the premise verdict.
vi.mock("./rca-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-engine.js")>();
  return { ...real, computeAnomalyCheck: vi.fn() };
});
vi.mock("./agent-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-engine.js")>();
  return { ...real, agentTurn: vi.fn() };
});
vi.mock("./router.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./router.js")>();
  return { ...real, classifyRoute: vi.fn() };
});
// The data edge the type rule resolves a named day against — no data service here.
vi.mock("./named-day.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./named-day.js")>();
  return { ...real, latestDataDay: vi.fn(async () => null) };
});
const flags = vi.hoisted(() => ({ verify: true, router: false, whyAgent: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_AGENT_VERIFY() {
      return flags.verify;
    },
    get ASK_ROUTER() {
      return flags.router;
    },
    get ASK_ROUTER_WHY_AGENT() {
      return flags.whyAgent;
    },
    ASK_DESIGN_REVIEW: false,
    ASK_AGENT_RECOVERY: false,
    ASK_GATE_V2: false,
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricCall } from "./metric-tool.js";
import { agentTurn, AGENT_REENTRY_TOOL_CALLS, AGENT_REENTRY_TURNS, type AgentTurnOutcome, type Content } from "./agent-engine.js";
import { classifyRoute } from "./router.js";
import { computeAnomalyCheck } from "./rca-engine.js";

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
  metricCalls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  ...over,
});

const draft = (answer = "Indiranagar led with ₹44.1L."): AskResult => ({
  answer,
  confidence: "high",
  sourceFunction: "net_sales",
  grain: "store",
  supportingData: null,
  answerType: "prose",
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

const UNTRACEABLE = 'answer states "₹9.9L" which does not trace to any gathered metric result or snapshot figure — replace it with a real gathered number';
const WORDING = 'tableData column "Sales": the 2 rows shown sum to 8,802,000, but the "Total" row states 8,900,000 — recompute';

/** The model's finish turn, as the loop's transcript holds it. */
const finishTurn: Content[] = [
  { role: "user", parts: [{ text: "QUESTION: q" }] },
  { role: "model", parts: [{ functionCall: { name: "finish", args: { intent: "question", coverage: [] } } }] },
];
const finished = (over: Partial<Extract<AgentTurnOutcome, { kind: "finish" }>> = {}): AgentTurnOutcome => ({
  kind: "finish",
  contents: finishTurn,
  plan: plan(),
  causal: false,
  stop: "finished",
  coverage: [],
  usage: usageOf("agent"),
  ...over,
});

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue({ ...plan(), usage: usageOf("plan") });
  mExec.mockImplementation(async (calls: MetricCall[]) => calls.map((call) => ({ call, status: "ok" as const, value: 4412000, label: `${call.table}.${call.metric}` })));
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
  mAgent.mockResolvedValue(finished());
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.verify = true;
  flags.router = false;
  flags.whyAgent = false;
});

const tools = (r: AskResult) => (r.trace ?? []).map((t) => t.tool);
const nodes = (r: AskResult) => r.usage?.calls.map((c) => c.node);
const lastTurnOf = (contents: Content[] | undefined) => contents?.[contents.length - 1];

describe("the validator re-entry (validate -.-> agentReentry --> agent)", () => {
  it("an untraceable figure on an agent turn re-enters the agent once — findings as a user message, a small budget — then answers afresh", async () => {
    arm();
    mReview.mockReturnValueOnce([UNTRACEABLE, WORDING]).mockReturnValue([]);
    const stages: string[] = [];
    const result = await runAskGraph("Net sales by store last week", { engine: "agent", onEvent: (s) => stages.push(s) });

    expect(mAgent).toHaveBeenCalledTimes(2);
    const second = mAgent.mock.calls[1]![0];
    // the outstanding finish is answered and the findings follow as text, in one user turn
    const reopened = lastTurnOf(second.contents)!;
    expect(reopened.role).toBe("user");
    expect(reopened.parts![0]!.functionResponse).toMatchObject({ name: "finish", response: { accepted: false } });
    const text = reopened.parts![1]!.text!;
    expect(text).toContain("ANSWER CHECK");
    expect(text).toContain("₹9.9L");
    expect(text).not.toContain("recompute"); // a wording finding is not a data finding
    expect(text).toContain("Fetch evidence for these, or mark them not available, then finish.");
    // the budget: at most 3 more turns
    expect(second.maxTurns).toBe(1 + AGENT_REENTRY_TURNS);
    expect(second.maxToolCalls).toBe(0 + AGENT_REENTRY_TOOL_CALLS);

    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toBeUndefined(); // a fresh answer, not a rewrite
    expect(nodes(result)).toEqual(["agent", "answer", "agent-reentry", "answer"]);
    expect(tools(result)).toContain("agent_reentry");
    expect(result.trace?.find((t) => t.tool === "agent_reentry")).toMatchObject({ ok: true, engine: "graph", args: "1 finding" });
    expect(result.agent?.verify).toEqual({ finishRejected: 0, reentered: expect.stringMatching(/^1 finding with no evidence behind it — answer states "₹9\.9L"/) });
    expect(result.timing?.stages).toHaveProperty("agentReentry");
    expect(result.iterations).toBeUndefined(); // the re-entered answer passed the first review
  });

  it("a second data finding after the re-entry goes down today's rewrite path — never a second re-entry", async () => {
    arm();
    mReview.mockReturnValue([UNTRACEABLE]);
    const result = await runAskGraph("Net sales by store last week", { engine: "agent" });

    expect(mAgent).toHaveBeenCalledTimes(2);
    expect(mWrite).toHaveBeenCalledTimes(3); // answer, the re-entered answer, one rewrite
    expect(mWrite.mock.calls[2]![0].revisionBlock).toBeDefined();
    expect(tools(result).filter((t) => t === "agent_reentry")).toHaveLength(1);
    expect(result.iterations?.passes).toBe(2);
    expect(result.agent?.verify?.reentered).toBeDefined();
  });

  it("a wording finding on an agent turn is an ordinary rewrite", async () => {
    arm();
    mReview.mockReturnValueOnce([WORDING]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week", { engine: "agent" });
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toBeDefined();
    expect(result.agent?.verify).toEqual({ finishRejected: 0 });
  });

  it("workflow (non-agent) turns are never affected: the same finding rewrites the answer", async () => {
    arm();
    mReview.mockReturnValueOnce([UNTRACEABLE]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week");

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toBeDefined();
    expect(result.agent).toBeUndefined();
    expect(tools(result)).not.toContain("agent_reentry");
    expect(result.timing?.stages).not.toHaveProperty("agentReentry");
  });

  it("any entry re-enters: a router-why turn (ASK_ROUTER_WHY_AGENT) goes back to the loop too", async () => {
    flags.router = true;
    flags.whyAgent = true;
    arm();
    mRoute.mockResolvedValue({ decision: { label: "why", reason: "asks for a cause", by: "llm" }, usage: usageOf("router") });
    mReview.mockReturnValueOnce([UNTRACEABLE]).mockReturnValue([]);
    const result = await runAskGraph("Why did Whitefield drop last week?");

    expect(mPlan).not.toHaveBeenCalled();
    expect(mAgent).toHaveBeenCalledTimes(2);
    expect(result.agent?.entry).toBe("router-why");
    expect(nodes(result)).toEqual(["router", "agent", "answer", "agent-reentry", "answer"]);
  });

  it("flag off → unchanged: the finding rewrites the answer, no re-entry, no verify on the result", async () => {
    flags.verify = false;
    arm();
    mReview.mockReturnValueOnce([UNTRACEABLE]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week", { engine: "agent" });

    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0]).not.toHaveProperty("finishRejected");
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toBeDefined();
    expect(result.agent).toBeDefined();
    expect(result.agent).not.toHaveProperty("verify");
    expect(tools(result)).not.toContain("agent_reentry");
    expect(nodes(result)).toEqual(["agent", "answer", "answer"]);
  });
});

describe("the finish guard in the graph", () => {
  it("a rejected finish loops back to the agent with a trace row, then the next finish answers", async () => {
    arm();
    mAgent
      .mockResolvedValueOnce({
        kind: "rejected",
        contents: finishTurn,
        check: { ok: false, failing: [{ item: "net sales", why: "cites e7, not in the evidence ledger" }], noInvestigation: false },
        usage: usageOf("agent"),
      })
      .mockResolvedValueOnce(finished());
    const result = await runAskGraph("Net sales by store last week", { engine: "agent" });

    expect(mAgent).toHaveBeenCalledTimes(2);
    expect(mAgent.mock.calls[1]![0].finishRejected).toBe(1);
    expect(mAgent.mock.calls[1]![0].turns).toBe(1); // the rejected finish spent its turn
    expect(result.trace?.find((t) => t.tool === "finish")).toMatchObject({ args: "rejected", ok: false, engine: "agent" });
    expect(result.trace?.find((t) => t.tool === "finish")?.note).toContain('"net sales" cites e7');
    expect(result.agent?.verify).toEqual({ finishRejected: 1 });
    expect(nodes(result)).toEqual(["agent", "agent", "answer"]);
  });

  it("a causal finish with no investigation is rejected with 'no investigation' on the trace; the second is accepted with the no-investigation line", async () => {
    arm();
    const causalTurn = (input: { contents?: Content[] }) => ({
      kind: "rejected" as const,
      contents: input.contents ?? finishTurn,
      check: { ok: false, failing: [], noInvestigation: true },
      usage: usageOf("agent"),
    });
    mAgent.mockImplementationOnce(async (input) => causalTurn(input)).mockResolvedValueOnce(finished({ causal: true }));
    const result = await runAskGraph("Why did net sales drop last week?", { engine: "agent" });
    expect(result.trace?.find((t) => t.tool === "finish")?.note).toContain("no investigation on a why-question");
    expect(result.agent?.verify).toEqual({ finishRejected: 1 });
  });

  it("an anomaly_check's premise verdict lands on state and reaches the next agent turn", async () => {
    arm();
    vi.mocked(computeAnomalyCheck).mockResolvedValue({ observed: 4412000, expected: 4500000, deviationPct: -2, typicalDeviationPct: 6, isAnomalous: false });
    mAgent
      .mockResolvedValueOnce({ kind: "tools", contents: finishTurn, calls: [{ name: "anomaly_check", args: { table: "v4_trading_day", metric: "net_sales", lastNDays: 7 } }], usage: usageOf("agent") })
      .mockResolvedValueOnce(finished());
    await runAskGraph("Why did net sales drop last week?", { engine: "agent" });
    expect(mAgent).toHaveBeenCalledTimes(2);
    expect(mAgent.mock.calls[1]![0].premise).toMatchObject({ verdict: "normal", metric: "v4_trading_day.net_sales" });
  });

  it("finish sent beside calls is checked on the merged ledger: rejected once (answered inside the tool-reply turn), then accepted with the item not established", async () => {
    arm();
    const contractArgs = { items: ["net sales last 7 days", "net sales the week before"], outputShape: "number", causal: false };
    const bad = {
      intent: "question",
      coverage: [
        { item: "net sales last 7 days", status: "covered", evidence: "e0" },
        { item: "net sales the week before", status: "covered", evidence: "e5" },
      ],
    };
    const q: Content = { role: "user", parts: [{ text: "QUESTION: net sales last 7 days and net sales the week before" }] };
    const contractTurn: Content = { role: "model", parts: [{ functionCall: { name: "set_contract", args: contractArgs } }] };
    const metricTurn: Content = {
      role: "model",
      parts: [
        { functionCall: { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } } },
        { functionCall: { name: "finish", id: "f1", args: bad } },
      ],
    };
    mAgent
      .mockResolvedValueOnce({ kind: "tools", contents: [q, contractTurn], calls: [{ name: "set_contract", args: contractArgs }], usage: usageOf("agent") })
      .mockImplementationOnce(async (input) => ({
        kind: "tools",
        contents: [...(input.contents ?? []), metricTurn],
        calls: [{ name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } }],
        pendingFinish: bad,
        usage: usageOf("agent"),
      }))
      .mockImplementationOnce(async (input) => ({
        kind: "tools",
        contents: [...(input.contents ?? []), { ...metricTurn, parts: [metricTurn.parts![1]!] }],
        calls: [],
        pendingFinish: bad,
        usage: usageOf("agent"),
      }));
    const result = await runAskGraph("net sales last 7 days and net sales the week before", { engine: "agent" });

    // agent(set_contract) → tools → agent(run_metric + finish) → tools → agent: pending finish REJECTED → agent (model turn) → tools → agent: pending finish accepted
    expect(mAgent).toHaveBeenCalledTimes(3);
    const afterReject = mAgent.mock.calls[2]![0];
    expect(afterReject.finishRejected).toBe(1);
    const replyTurn = lastTurnOf(afterReject.contents)!;
    expect(replyTurn.role).toBe("user");
    expect(replyTurn.parts!.map((p) => p.functionResponse?.name)).toEqual(["run_metric", "finish"]);
    expect(replyTurn.parts![1]!.functionResponse).toMatchObject({ id: "f1", response: { accepted: false } });

    const finishRows = (result.trace ?? []).filter((t) => t.tool === "finish");
    expect(finishRows.map((r) => r.args)).toEqual(["rejected", "accepted"]);
    expect(finishRows[0]!.note).toContain('"net sales the week before" cites e5');
    // The question type's rule (finish-types.ts): a comparison with only one
    // side in the ledger — one trace row per verdict, naming the type and why.
    const typeRows = (result.trace ?? []).filter((t) => t.tool === "finish_check");
    expect(typeRows.map((r) => r.args)).toEqual(["comparison rejected", "comparison accepted"]);
    expect(typeRows[0]).toMatchObject({ ok: false, engine: "agent" });
    // No router here (engine header): the type came from the code rules.
    expect(typeRows[0]!.note).toMatch(/^comparison · type from fallback \(comparison words\): a comparison needs both sides over the same window length; only one side has evidence/);
    expect(result.agent?.verify).toEqual({ finishRejected: 1 });
    expect(result.agent?.stop).toBe("finished");
    const answered = mWrite.mock.calls[0]![0].plan;
    expect(answered.subQuestions).toEqual([
      "net sales the week before — could not be established: no gathered result establishes it",
      expect.stringMatching(/^This comparison question's evidence is incomplete — a comparison needs both sides .*Say plainly what could not be established; do not present it as answered\.$/),
    ]);
    expect(result.contract?.coverage).toContainEqual({ item: "net sales the week before", status: "not_available", reason: "no gathered result establishes it" });
  });

  it("with the router on, the router's type decides the rule and the finish_check row says 'type from router' — over the question's comparison wording", async () => {
    flags.router = true;
    arm();
    // board_edit with a board in context hands the turn to the agent (entry "router").
    mRoute.mockResolvedValue({ decision: { label: "board_edit", reason: "add a tile", by: "llm" }, usage: usageOf("router") });
    const contractArgs = { items: ["net sales by store last 7 days"], outputShape: "table", causal: false };
    const fin = { intent: "question", coverage: [{ item: "net sales by store last 7 days", status: "covered", evidence: "e0" }] };
    const call = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } };
    const q: Content = { role: "user", parts: [{ text: "QUESTION: q" }] };
    const contractTurn: Content = { role: "model", parts: [{ functionCall: { name: "set_contract", args: contractArgs } }] };
    const metricTurn: Content = { role: "model", parts: [{ functionCall: { name: "run_metric", args: call } }, { functionCall: { name: "finish", id: "f1", args: fin } }] };
    mAgent
      .mockResolvedValueOnce({ kind: "tools", contents: [q, contractTurn], calls: [{ name: "set_contract", args: contractArgs }], usage: usageOf("agent") })
      .mockImplementationOnce(async (input) => ({ kind: "tools", contents: [...(input.contents ?? []), metricTurn], calls: [{ name: "run_metric", args: call }], pendingFinish: fin, usage: usageOf("agent") }))
      .mockImplementationOnce(async (input) => ({ kind: "tools", contents: [...(input.contents ?? []), { ...metricTurn, parts: [metricTurn.parts![1]!] }], calls: [], pendingFinish: fin, usage: usageOf("agent") }));
    const result = await runAskGraph("Add net sales by store vs last week to this board", { editTarget: { kind: "board", ref: "b1" } });

    expect(result.agent?.entry).toBe("router");
    const typeRows = (result.trace ?? []).filter((t) => t.tool === "finish_check");
    expect(typeRows.map((r) => r.args)).toEqual(["board_edit rejected", "board_edit accepted"]);
    expect(typeRows[0]!.note).toMatch(/^board_edit · type from router \(router label board_edit\): a board or pulse ask needs its proposal/);
    expect(result.trace?.find((t) => t.tool === "route")?.note).toBe("router · type board_edit: add a tile");
  });
});
