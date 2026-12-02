/**
 * severity.ts unit tests — HANDOFF-actions-across-boards.md §12 Step 0:
 * "Pure, unit-tested from a table of synthetic verdicts covering every rule
 * in §9.3. Nothing wired." No DB, no data service — synthetic input only,
 * runnable from any worktree (`munim-worktree-env`).
 */
import { describe, expect, it } from "vitest";
import { severityFor, type ActionVerdictInput } from "./severity.js";
import type { AlertPolicy } from "../ask/semantic-layer/schema.js";

function baseVerdict(overrides: Partial<ActionVerdictInput> = {}): ActionVerdictInput {
  return {
    table: "v4_trading_day",
    metric: "net_sales",
    dimension: "store_id",
    key: "s1",
    windowDays: 1,
    observed: 100_000,
    expected: 120_000,
    deviationPct: -16.7,
    spreadPct: 5,
    sev: 3.34, // 16.7 / max(5, 4)
    impactInr: 50_000,
    method: "weekday_matched",
    ...overrides,
  };
}

const noneImpactPolicy: AlertPolicy = {
  dimension: "sku_store",
  windowDays: 7,
  direction: "up",
  baseline: { method: "none" },
  impact: { kind: "value" },
  materiality: { minImpactInr: 7_000 },
};

const weekdayPolicy: AlertPolicy = {
  dimension: "store_id",
  windowDays: 1,
  direction: "down",
  baseline: { method: "weekday_matched", historyWindows: 4 },
  impact: { kind: "gap_vs_expected" },
  materiality: { minImpactInr: 10_000, minBaseInr: 25_000, minHistoryPoints: 3 },
  trend: { consecutiveDays: 3 },
};

describe("severityFor — method: none (§9.3 rule 4, impact tiers only)", () => {
  it("act_today when impact clears 3x the floor", () => {
    const r = severityFor(noneImpactPolicy, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 21_000 }));
    expect(r?.severity).toBe("act_today");
    expect(r?.verdict.band).toBe("extreme");
  });

  it("needs_look when impact clears the floor but not 3x", () => {
    const r = severityFor(noneImpactPolicy, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 10_000 }));
    expect(r?.severity).toBe("needs_look");
    expect(r?.verdict.band).toBe("outer");
  });

  it("not emitted below the materiality floor, however small the gap to it", () => {
    const r = severityFor(noneImpactPolicy, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 6_999 }));
    expect(r).toBeNull();
  });

  it("a small stock-out (real regression target) drops out of act_today", () => {
    // The exact failure mode §7.2 names: a Rs 500/day stock-out landing in
    // act_today under the old KIND_SEVERITY scheme. Rs 500/day * 7 = Rs 3,500.
    const r = severityFor(noneImpactPolicy, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 3_500 }));
    expect(r).toBeNull();
  });

  it("informational caps at worth_knowing regardless of magnitude, once past the floor", () => {
    const bigTransfer: AlertPolicy = { ...noneImpactPolicy, informational: true, materiality: { minImpactInr: 10_000 } };
    const r = severityFor(bigTransfer, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 500_000 }));
    expect(r?.severity).toBe("worth_knowing");
  });

  it("informational still respects the floor", () => {
    const bigTransfer: AlertPolicy = { ...noneImpactPolicy, informational: true, materiality: { minImpactInr: 10_000 } };
    const r = severityFor(bigTransfer, baseVerdict({ method: "none", expected: null, deviationPct: null, sev: null, impactInr: 9_999 }));
    expect(r).toBeNull();
  });
});

describe("severityFor — statistical methods (§9.2/§9.3, sev ratio)", () => {
  it("act_today: sev >= 2.5 and impact >= 3x floor and direction matches", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 3.34, deviationPct: -16.7, impactInr: 35_000 }));
    expect(r?.severity).toBe("act_today");
    expect(r?.verdict.band).toBe("extreme");
  });

  it("needs_look: sev >= 1.5 but below act_today's sev or impact bar", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 1.8, deviationPct: -9, impactInr: 12_000 }));
    expect(r?.severity).toBe("needs_look");
    expect(r?.verdict.band).toBe("outer");
  });

  it("needs_look: sev clears 2.5 but impact fails the 3x floor (falls back, not blocked)", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 3.0, deviationPct: -18, impactInr: 15_000 })); // < 3*10,000
    expect(r?.severity).toBe("needs_look");
  });

  it("thin history caps an otherwise-act_today item at needs_look (rule 5)", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 3.0, deviationPct: -18, impactInr: 35_000, historyPoints: 2 }));
    expect(r?.severity).toBe("needs_look");
  });

  it("direction mismatch: a store ABOVE forecast under direction:down is not emitted", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 3.0, deviationPct: +12, impactInr: 35_000 }));
    expect(r).toBeNull();
  });

  it("below minBaseInr: too small an entity to judge statistically", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 3.0, deviationPct: -18, impactInr: 35_000, expected: 10_000 }));
    expect(r).toBeNull();
  });

  it("no computable expectation (expected null) is not emitted", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ expected: null, sev: null }));
    expect(r).toBeNull();
  });

  it("inside the band (sev < 1.5) with no trend: not emitted — never from deviation alone", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 0.8, deviationPct: -3, impactInr: 35_000 }));
    expect(r).toBeNull();
  });

  it("inside the band but a running trend clears worth_knowing", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 0.9, deviationPct: -4, impactInr: 12_000, trendDays: 3 }));
    expect(r?.severity).toBe("worth_knowing");
  });

  it("inside the band with a trend shorter than the policy requires: not emitted", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 0.9, deviationPct: -4, impactInr: 12_000, trendDays: 1 }));
    expect(r).toBeNull();
  });

  it("informational bypasses sev entirely once past the floor (e.g. a forecast-band note)", () => {
    const informational: AlertPolicy = {
      dimension: null,
      windowDays: 1,
      direction: "either",
      informational: true,
      baseline: { method: "forecast_band", lowerColumn: "lower_80", upperColumn: "upper_80", centerColumn: "forecast" },
      impact: { kind: "gap_vs_expected" },
      materiality: { minImpactInr: 50_000 },
    };
    const r = severityFor(informational, baseVerdict({ method: "forecast_band", sev: 0.1, deviationPct: 1, impactInr: 900_000 }));
    expect(r?.severity).toBe("worth_knowing");
  });

  it("impact below the floor is not emitted even at extreme sev", () => {
    const r = severityFor(weekdayPolicy, baseVerdict({ sev: 5, deviationPct: -40, impactInr: 5_000 }));
    expect(r).toBeNull();
  });
});

describe("severityFor — band field on the returned verdict", () => {
  it("mirrors the sev thresholds (§9.5: inside <1.5, outer 1.5-2.5, extreme >=2.5)", () => {
    expect(severityFor(weekdayPolicy, baseVerdict({ sev: 1.49, deviationPct: -6, impactInr: 12_000 }))).toBeNull();
    expect(severityFor(weekdayPolicy, baseVerdict({ sev: 1.5, deviationPct: -6, impactInr: 12_000 }))?.verdict.band).toBe("outer");
    expect(severityFor(weekdayPolicy, baseVerdict({ sev: 2.5, deviationPct: -10, impactInr: 35_000 }))?.verdict.band).toBe("extreme");
  });
});
