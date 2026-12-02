/**
 * workflow-proposals.ts — the pure parts: when a workflow turn gets a
 * proposal node and how its data is found, and the tool arguments built in
 * code. The graph-level routes are in graph-workflow-proposals.test.ts.
 */
import { describe, it, expect } from "vitest";
import {
  cadenceOf,
  codeTitleOf,
  decideWorkflowProposal,
  planEvidence,
  proposalOrigin,
  scheduleOf,
  stripProposalPhrasing,
  structuralTargetOf,
  tilePrevious,
  titleFromQuestion,
  vizAskOf,
} from "./workflow-proposals.js";
import type { PreviousAnswer } from "./router.js";
import type { MetricResult } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";

const calls = [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }];
const prev: PreviousAnswer = {
  question: "Net sales by store for the last 7 days",
  lastMetricCalls: calls,
  intent: "table",
  answerType: "table",
  tableData: [
    { Store: "Indiranagar", "Net Sales (₹)": 4412000 },
    { Store: "Whitefield", "Net Sales (₹)": 4390000 },
  ],
  chartData: null,
};
const tilePlan = { sourceQuestion: "Net sales by store, last 7 days", title: "Net sales by store · 7 days", metricCalls: calls, answer: { answerType: "table", tableData: prev.tableData } };

const decide = (question: string, over: Partial<Parameters<typeof decideWorkflowProposal>[0]> = {}) =>
  decideWorkflowProposal({ question, causal: false, options: {}, ...over });

describe("proposalOrigin — the UI's context kinds", () => {
  it("board, tile, pulse / pulse-card, plain", () => {
    expect(proposalOrigin({ kind: "board", ref: "b1" })).toBe("board");
    expect(proposalOrigin({ kind: "tile", ref: "b1:c1" })).toBe("tile");
    expect(proposalOrigin({ kind: "pulse", ref: "p1" })).toBe("pulse");
    expect(proposalOrigin({ kind: "pulse-card", ref: "p1:c1" })).toBe("pulse");
    expect(proposalOrigin(undefined)).toBe("plain");
  });
});

describe("decideWorkflowProposal — which node", () => {
  it("the router's board_edit / pulse labels, anywhere", () => {
    expect(decide("Add this to my board", { label: "board_edit" })?.node).toBe("proposeCard");
    expect(decide("Send me this every morning", { label: "pulse" })?.node).toBe("draftPulse");
    // a tile page asking for a delivery: the label wins over the origin
    expect(decide("Send me this every morning", { label: "pulse", options: { editTarget: { kind: "tile", ref: "b:c" } } })?.node).toBe("draftPulse");
  });

  it("a board or tile page always gets proposeCard; a pulse page only a delivery ask; a plain ask without a label nothing", () => {
    expect(decide("Net sales by store last week", { options: { editTarget: { kind: "board", ref: "b1" } } })?.node).toBe("proposeCard");
    expect(decide("Make it a bar chart", { options: { editTarget: { kind: "tile", ref: "b1:c1" } } })?.node).toBe("proposeCard");
    expect(decide("Send me net sales by store every morning at 9", { options: { editTarget: { kind: "pulse", ref: "p1" } } })?.node).toBe("draftPulse");
    expect(decide("What's in this pulse?", { options: { editTarget: { kind: "pulse", ref: "p1" } } })).toBeUndefined();
    expect(decide("Weekly sales by store", { options: { editTarget: { kind: "pulse-card", ref: "p1:c1" } } })).toBeUndefined();
    expect(decide("Net sales by store last week")).toBeUndefined();
    expect(decide("Add this to my board", { options: { engine: "agent" }, label: "board_edit" })).toBeUndefined();
  });
});

describe("decideWorkflowProposal — how its data is found", () => {
  it("a remove / move on a board or tile is structural; a column edit is not", () => {
    expect(decide("Remove the stock cover tile", { options: { editTarget: { kind: "board", ref: "b1" } } })?.mode).toBe("structural");
    expect(decide("Move this tile to the top", { options: { editTarget: { kind: "tile", ref: "b1:c1" } } })?.mode).toBe("structural");
    expect(decide("Drop the percentage column", { options: { editTarget: { kind: "board", ref: "b1" }, previousAnswer: prev } })?.mode).not.toBe("structural");
  });

  it("reuse = the message, pin / schedule phrasing removed, names nothing the reused answer lacks", () => {
    const plainAdd = decide("Add this to my board.", { label: "board_edit", options: { previousAnswer: prev } });
    expect(plainAdd).toMatchObject({ node: "proposeCard", origin: "plain", mode: "reuse", reuseFrom: "previous" });
    expect(decide("Make it a bar chart", { options: { editTarget: { kind: "board", ref: "b1" }, previousAnswer: prev } })).toMatchObject({ mode: "reuse", reuseFrom: "previous" });
    expect(decide("Send me this every morning at 9", { label: "pulse", options: { editTarget: { kind: "pulse", ref: "p1" }, previousAnswer: prev } })).toMatchObject({ node: "draftPulse", mode: "reuse" });
  });

  it("a tile's stored plan is the reuse source before a previous answer (the tile is the subject)", () => {
    expect(decide("Make it a bar chart", { options: { editTarget: { kind: "tile", ref: "b1:c1" }, tilePlan, previousAnswer: prev } })).toMatchObject({ mode: "reuse", reuseFrom: "tile" });
  });

  it("plan = new data (a window, a metric), nothing to reuse, or a why / comparison turn", () => {
    const window = decide("Change it to last 30 days", { options: { editTarget: { kind: "tile", ref: "b1:c1" }, tilePlan } });
    expect(window).toMatchObject({ mode: "plan" });
    expect(window?.reason).toMatch(/new window/);
    expect(decide("Units instead", { options: { editTarget: { kind: "board", ref: "b1" }, previousAnswer: prev } })?.mode).toBe("plan");
    expect(decide("Add this to my board", { label: "board_edit" })).toMatchObject({ mode: "plan", reason: expect.stringMatching(/nothing to reuse/) });
    expect(decide("Why is Whitefield down?", { causal: true, options: { editTarget: { kind: "board", ref: "b1" }, previousAnswer: prev } })?.mode).toBe("plan");
    expect(decide("Make it a bar chart", { label: "comparison", options: { editTarget: { kind: "board", ref: "b1" }, previousAnswer: prev } })?.mode).toBe("plan");
  });
});

describe("the arguments built in code", () => {
  it("stripProposalPhrasing removes pin and delivery phrasing, not data words", () => {
    expect(stripProposalPhrasing("Add this to my board.", "proposeCard")).toBe("");
    expect(stripProposalPhrasing("Pin this as a new tile", "proposeCard")).toBe("");
    expect(stripProposalPhrasing("Add a returns column", "proposeCard")).toBe("Add a returns column");
    expect(stripProposalPhrasing("Send me net sales by store every morning at 9.", "draftPulse")).toBe("net sales by store");
    expect(stripProposalPhrasing("Send me this every morning", "draftPulse")).toBe("");
  });

  it("vizAskOf: a chart only in chart words; bar / line; a table; one number", () => {
    expect(vizAskOf("Make it a bar chart")).toEqual({ answerType: "chart", chartType: "bar" });
    expect(vizAskOf("Show it as a line chart")).toEqual({ answerType: "chart", chartType: "line" });
    expect(vizAskOf("As a graph")).toEqual({ answerType: "chart" });
    expect(vizAskOf("Show it as a table")).toEqual({ answerType: "table" });
    expect(vizAskOf("Just the KPI")).toEqual({ answerType: "number" });
    expect(vizAskOf("Add this to my board")).toBeUndefined();
  });

  it("titleFromQuestion reads a rename; codeTitleOf names a card within the cap", () => {
    expect(titleFromQuestion("Rename it to 'Store sales · week'")).toBe("Store sales · week");
    expect(titleFromQuestion("rename the tile to Weekly store sales")).toBe("Weekly store sales");
    expect(titleFromQuestion("Make it a bar chart")).toBeUndefined();
    const r: MetricResult = { call: calls[0]!, status: "ok", label: "x", series: [] };
    expect(codeTitleOf([r])).toBe("Net Sales by Store · last 7 days");
    expect(codeTitleOf([])).toBeUndefined();
  });

  it("cadence, schedule line, structural target", () => {
    expect(cadenceOf("Send me this every morning")).toBe("daily");
    expect(cadenceOf("Send it every Monday")).toBe("weekly");
    expect(cadenceOf("A fortnightly summary")).toBe("bi-weekly");
    expect(scheduleOf("send me this every morning at 9")).toBe("Every morning at 9");
    expect(scheduleOf("Net sales")).toBeUndefined();
    expect(structuralTargetOf("Remove the stock cover tile")).toBe("stock cover");
  });

  it("planEvidence cites this plan's ok results by ledger index — breakdowns when there are any", () => {
    const stale: MetricResult = { call: { table: "v4_trading_day", metric: "bills" }, status: "ok", label: "bills", value: 9 };
    const bad: MetricResult = { call: { table: "v4_trading_day", metric: "net_sales", dimension: ["campaign"] }, status: "error", label: "x", reason: "no" };
    const series: MetricResult = { call: calls[0]!, status: "ok", label: "x", series: [{ store_id: "s1", net_sales: 1 }] };
    const total: MetricResult = { call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }, status: "ok", label: "t", value: 1 };
    const plan = { metricCalls: [calls[0]!, bad.call, total.call] } as unknown as PlannerResult;
    expect(planEvidence([stale, bad, series, total], plan)).toEqual({ ids: ["e2"], results: [series] });
    expect(planEvidence([stale, total], { metricCalls: [total.call] } as unknown as PlannerResult).ids).toEqual(["e1"]);
  });

  it("tilePrevious reads a tile's stored plan as a previous answer", () => {
    expect(tilePrevious(tilePlan)).toMatchObject({ question: "Net sales by store, last 7 days", lastMetricCalls: calls, intent: "board", answerType: "table", tableData: prev.tableData, chartData: null });
  });
});
