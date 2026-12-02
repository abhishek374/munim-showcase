/**
 * Ask v2 roles in the graph (ASK_ROLES, .agents/specs/munim-ask-v2-plan.md §2b):
 * the router's reading routes a near / none fit to the metric composer, an
 * exact fit to the (shorter) planner, a minor edit of the previous custom
 * formula straight to the executor, and a planner that finds no registered
 * metric (needsComposer) to the composer. Every IO step is mocked, the
 * router's call and the composer's loop included.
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
vi.mock("./composer.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./composer.js")>();
  return { ...real, runComposer: vi.fn() };
});
vi.mock("./follow-up.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./follow-up.js")>();
  return { ...real, checkPreviousData: vi.fn() };
});
const flags = vi.hoisted(() => ({ roles: true }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    ASK_ROUTER: true,
    get ASK_ROLES() {
      return flags.roles;
    },
    ASK_DESIGN_REVIEW: false,
    ASK_AGENT_VERIFY: false,
    ASK_GATE_V2: false,
    ASK_ROUTER_WHY_AGENT: false,
    ASK_AGENT_ON_UNAVAILABLE: true,
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricCall, type MetricResult } from "./metric-tool.js";
import { agentTurn } from "./agent-engine.js";
import { classifyRoute, type PreviousAnswer, type RouteDecision } from "./router.js";
import { runComposer, type ComposeOutcome } from "./composer.js";
import type { RolesReading } from "./router-roles.js";
import { checkPreviousData } from "./follow-up.js";
import { invokeRcaGraph } from "./rca-graph.js";

const mRoute = vi.mocked(classifyRoute);
const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mExec = vi.mocked(executeMetricCalls);
const mAgent = vi.mocked(agentTurn);
const mCompose = vi.mocked(runComposer);
const mCheck = vi.mocked(checkPreviousData);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const reading = (over: Partial<RolesReading> = {}): RolesReading => ({
  fit: "none",
  candidates: [],
  window: "all history",
  windowStated: false,
  grain: "first-order product",
  measure: "repeat customers ÷ customers whose first order had the product",
  driver: "none",
  difficulty: "hard",
  ...over,
});

const routed = (r: RolesReading | undefined, label: RouteDecision["label"] = "ranking") =>
  mRoute.mockResolvedValue({ decision: { label, reason: "because", by: "llm", ...(r ? { roles: r } : {}) }, usage: usageOf("router") });

const derived = (name: string, steps: Record<string, unknown>[] = [{ name: "s", from: "sales_line" }]): MetricCall => ({
  table: "derived",
  derived: { name, definition: "repeat rate by first-order product", query: { steps: steps as never } },
});
const okDerived: MetricResult = {
  call: derived("first product repeat"),
  status: "ok",
  label: "[CUSTOM FORMULA — not a verified metric] first product repeat: …",
  series: [
    { product_title: "Marine Life", customers: 956, repeaters: 61, repeat_rate_pct: 6.38 },
    { product_title: "DIY Block Set Super Hero", customers: 1333, repeaters: 50, repeat_rate_pct: 3.75 },
  ],
};

const composed = (over: Partial<ComposeOutcome> = {}): ComposeOutcome => ({
  status: "composed",
  results: [okDerived],
  mode: "create",
  basedOn: "customer_facts.repeat_rate",
  definition: "repeat rate by the products in the customer's first order",
  contract: ["repeat rate by first-order product", "customers per product"],
  reason: "composed (create, 1 result)",
  stop: "finished",
  usage: [usageOf("composer")],
  trace: [{ step: 1, tool: "run_custom_query", args: "x", ms: 1, ok: true, evidence: "c0", engine: "composer" }],
  rejections: 0,
  turns: 3,
  toolCalls: 4,
  ...over,
});

const plan = (over: Partial<PlannerResult> = {}): PlannerResult => ({
  intent: "question",
  tables: ["customer_facts"],
  metrics: [],
  metricCalls: [{ table: "customer_facts", metric: "repeat_rate", dimension: ["first_order_category"] }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  usage: usageOf("plan"),
  ...over,
});

const draft = (): AskResult =>
  ({
    answer: "Marine Life leads at 6.4% (61 of 956) — repeat rate by first-order product, a custom formula.",
    confidence: "high",
    sourceFunction: "derived",
    grain: "product",
    supportingData: null,
    answerType: "table",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "x", dateRange: "all", filters: "none", joinPath: "n/a" },
    spec: { name: "x", shortDescription: "", grain: "x", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics: [] },
    intent: "question",
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
  }) as AskResult;

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.roles = true;
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
  mDeep.mockResolvedValue({ extra: [] });
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([{ call: plan().metricCalls[0]!, status: "ok", label: "repeat rate by category", series: [{ first_order_category: "a", value: 1 }, { first_order_category: "b", value: 2 }] }]);
  mAgent.mockResolvedValue({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: usageOf("agent") });
  mCompose.mockResolvedValue(composed());
  mCheck.mockResolvedValue({ notes: ["DATA CHECK: v4_trading_day has rows from 2026-01-01 to 2026-10-01 (the latest day on record); no day inside that span is missing."], trace: [] });
});

const nodes = (r: AskResult) => r.usage?.calls.map((c) => c.node);
const tools = (r: AskResult) => (r.trace ?? []).map((t) => t.tool);
const Q = "Which first-order product turns customers into repeat buyers most often?";

describe("near / none fit → the metric composer", () => {
  it("fit none: the composer answers; no planner call; router + composer + answer are the LLM calls", async () => {
    routed(reading({ fit: "none" }));
    const result = await runAskGraph(Q);
    expect(mCompose).toHaveBeenCalledTimes(1);
    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    expect(nodes(result)).toEqual(["router", "composer", "answer"]);
    expect(tools(result)).toContain("compose");
    expect(result.route?.composer).toMatchObject({ status: "composed", mode: "create", basedOn: "customer_facts.repeat_rate" });
    expect(result.route?.roles?.fit).toBe("none");
    // The answer step reads the composed evidence and the reading.
    const answered = mWrite.mock.calls[0]![0];
    expect(JSON.stringify(answered)).toContain("first product repeat");
  });

  it("a near fit on a CHANGE driver (J17) goes to the planner, not the composer", async () => {
    routed(reading({ fit: "near", driver: "change", driverMeasure: "delta" }), "comparison");
    await runAskGraph("How did September sales compare with August, and which products drove the returning part?");
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });

  it("the composer gets the router's reading and the model its difficulty picks", async () => {
    routed(reading({ fit: "none", differs: "category, not product", difficulty: "hard" }));
    await runAskGraph(Q);
    const input = mCompose.mock.calls[0]![0];
    expect(input.reading?.fit).toBe("none");
    expect(input.note).toContain("category, not product");
    expect(typeof input.model).toBe("string");
  });

  it("Ask determinism: a near fit is the planner's (the composer goes first only on fit none)", async () => {
    routed(reading({ fit: "near", differs: "category, not product", difficulty: "hard" }));
    const result = await runAskGraph(Q);
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect((result.trace ?? []).find((t) => t.tool === "engine_choice")?.args).toBe("planner");
  });

  it("a composed turn is not handed to the agent for a not-available item (the composer already tried)", async () => {
    routed(reading({ fit: "none" }));
    mCompose.mockResolvedValue(composed({ notAvailable: "payment method is not captured" }));
    const d = draft();
    d.contract = { items: ["payment method"], coverage: [{ item: "payment method", status: "not_available", reason: "not captured" }], source: "answer" };
    mWrite.mockResolvedValue({ result: d, usage: usageOf("answer") });
    await runAskGraph(Q);
    expect(mAgent).not.toHaveBeenCalled();
  });

  it("a failed compose hands the turn to the planner with the reason as retry context", async () => {
    routed(reading({ fit: "none" }));
    mCompose.mockResolvedValue(composed({ status: "failed", results: [], reason: "3 custom queries rejected" }));
    const result = await runAskGraph(Q);
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mPlan.mock.calls[0]![5]).toContain("3 custom queries rejected");
    expect(result.route?.composer?.status).toBe("failed");
  });

  it("a why-question about a CHANGE stays with the RCA path even on a none fit", async () => {
    routed(reading({ fit: "none", driver: "change", driverMeasure: "delta" }), "why");
    await runAskGraph("Why did repeat rate drop last month?");
    expect(mCompose).not.toHaveBeenCalled();
  });

  it("Ask determinism: a 'why' label on a LEVEL question (J18) is the planner's, never the composer's first", async () => {
    routed(reading({ fit: "none", driver: "level" }), "why");
    await runAskGraph("Which product categories lose customers after the first order, and what should we do?");
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });

  it("Ask determinism: J17 ('Our September sales grew…') takes the planner whatever driver the router read", async () => {
    const J17 = "Our September sales grew; how much came from new customers versus returning ones, and which products drove the returning part?";
    for (const driver of ["change", "level", "none"] as const) {
      for (const fit of ["near", "none"] as const) {
        mCompose.mockClear();
        mPlan.mockClear();
        resetAskGraphForTests();
        routed(reading({ fit, driver, window: "September", grain: "customer type and product", measure: "net sales" }), "why");
        await runAskGraph(J17);
        expect(mCompose, `driver ${driver}, fit ${fit}`).not.toHaveBeenCalled();
        expect(mPlan, `driver ${driver}, fit ${fit}`).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("an exact fit labelled 'why' with a level reading plans without the anomaly gate / RCA", async () => {
    routed(reading({ fit: "exact", candidates: [{ table: "customer_facts", metric: "repeat_rate" }], driver: "level" }), "why");
    const { invokeRcaGraph } = await import("./rca-graph.js");
    await runAskGraph("Which product categories lose customers after the first order?");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invokeRcaGraph)).not.toHaveBeenCalled();
  });
});

describe("exact fit → the planner, with the shorter prompt", () => {
  it("passes the reading and the retrieval to the planner as its roles block", async () => {
    routed(reading({ fit: "exact", candidates: [{ table: "customer_facts", metric: "repeat_rate" }], difficulty: "standard" }));
    const result = await runAskGraph("What is our repeat rate by first-order category?");
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    const roles = mPlan.mock.calls[0]![8];
    expect(roles?.block).toContain("READING OF THE QUESTION");
    expect(roles?.block).toContain("RETRIEVED FOR THIS QUESTION");
    expect(roles?.difficulty).toBe("standard");
    expect(nodes(result)).toEqual(["router", "plan", "answer"]);
  });

  it("the planner's needsComposer sends the turn to the composer", async () => {
    routed(reading({ fit: "exact", candidates: [{ table: "customer_facts", metric: "repeat_rate" }] }));
    mPlan.mockResolvedValue(plan({ metricCalls: [], needsComposer: "repeat rate by first-order PRODUCT is not registered" }));
    await runAskGraph(Q);
    expect(mCompose).toHaveBeenCalledTimes(1);
    expect(mCompose.mock.calls[0]![0].note).toContain("PRODUCT is not registered");
  });

  it("no reading (the router failed) → the legacy planner, no roles block", async () => {
    routed(undefined, "unknown");
    await runAskGraph(Q);
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan.mock.calls[0]![8]).toBeUndefined();
  });

  it("flag off → no composer and no roles block even with a reading", async () => {
    flags.roles = false;
    routed(reading({ fit: "none" }));
    await runAskGraph(Q);
    expect(mCompose).not.toHaveBeenCalled();
    expect(mPlan.mock.calls[0]![8]).toBeUndefined();
  });
});

describe("a minor edit of the previous custom formula runs straight from code", () => {
  const prevCall = derived("first product repeat", [{ name: "lines", from: "sales_line", dateRange: { lastNDays: 30 } }, { name: "out", from: "lines" }]);
  const previousAnswer: PreviousAnswer = { question: Q, lastMetricCalls: [prevCall], intent: "table", answerType: "table", tableData: null, chartData: null, answer: "…" };

  it("window edit → the edited call executes; no planner, no composer", async () => {
    routed(reading({ fit: "none", edit: { window: { lastNDays: 90 }, summary: "last 90 days" } }), "ranking");
    mExec.mockResolvedValue([{ ...okDerived }]);
    const result = await runAskGraph("Same for the last 90 days", { previousAnswer });
    expect(mPlan).not.toHaveBeenCalled();
    expect(mCompose).not.toHaveBeenCalled();
    const sent = mExec.mock.calls[0]![0][0]!;
    expect(sent.derived?.query.steps[0]!.dateRange).toEqual({ lastNDays: 90 });
    expect(sent.derived?.definition).toMatch(/\(edited: last 90 days\)$/);
    expect(tools(result)).toContain("spec_edit");
    expect(result.route?.composer?.status).toBe("edited");
  });

  it("an edit that cannot apply in place falls back to the composer", async () => {
    routed(reading({ fit: "none", edit: { removeFilters: ["utm_source"] } }), "ranking");
    const result = await runAskGraph("Drop the source filter", { previousAnswer });
    expect(mCompose).toHaveBeenCalledTimes(1);
    expect((result.trace ?? []).find((t) => t.tool === "spec_edit")?.ok).toBe(false);
  });
});


// ── Follow-ups go through the planner (4-Oct-2026, decision 4) ──────────────

describe("a follow-up of the previous answer goes to the planner with the previous spec", () => {
  const netCall: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 7 } };
  const prevNet: PreviousAnswer = {
    question: "net sales last week",
    lastMetricCalls: [netCall],
    answerType: "chart",
    chartData: [{ label: "2026-09-29", value: 40000 }, { label: "2026-09-30", value: 12000 }],
    tableData: null,
    answer: "Net sales last week were ₹2.1L.",
  };

  it("check ('is that right? why is Tuesday so low?'): planner, never the agent or an RCA; code checks the data", async () => {
    routed(reading({ fit: "exact", candidates: [{ table: "v4_trading_day", metric: "net_sales" }], followUp: "check", driver: "none", difficulty: "standard" }), "pushback");
    mPlan.mockResolvedValue(plan({ metricCalls: [netCall], intent: "rca", followUp: { kind: "check", action: "check" } }));
    mExec.mockResolvedValue([{ call: netCall, status: "ok", label: "net sales by date", series: [{ date: "2026-09-29", value: 40000 }, { date: "2026-09-30", value: 12000 }] }]);
    const result = await runAskGraph("is that right? why is Tuesday so low?", { previousAnswer: prevNet });
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mAgent).not.toHaveBeenCalled();
    const roles = mPlan.mock.calls[0]![8] as { block: string; followUpKind?: string };
    expect(roles.followUpKind).toBe("check");
    expect(roles.block).toContain('Previous question: "net sales last week"');
    expect(roles.block).toContain("2026-09-30=12000");
    expect(mCheck).toHaveBeenCalledTimes(1);
    expect(tools(result)).toContain("follow_up");
    // the planner's "rca" intent does not start an investigation on a check
    expect(vi.mocked(invokeRcaGraph)).not.toHaveBeenCalled();
    const answered = mWrite.mock.calls[0]![0] as { plan: PlannerResult };
    expect(answered.plan.followUp?.checks?.[0]).toMatch(/^DATA CHECK/);
  });

  it("recompose: the planner hands the formula to the composer with the previous formula", async () => {
    const prevDerived: PreviousAnswer = { question: Q, lastMetricCalls: [derived("first product repeat")], answerType: "table", tableData: null, chartData: null, answer: "…" };
    routed(reading({ fit: "none", followUp: "recompose" }), "lookup");
    mPlan.mockResolvedValue(plan({ metricCalls: [], needsComposer: "count repeat within 90 days, not lifetime", followUp: { kind: "recompose", action: "recompose" } }));
    mExec.mockResolvedValue([]);
    await runAskGraph("Use a 90-day repeat instead of lifetime", { previousAnswer: prevDerived });
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mCompose).toHaveBeenCalledTimes(1);
    expect(mCompose.mock.calls[0]![0].previousComposed?.derived?.name).toBe("first product repeat");
  });

  it("no previous answer → the label is ignored and the turn routes as before", async () => {
    routed(reading({ fit: "none", followUp: "check" }));
    await runAskGraph(Q);
    expect(mCompose).toHaveBeenCalledTimes(1);
    expect(mCheck).not.toHaveBeenCalled();
  });
});

describe("answer shaping in code: validate finds, finalize repairs (4-Oct conventions round)", () => {
  const j20: MetricResult = {
    call: derived("discount_per_repeat_customer"),
    status: "ok",
    label: "[CUSTOM FORMULA — not a verified metric] discount_per_repeat_customer",
    series: [
      { discount_code: "MUSKAAN100", acquired_customers_count: 1, repeat_customers_count: 1, cost_per_repeat_customer: 2298 },
      { discount_code: "GG100", acquired_customers_count: 324, repeat_customers_count: 28, cost_per_repeat_customer: 1041.6 },
      { discount_code: "August100", acquired_customers_count: 114, repeat_customers_count: 13, cost_per_repeat_customer: 795.3 },
    ],
  };
  const answerText = (r: AskResult) => r.answer ?? "";

  it("J20: a low-volume lead is repaired in code at finalize (no revision pass), recorded on the review", async () => {
    routed(reading({ fit: "none", grain: "discount code", measure: "discount ÷ repeat customers" }));
    mCompose.mockResolvedValue(composed({ results: [j20] }));
    const d = draft();
    d.answer = "MUSKAAN100 cost the most at ₹2,298 per repeat customer, followed by GG100 at ₹1,042. Definition: discount_per_repeat_customer is defined as repeat rate by first-order product.";
    mWrite.mockResolvedValue({ result: d, usage: usageOf("answer") });
    const result = await runAskGraph("Which discount code costs us the most in discount per repeat customer it creates?");
    // round 3 (cost): no revision pass — the lead is repaired in code and the finding recorded
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(result.review?.validatorFindings?.some((f) => f.startsWith("[low-volume lead]") && f.endsWith("(repaired in code)"))).toBe(true);
    expect(answerText(result).startsWith("GG100 leads among the rows with at least 5 acquired customers; MUSKAAN100 rests on 1 (low volume)")).toBe(true);
    // batch-2 (5-Oct-2026): no "(custom formula)" tag and no "verified metric" / "proposed metric" text
    expect(answerText(result)).toContain("(low volume).");
    expect(answerText(result)).not.toMatch(/custom formula|proposed metric|verified metric/);
  });

  it("J18: a breakdown by first-order category → 'Counted as' from the reading", async () => {
    routed(reading({ fit: "exact", candidates: [{ table: "customer_facts", metric: "repeat_rate" }], grain: "category", measure: "Repeat Rate (%)", difficulty: "standard" }));
    const result = await runAskGraph("Which product categories lose customers after the first order?");
    expect(answerText(result)).toContain("Counted as: Repeat Rate (%) per category — one category per customer");
    expect(mWrite).toHaveBeenCalledTimes(1); // a code line, not a revision
  });

  it("flag off → none of it", async () => {
    flags.roles = false;
    routed(reading({ fit: "exact", candidates: [{ table: "customer_facts", metric: "repeat_rate" }], grain: "category", measure: "Repeat Rate (%)" }));
    const result = await runAskGraph("Which product categories lose customers after the first order?");
    expect(answerText(result)).not.toContain("Counted as");
  });
});
