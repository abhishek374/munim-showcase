/**
 * Board-card contract unit tests — the versioned emission contract that
 * decides whether one-click "Add to board" is offered. Pure code.
 * Phase 0 of the LangGraph migration: pin the contract before refactoring.
 */
import { describe, it, expect } from "vitest";
import { buildBoardCardSpec, BOARD_CARD_CONTRACT_VERSION, validateComponentEmission } from "./board-card-contract.js";
import type { AskResult } from "./ask-service.js";
import type { MetricCall } from "./metric-tool.js";

// A real dictionary metric: the legacy orders.daily_sales fixture died with the CSV universe (8-Sep-2026).
const realMetric = { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales" };

const result = (over: Record<string, unknown>): AskResult =>
  ({
    answer: "answer",
    answerType: "table",
    chartType: null,
    tableData: [
      { store: "A", sales: 1 },
      { store: "B", sales: 2 },
    ],
    chartData: null,
    spec: { name: "Sales by store", metrics: [realMetric] },
    ...over,
  }) as unknown as AskResult;

describe("buildBoardCardSpec", () => {
  it("attaches a valid table answer and copies the data into a versioned spec", () => {
    const calls: MetricCall[] = [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] }];
    const verdict = buildBoardCardSpec(result({}), "sales by store", calls);
    expect(verdict.attachable).toBe(true);
    expect(verdict.spec).toMatchObject({
      contractVersion: BOARD_CARD_CONTRACT_VERSION,
      title: "Sales by store",
      answerType: "table",
      sourceQuestion: "sales by store",
      metricCalls: calls,
    });
    expect(verdict.spec?.metrics).toEqual([realMetric]);
  });

  it("omits metricCalls when none were executed (contract v1 optional field)", () => {
    const verdict = buildBoardCardSpec(result({}), "q");
    expect(verdict.attachable).toBe(true);
    expect(verdict.spec).not.toHaveProperty("metricCalls");
  });

  it("rejects prose answers — nothing to render on a tile", () => {
    const verdict = buildBoardCardSpec(result({ answerType: "prose" }), "q");
    expect(verdict.attachable).toBe(false);
    expect(verdict.errors.some((e) => e.includes("prose has nothing to render"))).toBe(true);
  });

  it("rejects empty or ragged tableData", () => {
    expect(buildBoardCardSpec(result({ tableData: [] }), "q").errors).toContain(
      "answerType is table but tableData is empty",
    );
    const ragged = buildBoardCardSpec(result({ tableData: [{ store: "A", sales: 1 }, { store: "B" }] }), "q");
    expect(ragged.errors.some((e) => e.includes("do not share one key set"))).toBe(true);
  });

  it("rejects chart answers with empty or non-numeric chartData", () => {
    expect(
      buildBoardCardSpec(result({ answerType: "chart", chartData: [] }), "q").errors,
    ).toContain("answerType is chart but chartData is empty");
    const nan = buildBoardCardSpec(
      result({ answerType: "chart", chartData: [{ label: "x", value: Number.NaN }] }),
      "q",
    );
    expect(nan.errors).toContain("chartData contains non-numeric values");
  });

  it("rejects a missing title and filters invented metric refs", () => {
    const noTitle = buildBoardCardSpec(result({ spec: { name: "  ", metrics: [realMetric] } }), "q");
    expect(noTitle.errors.some((e) => e.includes("needs a title"))).toBe(true);

    const invented = buildBoardCardSpec(
      result({ spec: { name: "T", metrics: [{ table: "v4_trading_day", metricName: "made_up", displayLabel: "X" }] } }),
      "q",
    );
    expect(invented.attachable).toBe(false);
    expect(invented.errors).toContain("no valid dictionary metric refs in spec.metrics");
  });

  it("passes a valid sectioned_table component+slots through onto the spec", () => {
    const slots = {
      columns: [
        { key: "store", label: "Store", type: "text" },
        { key: "sales", label: "Sales", type: "num" },
      ],
    };
    const verdict = buildBoardCardSpec(
      result({ spec: { name: "Sales by store", metrics: [realMetric], component: "sectioned_table", slots } }),
      "q",
    );
    expect(verdict.attachable).toBe(true);
    expect(verdict.spec?.component).toBe("sectioned_table");
    expect(verdict.spec?.slots).toEqual(slots);
  });

  it("degrades (drops component+slots, stays attachable) when slots are invalid", () => {
    // A column key that isn't in tableData — an invented column, refused.
    const bad = buildBoardCardSpec(
      result({
        spec: {
          name: "T",
          metrics: [realMetric],
          component: "sectioned_table",
          slots: { columns: [{ key: "not_a_real_key", label: "X", type: "num" }] },
        },
      }),
      "q",
    );
    expect(bad.attachable).toBe(true); // still a valid table card
    expect(bad.spec).not.toHaveProperty("component");
    expect(bad.spec).not.toHaveProperty("slots");
  });
});

describe("validateComponentEmission", () => {
  const rows = [{ store: "A", sales: 1 }];
  it("accepts a real component with columns whose keys exist in the rows", () => {
    const out = validateComponentEmission(
      "sectioned_table",
      { columns: [{ key: "store", label: "Store", type: "text" }] },
      rows,
    );
    expect(out.component).toBe("sectioned_table");
  });
  it("drops an unregistered component id", () => {
    expect(validateComponentEmission("not_a_component", { columns: [] }, rows)).toEqual({});
  });
  it("drops empty or invented columns", () => {
    expect(validateComponentEmission("sectioned_table", { columns: [] }, rows)).toEqual({});
    expect(
      validateComponentEmission("sectioned_table", { columns: [{ key: "ghost", label: "G" }] }, rows),
    ).toEqual({});
  });
  it("drops a registered-but-not-yet-emittable component", () => {
    expect(validateComponentEmission("stat_band", { stats: [] }, rows)).toEqual({});
  });
  it("drops a section whose filterKey isn't a real row key", () => {
    const out = validateComponentEmission(
      "sectioned_table",
      {
        columns: [{ key: "store", label: "Store" }],
        sections: [{ id: "s", title: "S", filterKey: "ghost", filterValue: "x" }],
      },
      rows,
    );
    expect(out).toEqual({});
  });

  it("accepts ranked_action_list with columns in the rows + a total", () => {
    const out = validateComponentEmission(
      "ranked_action_list",
      { columns: [{ key: "store", label: "Store" }, { key: "sales", label: "Sales", type: "num" }], total: { label: "Total", value: "₹3L" } },
      rows,
    );
    expect(out.component).toBe("ranked_action_list");
  });

  it("accepts stat_band + summary_queue with authored values (no rows needed)", () => {
    const sb = validateComponentEmission("stat_band", { stats: [{ label: "Sales", value: "₹1.2Cr" }] }, null);
    expect(sb.component).toBe("stat_band");
    const sq = validateComponentEmission("summary_queue", { items: [{ headline: "Restock Marvel Flask" }] }, null);
    expect(sq.component).toBe("summary_queue");
  });

  it("drops stat_band with no stats and summary_queue with no items", () => {
    expect(validateComponentEmission("stat_band", { stats: [] }, null)).toEqual({});
    expect(validateComponentEmission("summary_queue", { items: [{ line: "no headline" }] }, null)).toEqual({});
  });

  it("accepts scorecard_table when periodKey + columns are real row keys", () => {
    const scRows = [{ week: "W1", sales: 1, cover: 45 }];
    const out = validateComponentEmission(
      "scorecard_table",
      {
        periodKey: "week",
        columns: [
          { key: "sales", label: "Sales", format: "inr" },
          { key: "cover", label: "Cover", format: "days", colour: { rule: "band", lo: 55, hi: 65 } },
        ],
      },
      scRows,
    );
    expect(out.component).toBe("scorecard_table");
  });

  it("drops scorecard_table whose periodKey isn't a real row key", () => {
    const scRows = [{ week: "W1", sales: 1 }];
    expect(
      validateComponentEmission("scorecard_table", { periodKey: "ghost", columns: [{ key: "sales", label: "Sales" }] }, scRows),
    ).toEqual({});
  });

  it("accepts dual_table binding each table to a real executed dataset, and returns them", () => {
    const datasets = [
      { name: "d0", rows: [{ sku: "A", oos: 3 }] },
      { name: "d1", rows: [{ sku: "B", sales: 99 }] },
    ];
    const slots = {
      tables: [
        { title: "Out of stock", dataset: "d0", columns: [{ key: "sku", label: "SKU" }, { key: "oos", label: "OOS", format: "int" }] },
        { title: "Top sellers", dataset: "d1", columns: [{ key: "sku", label: "SKU" }, { key: "sales", label: "Sales", format: "inr" }] },
      ],
    };
    const out = validateComponentEmission("dual_table", slots, null, datasets);
    expect(out.component).toBe("dual_table");
    expect(out.datasets?.map((d) => d.name)).toEqual(["d0", "d1"]);
  });

  it("drops dual_table that references a missing dataset, isn't exactly two, or invents a column", () => {
    const datasets = [{ name: "d0", rows: [{ sku: "A" }] }];
    const two = (tables: unknown) => validateComponentEmission("dual_table", { tables }, null, datasets);
    // missing dataset d1
    expect(two([{ dataset: "d0", columns: [{ key: "sku", label: "SKU" }] }, { dataset: "d1", columns: [{ key: "sku", label: "SKU" }] }])).toEqual({});
    // not exactly two
    expect(two([{ dataset: "d0", columns: [{ key: "sku", label: "SKU" }] }])).toEqual({});
    // invented column
    expect(two([{ dataset: "d0", columns: [{ key: "ghost", label: "G" }] }, { dataset: "d0", columns: [{ key: "sku", label: "SKU" }] }])).toEqual({});
  });

  it("accepts faceted_table (2+ tables) and rejects a single-table one", () => {
    const datasets = [
      { name: "d0", rows: [{ v: "Red", n: 1 }] },
      { name: "d1", rows: [{ v: "Blue", n: 2 }] },
    ];
    const ok = validateComponentEmission(
      "faceted_table",
      { tables: [
        { title: "Colour", dataset: "d0", columns: [{ key: "v", label: "Value" }, { key: "n", label: "N", format: "int" }] },
        { title: "Size", dataset: "d1", columns: [{ key: "v", label: "Value" }, { key: "n", label: "N", format: "int" }] },
      ] },
      null,
      datasets,
    );
    expect(ok.component).toBe("faceted_table");
    expect(ok.datasets?.length).toBe(2);
    // a single facet isn't a faceted table
    expect(validateComponentEmission("faceted_table", { tables: [{ dataset: "d0", columns: [{ key: "v", label: "V" }] }] }, null, datasets)).toEqual({});
  });

  it("accepts monthly_snapshot with month rows + metric keys, drops a bad metric key", () => {
    const months = [{ mo: "Jun", cover: 55, aged: 4, running: 0 }, { mo: "Jul", cover: 61, aged: 5, running: 1 }];
    const ok = validateComponentEmission(
      "monthly_snapshot",
      { monthKey: "mo", runningKey: "running", metrics: [
        { key: "cover", label: "Days of cover", format: "days" },
        { key: "aged", label: "Aged %", format: "pct", colour: { rule: "ceiling", value: 10 } },
      ] },
      months,
    );
    expect(ok.component).toBe("monthly_snapshot");
    expect(validateComponentEmission("monthly_snapshot", { monthKey: "mo", metrics: [{ key: "ghost", label: "X" }] }, months)).toEqual({});
  });

  it("accepts row_drill_panel with real columns + detailColumns", () => {
    const rows = [{ occ: "Diwali", days: 12, uplift: 30 }];
    const ok = validateComponentEmission(
      "row_drill_panel",
      { columns: [{ key: "occ", label: "Occasion" }, { key: "days", label: "In", format: "int" }], detailColumns: [{ key: "uplift", label: "Uplift", format: "pct" }] },
      rows,
    );
    expect(ok.component).toBe("row_drill_panel");
    expect(validateComponentEmission("row_drill_panel", { columns: [{ key: "occ", label: "Occ" }], detailColumns: [{ key: "ghost", label: "X" }] }, rows)).toEqual({});
  });

  it("accepts a structurally-valid band_columns_chart, drops an empty one", () => {
    const ok = validateComponentEmission(
      "band_columns_chart",
      { nowHour: 16, channels: [{ label: "Overall", hours: [{ hour: 10, actual: 5, lo: 3, hi: 8 }] }] },
      null,
    );
    expect(ok.component).toBe("band_columns_chart");
    expect(validateComponentEmission("band_columns_chart", { channels: [] }, null)).toEqual({});
    expect(validateComponentEmission("band_columns_chart", { channels: [{ label: "X", hours: [] }] }, null)).toEqual({});
  });

  it("accepts a cumulative_line_chart with panels + latest, drops one missing latest", () => {
    const ok = validateComponentEmission(
      "cumulative_line_chart",
      { panels: [{ title: "Week", note: "", from: "2026-08-01", to: "2026-08-07", tickEvery: 1 }], latest: "2026-08-05", actual: {}, forecast: {} },
      null,
    );
    expect(ok.component).toBe("cumulative_line_chart");
    expect(validateComponentEmission("cumulative_line_chart", { panels: [{ title: "W", from: "a", to: "b" }] }, null)).toEqual({});
  });
});

describe("buildBoardCardSpec — non-tabular component makes a prose answer attachable", () => {
  const proseStatBand = (): AskResult =>
    ({
      answer: "Three headline KPIs.",
      answerType: "prose",
      chartType: null,
      tableData: null,
      chartData: null,
      spec: {
        name: "Inventory KPIs",
        metrics: [realMetric],
        component: "stat_band",
        slots: { stats: [{ label: "Capital in stock", value: "₹19.8Cr" }] },
      },
    }) as unknown as AskResult;

  it("attaches a prose answer when it carries a valid stat_band component", () => {
    const verdict = buildBoardCardSpec(proseStatBand(), "kpis");
    expect(verdict.attachable).toBe(true);
    expect(verdict.spec?.component).toBe("stat_band");
    // A non-tabular component card still stores a valid answerType marker.
    expect(verdict.spec?.answerType).toBe("table");
  });
});
