/**
 * §19.2 — every factor lands in exactly one bucket, and the bucket is the
 * engine's own verdict, never re-derived. Pure: no executor, no DB.
 */
import { describe, expect, it } from "vitest";
import type { DriverCheck, Investigation } from "../ask/rca-engine.js";
import { anythingContributes, classifyChecks, classifyDriver, driverConsistent, STOCKOUT_DRIVER } from "./classify-checks.js";
import type { StockoutLostSales } from "./types.js";

const RCA_BUDGETS = { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 } as Investigation["budgets"];

function base(over: Partial<Investigation>): Investigation {
  return {
    primaryMetric: "v4_trading_day.net_sales",
    window: "last 7 days vs the 7 days before",
    totalDelta: { current: 420_000, prior: 500_000, delta: -80_000, pctChange: -16 },
    dimensionsScanned: [],
    dimensionsSkipped: [],
    hypotheses: [],
    outcome: "inconclusive",
    priorsUsed: 0,
    budgets: RCA_BUDGETS,
    ...over,
  };
}

const driver = (over: Partial<DriverCheck>): DriverCheck => ({
  metric: "v4_trading_day.bills",
  displayName: "Bills",
  kind: "component",
  direction: "same",
  relationship: "…",
  current: 1200,
  prior: 1400,
  pctChange: -14.3,
  status: "ok",
  ...over,
});

const inv = base({});

describe("driverConsistent — the engine's own direction rule", () => {
  it("a 'same' driver must move with the primary, an 'inverse' one against it", () => {
    expect(driverConsistent({ direction: "same", pctChange: -10 }, -16)).toBe(true);
    expect(driverConsistent({ direction: "same", pctChange: +3 }, -16)).toBe(false);
    expect(driverConsistent({ direction: "inverse", pctChange: +51 }, -16)).toBe(true);
    expect(driverConsistent({ direction: "inverse", pctChange: -5 }, -16)).toBe(false);
    expect(driverConsistent({ direction: "same", pctChange: null }, -16)).toBe(false);
    expect(driverConsistent({ direction: "same", pctChange: -10 }, null)).toBe(false);
  });
});

describe("classifyDriver — one bucket per driver check", () => {
  it("anomalous in the declared direction → contributes, against its own baseline", () => {
    expect(classifyDriver(driver({ anomalous: true, deviationPct: -12 }), inv)).toEqual({
      factor: "Bills",
      kind: "component",
      outcome: "contributes",
      detail: "−12.0% vs its own baseline",
    });
  });

  it("anomalous but the other way → ruled out, and says it moved the other way", () => {
    const c = classifyDriver(driver({ displayName: "Average Bill Value (₹)", metric: "v4_trading_day.avg_bill_value", pctChange: 1, anomalous: true, deviationPct: 4.2 }), inv);
    expect(c).toMatchObject({ outcome: "ruled-out", detail: "+4.2% vs its own baseline — moved the other way" });
  });

  it("within its own range → ruled out (a positive finding)", () => {
    expect(classifyDriver(driver({ anomalous: false }), inv)).toMatchObject({ outcome: "ruled-out", detail: "within its normal range" });
  });

  it("no baseline of its own → inconclusive, never silently ruled out", () => {
    expect(classifyDriver(driver({ anomalous: undefined, pctChange: 3.1 }), inv)).toMatchObject({
      outcome: "inconclusive",
      detail: "+3.1% vs the window before — no baseline of its own",
    });
    expect(classifyDriver(driver({ anomalous: undefined, pctChange: null, prior: null }), inv)).toMatchObject({ outcome: "inconclusive", detail: "no figure for the window before" });
  });

  it("unavailable → not measurable (a declared driver with no figure)", () => {
    expect(classifyDriver(driver({ status: "unavailable", current: null, prior: null, pctChange: null }), inv)).toMatchObject({
      outcome: "not-measurable",
      detail: "declared driver — no figure for this window",
    });
  });

  describe("the stock-out driver takes its bucket from the §19.3 estimate when it ran", () => {
    const stockout = driver({ metric: STOCKOUT_DRIVER, displayName: "Stock-out Rate %", kind: "influence", direction: "inverse", current: 6.2, prior: 4.1, pctChange: 51.2 });
    const ls = (over: Partial<StockoutLostSales>): StockoutLostSales => ({ windowDays: 7, items: [], totalInr: 0, gapInr: -80_000, pctOfGap: null, ...over });

    it("no seller at zero → ruled out, physically", () => {
      expect(classifyDriver(stockout, inv, ls({}))).toEqual({
        factor: "Stock-out Rate %",
        kind: "influence",
        outcome: "ruled-out",
        detail: "no proven seller sat at zero stock this window",
      });
    });

    it("an estimable item → contributes in the estimate's own register, with its share of the gap", () => {
      const c = classifyDriver(
        stockout,
        inv,
        ls({ items: [{ skuName: "Bottle Graphic", zeroDays: 7, instockDays: 24, velocityPerDay: 10.8, priceInr: 749, estInr: 56_605 }], totalInr: 56_605, pctOfGap: 70.8 }),
      );
      expect(c).toEqual({ factor: "Stock-out Rate %", kind: "estimate", outcome: "contributes", detail: "an estimated ₹56.6k foregone — roughly 70.8% of the gap (estimate, not verified)" });
    });

    it("a share under 1% says 'under 1', and no shortfall carries no share at all", () => {
      const item = { skuName: "X", zeroDays: 1, instockDays: 28, velocityPerDay: 1, priceInr: 100, estInr: 100 };
      expect(classifyDriver(stockout, inv, ls({ items: [item], totalInr: 100, pctOfGap: 0.1 })).detail).toBe("an estimated ₹100 foregone — roughly under 1% of the gap (estimate, not verified)");
      expect(classifyDriver(stockout, inv, ls({ items: [item], totalInr: 100, gapInr: 20_000, pctOfGap: null })).detail).toBe("an estimated ₹100 foregone (estimate, not verified)");
    });

    it("items at zero but with too little history → inconclusive, not counted", () => {
      const c = classifyDriver(stockout, inv, ls({ items: [{ skuName: "New SKU", zeroDays: 3, instockDays: 2, velocityPerDay: null, priceInr: null, estInr: null }] }));
      expect(c).toMatchObject({ outcome: "inconclusive", detail: "1 SKU sat at zero but too little in-stock history to estimate" });
    });

    it("without the estimate it is classified like any other driver", () => {
      expect(classifyDriver({ ...stockout, anomalous: true, deviationPct: 40 }, inv)).toMatchObject({ kind: "influence", outcome: "contributes" });
      expect(classifyDriver(stockout, inv)).toMatchObject({ outcome: "inconclusive" });
    });
  });
});

describe("classifyChecks — drivers, verified slices, absent factors", () => {
  it("segments follow the verification verdict; unverified hypotheses are not 'checked'", () => {
    const checks = classifyChecks(
      base({
        hypotheses: [
          { rank: 1, statement: "…", dimension: "occasion_code", contributorKey: "friendship_day", verification: { verdict: "supported", contributionPct: 150, detail: "…" } },
          { rank: 2, statement: "…", dimension: "weekday", contributorKey: "Sat", verification: { verdict: "refuted", contributionPct: 4, detail: "…" } },
          { rank: 3, statement: "…", dimension: "category [via order_lines.category_sales]", contributorKey: "Candles", verification: { verdict: "inconclusive", contributionPct: 18, detail: "…" } },
          { rank: 4, statement: "…", dimension: "zone", contributorKey: "South" },
        ],
      }),
    );
    expect(checks).toEqual([
      { factor: 'occasion code "friendship_day"', kind: "segment", outcome: "contributes", detail: "150% of the move" },
      { factor: 'weekday "Sat"', kind: "segment", outcome: "ruled-out", detail: "4% of the move" },
      { factor: 'category (via order lines.category sales) "Candles"', kind: "segment", outcome: "inconclusive", detail: "18% of the move" },
    ]);
  });

  it("declared unmeasured factors are stated as not measurable, after everything checked", () => {
    const checks = classifyChecks(base({ driverChecks: [driver({ anomalous: false })] }), {
      unmeasured: [
        { factor: "Footfall", reason: "no visitor-count data" },
        { factor: "Weather", reason: "no weather feed" },
      ],
    });
    expect(checks.map((c) => [c.factor, c.outcome, c.kind])).toEqual([
      ["Bills", "ruled-out", "component"],
      ["Footfall", "not-measurable", "absent"],
      ["Weather", "not-measurable", "absent"],
    ]);
    expect(checks[1]!.detail).toBe("no visitor-count data");
    expect(anythingContributes(checks)).toBe(false);
  });
});
