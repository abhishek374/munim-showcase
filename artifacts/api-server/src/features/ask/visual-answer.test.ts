import { describe, expect, it } from "vitest";
import { CHART_TYPES, normalizeAnswerCards, normalizeChartData, normalizeVisualAnswer, parseChartType, shapeChart } from "./visual-answer.js";

describe("normalizeVisualAnswer", () => {
  it("preserves a valid chart when Gemini mislabeled it as prose", () => {
    expect(
      normalizeVisualAnswer({
        answerType: "prose",
        chartType: "line",
        chartData: [
          { label: "2026-08-01", value: 1200 },
          { label: "2026-08-02", value: "1450" },
        ],
      }),
    ).toEqual({
      answerType: "chart",
      chartType: "line",
      chartSeries: null,
      tableData: null,
      chartData: [
        { label: "2026-08-01", value: 1200 },
        { label: "2026-08-02", value: 1450 },
      ],
    });
  });

  it("uses valid chart data when chartType contradicts a table label", () => {
    expect(
      normalizeVisualAnswer({
        answerType: "table",
        chartType: "bar",
        chartData: [{ label: "Store A", value: 20 }],
      }),
    ).toMatchObject({
      answerType: "chart",
      chartType: "bar",
      chartData: [{ label: "Store A", value: 20 }],
    });
  });

  it("degrades a partly malformed series instead of showing incomplete data", () => {
    expect(
      normalizeVisualAnswer({
        answerType: "chart",
        chartType: "line",
        chartData: [
          { label: "valid", value: 12 },
          { label: "nan", value: Number.NaN },
          { label: "infinite", value: Number.POSITIVE_INFINITY },
          { label: "", value: 13 },
        ],
      }),
    ).toEqual({
      answerType: "prose",
      chartType: null,
      chartSeries: null,
      tableData: null,
      chartData: null,
    });
  });

  it("degrades empty or malformed visual data to prose", () => {
    expect(
      normalizeVisualAnswer({
        answerType: "chart",
        chartType: "line",
        chartData: [{ label: "bad", value: "not-a-number" }],
      }),
    ).toEqual({
      answerType: "prose",
      chartType: null,
      chartSeries: null,
      tableData: null,
      chartData: null,
    });
  });

  it("parseChartType accepts exactly the five types, else null", () => {
    for (const t of CHART_TYPES) expect(parseChartType(t)).toBe(t);
    expect(parseChartType("pie")).toBeNull();
    expect(parseChartType(undefined)).toBeNull();
    expect(parseChartType(42)).toBeNull();
  });

  it("normalizes every one of the five chart types with a single series", () => {
    for (const chartType of CHART_TYPES) {
      const out = normalizeVisualAnswer({
        answerType: "chart",
        chartType,
        chartData: [
          { label: "A", value: 10 },
          { label: "B", value: 20 },
          { label: "C", value: 5 },
        ],
      });
      expect(out.answerType).toBe("chart");
      expect(out.chartSeries).toBeNull();
      expect(out.chartData).toHaveLength(3);
      expect(out.chartData!.every((p) => p.values === undefined)).toBe(true);
    }
  });

  it("accepts a valid multi-series chart — chartSeries + values[0] === value", () => {
    const out = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "bar",
      chartSeries: ["This week", "Last week"],
      chartData: [
        { label: "Jayanagar", value: 100, values: [100, 90] },
        { label: "Indiranagar", value: 80, values: [80, 85] },
      ],
    });
    expect(out.chartType).toBe("bar");
    expect(out.chartSeries).toEqual(["This week", "Last week"]);
    expect(out.chartData).toEqual([
      { label: "Jayanagar", value: 100, values: [100, 90] },
      { label: "Indiranagar", value: 80, values: [80, 85] },
    ]);
  });

  it("a malformed multi-series payload degrades to the first series, never to nothing", () => {
    // Length mismatch.
    const mismatch = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "bar",
      chartSeries: ["A", "B"],
      chartData: [{ label: "x", value: 1, values: [1] }, { label: "y", value: 2, values: [2, 3] }],
    });
    expect(mismatch.chartSeries).toBeNull();
    // shapeChart then sorts the degraded (single-series) non-dated bar by value desc.
    expect(mismatch.chartData).toEqual([{ label: "y", value: 2 }, { label: "x", value: 1 }]);

    // Non-finite entry.
    const nonFinite = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "bar",
      chartSeries: ["A", "B"],
      chartData: [{ label: "x", value: 1, values: [1, Number.NaN] }],
    });
    expect(nonFinite.chartSeries).toBeNull();

    // values[0] !== value.
    const mismatchedPrimary = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "line",
      chartSeries: ["A", "B"],
      chartData: [{ label: "x", value: 1, values: [9, 2] }, { label: "y", value: 3, values: [3, 4] }],
    });
    expect(mismatchedPrimary.chartSeries).toBeNull();
    // Degrading keeps each point's declared primary series (values[0]) when present.
    expect(mismatchedPrimary.chartData).toEqual([{ label: "x", value: 9 }, { label: "y", value: 3 }]);

    // Too many series for line/bar (>3).
    const tooMany = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "bar",
      chartSeries: ["A", "B", "C", "D"],
      chartData: [{ label: "x", value: 1, values: [1, 2, 3, 4] }, { label: "y", value: 5, values: [5, 6, 7, 8] }],
    });
    expect(tooMany.chartSeries).toBeNull();
    expect(tooMany.chartType).toBe("bar");

    // Too many series for hbar (>2).
    const tooManyHbar = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "hbar",
      chartSeries: ["A", "B", "C"],
      chartData: [{ label: "x", value: 1, values: [1, 2, 3] }, { label: "y", value: 4, values: [4, 5, 6] }],
    });
    expect(tooManyHbar.chartSeries).toBeNull();

    // Stacked with fewer than 2 series degrades to bar.
    const stackedOne = normalizeVisualAnswer({
      answerType: "chart",
      chartType: "stacked_bar",
      chartData: [{ label: "x", value: 1 }, { label: "y", value: 2 }],
    });
    expect(stackedOne.chartType).toBe("bar");
    expect(stackedOne.chartSeries).toBeNull();
  });
});

describe("shapeChart — deterministic sort + auto-hbar", () => {
  it("sorts a non-dated bar/hbar/stacked_bar by value desc; stacked by the SUM of parts", () => {
    const bar = shapeChart("bar", [{ label: "Low", value: 5 }, { label: "High", value: 50 }, { label: "Mid", value: 20 }], null);
    expect(bar.points.map((p) => p.label)).toEqual(["High", "Mid", "Low"]);

    const stacked = shapeChart(
      "stacked_bar",
      [
        { label: "Low", value: 5, values: [5, 3] },
        { label: "High", value: 20, values: [20, 25] },
      ],
      ["Retail", "Web"],
    );
    // High sums to 45, Low sums to 8 — sorted by the sum, not the primary value.
    expect(stacked.points.map((p) => p.label)).toEqual(["High", "Low"]);
  });

  it("never re-sorts dated, weekday, month or hour labels", () => {
    const dated = shapeChart("bar", [{ label: "2026-08-02", value: 5 }, { label: "2026-08-01", value: 50 }], null);
    expect(dated.points.map((p) => p.label)).toEqual(["2026-08-02", "2026-08-01"]);

    const weekdays = shapeChart("bar", [{ label: "Tue", value: 5 }, { label: "Mon", value: 50 }], null);
    expect(weekdays.points.map((p) => p.label)).toEqual(["Tue", "Mon"]);

    const months = shapeChart("bar", [{ label: "Feb", value: 5 }, { label: "Jan", value: 50 }], null);
    expect(months.points.map((p) => p.label)).toEqual(["Feb", "Jan"]);

    const hours = shapeChart("bar", [{ label: "13:00", value: 5 }, { label: "9am", value: 50 }], null);
    expect(hours.points.map((p) => p.label)).toEqual(["13:00", "9am"]);
  });

  it("auto-converts a one-series non-dated bar with > 8 points to hbar", () => {
    const points = Array.from({ length: 9 }, (_, i) => ({ label: `Store ${i}`, value: i }));
    const out = shapeChart("bar", points, null);
    expect(out.chartType).toBe("hbar");
  });

  it("auto-converts a one-series non-dated bar with a label > 14 chars to hbar", () => {
    const out = shapeChart("bar", [{ label: "A Very Long Store Name", value: 1 }, { label: "B", value: 2 }], null);
    expect(out.chartType).toBe("hbar");
  });

  it("does not auto-convert a multi-series bar, a dated bar, or a chart already under the caps", () => {
    const multiSeries = shapeChart("bar", [{ label: "A Very Long Store Name Indeed", value: 1, values: [1, 2] }], ["A", "B"]);
    expect(multiSeries.chartType).toBe("bar");

    const short = shapeChart("bar", [{ label: "A", value: 1 }, { label: "B", value: 2 }], null);
    expect(short.chartType).toBe("bar");
  });

  it("normalizeChartData is exported and callable directly", () => {
    const out = normalizeChartData([{ label: "A", value: 1 }], null, "bar");
    expect(out.points).toEqual([{ label: "A", value: 1 }]);
    expect(out.chartSeries).toBeNull();
  });
});
describe("normalizeAnswerCards", () => {
  const aggregate = {
    title: "Network vs Target",
    answer: "MTD net sales stand at ₹9.70Cr against a 143% pace.",
    stats: [{ label: "MTD Sales", value: "₹9.70Cr" }, { label: "MTD Pace", value: 143 }],
    tableData: null,
    chartData: null,
    chartType: null,
  };
  const storeLevel = {
    title: "Store MTD vs Monthly Target",
    answer: "Koramangala leads at ₹1.42Cr against a ₹3.84Cr target.",
    stats: null,
    tableData: [{ Store: "Koramangala", "MTD Sales": "₹1.42Cr", Target: "₹3.84Cr" }],
    chartData: null,
    chartType: null,
  };

  it("keeps a valid two-card set, in the user's order", () => {
    const cards = normalizeAnswerCards([aggregate, storeLevel]);
    expect(cards).toHaveLength(2);
    expect(cards[0]!.title).toBe("Network vs Target");
    expect(cards[0]!.stats).toEqual([
      { label: "MTD Sales", value: "₹9.70Cr" },
      { label: "MTD Pace", value: "143" },
    ]);
    expect(cards[1]!.tableData).toHaveLength(1);
  });

  it("drops a card with no data of its own, and a set that shrinks below two", () => {
    const chromeOnly = { title: "Empty", answer: "Nothing to show.", stats: null, tableData: null, chartData: null };
    expect(normalizeAnswerCards([aggregate, chromeOnly])).toEqual([]);
    expect(normalizeAnswerCards([aggregate, chromeOnly, storeLevel])).toHaveLength(2);
  });

  it("returns [] for non-arrays, single cards, and title/answer-less entries", () => {
    expect(normalizeAnswerCards(undefined)).toEqual([]);
    expect(normalizeAnswerCards([aggregate])).toEqual([]);
    expect(normalizeAnswerCards([aggregate, { ...storeLevel, title: "  " }])).toEqual([]);
  });
});

describe("orderTableColumns", () => {
  it("moves the entity column to the front when a metric leads (Sales | Category defect)", () => {
    const t = normalizeVisualAnswer({
      answerType: "table",
      tableData: [
        { Sales: "₹4.06L", Category: "Candles & Fragrance" },
        { Sales: "₹3.72L", Category: "Home Decor" },
      ],
    });
    expect(Object.keys(t.tableData![0]!)).toEqual(["Category", "Sales"]);
    expect(t.tableData![0]!["Category"]).toBe("Candles & Fragrance");
  });

  it("leaves an already-ordered or all-numeric table untouched", () => {
    const ordered = normalizeVisualAnswer({
      answerType: "table",
      tableData: [{ Store: "Koramangala", Sales: "₹1.42Cr", Units: 818 }],
    });
    expect(Object.keys(ordered.tableData![0]!)).toEqual(["Store", "Sales", "Units"]);
    const numeric = normalizeVisualAnswer({
      answerType: "table",
      tableData: [{ A: 1000, B: 2000 }, { A: 3000, B: 4000 }],
    });
    expect(Object.keys(numeric.tableData![0]!)).toEqual(["A", "B"]);
  });

  it("a name-matched entity column wins even when its cells look numeric (store codes)", () => {
    const t = normalizeVisualAnswer({
      answerType: "table",
      tableData: [
        { Sales: "₹1.42Cr", Store: "101" },
        { Sales: "₹0.81Cr", Store: "102" },
      ],
    });
    expect(Object.keys(t.tableData![0]!)).toEqual(["Store", "Sales"]);
  });

  it("a prose-valued metric is not mistaken for the entity when a named entity exists", () => {
    const t = normalizeVisualAnswer({
      answerType: "table",
      tableData: [
        { "Run Rate / RV": "Not computable at grain_level", Channel: "Physical Stores" },
        { "Run Rate / RV": "Not computable at grain_level", Channel: "Web / Online" },
      ],
    });
    expect(Object.keys(t.tableData![0]!)).toEqual(["Channel", "Run Rate / RV"]);
  });

  it("orders card-set tables too", () => {
    const cards = normalizeAnswerCards([
      {
        title: "One", answer: "a.",
        tableData: [{ Sales: "₹1L", Store: "X" }, { Sales: "₹2L", Store: "Y" }],
      },
      {
        title: "Two", answer: "b.",
        stats: [{ label: "s", value: "1" }],
      },
    ]);
    expect(Object.keys(cards[0]!.tableData![0]!)).toEqual(["Store", "Sales"]);
  });
});
