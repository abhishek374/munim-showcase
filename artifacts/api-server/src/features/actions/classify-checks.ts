/**
 * Investigation → the three-way breakdown (HANDOFF-actions-across-boards §19.2).
 * Pure: no executor, no DB, no LLM.
 *
 * The RCA engine already measures every declared driver, verifies every
 * material slice, and records what it could not run. What it never did was
 * SAY which of those is which — a checked-and-normal driver, a checked-and-
 * anomalous driver, and a factor with no data behind it all rendered alike
 * or not at all. This module sorts every one of them into exactly one of
 * `CheckOutcome`'s buckets (types.ts documents the buckets); render-insight
 * narrates from the result and never re-derives a verdict.
 *
 * The stock-out driver is the one place the bucket comes from evidence the
 * engine does not have: the §19.3 lost-sales estimate (own velocity × days
 * out × price). With it, "no seller sat at zero" is a real ruled-out and a
 * positive estimate is a contribution in its own, more hedged register
 * (kind "estimate"). Without it, the driver is classified like any other.
 */
import type { DriverCheck, Investigation } from "../ask/rca-engine.js";
import type { UnmeasuredFactor } from "../ask/semantic-layer/schema.js";
import { dimLabel, inr, pct } from "./format.js";
import type { InvestigationCheck, StockoutLostSales } from "./types.js";

/**
 * A slice that is a calendar attribute of the window, not something anyone
 * can act on: "is holiday: false", "is payday window: true", "month:
 * 2026-07". The engine verifies them like any other slice and, on a window
 * that straddles an occasion, they all come back "supported" at 200%+ of the
 * move together (seen 5-Sep). They are context, never a contribution.
 */
export function isCalendarSlice(dimension: string, key: string): boolean {
  // Weekday is deliberately NOT here: a "Sat" slice is a real, checkable
  // pattern the engine and its tests treat as a slice like any other.
  return /(^|[._])(is_|month$|holiday|payday|phase$)/i.test(dimension) || /^(true|false)$/i.test(key);
}

/** The one declared driver whose bucket the lost-sales estimate decides. */
export const STOCKOUT_DRIVER = "v4_inventory_snapshot.stockout_rate";

export interface ClassifyContext {
  /** MetricDef.unmeasured for the primary metric — factors with no data at all. */
  unmeasured?: UnmeasuredFactor[];
  lostSales?: StockoutLostSales | null;
}

/**
 * Same rule the engine uses to call an anomalous driver a cause
 * (rca-engine.ts, `consistentAnomalousDriver`): a "same" driver moves with
 * the primary, an "inverse" one against it. Window-over-window signs, as
 * the engine compares them.
 */
export function driverConsistent(d: Pick<DriverCheck, "direction" | "pctChange">, primaryPct: number | null): boolean {
  if (d.pctChange === null || primaryPct === null) return false;
  return d.direction === "same" ? d.pctChange * primaryPct > 0 : d.pctChange * primaryPct < 0;
}

/** The estimable items of a lost-sales result — the ones that count toward totalInr. */
export function estimableItems(ls: StockoutLostSales): StockoutLostSales["items"] {
  return ls.items.filter((i) => i.estInr !== null && i.estInr > 0);
}

export function classifyDriver(d: DriverCheck, inv: Pick<Investigation, "totalDelta">, lostSales?: StockoutLostSales | null): InvestigationCheck {
  const base = { factor: d.displayName, kind: d.kind } as const;
  if (d.metric === STOCKOUT_DRIVER && lostSales) {
    if (!lostSales.items.length) {
      return { ...base, outcome: "ruled-out", detail: "no proven seller sat at zero stock this window" };
    }
    const est = estimableItems(lostSales);
    if (est.length) {
      const share = lostSales.pctOfGap === null ? "" : ` — roughly ${lostSales.pctOfGap < 1 ? "under 1" : lostSales.pctOfGap}% of the gap`;
      return { ...base, kind: "estimate", outcome: "contributes", detail: `an estimated ${inr(lostSales.totalInr)} foregone${share} (estimate, not verified)` };
    }
    return {
      ...base,
      outcome: "inconclusive",
      detail: `${lostSales.items.length} SKU${lostSales.items.length === 1 ? "" : "s"} sat at zero but too little in-stock history to estimate`,
    };
  }
  if (d.status === "unavailable") return { ...base, outcome: "not-measurable", detail: "declared driver — no figure for this window" };
  const own = pct(d.deviationPct ?? d.pctChange);
  if (d.anomalous === true) {
    return driverConsistent(d, inv.totalDelta.pctChange)
      ? { ...base, outcome: "contributes", detail: `${own} vs its own baseline` }
      : { ...base, outcome: "ruled-out", detail: `${own} vs its own baseline — moved the other way` };
  }
  if (d.anomalous === false) return { ...base, outcome: "ruled-out", detail: "within its normal range" };
  // The driver's table has no date axis / no baseline: the plain movement
  // stands, but nobody can say whether it is unusual. Undecided, not ruled out.
  return d.pctChange === null
    ? { ...base, outcome: "inconclusive", detail: "no figure for the window before" }
    : { ...base, outcome: "inconclusive", detail: `${pct(d.pctChange)} vs the window before — no baseline of its own` };
}

export function classifyChecks(inv: Investigation, ctx: ClassifyContext = {}): InvestigationCheck[] {
  const out: InvestigationCheck[] = [];
  for (const d of inv.driverChecks ?? []) out.push(classifyDriver(d, inv, ctx.lostSales));
  for (const h of inv.hypotheses) {
    const v = h.verification;
    if (!v) continue; // never reached — dimensionsSkipped narrates the budget, not this list
    const factor = `${dimLabel(h.dimension)} "${h.contributorKey}"`;
    const detail = v.contributionPct === null ? "filtered re-measure unavailable" : `${v.contributionPct}% of the move`;
    // Only a SUPPORTED calendar slice is demoted: refuted stays "ruled out",
    // which is the truer word for it.
    const calendar = v.verdict === "supported" && isCalendarSlice(h.dimension, h.contributorKey);
    out.push({
      factor,
      kind: "segment",
      outcome: calendar ? "inconclusive" : v.verdict === "supported" ? "contributes" : v.verdict === "refuted" ? "ruled-out" : "inconclusive",
      detail: calendar ? `${detail} — a calendar attribute of the window, not a lever` : detail,
    });
  }
  for (const u of ctx.unmeasured ?? []) out.push({ factor: u.factor, kind: "absent", outcome: "not-measurable", detail: u.reason });
  return out;
}

/** True when anything checked points at the move — the fully-ruled-out case is the negation. */
export function anythingContributes(checks: InvestigationCheck[]): boolean {
  return checks.some((c) => c.outcome === "contributes");
}
