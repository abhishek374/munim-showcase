/**
 * propose_card in code (propose-card.ts) — the card built from the evidence
 * ledger or from a tile's stored figures, the card rules and the board-card
 * contract as its verdict, and the target resolved through card-proposals.ts
 * with the board lookup injected (no database).
 */
import { describe, expect, it } from "vitest";
import type { CardProposalsDeps } from "./card-proposals.js";
import type { MetricResult } from "./metric-tool.js";
import { buildProposedCard, figureOf, proposalReply, proposeCard, type SeededTile } from "./propose-card.js";

const byStore = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
  status: "ok",
  label: "Net Sales (₹) by store_id (last 7d)",
  series: [
    { store_id: "s1", net_sales: 4412000 },
    { store_id: "s2", net_sales: 4390000 },
    { store_id: "s3", net_sales: 2100000 },
  ],
  ...over,
});
const lastWeek = byStore({
  call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } },
  label: "Net Sales (₹) by store_id (last 7d, 7 days earlier)",
  series: [
    { store_id: "s1", net_sales: 4000000 },
    { store_id: "s2", net_sales: 4500000 },
    { store_id: "s3", net_sales: 2000000 },
  ],
});

const seeded: SeededTile = {
  calls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }],
  sourceQuestion: "Net sales by store, last 7 days",
  title: "Net sales by store · 7 days",
  answer: {
    answerType: "table",
    tableData: [
      { Store: "Indiranagar", "Net Sales": "₹44.1L" },
      { Store: "Whitefield", "Net Sales": "₹43.9L" },
      { Store: "HSR Layout", "Net Sales": "₹21.0L" },
    ],
    metrics: [{ table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" }],
  },
};

const notStubbed = (name: string) => async () => {
  throw new Error(`${name} not stubbed`);
};
function deps(cards: { cardId?: string; title: string; answer?: unknown }[] = []): CardProposalsDeps {
  return {
    getBoardDetail: async () => ({ slug: "b1", title: "b1", cards: cards.map((c, i) => ({ id: `row-${i}`, ...c })) }),
    getPulse: notStubbed("getPulse"),
  } as unknown as CardProposalsDeps;
}

const ctx = (over: Partial<Parameters<typeof proposeCard>[1]> = {}) => ({ question: "Show net sales by store for the last 7 days vs the week before", ledger: [byStore()], ...over });

describe("buildProposedCard — the card from the ledger", () => {
  it("pivots one breakdown into a table, entity first, with the evidence call as the tile's executable plan", () => {
    const out = buildProposedCard("add", { title: "Net sales by store · 7 days", evidence: ["e0"], baseline: "average of rows" }, ctx());
    expect(out.verdict.errors).toEqual([]);
    expect(out.verdict.attachable).toBe(true);
    expect(out.presentationOnly).toBe(false);
    const spec = out.verdict.spec!;
    expect(spec.answerType).toBe("table");
    expect(Object.keys(spec.tableData![0]!)[0]).toBe("Store");
    // three stores + the Average row code supplies as the baseline
    expect(spec.tableData).toHaveLength(4);
    expect(spec.tableData![3]!["Store"]).toBe("Average");
    expect(spec.metricCalls).toEqual([byStore().call]);
    expect(spec.metrics).toEqual([{ table: "v4_trading_day", metricName: "net_sales", displayLabel: expect.any(String) }]);
  });

  it("joins two breakdowns on their shared grouping — the comparison column is real evidence", () => {
    const out = buildProposedCard("add", { title: "Store sales vs last week", evidence: ["e0", "e1"], baseline: "same 7 days a week earlier" }, ctx({ ledger: [byStore(), lastWeek] }));
    expect(out.verdict.attachable).toBe(true);
    const cols = Object.keys(out.verdict.spec!.tableData![0]!);
    expect(cols).toHaveLength(3);
    expect(cols[0]).toBe("Store");
    // it already has a baseline (the prior-week column): unchanged, no Average row
    expect(out.verdict.spec!.tableData).toHaveLength(3);
  });

  it("the 50-character cap and title-is-a-name apply to a tool spec", () => {
    const long = buildProposedCard("add", { title: "Net sales for every single store over the last seven days", evidence: ["e0"], baseline: "x" }, ctx());
    expect(long.verdict.attachable).toBe(false);
    expect(long.verdict.errors.join(" ")).toMatch(/over the 50-character cap/);
    const narrating = buildProposedCard("add", { title: "I have drafted a card for you", evidence: ["e0"], baseline: "x" }, ctx());
    expect(narrating.verdict.attachable).toBe(false);
  });

  it("refuses a chart the question did not ask for, and draws one when it did", () => {
    const refused = buildProposedCard("add", { title: "Store sales", answerType: "chart", evidence: ["e0"], baseline: "x" }, ctx({ question: "Net sales by store last week" }));
    expect(refused.verdict.errors.join(" ")).toMatch(/did not ask for a chart/);
    const drawn = buildProposedCard("add", { title: "Store sales", answerType: "chart", evidence: ["e0"], baseline: "x" }, ctx({ question: "Net sales by store last week as a bar chart" }));
    expect(drawn.verdict.attachable).toBe(true);
    expect(drawn.verdict.spec!.chartType).toBe("bar");
    expect(drawn.verdict.spec!.chartData![0]).toEqual({ label: "s1", value: 4412000 });
  });

  it("names the evidence range when an id is not in the ledger", () => {
    const out = buildProposedCard("add", { title: "Store sales", evidence: ["e4"], baseline: "x" }, ctx());
    expect(out.verdict.errors[0]).toMatch(/e4 is not in the evidence ledger \(in the ledger: e0…e0\)/);
  });

  it("every card carries a baseline: a new store tile with none gets an Average row from the rows shown, and is attachable", () => {
    const out = buildProposedCard("add", { title: "Store sales", evidence: ["e0"] }, ctx());
    expect(out.verdict.attachable).toBe(true);
    const rows = out.verdict.spec!.tableData!;
    expect(rows.map((r) => r["Store"])).toEqual(["s1", "s2", "s3", "Average"]);
    // (44.12 + 43.90 + 21.00) / 3 lakh
    expect(figureOf(rows[3]!["Net Sales"])).toBeCloseTo(3634000, -4);
  });

  it("entity rows come largest first whatever order the executor returned, the Average row last; the online store reads 'Web Channel'", () => {
    const shuffled = byStore({
      series: [
        { store_id: "s3", net_sales: 2100000 },
        { store_id: "web", net_sales: 3000000 },
        { store_id: "s1", net_sales: 4412000 },
        { store_id: "s2", net_sales: 4390000 },
      ],
    });
    const out = buildProposedCard("add", { title: "Store sales", evidence: ["e0"] }, ctx({ ledger: [shuffled] }));
    expect(out.verdict.attachable).toBe(true);
    expect(out.verdict.spec!.tableData!.map((r) => r["Store"])).toEqual(["s1", "s2", "Web Channel", "s3", "Average"]);
  });

  it("a stock snapshot tile (no window) gets the store-average row too", () => {
    const snapshot = byStore({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] }, label: "Stock value by store" });
    const out = buildProposedCard("add", { title: "Stock by store", evidence: ["e0"] }, ctx({ ledger: [snapshot], question: "Stock by store now" }));
    expect(out.verdict.attachable).toBe(true);
    expect(out.verdict.spec!.tableData!.at(-1)!["Store"]).toBe("Average");
  });

  it("a card that already has a baseline column is left as it is", () => {
    const out = buildProposedCard(
      "replace",
      { title: "Store sales vs baseline" },
      {
        question: "Rename it",
        ledger: [],
        seeded: { ...seeded, answer: { ...seeded.answer, tableData: [{ Store: "Indiranagar", "Net Sales": "₹44.1L", "vs baseline": "+4.2%" }, { Store: "Whitefield", "Net Sales": "₹43.9L", "vs baseline": "-1.0%" }] } },
      },
    );
    expect(out.verdict.attachable).toBe(true);
    expect(out.verdict.spec!.tableData).toHaveLength(2);
  });

  it("a date-scoped single number with no comparison has no baseline — an error naming how to add one; a named baseline must be in the card", () => {
    const one: MetricResult = { call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }, status: "ok", label: "Net Sales (₹) (last 7d)", value: 17900000 };
    const bare = buildProposedCard("add", { title: "Net sales · 7 days", evidence: ["e0"] }, ctx({ ledger: [one] }));
    expect(bare.verdict.errors.join(" ")).toMatch(/the card has no baseline — run its comparison beside it/);
    const named = buildProposedCard("replace", { title: "Net sales · 7 days", evidence: ["e0"], baseline: "same week last year" }, ctx({ ledger: [one] }));
    expect(named.verdict.errors.join(" ")).toMatch(/spec\.baseline names "same week last year" but the card holds no such column or row/);
    const withChange = buildProposedCard("add", { title: "Net sales · 7 days", evidence: ["e0"] }, ctx({ ledger: [{ ...one, change: 400000, changePct: 2.3 }] }));
    expect(withChange.verdict.attachable).toBe(true);
  });

  it("single numbers read by the metric's display name, not the call string; two windows of one measure are a comparison, not averaged", () => {
    const now: MetricResult = { call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }, status: "ok", label: "v4_trading_day.net_sales (last 7d)", value: 17900000 };
    const before: MetricResult = { ...now, call: { ...now.call, dateRange: { lastNDays: 7, offsetDays: 7 } }, label: "v4_trading_day.net_sales (last 7d, 7 days earlier)", value: 17000000 };
    const out = buildProposedCard("add", { title: "Net sales · two weeks", evidence: ["e0", "e1"] }, ctx({ ledger: [now, before] }));
    expect(out.verdict.attachable).toBe(true);
    const rows = out.verdict.spec!.tableData!;
    expect(rows.map((r) => r["Measure"])).toEqual(["Net Sales (₹) · last 7 days", "Net Sales (₹) · last 7 days, 7 days earlier"]);
    expect(rows).toHaveLength(2);
  });

  it("columns match loosely (the answer's names against the code's) and an unknown one never fails the card", () => {
    const loose = buildProposedCard("add", { title: "Store sales vs last week", evidence: ["e0", "e1"], columns: ["Store", "Net Sales", "Net Sales last week"] }, ctx({ ledger: [byStore(), lastWeek] }));
    expect(loose.verdict.attachable).toBe(true);
    expect(Object.keys(loose.verdict.spec!.tableData![0]!)[0]).toBe("Store");
    const unknown = buildProposedCard("add", { title: "Store sales", evidence: ["e0"], columns: ["Store", "Footfall"] }, ctx());
    expect(unknown.verdict.errors.join(" ")).not.toMatch(/not on this card/);
    expect(unknown.verdict.attachable).toBe(true);
    expect(Object.keys(unknown.verdict.spec!.tableData![0]!)).toEqual(["Store", "Net Sales"]);
  });

  it("a placeholder column repeated down every row is an error (a stored tile carrying one)", () => {
    const stale: SeededTile = {
      ...seeded,
      answer: {
        ...seeded.answer,
        tableData: [
          { Store: "Indiranagar", "Net Sales": "₹44.1L", Baseline: "No baseline available" },
          { Store: "Whitefield", "Net Sales": "₹43.9L", Baseline: "No baseline available" },
        ],
      },
    };
    const out = buildProposedCard("replace", { title: "Store sales" }, { question: "Rename it", ledger: [], seeded: stale });
    expect(out.verdict.errors.join(" ")).toMatch(/placeholder/);
  });
});

describe("buildProposedCard — multi-series charts, built from cited evidence only (ask-chart-types, 15-Sep)", () => {
  it("citing the current breakdown and its baseline (offsetDays) builds a 2-series chart, paired by label — never invented", () => {
    const out = buildProposedCard(
      "add",
      { title: "Store sales vs last week", answerType: "chart", chartType: "bar", evidence: ["e0", "e1"] },
      ctx({ ledger: [byStore(), lastWeek], question: "Net sales by store, this week vs last week, as a bar chart" }),
    );
    expect(out.verdict.errors).toEqual([]);
    expect(out.verdict.attachable).toBe(true);
    const spec = out.verdict.spec!;
    expect(spec.chartType).toBe("bar");
    // Two distinct series names (the metric repeats, so the window
    // disambiguates the second one) — never the same name twice.
    expect(spec.chartSeries).toHaveLength(2);
    expect(spec.chartSeries![0]).not.toBe(spec.chartSeries![1]);
    expect(spec.chartData).toEqual([
      { label: "s1", value: 4412000, values: [4412000, 4000000] },
      { label: "s2", value: 4390000, values: [4390000, 4500000] },
      { label: "s3", value: 2100000, values: [2100000, 2000000] },
    ]);
  });

  it("errors clearly, naming what is missing, when the cited breakdowns don't share the same labels — never invents a value to fill the gap", () => {
    const differentStores = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } },
      label: "Net Sales (₹) by store_id (prior 7d)",
      series: [
        { store_id: "s1", net_sales: 4000000 },
        { store_id: "s4", net_sales: 1000000 },
        { store_id: "s3", net_sales: 2000000 },
      ],
    });
    const out = buildProposedCard(
      "add",
      { title: "Store sales vs last week", answerType: "chart", chartType: "bar", evidence: ["e0", "e1"] },
      ctx({ ledger: [byStore(), differentStores], question: "Net sales by store, this week vs last week, as a bar chart" }),
    );
    expect(out.verdict.attachable).toBe(false);
    expect(out.verdict.errors.join(" ")).toMatch(/does not cover the same entities\/days in every series/);
  });

  it("pairs stores by label when the baseline breakdown comes back in a different order (16-Sep)", () => {
    const reordered = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } },
      label: "Net Sales (₹) by store_id (prior 7d)",
      series: [
        { store_id: "s2", net_sales: 4500000 },
        { store_id: "s1", net_sales: 4000000 },
        { store_id: "s3", net_sales: 2000000 },
      ],
    });
    const out = buildProposedCard(
      "add",
      { title: "Store sales vs last week", answerType: "chart", chartType: "bar", evidence: ["e0", "e1"] },
      ctx({ ledger: [byStore(), reordered], question: "Net sales by store, this week vs last week, as a bar chart" }),
    );
    expect(out.verdict.errors).toEqual([]);
    expect(out.verdict.spec!.chartData).toEqual([
      { label: "s1", value: 4412000, values: [4412000, 4000000] },
      { label: "s2", value: 4390000, values: [4390000, 4500000] },
      { label: "s3", value: 2100000, values: [2100000, 2000000] },
    ]);
  });

  it("pairs a dated series with its same-days-last-week baseline day by day, labelled with the current dates (16-Sep)", () => {
    const daily = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 3 } },
      label: "Net Sales (₹) by date",
      series: [
        { date: "2026-09-12", net_sales: 300 },
        { date: "2026-09-10", net_sales: 100 },
        { date: "2026-09-11", net_sales: 200 },
      ],
    });
    const prior = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 3, offsetDays: 7 } },
      label: "Net Sales (₹) by date (prior week)",
      series: [
        { date: "2026-09-03", net_sales: 90 },
        { date: "2026-09-04", net_sales: 190 },
        { date: "2026-09-05", net_sales: 290 },
      ],
    });
    const out = buildProposedCard(
      "add",
      { title: "Daily sales vs last week", answerType: "chart", chartType: "line", evidence: ["e0", "e1"] },
      ctx({ ledger: [daily, prior], question: "Daily net sales vs the same days last week as a line chart" }),
    );
    expect(out.verdict.errors).toEqual([]);
    expect(out.verdict.spec!.chartType).toBe("line");
    expect(out.verdict.spec!.chartData).toEqual([
      { label: "2026-09-10", value: 100, values: [100, 90] },
      { label: "2026-09-11", value: 200, values: [200, 190] },
      { label: "2026-09-12", value: 300, values: [300, 290] },
    ]);
  });

  it("names stacked parts by the tool's columns, else by the filter that differs — never 'X' and 'X · same window' (16-Sep, ct-05)", () => {
    const part = (filters: unknown, rows: { category: string; category_sales: number }[]) =>
      byStore({ call: { table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { lastNDays: 30 }, filters: filters as never }, label: "Category Sales (₹) by category", series: rows });
    const retail = part([{ op: "in", column: "store_id", value: ["s1", "s2"] }], [{ category: "Candles", category_sales: 300 }, { category: "Bags", category_sales: 280 }]);
    const web = part([{ op: "eq", column: "store_id", value: "web" }], [{ category: "Bags", category_sales: 48 }, { category: "Candles", category_sales: 49 }]);
    const q = "Stacked bar of category sales, retail vs web, last 30 days";
    const withCols = buildProposedCard("add", { title: "Category sales by channel", answerType: "chart", chartType: "stacked_bar", evidence: ["e0", "e1"], columns: ["Category", "Retail Sales", "Web Sales"] }, ctx({ ledger: [retail, web], question: q }));
    expect(withCols.verdict.spec!.chartSeries).toEqual(["Retail Sales", "Web Sales"]);
    const noCols = buildProposedCard("add", { title: "Category sales by channel", answerType: "chart", chartType: "stacked_bar", evidence: ["e0", "e1"] }, ctx({ ledger: [retail, web], question: q }));
    const names = noCols.verdict.spec!.chartSeries!;
    expect(names[1]).toMatch(/web/i);
    expect(names[1]).not.toMatch(/last 30 days/);
  });

  it("caps series by chart type (hbar: 2, bar: 3) and refuses over the cap", () => {
    const third = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 14 } },
      label: "Net Sales (₹) by store_id (14 days earlier)",
    });
    const overHbar = buildProposedCard(
      "add",
      { title: "Store sales vs last week", answerType: "chart", chartType: "hbar", evidence: ["e0", "e1", "e2"] },
      ctx({ ledger: [byStore(), lastWeek, third], question: "Net sales by store as a horizontal bar chart" }),
    );
    expect(overHbar.verdict.attachable).toBe(false);
    expect(overHbar.verdict.errors.join(" ")).toMatch(/allows at most 2 series/);
  });

  it("a stacked chart refuses the same metric over different date ranges — that is a baseline, not a part of a whole", () => {
    const out = buildProposedCard(
      "add",
      { title: "Store sales vs last week", answerType: "chart", chartType: "stacked_bar", evidence: ["e0", "e1"] },
      ctx({ ledger: [byStore(), lastWeek], question: "Net sales by store, stacked" }),
    );
    expect(out.verdict.attachable).toBe(false);
    expect(out.verdict.errors.join(" ")).toMatch(/needs PARTS OF ONE WHOLE, not a baseline/);
  });
});

describe("buildProposedCard — a presentation edit on a tile", () => {
  it("re-arranges the tile's stored figures (seeded e0) with no ledger at all", () => {
    const out = buildProposedCard("replace", { title: "Net sales by store · 7 days", answerType: "chart", chartType: "bar", evidence: ["e0"] }, { question: "Make it a bar chart", ledger: [], seeded });
    expect(out.presentationOnly).toBe(true);
    expect(out.verdict.attachable).toBe(true);
    expect(out.verdict.spec!.chartData).toEqual([
      { label: "Indiranagar", value: 4410000 },
      { label: "Whitefield", value: 4390000 },
      { label: "HSR Layout", value: 2100000 },
    ]);
    expect(out.verdict.spec!.metricCalls).toEqual(seeded.calls);
    expect(out.verdict.spec!.sourceQuestion).toBe(seeded.sourceQuestion);
  });

  it("with no evidence named, a replace on a tile turn IS the tile's stored evidence", () => {
    const out = buildProposedCard("replace", { columns: ["Net Sales", "Store"] }, { question: "Put the sales column first", ledger: [], seeded });
    // Figures first is the wrong way round — the orientation rule catches it.
    expect(out.presentationOnly).toBe(true);
    expect(out.verdict.errors.join(" ")).toMatch(/put the entity or date column first/);
  });

  it("refuses to mix the tile's stored ids with new results", () => {
    const out = buildProposedCard("replace", { title: "Store sales", evidence: ["e0", "e1"] }, { question: "Add last week", ledger: [lastWeek], seeded });
    expect(out.verdict.errors[0]).toMatch(/mixes the tile's stored ids with new results/);
  });

  it("ledger ids start after the seeded ones", () => {
    const out = buildProposedCard("replace", { title: "Store sales · prior week", evidence: ["e1"] }, { question: "Swap to the week before", ledger: [lastWeek], seeded });
    expect(out.presentationOnly).toBe(false);
    expect(out.verdict.attachable).toBe(true);
    expect(out.verdict.spec!.metricCalls).toEqual([lastWeek.call]);
  });
});

describe("proposeCard — placement", () => {
  it("a plain Ask add proposes the card and no board (the client opens the picker)", async () => {
    const p = await proposeCard({ action: "add", reason: "Pin the ranking", spec: { title: "Store sales", evidence: ["e0"], baseline: "x" } }, ctx());
    expect(p.attachable).toBe(true);
    expect(p.boardProposal).toMatchObject({ action: "add", boardSlug: null, reason: "Pin the ranking" });
  });

  it("replace on a board resolves a NAMED tile by title", async () => {
    const d = deps([{ cardId: "c1", title: "Store sales ranking" }, { cardId: "c2", title: "Discount share" }]);
    const p = await proposeCard(
      { action: "replace", target: { title: "the store sales ranking tile" }, reason: "Weekly view", spec: { title: "Store sales · 7 days", evidence: ["e0"] } },
      ctx({ editTarget: { kind: "board", ref: "b1" }, deps: d }),
    );
    expect(p.attachable).toBe(true);
    expect(p.boardProposal).toMatchObject({ action: "replace", boardSlug: "b1", targetCardId: "c1", targetTitle: "Store sales ranking" });
  });

  it("replace with no target named lets the route's similarity scoring decide (add when nothing is close)", async () => {
    const d = deps([{ cardId: "c2", title: "Discount share", answer: { tableData: [{ Category: "x" }], boardCard: { spec: { sourceQuestion: "discount share by category" } } } }]);
    const p = await proposeCard({ action: "replace", reason: "r", spec: { title: "Store sales · 7 days", evidence: ["e0"] } }, ctx({ editTarget: { kind: "board", ref: "b1" }, deps: d }));
    expect(p.action).toBe("add");
    expect(p.boardProposal?.action).toBe("add");
  });

  it("a named tile that is not on the board is an error that lists what is", async () => {
    const d = deps([{ cardId: "c2", title: "Discount share" }]);
    const p = await proposeCard({ action: "remove", target: { title: "stock tile" }, reason: "r" }, ctx({ editTarget: { kind: "board", ref: "b1" }, deps: d }));
    expect(p.attachable).toBe(false);
    expect(p.errors[0]).toMatch(/no tile on this board matches "stock tile" — the editable tiles are "Discount share"/);
  });

  it("remove from a tile context targets the tile the ref names", async () => {
    const d = deps([{ cardId: "c9", title: "Stock cover" }]);
    const p = await proposeCard({ action: "remove", reason: "Not needed" }, ctx({ editTarget: { kind: "tile", ref: "b1:c9" }, deps: d }));
    expect(p.boardProposal).toMatchObject({ action: "remove", boardSlug: "b1", targetCardId: "c9", targetTitle: "Stock cover", similarity: 1 });
  });

  it("move needs a direction; replace on a spec-authored tile is refused", async () => {
    const d = deps([{ cardId: "c9", title: "Stock cover" }]);
    const noDir = await proposeCard({ action: "move", reason: "r" }, ctx({ editTarget: { kind: "tile", ref: "b1:c9" }, deps: d }));
    expect(noDir.errors[0]).toMatch(/move needs a direction/);
    const specTile = await proposeCard({ action: "replace", reason: "r" }, { question: "Make it a bar chart", ledger: [], seeded, editTarget: { kind: "tile", ref: "b1:template-tile" }, deps: d });
    expect(specTile.attachable).toBe(false);
    expect(specTile.errors.join(" ")).toMatch(/not an ask-created tile/);
  });

  it("an unknown action is refused", async () => {
    const p = await proposeCard({ action: "rename", reason: "r" }, ctx());
    expect(p.errors[0]).toMatch(/action must be one of add, replace, remove, move/);
  });
});

describe("proposalReply", () => {
  it("says the app shows it for approval, and on a failure whether a retry is left", async () => {
    const ok = await proposeCard({ action: "add", reason: "r", spec: { title: "Store sales", evidence: ["e0"], baseline: "x" } }, ctx());
    expect(proposalReply(ok, { final: false })).toMatchObject({ attachable: true, note: expect.stringContaining("never perform it") });
    const bad = await proposeCard({ action: "add", reason: "r", spec: { title: "Store sales", evidence: ["e7"] } }, ctx());
    expect(proposalReply(bad, { final: false })["hint"]).toMatch(/call propose_card once more/);
    expect(proposalReply(bad, { final: true })["hint"]).toMatch(/Do not call propose_card again/);
  });
});

describe("figureOf (the tile's own chart toggle parse)", () => {
  it("reads ₹ lakh / crore, commas and percents", () => {
    expect(figureOf("₹44.1L")).toBe(4410000);
    expect(figureOf("₹1.20Cr")).toBe(12000000);
    expect(figureOf("1,234")).toBe(1234);
    expect(figureOf("12%")).toBe(12);
    expect(Number.isNaN(figureOf("Indiranagar"))).toBe(true);
  });
});
