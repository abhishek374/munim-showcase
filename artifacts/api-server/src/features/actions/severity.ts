/**
 * The one severity function — HANDOFF-actions-across-boards.md §10.1.
 *
 * Phase 1a (§15, §12 Step 0). This is the single place "act_today / needs_look
 * / worth_knowing" gets decided, replacing the three unrelated hand-picked
 * schemes described in the plan §7 (network-pulse's flat -3/-8 cutoffs,
 * inventory-aging's severity-by-kind, product-catalogue's mixed rules).
 *
 * STATUS: shadow mode only. Nothing in the live UI calls this yet.
 * `inventory-aging.ts` (the client provider) still assigns severity by hand
 * (`KIND_SEVERITY`, `RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR`) — see
 * `eval/actions-alert-policy/inventory-shadow.mjs` for the comparison this
 * function was built to support (§12 Step 1: "log both bands... Abhishek
 * reviews the table... the switch is flipped by deleting KIND_SEVERITY").
 * Do not wire this into a live severity assignment before that review.
 *
 * Pure, no I/O — unit-testable from a worktree with no DB and no data
 * service running (`munim-worktree-env`). The scanner that would compute
 * `observed`/`expected`/`deviationPct`/`spreadPct` from real data for the
 * non-`none` baseline methods (§10.2, generic server-side scanning) is
 * Phase 1b and does NOT exist yet — those code paths below are exercised
 * only by this file's own unit tests against synthetic verdicts, per §12
 * Step 0 ("Pure, unit-tested from a table of synthetic verdicts covering
 * every rule in §9.3. Nothing wired.").
 */
import type { AlertPolicy } from "../ask/semantic-layer/schema.js";

/**
 * Mirrors `artifacts/web/src/features/actions/types.ts`'s `ActionSeverity`.
 * Duplicated rather than imported: that file lives in the client package
 * (`@workspace/web`), which api-server does not depend on, and Phase 1a
 * does not move `BoardActionItem` server-side (that is §10.2 / Phase 1b, out
 * of scope here — see the plan's own migration path, §12). If Phase 1b moves
 * the item contract server-side, this alias should be deleted in favour of
 * importing the real type from wherever it then lives.
 */
export type ActionSeverity = "act_today" | "needs_look" | "worth_knowing";

/** §9.5 — what the scanner (or, in Phase 1a, a shadow script) hands back per
 * scanned entity, minus the `band` field this function derives. */
export interface ActionVerdictInput {
  table: string;
  metric: string;
  dimension: string | null;
  key: string | null;
  windowDays: number;
  observed: number;
  /** null for `baseline.method: "none"` — there is nothing to expect. */
  expected: number | null;
  deviationPct: number | null;
  spreadPct: number | null;
  sev: number | null;
  /** ₹ at stake over `windowDays`, already normalised by the caller (§9.3
   *  rule 2 — a per-day value like stock-out risk gets multiplied by
   *  `windowDays` upstream; this field is always "the window's worth"). */
  impactInr: number;
  method: AlertPolicy["baseline"]["method"];
  trendDays?: number;
  /**
   * Count of usable trailing baseline windows behind `spreadPct` (the anomaly
   * gate's 4 prior same-length windows, or fewer for a new/sparse entity).
   * Needed to apply `materiality.minHistoryPoints` (§9.3 rule 5: "a thin
   * history... caps at needs_look"). Not itself a field of `ActionVerdict` as
   * literally written in HANDOFF §9.5 — that section's interface has no slot
   * for it, but rule 5's prose requires the concept to exist somewhere, so it
   * is threaded through here as an explicit input rather than silently
   * skipped. Omit (or leave undefined) for `baseline.method: "none"`, which
   * has no history concept at all.
   */
  historyPoints?: number;
}

/** §9.5, band recomputed here from `sev` (or, for `method: "none"`, from the
 * impact tiers) rather than trusted from the input. */
export interface ActionVerdict extends ActionVerdictInput {
  band: "inside" | "outer" | "extreme";
}

export interface SeverityResult {
  severity: ActionSeverity;
  verdict: ActionVerdict;
}

/** §9.2 default noise floor — inherits the RCA anomaly gate's backtested 4%
 * (`rca-engine.ts:271-277`). Overridable per policy via `AlertPolicy.floorPct`. */
export const DEFAULT_FLOOR_PCT = 4;

/** §9.3 band-edge constants — "reviewed once" per §10.1. */
const SEV_ACT_TODAY = 2.5;
const SEV_NEEDS_LOOK = 1.5;
const IMPACT_ACT_TODAY_MULTIPLE = 3;

function directionMismatch(policy: AlertPolicy, deviationPct: number | null): boolean {
  if (policy.direction === "either" || deviationPct === null) return false;
  // direction: "down" means a DROP below expected is bad -> deviationPct < 0.
  // A store 12% ABOVE forecast under direction:"down" is not a problem (§9.3).
  if (policy.direction === "down") return deviationPct > 0;
  return deviationPct < 0; // direction: "up": a rise is bad; a fall is not.
}

function bandFromSev(sev: number): "inside" | "outer" | "extreme" {
  if (sev >= SEV_ACT_TODAY) return "extreme";
  if (sev >= SEV_NEEDS_LOOK) return "outer";
  return "inside";
}

/** Impact-tier pseudo-band for `method: "none"`, where there is no `sev` —
 * used only to populate `ActionVerdict.band` for display consistency; the
 * actual severity decision for "none" is impact tiers alone (§9.3 rule 4). */
function bandFromImpactTiers(impactInr: number, minImpactInr: number): "inside" | "outer" | "extreme" {
  if (impactInr >= IMPACT_ACT_TODAY_MULTIPLE * minImpactInr) return "extreme";
  if (impactInr >= minImpactInr) return "outer";
  return "inside";
}

/**
 * The one statistical test — HANDOFF-actions-across-boards.md §9.2/§9.3.
 * `null` = not emitted (§9.3's "(not emitted)" row).
 */
export function severityFor(policy: AlertPolicy, v: ActionVerdictInput): SeverityResult | null {
  const { materiality } = policy;
  const impactInr = v.impactInr;

  // §9.3 "(not emitted)" gate 1: below the materiality floor, full stop,
  // whatever the deviation.
  if (impactInr < materiality.minImpactInr) return null;

  // §9.3 "(not emitted)" gate 2: direction mismatch (only meaningful when
  // there is an expectation to move against).
  if (directionMismatch(policy, v.deviationPct)) return null;

  if (policy.baseline.method === "none") {
    // §9.3 rule 4: band by impact tiers alone — no baseline to test against.
    const tierBand = bandFromImpactTiers(impactInr, materiality.minImpactInr);
    const verdict: ActionVerdict = { ...v, band: tierBand };

    if (policy.informational) {
      // Informational policies (a transfer opportunity, a forecast note) are
      // capped at worth_knowing by construction — floor already cleared above.
      return { severity: "worth_knowing", verdict };
    }
    // impactInr >= minImpactInr already established by the gate above, so
    // this is exactly act_today / needs_look, never "not emitted" here.
    const severity: ActionSeverity = tierBand === "extreme" ? "act_today" : "needs_look";
    return { severity, verdict };
  }

  // Methods with a real expectation (weekday_matched / forecast_band / target).
  if (v.expected === null || v.sev === null) return null; // "no computable expectation"
  if (materiality.minBaseInr !== undefined && v.expected < materiality.minBaseInr) return null;

  const sev = v.sev;
  const band = bandFromSev(sev);
  const verdict: ActionVerdict = { ...v, band };

  if (policy.informational) {
    // Same rule as "none": informational is always worth_knowing once past
    // the floor, never driven by deviation (§9.3: "Never from deviation alone"
    // applies to the trend trigger below; informational policies bypass sev
    // entirely by the same "capped at worth_knowing, floor only" language).
    return { severity: "worth_knowing", verdict };
  }

  const historyOk =
    materiality.minHistoryPoints === undefined ||
    (v.historyPoints ?? Number.POSITIVE_INFINITY) >= materiality.minHistoryPoints;

  if (sev >= SEV_ACT_TODAY && impactInr >= IMPACT_ACT_TODAY_MULTIPLE * materiality.minImpactInr && historyOk) {
    return { severity: "act_today", verdict };
  }

  // needs_look absorbs: (a) the plain sev>=1.5 case, (b) anything that would
  // be act_today on sev but fails the 3x impact floor, and (c) anything with
  // fewer than minHistoryPoints behind its spread (§9.3 rule 5 — thin history
  // caps at needs_look rather than blocking the item outright).
  if (sev >= SEV_NEEDS_LOOK && impactInr >= materiality.minImpactInr) {
    return { severity: "needs_look", verdict };
  }

  // Inside the band (sev < 1.5): only a running same-direction trend earns
  // worth_knowing — never from deviation alone (§9.3).
  if (policy.trend && v.trendDays !== undefined && v.trendDays >= policy.trend.consecutiveDays) {
    return { severity: "worth_knowing", verdict };
  }

  return null;
}
