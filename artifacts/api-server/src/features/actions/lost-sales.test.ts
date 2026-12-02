/** §19.3 — reading the registry's rows back and setting them against the gap. Pure. */
import { describe, expect, it } from "vitest";
import { gapOf, lostSalesCall, lostSalesFromSeries } from "./lost-sales.js";
import { storeTarget } from "./investigation-target.js";

describe("lostSalesCall", () => {
  it("asks the ONE registry metric for the store's SKUs at zero over the item's own window", () => {
    expect(lostSalesCall(storeTarget("Malleshwaram"))).toEqual({
      table: "v4_inventory_snapshot",
      metric: "stockout_lost_sales",
      dimension: ["sku_id"],
      filters: [{ column: "store_id", op: "eq", value: "Malleshwaram" }],
      dateRange: { lastNDays: 7 },
    });
  });

  it("is null for a target with no store — the estimate is a store-level quantity", () => {
    expect(lostSalesCall({ table: "sku_weekly_sales", metric: "sku_units_sold", filters: [{ column: "sku_name", op: "eq", value: "x" }], windowDays: 28, entityLabel: "x" })).toBeNull();
  });
});

describe("gapOf", () => {
  it("prefers the premise check's gap to baseline, else window over window", () => {
    const totalDelta = { current: 420_000, prior: 500_000, delta: -80_000, pctChange: -16 };
    expect(gapOf({ totalDelta, anomalyCheck: { observed: 420_000, expected: 450_000, deviationPct: -6.7, typicalDeviationPct: 3, isAnomalous: true } })).toBe(-30_000);
    expect(gapOf({ totalDelta })).toBe(-80_000);
  });
});

describe("lostSalesFromSeries", () => {
  const rows = [
    { sku_id: "sku-bottles-tumblers-15", sku_name: "Bottle Graphic", value: 56_605.2, zero_days: 7, instock_days: 24, velocity_per_day: 10.79, price_inr: 749.3, estimable: true },
    { sku_id: "sku-new-01", _name: "New SKU", value: 0, zero_days: 3, instock_days: 2, velocity_per_day: null, price_inr: null, estimable: false },
    { sku_id: "sku-candles-01", sku_name: "Belly Pot Candle - Pink", value: 57_712.75, zero_days: 7, instock_days: 28, velocity_per_day: 17.29, price_inr: 476.96, estimable: true },
  ];

  it("keeps every SKU at zero, counts only the estimable ones, largest first, share against a shortfall", () => {
    const ls = lostSalesFromSeries(rows, -2_239_829, 7);
    expect(ls.items.map((i) => [i.skuName, i.estInr])).toEqual([
      ["Belly Pot Candle - Pink", 57_712.75],
      ["Bottle Graphic", 56_605.2],
      ["New SKU", null],
    ]);
    expect(ls.items[2]).toMatchObject({ zeroDays: 3, instockDays: 2, velocityPerDay: null, priceInr: null });
    expect(ls.totalInr).toBeCloseTo(114_317.95, 2);
    expect(ls.gapInr).toBe(-2_239_829);
    expect(ls.pctOfGap).toBe(5.1);
  });

  it("carries no share when the gap is not a shortfall, or when nothing is estimable", () => {
    expect(lostSalesFromSeries(rows, 1_200_000, 7).pctOfGap).toBeNull();
    expect(lostSalesFromSeries(rows, null, 7).pctOfGap).toBeNull();
    const none = lostSalesFromSeries([rows[1]!], -80_000, 7);
    expect(none.totalInr).toBe(0);
    expect(none.pctOfGap).toBeNull();
    expect(none.items).toHaveLength(1);
  });

  it("an empty series is a real zero — no seller sat at zero", () => {
    expect(lostSalesFromSeries([], -80_000, 7)).toEqual({ windowDays: 7, items: [], totalInr: 0, gapInr: -80_000, pctOfGap: null });
    expect(lostSalesFromSeries(undefined, -80_000, 7).items).toEqual([]);
  });

  it("drops rows it cannot name or count rather than inventing a SKU", () => {
    expect(lostSalesFromSeries([{ value: 10, zero_days: 2 }, { sku_name: "X", value: 10 }], -80_000, 7).items).toEqual([]);
  });
});
