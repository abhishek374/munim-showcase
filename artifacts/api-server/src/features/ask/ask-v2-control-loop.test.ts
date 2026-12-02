/**
 * Ask v2 control-loop fixes (3-Oct-2026, .agents/specs/munim-ask-v2-plan.md,
 * workstream C). Each one discarded or blocked a CORRECT result in the
 * PilotStore join bank (ask-workflow-diagnosis.md §1, J3 r1–r3):
 *   1. stale-error routing — a first attempt's rejected row left in `gathered`
 *      sent a successful replan to the agent (graph.ts routeExecute);
 *   2. the finish guard's ranking rule could not see a custom query's
 *      breakdown (finish-types.ts rankingProblems);
 *   3. the run_custom_query rejection cap was shared with the planner;
 *   4. an SQL-style orderBy direction was silently ignored — re-shaped now.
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
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return { ...real, ASK_DESIGN_REVIEW: false, ASK_AGENT_VERIFY: false, ASK_ROUTER: false, ASK_GATE_V2: false, ASK_AGENT_RECOVERY: true, ASK_ROLES: false };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricCall, type MetricResult } from "./metric-tool.js";
import { agentTurn, runTool, runToolCalls, type FunctionCall } from "./agent-engine.js";
import { checkFinishType, derivedBreakdownColumns } from "./finish-types.js";
import { normalizeDerivedQuery, type DerivedQuery } from "./derived-query.js";

const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mExec = vi.mocked(executeMetricCalls);
const mAgent = vi.mocked(agentTurn);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const derivedCall = (name: string, extra: Record<string, unknown> = {}): MetricCall => ({
  table: "derived",
  derived: { name, definition: "repeat rate by first-order product", query: { steps: [{ name: "s", from: "sales_line", ...extra }] } },
});

const plan = (calls: MetricCall[]): PlannerResult => ({
  intent: "question",
  tables: [],
  metrics: [],
  metricCalls: calls,
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  usage: usageOf("plan"),
});

const draft = (answer = "DIY Block Set Super Hero 3.79% (50 of 1,320) — repeat rate by first-order product, a custom formula."): AskResult => ({
  answer,
  confidence: "high",
  sourceFunction: "derived",
  grain: "product",
  supportingData: null,
  answerType: "table",
  chartType: null,
  tableData: null,
  chartData: null,
  working: { metricName: "derived", dateRange: "all history", filters: "none", joinPath: "n/a" },
  spec: { name: "x", shortDescription: "", grain: "product", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics: [] },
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

const d0 = derivedCall("first product repeat (d0)");
const d1 = derivedCall("first product repeat (d1)", { joins: [] });
const d0Rejected: MetricResult = { call: d0, status: "error", errorKind: "plan", reason: "joins[0]: select the column(s) the join brings in", label: "custom formula d0" };
const d1Ok: MetricResult = {
  call: d1,
  status: "ok",
  label: "[CUSTOM FORMULA — not a verified metric] first product repeat (d1): …",
  series: [
    { product_title: "DIY Block Set Super Hero", customers: 1320, repeaters: 50, repeat_rate_pct: 3.79 },
    { product_title: "Marine Life", customers: 956, repeaters: 61, repeat_rate_pct: 6.38 },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
  mDeep.mockResolvedValue({ extra: [] });
  mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan([]), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });
});

describe("1. stale-error routing (graph.ts routeExecute)", () => {
  it("a replan that succeeds answers — the first attempt's rejected row no longer hands it to the agent (J3 r3)", async () => {
    mPlan.mockResolvedValueOnce(plan([d0])).mockResolvedValueOnce(plan([d1]));
    mExec.mockResolvedValueOnce([d0Rejected]).mockResolvedValueOnce([d1Ok]);
    const result = await runAskGraph("Which first-order product turns customers into repeat buyers most often?");
    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.agent).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(1);
  });

  it("a replan that is ALSO rejected still goes to the agent (recovery unchanged)", async () => {
    const d1Rejected: MetricResult = { ...d0Rejected, call: d1, reason: "unknown column" };
    mPlan.mockResolvedValueOnce(plan([d0])).mockResolvedValueOnce(plan([d1]));
    mExec.mockResolvedValueOnce([d0Rejected]).mockResolvedValueOnce([d1Rejected]);
    const result = await runAskGraph("Which first-order product turns customers into repeat buyers most often?");
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(result.agent?.entry).toBe("recovery");
  });

  it("a first plan with no rejection answers on the first attempt", async () => {
    mPlan.mockResolvedValueOnce(plan([d1]));
    mExec.mockResolvedValueOnce([d1Ok]);
    await runAskGraph("Which first-order product turns customers into repeat buyers most often?");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).not.toHaveBeenCalled();
  });
});

describe("2. the finish guard sees a custom query's breakdown (finish-types.ts)", () => {
  const q = "Which first-order product turns customers into repeat buyers most often (minimum 30 customers)?";
  const contract = { items: ["repeat rate by first-order product"], outputShape: "table" as const, causal: false };

  it("a derived result grouped by product passes the ranking rule (was: 'the ledger has no breakdown')", () => {
    const check = checkFinishType({ question: q, contract, ledger: [d1Ok], covered: [{ item: contract.items[0]!, ids: [0] }], routeLabel: "ranking" });
    expect(check?.type).toBe("ranking");
    expect(check?.problems).toEqual([]);
  });

  it("J3's exact case: the agent's finish after the planner's correct derived result, no router label — accepted", () => {
    const j3 = "Which first-order product turns customers into repeat buyers most often (repeat rate by first product, minimum 30 customers)?";
    const c = { items: ["repeat rate by first-order product, minimum 30 customers"], outputShape: "table" as const, causal: false };
    // r3 had the router's "ranking" label; without one the code rules read a lookup. Both accept.
    for (const routeLabel of ["ranking", undefined]) {
      const check = checkFinishType({ question: j3, contract: c, ledger: [d0Rejected, d1Ok], covered: [{ item: c.items[0]!, ids: [1] }], ...(routeLabel ? { routeLabel } : {}) });
      expect(check?.problems).toEqual([]);
    }
  });

  it("a derived list grouped by an entity the noun guess did not name still counts (J20: 'per repeat customer')", () => {
    const byCode: MetricResult = { ...d1Ok, series: [{ code: "GG100", discount_per_repeat: 1229 }, { code: "DIY100", discount_per_repeat: 9400 }] };
    const check = checkFinishType({ question: "Which discount code costs us the most in discount per repeat customer it creates?", contract, ledger: [byCode], covered: [] });
    expect(check?.problems ?? []).toEqual([]);
  });

  it("a single-row or unlabelled derived result is not a breakdown — the rule still fires with nothing else", () => {
    const one: MetricResult = { ...d1Ok, series: [{ product_title: "x", repeat_rate_pct: 1 }] };
    expect(derivedBreakdownColumns(one)).toBeNull();
    const numbersOnly: MetricResult = { ...d1Ok, series: [{ a: 1 }, { a: 2 }] };
    expect(derivedBreakdownColumns(numbersOnly)).toBeNull();
    const check = checkFinishType({ question: q, contract, ledger: [one], covered: [], routeLabel: "ranking" });
    expect(check?.problems[0]).toMatch(/a ranking needs a breakdown/);
  });

  it("a top-N ask with a truncated derived list shorter than N is still a problem", () => {
    const short: MetricResult = { ...d1Ok, truncated: true, totalRows: 70 };
    const check = checkFinishType({ question: "Top 5 first-order products by repeat rate", contract, ledger: [short], covered: [] });
    expect(check?.problems.length).toBeGreaterThan(0);
  });

  it("a comparison composed as one derived row (both sides as columns) is two sides", () => {
    const cmp: MetricResult = { ...d1Ok, series: [{ aov_with: 1200, aov_without: 845, difference: 355 }] };
    const check = checkFinishType({ question: "How much bigger is an order with Socks and a DIY kit than one with Socks only, vs the previous month?", contract, ledger: [cmp], covered: [], routeLabel: "comparison" });
    expect(check?.problems).toEqual([]);
  });
});

describe("3. run_custom_query's rejection cap is the agent's own", () => {
  const ctx = (derivedRejections?: number) => ({
    question: "q",
    ledger: [d0Rejected, { ...d0Rejected, call: derivedCall("x2") }, { ...d0Rejected, call: derivedCall("x3") }],
    emit: () => undefined,
    ...(derivedRejections !== undefined ? { derivedRejections } : {}),
  });
  const args = { name: "first product repeat", definition: "repeat rate by first-order product", steps: [{ name: "s", from: "sales_line" }] };

  it("three planner rejections in the ledger no longer use up the agent's attempts", async () => {
    mExec.mockResolvedValueOnce([{ ...d1Ok, call: { table: "derived", derived: { ...args, query: { steps: args.steps } } } }]);
    const out = await runTool("run_custom_query", args, ctx(0));
    expect(out.ok).toBe(true);
    expect(mExec).toHaveBeenCalledTimes(1);
  });

  it("the agent's own count reaching the cap refuses", async () => {
    const out = await runTool("run_custom_query", args, ctx(3));
    expect(out.ok).toBe(false);
    expect(String(out.response["error"])).toMatch(/already rejected/);
    expect(mExec).not.toHaveBeenCalled();
  });

  it("without a count (older callers) the ledger is counted, as before", async () => {
    const out = await runTool("run_custom_query", args, ctx());
    expect(out.ok).toBe(false);
  });

  it("runToolCalls reports this step's rejected custom queries", async () => {
    mExec.mockResolvedValueOnce([{ ...d0Rejected, call: { table: "derived", derived: { ...args, query: { steps: args.steps } } } }]);
    const calls: FunctionCall[] = [{ name: "run_custom_query", args }];
    const run = await runToolCalls(calls, [], { ...ctx(0), stepBase: 0 });
    expect(run.derivedRejections).toBe(1);
  });
});

describe("4. orderBy direction is re-shaped, never ignored (derived-query.ts normalizeDerivedQuery)", () => {
  it("{column, direction: desc} → {column, desc: true}; 'col desc' → '-col'; window orderBy too", () => {
    const q: DerivedQuery = {
      steps: [
        {
          name: "s",
          from: "sales_line",
          orderBy: [{ column: "repeat_rate_pct", direction: "desc" }, "customers DESC", "-x", { column: "y", desc: false }],
          window: [{ name: "rn", fn: "ROW_NUMBER", partitionBy: ["customer_id"], orderBy: [{ column: "date", order: "asc" }] }],
        },
      ],
    };
    const n = normalizeDerivedQuery(q);
    expect(n.steps[0]!.orderBy).toEqual([{ column: "repeat_rate_pct", desc: true }, "-customers", "-x", { column: "y", desc: false }]);
    expect(n.steps[0]!.window![0]!.orderBy).toEqual([{ column: "date", desc: false }]);
    expect(q.steps[0]!.orderBy![0]).toEqual({ column: "repeat_rate_pct", direction: "desc" });
  });

  it("returns the same object when nothing needs re-shaping", () => {
    const q: DerivedQuery = { steps: [{ name: "s", from: "sales_line", orderBy: ["-a", { column: "b", desc: true }] }] };
    expect(normalizeDerivedQuery(q)).toBe(q);
  });
});

describe("5. the validator traces a figure to any numeric field of a gathered row (workstream A, J9)", () => {
  it("₹171.42 = the row's own difference_inr is grounded; a figure in no row still is not", async () => {
    const { validateAnswer } = await import("./answer-validator.js");
    const block = [
      "GATHERED REAL DATA",
      "[d1] order_lines.aov_with_category where category eq \"Socks\":",
      '  {"segment":"with Socks","orders":583,"avg_order_net_sales":683.57,"difference_inr":171.42}',
      '  {"segment":"without Socks","orders":9179,"avg_order_net_sales":512.15}',
    ].join("\n");
    const res = (answer: string) => ({ answer, supportingData: null, answerType: "prose", chartType: null, tableData: null, chartData: null }) as unknown as AskResult;
    expect(validateAnswer(res("Baskets with Socks are worth ₹171.42 more (₹683.57 vs ₹512.15)."), [block], [block])).toEqual([]);
    expect(validateAnswer(res("Baskets with Socks are worth ₹244.10 more."), [block], [block]).length).toBe(1);
  });
});
