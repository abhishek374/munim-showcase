/**
 * The agent takes over in more situations (15-Sep, hybrid: the workflow
 * first, the agent as fallback), each behind its own flag, default off:
 *   B. ASK_AGENT_ON_GAPS — after the one revise pass, requested items still
 *      without evidence hand the run to the agent, once.
 *   C. ASK_AGENT_ON_PUSHBACK — a router "pushback" turn with a previous
 *      answer goes to the agent, seeded with that answer.
 *   D. ASK_AGENT_RECOVERY_AFTER — 1: the first plan-level rejection goes to
 *      the agent, no replan; 2 (default): the replan first.
 * Every IO step is mocked, the agent's model turn included (agentTurn), as
 * graph-router.test.ts does.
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
vi.mock("./router.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./router.js")>();
  return { ...real, classifyRoute: vi.fn() };
});
const flags = vi.hoisted(() => ({ router: false, recovery: true, after: 2 as 1 | 2, pushback: false, gaps: false }));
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
    get ASK_AGENT_RECOVERY_AFTER() {
      return flags.after;
    },
    get ASK_AGENT_ON_PUSHBACK() {
      return flags.pushback;
    },
    get ASK_AGENT_ON_GAPS() {
      return flags.gaps;
    },
    ASK_DESIGN_REVIEW: false,
    ASK_AGENT_VERIFY: false,
    ASK_ROUTER_WHY_AGENT: false,
    ASK_GATE_V2: false,
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { agentTurn } from "./agent-engine.js";
import { classifyRoute, type PreviousAnswer, type RouteDecision } from "./router.js";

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
  usage: usageOf("plan"),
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

const landed: MetricResult = { call: plan().metricCalls[0]!, status: "ok", value: 8802000, label: "v4_trading_day.net_sales by store_id (last 7d)" };
const rejected: MetricResult = {
  call: { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "campaign", op: "eq", value: "Rakhi SMS" }] },
  status: "error",
  reason: 'column "campaign" is not on v4_trading_day',
  label: "v4_trading_day.net_sales where campaign",
  errorKind: "plan",
};

const routed = (label: RouteDecision["label"], reason = "because") => {
  mRoute.mockResolvedValue({ decision: { label, reason, by: "llm" }, usage: usageOf("router") });
};
const finishes = () => mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([landed]);
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
  routed("lookup", "a number");
  finishes();
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.router = false;
  flags.recovery = true;
  flags.after = 2;
  flags.pushback = false;
  flags.gaps = false;
});

const nodes = (r: AskResult) => r.usage?.calls.map((c) => c.node);
const tools = (r: AskResult) => (r.trace ?? []).map((t) => t.tool);

const previousAnswer: PreviousAnswer = {
  question: "Net sales by store for the last 7 days",
  lastMetricCalls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }],
  intent: "table",
  answerType: "table",
  tableData: [
    { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
    { Store: "Whitefield", "Net Sales (₹)": 4390000 },
  ],
  chartData: null,
  answer: "Indiranagar led with ₹44.1L.",
};

// ── B ──────────────────────────────────────────────────────────────────────────

const GAP = '[contract:evidence] contract item "Whitefield net sales, last 7 days" is marked covered by evidence "d4", but d4 is in this turn\'s gathered results — cite the result that actually computed it, or mark the item not_available';
const WORDING = 'tableData column "Sales": the 2 rows shown sum to 8,802,000, but the "Total" row states 8,900,000 — recompute';

describe("B. ASK_AGENT_ON_GAPS — requested items still without evidence after the revise pass go to the agent, once", () => {
  it("gaps remain after the revise pass → one agent handoff (entry 'gaps'), seeded with the ledger and the missing items; then answer → validate", async () => {
    flags.gaps = true;
    arm();
    mPlan.mockResolvedValue(plan({ contract: ["Whitefield net sales, last 7 days", "Rank of Whitefield"] }));
    // A fresh draft per answer pass, as the real answer step returns — the
    // workflow's pass-2 draft (with its iterations) is not the loop's answer.
    mWrite.mockImplementation(async () => ({ result: draft(), usage: usageOf("answer") }));
    mReview.mockReturnValueOnce([GAP]).mockReturnValueOnce([GAP]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week, and where did Whitefield rank?");

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).toHaveBeenCalledTimes(1);
    const seed = mAgent.mock.calls[0]![0].recovery!;
    expect(seed).toMatch(/^GAPS\. The workflow planned and answered this question/);
    expect(seed).toContain("THE CONTRACT the workflow wrote (what a complete answer contains): Whitefield net sales, last 7 days; Rank of Whitefield");
    expect(seed).toContain('contract item "Whitefield net sales, last 7 days"');
    expect(seed).toContain("ALREADY GATHERED (reuse by evidence id; do not re-run):\n- e0: v4_trading_day.net_sales by store_id (last 7d)");
    expect(seed).toContain("Fetch evidence for these, or mark them not available, then finish.");
    expect(result.agent?.entry).toBe("gaps");
    expect(result.trace?.find((t) => t.tool === "agent_handoff")).toMatchObject({ args: "gaps", ok: true, engine: "graph" });
    expect(result.timing?.stages).toHaveProperty("gapsHandoff");
    // answer, revise, then the loop's answer — which passed its first review
    expect(mWrite).toHaveBeenCalledTimes(3);
    expect(mWrite.mock.calls[2]![0].revisionBlock).toBeUndefined();
    expect(result.iterations).toBeUndefined();
  });

  it("hard cap: gaps still there after the agent's answer → no second handoff; the normal review gate ends it", async () => {
    flags.gaps = true;
    arm();
    mReview.mockReturnValue([GAP]);
    const result = await runAskGraph("Net sales by store last week");
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(result.agent?.entry).toBe("gaps");
    expect(result.iterations?.passes).toBe(2);
    expect(result.failed).toBeUndefined();
  });

  it("no gaps left after the revise pass → no handoff (the revision fixed it)", async () => {
    flags.gaps = true;
    arm();
    mReview.mockReturnValueOnce([GAP]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week");
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(2);
  });

  it("a wording-only residual finding is not a gap → no handoff", async () => {
    flags.gaps = true;
    arm();
    mReview.mockReturnValue([WORDING]);
    await runAskGraph("Net sales by store last week");
    expect(mAgent).not.toHaveBeenCalled();
  });

  it("only table-cell figures left (already cleared by pass 2) → no handoff (24-Nov-2026: 6 rounded cells cost an agent re-run)", async () => {
    flags.gaps = true;
    arm();
    const CELL = 'tableData row 41 "Net Sales (₹)" states "₹728" which does not trace to any gathered metric result or snapshot figure — replace it';
    const CARD_CELL = 'card 1 tableData row 2 "Sales" states "₹381" which does not trace to any gathered metric result or snapshot figure — replace it';
    mReview.mockReturnValue([CELL, CARD_CELL]);
    const result = await runAskGraph("Which of our top products drove the most net sales last month?");
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(2);
  });

  it("a prose figure still untraced beside cleared cells → the handoff still runs", async () => {
    flags.gaps = true;
    arm();
    const CELL = 'tableData row 41 "Net Sales (₹)" states "₹728" which does not trace to any gathered metric result or snapshot figure — replace it';
    const PROSE = 'answer states "₹4.2L" which does not trace to any gathered metric result or snapshot figure — replace it';
    mReview.mockReturnValueOnce([CELL, PROSE]).mockReturnValueOnce([CELL, PROSE]).mockReturnValue([]);
    await runAskGraph("Which of our top products drove the most net sales last month?");
    expect(mAgent).toHaveBeenCalledTimes(1);
  });

  it("flag off → the residual gap is logged and the answer ships, as before", async () => {
    arm();
    mReview.mockReturnValue([GAP]);
    const result = await runAskGraph("Net sales by store last week");
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.iterations?.residualFindings).toEqual([GAP]);
  });

  it("the agent's pass fails (a hung model, 18-Nov prod) → the checked workflow answer ships instead of a failed question", async () => {
    flags.gaps = true;
    arm();
    mWrite.mockImplementation(async () => ({ result: draft("Indiranagar led with ₹44.1L; visitors were not available."), usage: usageOf("answer") }));
    mReview.mockReturnValueOnce([GAP]).mockReturnValueOnce([GAP]).mockReturnValue([GAP]);
    mAgent.mockRejectedValue(new Error("gemini: gemini-3.6-flash call timeout — no response within 90 s"));
    const result = await runAskGraph("Net sales by store last week, and where did Whitefield rank?");
    expect(result.failed).toBeUndefined();
    expect(result.answer).toBe("Indiranagar led with ₹44.1L; visitors were not available.");
    // answer + revise only: the fallback does not write a third answer
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(result.trace?.find((t) => t.args === "gaps:fallback")).toMatchObject({ tool: "agent_handoff", ok: false });
    expect(result.iterations?.passes).toBe(2);
  });

  it("the loop finished but its answer call fails → the checked workflow answer ships", async () => {
    flags.gaps = true;
    arm();
    let n = 0;
    mWrite.mockImplementation(async () => {
      n += 1;
      if (n === 3) throw new Error("got status: 400 INVALID_ARGUMENT");
      return { result: draft(`pass ${n}`), usage: usageOf("answer") };
    });
    mReview.mockReturnValueOnce([GAP]).mockReturnValueOnce([GAP]).mockReturnValue([]);
    const result = await runAskGraph("Net sales by store last week, and where did Whitefield rank?");
    expect(result.failed).toBeUndefined();
    expect(result.answer).toBe("pass 2");
  });

  it("never for a tile plan", async () => {
    flags.gaps = true;
    arm();
    mReview.mockReturnValue([GAP]);
    await runAskGraph("Make it a bar chart", { tilePlan: { sourceQuestion: "Net sales by store", metricCalls: plan().metricCalls } });
    expect(mAgent).not.toHaveBeenCalled();
  });
});

// ── C ──────────────────────────────────────────────────────────────────────────

describe("C. ASK_AGENT_ON_PUSHBACK — a correction of the previous answer goes to the agent", () => {
  it("pushback label + a previous answer → the agent from the start (entry 'pushback'), seeded with that answer and the user's words; no planner", async () => {
    flags.router = true;
    flags.pushback = true;
    arm();
    routed("pushback", "says the number is wrong");
    const result = await runAskGraph("That number looks wrong — Whitefield did more than that.", { previousAnswer });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mAgent).toHaveBeenCalledTimes(1);
    const seed = mAgent.mock.calls[0]![0].recovery!;
    expect(seed).toMatch(/^PUSHBACK\. The user says the previous answer was wrong or incomplete\. Their words: "That number looks wrong — Whitefield did more than that\."/);
    expect(seed).toContain('Asked: "Net sales by store for the last 7 days"');
    expect(seed).toContain("Computed from: v4_trading_day.net_sales by store_id");
    expect(seed).toContain('"Store":"Whitefield"');
    expect(seed).toContain("NOT in the evidence ledger");
    expect(seed).not.toContain("RECOVERY.");
    expect(result.agent?.entry).toBe("pushback");
    expect(result.route).toMatchObject({ label: "pushback", agentEntry: "pushback", skippedPlanner: false });
    expect(tools(result)).toContain("route_agent");
    expect(result.trace?.find((t) => t.tool === "route_agent")).toMatchObject({ args: "pushback", ok: true });
    expect(nodes(result)).toEqual(["router", "agent", "answer"]);
  });

  it("pushback label with NO previous answer → the normal path (the planner)", async () => {
    flags.router = true;
    flags.pushback = true;
    arm();
    routed("pushback", "says it is wrong");
    const result = await runAskGraph("That's wrong.");
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.agent).toBeUndefined();
    expect(result.route?.label).toBe("pushback");
    expect(result.route?.agentEntry).toBeUndefined();
    // the declined handoff is traced, never silent (live dev test 15-Sep)
    expect(result.trace?.find((t) => t.tool === "route_agent")).toMatchObject({
      args: "pushback",
      ok: false,
      note: expect.stringMatching(/^pushback: no previous answer with executed calls/),
    });
  });

  it("pushback after a FAILED turn: the answered turn before it is the previous answer (the route's previousAnsweredTurn), and the agent takes over", async () => {
    flags.router = true;
    flags.pushback = true;
    arm();
    routed("pushback", "user says the previous answer was wrong");
    const result = await runAskGraph("That's not what I asked. I wanted units sold by store, not sales.", { previousAnswer });
    expect(result.agent?.entry).toBe("pushback");
    expect(mAgent.mock.calls[0]![0].recovery).toContain('Asked: "Net sales by store for the last 7 days"');
    expect(result.trace?.find((t) => t.tool === "route_agent")).toMatchObject({ ok: true });
  });

  it("flag off → a pushback label (were one returned) is logged only; the planner runs", async () => {
    flags.router = true;
    arm();
    routed("pushback", "says it is wrong");
    const result = await runAskGraph("That's wrong.", { previousAnswer });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.agent).toBeUndefined();
    expect(tools(result)).not.toContain("route_agent"); // flag off: nothing to decline
  });

  it("an attachment or the agent header never takes the pushback route", async () => {
    flags.router = true;
    flags.pushback = true;
    arm();
    routed("pushback");
    await runAskGraph("That's wrong, see the sheet.", { previousAnswer, attachments: [{ path: "x", name: "a.csv", mimeType: "text/csv", size: 1 }] as never });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });
});

// ── D ──────────────────────────────────────────────────────────────────────────

describe("D. ASK_AGENT_RECOVERY_AFTER", () => {
  it("1 → the first plan-level rejection goes straight to the agent (entry 'recovery', a one-attempt seed), no replan", async () => {
    flags.after = 1;
    arm();
    mExec.mockResolvedValue([rejected]);
    const stages: { stage: string; detail?: string }[] = [];
    const result = await runAskGraph("How did the Rakhi SMS campaign do?", { onEvent: (stage, detail) => stages.push({ stage, detail }) });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0].recovery).toContain("RECOVERY. The planner tried this question once and the executor rejected its calls");
    expect(result.agent?.entry).toBe("recovery");
    expect(nodes(result)).toEqual(["plan", "agent", "answer"]);
    expect(stages.find((s) => s.stage === "agent")?.detail).toMatch(/rejected — the agent takes over/);
  });

  it("2 (the default) → the bounded replan first, then the agent on the second rejection", async () => {
    arm();
    mExec.mockResolvedValue([rejected]);
    const result = await runAskGraph("How did the Rakhi SMS campaign do?");

    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0].recovery).toContain("tried this question twice");
    expect(result.agent?.entry).toBe("recovery");
    expect(nodes(result)).toEqual(["plan", "replan", "agent", "answer"]);
  });

  it("1 with a working plan answers normally; 1 with recovery off takes the replan and never the agent", async () => {
    flags.after = 1;
    arm();
    const ok = await runAskGraph("Net sales by store last week");
    expect(mAgent).not.toHaveBeenCalled();
    expect(ok.agent).toBeUndefined();

    vi.resetAllMocks();
    resetAskGraphForTests();
    flags.recovery = false;
    arm();
    mExec.mockResolvedValue([rejected]);
    await runAskGraph("How did the Rakhi SMS campaign do?");
    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(mAgent).not.toHaveBeenCalled();
  });

  it("1 never hands a tile plan to the agent (the stored plan's rejection re-plans, as before)", async () => {
    flags.after = 1;
    arm();
    mExec.mockResolvedValue([rejected]);
    await runAskGraph("Make it a bar chart", { tilePlan: { sourceQuestion: "Net sales by store", metricCalls: [rejected.call] } });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1); // the stored plan ran first, then one real planner attempt
  });
});
