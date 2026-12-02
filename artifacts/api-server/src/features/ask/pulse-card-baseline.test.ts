/**
 * Planner-output shape: the pulse card standard's default baseline is
 * guaranteed in code (withPulseCardBaseline), not left to the prompt.
 * Pure — no model, no data service.
 */
import { describe, expect, it } from "vitest";
import { withPulseCardBaseline } from "./pulse-card-baseline.js";
import type { MetricCall } from "./metric-tool.js";

const skuSales: MetricCall = { table: "fact_order_line", metric: "online_net_sales", dimension: ["sku_id"], dateRange: { lastNDays: 1 } };
const skuUnits: MetricCall = { table: "fact_order_line", metric: "online_units", dimension: ["sku_id"], dateRange: { lastNDays: 1 } };
const total: MetricCall = { table: "fact_order_line", metric: "online_net_sales", dateRange: { lastNDays: 1 } };
const Q = "top ten SKUs yesterday: amount, share, unit price";

describe("withPulseCardBaseline", () => {
  it("appends the main breakdown call shifted back 7 days for a date-scoped pulse-card plan", () => {
    const out = withPulseCardBaseline([skuSales, skuUnits, total], Q, "pulse");
    expect(out).toHaveLength(4);
    expect(out[3]).toEqual({ ...skuSales, dateRange: { lastNDays: 1, offsetDays: 7 } });
    // Same grain as the ask — SKU — never a substituted store-grain baseline metric.
    expect(out[3]!.dimension).toEqual(["sku_id"]);
  });

  it("uses the single-day explicit form when the ask named a day", () => {
    const day: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { start: "2026-08-08", end: "2026-08-08" } };
    const out = withPulseCardBaseline([day], "net sales by store on 8 Aug", "pulse");
    expect(out[1]!.dateRange).toEqual({ start: "2026-08-08", end: "2026-08-08", offsetDays: 7 });
  });

  it("falls back to the first single-day call when nothing is dimensioned (a one-number card)", () => {
    const out = withPulseCardBaseline([total], "net sales yesterday", "pulse");
    expect(out).toHaveLength(2);
    expect(out[1]!.dateRange).toEqual({ lastNDays: 1, offsetDays: 7 });
  });

  it("does nothing outside a pulse destination", () => {
    expect(withPulseCardBaseline([skuSales], Q, "none")).toEqual([skuSales]);
    expect(withPulseCardBaseline([skuSales], Q, "board")).toEqual([skuSales]);
  });

  it('respects "no baseline" and a user-named baseline', () => {
    expect(withPulseCardBaseline([skuSales], `${Q}, no baseline`, "pulse")).toEqual([skuSales]);
    expect(withPulseCardBaseline([skuSales], "top SKUs yesterday without a baseline", "pulse")).toEqual([skuSales]);
    expect(withPulseCardBaseline([skuSales], "net sales by store yesterday vs target", "pulse")).toEqual([skuSales]);
    expect(withPulseCardBaseline([skuSales], "sales yesterday against the weekday baseline", "pulse")).toEqual([skuSales]);
  });

  it("leaves a plan alone when it already carries a comparison call", () => {
    const shifted: MetricCall = { ...skuSales, dateRange: { lastNDays: 1, offsetDays: 7 } };
    expect(withPulseCardBaseline([skuSales, shifted], Q, "pulse")).toEqual([skuSales, shifted]);
    const weekday: MetricCall = { table: "v4_trading_day", metric: "baseline", dimension: ["store_id"], dateRange: { lastNDays: 1 } };
    expect(withPulseCardBaseline([skuSales, weekday], Q, "pulse")).toEqual([skuSales, weekday]);
  });

  it("only applies to date-scoped asks — a 7-day or MTD window gets an average row instead (no call)", () => {
    const week: MetricCall = { ...skuSales, dateRange: { lastNDays: 7 } };
    expect(withPulseCardBaseline([week], "top SKUs last 7 days", "pulse")).toEqual([week]);
    const mtd: MetricCall = { ...skuSales, dateRange: { mtd: true } };
    expect(withPulseCardBaseline([mtd], "top SKUs this month", "pulse")).toEqual([mtd]);
  });

  it("never pushes a plan past the executor's cap", () => {
    const eight = Array.from({ length: 8 }, () => skuSales);
    expect(withPulseCardBaseline(eight, Q, "pulse")).toHaveLength(8);
  });
});
