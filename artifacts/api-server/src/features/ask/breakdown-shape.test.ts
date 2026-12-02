import { describe, expect, it } from "vitest";
import { shapeBreakdown, windowLabelOf } from "./breakdown-shape.js";
import { storeNameById } from "./stores.js";

describe("shapeBreakdown — the pulse card shape standard in code", () => {
  storeNameById.set("s1", "Koramangala");
  storeNameById.set("s2", "Indiranagar");

  it("many entities × dates → entities as rows, dates as columns newest first, ₹ formatted, store names", () => {
    const rows: Record<string, unknown>[] = [];
    for (let s = 1; s <= 11; s++)
      for (const d of ["2026-08-07", "2026-08-08"]) rows.push({ store_id: `s${s}`, date: d, value: 100000 * s + (d.endsWith("08") ? 5000 : 0) });
    const shaped = shapeBreakdown(rows, "store_id", "v4_trading_day.net_sales", "last 7 days")!;
    expect(shaped.title).toBe("Net Sales by Store by day · last 7 days");
    expect(shaped.rows).toHaveLength(11);
    expect(Object.keys(shaped.rows[0]!)).toEqual(["Store", "8 Aug", "7 Aug"]);
    expect(shaped.rows[0]).toEqual({ Store: "Koramangala", "8 Aug": "₹1.1L", "7 Aug": "₹1.0L" });
    expect(shaped.rows[10]!.Store).toBe("s11");
  });

  it("few entities × dates → dates as rows, entities as columns", () => {
    const rows = [
      { store_id: "s1", date: "2026-08-07", value: 100000 },
      { store_id: "s1", date: "2026-08-08", value: 110000 },
      { store_id: "s2", date: "2026-08-07", value: 90000 },
      { store_id: "s2", date: "2026-08-08", value: 95000 },
    ];
    const shaped = shapeBreakdown(rows, "store_id", "net_sales", null)!;
    expect(Object.keys(shaped.rows[0]!)).toEqual(["Date", "Koramangala", "Indiranagar"]);
    expect(shaped.rows[0]!.Date).toBe("8 Aug");
    expect(shaped.rows[1]).toEqual({ Date: "7 Aug", Koramangala: "₹1.0L", Indiranagar: "₹90.0k" });
  });

  it("no date → one row per entity with a human metric label; counts stay plain numbers", () => {
    const rows = [
      { category: "Candles", value: 1200 },
      { category: "Bags", value: 800 },
      { category: "Decor", value: 300 },
    ];
    const shaped = shapeBreakdown(rows, "category", "orders.bills", "yesterday")!;
    expect(shaped.title).toBe("Bills by Category · yesterday");
    expect(shaped.rows[0]).toEqual({ Category: "Candles", Bills: "1,200" });
  });

  it("bails out when the row shape is not one metric", () => {
    expect(shapeBreakdown([{ store_id: "s1", a: 1, b: 2 }], "store_id", null)).toBeNull();
  });

  it("windowLabelOf", () => {
    expect(windowLabelOf({ lastNDays: 7 })).toBe("last 7 days");
    expect(windowLabelOf({ lastNDays: 1 })).toBe("yesterday");
    expect(windowLabelOf({ mtd: true })).toBe("MTD");
    expect(windowLabelOf(null)).toBeNull();
    // A shifted window (the pulse-card default baseline) names the shift.
    expect(windowLabelOf({ lastNDays: 1, offsetDays: 7 })).toBe("same day last week");
    expect(windowLabelOf({ lastNDays: 7, offsetDays: 7 })).toBe("last 7 days, 7 days earlier");
    expect(windowLabelOf({ lastNDays: 7, offsetPeriods: 1 })).toBe("last 7 days, 7 days earlier");
    expect(windowLabelOf({ lastNDays: 1, offsetDays: 14 })).toBe("14 days before yesterday");
  });
});
