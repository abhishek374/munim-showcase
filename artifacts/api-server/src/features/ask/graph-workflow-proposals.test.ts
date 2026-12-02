/**
 * ASK_WORKFLOW_PROPOSALS in the graph — board and pulse proposals made by the
 * WORKFLOW with the same propose-card.ts / draft-pulse.ts code the agent's
 * tools run. Minor edits skip the planner (the tile's stored plan or the
 * previous answer re-executed, then the proposal node, with the escape hatch);
 * new data goes planner → execute → proposal node. The model calls (router,
 * planner, answer) and the executor are mocked; workflow-proposals.ts,
 * propose-card.ts, draft-pulse.ts and finalizeStep run for real.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } },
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
// card-proposals.ts loads the board / pulse stores lazily; these are what it sees.
vi.mock("../boards/board-store.js", () => ({ getBoardDetail: vi.fn() }));
vi.mock("../pulse/pulse-store.js", () => ({ getPulse: vi.fn() }));
const flags = vi.hoisted(() => ({ router: true, proposals: true, designReview: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_ROUTER() {
      return flags.router;
    },
    get ASK_WORKFLOW_PROPOSALS() {
      return flags.proposals;
    },
    get ASK_DESIGN_REVIEW() {
      return flags.designReview;
    },
    ASK_AGENT_RECOVERY: false,
    ASK_GATE_V2: false,
  };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { runAskGraph, resetAskGraphForTests, buildAskGraph } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricCall, type MetricResult } from "./metric-tool.js";
import { agentTurn } from "./agent-engine.js";
import { classifyRoute, type PreviousAnswer, type RouteDecision } from "./router.js";
import { getBoardDetail } from "../boards/board-store.js";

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
const mBoard = vi.mocked(getBoardDetail);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const week: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } };
const month: MetricCall = { ...week, dateRange: { lastNDays: 30 } };
const SERIES = [
  { store_id: "s1", net_sales: 4412000 },
  { store_id: "s2", net_sales: 4390000 },
  { store_id: "s3", net_sales: 2100000 },
];

const plan = (calls: MetricCall[] = [month], over: Partial<PlannerResult> = {}): PlannerResult => ({
  intent: "question",
  tables: ["v4_trading_day"],
  metrics: [{ table: "v4_trading_day", metricName: "net_sales" }],
  metricCalls: calls,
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

const previousAnswer: PreviousAnswer = {
  question: "Show net sales by store for the last 7 days as a table.",
  lastMetricCalls: [week],
  intent: "table",
  answerType: "table",
  tableData: [
    { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
    { Store: "Whitefield", "Net Sales (₹)": 4390000 },
    { Store: "HSR Layout", "Net Sales (₹)": 2100000 },
  ],
  chartData: null,
};

const tilePlan = {
  sourceQuestion: "Net sales by store, last 7 days",
  title: "Net sales by store · 7 days",
  metricCalls: [week],
  answer: { answerType: "table", tableData: previousAnswer.tableData },
};

const routed = (label: RouteDecision["label"], reason = "because") => {
  mRoute.mockResolvedValue({ decision: { label, reason, by: "llm" }, usage: usageOf("router") });
};

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockImplementation(async (calls: MetricCall[]) =>
    calls.map((call): MetricResult => ({ call, status: "ok", label: `Net Sales (₹) by store_id`, series: SERIES })),
  );
  mWrite.mockImplementation(async () => ({ result: draft(), usage: usageOf("answer") }));
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
  mBoard.mockResolvedValue({ slug: "b1", title: "b1", cards: [] } as never);
  routed("lookup", "a number");
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.router = true;
  flags.proposals = true;
  flags.designReview = false;
});

describe("design review and the code-supplied baseline (live dev test 15-Sep)", () => {
  const LIVE = "The card lacks a baseline or comparison point (e.g., vs target, prior 7 days, or % share of total)";
  const review = (issues: string[]) => vi.mocked(ai.models.generateContent).mockResolvedValue({ text: JSON.stringify({ issues }) } as never);

  it("plain 'Add this to my board.': the card with its Average row survives the critic's 'lacks a baseline' — attachable, proposed, rows largest first, Average last", async () => {
    flags.designReview = true;
    arm();
    routed("board_edit", "pin it");
    review([LIVE]);
    mExec.mockImplementation(async (calls: MetricCall[]) =>
      calls.map((call): MetricResult => ({
        call,
        status: "ok",
        label: "Net Sales (₹) by store_id",
        series: [
          { store_id: "s3", net_sales: 2100000 },
          { store_id: "web", net_sales: 3000000 },
          { store_id: "s1", net_sales: 4412000 },
        ],
      })),
    );
    const result = await runAskGraph("Add this to my board.", { previousAnswer });

    expect(result.timing?.stages).toHaveProperty("designReview");
    expect(result.boardCard?.attachable).toBe(true);
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: null });
    expect(result.proposalRecord).toMatchObject({ tool: "propose_card", attachable: true, errors: [] });
    expect(result.boardCard?.spec?.tableData?.map((r) => r["Store"])).toEqual(["s1", "Web Channel", "s3", "Average"]);
    expect(mWrite).toHaveBeenCalledTimes(1); // no design rewrite for a finding the rows settle
  });

  it("any other design finding still degrades the card", async () => {
    flags.designReview = true;
    arm();
    routed("board_edit", "pin it");
    review([LIVE, "The card title narrates instead of naming the card"]);
    const result = await runAskGraph("Add this to my board.", { previousAnswer });
    expect(result.boardCard?.attachable).toBe(false);
    expect(result.boardCard?.errors.join(" ")).toMatch(/design review: 1 issue\(s\)/);
    expect(result.boardCard?.errors.join(" ")).not.toMatch(/lacks a baseline/);
    expect(result.boardProposal).toBeUndefined();
  });
});

const tools = (r: AskResult) => (r.trace ?? []).map((t) => t.tool);

describe("the graph", () => {
  it("carries proposeCard and draftPulse in both builds, reached only from executeMetrics, each → answer", async () => {
    for (const router of [false, true]) {
      const m = (await buildAskGraph({ router }).compile().getGraphAsync({})).drawMermaid();
      expect(m).toContain("executeMetrics -.-> proposeCard;");
      expect(m).toContain("executeMetrics -.-> draftPulse;");
      expect(m).toContain("proposeCard --> answer;");
      expect(m).toContain("draftPulse --> answer;");
    }
  });
});

describe("A. minor edits skip the planner, then the proposal node", () => {
  it("a board-origin 'Make it a bar chart': the previous answer's calls re-run, no planner, propose_card builds the bar chart from them", async () => {
    arm();
    routed("edit_previous", "chart type only");
    const result = await runAskGraph("Make it a bar chart", { previousAnswer, destination: "board", editTarget: { kind: "board", ref: "b1" } });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledWith([week], undefined, expect.any(Object));
    expect(result.boardCard).toMatchObject({ attachable: true, spec: { answerType: "chart", chartType: "bar", title: "Net Sales by Store · last 7 days", metricCalls: [week] } });
    expect(result.boardCard?.spec?.chartData).toHaveLength(3);
    expect(result.answerType).toBe("chart");
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: "b1" });
    expect(result.proposalRecord).toEqual({ tool: "propose_card", action: "add", attachable: true, errors: [] });
    expect(result.route).toMatchObject({ origin: "board", skippedPlanner: true, proposal: { node: "proposeCard", mode: "reuse" } });
    expect(tools(result)).toEqual(["route", "workflow_proposal", "skip_planner", "run_metric", "propose_card"]);
    expect(result.trace?.find((t) => t.tool === "propose_card")).toMatchObject({ engine: "graph", ok: true });
    expect(result.timing?.stages).toHaveProperty("proposeCard");
    // the answer gets the edit block, as on an edit skip
    expect(mWrite.mock.calls[0]![0].opts.contextBlock).toContain("EDIT OF THE PREVIOUS ANSWER");
    expect(mWrite.mock.calls[0]![0].plan.intent).toBe("board");
  });

  it("a tile dock 'Make it a bar chart' on a table-only tile: the tile's stored plan re-runs, the card becomes a bar chart with chartData, the title is kept, the tile is replaced", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "wip", title: "WIP", cards: [{ id: "r1", cardId: "c1", title: "Net sales by store · 7 days" }] } as never);
    const result = await runAskGraph("Make it a bar chart", { tilePlan, editTarget: { kind: "tile", ref: "wip:c1", label: "Net sales by store · 7 days" }, destination: "pulse" });

    expect(mRoute).not.toHaveBeenCalled(); // a tile turn is never sent to the router
    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledWith([week], undefined, expect.any(Object));
    expect(result.boardProposal).toMatchObject({ action: "replace", boardSlug: "wip", targetCardId: "c1", similarity: 1 });
    expect(result.boardCard?.spec).toMatchObject({ title: "Net sales by store · 7 days", answerType: "chart", chartType: "bar", sourceQuestion: "Net sales by store, last 7 days" });
    expect(result.boardCard?.spec?.chartData?.map((p) => p.value)).toEqual([4412000, 4390000, 2100000]);
    expect(result.route).toMatchObject({ origin: "tile", proposal: { mode: "reuse" } });
  });

  it("a plain Ask 'Add this to my board.' after an analytic answer: a board-less add proposal (the picker), the card's question is the analytic one", async () => {
    arm();
    routed("board_edit", "pin it");
    const result = await runAskGraph("Add this to my board.", { previousAnswer });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mAgent).not.toHaveBeenCalled(); // the workflow proposes; the agent is the fallback, not the board door
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: null });
    expect(result.boardCard).toMatchObject({ attachable: true, spec: { answerType: "table", sourceQuestion: previousAnswer.question } });
    expect(result.proposalRecord).toMatchObject({ tool: "propose_card", action: "add", attachable: true });
    expect(result.route).toMatchObject({ origin: "plain", label: "board_edit", proposal: { node: "proposeCard", mode: "reuse" } });
  });

  it("a pulse-origin 'Send me this every morning': the draft node drafts from the reused results, daily, with its schedule line", async () => {
    arm();
    routed("pulse", "a delivered report");
    const result = await runAskGraph("Send me this every morning", { previousAnswer, destination: "pulse", editTarget: { kind: "pulse", ref: "p1" } });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledTimes(1); // the reused calls — the preview reads them, no second call
    expect(result.pulseDraft).toMatchObject({ registryId: null, spec: { cadence: "daily", scheduleDescription: "Every morning", vizType: "table" } });
    expect((result.pulseDraft?.card.cardSpec as { question?: string }).question).toBe(previousAnswer.question);
    expect(result.proposalRecord).toEqual({ tool: "draft_pulse", action: "create_draft", attachable: true, errors: [] });
    expect(result.route).toMatchObject({ origin: "pulse", proposal: { node: "draftPulse", mode: "reuse" } });
    expect(result.timing?.stages).toHaveProperty("draftPulse");
    expect(mWrite.mock.calls[0]![0].plan.intent).toBe("pulse");
  });

  it("a structural edit on a board: no data, no planner, a remove proposal on the named tile", async () => {
    arm();
    routed("board_edit", "remove a tile");
    mBoard.mockResolvedValue({ slug: "b1", title: "b1", cards: [{ id: "r9", cardId: "c9", title: "Stock cover" }] } as never);
    const result = await runAskGraph("Remove the stock cover tile", { destination: "board", editTarget: { kind: "board", ref: "b1" } });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    expect(result.boardProposal).toMatchObject({ action: "remove", boardSlug: "b1", targetCardId: "c9", targetTitle: "Stock cover" });
    expect(result.route?.proposal).toMatchObject({ mode: "structural" });
  });
});

describe("private boards — the board lookups run as the requesting user", () => {
  it("the tile proposal reads the board with the asker's user id (a private board is invisible without it)", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "wip", title: "WIP", cards: [{ id: "r1", cardId: "c1", title: "Net sales by store · 7 days" }] } as never);
    const result = await runAskGraph("Make it a bar chart", { tilePlan, editTarget: { kind: "tile", ref: "wip:c1" }, usageContext: { source: "app", userId: "u-owner" } });
    expect(mBoard).toHaveBeenCalledWith("wip", "u-owner");
    expect(result.boardProposal).toMatchObject({ action: "replace", targetCardId: "c1" });
  });
});

describe("A. new data goes router → planner → executeMetrics → the proposal node", () => {
  it("a tile dock 'Change it to last 30 days': the planner runs (not the stored plan), the tile is replaced by a card of the new calls with a code title", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "wip", title: "WIP", cards: [{ id: "r1", cardId: "c1", title: "Net sales by store · 7 days" }] } as never);
    const result = await runAskGraph("Change it to last 30 days", { tilePlan, editTarget: { kind: "tile", ref: "wip:c1" }, destination: "pulse" });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledWith([month], undefined, expect.any(Object));
    expect(result.boardProposal).toMatchObject({ action: "replace", targetCardId: "c1" });
    expect(result.boardCard).toMatchObject({ attachable: true, spec: { metricCalls: [month], title: "Net Sales by Store · last 30 days" } });
    expect(result.route?.proposal).toMatchObject({ mode: "plan" });
    expect(result.route?.proposal?.reason).toMatch(/new window/);
  });

  it("the router off: a board-page question plans, then proposes (origin from the context alone)", async () => {
    flags.router = false;
    arm();
    const result = await runAskGraph("Net sales by store for the last 30 days", { destination: "board", editTarget: { kind: "board", ref: "b1" } });
    expect(mRoute).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: "b1" });
    expect(result.route).toMatchObject({ label: "unknown", by: "off", origin: "board", proposal: { mode: "plan" } });
  });
});

describe("A. the escape hatch", () => {
  it("a reused turn whose answer says it needs new data goes to the planner ONCE, and the proposal is rebuilt from the planned calls", async () => {
    arm();
    routed("edit_previous");
    mWrite
      .mockImplementationOnce(async () => ({ result: draft("The data does not hold that."), usage: usageOf("answer"), needsNewData: { reason: "needs the previous period" } }))
      .mockImplementation(async () => ({ result: draft(), usage: usageOf("answer") }));
    const result = await runAskGraph("Make it a bar chart", { previousAnswer, destination: "board", editTarget: { kind: "board", ref: "b1" } });

    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenNthCalledWith(1, [week], undefined, expect.any(Object));
    expect(mExec).toHaveBeenNthCalledWith(2, [month], undefined, expect.any(Object));
    expect(result.route).toMatchObject({ skipOverturned: "answer", skippedPlanner: false });
    expect(tools(result).filter((t) => t === "propose_card")).toHaveLength(2);
    expect(result.boardCard?.spec?.metricCalls).toEqual([month]);
    expect(result.boardProposal).toBeDefined();
  });
});

describe("A. flag off — unchanged", () => {
  it("the same board-origin edit takes today's edit skip: no proposal node, no proposal record, no origin", async () => {
    flags.proposals = false;
    arm();
    routed("edit_previous", "chart type only");
    const result = await runAskGraph("Make it a bar chart", { previousAnswer, destination: "board", editTarget: { kind: "board", ref: "b1" } });

    expect(mPlan).not.toHaveBeenCalled();
    expect(result.proposalRecord).toBeUndefined();
    expect(result.boardProposal).toBeUndefined();
    expect(result.route?.origin).toBeUndefined();
    expect(result.route?.proposal).toBeUndefined();
    expect(tools(result)).toEqual(["route", "skip_planner", "run_metric"]);
    expect(result.timing?.stages).not.toHaveProperty("proposeCard");
  });

  it("a tile turn re-executes its stored plan, even for new data; the router off leaves no route on the result", async () => {
    flags.proposals = false;
    flags.router = false;
    arm();
    const result = await runAskGraph("Change it to last 30 days", { tilePlan, editTarget: { kind: "tile", ref: "wip:c1" } });
    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledWith([week], undefined, expect.any(Object));
    expect(result.route).toBeUndefined();
    expect(result.proposalRecord).toBeUndefined();
  });
});
