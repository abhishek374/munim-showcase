/**
 * No-cause guard — pure tests over the three judged offenders from the
 * 14-Sep deviation run plus the shapes the guard must leave alone.
 */
import { describe, it, expect } from "vitest";
import { stripCausalAttributions, noCauseGuardApplies } from "./no-cause-guard.js";
import type { AskResult } from "./ask-service.js";
import type { Investigation } from "./rca-engine.js";
import type { GateOutcome } from "./anomaly-gate.js";

const gate = {} as GateOutcome;
const inv = (over: Partial<Investigation>): Investigation =>
  ({
    primaryMetric: "v4_trading_day.net_sales",
    window: "2026-08-08 vs 2026-08-07",
    totalDelta: { current: 1, prior: 1, delta: 0, pctChange: 0 },
    dimensionsScanned: [],
    dimensionsSkipped: [],
    hypotheses: [],
    outcome: "not-an-anomaly",
    priorsUsed: 0,
    budgets: { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 },
    gate,
    ...over,
  }) as Investigation;
const res = (answer: string, supportingData: string | null = null): AskResult => ({ answer, supportingData }) as AskResult;

describe("noCauseGuardApplies", () => {
  it("applies to a gated not-an-anomaly and to a deviation-policy RCA, not otherwise", () => {
    expect(noCauseGuardApplies(inv({}))).toBe(true);
    expect(noCauseGuardApplies(inv({ outcome: "explained", rcaReason: "deviation" }))).toBe(true);
    expect(noCauseGuardApplies(inv({ outcome: "explained" }))).toBe(false);
    expect(noCauseGuardApplies(inv({ outcome: "not-an-anomaly", gate: undefined }))).toBe(false);
    expect(noCauseGuardApplies(null)).toBe(false);
  });
});

describe("stripCausalAttributions — the judged offenders", () => {
  it("gate-01: 'is due to that prior Saturday being a peak pre-festival shopping day' — the clause goes, the fact stays", () => {
    const r = res(
      "Network sales did not crash yesterday: total revenue hit ₹91.1L, beating the weekday-matched baseline of ₹77.1L by +18.2%. The sharp dip vs last week (₹2.21Cr on 1 Aug) is due to that prior Saturday being a peak pre-festival shopping day. Whitefield generated ₹7.35L (+15.5% over its ₹6.37L baseline).",
    );
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toContain("did not crash");
    expect(r.answer).toContain("Whitefield generated ₹7.35L");
    expect(r.answer).not.toMatch(/due to/i);
    // "… (₹2.21Cr on 1 Aug) is | due to …" leaves a bare copula: the whole
    // sentence goes rather than a fragment.
    expect(r.answer).not.toContain("The sharp dip");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^answer: dropped causal attribution/);
  });

  it("gate-02: 'thanks to peak Friendship Day sales and early Independence Day demand' — trimmed", () => {
    const r = res(
      "Whitefield generated ₹44.03L over the last 7 days (Aug 2–8), outperforming its weekday-matched baseline of ₹30.40L by +44.8%. While sales normalized down 41.0% versus the prior 7-day Friendship Day pre-surge (₹74.68L), trading stayed strong thanks to peak Friendship Day sales (₹24.03L) and early Independence Day demand (₹7.35L). Revenue was balanced across core categories, led by Candles & Fragrance (₹7.50L) and Home Decor (₹7.37L).",
    );
    const log = stripCausalAttributions(r, inv({ outcome: "explained", rcaReason: "deviation" }));
    expect(r.answer).not.toMatch(/thanks to|led by/i);
    expect(r.answer).toContain("outperforming its weekday-matched baseline");
    expect(r.answer).toContain("trading stayed strong.");
    expect(r.answer).toContain("Revenue was balanced across core categories.");
    expect(log).toHaveLength(2);
  });

  it("gate-05: 'a natural post-festive normalization following the Friendship Day surge' — the sentence goes", () => {
    const r = res(
      "Koramangala's sales contraction after 02 August was a natural post-festive normalization following the Friendship Day surge, which peaked at ₹41.15L on Sunday. Bill count dropped back to baseline while basket sizes remained steady. The drop was led by impulse and gifting categories—Candles & Fragrance fell by ₹9.70L and Bags & Totes by ₹7.52L compared to the pre-festival run-up.",
    );
    const log = stripCausalAttributions(r, inv({ outcome: "explained", rcaReason: "deviation" }));
    expect(r.answer).not.toMatch(/normalization following|led by/i);
    expect(r.answer).toContain("Bill count dropped back to baseline");
    expect(log.some((l) => l.includes("dropped causal attribution"))).toBe(true);
  });

  it("gate-05 strict (15-Sep): 'X's decline … was driven entirely by …' drops the sentence, never leaves the noun-phrase fragment", () => {
    const r = res(
      "Koramangala's sales decline after the festival week was driven entirely by a contraction in transaction volume, as bill counts dropped from 3,143 on Friendship Day to 441. Meanwhile, Average Bill Value remained stable around ₹1,400–₹1,475, confirming basket sizes did not shrink.",
    );
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).not.toMatch(/driven entirely by/);
    expect(r.answer).not.toContain("Koramangala's sales decline after the festival week.");
    expect(r.answer).toContain("Average Bill Value remained stable");
    expect(log[0]).toMatch(/^answer: dropped/);
  });

  it("gate-09 deviation: 'within normal trading range' stays; descriptive shifts stay; 'driven by' is trimmed", () => {
    const r = res(
      "Net sales on Wednesday 22 July reached ₹35.43L, which is within normal trading range (+19.6% vs the last-year baseline of ₹29.6L). While total network revenue was stable, store-level shifts occurred: Sadashivanagar +57.9% and Online Web +15.3%, offsetting a -15.6% drop at Koramangala. Category growth was driven by Home Decor (+₹53.5K WoW to ₹5.56L), while Bags & Totes dropped -9.1%.",
    );
    stripCausalAttributions(r, inv({ outcome: "explained", rcaReason: "deviation" }));
    expect(r.answer).toContain("within normal trading range");
    expect(r.answer).toContain("store-level shifts occurred");
    expect(r.answer).not.toMatch(/driven by/i);
  });
});

describe("stripCausalAttributions — what it must leave alone", () => {
  it("does nothing when the gate found a real anomaly (RCA may attribute)", () => {
    const r = res("Bills spiked because of the Friendship Day peak, driven by every store.");
    expect(stripCausalAttributions(r, inv({ outcome: "explained" }))).toEqual([]);
    expect(r.answer).toContain("because of");
  });
  it("keeps a verdict sentence even when it carries a marker word", () => {
    const r = res("The move is within its normal range, so no cause is attributed because nothing moved. Sales were ₹1.2L.");
    stripCausalAttributions(r, inv({}));
    expect(r.answer).toContain("within its normal range");
  });
  it("never empties the answer", () => {
    const r = res("Sales fell due to weather.");
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer.length).toBeGreaterThan(0);
    expect(log).toEqual([]);
  });
  it("scrubs supportingData too and logs the field", () => {
    const r = res("Sales were flat.", "The dip reflects the festival hangover. Bills were 2,341.");
    const log = stripCausalAttributions(r, inv({}));
    expect(r.supportingData).toBe("Bills were 2,341.");
    expect(log[0]).toMatch(/^supportingData: dropped/);
  });
  it("a calendar fact stated as context, not cause, survives", () => {
    const r = res("The comparison Saturday, 1 August, was the Friendship Day peak (₹2.21Cr); yesterday's ₹91.1L is within the ±48% band.");
    stripCausalAttributions(r, inv({}));
    expect(r.answer).toContain("Friendship Day peak");
  });
});

describe("stripCausalAttributions — a calendar occasion offered as the reason (15-Sep gate-02)", () => {
  it("gate-02: 'The window included the Friendship Day peak on August 2, with …' goes whole; the verdict sentence stays", () => {
    const r = res(
      "Whitefield generated ₹44.0L in net sales for Aug 2–8 against a seasonal model expectation of ₹29.5L (+49.1%). This move is within normal expected trading bounds for this window length (historical noise band ±24.1%). The window included the Friendship Day peak on August 2, with Candles & Fragrance (₹7.5L) and Home Decor (₹7.4L) recording the highest category volumes.",
    );
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).not.toContain("window included");
    expect(r.answer).toContain("within normal expected trading bounds");
    expect(r.answer).toContain("₹44.0L");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^answer: dropped calendar-as-reason after a not-an-anomaly verdict/);
  });
  it("'post-event phase' / 'post-festival drop' with no causal marker still goes", () => {
    const r = res("Bills fell to 172 on Monday in the post-event phase. Net sales were ₹2.60L.");
    stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Net sales were ₹2.60L.");
    const r2 = res("Units were 6,041 on Thursday. The natural post-festival drop took the network to a quieter day.");
    stripCausalAttributions(r2, inv({}));
    expect(r2.answer).toBe("Units were 6,041 on Thursday.");
  });
  it("'the conclusion of the Friendship Day peak' and 'as the festival ended' are reasons too", () => {
    // A trailing "with the conclusion of …" is cut; the fact ("Bills dropped to 172") stays.
    const r = res("Bills dropped to 172 with the conclusion of the Friendship Day peak. Average bill value held at ₹1,509.");
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Bills dropped to 172. Average bill value held at ₹1,509.");
    expect(log[0]).toMatch(/^answer: trimmed calendar-as-reason/);
    const r2 = res("Sales eased as the festival ended. Bills were 2,341.");
    stripCausalAttributions(r2, inv({}));
    expect(r2.answer).toBe("Bills were 2,341.");
  });
  it("a trailing calendar clause is cut cleanly and the fact stays", () => {
    const r = res("Whitefield's sales reached ₹44.0L in the week, as the window included the Friendship Day peak. Bills were 3,143.");
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Whitefield's sales reached ₹44.0L in the week. Bills were 3,143.");
    expect(log[0]).toMatch(/^answer: trimmed calendar-as-reason/);
  });
  it("stating the calendar fact alone is fine", () => {
    const r = res("August 2 was Friendship Day. The comparison Saturday was the Friendship Day peak. Sales were ₹44.0L, within the ±24% band.");
    const log = stripCausalAttributions(r, inv({}));
    expect(log).toEqual([]);
    expect(r.answer).toContain("August 2 was Friendship Day.");
    expect(r.answer).toContain("The comparison Saturday was the Friendship Day peak.");
  });
  it("a verdict sentence that mentions the occasion is never touched", () => {
    const r = res("The post-festival dip is within the normal range for this store. Units were 552.");
    expect(stripCausalAttributions(r, inv({}))).toEqual([]);
    expect(r.answer).toContain("post-festival dip is within the normal range");
  });
  it("does not fire when the gate found a real anomaly", () => {
    const r = res("Bills spiked on peak Friendship Day demand. The window included the peak.");
    expect(stripCausalAttributions(r, inv({ outcome: "explained" }))).toEqual([]);
    expect(r.answer).toContain("window included");
  });
});

// ── Final pass (15-Sep, integrate/ask-final): the two remaining failures ─────

const baseline = { chosen: "seasonal_long", noiseBandPct: 26.6 };
/** gate-05 as the final pass saw it: SKU net sales at Koramangala, 2–8 Aug, +51.7% inside a ±26.6% band. */
function gate05(): GateOutcome {
  return {
    evidence: {
      metric: "sales_sku_day.sku_net_sales",
      displayName: "SKU Net Sales (₹)",
      profile: { kind: "amount", additive: true, unit: "₹", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: [], kindSource: "derived", kindReason: "SUM in ₹" },
      window: { start: "2026-08-02", end: "2026-08-08", n: 7 },
      scope: { level: "scope", observed: 7842025, expected: 5168670.5, deviationPct: 51.7223, test: "robust-z", statistic: 0.7, pValue: 0.448, pAdj: null, shareOfTotal: 1, impact: 2673354.5, unit: "₹", volume: "ok", flagged: false, direction: "up", baseline },
      rows: [],
      slices: [],
      status: "ok",
      calls: 4,
      ms: 60,
    },
    triage: { verdict: "not-an-anomaly", investigate: [], reason: "inside the band", by: "llm" },
    route: { route: "answer", reason: "strict", policy: "strict" },
  };
}
/** gate-07 as the final pass saw it: the CCAvenue payment→purchase ratio on 30 attempts, normal; three 3-attempt slices flagged. */
function gate07(scopeDenominator = 30): GateOutcome {
  const sliceRow = (dimension: string, key: string): GateOutcome["evidence"]["rows"][number] => ({
    level: "slice",
    dimension,
    key,
    observed: 0.6667,
    expected: 1,
    deviationPct: -33.3333,
    test: "robust-z",
    statistic: -3,
    pValue: 0.001,
    pAdj: 0.002,
    shareOfTotal: 0.1,
    impact: -0.333,
    unit: "%",
    volume: "ok",
    flagged: true,
    direction: "down",
    baseline: { chosen: "seasonal_excl", noiseBandPct: 4.8 },
    components: [
      { role: "numerator", observed: 2, expected: 3.5, deviationPct: -42.9, pValue: 0.5, flagged: false },
      { role: "denominator", observed: 3, expected: 7.5, deviationPct: -60, pValue: 0.3, flagged: false },
    ],
  });
  return {
    evidence: {
      metric: "fact_web_event.payment_success_rate",
      displayName: "Payment Attempt → Purchase Rate (%)",
      profile: { kind: "ratio", additive: false, unit: "%", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["device_type", "utm_source"], kindSource: "derived", kindReason: "ratio of two different sums" },
      window: { start: "2026-08-08", end: "2026-08-08", n: 1 },
      scope: {
        level: "scope",
        observed: 0.9,
        expected: 0.8494,
        deviationPct: 5.9551,
        test: "robust-z",
        statistic: 0.76,
        pValue: 0.45,
        pAdj: null,
        shareOfTotal: 1,
        impact: 0.05,
        unit: "%",
        volume: "ok",
        flagged: false,
        direction: "up",
        baseline: { chosen: "seasonal_excl", noiseBandPct: 4.8 },
        components: [
          { role: "numerator", observed: 27, expected: 27, deviationPct: 0, pValue: 1, flagged: false },
          { role: "denominator", observed: scopeDenominator, expected: 26.5, deviationPct: 13.2, pValue: 0.78, flagged: false },
        ],
      },
      rows: [sliceRow("device_type", "desktop"), sliceRow("utm_source", "whatsapp"), sliceRow("payment_method", "COD")],
      slices: [{ dimension: "device_type", source: "declared", origin: "declared" }],
      status: "ok",
      calls: 6,
      ms: 1600,
    },
    triage: { verdict: "localized", investigate: [{ dimension: "device_type", key: "desktop" }], reason: "localized", by: "llm" },
    route: { route: "rca", reason: "verdict", policy: "strict" },
  };
}

describe("gate-05 (final pass): the guard must leave a verdict sentence behind", () => {
  const shipped =
    "Koramangala's sales dropped from ₹1.26Cr (26 Jul–1 Aug) to ₹78.4L (2–8 Aug) following the Friendship Day surge on 2 Aug (₹41.2L), as pre-festival demand normalised. The slowdown was steepest in Candles & Fragrance (-₹9.70L) and Bags & Totes (-₹7.52L), with top SKU drops in EDP Perfume - Our Beloved Summer (-₹2.93L). Store-level footfall and conversion data were not computable for this window.";
  it("strips the causal clause AND prepends the code-built verdict line when nothing says the move is normal", () => {
    const r = res(shipped);
    const log = stripCausalAttributions(r, inv({ gate: gate05() }));
    expect(r.answer).toBe(
      "SKU Net Sales (₹) over 2 Aug – 8 Aug 2026 was ₹78.4L against ₹51.7L expected, which is within its normal range (up to ±26.6% is normal for it). Koramangala's sales dropped from ₹1.26Cr (26 Jul–1 Aug) to ₹78.4L (2–8 Aug). The slowdown was steepest in Candles & Fragrance (-₹9.70L) and Bags & Totes (-₹7.52L), with top SKU drops in EDP Perfume - Our Beloved Summer (-₹2.93L). Store-level footfall and conversion data were not computable for this window.",
    );
    expect(log).toEqual([
      expect.stringMatching(/^answer: trimmed causal attribution after a not-an-anomaly verdict "Koramangala's sales dropped/),
      "answer: prepended the code-built verdict line — no sentence said the move was within the normal range",
    ]);
  });
  it("prepends the verdict line even when nothing was stripped, and never when a verdict sentence is already there", () => {
    const bare = res("Koramangala's sales were ₹78.4L over 2–8 Aug. Candles & Fragrance led the slowdown.");
    const log = stripCausalAttributions(bare, inv({ gate: gate05() }));
    expect(bare.answer).toMatch(/^SKU Net Sales \(₹\) over 2 Aug – 8 Aug 2026 was ₹78\.4L against ₹51\.7L expected/);
    expect(log).toEqual(["answer: prepended the code-built verdict line — no sentence said the move was within the normal range"]);
    const fine = res("Koramangala's ₹78.4L over 2–8 Aug is within its normal range (expected ₹51.7L, band ±26.6%). Candles & Fragrance led the slowdown.");
    expect(stripCausalAttributions(fine, inv({ gate: gate05() }))).toEqual([]);
    expect(fine.answer).toMatch(/^Koramangala's/);
  });
  it("with no evidence to build from (the placeholder gate) the old behaviour stands", () => {
    const r = res("Sales fell due to weather. Bills were 2,341.");
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Bills were 2,341.");
    expect(log).toHaveLength(1);
  });
});

describe("gate-07 (final pass): under a localized verdict the scope sentences are guarded too", () => {
  const shipped =
    "Payment Attempt → Purchase Rate (%) overall on 2026-08-08 was WITHIN its normal range (0.900 vs expected 0.849, +6.0%). Specific localized drops occurred in: desktop (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution; whatsapp (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution; and COD (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution. For CCAvenue specifically, success rate was 90.0% yesterday vs 100.0% on the same day last week (2026-08-01), with failed sessions led by OTP timeouts (4) and insufficient funds (3) across Card (4) and UPI (3) attempts; technical probe response time was healthy at 284.5 ms, though probe uptime % was not explicitly gathered in this pass.";
  const localized = () => inv({ outcome: "explained", gate: gate07() });
  it("the guard applies (localized), the flagged-slice sentence is untouched, the scope's causal clause is cut and the thin-scope caveat is appended", () => {
    expect(noCauseGuardApplies(localized())).toBe(true);
    const r = res(shipped);
    const log = stripCausalAttributions(r, localized());
    expect(r.answer).toBe(
      "Payment Attempt → Purchase Rate (%) overall on 2026-08-08 was WITHIN its normal range (0.900 vs expected 0.849, +6.0%). Specific localized drops occurred in: desktop (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution; whatsapp (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution; and COD (0.667 vs expected 1, -33.3%) — thin: 3 in the denominator, below the 30 floor, so treat with caution. For CCAvenue specifically, success rate was 90.0% yesterday vs 100.0% on the same day last week (2026-08-01). Note that the overall figure itself rests on 30 in the denominator — under the 60 needed for a confident read — so treat the total with caution.",
    );
    expect(log).toEqual([
      expect.stringMatching(/^answer: trimmed causal attribution after a localized verdict \(scope sentence\) "For CCAvenue specifically/),
      "answer: appended the thin-scope caveat (30 in the denominator, under 60)",
    ]);
  });
  it("a flagged-slice sentence may attribute; a scope sentence may not", () => {
    const r = res("Overall conversion was within its normal range. Desktop fell because of OTP timeouts. The CCAvenue total dipped due to a gateway outage.");
    const log = stripCausalAttributions(r, localized());
    expect(r.answer).toContain("Desktop fell because of OTP timeouts.");
    expect(r.answer).toContain("The CCAvenue total dipped.");
    expect(r.answer).not.toContain("gateway outage");
    expect(log[0]).toMatch(/trimmed causal attribution after a localized verdict \(scope sentence\)/);
  });
  it("no thin-scope caveat when the scope has volume, or when the answer already caveats the total", () => {
    const fat = res("Overall conversion was within its normal range. Desktop fell hard.");
    expect(stripCausalAttributions(fat, inv({ outcome: "explained", gate: gate07(80) }))).toEqual([]);
    expect(fat.answer).not.toContain("Note that");
    const already = res("Overall conversion was within its normal range, though on only 30 attempts the total is thin. Desktop fell hard.");
    expect(stripCausalAttributions(already, localized())).toEqual([]);
    expect(already.answer).not.toContain("Note that");
  });
});

describe("threeway 15-Sep: a cut must leave a whole sentence or none", () => {
  it("Hgs gate-05: a 'due to' inside a ', while …' clause takes the whole clause — never '…(-3.6%), while store-specific footfall.'", () => {
    const r = res(
      "Average Bill Value declined slightly from ₹1,423 to ₹1,371 (-3.6%), while store-specific footfall and conversion metrics could not be isolated due to data sparsity. Re-align merchandising focus to non-festive Core Gifting and Home Decor to sustain baseline volume.",
    );
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe(
      "Average Bill Value declined slightly from ₹1,423 to ₹1,371 (-3.6%). Re-align merchandising focus to non-festive Core Gifting and Home Decor to sustain baseline volume.",
    );
    expect(log[0]).toMatch(/^answer: trimmed causal attribution/);
  });

  it("Hgd gate-10: '…(-61.5%) was directly | driven by …' leaves a copula and an adverb — the sentence goes, never '…was directly.'", () => {
    const r = res(
      "Units sold overall on Tuesday 4 August 2026 was 5,595 units, which is within its normal expected seasonal range against baseline (6,229 units, -10.2% deviation). The decline compared to the previous week (14,539 units on 28 July, -61.5%) was directly driven by lower transaction volume (2,261 bills vs 5,886 bills, -61.6%). Stock-out rates remained unchanged.",
    );
    const log = stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe(
      "Units sold overall on Tuesday 4 August 2026 was 5,595 units, which is within its normal expected seasonal range against baseline (6,229 units, -10.2% deviation). Stock-out rates remained unchanged.",
    );
    expect(log[0]).toMatch(/^answer: dropped causal attribution/);
  });

  it("a cut that would leave a bracket open is not a sentence either", () => {
    const r = res("Sales held at ₹78.4L (down from the peak, driven by fewer bills). Bills were 2,341.");
    stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Bills were 2,341.");
  });

  it("an adverb at the end of a clean cut is fine when no copula precedes it", () => {
    const r = res("Bills at Koramangala rose sharply due to the weekend. Sales were ₹78.4L.");
    stripCausalAttributions(r, inv({}));
    expect(r.answer).toBe("Bills at Koramangala rose sharply. Sales were ₹78.4L.");
  });
});
