/**
 * 20-Nov-2026, prod: "How's the performance of business doing today?" — three
 * blemishes after the answer-format release, all set off by "today".
 */
import { describe, expect, it } from "vitest";
import { guardWindowYears, yearShift } from "./date-context.js";
import { citedDraftCalls } from "./draft-metric-offer.js";
import { scorecardBlock } from "./scorecard.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";

describe("the window-year guard leaves today alone", () => {
  it("a window just past the data day is today, not last year", () => {
    expect(yearShift({ start: "2026-11-20", end: "2026-11-20" }, "2026-11-19")).toBe(0);
    const calls: MetricCall[] = [{ table: "fact_order", metric: "net_sales", dateRange: { start: "2026-11-20", end: "2026-11-20" } }];
    const out = guardWindowYears(calls, "How's the performance of business doing today?", "2026-11-19");
    expect(out.notes.size).toBe(0);
    expect(out.calls[0]!.dateRange).toEqual({ start: "2026-11-20", end: "2026-11-20" });
  });
  it("still moves a window months in the future (a guessed year)", () => {
    expect(yearShift({ start: "2027-08-01", end: "2027-08-31" }, "2026-11-19", "2026-11-20")).toBe(-1);
  });
  it("a stalled sync: today is still today, however far the data lags", () => {
    expect(yearShift({ start: "2026-11-20", end: "2026-11-20" }, "2026-10-01", "2026-11-20")).toBe(0);
  });
});

describe("a draft-metric offer only for a formula the answer quotes", () => {
  // a custom formula no metric covers (the shape the existing offer tests use)
  const raw = (column: string) =>
    ({ table: "v4_trading_day", rawSpec: { table: "v4_trading_day", aggregation: "SUM", column, divideBy: { aggregation: "SUM", column: "bills" } } }) as unknown as MetricCall;
  const res = (call: MetricCall, value: number): Pick<MetricResult, "call" | "status" | "value" | "series"> => ({ call, status: "ok", value });
  it("drops a probe whose figures the answer never states", () => {
    expect(citedDraftCalls([res(raw("discount_inr"), 3123)], "Month-to-date net sales are up 35.9% at ₹16.46L.", null)).toEqual([]);
  });
  it("keeps a formula the answer quotes, in prose or in the table", () => {
    const f = raw("discount_inr");
    expect(citedDraftCalls([res(f, 41.7)], "Average discount per bill was ₹41.7 last week.", null)).toEqual([f]);
    expect(citedDraftCalls([res(f, 41.7)], "See the table.", [{ Metric: "Discount per bill", Value: "₹41.7" }])).toEqual([f]);
  });
  it("never offers a registered metric", () => {
    const named = { table: "v4_trading_day", metric: "net_sales" } as unknown as MetricCall;
    expect(citedDraftCalls([res(named, 1646000)], "Net sales ₹16.46L.", null)).toEqual([]);
  });
});

describe("the scorecard says when there is no target pace", () => {
  const w = { day: "2026-11-19", dayPrev: "2026-11-12", mtd: ["2026-11-01", "2026-11-19"] as [string, string], lmtd: ["2026-10-01", "2026-10-19"] as [string, string] };
  const rows = [{ label: "Net sales", unit: "INR" as const, day: 95_700, dayPrev: 76_900, mtd: 1_646_000, lmtd: 1_211_000 }];
  it("tells the answer to say nothing about targets", () => expect(scorecardBlock(rows, w, null)).toContain("Say nothing about targets"));
  it("is silent about it when the pace is there", () => expect(scorecardBlock(rows, w, 103)).not.toContain("No target pace"));
});
