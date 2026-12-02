/**
 * Named-day normaliser — pure tests. The data edge is 2026-08-08, a
 * Saturday (the demo data's last day).
 */
import { describe, it, expect } from "vitest";
import { namedDayInQuestion, normalizeNamedDayWindows } from "./named-day.js";
import type { MetricCall } from "./metric-tool.js";

const EDGE = "2026-08-08"; // Saturday
const call = (dateRange?: MetricCall["dateRange"], extra: Partial<MetricCall> = {}): MetricCall => ({ table: "v4_trading_day", metric: "bills", ...(dateRange ? { dateRange } : {}), ...extra });

describe("namedDayInQuestion", () => {
  it("a weekday → the most recent such weekday at or before the edge", () => {
    expect(namedDayInQuestion("Why did Indiranagar's bills drop on Monday?", EDGE)).toEqual({ date: "2026-08-03", phrase: "on monday" });
    expect(namedDayInQuestion("what happened last tuesday", EDGE)?.date).toBe("2026-08-04");
    expect(namedDayInQuestion("sales this saturday", EDGE)?.date).toBe("2026-08-08");
    expect(namedDayInQuestion("Friday's bills", EDGE)?.date).toBe("2026-08-07");
  });
  it("a day-month, month-day, ordinal or ISO date, in the edge's year unless that is in the future", () => {
    expect(namedDayInQuestion("Why did bills spike on 2 August?", EDGE)?.date).toBe("2026-08-02");
    expect(namedDayInQuestion("units on Aug 3rd", EDGE)?.date).toBe("2026-08-03");
    expect(namedDayInQuestion("on 3 Aug 2026", EDGE)?.date).toBe("2026-08-03");
    expect(namedDayInQuestion("sales on 2026-07-22", EDGE)?.date).toBe("2026-07-22");
    expect(namedDayInQuestion("what about 25 December?", EDGE)?.date).toBe("2025-12-25");
    expect(namedDayInQuestion("on 31 June", EDGE)).toBeNull();
  });
  it("yesterday and the day before", () => {
    expect(namedDayInQuestion("Why did network sales crash yesterday?", EDGE)?.date).toBe("2026-08-08");
    expect(namedDayInQuestion("and the day before yesterday?", EDGE)?.date).toBe("2026-08-07");
  });
  it("names no day for ranges, weeks, months, recurring weekdays", () => {
    expect(namedDayInQuestion("Why is Whitefield doing so well this week?", EDGE)).toBeNull();
    expect(namedDayInQuestion("sales in July", EDGE)).toBeNull();
    expect(namedDayInQuestion("between 1 and 7 August", EDGE)).toBeNull();
    expect(namedDayInQuestion("Aug 1–3 sales", EDGE)).toBeNull();
    expect(namedDayInQuestion("do we sell more every Monday?", EDGE)).toBeNull();
    expect(namedDayInQuestion("last 7 days", EDGE)).toBeNull();
  });
});

describe("normalizeNamedDayWindows", () => {
  it("rewrites a relative multi-day window to the single named day (gate-04's lastNDays 14)", () => {
    const { calls, note } = normalizeNamedDayWindows("Why did Indiranagar's bills drop on Monday?", [call({ lastNDays: 14 }), call({ lastNDays: 14 }, { metric: "net_sales" })], EDGE);
    expect(calls.every((c) => c.dateRange?.start === "2026-08-03" && c.dateRange?.end === "2026-08-03")).toBe(true);
    expect(note).toContain("2026-08-03");
    expect(note).toContain("2 calls");
  });
  it("leaves explicit, calendar, mtd and offset (comparison-twin) windows and series calls alone", () => {
    const calls = [
      call({ start: "2026-08-03", end: "2026-08-03" }),
      call({ lastNDays: 1, offsetDays: 7 }),
      call({ calendarMonths: 1 }),
      call({ mtd: true }),
      call({ lastNDays: 14 }, { dimension: ["date"] }),
    ];
    const { calls: out, note } = normalizeNamedDayWindows("bills on Monday", calls, EDGE);
    expect(out).toEqual(calls);
    expect(note).toBeNull();
  });
  it("the ranking step of a two-step plan keeps its own window; the step measured on the named day gets the day", () => {
    const question = "What were yesterday's net sales at the 3 stores that sold the least over the last 7 days?";
    const ranking = call({ lastNDays: 7 }, { dimension: ["store_id"] });
    const measure = call({ lastNDays: 7 }, { metric: "net_sales", dimension: ["store_id"], filters: [{ column: "store_id", op: "in", valueFrom: { call: 0, column: "store_id" } }] });
    const { calls, note } = normalizeNamedDayWindows(question, [ranking, measure], EDGE);
    expect(calls[0]!.dateRange).toEqual({ lastNDays: 7 });
    expect(calls[1]!.dateRange).toEqual({ start: EDGE, end: EDGE });
    expect(note).toContain("1 call set");
    // a ranking step the plan gave NO window is still put on the day
    const bare = normalizeNamedDayWindows(question, [call(undefined, { dimension: ["store_id"] }), measure], EDGE);
    expect(bare.calls[0]!.dateRange).toEqual({ start: EDGE, end: EDGE });
    // without a step reference nothing is exempt — the rule is unchanged for every plan that exists today
    const plain = normalizeNamedDayWindows(question, [ranking, call({ lastNDays: 7 }, { metric: "net_sales" })], EDGE);
    expect(plain.calls.every((c) => c.dateRange?.start === EDGE)).toBe(true);
  });
  it("a call with no window gets the day too; a question naming no day changes nothing", () => {
    expect(normalizeNamedDayWindows("bills on 2 August", [call()], EDGE).calls[0]!.dateRange).toEqual({ start: "2026-08-02", end: "2026-08-02" });
    const calls = [call({ lastNDays: 7 })];
    expect(normalizeNamedDayWindows("why did sales fall this week", calls, EDGE)).toEqual({ calls, note: null, day: null });
  });
});
