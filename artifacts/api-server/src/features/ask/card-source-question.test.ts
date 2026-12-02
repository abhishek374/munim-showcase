/**
 * A command turn's card is about the analytic question it acts on (live test
 * 15-Sep: "Add this to my board." became the tile's description and the
 * board-name placeholder, and "I have created a proposal…" became the chat
 * card's headline). finalizeStep's card question comes from graph.ts
 * cardSourceQuestion; the headline skips proposal narration. Every IO step is
 * mocked, as graph-router.test.ts does.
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
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./router.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./router.js")>();
  return { ...real, classifyRoute: vi.fn() };
});
const flags = vi.hoisted(() => ({ router: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_ROUTER() {
      return flags.router;
    },
    ASK_DESIGN_REVIEW: false,
    ASK_AGENT_RECOVERY: false,
    ASK_GATE_V2: false,
    ASK_WORKFLOW_PROPOSALS: false,
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, isProposalNarration } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricCall } from "./metric-tool.js";
import { classifyRoute, type PreviousAnswer } from "./router.js";

const mRoute = vi.mocked(classifyRoute);
const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mPlan = vi.mocked(planQuestion);
const mExec = vi.mocked(executeMetricCalls);

const week: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } };
const usageOf = (node: string) => ({ node, model: "m", promptTokens: 1, outputTokens: 1, thoughtTokens: 0, cachedTokens: 0, totalTokens: 2 });
const plan = (): PlannerResult => ({ intent: "table", tables: ["v4_trading_day"], metrics: [], metricCalls: [week], invalidRefs: [], closestMetrics: [], subQuestions: [], matchedRegistryId: null, matchReason: "", contract: [], usage: usageOf("plan") });

const tableAnswer = (answer = "Indiranagar led with ₹44.1L."): AskResult =>
  ({
    answer,
    confidence: "high",
    sourceFunction: "net_sales",
    grain: "store",
    supportingData: null,
    answerType: "table",
    chartType: null,
    tableData: [
      { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
      { Store: "Whitefield", "Net Sales (₹)": 4390000 },
    ],
    chartData: null,
    working: { metricName: "net_sales", dateRange: "Last 7 days", filters: "none", joinPath: "n/a" },
    spec: { name: "Net sales by store", shortDescription: "", grain: "store", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics: [] },
    intent: "table",
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
  }) as AskResult;

const previousAnswer: PreviousAnswer = {
  question: "Show net sales by store for the last 7 days as a table.",
  lastMetricCalls: [week],
  intent: "table",
  answerType: "table",
  tableData: [{ Store: "Indiranagar", "Net Sales (₹)": 4412000 }],
  chartData: null,
};

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockImplementation(async (calls: MetricCall[]) => calls.map((call) => ({ call, status: "ok" as const, label: "Net Sales", series: [{ store_id: "s1", net_sales: 4412000 }] })));
  mWrite.mockImplementation(async () => ({ result: tableAnswer(), usage: usageOf("answer") }));
  mReview.mockReturnValue([]);
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.router = false;
});

describe("the card's source question on a command turn", () => {
  it("an edit skip (the router's edit_previous): the previous answer's question, not the command", async () => {
    flags.router = true;
    arm();
    mRoute.mockResolvedValue({ decision: { label: "edit_previous", reason: "table", by: "llm" }, usage: usageOf("router") });
    const result = await runAskGraph("Show it as a table.", { previousAnswer });
    expect(result.route?.skippedPlanner).toBe(true);
    expect(result.boardCard?.spec?.sourceQuestion).toBe(previousAnswer.question);
  });

  it("a board_edit command naming nothing new ('Add this to my board.'): the previous answer's question", async () => {
    flags.router = true;
    arm();
    mRoute.mockResolvedValue({ decision: { label: "board_edit", reason: "pin it", by: "llm" }, usage: usageOf("router") });
    const result = await runAskGraph("Add this to my board.", { previousAnswer });
    expect(result.boardCard?.spec?.sourceQuestion).toBe(previousAnswer.question);
  });

  it("a tile turn whose stored plan ran: the tile's own question", async () => {
    arm();
    const result = await runAskGraph("Make it a bar chart", { tilePlan: { sourceQuestion: "Net sales by store, last 7 days", metricCalls: [week] } });
    expect(result.boardCard?.spec?.sourceQuestion).toBe("Net sales by store, last 7 days");
  });

  it("an ordinary question keeps its own", async () => {
    arm();
    const result = await runAskGraph("Net sales by store for the last 7 days");
    expect(result.boardCard?.spec?.sourceQuestion).toBe("Net sales by store for the last 7 days");
  });
});

describe("the chat card's headline never narrates a proposal", () => {
  it("'I have created a proposal card…' gives way to the first sentence that reads the data", async () => {
    arm();
    mWrite.mockImplementation(async () => ({ result: tableAnswer("I have created a proposal card for this view. Indiranagar led with ₹44.1L."), usage: usageOf("answer") }));
    const result = await runAskGraph("Net sales by store for the last 7 days");
    expect(result.card?.headline).toBe("Indiranagar led with ₹44.1L.");
  });

  it("isProposalNarration: the live-test sentences, and not a sentence about the data", () => {
    expect(isProposalNarration("I have created a proposal card for this view.")).toBe(true);
    expect(isProposalNarration("Please approve the proposal card to place this tile on your board.")).toBe(true);
    expect(isProposalNarration("Confirm if you would like me to activate this daily pulse.")).toBe(true);
    expect(isProposalNarration("Indiranagar led with ₹44.1L, ahead of Whitefield.")).toBe(false);
    expect(isProposalNarration("Greeting Cards sold 1,240 units.")).toBe(false);
  });
});
