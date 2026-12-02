import { describe, expect, it } from "vitest";
import { buildWaterfallBlock, humanizeKey, parseReportBlocks, promoteVisual, readableTitles, reportGate } from "./report-mode.js";
import type { MetricResult } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";
import type { Investigation } from "./rca-engine.js";

const plan = { metricCalls: [] } as unknown as PlannerResult;

function ok(partial: Omit<Partial<MetricResult>, "call"> & { call?: Partial<MetricResult["call"]> }): MetricResult {
  return {
    status: "ok",
    label: "test",
    ...partial,
    call: { table: "t", metric: "m", ...partial.call },
  } as MetricResult;
}

const storeBreakdown = ok({
  call: { dimension: ["store_id"] },
  series: [
    { store_id: "s1", value: 100000 },
    { store_id: "s2", value: 200000 },
    { store_id: "s3", value: 300000 },
    { store_id: "s4", value: 400000 },
    { store_id: "s5", value: 500000 },
  ],
});

const datedSeries = ok({
  call: { dimension: ["date"] },
  series: Array.from({ length: 8 }, (_, i) => ({ date: `2026-08-${String(10 + i).padStart(2, "0")}`, value: (i + 1) * 1000 })),
});

describe("reportGate", () => {
  it("stays closed for a single scalar answer", () => {
    expect(reportGate("q", plan, [ok({ value: 42 })], null).open).toBe(false);
  });

  it("stays closed on one signal alone (a lone breakdown)", () => {
    expect(reportGate("q", plan, [storeBreakdown], null).open).toBe(false);
  });

  it("opens on breakdown + dated series (two signals)", () => {
    const gate = reportGate("q", plan, [storeBreakdown, datedSeries], null);
    expect(gate.open).toBe(true);
    expect(gate.signals.length).toBeGreaterThanOrEqual(2);
  });

  it("opens when an investigation ran alongside 3+ calls", () => {
    const gate = reportGate(
      "q",
      plan,
      [ok({ value: 1 }), ok({ value: 2 }), ok({ value: 3 })],
      { dimensionsScanned: [], totalDelta: { current: 0, prior: 0, delta: 0, pctChange: null } } as unknown as Investigation,
    );
    expect(gate.open).toBe(true);
  });

  it("ignores failed calls when counting signals", () => {
    const failed = { ...storeBreakdown, status: "NOT_COMPUTABLE" as const };
    expect(reportGate("q", plan, [failed, datedSeries], null).open).toBe(false);
  });
});

describe("parseReportBlocks", () => {
  const gathered = [storeBreakdown, datedSeries];

  it("accepts a grounded stats + chart report", () => {
    const { blocks, dropped } = parseReportBlocks(
      [
        { kind: "stats", stats: [{ label: "Total", value: "₹15L" }, { label: "Stores", value: "5" }] },
        { kind: "chart", title: "Sales by store", chartType: "bar", data: storeBreakdown.series!.map((r) => ({ label: String(r["store_id"]), value: r["value"] as number })) },
      ],
      gathered,
      null,
    );
    expect(dropped).toEqual([]);
    expect(blocks.map((b) => b.kind)).toEqual(["stats", "chart"]);
  });

  it("drops a chart whose values match nothing the executor returned", () => {
    const { blocks, dropped } = parseReportBlocks(
      [
        { kind: "stats", stats: [{ label: "A", value: "1" }, { label: "B", value: "2" }] },
        { kind: "note", text: "bridge" },
        { kind: "chart", title: "Invented", chartType: "bar", data: [{ label: "x", value: 987654 }, { label: "y", value: 123456 }] },
      ],
      gathered,
      null,
    );
    expect(blocks.map((b) => b.kind)).toEqual(["stats", "note"]);
    expect(dropped.join(" ")).toMatch(/invented data/);
  });

  it("accepts lakh-scaled chart values (rounding + scale slack)", () => {
    const { blocks } = parseReportBlocks(
      [
        { kind: "note", text: "a" },
        { kind: "chart", title: "Scaled", chartType: "bar", data: [{ label: "s1", value: 1 * 1e5 }, { label: "s3", value: 3 * 1e5 }] },
      ],
      gathered,
      null,
    );
    expect(blocks.some((b) => b.kind === "chart")).toBe(true);
  });

  it("drops the whole report below the two-block minimum", () => {
    const { blocks, dropped } = parseReportBlocks(
      [{ kind: "note", text: "only one view" }],
      gathered,
      null,
    );
    expect(blocks).toEqual([]);
    expect(dropped.join(" ")).toMatch(/minimum/);
  });

  it("returns nothing quietly when blocks were not emitted", () => {
    expect(parseReportBlocks(undefined, gathered, null)).toEqual({ blocks: [], dropped: [] });
  });

  it("grounds against investigation contributor numbers too", () => {
    const inv = {
      totalDelta: { current: 900000, prior: 1200000, delta: -300000, pctChange: -25 },
      dimensionsScanned: [
        { dimension: "store_id", materiality: 0.8, topContributors: [{ key: "s7", current: 100000, prior: 350000, delta: -250000, shareOfDelta: 0.8 }] },
      ],
    } as unknown as Investigation;
    const { blocks } = parseReportBlocks(
      [
        { kind: "note", text: "why" },
        { kind: "chart", title: "Contribution", chartType: "bar", data: [{ label: "s7", value: -250000 }, { label: "total", value: -300000 }] },
      ],
      [],
      inv,
    );
    expect(blocks.some((b) => b.kind === "chart")).toBe(true);
  });
});

describe("promoteVisual", () => {
  it("promotes a one-measure entity table to a bar chart", () => {
    const result = {
      answerType: "table" as const,
      chartType: null,
      tableData: [
        { Store: "Jayanagar", Sales: 100 },
        { Store: "Koramangala", Sales: 200 },
        { Store: "Whitefield", Sales: 300 },
      ],
      chartData: null,
    };
    promoteVisual(result, [], "q");
    expect(result.answerType).toBe("chart");
    expect(result.chartType).toBe("bar");
    expect(result.chartData).toHaveLength(3);
    expect(result.tableData).toBeNull();
  });

  it("uses a line when the one-measure table is dated", () => {
    const result = {
      answerType: "table" as const,
      chartType: null,
      tableData: Array.from({ length: 6 }, (_, i) => ({ Date: `2026-08-${10 + i}`, Sales: i * 10 })),
      chartData: null,
    };
    promoteVisual(result, [], "q");
    expect(result.chartType).toBe("line");
  });

  it("leaves a genuinely multi-column table alone", () => {
    const result = {
      answerType: "table" as const,
      chartType: null,
      tableData: [
        { Store: "A", Sales: 1, Bills: 2 },
        { Store: "B", Sales: 3, Bills: 4 },
        { Store: "C", Sales: 5, Bills: 6 },
      ],
      chartData: null,
    };
    promoteVisual(result, [], "q");
    expect(result.answerType).toBe("table");
  });

  it("promotes bare prose to the executed dated series", () => {
    const result = { answerType: "prose" as const, chartType: null, tableData: null, chartData: null };
    promoteVisual(result, [datedSeries], "q");
    expect(result.answerType).toBe("chart");
    expect(result.chartType).toBe("line");
    expect(result.chartData).toHaveLength(8);
  });

  it("never overrides an existing block report or component", () => {
    const withBlocks = {
      answerType: "prose" as const,
      chartType: null,
      tableData: null,
      chartData: null,
      blocks: [{ kind: "note" as const, text: "x" }],
    };
    promoteVisual(withBlocks, [datedSeries], "q");
    expect(withBlocks.answerType).toBe("prose");

    const withComponent = {
      answerType: "prose" as const,
      chartType: null,
      tableData: null,
      chartData: null,
      spec: { component: "stat_band" },
    };
    promoteVisual(withComponent, [datedSeries], "q");
    expect(withComponent.answerType).toBe("prose");
  });
});

describe("numbersInText grounding via the snapshot", () => {
  it("accepts a chart whose values appear only in the snapshot text", () => {
    const snapshot = "NETWORK Yesterday: ₹19.4L across 11 stores. Daily: 2026-08-24 ₹18.2L, 2026-08-25 ₹19.4L, prior avg 1,940,000.";
    const { blocks, dropped } = parseReportBlocks(
      [
        { kind: "note", text: "trend" },
        { kind: "chart", title: "Daily sales", chartType: "line", data: [{ label: "24 Aug", value: 1820000 }, { label: "25 Aug", value: 1940000 }] },
      ],
      [],
      null,
      snapshot,
    );
    expect(dropped).toEqual([]);
    expect(blocks.some((b) => b.kind === "chart")).toBe(true);
  });
});

describe("promoteVisual — multi-series (2-3 numeric columns), gated by chartAsked (ask-chart-types, 15-Sep)", () => {
  const twoMeasureTable = {
    answerType: "table" as const,
    chartType: null,
    chartSeries: null as string[] | null,
    tableData: [
      { Store: "Jayanagar", "This week": 100, "Last week": 90 },
      { Store: "Koramangala", "This week": 200, "Last week": 220 },
      { Store: "Whitefield", "This week": 300, "Last week": 280 },
    ],
    chartData: null,
  };

  it("stays a table when the question did not ask for a chart", () => {
    const result = { ...twoMeasureTable, tableData: twoMeasureTable.tableData.map((r) => ({ ...r })) };
    promoteVisual(result, [], "Net sales by store, this week vs last week");
    expect(result.answerType).toBe("table");
  });

  it("becomes a 2-series bar chart, series named after the columns, when the question asked for a chart", () => {
    const result = { ...twoMeasureTable, tableData: twoMeasureTable.tableData.map((r) => ({ ...r })) };
    promoteVisual(result, [], "Net sales by store, this week vs last week, as a chart");
    expect(result.answerType).toBe("chart");
    expect(result.chartType).toBe("bar");
    expect(result.chartSeries).toEqual(["This week", "Last week"]);
    // shapeChart sorts a non-dated bar by its primary series value, desc.
    expect(result.chartData).toEqual([
      { label: "Whitefield", value: 300, values: [300, 280] },
      { label: "Koramangala", value: 200, values: [200, 220] },
      { label: "Jayanagar", value: 100, values: [100, 90] },
    ]);
    expect(result.tableData).toBeNull();
  });

  it("becomes a line when the label column is dated and there are 5+ rows", () => {
    const dated = {
      answerType: "table" as const,
      chartType: null,
      chartSeries: null as string[] | null,
      tableData: Array.from({ length: 6 }, (_, i) => ({ Date: `2026-08-${10 + i}`, Actual: i * 10, Baseline: i * 8 })),
      chartData: null,
    };
    promoteVisual(dated, [], "daily sales vs baseline as a trend");
    expect(dated.answerType).toBe("chart");
    expect(dated.chartType).toBe("line");
    expect(dated.chartSeries).toEqual(["Actual", "Baseline"]);
  });

  it("supports 3 numeric columns too", () => {
    const three = {
      answerType: "table" as const,
      chartType: null,
      chartSeries: null as string[] | null,
      tableData: [
        { Store: "A", X: 1, Y: 2, Z: 3 },
        { Store: "B", X: 4, Y: 5, Z: 6 },
        { Store: "C", X: 7, Y: 8, Z: 9 },
      ],
      chartData: null,
    };
    promoteVisual(three, [], "show X, Y and Z by store as a chart");
    expect(three.answerType).toBe("chart");
    expect(three.chartSeries).toEqual(["X", "Y", "Z"]);
  });
});

describe("report-mode chart blocks — the five types + series (ask-chart-types, 15-Sep)", () => {
  const gathered = [storeBreakdown, datedSeries];

  it("accepts each of the five chart types in a block (a single-series stacked type degrades to bar, per the spec)", () => {
    for (const chartType of ["line", "bar", "hbar", "stacked_bar", "stacked_area"] as const) {
      const { blocks, dropped } = parseReportBlocks(
        [
          { kind: "note", text: "x" },
          { kind: "chart", title: "T", chartType, data: storeBreakdown.series!.map((r) => ({ label: String(r["store_id"]), value: r["value"] as number })) },
        ],
        gathered,
        null,
      );
      expect(dropped).toEqual([]);
      const isStacked = chartType === "stacked_bar" || chartType === "stacked_area";
      expect(blocks.find((b) => b.kind === "chart")).toMatchObject({ chartType: isStacked ? "bar" : chartType });
    }
  });

  it("accepts a multi-series chart block with chartSeries + values, grounded per series", () => {
    const { blocks, dropped } = parseReportBlocks(
      [
        { kind: "note", text: "x" },
        {
          kind: "chart",
          title: "Sales by store",
          chartType: "bar",
          chartSeries: ["Current", "Prior"],
          data: storeBreakdown.series!.map((r) => ({
            label: String(r["store_id"]),
            value: r["value"] as number,
            values: [r["value"] as number, r["value"] as number],
          })),
        },
      ],
      gathered,
      null,
    );
    expect(dropped).toEqual([]);
    const chart = blocks.find((b) => b.kind === "chart");
    expect(chart).toMatchObject({ kind: "chart", chartSeries: ["Current", "Prior"] });
  });
});

describe("promoteVisual honours an explicit table request", () => {
  it("leaves a promotable table alone when the planner intent is 'table'", () => {
    const result = {
      answerType: "table" as const,
      chartType: null,
      tableData: [
        { Store: "A", Sales: 1 },
        { Store: "B", Sales: 2 },
        { Store: "C", Sales: 3 },
      ],
      chartData: null,
      intent: "table",
    };
    promoteVisual(result, [], "q");
    expect(result.answerType).toBe("table");
  });
});

describe("reportGate explicit ask", () => {
  it("opens on 'give me a report' even with one small result", () => {
    const gate = reportGate("Give me a report on yesterday's performance", plan, [ok({ value: 42 })], null);
    expect(gate.open).toBe(true);
    expect(gate.signals[0]).toMatch(/asked for a report/);
  });

  it("opens on 'as a chart and a table'", () => {
    expect(reportGate("show sales by store as a chart and the numbers in a table", plan, [ok({ value: 1 })], null).open).toBe(true);
  });

  it("does NOT open on 'give me insights' with thin data", () => {
    expect(reportGate("can you give me some insights?", plan, [ok({ value: 1 })], null).open).toBe(false);
  });

  it("explicit ask with NOTHING executed stays closed", () => {
    expect(reportGate("give me a report", plan, [], null).open).toBe(false);
  });
});

describe("buildWaterfallBlock", () => {
  const inv = (over: Record<string, unknown> = {}) => ({
    primaryMetric: "v4_trading_day.net_sales",
    window: "last 14 days vs the 14 days before",
    outcome: "explained",
    totalDelta: { current: 178439454, prior: 84247134, delta: 94192320, pctChange: 111.8 },
    dimensionsScanned: [
      { dimension: "grain_level", materiality: 1, topContributors: [{ key: "store", current: 0, prior: 0, delta: 94192320, shareOfDelta: 1 }] },
      { dimension: "store_id", materiality: 0.14, topContributors: [
        { key: "s2", current: 26448336, prior: 12982410, delta: 13465926, shareOfDelta: 0.14 },
        { key: "web", current: 22927189, prior: 10521729, delta: 12405460, shareOfDelta: 0.13 },
        { key: "s3", current: 21476045, prior: 10090420, delta: 11385625, shareOfDelta: 0.12 },
      ] },
    ],
    dimensionsSkipped: [], hypotheses: [], priorsUsed: 0, budgets: {},
    ...over,
  }) as unknown as Investigation;

  it("bridges prior → contributors → others → current, skipping the degenerate scan", () => {
    const block = buildWaterfallBlock(inv(), (k) => (k === "s2" ? "Koramangala" : k));
    expect(block?.kind).toBe("waterfall");
    if (block?.kind !== "waterfall") return;
    const labels = block.steps.map((s) => s.label);
    // the tautological single-contributor grain_level scan must not be chosen
    expect(labels).not.toContain("store");
    expect(labels[0]).toBe("Prior period");
    expect(labels[1]).toBe("Koramangala");
    expect(labels).toContain("Others (store id)");
    expect(labels[labels.length - 1]).toBe("Current period");
    // the bridge must ARRIVE: start + all deltas = end
    const sum = block.steps.reduce((acc, s) => (s.kind === "end" ? acc : s.kind === "start" ? s.value : acc + s.value), 0);
    expect(sum).toBe(block.steps[block.steps.length - 1]!.value);
  });

  it("titles the bridge with the metric's name, never its internal table.metric key", () => {
    const named = buildWaterfallBlock(inv(), undefined, "Net Sales");
    expect(named?.kind === "waterfall" && named.title).toBe("What moved Net Sales — last 14 days vs the 14 days before");
    const fallback = buildWaterfallBlock(inv());
    expect(fallback?.kind === "waterfall" && fallback.title).toBe("What moved Net sales — last 14 days vs the 14 days before");
  });

  it("omits Others when the stored contributors cover the delta", () => {
    const covered = inv();
    (covered.dimensionsScanned[1] as { topContributors: { delta: number }[] }).topContributors = [
      { key: "s2", current: 0, prior: 0, delta: 60000000, shareOfDelta: 0.6 },
      { key: "s3", current: 0, prior: 0, delta: 34192320, shareOfDelta: 0.4 },
    ] as never;
    const block = buildWaterfallBlock(covered);
    expect(block?.kind === "waterfall" && block.steps.some((s) => s.label.startsWith("Others"))).toBe(false);
  });

  it("returns null on inconclusive outcomes and zero deltas", () => {
    expect(buildWaterfallBlock(inv({ outcome: "inconclusive" }))).toBeNull();
    expect(buildWaterfallBlock(inv({ totalDelta: { current: 5, prior: 5, delta: 0, pctChange: 0 } }))).toBeNull();
  });

  it("handles negative contributors in a downward move", () => {
    const down = inv({
      totalDelta: { current: 80, prior: 100, delta: -20, pctChange: -20 },
      dimensionsScanned: [
        { dimension: "store_id", materiality: 0.8, topContributors: [
          { key: "s1", current: 10, prior: 25, delta: -15, shareOfDelta: 0.75 },
          { key: "s2", current: 20, prior: 25, delta: -5, shareOfDelta: 0.25 },
        ] },
      ],
    });
    const block = buildWaterfallBlock(down);
    expect(block?.kind === "waterfall" && block.steps.filter((s) => s.kind === "delta").every((s) => s.value < 0)).toBe(true);
  });
});

describe("readableTitles (saved answers captured before display-name titles)", () => {
  const names: Record<string, string> = { "meta_ads.meta_spend_below_breakeven": "Spend on Adsets Below Breakeven" };
  const saved = {
    answer: "Spend went from ₹0 to ₹16.5L on meta_ads.meta_spend_below_breakeven.",
    blocks: [
      { kind: "waterfall", title: "What moved meta_ads.meta_spend_below_breakeven — last 30 days vs the 30 days before", steps: [{ label: "Prior period", value: 0, kind: "start" }] },
      { kind: "chart", title: "Joined ROAS by Adset (Last 30 Days)", data: [{ label: "a.b_c", value: 2.16 }] },
      { kind: "table", title: "Rows from unknown_table.unknown_metric", rows: [] },
    ],
  };

  it("maps a registered key in a title to its display name, and touches nothing else", () => {
    const out = readableTitles(saved, (k) => names[k]);
    expect(out.blocks[0]!.title).toBe("What moved Spend on Adsets Below Breakeven — last 30 days vs the 30 days before");
    expect(out.blocks[1]).toEqual(saved.blocks[1]);
    expect(out.blocks[2]!.title).toBe("Rows from unknown_table.unknown_metric");
    expect(out.answer).toBe(saved.answer);
    expect(out.blocks[0]!.steps).toEqual(saved.blocks[0]!.steps);
  });

  it("humanizes a key when no display name is known", () => {
    expect(humanizeKey("v4_trading_day.net_sales")).toBe("Net sales");
    expect(humanizeKey("store_id")).toBe("Store id");
  });
});
