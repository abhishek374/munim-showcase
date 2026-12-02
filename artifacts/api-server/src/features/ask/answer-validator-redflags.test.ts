/**
 * Red-flags extension (16-Sep) of the C6 internal-consistency checks —
 * checks 5-8, ported from the data-plugin validate-data skill's checklist.
 * Same style as answer-validator.test.ts's checkTotalRow/checkShareColumn/
 * checkEntityAttribution suites: each check gets its own describe block, a
 * fires-on-the-bad-case test and a silent-on-the-good-near-miss test per
 * documented skip. Every near-miss below traces to either the check's own
 * doc comment in answer-validator.ts or an actual false positive this check
 * produced on the eval/ask-munim/runs replay set (eval/ask-munim/checks/
 * validator-replay.mts) before being tightened — see the "16-Sep fix" notes
 * in answer-validator.ts for the incident each regression test pins.
 */
import { describe, it, expect } from "vitest";
import {
  checkFlatBreakdown,
  checkDegenerateRates,
  checkComparisonWindows,
  checkLargeSwings,
  checkTotalRow,
  validateAnswer,
  type ValidatorCall,
} from "./answer-validator.js";
import type { AskResult } from "./ask-service.js";

const result = (over: Partial<AskResult>): AskResult =>
  ({
    answer: "",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    ...over,
  }) as AskResult;

describe("checkFlatBreakdown — a breakdown column that returns one figure for every row", () => {
  const wholeColumnFlat = [
    { Store: "Koramangala", "Net Sales": "₹4.20L" },
    { Store: "Indiranagar", "Net Sales": "₹4.20L" },
    { Store: "Jayanagar", "Net Sales": "₹4.20L" },
  ];

  it("fires when EVERY body row shows the identical non-zero figure", () => {
    const findings = checkFlatBreakdown(wholeColumnFlat, "tableData");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('column "Net Sales"');
    expect(findings[0]).toContain("Koramangala");
    expect(findings[0]).toContain("₹4.20L");
  });

  it("passes a normal breakdown where entities genuinely differ", () => {
    const rows = [
      { Store: "Koramangala", "Net Sales": "₹4.20L" },
      { Store: "Indiranagar", "Net Sales": "₹3.10L" },
      { Store: "Jayanagar", "Net Sales": "₹2.95L" },
    ];
    expect(checkFlatBreakdown(rows, "tableData")).toEqual([]);
  });

  it("does not fire on a PARTIAL cluster — some rows differ (16-Sep false positive: lat-wf-dim28, three low-volume search terms coincidentally shared a count of 102 while five other rows all differed)", () => {
    const rows = [
      { Query: "laptop sleeve", Searches: 313 },
      { Query: "airpods case", Searches: 250 },
      { Query: "sunglasses", Searches: 247 },
      { Query: "candles", Searches: 102 },
      { Query: "gel pen trio", Searches: 102 },
      { Query: "photo frame", Searches: 102 },
    ];
    expect(checkFlatBreakdown(rows, "tableData")).toEqual([]);
  });

  it("ignores magnitudes under 100 — small counts coincide too often to mean anything", () => {
    const rows = [
      { Store: "A", Bills: "2" },
      { Store: "B", Bills: "2" },
      { Store: "C", Bills: "2" },
    ];
    expect(checkFlatBreakdown(rows, "tableData")).toEqual([]);
  });

  it("ignores percent columns — that collapse is CHECK 6's territory", () => {
    const rows = [
      { Store: "A", "Discount %": "150.0%" },
      { Store: "B", "Discount %": "150.0%" },
      { Store: "C", "Discount %": "150.0%" },
    ];
    expect(checkFlatBreakdown(rows, "tableData")).toEqual([]);
  });

  it("ignores columns matching FLAT_BREAKDOWN_EXCLUDE_COL_RE (target/rank/id/duration)", () => {
    const target = [
      { Store: "A", Target: "5000" },
      { Store: "B", Target: "5000" },
      { Store: "C", Target: "5000" },
    ];
    expect(checkFlatBreakdown(target, "tableData")).toEqual([]);
    const rank = [
      { SKU: "A", Rank: "500" },
      { SKU: "B", Rank: "500" },
      { SKU: "C", Rank: "500" },
    ];
    expect(checkFlatBreakdown(rank, "tableData")).toEqual([]);
  });

  it("needs at least 3 body rows, and stands down on literal duplicate row labels", () => {
    expect(checkFlatBreakdown(wholeColumnFlat.slice(0, 2), "tableData")).toEqual([]);
    const dupLabels = [
      { Store: "Total", "Net Sales": "₹4.20L" },
      { Store: "Total", "Net Sales": "₹4.20L" },
      { Store: "Total", "Net Sales": "₹4.20L" },
    ];
    expect(checkFlatBreakdown(dupLabels, "tableData")).toEqual([]);
  });

  it("stands down when any single body row fails to parse — a partly-read column proves nothing", () => {
    const rows = [
      { Store: "A", "Net Sales": "₹4.20L" },
      { Store: "B", "Net Sales": "n/a" },
      { Store: "C", "Net Sales": "₹4.20L" },
    ];
    expect(checkFlatBreakdown(rows, "tableData")).toEqual([]);
  });

  it("reaches the finding through validateAnswer from the answer's own table", () => {
    const findings = validateAnswer(
      result({ answer: "", tableData: wholeColumnFlat, answerType: "table" }),
      ["[d1] Net Sales by store"],
      ["[d1] Net Sales by store"],
    );
    expect(findings.some((f) => f.includes("may have ignored") && f.includes("Net Sales"))).toBe(true);
  });
});

describe("checkDegenerateRates — a ratio column with no values between 0% and 100%", () => {
  const degenerate = [
    { Store: "A", "Conversion Rate": "0.0%" },
    { Store: "B", "Conversion Rate": "100.0%" },
    { Store: "C", "Conversion Rate": "0.0%" },
  ];

  it("fires when every row of a continuous-ratio column reads 0% or 100%", () => {
    const findings = checkDegenerateRates(degenerate, "tableData");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('column "Conversion Rate"');
    expect(findings[0]).toContain("2 at 0%");
    expect(findings[0]).toContain("1 at 100%");
  });

  it("fires when every row lands on the SAME extreme (all 100%, or all 0%)", () => {
    const allHundred = [
      { Store: "A", "Sell-Through Rate": "100.0%" },
      { Store: "B", "Sell-Through Rate": "100.0%" },
      { Store: "C", "Sell-Through Rate": "100.0%" },
    ];
    expect(checkDegenerateRates(allHundred, "tableData")).toHaveLength(1);
  });

  it("passes a genuinely varying rate", () => {
    const rows = [
      { Store: "A", "Conversion Rate": "12.5%" },
      { Store: "B", "Conversion Rate": "48.0%" },
      { Store: "C", "Conversion Rate": "0.0%" },
    ];
    expect(checkDegenerateRates(rows, "tableData")).toEqual([]);
  });

  it("ignores columns that are not named like a continuous ratio", () => {
    // A real yes/no indicator printed as a percentage — never claims to be continuous.
    const rows = [
      { Store: "A", "On-Time Delivery": "100.0%" },
      { Store: "B", "On-Time Delivery": "0.0%" },
      { Store: "C", "On-Time Delivery": "100.0%" },
    ];
    expect(checkDegenerateRates(rows, "tableData")).toEqual([]);
  });

  it("needs at least 3 body rows and every cell to be a percent", () => {
    expect(checkDegenerateRates(degenerate.slice(0, 2), "tableData")).toEqual([]);
    const mixed = [
      { Store: "A", "Conversion Rate": "0.0%" },
      { Store: "B", "Conversion Rate": "100.0%" },
      { Store: "C", "Conversion Rate": "n/a" },
    ];
    expect(checkDegenerateRates(mixed, "tableData")).toEqual([]);
  });

  it("reaches the finding through validateAnswer", () => {
    const findings = validateAnswer(
      result({ answer: "", tableData: degenerate, answerType: "table" }),
      ["[d1] Conversion by store"],
      ["[d1] Conversion by store"],
    );
    expect(findings.some((f) => f.includes("numerator or denominator is missing"))).toBe(true);
  });
});

describe("checkComparisonWindows — a comparison between two of this turn's calls whose windows differ in length", () => {
  const cue = ["Net sales changed 12% compared to the baseline period."];
  const shapedCall = (dateRange: ValidatorCall["dateRange"]): ValidatorCall => ({
    table: "v4_trading_day",
    metric: "net_sales",
    dimension: ["store_id"],
    dateRange,
  });

  it("fires on a clean current/baseline pair whose windows are different lengths", () => {
    const calls = [shapedCall({ lastNDays: 7 }), shapedCall({ lastNDays: 14, offsetDays: 14 })];
    const findings = checkComparisonWindows(calls, cue);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("7 vs 14 days");
  });

  it("stands down when the windows are the same length (a correct baseline pair)", () => {
    const calls = [shapedCall({ lastNDays: 7 }), shapedCall({ lastNDays: 7, offsetDays: 7 })];
    expect(checkComparisonWindows(calls, cue)).toEqual([]);
  });

  it("stands down without a comparison cue anywhere the user reads", () => {
    const calls = [shapedCall({ lastNDays: 7 }), shapedCall({ lastNDays: 14, offsetDays: 14 })];
    expect(checkComparisonWindows(calls, ["Net sales this week were strong."])).toEqual([]);
  });

  it("never conflates two DIFFERENT metrics that happen to share dimension and filters (16-Sep false positive: board-02, days_of_cover 1-day vs in_stock_rate 7-day)", () => {
    const calls: ValidatorCall[] = [
      { table: "v4_inventory_snapshot", metric: "days_of_cover", dimension: ["store_id"], dateRange: { lastNDays: 1 } },
      { table: "v4_input_metrics", metric: "in_stock_rate", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
    ];
    expect(checkComparisonWindows(calls, cue)).toEqual([]);
  });

  it("stands down on an AMBIGUOUS group — more than one distinct current length, or more than one baseline length (16-Sep false positive: steer-01, a correct same-day baseline pair plus an unrelated 7-day scan of the same shape)", () => {
    const calls = [
      shapedCall({ start: "2026-08-03", end: "2026-08-03" }), // current, 1 day
      shapedCall({ start: "2026-08-03", end: "2026-08-03", offsetDays: 7 }), // baseline, 1 day — matches the current above
      shapedCall({ lastNDays: 7 }), // a SECOND current, 7 days — the group is now ambiguous
    ];
    expect(checkComparisonWindows(calls, cue)).toEqual([]);
  });

  it("excludes mtd/calendarMonths windows — deliberately variable-length, never measured", () => {
    const calls = [shapedCall({ mtd: true }), shapedCall({ lastNDays: 7, offsetDays: 30 })];
    expect(checkComparisonWindows(calls, cue)).toEqual([]);
  });

  it("needs at least two calls, and stands down when nothing shares a shape", () => {
    expect(checkComparisonWindows([shapedCall({ lastNDays: 7 })], cue)).toEqual([]);
    const calls = [shapedCall({ lastNDays: 7 }), { ...shapedCall({ lastNDays: 14, offsetDays: 14 }), dimension: ["category"] }];
    expect(checkComparisonWindows(calls, cue)).toEqual([]);
  });

  it("reaches the finding through validateAnswer, and needs the context to do it", () => {
    const calls = [shapedCall({ lastNDays: 7 }), shapedCall({ lastNDays: 14, offsetDays: 14 })];
    const answer = result({ answer: "Net sales changed 12% compared to the baseline period." });
    expect(validateAnswer(answer, [], []).some((f) => f.includes("different lengths"))).toBe(false);
    const withCtx = validateAnswer(answer, [], [], undefined, { calls });
    expect(withCtx.some((f) => f.includes("different lengths"))).toBe(true);
  });
});

describe("checkLargeSwings — ADVISORY ONLY: a >50% period-over-period change with no caveat", () => {
  it("fires on a swing over 50% with a comparison cue and no caveat in the sentence", () => {
    const findings = checkLargeSwings("Net sales grew 62.4% versus the period before.", "answer");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("62.4%");
  });

  it("stands down when the same sentence carries a caveat", () => {
    expect(
      checkLargeSwings("Net sales grew 62.4% versus the period before, driven by a one-off festival weekend.", "answer"),
    ).toEqual([]);
  });

  it("stands down at or under 50%, and without a comparison cue nearby", () => {
    expect(checkLargeSwings("Net sales grew 42.0% versus the period before.", "answer")).toEqual([]);
    expect(checkLargeSwings("The store's in-stock rate held at 92.4%.", "answer")).toEqual([]);
  });

  it("does not attribute a distant percentage to an unrelated cue word in the same long sentence (16-Sep false positive: 'Site uptime remained stable at 99.86% … confirming no infrastructure outages caused the drop')", () => {
    expect(
      checkLargeSwings(
        "Site uptime remained stable at 99.86% over the same window, confirming no infrastructure outages caused the drop.",
        "answer",
      ),
    ).toEqual([]);
  });

  it("never reaches validateAnswer's returned findings — advisory only, logged, never a gate finding", () => {
    const findings = validateAnswer(
      result({ answer: "Net sales grew 62.4% versus the period before, with no other change." }),
      [],
      [],
    );
    expect(findings.some((f) => f.includes("swing"))).toBe(false);
  });
});

describe("checkTotalRow — 'Subtotal' recognised as a summary-row keyword (16-Sep)", () => {
  it("fires on a bare 'Subtotal' row exactly as it would on 'Total'", () => {
    const rows = [
      { Store: "A", Sales: "₹30.0L" },
      { Store: "B", Sales: "₹25.0L" },
      { Store: "C", Sales: "₹20.0L" },
      { Store: "Subtotal", Sales: "₹92.0L" },
    ];
    const findings = checkTotalRow(rows, "tableData");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("9,200,000");
  });

  it("accepts 'Sub Total' and 'Sub-Total' spellings too", () => {
    for (const label of ["Sub Total", "Sub-Total"]) {
      const rows = [
        { Store: "A", Sales: "₹30.0L" },
        { Store: "B", Sales: "₹25.0L" },
        { Store: "C", Sales: "₹20.0L" },
        { Store: label, Sales: "₹75.0L" },
      ];
      expect(checkTotalRow(rows, "tableData")).toEqual([]);
    }
  });
});
