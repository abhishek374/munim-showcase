/**
 * propose_card through the graph (agent write-tools spec §2.2 step 5, §2.3):
 * the agent node's tool proposal lands on graph state, planFromLedger carries
 * it onto the plan, and finalizeStep writes result.boardProposal /
 * result.boardCard / result.proposalRecord from it. Design review sees the
 * tool's card, and its findings degrade it like any workflow card. The
 * workflow engine's result carries no proposal record. The model calls
 * (agentTurn, writeAnswerStep, the design-review call) and the executor are
 * mocked; runToolCalls, propose-card.ts and finalizeStep run for real.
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
// card-proposals.ts loads the board store lazily; this is the board it sees.
vi.mock("../boards/board-store.js", () => ({ getBoardDetail: vi.fn() }));
vi.mock("../pulse/pulse-store.js", () => ({ getPulse: vi.fn() }));
const flags = vi.hoisted(() => ({ designReview: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    ASK_ROUTER: false,
    ASK_AGENT_RECOVERY: false,
    ASK_GATE_V2: false,
    get ASK_DESIGN_REVIEW() {
      return flags.designReview;
    },
  };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, applyToolProposal, settleToolProposal } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { agentTurn, planFromLedger, type AgentTurnInput } from "./agent-engine.js";
import { getBoardDetail } from "../boards/board-store.js";
import type { AgentProposal } from "./propose-card.js";

const mGen = vi.mocked(ai.models.generateContent);
const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mPlan = vi.mocked(planQuestion);
const mExec = vi.mocked(executeMetricCalls);
const mAgent = vi.mocked(agentTurn);
const mBoard = vi.mocked(getBoardDetail);

const usageOf = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const byStore: MetricResult = {
  call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
  status: "ok",
  label: "Net Sales (₹) by store_id (last 7d)",
  series: [
    { store_id: "s1", net_sales: 4412000 },
    { store_id: "s2", net_sales: 4390000 },
    { store_id: "s3", net_sales: 2100000 },
  ],
};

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

const plannerPlan = (): PlannerResult => ({
  intent: "question",
  tables: ["v4_trading_day"],
  metrics: [{ table: "v4_trading_day", metricName: "net_sales" }],
  metricCalls: [byStore.call],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  usage: usageOf("plan"),
});

const toolTurn = (name: string, args: Record<string, unknown>) => ({
  kind: "tools" as const,
  contents: [{ role: "model", parts: [{ functionCall: { name, args } }] }],
  calls: [{ name, args }],
  usage: usageOf("agent"),
});
/** The finish turn builds its plan with the REAL planFromLedger from the input the graph passed — so the carry is under test. */
const finishTurn = () => async (input: AgentTurnInput) => ({
  kind: "finish" as const,
  contents: [],
  plan: planFromLedger(input, { intent: "question", coverage: [] }, "finished").plan,
  causal: false,
  stop: "finished" as const,
  coverage: [],
  usage: usageOf("agent"),
});

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plannerPlan());
  mExec.mockResolvedValue([byStore]);
  mWrite.mockResolvedValue({ result: draft(), usage: usageOf("answer") });
  mReview.mockReturnValue([]);
}

const ADD_ARGS = { action: "add", reason: "Pin the store ranking", spec: { title: "Net sales by store · 7 days", evidence: ["e0"], baseline: "average of rows" } };

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.designReview = false;
});

describe("a propose_card turn through the graph", () => {
  it("plain Ask: finalize writes the tool's card and a board-less add proposal; the answer's visual IS the card", async () => {
    arm();
    mAgent
      .mockResolvedValueOnce(toolTurn("run_metric", { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }))
      .mockResolvedValueOnce(toolTurn("propose_card", ADD_ARGS))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Net sales by store for the last 7 days — add this to my board", { engine: "agent" });

    expect(mAgent.mock.calls[2]![0].proposal).toMatchObject({ tool: "propose_card", attachable: true });
    expect(mWrite.mock.calls[0]![0].plan.intent).toBe("board");
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: null, reason: "Pin the store ranking" });
    expect(result.boardCard).toMatchObject({ attachable: true, spec: { title: "Net sales by store · 7 days", metricCalls: [byStore.call] } });
    expect(result.answerType).toBe("table");
    expect(Object.keys(result.tableData![0]!)[0]).toBe("Store");
    expect(result.proposalRecord).toEqual({ tool: "propose_card", action: "add", attachable: true, errors: [] });
    expect(result.trace?.map((t) => t.tool)).toEqual(["run_metric", "propose_card"]);
  });

  it("a propose_card sent in the SAME step as the run_metric it cites sees that result (write tools run after the step's reads merge)", async () => {
    arm();
    const run = { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } } };
    const propose = { name: "propose_card", args: ADD_ARGS };
    mAgent
      .mockResolvedValueOnce({ kind: "tools", contents: [{ role: "model", parts: [{ functionCall: run }, { functionCall: propose }] }], calls: [run, propose], usage: usageOf("agent") })
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Net sales by store for the last 7 days — add this to my board", { engine: "agent" });

    expect(mAgent.mock.calls[1]![0].proposal).toMatchObject({ tool: "propose_card", attachable: true });
    expect(result.boardProposal).toMatchObject({ action: "add", boardSlug: null });
    expect(result.boardCard?.attachable).toBe(true);
    // replies and trace keep the model's call order
    expect(result.trace?.map((t) => t.tool)).toEqual(["run_metric", "propose_card"]);
  });

  it("the agent's propose_card reads a board as the requesting user (private boards)", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "b1", title: "b1", cards: [{ id: "r1", cardId: "c1", title: "Store sales ranking" }] } as never);
    mAgent
      .mockResolvedValueOnce(toolTurn("run_metric", { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }))
      .mockResolvedValueOnce(toolTurn("propose_card", { action: "replace", target: { title: "store sales ranking" }, reason: "Weekly view", spec: { title: "Store sales · 7 days", evidence: ["e0"] } }))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Make the store sales ranking tile cover the last 7 days", {
      engine: "agent",
      destination: "board",
      editTarget: { kind: "board", ref: "b1" },
      usageContext: { source: "app", userId: "u-owner" },
    });
    expect(mBoard).toHaveBeenCalledWith("b1", "u-owner");
    expect(result.boardProposal).toMatchObject({ action: "replace", targetCardId: "c1" });
  });

  it("board context: a named replace resolves the tile on the board the route put in editTarget", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "b1", title: "b1", cards: [{ id: "r1", cardId: "c1", title: "Store sales ranking" }] } as never);
    mAgent
      .mockResolvedValueOnce(toolTurn("run_metric", { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }))
      .mockResolvedValueOnce(toolTurn("propose_card", { action: "replace", target: { title: "store sales ranking" }, reason: "Weekly view", spec: { title: "Store sales · 7 days", evidence: ["e0"] } }))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Make the store sales ranking tile cover the last 7 days", { engine: "agent", destination: "board", editTarget: { kind: "board", ref: "b1" } });
    expect(result.boardProposal).toMatchObject({ action: "replace", boardSlug: "b1", targetCardId: "c1", targetTitle: "Store sales ranking" });
  });

  it("a proposal that fails twice ends the attempt: no proposal, a non-attachable card, and the offer is stripped from the prose", async () => {
    arm();
    mWrite.mockResolvedValue({ result: draft("Net sales by store are below. I can add this to your board."), usage: usageOf("answer") });
    const bad = { action: "add", reason: "r", spec: { title: "Net sales by store · 7 days", evidence: ["e7"] } };
    mAgent
      .mockResolvedValueOnce(toolTurn("run_metric", { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }))
      .mockResolvedValueOnce(toolTurn("propose_card", bad))
      .mockResolvedValueOnce(toolTurn("propose_card", bad))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Net sales by store — add this to my board", { engine: "agent" });

    const last = mAgent.mock.calls[3]![0].proposal!;
    expect(last).toMatchObject({ attachable: false, final: true });
    expect(result.boardProposal).toBeUndefined();
    expect(result.boardCard?.attachable).toBe(false);
    expect(result.boardCard?.errors.join(" ")).toMatch(/e7 is not in the evidence ledger/);
    expect(result.answer).not.toMatch(/I can add this to your board/);
    expect(result.proposalRecord).toMatchObject({ tool: "propose_card", attachable: false });
  });

  it("design review judges the tool's card; its findings degrade it and the add proposal goes (§2.3)", async () => {
    flags.designReview = true;
    arm();
    mGen.mockResolvedValue({ text: '{"issues":["The card title narrates instead of naming the card"]}' } as never);
    mAgent
      .mockResolvedValueOnce(toolTurn("run_metric", { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }))
      .mockResolvedValueOnce(toolTurn("propose_card", ADD_ARGS))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Net sales by store for the last 7 days — add this to my board", { engine: "agent" });

    const reviewed = String((mGen.mock.calls[0]![0] as { contents: unknown }).contents ? JSON.stringify(mGen.mock.calls[0]![0]) : "");
    expect(reviewed).toContain("Net sales by store · 7 days");
    expect(result.timing?.stages).toHaveProperty("designReview");
    expect(result.boardCard?.attachable).toBe(false);
    expect(result.boardCard?.errors[0]).toMatch(/design review/);
    expect(result.boardProposal).toBeUndefined();
    expect(result.proposalRecord).toMatchObject({ attachable: false });
  });

  it("the workflow engine: no tool, no proposal record, the draft's own verdict", async () => {
    arm();
    const result = await runAskGraph("Net sales by store for the last 7 days");
    expect(mAgent).not.toHaveBeenCalled();
    expect(result.proposalRecord).toBeUndefined();
    expect(result.boardProposal).toBeUndefined();
  });
});

describe("tile turns (routeEngine, spec §2.2 step 3)", () => {
  const tilePlan = {
    sourceQuestion: "Net sales by store, last 7 days",
    title: "Net sales by store · 7 days",
    metricCalls: [byStore.call],
    answer: {
      answerType: "table",
      tableData: [
        { Store: "Indiranagar", "Net Sales": "₹44.1L" },
        { Store: "Whitefield", "Net Sales": "₹43.9L" },
      ],
      metrics: [{ table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" }],
    },
  };

  it("with the agent header: the stored plan is seeded as e0, a presentation edit needs no executor call and no planner", async () => {
    arm();
    mBoard.mockResolvedValue({ slug: "wip", title: "WIP", cards: [{ id: "r1", cardId: "c1", title: "Net sales by store · 7 days" }] } as never);
    mAgent
      .mockResolvedValueOnce(toolTurn("propose_card", { action: "replace", reason: "As a bar chart", spec: { title: "Net sales by store · 7 days", answerType: "chart", chartType: "bar", evidence: ["e0"] } }))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Show this as a bar chart", { engine: "agent", tilePlan, editTarget: { kind: "tile", ref: "wip:c1" }, destination: "pulse" });

    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    expect(mAgent.mock.calls[0]![0].options.tilePlan).toEqual(tilePlan);
    expect(result.boardProposal).toMatchObject({ action: "replace", boardSlug: "wip", targetCardId: "c1", similarity: 1 });
    expect(result.boardCard?.spec).toMatchObject({ answerType: "chart", chartType: "bar", metricCalls: [byStore.call] });
    expect(result.boardCard?.spec?.chartData).toEqual([
      { label: "Indiranagar", value: 4410000 },
      { label: "Whitefield", value: 4390000 },
    ]);
    expect(result.trace?.filter((t) => t.tool === "run_metric")).toHaveLength(0);
  });

  it("without the header: the workflow engine re-executes the stored plan, as before", async () => {
    arm();
    const result = await runAskGraph("Show this as a bar chart", { tilePlan, editTarget: { kind: "tile", ref: "wip:c1" } });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mPlan).not.toHaveBeenCalled();
    expect(mExec).toHaveBeenCalledWith([byStore.call], undefined, expect.any(Object));
    expect(result.proposalRecord).toBeUndefined();
  });
});

describe("a draft_pulse turn through the graph (P3)", () => {
  it("plain Ask: finalize writes result.pulseDraft and the ledger record; the registered report is the plan's match", async () => {
    arm();
    mAgent
      .mockResolvedValueOnce(toolTurn("draft_pulse", { registryId: "R1", name: "x", cadence: "daily", vizType: "table", metrics: [] }))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Send me the morning brief every day", { engine: "agent" });

    const plan = mWrite.mock.calls[0]![0].plan;
    expect(plan.intent).toBe("pulse");
    expect(plan.matchedRegistryId).toBe("R1");
    expect(result.pulseDraft).toMatchObject({ registryId: "R1", card: { kind: "report", title: "Morning Brief" } });
    expect(result.proposalRecord).toEqual({ tool: "draft_pulse", action: "create_draft", attachable: true, errors: [] });
    expect(result.boardProposal).toBeUndefined();
  });

  it("a draft that fails twice leaves no draft on the result and records the failure", async () => {
    arm();
    const bad = { name: "Sales", cadence: "hourly", vizType: "table", metrics: [{ table: "v4_trading_day", metricName: "net_sales" }] };
    mAgent
      .mockResolvedValueOnce(toolTurn("draft_pulse", bad))
      .mockResolvedValueOnce(toolTurn("draft_pulse", bad))
      .mockImplementationOnce(finishTurn());
    const result = await runAskGraph("Send me sales every hour", { engine: "agent" });
    expect(result.pulseDraft).toBeUndefined();
    expect(result.proposalRecord).toMatchObject({ tool: "draft_pulse", attachable: false });
  });
});

describe("applyToolProposal / settleToolProposal", () => {
  const attachable = (): AgentProposal => ({
    kind: "board",
    tool: "propose_card",
    action: "remove",
    attachable: true,
    errors: [],
    presentationOnly: false,
    final: false,
    boardProposal: { action: "remove", boardSlug: "b1", targetCardId: "c1", targetTitle: "Stock cover", similarity: 1, reason: "r" },
  });

  it("a structural proposal carries no card and leaves the answer's visual alone", () => {
    const r = draft();
    r.tableData = [{ Store: "x", Sales: 1 }];
    applyToolProposal(r, attachable());
    expect(r.boardProposal).toMatchObject({ action: "remove", targetCardId: "c1" });
    expect(r.tableData).toEqual([{ Store: "x", Sales: 1 }]);
    settleToolProposal(r, attachable());
    expect(r.boardProposal).toBeDefined();
  });

  it("no tool proposal → untouched", () => {
    const r = draft();
    applyToolProposal(r, undefined);
    settleToolProposal(r, undefined);
    expect(r.proposalRecord).toBeUndefined();
    expect(r.boardProposal).toBeUndefined();
  });
});
