/**
 * Ask Munim — RCA engine: discovery, then verification. Both BEFORE the
 * answer is written, so the explanation is built on evidence rather than
 * validated after the fact.
 *
 * DISCOVERY — identify explanatory dimensions (from the semantic layer's
 * declared dimensions, ordered by pattern-memory priors), then a SHALLOW
 * MATERIALITY SCAN: for each dimension, the primary metric grouped by it
 * over the current window vs the immediately-prior window, contribution
 * shares computed in code. Cheap, deterministic pandas — no LLM.
 *
 * HYPOTHESES — generated and ranked from observed signals ("category mix:
 * Candles & Fragrance accounts for 71% of the drop"), never speculated
 * first and evidenced later.
 *
 * VERIFICATION — targeted tests on the top-ranked hypotheses: re-measure
 * the delta filtered to the implicated contributor, quantifying its share
 * of the observed change. supported / refuted / inconclusive by thresholds.
 *
 * BUDGETS (hard): dimension scans, hypotheses, verification tests — an
 * investigation is bounded work, never an open crawl.
 *
 * The full investigation state rides on the answer (AskResult.investigation)
 * so the user can see the approach and redirect it ("check SKU mix") — and
 * the outcome is persisted to pattern memory (rca-patterns.ts) as prior
 * knowledge for the next investigation.
 *
 * SHAPE (15-Sep-2026, .agents/specs/rca-subgraph-steer.md): the investigation
 * itself runs as a LangGraph subgraph (rca-graph.ts) — one node per section
 * above, budgets in the route functions, the SAME executor calls in the SAME
 * order as the monolithic engine it replaced (rca-parity.test.ts). This file
 * keeps the types, RCA_BUDGETS, target selection, the shared step helpers,
 * the answer-prompt block and `runRcaInvestigation`, which is now a thin
 * wrapper that invokes the compiled subgraph — the same one the Ask graph's
 * rca node invokes. Behind ASK_RCA_STEER the subgraph adds a bounded
 * LLM-steered drill-down after the fixed pass (`steps` below).
 */

import { SEMANTIC_LAYER, type DriverEdge } from "./semantic-layer/schema.js";
import { executeMetricCalls, UNVERIFIED_TAG, type MetricCall, type MetricDateRange, type MetricResult, type ResolvedWindow } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";
import { computeAnomalyCheck, currentWindow, comparisonWindow, windowLength, gateBlock, callGateService, profileMetric, type AnomalyCheck, type GateOutcome } from "./anomaly-gate.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { eventLines, type EventReading } from "./rca-events.js";

// The v1 premise check now lives in anomaly-gate.ts (with v2 beside it);
// re-exported so every existing import of it from here keeps working.
export { computeAnomalyCheck, type AnomalyCheck };

// Loose by design (2026-08-28): executor calls are local pandas — no LLM
// cost, ~100-300ms each — so the caps exist only to bound worst-case
// latency, not spend. Scan every declared dimension, drill every material
// pair, verify every hypothesis.
export const RCA_BUDGETS = {
  maxDimensionScans: 10, // × 2 executor calls each
  maxHypotheses: 5,
  maxVerificationTests: 5, // × 2 executor calls each
  maxSegmentDrillPairs: 3, // × 2 executor calls each
} as const;

export interface Contributor {
  key: string;
  current: number;
  prior: number;
  delta: number;
  /** Share of the total observed delta (may exceed 1 when moves offset). */
  shareOfDelta: number | null;
  /** This contributor's OWN weekday-matched baseline expectation for the
   * current window (grouped baselineWindow) — present on the most material
   * scan only. "vs its own expected", not just "vs the prior window". */
  expected?: number;
  vsOwnBaselinePct?: number;
  /** Key drivers (ASK_RCA_KEY_DRIVERS, additive metrics only): what this
   * contributor moved by BEYOND what it would have had it moved like the rest
   * of the scope — current − prior × restRatio. Absent with the flag off. */
  unexpectedDelta?: number;
  /** current ÷ prior for this contributor (null when prior is 0). */
  ownRatio?: number | null;
  /** (scope current − current) ÷ (scope prior − prior): how everything else moved. */
  restRatio?: number;
  /** max(current ÷ scope current, prior ÷ scope prior): its size in either window. */
  support?: number;
}

/** A contributor under this share of the scope in BOTH windows is too small
 * to be reported for its unexpected move (BigQuery's apriori support; theirs
 * defaults to 10%, a D2C catalogue is long-tailed). */
export const KEY_DRIVER_SUPPORT_FLOOR = 0.02;

/** The key-driver fields for one contributor of an ADDITIVE metric — the
 * AI.KEY_DRIVERS unexpected difference, unchanged. Null when the rest of the
 * scope was nothing in the prior window (no ratio to compare against). */
export function keyDriverFields(
  current: number,
  prior: number,
  scopeCurrent: number,
  scopePrior: number,
): Pick<Contributor, "unexpectedDelta" | "ownRatio" | "restRatio" | "support"> | null {
  const restPrior = scopePrior - prior;
  const restCurrent = scopeCurrent - current;
  if (!(restPrior > 0) || !(scopeCurrent > 0) || !(scopePrior > 0)) return null;
  const restRatio = restCurrent / restPrior;
  return {
    unexpectedDelta: Number((current - prior * restRatio).toFixed(2)),
    ownRatio: prior > 0 ? Number((current / prior).toFixed(2)) : null,
    restRatio: Number(restRatio.toFixed(2)),
    support: Number(Math.max(current / scopeCurrent, prior / scopePrior).toFixed(3)),
  };
}

/** One line for the evidence block: how a contributor moved against the rest. */
export function keyDriverNote(c: Contributor): string {
  if (c.unexpectedDelta === undefined || c.restRatio === undefined) return "";
  const own = c.ownRatio === null || c.ownRatio === undefined ? "new in this window" : `${c.ownRatio}x`;
  const sign = c.unexpectedDelta >= 0 ? "+" : "";
  return `, moved ${own} vs ${c.restRatio}x for the rest → ${sign}${Math.round(c.unexpectedDelta)} vs moving with the rest`;
}

/** One lever of one member, measured over the two windows. */
export interface LeverReading {
  member: { dimension: string; key: string };
  current: { start: string; end: string };
  prior: { start: string; end: string };
  volume: {
    prior: number;
    current: number;
    daysSoldPrior: number;
    daysSoldCurrent: number;
    daysPrior: number;
    daysCurrent: number;
    /** The longest run of days with no sale inside the current window: its length in days, and its dates. */
    zeroRun?: number;
    zeroRunStart?: string;
    zeroRunEnd?: string;
    /** The first day with a sale AFTER that run (looked for up to 14 days past
     * the window). Absent = no later sale on record: the run is still open. */
    resumedOn?: string;
    /** The first day with a sale across both windows — a launch date when the earlier window sold nothing. */
    firstSale?: string;
    /** When the earlier window sold nothing: the last day it DID sell in the 90
     * days before that. Present = it sold before and came back (a return to
     * sale), absent = no earlier sale on record (a launch). */
    lastSaleBefore?: string;
  };
  /** value ÷ units in each window. Present only when BOTH windows sold; a
   * launch has `priceNow` instead (nothing to compare it with). */
  price?: { prior: number; current: number; changePct: number };
  priceNow?: number;
  /** The member's orders by where they came from; `allStopped` when every source with real volume before fell to a fifth or less. */
  demand?: { by: string; rows: { key: string; prior: number; current: number }[]; allStopped: boolean; fellMost?: string };
  /** Present only when the brand has the figure for both windows; absent = not on record. */
  stock?: { prior: number; current: number };
  sessions?: { prior: number; current: number };
  /** What the three say together — decided here, never by the model. */
  reading: "launched" | "returned" | "stopped-selling" | "price-moved" | "one-source-fell" | "demand-fell-everywhere" | "no-clear-lever";
}

/** Did the member's orders stop from every source, or from one while others held?
 * Judged on volume: sources with real prior volume, weighted by it, so a
 * source that went 3 → 1 neither proves nor vetoes anything. */
export function judgeDemand(rows: { key: string; prior: number; current: number }[]): { allStopped: boolean; fellMost?: string } {
  const real = rows.filter((x) => x.prior >= LEVER_SOURCE_MIN);
  const total = real.reduce((a, x) => a + x.prior, 0);
  if (!real.length || total <= 0) return { allStopped: false };
  const stopped = real.filter((x) => x.current <= Math.max(x.prior * LEVER_STOPPED, 1));
  const held = real.filter((x) => x.prior >= 5 && x.current >= x.prior * 0.7);
  const stoppedShare = stopped.reduce((a, x) => a + x.prior, 0) / total;
  if (stoppedShare >= 0.9 && !held.length) return { allStopped: true };
  const fellMost = stopped.length && held.length ? [...stopped].sort((a, z) => z.prior - z.current - (a.prior - a.current))[0]!.key : undefined;
  return { allStopped: false, ...(fellMost ? { fellMost } : {}) };
}

const LEVER_PRICE_MOVE_PCT = 3;       // a price per unit within this is "unchanged"
const LEVER_REGULAR_SELLER = 0.7;     // sold on at least this share of the prior days: a regular seller
const LEVER_SOURCE_MIN = 3;           // a source needs this many prior orders to count
const LEVER_STOPPED = 0.2;            // at or under this share of its prior level: stopped

/** The verdict over one member's levers. Pure: every input is a measured figure. */
export function judgeLevers(r: Omit<LeverReading, "reading">): LeverReading["reading"] {
  const v = r.volume;
  const regular = v.daysPrior > 0 && v.daysSoldPrior / v.daysPrior >= LEVER_REGULAR_SELLER;
  const longGap = !!v.zeroRun && v.zeroRun >= Math.max(3, Math.ceil(v.daysCurrent * 0.4));
  const priceMoved = !!r.price && Math.abs(r.price.changePct) >= LEVER_PRICE_MOVE_PCT;
  const fell = v.current < v.prior;
  // No sale in the earlier window: a launch only if it never sold before. One
  // that sold earlier and is back is a return to sale (a restock or relisting).
  if (v.prior <= 0 && v.current > 0) return v.lastSaleBefore ? "returned" : "launched";
  // A run of no-sale days is a stock-out pattern only when sales came back
  // after it, or a stock figure says zero. A run that is still open is just
  // as often a product that was unlisted or ended (measured on this kind of
  // data: a bare zero-run rule was right in 7 of 43 cases).
  const confirmed = !!v.resumedOn || (!!r.stock && r.stock.current <= 0);
  if (regular && longGap && !priceMoved && (r.demand ? r.demand.allStopped : true) && !confirmed) return "no-clear-lever";
  if (regular && longGap && !priceMoved && (r.demand ? r.demand.allStopped : true)) return "stopped-selling";
  if (priceMoved && ((r.price!.changePct > 0 && fell) || (r.price!.changePct < 0 && !fell))) return "price-moved";
  if (r.demand?.fellMost && !r.demand.allStopped && fell) return "one-source-fell";
  if (r.demand?.allStopped && fell) return "demand-fell-everywhere";
  return "no-clear-lever";
}

/** The evidence lines for the levers of the member(s) that carried the move. */
export function leverLines(readings: LeverReading[]): string[] {
  const n = (x: number | null | undefined): string => (x === null || x === undefined ? "—" : Math.abs(x) >= 100 ? String(Math.round(x)) : String(Number(x.toFixed(1))));
  const out: string[] = [];
  for (const r of readings) {
    const v = r.volume;
    out.push(``, `LEVERS for ${r.member.dimension}="${r.member.key}" (${r.prior.start} to ${r.prior.end} → ${r.current.start} to ${r.current.end}; measured, not inferred):`);
    out.push(
      r.price
        ? `  - price per unit: ${n(r.price.prior)} → ${n(r.price.current)} (${r.price.changePct > 0 ? "+" : ""}${r.price.changePct}%) — ${Math.abs(r.price.changePct) >= LEVER_PRICE_MOVE_PCT ? "moved" : "unchanged"}`
        : r.priceNow !== undefined
          ? `  - price per unit: ${n(r.priceNow)} now — nothing to compare it with (no sales in the earlier window)`
          : `  - price per unit: not on record`,
    );
    out.push(
      `  - availability, from sales: sold on ${v.daysSoldPrior} of ${v.daysPrior} days → ${v.daysSoldCurrent} of ${v.daysCurrent} days (${n(v.prior)} → ${n(v.current)} units)${v.zeroRun ? `; no sale on ${v.zeroRun} straight day${v.zeroRun === 1 ? "" : "s"}${v.zeroRunStart && v.zeroRunEnd ? ` (${v.zeroRunStart} to ${v.zeroRunEnd})` : ""}${v.resumedOn ? `, then sold again from ${v.resumedOn}` : ", and no sale since on record"}` : ""}${v.prior <= 0 && v.firstSale ? (v.lastSaleBefore ? `; back on sale ${v.firstSale}, last sold before that on ${v.lastSaleBefore}` : `; first sale ${v.firstSale}`) : ""}`,
    );
    out.push(
      r.demand
        ? `  - demand by ${r.demand.by}: ${r.demand.rows.map((x) => `${x.key} ${n(x.prior)} → ${n(x.current)}`).join("; ") || "no orders in either window"}${r.demand.allStopped ? " — every source fell together" : r.demand.fellMost ? ` — "${r.demand.fellMost}" fell while others held` : ""}`
        : `  - demand by source: not on record`,
    );
    out.push(`  - stock on hand: ${r.stock ? `${n(r.stock.prior)} → ${n(r.stock.current)}` : "not on record"}`);
    out.push(`  - landing sessions: ${r.sessions ? `${n(r.sessions.prior)} → ${n(r.sessions.current)}` : "not on record"}`);
    out.push(
      `  Reading: ${
        r.reading === "launched"
          ? `it did not sell at all in the earlier window${v.firstSale ? ` and first sold on ${v.firstSale}` : ""} — a launch, so its whole volume is new`
          : r.reading === "stopped-selling"
          ? "a regular seller with no sale for days, from every source at once, at an unchanged price — the pattern of a product that could not be bought (out of stock or unlisted), not of an ad that stopped"
          : r.reading === "price-moved"
            ? "the price per unit moved and the volume moved the other way"
            : r.reading === "one-source-fell"
              ? "one source of orders fell while the others held — a demand change on that source, not availability"
              : r.reading === "demand-fell-everywhere"
                ? "orders fell from every source together, without a run of no-sale days"
                : r.reading === "returned"
                  ? `it sold before, had no sale after ${v.lastSaleBefore}${v.firstSale ? ` until ${v.firstSale}` : ""}, and is selling again — a return to sale (a restock or relisting), so this volume is regained, not new`
                : v.zeroRun && !v.resumedOn && v.daysPrior > 0 && v.daysSoldPrior / v.daysPrior >= LEVER_REGULAR_SELLER && v.zeroRun >= Math.max(3, Math.ceil(v.daysCurrent * 0.4))
                  ? "a regular seller that has not sold since, with no later sale on record — out of stock, unlisted or ended cannot be told apart without a stock figure, so no lever is established"
                  : "no single lever explains the move"
      }.`,
    );
  }
  return out;
}

/** One candidate dimension as this brand's recent weeks describe it
 * (ASK_RCA_DRIVER_PROFILE) — and, when the scan left it out, why. */
export interface DimensionProfileEntry {
  dimension: string;
  verdict: string;
  topValue?: string | null;
  topShare?: number | null;
  /** begins / switch: the date its values (or its main value) start. */
  since?: string;
  typicalUnexpectedShare?: number | null;
  weeksScored?: number;
  /** Set when the scan did not look at this dimension: the reason, in words. */
  skipped?: string;
}

/** The evidence lines that say why the scan looked where it did. */
export function dimensionProfileLines(entries: DimensionProfileEntry[]): string[] {
  const led = entries.filter((e) => !e.skipped && e.verdict === "informative").map((e) => e.dimension);
  const skipped = entries.filter((e) => e.skipped);
  if (!led.length && !skipped.length) return [];
  return [
    `Dimension profile (measured on this brand's own recent weeks — why the scan looked where it did):`,
    ...(led.length ? [`  - scanned first, because one value regularly explains a week's change beyond the rest: ${led.join(", ")}`] : []),
    ...skipped.map((e) => `  - not scanned: ${e.dimension} — ${e.skipped}`),
    ...(skipped.length
      ? [`  A dimension that was not scanned is NOT a driver: you may state its share as a fact ("99% of orders go through X"), never present it as what the change was "driven by" or "concentrated in".`]
      : []),
  ];
}

/** Located level shift on the primary metric (ASK_RCA_CHANGE_POINTS). */
export interface ChangePoint {
  /** First day of the move, and the first day at the settled level. */
  start: string;
  end: string;
  ratio: number | null;
  levelBefore: number;
  levelAfter: number;
  position: "in-window" | "in-reference";
  /** The windows the driver scan used instead of the question's own, when the
   * shift fell inside the question's window. */
  scanWindows?: { interest: { start: string; end: string }; reference: { start: string; end: string } };
  /** The question's own window and totals, kept when the scan moved off them. */
  asked?: { window: string; current: number; prior: number };
}

/** The evidence lines for a located level shift. */
export function changePointLines(cp: ChangePoint, metric: string): string[] {
  const lvl = (v: number): string => (Math.abs(v) >= 100 ? String(Math.round(v)) : v.toFixed(1));
  const when = cp.start === cp.end ? `on ${cp.start}` : `between ${cp.start} and ${cp.end}`;
  return [
    ``,
    `LEVEL CHANGE (located on the daily series by the engine — a measured date, not an assumption): ${metric} moved from about ${lvl(cp.levelBefore)} a day to about ${lvl(cp.levelAfter)} a day ${when}${cp.ratio ? ` (about ${cp.ratio >= 1 ? cp.ratio.toFixed(1) : (1 / cp.ratio).toFixed(1)}x ${cp.ratio >= 1 ? "up" : "down"})` : ""}.`,
    ...(cp.scanWindows
      ? [
          `  The change happened INSIDE the question's window${cp.asked ? ` (the question's own comparison: ${cp.asked.prior} → ${cp.asked.current}, ${cp.asked.window})` : ""}, so comparing that whole window with the one before mixes the two levels. The driver scan below therefore compares ${cp.scanWindows.interest.start} to ${cp.scanWindows.interest.end} (after the change settled) with ${cp.scanWindows.reference.start} to ${cp.scanWindows.reference.end} (before it began); "Observed change" below is for those two windows.`,
          `  Lead the answer with WHEN the level changed and the before/after daily levels, then explain it from the scan.`,
        ]
      : [`  This shift falls inside the COMPARISON window, so the comparison straddles two levels — say so; part of the measured change is that earlier shift, not this window's own behaviour.`]),
    `  A date is WHEN, not WHY: never present the date itself as the cause.`,
  ];
}

export interface DimensionScan {
  dimension: string;
  /** True when this dimension is NOT declared on the metric's table — it was
   * discovered via the semantic layer's join graph and scanned on spec. */
  exploratory?: boolean;
  /** |top contributor's delta| ÷ |total delta| — 0 when the scan had no signal. */
  materiality: number;
  topContributors: Contributor[];
  /** The largest contributors (at most two) that moved AGAINST the total and
   * are not among topContributors — what offset the change. Structured
   * evidence for the answer layer's "Offsets:" line; not rendered in the
   * evidence block. Absent when nothing moved against the total. */
  offsets?: Contributor[];
  /** Set when this scan opened a finer dimension INSIDE one contributor of a
   * coarser one (products inside the category that moved): which contributor,
   * and how it moved. The evidence block states such a scan up front. */
  inside?: { dimension: string; key: string; prior: number; current: number };
  note?: string;
}

/** The lines that put a finer-grain finding in front of the answer: which
 * members carried the move of the contributor that set the period apart. */
export function insideLines(scans: DimensionScan[]): string[] {
  const opened = scans.filter((s) => s.inside && s.topContributors.length);
  if (!opened.length) return [];
  const n = (v: number): string => (Number.isInteger(v) ? String(v) : String(Math.round(v)));
  const out: string[] = [``, `ONE LEVEL DOWN (the engine opened the contributor that moved most against the rest — computed, not inferred):`];
  for (const s of opened) {
    const fine = s.dimension.split(" inside ")[0]!;
    const parentDelta = s.inside!.current - s.inside!.prior;
    const carried = s.topContributors.filter((c) => c.delta * parentDelta > 0).slice(0, 3);
    const rows = (carried.length ? carried : s.topContributors.slice(0, 2))
      .map((c) => `"${c.key}" ${n(c.prior)} → ${n(c.current)}${c.shareOfDelta !== null ? ` (${Math.round(Math.abs(c.shareOfDelta) * 100)}% of that move)` : ""}`)
      .join("; ");
    out.push(`  - ${s.inside!.dimension}="${s.inside!.key}" moved ${n(s.inside!.prior)} → ${n(s.inside!.current)}; by ${fine}: ${rows}.`);
  }
  out.push(
    `  When you name one of these contributors, NAME what carried its move at this finer level, with these figures — the coarse name alone is half an answer when one member is most of its move. These are the proxy's own units (see the scan line below), so quote them as such.`,
  );
  return out;
}

/** One cell of the depth-2 cross-dimension drill (wise-pizza-style segment
 * search, greedy/disjoint instead of Lasso — see segmentScan). */
export interface SegmentCell {
  keys: Record<string, string>;
  current: number;
  prior: number;
  delta: number;
  shareOfDelta: number | null;
}

export interface SegmentScan {
  dimensions: [string, string];
  topCells: SegmentCell[];
}

export interface Hypothesis {
  rank: number;
  statement: string;
  dimension: string;
  contributorKey: string;
  /** Multi-column segment refinement ("category=X AND store=Y") — present
   * when a single depth-2 cell concentrates the contributor's move, or when
   * an interaction cell is material on its own. Verification filters by ALL
   * of these, not just dimension/contributorKey. */
  segment?: { column: string; value: string }[];
  verification?: {
    verdict: "supported" | "refuted" | "inconclusive";
    contributionPct: number | null;
    detail: string;
  };
  /** "gate" when the anomaly gate v2 seeded it (a slice flagged against its
   * own baseline), absent for the period-over-period scan's own. */
  source?: "gate";
  /** The dimension is an attribute of the date (weekday): the hypothesis says
   * WHEN inside the window the change fell, never why — not cause-eligible. */
  timing?: boolean;
  /** Key drivers: this contributor leads only because it is large — it moved
   * in line with, or less than, the rest. Evidence of where the change sits,
   * not of what set the period apart: not cause-eligible. */
  sizeOnly?: boolean;
}

/** One side of a ratio metric, measured current vs prior — the cross-metric
 * "did the top of the funnel move?" evidence a dimension scan can't see. */
export interface RatioComponent {
  role: "numerator" | "denominator";
  metric: string;
  displayName: string;
  current: number;
  prior: number;
  pctChange: number | null;
  /** True on the component whose own move explains more of the ratio's move. */
  driver: boolean;
}

/** One declared driver metric, measured over the same windows as the primary
 * (cur vs prior) plus its OWN weekday-baseline anomaly check — "which metric
 * did it" as evidence. Declared on MetricDef.drivers (schema.ts DriverEdge). */
export interface DriverCheck {
  metric: string;
  displayName: string;
  kind: "component" | "influence";
  direction: "same" | "inverse";
  relationship: string;
  current: number | null;
  prior: number | null;
  pctChange: number | null;
  /** From the driver's own anomaly check; undefined when it couldn't run
   * (no date axis / no baseline) — deltas above still stand. */
  anomalous?: boolean;
  expected?: number;
  deviationPct?: number;
  /** Set when the gate judged it (the same baseline family as the primary):
   * the band the deviation was held against, and the baseline chosen. */
  bandPct?: number;
  baseline?: string;
  status: "ok" | "unavailable";
}

export interface Investigation {
  primaryMetric: string;
  window: string;
  totalDelta: { current: number; prior: number; delta: number; pctChange: number | null };
  dimensionsScanned: DimensionScan[];
  dimensionsSkipped: string[];
  hypotheses: Hypothesis[];
  outcome: "explained" | "partial" | "inconclusive" | "not-an-anomaly";
  priorsUsed: number;
  budgets: typeof RCA_BUDGETS;
  /** Present when the premise check ran (the primary table has a date
   * axis) — the measured evidence behind outcome "not-an-anomaly", or
   * behind a genuinely-anomalous investigation's own premise. */
  anomalyCheck?: AnomalyCheck;
  /** Present when the primary metric is a declared ratio whose numerator and
   * denominator resolve to named metrics — measured separately so "the
   * denominator grew" is visible evidence, not a blind spot. */
  components?: RatioComponent[];
  /** Full investigations for the OTHER metrics a compound question named —
   * each ran the same premise check / dimension scan / verification. */
  secondaries?: Investigation[];
  /** Computed relationship between the investigated metrics (shared table,
   * component-of, or independence) — evidence for the narration, not prose. */
  relatedNote?: string;
  /** Depth-2 crosses of the material dimension pairs (2 executor calls
   * each) — surface interaction segments a per-dimension scan can't see. */
  segmentScans?: SegmentScan[];
  /** Declared 1-hop driver metrics, each measured cur vs prior and (where
   * possible) against its own weekday baseline — the metric-tree evidence. */
  driverChecks?: DriverCheck[];
  /** Anomaly gate v2 (ASK_GATE_V2=on): the evidence table, the triage
   * verdict and the route that led here — see anomaly-gate.ts. Absent with
   * the flag off. */
  gate?: GateOutcome;
  /** Why RCA ran despite the gate ("deviation" policy, "dig-in",
   * "entity-comparison", "gap-to-target") — the answer must label such an
   * investigation as description, not cause. Absent when the verdict itself
   * warranted it. */
  rcaReason?: string;
  /** B5 (ASK_RCA_STEER=on): the model-chosen probes run after the fixed pass,
   * each executed and judged by the engine — see RcaStep. Absent with the
   * flag off. */
  steps?: RcaStep[];
  /** B5: how the steering loop ended. Absent with the flag off. */
  steering?: RcaSteering;
  /** ASK_RCA_CHANGE_POINTS: the level shift located on the primary's daily
   * series, and the windows the scan used because of it. Absent with the
   * flag off or when nothing shifted. */
  changePoint?: ChangePoint;
  /** ASK_RCA_DRIVER_PROFILE: how each candidate dimension has behaved on this
   * brand lately, and which the scan left out because of it. */
  dimensionProfile?: DimensionProfileEntry[];
  /** ASK_RCA_LEVERS: price, availability and demand for the member that carried the move. */
  levers?: LeverReading[];
  /** ASK_RCA_EVENTS: the dated events measured against the days around them —
   * the one the question asks about (asked: true), and occasions near the window. */
  events?: EventReading[];
}

export type RcaProbeKind = "drill" | "driver" | "baseline";

/** One steered probe: what the model picked (id + one-line reason — its ONLY
 * contribution), what the engine ran, and what the engine concluded with its
 * own thresholds. No number here was produced by the model. */
export interface RcaStep {
  index: number;
  probe: { id: string; kind: RcaProbeKind; description: string; target?: string };
  reason: string;
  /** Executor calls spent. */
  calls: number;
  finding: {
    verdict: "supported" | "refuted" | "inconclusive";
    /** drill: the top cell's share of the total delta (%); baseline / driver: the deviation vs its own baseline (%). */
    contributionPct: number | null;
    detail: string;
    /** drill: the top cell's key in the other dimension. */
    topKey?: string;
    /** baseline: the contributor's weekday-matched expected. */
    contributorExpected?: number;
    rows?: { key: string; prior: number; current: number; delta: number; shareOfTotal: number | null; shareOfContributor: number | null }[];
  };
}

export interface RcaSteering {
  /** Steering (LLM) calls made. */
  calls: number;
  /** Probes run. */
  probes: number;
  /** Executor calls the probes spent. */
  executorCalls: number;
  /** stop | off-list | repeat | budget-steer | budget-probe | no-allowlist | llm-failed | probe-failed | not-started */
  stoppedBecause: string;
}

export const num = (r: MetricResult): number | null => (r.status === "ok" && typeof r.value === "number" ? r.value : null);

export const inrLike = (v: number): string =>
  Math.abs(v) >= 1e5 ? `₹${(v / 1e5).toFixed(1)}L` : Math.abs(v) >= 1e3 ? `₹${(v / 1e3).toFixed(0)}K` : `₹${Math.round(v)}`;

export function seriesMap(r: MetricResult, dim: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of r.series ?? []) {
    const v = row["value"];
    if (typeof v === "number") out.set(String(row[dim]), v);
  }
  return out;
}

/** Max distinct metrics investigated per question — per-metric budgets stay
 * as declared in RCA_BUDGETS, so a 2-metric question costs ~2x the executor
 * calls of a 1-metric one, capped here. */
export const MAX_METRICS_INVESTIGATED = 3;

/** Measure each declared 1-hop driver over the primary's windows (cur vs
 * prior) and, where the driver's table has a date axis, against its own
 * weekday baseline via computeAnomalyCheck. All executor-local (no LLM);
 * an unavailable driver degrades to a labeled "unavailable" row, never an
 * error — the metric tree should widen evidence, not add failure modes.
 * Filters carry over only for same-table drivers (a store_id filter on
 * v4_trading_day means nothing on campaigns). */
export const MAX_DRIVER_CHECKS = 4;
/** One metric over one window as the anomaly gate judges it — the scope row
 * only, no slices: expected, deviation, the band and the baseline the
 * backtest chose (inside the current regime when ASK_GATE_REGIMES is on).
 * Null when the gate does not apply or could not be reached. */
export async function gateJudged(
  call: MetricCall,
  range: MetricDateRange,
  /** The baseline another metric's backtest chose: this one is held against the same where it can be computed. */
  preferBaseline?: string,
): Promise<{ observed: number; expected: number; deviationPct: number; isAnomalous: boolean; bandPct?: number; baseline?: string } | null> {
  const prof = profileMetric(call.table, call.metric ?? "");
  if (!prof || prof.kind === "level") return null;
  const g = await callGateService({ table: call.table, metric: call.metric, filters: call.filters }, prof, range, [], [], undefined, preferBaseline).catch(() => null);
  const s = g?.status === "ok" ? g.scope : undefined;
  if (!s || s.volume !== "ok" || typeof s.observed !== "number" || typeof s.expected !== "number" || typeof s.deviationPct !== "number" || typeof s.flagged !== "boolean") return null;
  const band = s.baseline?.noiseBandPct;
  return {
    observed: s.observed,
    expected: Number(s.expected.toFixed(2)),
    deviationPct: Number(s.deviationPct.toFixed(1)),
    isAnomalous: s.flagged,
    ...(typeof band === "number" ? { bandPct: Number(band.toFixed(1)) } : {}),
    ...(s.baseline?.chosen ? { baseline: s.baseline.chosen } : {}),
  };
}

export async function checkDrivers(
  edges: DriverEdge[],
  primary: MetricCall,
  n: number,
  emit: (stage: string, detail?: string) => void,
  /** The investigated windows as concrete dates. Without them a driver is
   * measured over the LATEST n days against the n before — right for a
   * relative question, wrong for one about a named period (a July question
   * asked in October measured September). Passed whenever the investigation's
   * windows are concrete dates. */
  windows?: { cur: MetricDateRange; prior: MetricDateRange; anchor: { start: string; end: string } | null },
  /** Judge each driver with the anomaly gate — the baseline family the
   * primary was judged by — instead of the v1 weekday check. Without this
   * one answer could call sales "within its normal range" (the gate, inside
   * the current regime) and orders "outside" (v1, reaching back across it). */
  viaGate = false,
  /** With viaGate: the baseline the primary's backtest chose. Its COMPONENTS
   * (orders and order value under sales) are held against the same one, so
   * the expected figures multiply out; an influence keeps its own best. */
  primaryBaseline?: string,
): Promise<DriverCheck[]> {
  const out: DriverCheck[] = [];
  for (const e of edges.slice(0, MAX_DRIVER_CHECKS)) {
    const dTable = SEMANTIC_LAYER.tables[e.table];
    const dMetric = dTable?.metrics.find((m) => m.name === e.metric);
    const base = {
      metric: `${e.table}.${e.metric}`,
      displayName: dMetric?.displayName ?? e.metric,
      kind: e.kind,
      direction: e.direction,
      relationship: e.relationship,
    };
    if (!dTable || !dMetric || dMetric.spec.kind === "not_computable") {
      out.push({ ...base, current: null, prior: null, pctChange: null, status: "unavailable" });
      continue;
    }
    const carryFilters = e.table === primary.table ? (primary.filters ?? []) : [];
    const dCall = (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]): MetricCall => ({
      table: e.table,
      metric: e.metric,
      dimension,
      filters: [...carryFilters, ...(filters ?? [])],
      dateRange,
    });
    try {
      const [curR, priorR] = await executeMetricCalls(
        windows ? [dCall(windows.cur), dCall(windows.prior)] : [dCall({ lastNDays: n }), dCall({ lastNDays: n, offsetPeriods: 1 })],
      );
      const cv = num(curR!);
      const pv = num(priorR!);
      const pct = cv !== null && pv !== null && pv !== 0 ? Number((((cv - pv) / pv) * 100).toFixed(1)) : null;
      let check: Pick<AnomalyCheck, "isAnomalous" | "expected" | "deviationPct"> | null = null;
      let gated: { bandPct?: number; baseline?: string } = {};
      if (viaGate && dTable.dateColumn && cv !== null) {
        const range = windows ? windows.cur : { lastNDays: n };
        const j = await gateJudged(dCall(range), range, e.kind === "component" ? primaryBaseline : undefined);
        if (j) {
          check = { isAnomalous: j.isAnomalous, expected: j.expected, deviationPct: j.deviationPct };
          gated = { ...(j.bandPct !== undefined ? { bandPct: j.bandPct } : {}), ...(j.baseline ? { baseline: j.baseline } : {}) };
        }
      }
      if (!check && dTable.dateColumn && cv !== null) check = windows?.anchor ? await computeAnomalyCheck(dCall, n, cv, windows.anchor) : await computeAnomalyCheck(dCall, n, cv);
      emit(
        "rca-driver",
        `${base.metric}: ${pv ?? "—"} → ${cv ?? "—"}${pct !== null ? ` (${pct}%)` : ""}${check ? (check.isAnomalous ? " — anomalous vs own baseline" : " — within its normal range") : ""}`,
      );
      out.push({
        ...base,
        current: cv,
        prior: pv,
        pctChange: pct,
        ...(check ? { anomalous: check.isAnomalous, expected: check.expected, deviationPct: check.deviationPct } : {}),
        ...gated,
        status: cv === null && pv === null ? "unavailable" : "ok",
      });
    } catch {
      out.push({ ...base, current: null, prior: null, pctChange: null, status: "unavailable" });
    }
  }
  return out;
}

/** Resolve a ratio component spec back to a named metric on the same table
 * (e.g. avg_bill_value's numerator IS net_sales) so it can be executed and
 * narrated as a first-class metric. Returns null when no named metric
 * matches — decomposition is skipped then, never guessed. */
export function namedMetricForComponent(tableKey: string, component: unknown): { name: string; displayName: string } | null {
  const c = component as { kind?: string; table?: string; aggregation?: string; column?: string };
  if (c?.kind !== "simple") return null;
  const t = SEMANTIC_LAYER.tables[tableKey];
  if (!t) return null;
  for (const m of t.metrics) {
    const s = m.spec as { kind?: string; table?: string; aggregation?: string; column?: string };
    if (s.kind === "simple" && s.table === c.table && s.aggregation === c.aggregation && s.column === c.column) {
      return { name: m.name, displayName: m.displayName };
    }
  }
  return null;
}

/** Computed relationship between two investigated metrics — measured facts
 * only, so the answer's "are these connected?" claim has evidence behind it. */
export function relatednessNote(a: Investigation, b: Investigation): string {
  const [aTable] = a.primaryMetric.split(".");
  const [bTable] = b.primaryMetric.split(".");
  const parts: string[] = [];
  if (aTable === bTable) parts.push(`${a.primaryMetric} and ${b.primaryMetric} come from the same fact table`);
  else parts.push(`${a.primaryMetric} and ${b.primaryMetric} come from different fact tables — no declared dependency between them`);
  const dir = (i: Investigation): string =>
    Math.abs(i.totalDelta.pctChange ?? 0) < 0.5 ? "essentially flat" : i.totalDelta.delta >= 0 ? "up" : "down";
  const dirA = dir(a);
  const dirB = dir(b);
  parts.push(
    `over the same window ${a.primaryMetric} moved ${dirA} (${a.totalDelta.pctChange ?? "?"}%) and ${b.primaryMetric} moved ${dirB} (${b.totalDelta.pctChange ?? "?"}%) — co-movement is measured, causation is NOT established by this alone`,
  );
  return parts.join("; ");
}

/**
 * Run discovery + verification for EVERY distinct metric the plan names (the
 * first becomes the primary, the rest ride as `secondaries`), capped at
 * MAX_METRICS_INVESTIGATED. Returns null when the plan has no scannable
 * metric call (the caller falls back to the generic deep-dive path).
 *
 * A thin wrapper over the compiled RCA subgraph (rca-graph.ts) — the same
 * graph the Ask graph's rca node invokes. Signature and return shape are
 * stable for Actions (features/actions/investigate.ts) and the agent engine.
 */
export interface RcaOptions {
  /** Anomaly gate v2 outcome for the PRIMARY metric (ASK_GATE_V2=on): the
   * engine skips its own v1 premise check, starts the scan at the flagged
   * slices and carries the evidence on the investigation. Secondaries
   * (other metrics the question named) still run the v1 check. */
  gate?: GateOutcome | null;
  /** B5: run the LLM-steered drill-down after the fixed pass (primary only).
   * Default off — Actions passes ASK_RCA_STEER_ACTIONS, the Ask graph
   * ASK_RCA_STEER. */
  steer?: boolean;
}

export async function runRcaInvestigation(
  question: string,
  plan: PlannerResult,
  onEvent?: (stage: string, detail?: string) => void,
  opts: RcaOptions = {},
): Promise<Investigation | null> {
  const writer = onEvent
    ? (chunk: unknown) => {
        const ev = chunk as { stage?: string; detail?: string };
        if (typeof ev?.stage === "string") onEvent(ev.stage, ev.detail);
      }
    : undefined;
  const { investigation } = await invokeRcaGraph({ question, plan, gate: opts.gate ?? null, steer: opts.steer ?? false }, writer ? { writer } : {});
  return investigation;
}

/**
 * The metric calls an investigation runs on, most relevant first (the first
 * is the primary — the one the anomaly gate evaluates). Exported so the
 * gate node picks the same primary the engine will.
 */
export function selectRcaTargets(question: string, plan: PlannerResult): MetricCall[] {
  const qualifies = (c: MetricCall): boolean => {
    const t = SEMANTIC_LAYER.tables[c.table];
    return Boolean(c.metric && t && t.dimensions.some((d) => d !== "date" && d !== t.dateColumn));
  };
  // Distinct metrics — a question naming the same metric twice with
  // different filters is still one investigation. Ranked by RELEVANCE to
  // the CURRENT question, not plan order: follow-up plans legitimately
  // carry context calls from earlier turns, and investigating a stale
  // carryover first makes the whole answer lead with the wrong story
  // (board-01, 2026-08-29 sweep: "show Monsoon sell-through" led with a
  // Yelahanka net-sales anomaly check carried from the prior turn). Token
  // overlap between the question and the call's metric/table/filter values
  // is cheap and deterministic; plan order breaks ties.
  const qTokens = new Set(question.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const relevance = (c: MetricCall): number => {
    const words = [
      ...(c.metric ?? "").split(/[_.]/),
      ...c.table.split(/[_.]/),
      ...(c.filters ?? []).flatMap((f) => String(f.value).toLowerCase().split(/[^a-z0-9]+/)),
    ];
    const overlap = words.filter((w) => w.length > 2 && qTokens.has(w.toLowerCase())).length;
    // A call pinned to one explicit day is the question's own window when
    // the question named a day ("on Monday" → 2026-08-03): it outranks a
    // 14-day series of the same metric the planner added for context, so
    // the investigation (and the gate) judge that day, not the fortnight.
    const singleDay = c.dateRange?.start && c.dateRange.start === c.dateRange.end && !c.dateRange.offsetDays ? 0.5 : 0;
    return overlap + singleDay;
  };
  // A reference series (MetricDef.role — a baseline, target or forecast) is
  // the COMPARATOR, never the primary while an actual qualifies. "Why did
  // Whitefield trade below baseline" overlaps `baseline` by name, and the
  // premise check then ran on the baseline series itself (+14.9%, "not an
  // anomaly") while net_sales was +44.8% and anomalous (lat-rca-store,
  // 2026-09-15). Demoted, not dropped: it stays investigable when it is the
  // only scannable metric.
  const isReference = (c: MetricCall): boolean =>
    SEMANTIC_LAYER.tables[c.table]?.metrics.find((m) => m.name === c.metric)?.role === "reference";
  const seen = new Set<string>();
  const targets = plan.metricCalls
    .map((c, i) => ({ c, i, score: relevance(c), ref: isReference(c) ? 1 : 0 }))
    .filter(({ c }) => qualifies(c))
    // Rank BEFORE de-duplicating, so a metric's best-scoring call represents
    // it — the named-day call beats the same metric's 14-day context series
    // even when the planner listed the series first.
    .sort((a, z) => a.ref - z.ref || z.score - a.score || a.i - z.i)
    .filter(({ c }) => {
      const key = `${c.table}.${c.metric}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ c }) => c)
    .slice(0, MAX_METRICS_INVESTIGATED);
  return targets;
}

/**
 * The comparison windows for a primary call (B6, 14-Sep): the question's own
 * window — a date, "Monday", July, the last N days — against the same-length
 * period immediately before it. The current window is executed first; the
 * data service's resolved dates (meta.window) fix the length and the anchor
 * for the comparison and for the premise check, so "why did bills drop on
 * Monday" investigates Monday, not the last seven days.
 */
export async function headlineWindows(
  baseCall: (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]) => MetricCall,
  primary: MetricCall,
  namedDay?: string | null,
): Promise<{
  cur: MetricDateRange;
  prior: MetricDateRange | null;
  n: number;
  anchor: { start: string; end: string } | null;
  curTotal: number | null;
  priorTotal: number | null;
  curWindow: ResolvedWindow | null;
  priorWindow: ResolvedWindow | null;
} | null> {
  const cur = currentWindow(primary, namedDay);
  const [curTotalR] = await executeMetricCalls([baseCall(cur)]);
  const curWindow = curTotalR?.window ?? null;
  const prior = comparisonWindow(cur, curWindow);
  if (!prior) return null;
  const [priorTotalR] = await executeMetricCalls([baseCall(prior)]);
  // The window length: from the resolved dates when the executor gave them
  // (an explicit or calendar window), else the lastNDays the question asked.
  const n =
    curWindow?.start && curWindow.end ? windowLength(curWindow.start, curWindow.end) : (cur.lastNDays ?? 7);
  // A relative lastNDays window keeps the executor's own anchoring (latest
  // day on record) — unchanged behaviour; everything else anchors the
  // premise check on the concrete end date the question resolved to.
  const anchor = !cur.lastNDays && curWindow?.start && curWindow.end ? { start: curWindow.start, end: curWindow.end } : null;
  return {
    cur,
    prior,
    n,
    anchor,
    curTotal: num(curTotalR!),
    priorTotal: num(priorTotalR!),
    curWindow,
    priorWindow: priorTotalR?.window ?? null,
  };
}

/**
 * Cause-eligibility, decided in CODE (rule 17 of the answer prompt): only a
 * hypothesis the engine verified SUPPORTED, a driver ANOMALOUS against its own
 * baseline in a direction consistent with the move, or a steered step judged
 * SUPPORTED may be narrated as the cause. Everything else is unverified (may
 * be mentioned only with its caveat) or ruled out (refuted / within range).
 * Under the deviation policy nothing is cause-eligible — the move is inside
 * the metric's normal range. `investigationBlock` tags every line with the
 * same classification, so the prompt and this helper cannot disagree.
 */
export type CauseStanding = "cause-eligible" | "unverified" | "ruled-out";

export function hypothesisStanding(h: Hypothesis, inv: Pick<Investigation, "rcaReason">): CauseStanding {
  if (inv.rcaReason === "deviation") return "unverified";
  if (!h.verification || h.timing || h.sizeOnly) return "unverified";
  return h.verification.verdict === "supported" ? "cause-eligible" : h.verification.verdict === "refuted" ? "ruled-out" : "unverified";
}

export function driverStanding(d: DriverCheck, inv: Pick<Investigation, "rcaReason" | "totalDelta">): CauseStanding {
  if (inv.rcaReason === "deviation" || d.status === "unavailable" || d.anomalous === undefined || d.pctChange === null) return "unverified";
  if (!d.anomalous) return "ruled-out";
  const move = inv.totalDelta.pctChange ?? inv.totalDelta.delta;
  const consistent = d.direction === "same" ? d.pctChange * move > 0 : d.pctChange * move < 0;
  return consistent ? "cause-eligible" : "unverified";
}

export function stepStanding(s: RcaStep, inv: Pick<Investigation, "rcaReason">): CauseStanding {
  if (inv.rcaReason === "deviation") return "unverified";
  return s.finding.verdict === "supported" ? "cause-eligible" : s.finding.verdict === "refuted" ? "ruled-out" : "unverified";
}

const STANDING_TAG: Record<CauseStanding, string> = {
  "cause-eligible": "[CAUSE-ELIGIBLE]",
  // Shared with gatheredDataBlock's agent-gathered supporting lines (metric-tool.ts).
  unverified: UNVERIFIED_TAG,
  "ruled-out": "[RULED OUT]",
};

/** Every item of an investigation by standing — what the answer may name as the cause, and what it may not. */
export function causeEligibility(inv: Investigation): { eligible: string[]; unverified: string[]; ruledOut: string[] } {
  const out = { eligible: [] as string[], unverified: [] as string[], ruledOut: [] as string[] };
  const put = (standing: CauseStanding, label: string): void => {
    (standing === "cause-eligible" ? out.eligible : standing === "ruled-out" ? out.ruledOut : out.unverified).push(label);
  };
  for (const h of inv.hypotheses) put(hypothesisStanding(h, inv), `hypothesis ${h.rank}: ${h.dimension}="${h.contributorKey}"`);
  for (const d of inv.driverChecks ?? []) put(driverStanding(d, inv), `driver ${d.displayName}`);
  for (const s of inv.steps ?? []) put(stepStanding(s, inv), `step ${s.index}: ${s.probe.id}`);
  for (const l of inv.levers ?? []) put(leverStanding(l, inv), `levers of ${l.member.dimension}="${l.member.key}" (${l.reading})`);
  return out;
}

/** A lever reading may be named as the cause when it says something definite
 * AND its member carried at least half the move of the contributor it was
 * opened in — the engine measured both. "no-clear-lever", or a member that
 * is a minor part of that move, stays unverified. */
export function leverStanding(l: LeverReading, inv: Pick<Investigation, "rcaReason" | "dimensionsScanned">): CauseStanding {
  if (inv.rcaReason === "deviation" || l.reading === "no-clear-lever") return "unverified";
  const carried = inv.dimensionsScanned.some(
    (s) => s.inside && s.topContributors.some((c) => c.key === l.member.key && c.shareOfDelta !== null && Math.abs(c.shareOfDelta) >= 0.5),
  );
  return carried ? "cause-eligible" : "unverified";
}

/** The prompt block the answer call narrates from — evidence plus narration
 * contract. A compound (multi-metric) investigation renders one block per
 * metric plus an explicit relatedness contract. */
/** Rows of the gate's evidence kept in a digest: every flagged one, then the largest by impact. */
const DIGEST_GATE_ROWS = 12;
const DIGEST_STEP_ROWS = 5;

/**
 * The investigation for a prompt that CHECKS an answer against it (design
 * review), as against the one that writes it: everything an answer can cite,
 * without the gate's full row table. On a metric sliced by product that table
 * is hundreds of rows with every baseline candidate — 300k characters on one
 * PilotStore question, most of a 102k-token prompt. Kept: the scope row, the
 * flagged rows and the largest by impact (their figures and band only), and
 * five rows per steering step. Nothing is recomputed.
 */
export function investigationDigest(inv: Investigation | null | undefined): unknown {
  if (!inv) return null;
  const slim = (r: GateOutcome["evidence"]["rows"][number]) => ({
    level: r.level,
    ...(r.dimension ? { dimension: r.dimension } : {}),
    ...(r.key !== undefined ? { key: r.key } : {}),
    ...(r.parent ? { parent: r.parent } : {}),
    observed: r.observed,
    expected: r.expected,
    deviationPct: r.deviationPct,
    flagged: r.flagged,
    impact: r.impact,
    shareOfTotal: r.shareOfTotal,
    volume: r.volume,
    baseline: { chosen: r.baseline.chosen, noiseBandPct: r.baseline.noiseBandPct },
  });
  const gate = inv.gate
    ? (() => {
        const rows = inv.gate.evidence.rows ?? [];
        const flagged = rows.filter((r) => r.flagged || r.level === "scope");
        const rest = rows.filter((r) => !r.flagged && r.level !== "scope").sort((a, b) => Math.abs(b.impact ?? 0) - Math.abs(a.impact ?? 0));
        const kept = [...flagged, ...rest].slice(0, Math.max(DIGEST_GATE_ROWS, flagged.length));
        return { ...inv.gate, evidence: { ...inv.gate.evidence, rows: kept.map(slim), rowsOmitted: rows.length - kept.length } };
      })()
    : undefined;
  return {
    ...inv,
    ...(gate ? { gate } : {}),
    ...(inv.steps ? { steps: inv.steps.map((s) => ({ ...s, finding: { ...s.finding, ...(s.finding.rows ? { rows: s.finding.rows.slice(0, DIGEST_STEP_ROWS) } : {}) } })) } : {}),
    ...(inv.secondaries ? { secondaries: inv.secondaries.map((s) => investigationDigest(s)) } : {}),
  };
}

export function investigationBlock(inv: Investigation): string {
  if (!inv.secondaries?.length) return renderOneInvestigation(inv);
  const parts = [
    renderOneInvestigation(inv, `METRIC 1 of ${inv.secondaries.length + 1} (primary)`),
    ...inv.secondaries.map((s, i) => renderOneInvestigation(s, `METRIC ${i + 2} of ${inv.secondaries!.length + 1}`)),
    [
      `CROSS-METRIC RELATIONSHIP (measured):`,
      `${inv.relatedNote ?? "not computed"}`,
      ``,
      `Compound narration contract:`,
      `- The question named ${inv.secondaries.length + 1} metrics. Address EACH ONE as its own separately-evidenced claim, from its own investigation block above — never investigate one and merely assert the other.`,
      `- Only claim the metrics are connected if the relationship line above supports it; co-movement alone is correlation, say so. If they look independent, say they appear to be two separate issues.`,
    ].join("\n"),
  ];
  return parts.join("\n\n");
}

function renderOneInvestigation(inv: Investigation, label?: string): string {
  if (inv.outcome === "not-an-anomaly" && inv.anomalyCheck) {
    const a = inv.anomalyCheck;
    return [
      `RCA PREMISE CHECK${label ? ` — ${label}` : ""} (ran BEFORE this answer — narrate from it, do not re-derive)`,
      `Primary metric: ${inv.primaryMetric} · window: ${inv.window}`,
      `Observed: ${a.observed} vs weekday-matched expected: ${a.expected} (deviation ${a.deviationPct}%; typical deviation for this window length: ${a.typicalDeviationPct}%)`,
      ...(a.expectedIncludingFestivals !== undefined
        ? [
            `Festival-aware note: the expected above uses ORDINARY weekdays only. Including festival peak/post days in the baseline pool it would be ${a.expectedIncludingFestivals} (${a.festivalBaselineShiftPct}% shift) — narrate the gap as the festival calendar's pull on what "normal" looks like, citing both figures.`,
          ]
        : []),
      ...(inv.gate ? [``, gateBlock(inv.gate)] : []),
      ``,
      `Narration contract:`,
      inv.gate
        ? `- The premise does NOT hold: this move is WITHIN its normal range against the baseline the backtest chose (${inv.gate.evidence.scope?.baseline.chosen ?? "the baseline"}; name it, and the runner-up when it disagrees) — state that plainly. Do NOT name a cause: no "driven by", "due to", "thanks to", "because of", "reflects", "following the …", and no event presented as the reason (a code guard removes such sentences). A declared calendar occasion in the gate block may be stated as a fact about a date ("the comparison Saturday was the Friendship Day peak"), never as why this window moved.${inv.gate.evidence.rows.some((r) => r.flagged) ? " Small flagged slices in the evidence are negligible in impact — you may mention them as watch items, never as the cause of a move that did not happen." : ""}`
        : `- The premise does NOT hold: this move is WITHIN its normal range against the weekday-matched baseline (Saturday vs Saturdays, never a blended average) — state that plainly. Do NOT name a cause.`,
      `- State the observed and expected figures and the deviation so the founder sees the measurement behind the verdict, not just a conclusion.`,
      `- Confidence "high" is appropriate here — this is a measured fact, not an inference.`,
      `- Offer follow-ups that either track this metric going forward (e.g. "add this to a pulse") or investigate something else — never a follow-up that re-litigates whether this specific move was real.`,
    ].join("\n");
  }
  const lines: string[] = [
    `RCA INVESTIGATION${label ? ` — ${label}` : ""} (discovery + verification ran BEFORE this answer — narrate from it, do not re-derive)`,
    `Primary metric: ${inv.primaryMetric} · window: ${inv.window}${inv.priorsUsed ? ` · ${inv.priorsUsed} prior investigations informed the scan order` : ""}`,
    `Observed change: ${inv.totalDelta.prior} → ${inv.totalDelta.current} (delta ${inv.totalDelta.delta}${inv.totalDelta.pctChange !== null ? `, ${inv.totalDelta.pctChange}%` : ""})`,
    ...(inv.anomalyCheck
      ? [
          `Premise check: observed ${inv.anomalyCheck.observed} vs ordinary-weekday expected ${inv.anomalyCheck.expected} (${inv.anomalyCheck.deviationPct}% deviation)${
            inv.anomalyCheck.expectedIncludingFestivals !== undefined
              ? ` · expected WITH festival days in the pool: ${inv.anomalyCheck.expectedIncludingFestivals} (${inv.anomalyCheck.festivalBaselineShiftPct}% shift) — cite both so the festival's pull on "normal" is visible`
              : ""
          }`,
        ]
      : []),
    ...(inv.events?.length ? eventLines(inv.events, inv.primaryMetric) : []),
    ...(inv.changePoint ? changePointLines(inv.changePoint, inv.primaryMetric) : []),
    ...insideLines(inv.dimensionsScanned),
    ...(inv.levers?.length ? leverLines(inv.levers) : []),
    ...(inv.gate ? [``, gateBlock(inv.gate)] : []),
    ...(inv.rcaReason
      ? [
          ``,
          inv.rcaReason === "deviation"
            ? `WHY THIS INVESTIGATION RAN: the gate's verdict was "not an anomaly" — the move is WITHIN this metric's normal range — but it exceeds the metric's noise band, so the scan below shows what moved. Say so plainly, in these words or close: "within normal range for this metric, but here is what moved". Present the findings as DESCRIPTION of the movement ("X moved by Y"), NEVER as its cause: no "driven by", "due to", "thanks to", "because of", "reflects", "following the …", and no event named as the reason. A declared calendar occasion (the Calendar line in the gate block) may be stated as a fact about a date, not as why the metric moved. A code guard removes any sentence that attributes a cause here. Confidence at most "medium".`
            : inv.rcaReason === "dig-in"
              ? `WHY THIS INVESTIGATION RAN: the user asked to dig in regardless of whether the move is anomalous. Report the gate's verdict honestly first, then what the scan found.`
              : inv.rcaReason === "entity-comparison"
                ? `WHY THIS INVESTIGATION RAN: the question compares entities, not periods — a time-baseline verdict does not settle it. Report the gate's verdict as context, then explain the gap between the entities from the scan.`
                : inv.rcaReason === "gap-to-target"
                  ? `WHY THIS INVESTIGATION RAN: the question is about a gap to a declared target, not about an anomaly against history. Report the gate's verdict as context, then explain the gap from the scan.`
                  : inv.rcaReason === "event"
                    ? `WHY THIS INVESTIGATION RAN: the question asks what a dated event did to this metric. The EVENT EFFECTS block above is the measurement that answers it; the scan below shows what else differed between the event's days and its reference days.`
                  : `WHY THIS INVESTIGATION RAN: ${inv.rcaReason}. Report the gate's verdict honestly, then what the scan found.`,
        ]
      : []),
    ...(inv.components?.length
      ? [
          ``,
          `Ratio decomposition (this metric = numerator ÷ denominator — each side measured separately):`,
          ...inv.components.map(
            (c) =>
              `  - ${c.role}: ${c.displayName} (${c.metric}): ${c.prior} → ${c.current}${c.pctChange !== null ? ` (${c.pctChange}%)` : ""}${c.driver ? " ← DRIVER of the ratio's move" : ""}`,
          ),
          `  Narrate the ratio's move through its components — e.g. a rate can fall because the denominator (volume) grew, with the numerator healthy. Attribute to the DRIVER side, then explain that side's move.`,
        ]
      : []),
    ...(inv.driverChecks?.length
      ? [
          ``,
          `Driver metrics (declared metric tree — each measured over the same windows and vs its OWN weekday baseline):`,
          ...inv.driverChecks.map((d) => {
            if (d.status === "unavailable") return `  - ${d.displayName} (${d.metric}, ${d.kind}): unavailable — do not speculate about it`;
            const move = `${d.prior ?? "—"} → ${d.current ?? "—"}${d.pctChange !== null ? ` (${d.pctChange}%)` : ""}`;
            const verdict =
              d.anomalous === undefined ? " — no baseline could be computed" : d.anomalous ? ` — ANOMALOUS vs its own baseline (expected ${d.expected}, ${d.deviationPct}% deviation)` : " — within its own normal range";
            return `  - ${STANDING_TAG[driverStanding(d, inv)]} ${d.displayName} (${d.metric}, ${d.kind}, ${d.direction}-direction): ${move}${verdict} · ${d.relationship}`;
          }),
          `  Attribute the primary metric's move ONLY to the driver(s) tagged CAUSE-ELIGIBLE (anomalous vs their own baseline AND consistent with the move's direction: an inverse driver RISING explains a fall). Drivers tagged RULED OUT are within their normal range — say so, it narrows the story. A driver tagged UNVERIFIED (no baseline, or moving the wrong way) may be mentioned only as unverified, never as the cause. Component drivers decompose the move arithmetically; influence drivers are operational causes, cite them with their relationship line.`,
        ]
      : []),
    ``,
    `Dimensions scanned (materiality = top contributor's share of the delta):`,
    ...inv.dimensionsScanned.map(
      (s) =>
        `  - ${s.dimension}${s.exploratory ? " [explored via join — not a declared dimension]" : ""}: materiality ${s.materiality}${s.note ? ` (${s.note})` : ""} — top: ${s.topContributors
          .map(
            (c) =>
              `${c.key} (${c.prior}→${c.current}${c.vsOwnBaselinePct !== undefined ? `, ${c.vsOwnBaselinePct}% vs its own weekday-matched expected ${c.expected}` : ""}${keyDriverNote(c)})`,
          )
          .join(", ")}`,
    ),
    ...(inv.dimensionsScanned.some((s) => s.topContributors.some((c) => c.unexpectedDelta !== undefined))
      ? [
          `  Key-driver reading ("moved Ax vs Bx for the rest"): a contributor's size makes it large in any change; what set this period apart is the contributor that moved MORE than the rest (a positive figure on a rise, a negative one on a fall). Name those as the drivers. A contributor that moved LESS than the rest only moved with the total — say it grew or fell with everything else, never call it a driver. One that barely moved while the rest did is worth a line as out of step ("did not rise with the rest"), as description, not as a cause.`,
        ]
      : []),
    ...(inv.dimensionsSkipped.length ? [`Dimensions NOT scanned (budget): ${inv.dimensionsSkipped.join(", ")}`] : []),
    ...(inv.dimensionProfile?.length ? dimensionProfileLines(inv.dimensionProfile) : []),
    ...(inv.segmentScans ?? []).flatMap((drill) => [
      ``,
      `Cross-dimension drill (${drill.dimensions.join(" × ")}) — top segments by |delta| (share = of the total delta):`,
      ...drill.topCells.map(
        (c) =>
          `  - ${Object.entries(c.keys)
            .map(([k, v]) => `${k}="${v}"`)
            .join(" × ")}: ${c.prior} → ${c.current} (delta ${c.delta}${c.shareOfDelta !== null ? `, share ${c.shareOfDelta}` : ""})`,
      ),
    ]),
    ``,
    `Ranked hypotheses and verification:`,
    ...(inv.hypotheses.length
      ? inv.hypotheses.map(
          (h) =>
            `  ${h.rank}. ${STANDING_TAG[hypothesisStanding(h, inv)]} ${h.statement}` +
            (h.verification
              ? ` → ${h.verification.verdict.toUpperCase()}${h.verification.contributionPct !== null ? ` (${h.verification.contributionPct}% of the delta)` : ""} [${h.verification.detail}]`
              : ` → not tested (budget)`),
        )
      : ["  (no dimension showed material signal)"]),
    ...(inv.steps?.length
      ? [
          ``,
          `Steered drill-down (${inv.steps.length} step${inv.steps.length === 1 ? "" : "s"} after the fixed pass — a model chose each probe from a code-built allowlist; every number below was computed by the engine and judged with the same thresholds as the hypotheses above):`,
          ...inv.steps.map(
            (s) =>
              `  ${s.index}. ${STANDING_TAG[stepStanding(s, inv)]} [${s.probe.kind}] ${s.probe.description}${s.reason ? ` — chosen because: ${s.reason}` : ""} → ${s.finding.verdict.toUpperCase()}${s.finding.contributionPct !== null ? ` (${s.probe.kind === "drill" ? `${s.finding.contributionPct}% of the delta` : `${s.finding.contributionPct > 0 ? "+" : ""}${s.finding.contributionPct}% vs own baseline`})` : ""} [${s.finding.detail}]`,
          ),
          `  Steering ended: ${inv.steering?.stoppedBecause ?? "—"} (${inv.steering?.calls ?? 0} steering call${inv.steering?.calls === 1 ? "" : "s"}, ${inv.steering?.executorCalls ?? 0} executor calls).`,
          inv.rcaReason === "deviation"
            ? `  These steps DESCRIBE what moved inside a move that is within the metric's normal range — cite them as description, never as a cause.`
            : `  A SUPPORTED step is evidence at the same standing as a supported hypothesis; a REFUTED step rules that path out — say so, it narrows the story.`,
        ]
      : []),
    ``,
    ...(() => {
      const ce = causeEligibility(inv);
      return [
        `CAUSE-ELIGIBLE EVIDENCE (decided by the engine, not by you): ${ce.eligible.length ? ce.eligible.join("; ") : "NONE — the cause is not established"}.`,
        ...(ce.unverified.length ? [`UNVERIFIED (mention only as unverified, never as the cause): ${ce.unverified.join("; ")}.`] : []),
        ...(ce.ruledOut.length ? [`RULED OUT (state as ruled out): ${ce.ruledOut.join("; ")}.`] : []),
      ];
    })(),
    ``,
    `Narration contract:`,
    `- Outcome is "${inv.outcome}". If "explained": attribute the cause with the verified numbers — only CAUSE-ELIGIBLE items, never an UNVERIFIED one (rule 17).`,
    `- If "partial" or "inconclusive": present this as an investigation IN PROGRESS — show what was scanned and found, do NOT commit to a single cause, confidence at most "medium", and offer follow-ups that continue or REDIRECT the investigation (e.g. testing an untested hypothesis, scanning a skipped dimension).`,
    `- Always tell the user which dimensions were checked and which were dead ends — the approach is part of the answer.`,
    `- SHOW the support visually: when concluding a cause, prefer answerType "chart" (bar) of per-contributor deltas — a waterfall-style "what moved" picture — or a trend line if time explains it best. When the investigation is still in progress, a contributors table (prior vs current vs share). Never both narrated-only.`,
  ];
  return lines.join("\n");
}
