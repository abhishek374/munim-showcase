/**
 * Anomaly gate v2 — the answer-side contracts, pure (no IO): the localized
 * contract check and its code-built line, the thin-slice caveat, the
 * evidence-built answer that replaces a blanket non-answer, and the
 * LOCALIZED CONTRACT line the gate block carries. Fixtures are the judged
 * 15-Sep failures: gate-06 (units, three stores flagged, total normal) and
 * gate-07 (a ratio whose flagged slices hold 3 attempts each).
 */
import { describe, it, expect, beforeAll } from "vitest";
import {
  localizedSlices,
  isThinSlice,
  checkLocalizedAnswer,
  localizedContractLine,
  localizedRevisionBlock,
  evidenceAnswer,
  isNonAnswer,
  gateBlock,
  sliceLabel,
  scopeDenominator,
  isThinScope,
  thinScopeCaveat,
  normalVerdictLine,
  bandInvariantHolds,
  defaultCalendar,
  profileMetric,
  concentrationNarration,
  type GateOutcome,
  type GateEvidence,
  type GateRow,
  type GateConcentration,
} from "./anomaly-gate.js";
import { storeNameById } from "./stores.js";

beforeAll(() => {
  storeNameById.set("s1", "Jayanagar");
  storeNameById.set("s5", "Whitefield");
  storeNameById.set("s6", "Sadashivanagar");
});

const baseline = { chosen: "seasonal_long", noiseBandPct: 27.9 };
const slice = (key: string, observed: number, expected: number, impact: number, over: Partial<GateRow> = {}): GateRow => ({
  level: "slice",
  dimension: "store_id",
  dimensionSource: "declared",
  key,
  observed,
  expected,
  deviationPct: Math.round(((observed - expected) / expected) * 1000) / 10,
  test: "neg-binomial",
  statistic: 10,
  pValue: 1e-8,
  pAdj: 1e-7,
  shareOfTotal: 0.15,
  impact,
  unit: "units",
  volume: "ok",
  flagged: true,
  direction: observed < expected ? "down" : "up",
  baseline,
  ...over,
});

function units(rows: GateRow[], verdict: GateOutcome["triage"]["verdict"] = "localized"): GateOutcome {
  const evidence: GateEvidence = {
    metric: "v4_trading_day.units_sold",
    displayName: "Units Sold",
    profile: { kind: "count", additive: true, unit: "units", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "declared", kindReason: "declared" },
    window: { start: "2026-08-06", end: "2026-08-06", n: 1 },
    scope: { level: "scope", observed: 6041, expected: 7422, deviationPct: -18.6, test: "neg-binomial", statistic: 1199, pValue: 0.64, pAdj: null, shareOfTotal: 1, impact: -1381, unit: "units", volume: "ok", flagged: false, direction: "down", baseline },
    rows,
    slices: [{ dimension: "store_id", source: "declared", origin: "declared" }],
    status: "ok",
    calls: 2,
    ms: 100,
  };
  return {
    evidence,
    triage: { verdict, investigate: rows.filter((r) => r.flagged).map((r) => ({ dimension: r.dimension!, key: r.key! })), reason: "rules", by: "rules" },
    route: { route: verdict === "not-an-anomaly" ? "answer" : "rca", reason: verdict === "not-an-anomaly" ? "strict" : "verdict", policy: "strict" },
  };
}

const gate06 = () => units([slice("s1", 451, 1265, -814), slice("s5", 552, 1354, -802), slice("s6", 401, 914, -513), slice("s2", 900, 950, -50, { flagged: false })]);

function ratio(denominator: number): GateOutcome {
  const row: GateRow = {
    ...slice("desktop", 0.6667, 1, -0.333, { dimension: "device_type", test: "robust-z", unit: "%" }),
    components: [
      { role: "numerator", observed: 2, expected: 3.5, deviationPct: -42.9, pValue: 0.5, flagged: false },
      { role: "denominator", observed: denominator, expected: 7.5, deviationPct: -60, pValue: 0.3, flagged: false },
    ],
  };
  const o = units([row]);
  o.evidence.metric = "fact_web_event.payment_success_rate";
  o.evidence.displayName = "Payment Attempt → Purchase Rate (%)";
  o.evidence.profile = { ...o.evidence.profile, kind: "ratio", additive: false, unit: "%", sliceBy: ["device_type"] };
  o.evidence.scope = { ...o.evidence.scope!, observed: 0.9, expected: 0.849, deviationPct: 6.0, unit: "%", direction: "up" };
  return o;
}

describe("localizedSlices / sliceLabel / isThinSlice", () => {
  it("lists the flagged, volume-ok slices largest impact first, labelled by store name", () => {
    const s = localizedSlices(gate06());
    expect(s.map((x) => x.key)).toEqual(["s1", "s5", "s6"]);
    expect(s.map((x) => x.label)).toEqual(["Jayanagar", "Whitefield", "Sadashivanagar"]);
    expect(s.every((x) => !x.thin)).toBe(true);
    expect(sliceLabel("store_id", "s9")).toBe("s9");
    expect(sliceLabel("device_type", "desktop")).toBe("desktop");
  });

  it("concentrationNarration resolves a store_id driver to its store name, not the raw key", () => {
    const note: GateConcentration = {
      drivers: [{ dimension: "store_id", key: "s6", impactShare: 0.73 }],
      oppositeCount: 5,
      totalTested: 6,
      shareOfMove: 1.65,
    };
    const line = concentrationNarration(note);
    expect(line).toContain("Sadashivanagar");
    expect(line).not.toContain("s6");
    expect(line).toContain("5 of 6 slices moved the other way");
  });

  it("concentrationNarration falls back to the raw key when the note carries no dimension", () => {
    const note: GateConcentration = { drivers: [{ dimension: null, key: "s6", impactShare: 0.73 }], oppositeCount: 5, totalTested: 6, shareOfMove: 1.65 };
    expect(concentrationNarration(note)).toContain("s6");
  });

  it("concentrationNarration names two drivers on a two-slice note", () => {
    const note: GateConcentration = {
      drivers: [
        { dimension: "store_id", key: "s1", impactShare: 0.4 },
        { dimension: "store_id", key: "s5", impactShare: 0.35 },
      ],
      oppositeCount: 4,
      totalTested: 6,
      shareOfMove: 1.1,
    };
    const line = concentrationNarration(note);
    expect(line).toContain("Jayanagar");
    expect(line).toContain("Whitefield");
  });
  it("a ratio slice with 3 attempts is thin under a floor of 30; 40 is not; a count is never thin", () => {
    const thin = ratio(3);
    expect(isThinSlice(thin.evidence.rows[0]!, thin.evidence.profile)).toBe(true);
    expect(localizedSlices(thin)[0]).toMatchObject({ thin: true, denominator: 3 });
    const fat = ratio(40);
    expect(isThinSlice(fat.evidence.rows[0]!, fat.evidence.profile)).toBe(false);
    expect(isThinSlice(gate06().evidence.rows[0]!, gate06().evidence.profile)).toBe(false);
  });
});

describe("checkLocalizedAnswer — the contract in code", () => {
  it("gate-06's shipped answer fails: the total is not stated as normal and no flagged store is named", () => {
    const c = checkLocalizedAnswer(gate06(), "Network units fell from 19,913 on Thursday 30 July to 6,041 on Thursday 6 August (-69.7%) due to the natural post-festival drop following the Rakhi peak.");
    expect(c.ok).toBe(false);
    expect(c.totalStated).toBe(false);
    expect(c.missing.map((s) => s.label)).toEqual(["Jayanagar", "Whitefield", "Sadashivanagar"]);
  });
  it("passes when the total is within range and every flagged slice is named — by label, raw key, or dimension=key, in the answer or the supporting line", () => {
    const o = gate06();
    expect(checkLocalizedAnswer(o, "Units overall were within the normal range (6,041 vs 7,422). The drop sits in Jayanagar, Whitefield and Sadashivanagar.").ok).toBe(true);
    expect(checkLocalizedAnswer(o, "Units overall were not an anomaly. s1, s5 and store_id=s6 fell hard.").ok).toBe(true);
    expect(checkLocalizedAnswer(o, "Units overall were within its band.", "Jayanagar, Whitefield and Sadashivanagar fell.").ok).toBe(true);
    // A key inside another token does not count ("s5" inside "s55").
    const c = checkLocalizedAnswer(o, "Units overall were within its band. Jayanagar, s55 and Sadashivanagar fell.");
    expect(c.ok).toBe(false);
    expect(c.missing.map((s) => s.key)).toEqual(["s5"]);
    // The total must be stated in the answer itself, not only the supporting line.
    expect(checkLocalizedAnswer(o, "Jayanagar, Whitefield and Sadashivanagar fell.", "Within normal range overall.").totalStated).toBe(false);
  });
});

describe("localizedContractLine / localizedRevisionBlock / gateBlock", () => {
  it("builds the total's verdict with figures, then the flagged slices in impact order", () => {
    const line = localizedContractLine(gate06());
    expect(line).toBe(
      "Units Sold on 6 Aug 2026 was within its normal range: 6,041 against 7,422 expected (-18.6%, where up to ±27.9% is normal for it). The drop sits in Jayanagar (451 against 1,265 expected, -64.3%), Whitefield (552 against 1,354 expected, -59.2%), Sadashivanagar (401 against 914 expected, -56.1%).",
    );
    expect(checkLocalizedAnswer(gate06(), line).ok).toBe(true);
  });
  it("a thin slice carries its caveat", () => {
    const line = localizedContractLine(ratio(3));
    expect(line).toContain("desktop (0.667 against 1 expected, -33.3%) — on only 3 cases, under the 30 needed, so treat with caution");
    expect(localizedContractLine(ratio(40))).not.toContain("— on only");
  });
  it("the revision block names only what the draft missed", () => {
    const o = gate06();
    const c = checkLocalizedAnswer(o, "Units overall were within the normal range. Jayanagar fell hard.");
    const block = localizedRevisionBlock(c, o);
    expect(block).toMatch(/^LOCALIZED CONTRACT/);
    expect(block).toContain("Whitefield (552 against 1,354 expected, -59.2%)");
    expect(block).toContain("Sadashivanagar");
    expect(block).not.toContain("Jayanagar");
    expect(block).not.toContain("first sentence");
    const c2 = checkLocalizedAnswer(o, "Jayanagar, Whitefield and Sadashivanagar fell.");
    expect(localizedRevisionBlock(c2, o)).toContain("first sentence must say, in plain words, that Units Sold on 6 Aug 2026 was within its normal range");
    expect(localizedRevisionBlock(c2, o)).not.toMatch(/noise band|WITHIN|2026-08-06/);
  });
  it("the gate block carries the LOCALIZED CONTRACT line only for a localized verdict", () => {
    expect(gateBlock(gate06())).toContain("LOCALIZED CONTRACT");
    expect(gateBlock(gate06())).toContain("Jayanagar (451 against 1,265 expected, -64.3%)");
    expect(gateBlock(units([], "not-an-anomaly"))).not.toContain("LOCALIZED CONTRACT");
  });
});

describe("evidenceAnswer / isNonAnswer — the non-answer fallback", () => {
  it("recognises the blanket non-answer and an empty answer", () => {
    expect(isNonAnswer('I could not put together an answer for "Why?" from the gathered data — please try rephrasing or narrowing the question.')).toBe(true);
    expect(isNonAnswer("")).toBe(true);
    expect(isNonAnswer("   ")).toBe(true);
    expect(isNonAnswer(undefined)).toBe(true);
    expect(isNonAnswer("Units overall were within range.")).toBe(false);
  });
  it("localized → the contract line; not-an-anomaly → the total, no slice; anomaly → outside its range", () => {
    expect(evidenceAnswer(gate06())).toContain("Units Sold on 6 Aug 2026 was within its normal range: 6,041 against 7,422 expected (-18.6%, where up to ±27.9% is normal for it). The drop sits in Jayanagar");
    expect(evidenceAnswer(gate06())).toContain("seasonal long baseline chosen by backtest");
    const normal = evidenceAnswer(units([], "not-an-anomaly"))!;
    expect(normal).toContain("was within its normal range: 6,041 against 7,422 expected");
    expect(normal).toContain("No slice moved outside what is normal for it.");
    const anomaly = units([slice("s5", 100, 1354, -1254)], "anomaly");
    anomaly.evidence.scope!.flagged = true;
    expect(evidenceAnswer(anomaly)).toContain("was outside its normal range");
    expect(evidenceAnswer(anomaly)).toContain("Whitefield (100 against 1,354 expected");
    expect(evidenceAnswer(anomaly)).toContain("the gate's own reading of the numbers");
  });
  it("a thin scope (denominator under twice the floor) is caveated in the built lines and the gate block", () => {
    const thin = ratio(3);
    thin.evidence.scope!.components = [
      { role: "numerator", observed: 27, expected: 27, deviationPct: 0, pValue: 1, flagged: false },
      { role: "denominator", observed: 30, expected: 26.5, deviationPct: 13.2, pValue: 0.78, flagged: false },
    ];
    expect(scopeDenominator(thin)).toBe(30);
    expect(isThinScope(thin)).toBe(true);
    expect(localizedContractLine(thin)).toContain("0.900 against 0.849 expected (+6.0%, where up to ±27.9% is normal for it) (on only 30 cases, under the 60 needed to be sure).");
    expect(evidenceAnswer(thin)).toContain("under the 60 needed to be sure");
    expect(gateBlock(thin)).toContain("The total itself is thin (30 in the denominator, under the 60 needed for a confident read)");
    expect(thinScopeCaveat(thin)).toBe("Note that the overall figure itself rests on 30 in the denominator — under the 60 needed for a confident read — so treat the total with caution.");
    expect(normalVerdictLine(thin)).toBe("Payment Attempt → Purchase Rate (%) on 6 Aug 2026 was 0.900 against 0.849 expected, which is within its normal range (up to ±27.9% is normal for it) (on only 30 cases, under the 60 needed to be sure).");
    // 80 attempts is enough; a count metric has no denominator at all.
    thin.evidence.scope!.components![1]!.observed = 80;
    expect(isThinScope(thin)).toBe(false);
    expect(thinScopeCaveat(thin)).toBeNull();
    expect(scopeDenominator(gate06())).toBeNull();
    expect(isThinScope(gate06())).toBe(false);
  });
  it("normalVerdictLine: the total, expected, band and verdict from the evidence; ₹ units render as rupees; null without a scope", () => {
    const o = units([], "not-an-anomaly");
    o.evidence.displayName = "SKU Net Sales (₹)";
    o.evidence.profile = { ...o.evidence.profile, kind: "amount", unit: "₹" };
    o.evidence.window = { start: "2026-08-02", end: "2026-08-08", n: 7 };
    o.evidence.scope = { ...o.evidence.scope!, observed: 7842025, expected: 5168670.5, deviationPct: 51.7, unit: "₹", baseline: { chosen: "seasonal_long", noiseBandPct: 26.6 } };
    expect(normalVerdictLine(o)).toBe("SKU Net Sales (₹) over 2 Aug – 8 Aug 2026 was ₹78.4L against ₹51.7L expected, which is within its normal range (up to ±26.6% is normal for it).");
    expect(normalVerdictLine(gate06())).toBe("Units Sold on 6 Aug 2026 was 6,041 against 7,422 expected, which is within its normal range (up to ±27.9% is normal for it).");
    const noScope = units([], "not-an-anomaly");
    noScope.evidence.scope = null;
    expect(normalVerdictLine(noScope)).toBeNull();
    expect(normalVerdictLine({} as GateOutcome)).toBeNull();
  });
  it("is null when the gate has no evidence to speak from", () => {
    const o = units([], "not-applicable");
    o.evidence.status = "not-applicable";
    expect(evidenceAnswer(o)).toBeNull();
    const noScope = units([], "not-an-anomaly");
    noScope.evidence.scope = null;
    expect(evidenceAnswer(noScope)).toBeNull();
  });
});

describe("the band rule — the band the answer quotes is the band the test used", () => {
  const row = (deviationPct: number, band: number | null, flagged: boolean, over: Partial<GateRow> = {}): GateRow =>
    ({ ...slice("s1", 100, 100, 0), deviationPct, flagged, baseline: { chosen: "seasonal", noiseBandPct: band, bandExact: true }, ...over }) as GateRow;
  it("flagged ⟺ |deviationPct| > noiseBandPct on every tested row; the shipped gate-05 numbers violate it", () => {
    expect(bandInvariantHolds(row(51.7, 26.6, false))).toBe(false); // the final-pass contradiction
    expect(bandInvariantHolds(row(51.7, 95.0, false))).toBe(true);
    expect(bandInvariantHolds(row(-64.3, 27.9, true))).toBe(true);
    expect(bandInvariantHolds(row(-20, 27.9, true))).toBe(false);
    expect(bandInvariantHolds(row(20, 27.9, false))).toBe(true);
  });
  it("is not judged without a band, without a test, or when BH already marked the band inexact", () => {
    expect(bandInvariantHolds(row(51.7, null, false))).toBeNull();
    expect(bandInvariantHolds(row(51.7, 26.6, false, { pValue: null }))).toBeNull();
    expect(bandInvariantHolds(row(51.7, 26.6, false, { volume: "insufficient" }))).toBeNull();
    const adjusted = row(51.7, 26.6, false);
    adjusted.baseline.bandExact = false;
    expect(bandInvariantHolds(adjusted)).toBeNull();
  });
  it("every sentence built from a scope row quotes that same band", () => {
    const o = units([], "not-an-anomaly");
    o.evidence.scope!.deviationPct = 20;
    o.evidence.scope!.baseline = { chosen: "seasonal_long", noiseBandPct: 78.8, backtestErrorPct: 27.9, bandExact: true };
    expect(normalVerdictLine(o)).toContain("(up to ±78.8% is normal for it)");
    expect(evidenceAnswer(o)).toContain("up to ±78.8% is normal for it");
    expect(gateBlock(o)).toContain("backtest error 27.9%; normal range ±78.8% = the deviation beyond which this test flags");
    expect(gateBlock(o)).not.toContain("27.9%)");
  });
});

describe("the business calendar is shared", () => {
  it("a dated table without its own calendarExclusions inherits the declared one", () => {
    const cal = defaultCalendar();
    expect(cal).toBeDefined();
    expect(profileMetric("v4_trading_day", "net_sales")?.calendarExclusions).toEqual(cal);
    const sku = profileMetric("sales_sku_day", "sku_net_sales");
    expect(sku).not.toBeNull();
    expect(sku?.calendarExclusions).toEqual(cal);
  });
});
