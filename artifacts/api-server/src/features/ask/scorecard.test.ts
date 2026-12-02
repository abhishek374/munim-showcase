import { describe, expect, it } from "vitest";
import { buildScorecard, isOverviewQuestion, sameDaysLastMonth, scorecardTable } from "./scorecard.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";
import { routerSchema, routerSystemPrompt } from "./router-prompt.js";

describe("router scope (ASK_SCORECARD)", () => {
  it("asks for scope only with the option on", () => {
    expect(routerSchema({ scope: true }).required).toContain("scope");
    expect(routerSchema({}).required).not.toContain("scope");
    expect(routerSystemPrompt("t", { scope: true })).toContain('"scope": "business | specific"');
    expect(routerSystemPrompt("t", {})).not.toContain("SCOPE:");
  });
});

describe("isOverviewQuestion", () => {
  it.each([
    "How is my business doing ?",
    "How's the performance of business doing today?",
    "how are things today",
    "How did we do yesterday?",
    "Give me a business update",
    "how are sales doing",
    "overall performance this month",
    "how is my network doing",
    "How are the stores doing today?",
  ])("is an overview: %s", (q) => expect(isOverviewQuestion(q)).toBe(true));

  it.each([
    "How are sales of DIY kits doing?",
    "How is Koramangala doing?",
    "Why did net sales drop yesterday?",
    "Top 5 products by revenue last week",
    "how are sales in the web channel",
  ])("is not an overview: %s", (q) => expect(isOverviewQuestion(q)).toBe(false));
});

describe("sameDaysLastMonth", () => {
  it("shifts the month back and keeps the day", () => expect(sameDaysLastMonth("2026-11-19")).toEqual({ start: "2026-10-01", end: "2026-10-19" }));
  it("clamps to the shorter month", () => expect(sameDaysLastMonth("2026-03-31")).toEqual({ start: "2026-02-01", end: "2026-02-28" }));
  it("crosses the year", () => expect(sameDaysLastMonth("2026-01-05")).toEqual({ start: "2025-12-01", end: "2025-12-05" }));
});

describe("scorecardTable", () => {
  it("leads with the metric name, dates in the headers, and one window per column", () => {
    const rows = scorecardTable(
      [{ label: "Net sales", unit: "INR", day: 95_700, dayPrev: 76_900, mtd: 1_650_000, lmtd: 1_279_000 }],
      { day: "2026-11-19", dayPrev: "2026-11-12", mtd: ["2026-11-01", "2026-11-19"], lmtd: ["2026-10-01", "2026-10-19"] },
      103.5,
    );
    expect(Object.keys(rows[0]!)).toEqual(["Metric", "19 Nov", "vs 12 Nov", "1–19 Nov", "vs 1–19 Oct"]);
    expect(rows[0]).toMatchObject({ Metric: "Net sales", "19 Nov": "₹95.7K", "vs 12 Nov": "+24.4%", "1–19 Nov": "₹16.50L", "vs 1–19 Oct": "+29.0%" });
    expect(rows[1]).toMatchObject({ Metric: "Sales vs target pace", "1–19 Nov": "103.5%" });
  });
});

describe("buildScorecard", () => {
  const ok = (call: MetricCall, value: number, window: { start: string; end: string }): MetricResult => ({ call, status: "ok", value, label: call.metric!, window });
  it("dates last month from the data's own last day, never the clock", async () => {
    const seen: MetricCall[][] = [];
    const run = async (calls: MetricCall[]) => {
      seen.push(calls);
      return calls.map((c) => {
        const dr = c.dateRange!;
        if (dr.mtd) return ok(c, c.metric === "mtd_pace" ? 101 : 1000, { start: "2026-11-01", end: "2026-11-19" });
        if (dr.offsetDays) return ok(c, 80, { start: "2026-11-12", end: "2026-11-12" });
        if (dr.start) return ok(c, 800, { start: dr.start, end: dr.end! });
        return ok(c, 100, { start: "2026-11-19", end: "2026-11-19" });
      });
    };
    const sc = await buildScorecard(undefined, run as never);
    expect(sc).not.toBeNull();
    expect(seen[1]!.every((c) => c.dateRange?.start === "2026-10-01" && c.dateRange?.end === "2026-10-19")).toBe(true);
    expect(sc!.tableData[0]).toMatchObject({ Metric: "Net sales", "vs 12 Nov": "+25.0%", "vs 1–19 Oct": "+25.0%" });
    expect(sc!.block).toContain("BUSINESS SCORECARD");
    expect(sc!.results.length).toBe(seen[0]!.length + seen[1]!.length);
  });

  it("gives up when the latest day has no figure", async () => {
    const run = async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "NOT_COMPUTABLE", label: "x" }) as MetricResult);
    expect(await buildScorecard(undefined, run as never)).toBeNull();
  });
});
