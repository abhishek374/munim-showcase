/**
 * 24-Nov-2026: a refreshed answer card kept "17 – 23 Nov 2026" headers over
 * newer numbers, three same-metric columns collapsed into one "Category
 * sales", and rows came from yesterday's list so a category with no sale
 * yesterday vanished.
 */
import { describe, expect, it } from "vitest";
import { joinBreakdownColumns, relativeWindowLabel, relativizeCalls, windowSpanDays, type BreakdownColumn } from "./answer-table-join.js";

describe("relativeWindowLabel", () => {
  it.each([
    [{ lastNDays: 1 }, "Yesterday"],
    [{ lastNDays: 7 }, "Last 7 days"],
    [{ lastNDays: 1, offsetDays: 7 }, "Same day last week"],
    [{ lastNDays: 7, offsetDays: 7 }, "Previous 7 days"],
    [{ lastNDays: 7, offsetPeriods: 1 }, "Previous 7 days"],
    [{ mtd: true }, "Month to date"],
    [{ calendarMonths: 1 }, "Last month"],
  ])("%j → %s", (dr, label) => {
    expect(relativeWindowLabel(dr)).toBe(label);
  });

  it("leaves a fixed-date window to name its dates", () => {
    expect(relativeWindowLabel({ start: "2026-11-01", end: "2026-11-23" })).toBeNull();
  });

  it("spans only unshifted windows", () => {
    expect(windowSpanDays({ lastNDays: 7 })).toBe(7);
    expect(windowSpanDays({ lastNDays: 1, offsetDays: 7 })).toBeNull();
  });
});

describe("joinBreakdownColumns with relative windows", () => {
  const col = (window: string, spanDays: number | null, values: [string, number][]): BreakdownColumn => ({
    metric: "category_sales",
    format: "currency",
    window,
    spanDays,
    values: values.map(([label, value]) => ({ label, value })),
  });
  const yday = col("Yesterday", 1, [["DIY kit", 64900], ["Socks", 6500]]);
  const week = col("Last 7 days", 7, [["DIY kit", 395000], ["fur slipper", 60400], ["Socks", 54300]]);
  const lastWeek = col("Same day last week", null, [["DIY kit", 54600], ["fur slipper", 8200]]);
  const dated = ["Category", "Share · 16 Nov 2026", "Category Sales (₹) · 17 – 23 Nov 2026", "x", "y"];

  it("names columns by window, not by the creation-day dates", () => {
    const t = joinBreakdownColumns("category", [yday, week, lastWeek], dated)!;
    expect(t.columns).toEqual(["Category", "Yesterday", "Last 7 days", "Same day last week"]);
  });

  it("lists and sorts rows by the widest window, keeping a category with no sale yesterday", () => {
    const t = joinBreakdownColumns("category", [yday, week, lastWeek], dated)!;
    expect(t.rows.map((r) => r.Category)).toEqual(["DIY kit", "fur slipper", "Socks"]);
    expect(t.rows[1]!["Yesterday"]).toBe("—");
  });

  it("never lets two columns share a header", () => {
    const a = col("Yesterday", 1, [["A", 1]]);
    const t = joinBreakdownColumns("category", [a, { ...a }], [])!;
    expect(new Set(t.columns).size).toBe(t.columns.length);
  });

  it("keeps the snapshot's headers when no column has a relative window", () => {
    const plain = (v: number): BreakdownColumn => ({ metric: "net_sales", format: "currency", values: [{ label: "A", value: v }] });
    const t = joinBreakdownColumns("store_id", [plain(1)], ["Store", "Net sales (₹)"])!;
    expect(t.columns).toEqual(["Store", "Net sales (₹)"]);
  });
});

describe("relativizeCalls", () => {
  const c = (dateRange: Record<string, unknown>, dimension = ["category"]) => ({ table: "order_lines", metric: "category_sales", dimension, dateRange });

  it("reads a fixed window ending on the card's data date as the latest N days", () => {
    const out = relativizeCalls([c({ start: "2026-11-23", end: "2026-11-23" }), c({ start: "2026-11-17", end: "2026-11-23" })], "2026-11-23");
    expect(out.map((x) => x.dateRange)).toEqual([{ lastNDays: 1 }, { lastNDays: 7 }]);
  });

  it("collapses the duplicate it creates (the 24-Nov test card)", () => {
    const out = relativizeCalls([c({ start: "2026-11-23", end: "2026-11-23" }), c({ lastNDays: 7 }), c({ lastNDays: 1 })], "2026-11-23");
    expect(out.map((x) => x.dateRange)).toEqual([{ lastNDays: 1 }, { lastNDays: 7 }]);
  });

  it("keeps a real fixed period, and everything when the data date is unknown", () => {
    const diwali = c({ start: "2026-11-08", end: "2026-11-08" });
    expect(relativizeCalls([diwali], "2026-11-23")).toEqual([diwali]);
    const fixed = c({ start: "2026-11-23", end: "2026-11-23" });
    expect(relativizeCalls([fixed], null)).toEqual([fixed]);
  });
});
