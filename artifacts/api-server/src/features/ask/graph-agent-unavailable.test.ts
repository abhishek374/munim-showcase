/**
 * ASK_AGENT_ON_UNAVAILABLE (2-Oct-2026) — "try harder before giving up": a
 * workflow answer that marks a requested item not_available goes to the agent
 * loop once (entry "unavailable"), seeded with the items and the workflow's
 * reasons; two attempts in all. And the custom-formula disclosure finalize
 * adds when an answer used a derived query without saying it is not a
 * verified metric. Every IO step is mocked, as graph-agent-handoffs.test.ts.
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
const flags = vi.hoisted(() => ({ unavailable: true, gaps: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_AGENT_ON_UNAVAILABLE() {
      return flags.unavailable;
    },
    get ASK_AGENT_ON_GAPS() {
      return flags.gaps;
    },
    ASK_ROUTER: false,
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
  tables: ["order_lines"],
  metrics: [{ table: "order_lines", metricName: "category_sales" }],
  metricCalls: [{ table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { lastNDays: 90 } }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: ["average days between 1st and 2nd order", "by first-order category"],
  usage: usageOf("plan"),
  ...over,
});

const draft = (answer: string, coverage: AskResult["contract"] = undefined): AskResult => ({
  answer,
  confidence: "high",
  sourceFunction: "category_sales",
  grain: "category",
  supportingData: null,
  answerType: "prose",
  chartType: null,
  tableData: null,
  chartData: null,
  working: { metricName: "category_sales", dateRange: "Last 90 days", filters: "none", joinPath: "n/a" },
  spec: { name: "Sales", shortDescription: "", grain: "category", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics: [] },
  intent: "question",
  matchedRegistryId: null,
  matchedReportType: null,
  matchedReportName: null,
  multiEntity: false,
  entityDimension: null,
  entityCount: 0,
  subQuestions: [],
  followUps: [],
  ...(coverage ? { contract: coverage } : {}),
});

const UNAVAILABLE_DRAFT = () => draft("The days between a first and second order are not tracked in the semantic layer.", {
  items: ["average days between 1st and 2nd order", "by first-order category"],
  coverage: [
    { item: "average days between 1st and 2nd order", status: "not_available", reason: "inter-order latency is not tracked in the semantic layer" },
    { item: "by first-order category", status: "not_available", reason: "first-order category is not a metric" },
  ],
  source: "answer",
});
const COVERED_DRAFT = () => draft("DIY kit first buyers came back after 16.8 days on average.", {
  items: ["average days between 1st and 2nd order"],
  coverage: [{ item: "average days between 1st and 2nd order", status: "covered", evidence: "d1" }],
  source: "answer",
});

const landed: MetricResult = { call: plan().metricCalls[0]!, status: "ok", series: [{ category: "DIY kit", value: 1668000 }], label: "order_lines.category_sales by category (last 90d)" };
const derivedCall = {
  table: "derived",
  derived: {
    name: "days to second order",
    definition: "average days between a customer's 1st and 2nd order, by the category of the 1st",
    query: { steps: [{ name: "orders", from: "fact_order_line", groupBy: ["customer_id", "order_id"] }] },
  },
};
const derivedResult: MetricResult = {
  call: derivedCall,
  status: "ok",
  series: [{ first_category: "DIY kit", avg_days: 16.82, customers: 194 }],
  label: "[CUSTOM FORMULA — not a verified metric] days to second order: average days between a customer's 1st and 2nd order, by the category of the 1st",
  columns: [{ name: "avg_days", definition: "AVG(gap_days) per first_category over gaps" }],
};

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([landed]);
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
  mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.unavailable = true;
  flags.gaps = false;
});

const Q = "What is the average number of days between a customer's 1st and 2nd order, by the category of their first order?";

describe("ASK_AGENT_ON_UNAVAILABLE — a not-available answer gets one more attempt from the agent", () => {
  it("not_available items → one handoff (entry 'unavailable'), seeded with the items and reasons; the agent's answer is the last word", async () => {
    arm();
    mWrite.mockResolvedValueOnce({ result: UNAVAILABLE_DRAFT(), usage: usageOf("answer") }).mockImplementation(async () => ({ result: COVERED_DRAFT(), usage: usageOf("answer") }));
    const result = await runAskGraph(Q);

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).toHaveBeenCalledTimes(1);
    const seed = mAgent.mock.calls[0]![0].recovery!;
    expect(seed).toMatch(/^NOT AVAILABLE\? The workflow answered this question but marked part of it not available/);
    expect(seed).toContain("- average days between 1st and 2nd order — inter-order latency is not tracked in the semantic layer");
    expect(seed).toContain("THE CONTRACT the workflow wrote: average days between 1st and 2nd order; by first-order category");
    expect(seed).toContain("ALREADY GATHERED (reuse by evidence id; do not re-run):\n- e0: order_lines.category_sales by category (last 90d)");
    expect(seed).toContain("run_custom_query");
    expect(result.agent?.entry).toBe("unavailable");
    expect(result.trace?.find((t) => t.tool === "agent_handoff")).toMatchObject({ args: "unavailable", ok: true, engine: "graph" });
    expect(result.timing?.stages).toHaveProperty("unavailableHandoff");
    expect(result.answer).toBe(COVERED_DRAFT().answer);
    expect(mWrite).toHaveBeenCalledTimes(2);
  });

  it("hard cap: the agent's answer still not available → no second handoff; it ships with its honest reason (two attempts in all)", async () => {
    arm();
    mWrite.mockImplementation(async () => ({ result: UNAVAILABLE_DRAFT(), usage: usageOf("answer") }));
    const result = await runAskGraph(Q);
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(result.agent?.entry).toBe("unavailable");
    expect(result.answer).toContain("not tracked");
  });

  it("everything covered → no handoff", async () => {
    arm();
    mWrite.mockImplementation(async () => ({ result: COVERED_DRAFT(), usage: usageOf("answer") }));
    const result = await runAskGraph(Q);
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
  });

  it("a validator finding is revised first; the handoff reads the settled answer's coverage", async () => {
    arm();
    mReview.mockReturnValueOnce(['answer states "₹1.2L" which does not trace to any gathered metric result']).mockReturnValue([]);
    mWrite.mockResolvedValueOnce({ result: UNAVAILABLE_DRAFT(), usage: usageOf("answer") }).mockImplementation(async () => ({ result: COVERED_DRAFT(), usage: usageOf("answer") }));
    const result = await runAskGraph(Q);
    expect(mAgent).not.toHaveBeenCalled(); // the revision covered it
    expect(result.answer).toBe(COVERED_DRAFT().answer);
  });

  it("flag off → the not-available answer ships, as before", async () => {
    flags.unavailable = false;
    arm();
    mWrite.mockImplementation(async () => ({ result: UNAVAILABLE_DRAFT(), usage: usageOf("answer") }));
    const result = await runAskGraph(Q);
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.answer).toBe(UNAVAILABLE_DRAFT().answer);
  });

  it("never for a tile plan, never when the request chose the agent", async () => {
    arm();
    mWrite.mockImplementation(async () => ({ result: UNAVAILABLE_DRAFT(), usage: usageOf("answer") }));
    await runAskGraph("Make it a bar chart", { tilePlan: { sourceQuestion: Q, metricCalls: plan().metricCalls } });
    expect(mAgent).not.toHaveBeenCalled();
  });
});

describe("custom formula disclosure (finalize)", () => {
  it("an answer that used a derived result gets no tag — the working section says it (batch-2, 5-Oct-2026)", async () => {
    arm();
    mExec.mockResolvedValue([landed, derivedResult]);
    mWrite.mockResolvedValue({ result: draft("DIY kit first buyers came back after 16.82 days on average."), usage: usageOf("answer") });
    const result = await runAskGraph(Q);
    expect(result.answer).toContain("DIY kit first buyers came back after 16.82 days on average.");
    expect(result.answer).not.toContain("(custom formula)");
    expect(result.answer).not.toMatch(/proposed metric|verified metric/);
  });

  it("an answer that already says so is left alone; a turn without a derived result never gets the line", async () => {
    arm();
    mExec.mockResolvedValue([landed, derivedResult]);
    // batch-1 (5-Oct-2026): the "not a verified metric" label is the working section's, not the owner's
    const said = "Days to second order (a custom formula, not a verified metric — the average days between a customer's 1st and 2nd order, by the category of the 1st): 16.82 days.";
    mWrite.mockResolvedValue({ result: draft(said), usage: usageOf("answer") });
    expect((await runAskGraph(Q)).answer).toBe(
      "Days to second order (a custom formula — the average days between a customer's 1st and 2nd order, by the category of the 1st): 16.82 days.",
    );

    resetAskGraphForTests();
    arm();
    mWrite.mockResolvedValue({ result: draft("DIY kit led with ₹16.68L."), usage: usageOf("answer") });
    expect((await runAskGraph("Category sales last 90 days")).answer).toBe("DIY kit led with ₹16.68L.");
  });
});
