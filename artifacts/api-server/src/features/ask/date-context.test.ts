/**
 * date-context.ts — today in IST, the latest data day, the DATES line, and
 * the window-year guard (live eval s7, 6-Oct-2026: "peak week in August"
 * composed as August 2024 on data to 1 Oct 2026).
 */
import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./named-day.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./named-day.js")>();
  return { ...real, latestDataDay: vi.fn() };
});
vi.mock("../../lib/brand-profile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/brand-profile.js")>();
  return { ...real, getBrand: vi.fn() };
});

import { latestDataDay } from "./named-day.js";
import { getBrand } from "../../lib/brand-profile.js";
import { addYears, askDates, datesLine, dayLabel, guardWindowYears, istToday, questionNamesYear, yearShift } from "./date-context.js";
import type { MetricCall } from "./metric-tool.js";

const mEdge = vi.mocked(latestDataDay);
const mBrand = vi.mocked(getBrand);
const BRAND = { brand: { brand_id: "web" } } as unknown as ReturnType<typeof getBrand>;

beforeEach(() => {
  vi.resetAllMocks();
});

describe("istToday — the calendar day in India, around midnight UTC", () => {
  it("2026-10-05T19:00Z is 6 Oct in IST (00:30 IST)", () => {
    expect(istToday(new Date("2026-10-05T19:00:00Z"))).toBe("2026-10-06");
  });
  it("the IST day turns at 18:30 UTC", () => {
    expect(istToday(new Date("2026-10-05T18:29:59Z"))).toBe("2026-10-05");
    expect(istToday(new Date("2026-10-05T18:30:00Z"))).toBe("2026-10-06");
  });
  it("a month and a year boundary", () => {
    expect(istToday(new Date("2026-09-30T20:00:00Z"))).toBe("2026-10-01");
    expect(istToday(new Date("2026-12-31T18:45:00Z"))).toBe("2027-01-01");
  });
  it("dayLabel names the weekday", () => {
    expect(dayLabel("2026-10-06")).toBe("Tue 6 Oct 2026");
    expect(dayLabel("2026-10-01")).toBe("Thu 1 Oct 2026");
  });
});

describe("askDates / datesLine", () => {
  it("a brand: today is the IST day at request time, the data day is businessDate", async () => {
    mEdge.mockResolvedValue("2026-10-01");
    mBrand.mockReturnValue(BRAND);
    const d = await askDates(new Date("2026-10-05T19:00:00Z"));
    expect(d).toEqual({ todayIst: "2026-10-06", latestDataDay: "2026-10-01", fixedClock: false });
    const line = datesLine(d);
    expect(line).toBe(
      'DATES: today is Tue 6 Oct 2026 (IST). The latest complete data day is Thu 1 Oct 2026. Resolve "this/last week/month", "yesterday" and a named month or day against the latest data day, and a month or day with no year against the most recent one on or before it (never an earlier year).',
    );
  });

  it("the demo keeps its own anchor: its clock is its data day, whatever the wall clock says", async () => {
    mEdge.mockResolvedValue("2026-08-08");
    mBrand.mockReturnValue(null);
    const a = await askDates(new Date("2026-10-05T19:00:00Z"));
    const b = await askDates(new Date("2027-03-01T05:00:00Z"));
    expect(a).toEqual({ todayIst: "2026-08-08", latestDataDay: "2026-08-08", fixedClock: true });
    expect(b).toEqual(a);
    expect(datesLine(a)).toBe(datesLine(b));
    expect(datesLine(a)).toContain("today is Sat 8 Aug 2026 (this sample workspace's clock is fixed at its latest data day)");
  });

  it("no data day readable: the line still says today", async () => {
    mEdge.mockResolvedValue(null);
    mBrand.mockReturnValue(BRAND);
    const line = datesLine(await askDates(new Date("2026-10-05T19:00:00Z")));
    expect(line).toMatch(/^DATES: today is Tue 6 Oct 2026 \(IST\)\./);
    expect(line).not.toContain("latest complete data day");
  });
});

describe("the window-year guard", () => {
  const EDGE = "2026-10-01";
  const month = (start: string, end: string, extra: Partial<MetricCall> = {}): MetricCall => ({ table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { start, end }, ...extra });

  it("helpers: whole years, month ends kept", () => {
    expect(addYears("2024-08-31", 2)).toBe("2026-08-31");
    expect(addYears("2024-02-29", 1)).toBe("2025-02-28");
    expect(addYears("2023-02-28", 1)).toBe("2024-02-29");
    expect(yearShift({ start: "2024-08-01", end: "2024-08-31" }, EDGE)).toBe(2);
    expect(yearShift({ start: "2026-08-01", end: "2026-08-31" }, EDGE)).toBe(0);
    expect(yearShift({ start: "2027-08-01", end: "2027-08-31" }, EDGE)).toBe(-1);
    // October with no year on a 1 Oct data day: October 2026 (it has begun).
    expect(yearShift({ start: "2027-10-01", end: "2027-10-31" }, EDGE)).toBe(-1);
  });

  it("questionNamesYear: a 4-digit year, FY, or the word year", () => {
    expect(questionNamesYear("net sales in August 2024")).toBe(true);
    expect(questionNamesYear("August vs the same month last year")).toBe(true);
    expect(questionNamesYear("FY25 sales")).toBe(true);
    expect(questionNamesYear("YoY growth in August")).toBe(true);
    expect(questionNamesYear("daily net sales during our peak week in August")).toBe(false);
  });

  it("replays live s7: August 2024 on data to 1 Oct 2026 becomes August 2026, with a Read as line", () => {
    const fx = JSON.parse(readFileSync(new URL("./date-context.s7.fixture.json", import.meta.url), "utf8")) as { question: string; dataDay: string; lastMetricCalls: MetricCall[] };
    const before = JSON.stringify(fx.lastMetricCalls);
    expect(before).toContain("2024-08-01");
    const out = guardWindowYears(fx.lastMetricCalls, fx.question, fx.dataDay);
    const after = JSON.stringify(out.calls);
    expect(after).not.toContain("2024-");
    expect(after).toContain('"start":"2026-08-01"');
    expect(after).toContain('"end":"2026-08-31"');
    // The input is not mutated.
    expect(JSON.stringify(fx.lastMetricCalls)).toBe(before);
    // Every call that had a window carries the reading; the one without stays untouched.
    const windowed = fx.lastMetricCalls.map((c, i) => (JSON.stringify(c).includes('"dateRange"') ? i : -1)).filter((i) => i >= 0);
    expect([...out.notes.keys()].sort()).toEqual(windowed);
    for (const [i, note] of out.notes) {
      expect(note).toBe("Read as: the question names no year, so August 2026 — the most recent one on or before the latest data day, Thu 1 Oct 2026 — not August 2024.");
      expect(out.calls[i]).not.toBe(fx.lastMetricCalls[i]);
    }
    fx.lastMetricCalls.forEach((c, i) => {
      if (!out.notes.has(i)) expect(out.calls[i]).toBe(c);
    });
  });

  it("a top-level window in a stale year moves; the call keeps everything else", () => {
    const c = month("2024-08-19", "2024-08-25", { filters: [{ column: "store_id", op: "eq", value: "web" }] });
    const out = guardWindowYears([c], "peak week in August", EDGE);
    expect(out.calls[0]).toEqual({ ...c, dateRange: { start: "2026-08-19", end: "2026-08-25" } });
    expect(out.notes.get(0)).toContain("19 Aug 2026 – 25 Aug 2026");
  });

  it("a window entirely after the data day moves back to the most recent matching period", () => {
    const out = guardWindowYears([month("2027-08-01", "2027-08-31")], "sales in August", EDGE);
    expect(out.calls[0]!.dateRange).toEqual({ start: "2026-08-01", end: "2026-08-31" });
  });

  it("leaves alone: a named year, an in-range window, a comparison twin, a forecast, relative windows, no data day", () => {
    const stale = month("2024-08-01", "2024-08-31");
    expect(guardWindowYears([stale], "August 2024 daily sales", EDGE).calls[0]).toBe(stale);
    expect(guardWindowYears([stale], "sales in August vs last year", EDGE).calls[0]).toBe(stale);
    const fresh = month("2026-08-01", "2026-08-31");
    expect(guardWindowYears([fresh], "sales in August", EDGE).notes.size).toBe(0);
    // The plan holds an in-range window: its older window is a deliberate comparison.
    const out = guardWindowYears([fresh, month("2024-08-01", "2024-08-31")], "August against the August two back", EDGE);
    expect(out.notes.size).toBe(0);
    const fc: MetricCall = { table: "v4_trading_day", metric: "forecast_net_sales", dateRange: { start: "2026-11-01", end: "2026-11-30" } };
    expect(guardWindowYears([fc], "forecast for November", EDGE).calls[0]).toBe(fc);
    const rel: MetricCall = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 30 } };
    expect(guardWindowYears([rel], "last 30 days", EDGE).calls[0]).toBe(rel);
    expect(guardWindowYears([stale], "sales in August", null).calls[0]).toBe(stale);
    // A window just over a year back ends within 13 months of the data day — not stale.
    const lastSep = month("2025-09-01", "2025-09-30");
    expect(guardWindowYears([lastSep], "September sales", EDGE).calls[0]).toBe(lastSep);
  });
});

describe("the guard in the executor (every engine's calls pass executeMetricCalls)", () => {
  it("with the question: the call that runs is August 2026 and the result carries the Read as line; without it: untouched", async () => {
    mEdge.mockResolvedValue("2026-10-01");
    const { executeMetricCalls } = await import("./metric-tool.js");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("data service down (test)"));
    try {
      const call: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { start: "2024-08-01", end: "2024-08-31" } };
      const [guarded] = await executeMetricCalls([call], undefined, { question: "daily net sales during our peak week in August" });
      expect(guarded!.call.dateRange).toEqual({ start: "2026-08-01", end: "2026-08-31" });
      expect(guarded!.yearRule).toMatch(/^Read as: the question names no year, so August 2026/);
      const sent = fetchSpy.mock.calls.map((c) => String(c[1]?.body ?? "")).join("\n");
      expect(sent).toContain("2026-08-01");
      expect(sent).not.toContain("2024-08-01");
      const [plain] = await executeMetricCalls([call]);
      expect(plain!.call.dateRange).toEqual({ start: "2024-08-01", end: "2024-08-31" });
      expect(plain!.yearRule).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
