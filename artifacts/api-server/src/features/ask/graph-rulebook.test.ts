/**
 * ASK_RULEBOOK in the graph (graph.ts rulebookCheck / rulebookReplan): the
 * check runs after finalize; answer+planner's ONE replan executes only the
 * calls it adds, re-composes once, goes straight to finalize and is
 * re-checked once — never a second replan, never a loop. Every IO step is
 * mocked (planner, executor, answer, review, Jev, Gemini), as
 * graph-agent-handoffs.test.ts does.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return { ...real, loadContextStep: vi.fn(), buildContents: vi.fn(), writeAnswerStep: vi.fn(), reviewStep: vi.fn(), deepDiveStep: vi.fn() };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./jev-client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./jev-client.js")>();
  return { ...real, askJev: vi.fn(), jevUnavailableReason: () => null };
});
const flags = vi.hoisted(() => ({ rulebook: "answer+planner" as string }));
vi.mock("./rulebook-config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rulebook-config.js")>();
  return {
    ...real,
    get ASK_RULEBOOK() {
      return flags.rulebook;
    },
  };
});
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return { ...real, ASK_DESIGN_REVIEW: false, ASK_AGENT_VERIFY: false, ASK_ROUTER: false, ASK_GATE_V2: false, ASK_AGENT_ON_GAPS: false, ASK_AGENT_RECOVERY: false };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { askJev, type JevAnswer, type JevQuestion } from "./jev-client.js";
import { RULEBOOK } from "./rulebook-config.js";
import { ai } from "@workspace/integrations-gemini-ai";

const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mPlan = vi.mocked(planQuestion);
const mExec = vi.mocked(executeMetricCalls);
const mJev = vi.mocked(askJev);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });
const TOTAL = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 30 } };
const BY_PRODUCT = { table: "sales_sku_day", metric: "net_sales", dimension: ["product_title"], dateRange: { lastNDays: 30 } };

const plan = (calls: PlannerResult["metricCalls"]): PlannerResult => ({
  intent: "question",
  tables: ["v4_trading_day"],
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
const draft = (answer: string): AskResult =>
  ({
    answer,
    confidence: "high",
    sourceFunction: "net_sales",
    grain: "store",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "net_sales", dateRange: "Last 30 days", filters: "none", joinPath: "n/a" },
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
  }) as AskResult;

const total: MetricResult = { call: TOTAL, status: "ok", value: 1460000, label: "Net sales, last 30 days" };
const byProduct: MetricResult = { call: BY_PRODUCT, status: "ok", series: [{ product_title: "Super Hero", net_sales: 18200 }], label: "Net sales by product" };

/** Jev: every rule low, except those named — per call, from the list. */
function jevSays(...perCall: Record<string, number>[]) {
  let n = 0;
  mJev.mockImplementation(async (_state: unknown, questions: Record<string, JevQuestion>, node: string) => {
    const hits = perCall[Math.min(n++, perCall.length - 1)]!;
    const answers: Record<string, JevAnswer> = {};
    for (const k of Object.keys(questions)) answers[k] = k.endsWith("__where") ? { probabilities: { none: 0.9 } } : { noul: hits[k] ?? 0.05 };
    return { answers, ms: 300, usage: { ...usageOf(node), model: "jev-1.13.0" } };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.rulebook = "answer+planner";
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mReview.mockReturnValue([]);
});

const nodes = (r: AskResult) => r.usage?.calls.map((c) => c.node) ?? [];
const Q = "Which products are gaining sales this month?";

describe("ASK_RULEBOOK in the graph", () => {
  it("answer+planner: a non-answer gets ONE targeted replan that executes only the added call, re-composes once, and is re-checked once", async () => {
    mPlan.mockResolvedValueOnce(plan([TOTAL])).mockResolvedValueOnce(plan([TOTAL, BY_PRODUCT]));
    mExec.mockResolvedValueOnce([total]).mockResolvedValueOnce([byProduct]);
    mWrite
      .mockResolvedValueOnce({ result: draft("Net sales were ₹14.60L in the last 30 days."), usage: usageOf("answer") })
      .mockResolvedValueOnce({ result: draft("Super Hero is gaining most, at ₹18.2K."), usage: usageOf("revise") });
    jevSays({ non_answer: 0.9 }, {});
    const r = await runAskGraph(Q);

    expect(mPlan).toHaveBeenCalledTimes(2);
    // the replan was told what is missing
    expect(String(mPlan.mock.calls[1]![5])).toMatch(/missing: .*\[non_answer\]/);
    // only the added call ran the second time
    expect(mExec).toHaveBeenCalledTimes(2);
    expect(mExec.mock.calls[1]![0]).toHaveLength(1);
    expect((mExec.mock.calls[1]![0] as unknown[])[0]).toMatchObject({ table: "sales_sku_day" });
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mJev).toHaveBeenCalledTimes(2);
    expect(r.answer).toContain("Super Hero");
    expect(r.review?.rulebook).toMatchObject({ phase: "after-replan", outcome: "replan-kept" });
    expect(r.review?.rulebook?.first).toMatchObject({ outcome: "replan", decision: { kind: "replan" } });
    expect(nodes(r)).toEqual(expect.arrayContaining(["rulebook-check", "rulebook-replan", "rulebook-recheck"]));
  });

  it("the replanned answer still flagged → the pre-replan answer ships; no second replan, no revision", async () => {
    mPlan.mockResolvedValueOnce(plan([TOTAL])).mockResolvedValueOnce(plan([BY_PRODUCT]));
    mExec.mockResolvedValueOnce([total]).mockResolvedValueOnce([byProduct]);
    mWrite
      .mockResolvedValueOnce({ result: draft("Net sales were ₹14.60L in the last 30 days."), usage: usageOf("answer") })
      .mockResolvedValueOnce({ result: draft("Products moved."), usage: usageOf("revise") });
    jevSays({ non_answer: 0.9 }, { non_answer: 0.9 });
    const r = await runAskGraph(Q);
    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mJev).toHaveBeenCalledTimes(2);
    expect(r.answer).toContain("₹14.60L");
    expect(r.review?.rulebook).toMatchObject({ outcome: "replan-rejected" });
  });

  it("a replan that adds no new call: the pre-replan answer ships, nothing re-composed", async () => {
    mPlan.mockResolvedValue(plan([TOTAL]));
    mExec.mockResolvedValue([total]);
    mWrite.mockResolvedValue({ result: draft("Net sales were ₹14.60L in the last 30 days."), usage: usageOf("answer") });
    jevSays({ non_answer: 0.9 });
    const r = await runAskGraph(Q);
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mJev).toHaveBeenCalledTimes(1);
    expect(r.answer).toContain("₹14.60L");
    expect(r.review?.rulebook).toMatchObject({ outcome: "replan-rejected", replan: { why: "the replan added no new call" } });
  });

  it("shadow: one Jev call, the answer unchanged, no replan even when a planner rule fires", async () => {
    flags.rulebook = "shadow";
    mPlan.mockResolvedValue(plan([TOTAL]));
    mExec.mockResolvedValue([total]);
    mWrite.mockResolvedValue({ result: draft("Net sales were ₹14.60L in the last 30 days."), usage: usageOf("answer") });
    jevSays({ non_answer: 0.9 });
    const r = await runAskGraph(Q);
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mJev).toHaveBeenCalledTimes(1);
    expect(r.answer).toContain("₹14.60L");
    expect(r.review?.rulebook).toMatchObject({ mode: "shadow", outcome: "flagged", decision: { kind: "replan" } });
  });

  it("off: the node is not visited", async () => {
    flags.rulebook = "off";
    mPlan.mockResolvedValue(plan([TOTAL]));
    mExec.mockResolvedValue([total]);
    mWrite.mockResolvedValue({ result: draft("Net sales were ₹14.60L."), usage: usageOf("answer") });
    const r = await runAskGraph(Q);
    expect(mJev).not.toHaveBeenCalled();
    expect(r.review?.rulebook).toBeUndefined();
  });

  it("the rulebook has planner-route rules for the replan to act on", () => {
    expect(RULEBOOK.rules.filter((r) => r.route === "planner").map((r) => r.id).sort()).toEqual(["baseline_offsets", "comparison_mismatch", "non_answer", "period_without_comparison", "wrong_grain", "wrong_window"]);
  });

  it("answer: the revision call reads the thread before a follow-up, and the brand context (answer-context audit)", async () => {
    flags.rulebook = "answer";
    const gen = vi.mocked(ai.models.generateContent);
    gen.mockResolvedValue({ text: JSON.stringify({ edits: [] }) } as never);
    mPlan.mockResolvedValue(plan([TOTAL]));
    mExec.mockResolvedValue([total]);
    mWrite.mockResolvedValue({ result: draft("Net sales were ₹14.60L in the last 30 days."), usage: usageOf("answer") });
    jevSays({ answer_first: 0.9 }, { answer_first: 0.9 }, { answer_first: 0.9 });
    await runAskGraph("And the one before that?", {
      history: [
        { role: "user", text: "What were net sales in the last 30 days?" },
        { role: "munim", text: "Net sales were ₹14.60L in the last 30 days." },
      ],
    });
    const prompts = gen.mock.calls.map((c) => String((c[0] as { contents?: { parts?: { text?: string }[] }[] }).contents?.[0]?.parts?.[0]?.text ?? ""));
    const revision = prompts.find((p) => p.startsWith("You correct a store owner's analytics answer"));
    expect(revision).toBeDefined();
    expect(revision).toContain("CONVERSATION BEFORE THIS QUESTION");
    expect(revision).toContain("Owner: What were net sales in the last 30 days?");
    expect(revision).toContain("BRAND CONTEXT (what the check read");
    expect(revision).toContain("QUESTION: And the one before that?");
  });
});
