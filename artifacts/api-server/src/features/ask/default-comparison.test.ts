/**
 * The default comparison (ASK_DEFAULT_COMPARISON, founder spec 9-Oct-2026):
 * the window rule, the metric's comparison kind, the planner-side builder and
 * the executor's same-units figures. Pure — no model, no data service.
 */
import { describe, expect, it } from "vitest";
import { proseFigures } from "./window-line.js";
import {
  withoutDefaultComparison,
  comparisonWindowFor,
  comparisonIntent,
  comparisonKindOf,
  defaultComparisonWindow,
  planHasComparison,
  withDefaultComparison,
} from "./default-comparison.js";
import { attachSameUnitComparisons, metricNoteLines, metricOwnGotchas, sameUnitsLines, type MetricCall, type MetricResult } from "./metric-tool.js";
import type { MetricDef } from "./semantic-layer/schema.js";

const sales = (dateRange: MetricCall["dateRange"], dimension?: string[]): MetricCall => ({ table: "v4_trading_day", metric: "net_sales", ...(dimension ? { dimension } : {}), dateRange });

describe("comparisonKindOf", () => {
  it("reads a SUM as additive, a ratio as a ratio, and a declared rule first", () => {
    expect(comparisonKindOf("v4_trading_day", "net_sales")).toBe("additive");
    expect(comparisonKindOf("fact_web_event", "website_conversion_rate")).toBe("ratio");
    // COUNT(DISTINCT order_id) would be no default by kind; the metric declares it additive
    expect(comparisonKindOf("fact_order_line", "orders")).toBe("additive");
    expect(comparisonKindOf("v4_trading_day", "no_such_metric")).toBeNull();
  });
});

describe("defaultComparisonWindow", () => {
  it("1 day → the 7 days before; 2–7 days → the 30 days before; longer → the previous equal period", () => {
    expect(defaultComparisonWindow({ lastNDays: 1 })).toEqual({ lastNDays: 7, offsetDays: 1 });
    expect(defaultComparisonWindow({ lastNDays: 7 })).toEqual({ lastNDays: 30, offsetDays: 7 });
    expect(defaultComparisonWindow({ lastNDays: 14 })).toEqual({ lastNDays: 14, offsetDays: 14 });
    expect(defaultComparisonWindow({ start: "2026-10-04", end: "2026-10-04" })).toEqual({ start: "2026-09-27", end: "2026-10-03" });
    expect(defaultComparisonWindow({ start: "2026-09-21", end: "2026-09-27" })).toEqual({ start: "2026-08-22", end: "2026-09-20" });
    expect(defaultComparisonWindow({ calendarMonths: 1 })).toEqual({ calendarMonths: 1, offsetMonths: 1 });
  });

  it("gives none for a window that is already a comparison, or month to date", () => {
    expect(defaultComparisonWindow({ lastNDays: 1, offsetDays: 7 })).toBeNull();
    expect(defaultComparisonWindow({ mtd: true })).toBeNull();
    expect(defaultComparisonWindow(undefined)).toBeNull();
  });
});

describe("comparisonIntent", () => {
  it("takes the planner's reading, with 'no comparison' always winning", () => {
    expect(comparisonIntent("net sales yesterday", "default")).toBe("default");
    expect(comparisonIntent("net sales yesterday vs last week", "named")).toBe("named");
    expect(comparisonIntent("net sales yesterday, no comparison", "default")).toBe("none");
  });
  it("falls back to the words: a window is not a named comparison", () => {
    expect(comparisonIntent("What were our net sales last month?")).toBe("default");
    expect(comparisonIntent("How did net sales yesterday compare with the same day last week?")).toBe("named");
  });
});

describe("withDefaultComparison", () => {
  it("appends the same call over the default window for the headline calls", () => {
    const out = withDefaultComparison([sales({ lastNDays: 1 })], "default");
    expect(out.added).toEqual([sales({ lastNDays: 7, offsetDays: 1 })]);
    expect(out.calls).toHaveLength(2);
  });

  it("keeps the dimension: the comparison call is the same breakdown", () => {
    const out = withDefaultComparison([sales({ start: "2026-10-04", end: "2026-10-04" }, ["product_title"])], "default");
    expect(out.added[0]).toEqual(sales({ start: "2026-09-27", end: "2026-10-03" }, ["product_title"]));
  });

  it("adds nothing for a named comparison, no comparison, a plan that already compares, or a trend", () => {
    expect(withDefaultComparison([sales({ lastNDays: 1 })], "named").added).toEqual([]);
    expect(withDefaultComparison([sales({ lastNDays: 1 })], "none").added).toEqual([]);
    const own = [sales({ lastNDays: 1 }), sales({ lastNDays: 1, offsetDays: 7 })];
    expect(planHasComparison(own)).toBe(true);
    expect(withDefaultComparison(own, "default").added).toEqual([]);
    expect(withDefaultComparison([sales({ lastNDays: 30 }, ["date"])], "default").added).toEqual([]);
  });

  it("covers at most two headline calls and never passes the call cap", () => {
    const calls = [sales({ lastNDays: 1 }), { ...sales({ lastNDays: 1 }), metric: "gross_sales" }];
    expect(withDefaultComparison(calls, "default").added).toHaveLength(2);
    expect(withDefaultComparison(calls, "default", 3).calls).toHaveLength(3);
  });
});

const ok = (call: MetricCall, value: number | null, start: string, end: string, series?: Record<string, unknown>[]): MetricResult =>
  ({ status: "ok", call, value, label: `Net Sales (₹), ${start}..${end}`, window: { start, end }, ...(series ? { series } : {}) }) as MetricResult;

describe("attachSameUnitComparisons", () => {
  it("sets a 1-day total against the 7-day daily average, never against the 7-day total", () => {
    const res = attachSameUnitComparisons([
      ok(sales({ start: "2026-10-04", end: "2026-10-04" }), 81315.51, "2026-10-04", "2026-10-04"),
      ok(sales({ start: "2026-09-27", end: "2026-10-03" }), 457521.82, "2026-09-27", "2026-10-03"),
    ]);
    expect(res[0]!.sameUnits).toMatchObject({ basis: "per_day", own: 81315.51, other: 65360.26, ownDays: 1, otherDays: 7, change: 15955.25, changePct: 24.41, otherIndex: 1 });
    expect(res[1]!.sameUnits).toBeUndefined();
    expect(sameUnitsLines(res[0]!)[0]).toContain("against a daily average of 65360.26");
  });

  it("compares months of different lengths per day", () => {
    const res = attachSameUnitComparisons([
      ok(sales({ calendarMonths: 1 }), 1459912.46, "2026-09-01", "2026-09-30"),
      ok(sales({ calendarMonths: 1, offsetMonths: 1 }), 1484911.51, "2026-08-01", "2026-08-31"),
    ]);
    expect(res[0]!.sameUnits).toMatchObject({ own: 48663.75, other: 47900.37, ownDays: 30, otherDays: 31 });
  });

  it("compares a ratio with the same ratio, in percentage points", () => {
    const conv: MetricCall = { table: "fact_web_event", metric: "website_conversion_rate", dateRange: { start: "2026-09-28", end: "2026-09-28" } };
    const res = attachSameUnitComparisons([
      { ...ok(conv, 2.62, "2026-09-28", "2026-09-28"), label: "Website Conversion Rate (%)" },
      { ...ok({ ...conv, dateRange: { start: "2026-09-21", end: "2026-09-27" } }, 2.05, "2026-09-21", "2026-09-27"), label: "Website Conversion Rate (%)" },
    ]);
    expect(res[0]!.sameUnits).toMatchObject({ basis: "ratio", own: 2.62, other: 2.05, change: 0.57 });
    expect(sameUnitsLines(res[0]!)[0]).toContain("percentage points");
  });

  it("puts each row's prior daily average and both shares beside a breakdown", () => {
    const by = ["product_title"];
    const res = attachSameUnitComparisons([
      ok(sales({ start: "2026-10-04", end: "2026-10-04" }, by), null, "2026-10-04", "2026-10-04", [
        { product_title: "Super Hero", value: 300 },
        { product_title: "New Kit", value: 100 },
      ]),
      ok(sales({ start: "2026-09-27", end: "2026-10-03" }, by), null, "2026-09-27", "2026-10-03", [
        { product_title: "Super Hero", value: 1400 },
        { product_title: "Old Kit", value: 700 },
      ]),
    ]);
    expect(res[0]!.series).toEqual([
      { product_title: "Super Hero", value: 300, prior_per_day: 200, share_pct: 75, prior_share_pct: 66.67 },
      { product_title: "New Kit", value: 100, prior_per_day: 0, share_pct: 25, prior_share_pct: 0 },
    ]);
    expect(sameUnitsLines(res[0]!)[0]).toContain("prior_per_day");
  });

  it("leaves equal-window and overlapping calls alone", () => {
    const res = attachSameUnitComparisons([
      ok(sales({ lastNDays: 7 }), 100, "2026-09-28", "2026-10-04"),
      ok(sales({ lastNDays: 30 }), 300, "2026-09-05", "2026-10-04"),
    ]);
    expect(res[0]!.sameUnits).toBeUndefined();
  });
});

describe("metric gotchas in the prompts (ASK_METRIC_GOTCHAS)", () => {
  const m = (name: string, gotchas: string[]) => ({ name, gotchas }) as unknown as MetricDef;
  it("the planner index prints only the gotchas one metric alone carries", () => {
    const t = { gotchas: ["table note"], metrics: [m("a", ["shared", "table note"]), m("b", ["shared", "read orders, not this"])] };
    expect(metricOwnGotchas(t, t.metrics[0]!)).toBe("");
    expect(metricOwnGotchas(t, t.metrics[1]!)).toBe(" — NOTE: read orders, not this");
  });
  it("the gathered block prints nothing with the flag off", () => {
    expect(metricNoteLines(ok(sales({ lastNDays: 1 }), 1, "2026-10-04", "2026-10-04"), new Set())).toEqual([]);
  });
});

describe("distinct counts (regression check, 9-Oct)", () => {
  const customers = (dateRange: MetricCall["dateRange"]): MetricCall => ({ table: "v4_customer_day", metric: "identified_customers", dateRange });
  it("a COUNT_DISTINCT metric with no declared rule is compared with the previous equal period, never per day", () => {
    expect(comparisonKindOf("fact_web_event", "unique_visitors_never_declared")).toBeNull();
    const call: MetricCall = { table: "fact_order_line", metric: "orders", dateRange: { calendarMonths: 1 } };
    expect(comparisonWindowFor(call)).toEqual({ calendarMonths: 1, offsetMonths: 1 });
  });
  it("prints a distinct count against the previous period as it is", () => {
    const res = attachSameUnitComparisons([
      { status: "ok", call: customers({ calendarMonths: 1 }), value: 2960, label: "New customers", window: { start: "2026-09-01", end: "2026-09-30" } } as MetricResult,
      { status: "ok", call: customers({ calendarMonths: 1, offsetMonths: 1 }), value: 2787, label: "New customers", window: { start: "2026-08-01", end: "2026-08-31" } } as MetricResult,
    ]);
    expect(comparisonKindOf("v4_customer_day", "identified_customers")).toBe("period");
    expect(res[0]!.sameUnits).toMatchObject({ basis: "period", own: 2960, other: 2787, change: 173 });
    expect(sameUnitsLines(res[0]!)[0]).toContain("never put per day");
  });
});

describe("regression fixes (9-Oct round 2)", () => {
  it("a breakdown over N days gets the prior scaled to N days, never a per-day figure beside a total", () => {
    const by = ["customer_type"];
    const res = attachSameUnitComparisons([
      ok(sales({ calendarMonths: 1 }, by), null, "2026-09-01", "2026-09-30", [{ customer_type: "Repeat", value: 300 }, { customer_type: "Fresh", value: 2700 }]),
      ok(sales({ calendarMonths: 1, offsetMonths: 1 }, by), null, "2026-08-01", "2026-08-31", [{ customer_type: "Repeat", value: 310 }, { customer_type: "Fresh", value: 3100 }]),
    ]);
    expect(res[0]!.series![0]).toEqual({ customer_type: "Repeat", value: 300, prior_scaled_to_30_days: 300, share_pct: 10, prior_share_pct: 9.09 });
    expect(res[0]!.series![0]).not.toHaveProperty("per_day");
  });
  it("the anomaly gate sees the plan without the default comparison's calls", () => {
    const main = sales({ lastNDays: 30 });
    const twin = sales({ lastNDays: 30, offsetDays: 30 });
    const plan = { metricCalls: [main, twin], comparison: { calls: [twin] } };
    expect(withoutDefaultComparison(plan).metricCalls).toEqual([main]);
    expect(withoutDefaultComparison({ metricCalls: [main] }).metricCalls).toEqual([main]);
  });
  it("a many-part plan gets one comparison", () => {
    const calls = [sales({ lastNDays: 1 }), { ...sales({ lastNDays: 1 }), metric: "gross_sales" }, { table: "fact_order_line", metric: "orders", dateRange: { lastNDays: 1 } }];
    expect(withDefaultComparison(calls, "default").added).toHaveLength(1);
  });
  it("reads owner figures with K / L", () => {
    expect(proseFigures("₹46.6K per day, ₹14.85L in August, 2,960 customers")).toEqual([46600, 1485000, 2960]);
  });
});
