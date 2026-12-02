/**
 * Ask Munim — the anomaly gate: "is this move even real, and where?"
 *
 * .agents/specs/anomaly-gate-v2.md. Two generations live here:
 *
 *   v1 — `computeAnomalyCheck` (moved from rca-engine.ts, re-exported there):
 *        one weekday-matched median baseline, a trimmed spread, the 4 % floor.
 *        Byte-for-byte what the RCA engine has run since 29-Aug; the path
 *        every environment takes while ASK_GATE_V2 is off.
 *
 *   v2 — behind ASK_GATE_V2=on: a metric PROFILE derived from semantic-layer
 *        metadata (never from a metric's name), a baseline chosen by backtest
 *        among several candidates, a statistical test by metric kind (robust
 *        z / Poisson / negative binomial / binomial with a denominator floor),
 *        a multi-level scan along dimensions the LLM ranks from a code-built
 *        pool, Benjamini–Hochberg across the slices, and a routing policy.
 *        The statistics run in the data service (anomaly_gate.py, one grouped
 *        call per dimension); this module profiles, resolves dimensions,
 *        assembles the evidence table, applies the deterministic triage and
 *        decides the route. The two LLM calls (slice selection, triage) live
 *        in graph.ts so this file stays pure — no DB, no model — and the
 *        Actions background pass can use it without either.
 *
 * Domain-general by construction: nothing below names a store, a festival
 * or a rupee. Every tenant-specific fact arrives as a declaration on
 * MetricDef.anomalyProfile / TableDef.anomalyProfile or as data.
 */

import { brandProxy } from "../../lib/brand-context.js";
import {
  SEMANTIC_LAYER,
  findJoinPath,
  type MetricDef,
  type TableDef,
  type MetricSpec,
  type CalendarExclusion,
} from "./semantic-layer/schema.js";
import {
  executeMetricCalls,
  resolveSpec,
  findJoinForCall,
  type MetricCall,
  type MetricDateRange,
  type MetricResult,
  type ResolvedWindow,
} from "./metric-tool.js";
import { DATA_SVC, ASK_GATE_RCA_POLICY, ASK_GATE_REGIMES, ASK_RCA_EVENTS, type GateRcaPolicy } from "./config.js";
import { eventInQuestion, type EventReading } from "./rca-events.js";
import { hasEntityPopulation } from "./semantic-layer/entity-populations.js";
import { storeNameById } from "./stores.js";
import { logger } from "../../lib/logger.js";

// ── v1 (unchanged) ────────────────────────────────────────────────────────────

export interface AnomalyCheck {
  observed: number;
  expected: number;
  deviationPct: number;
  /** Mean |deviation%| of the 4 prior same-length windows vs their own
   * weekday-matched expectation — the spread this window's deviation is
   * judged against (see the isAnomalous threshold in computeAnomalyCheck). */
  typicalDeviationPct: number;
  isAnomalous: boolean;
  /** The calendar-naive expectation (festival peak/post days kept in the
   * median pool). Present when it differs from `expected` — the gap IS the
   * festival's pull on the baseline, worth narrating, never hiding. */
  expectedIncludingFestivals?: number;
  /** (expectedIncludingFestivals − expected) ÷ expected × 100. */
  festivalBaselineShiftPct?: number;
  /** v2 only: the gate could not test this scope (too little history), so
   *  there is no usual swing and the move is neither normal nor abnormal. */
  untested?: boolean;
  /** v2 only (anomalyCheckFromEvidence, 16-Sep-2026): the scope row's own
   *  plain-English pattern / diluted-spike / concentration / mix-vs-rate
   *  sentence(s), so a consumer reading the v1-shaped check (rca-engine's
   *  premise-check narration) gets the same story gateBlock() tells the
   *  answer prompt, without re-deriving it from the raw evidence. */
  patternNote?: string;
}

const num = (r: MetricResult | undefined): number | null =>
  r && r.status === "ok" && typeof r.value === "number" ? r.value : null;

/** ISO date d shifted by `days` (negative = back). */
export function shiftIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Inclusive day count of a concrete window. */
export function windowLength(start: string, end: string): number {
  const a = Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1, +start.slice(8, 10));
  const b = Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 1, +end.slice(8, 10));
  return Math.round((b - a) / 86_400_000) + 1;
}

/**
 * RCA premise check (STEP 0, before discovery): is this move even real,
 * against the weekday-matched baseline convention (core rule 10 — Saturday
 * compares to Saturdays, never a blended average)? A multi-day window
 * mixes weekdays, so the "expected" figure is a SUM of each date's own
 * weekday-matched baseline (median of trailing-28d same-weekday totals),
 * not a single median — see schema.ts's MetricSpec.baselineWindow and
 * main.py's _run_baseline_window.
 *
 * 6 metric calls total, regardless of window length: 1 date-dimensioned
 * series (covers observed for this window AND the 4 prior same-length
 * windows, bucketed client-side) + 5 baselineWindow calls (expected for
 * this window and each of the 4 priors — each needs its own anchor date,
 * can't be merged into one call). Returns null when the premise can't be
 * evaluated (no usable baseline) — the caller falls through to normal RCA.
 *
 * `anchor` (B6, 14-Sep): when the question named a concrete window (a date,
 * "Monday", July) the windows are built as explicit dates shifted back by
 * whole window lengths from that end date, so the check judges the period
 * the user asked about. Without it the relative lastNDays/offsetPeriods
 * form is used — unchanged from before.
 */
export async function computeAnomalyCheck(
  baseCall: (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]) => MetricCall,
  n: number,
  curTotal: number,
  anchor?: { start: string; end: string } | null,
): Promise<AnomalyCheck | null> {
  const WINDOWS = 5; // this window (offset 0) + 4 prior same-length windows

  const windowAt = (k: number): MetricDateRange =>
    anchor ? { start: anchor.start, end: anchor.end, ...(k ? { offsetDays: k * n } : {}) } : { lastNDays: n, offsetPeriods: k };
  const seriesCall = anchor
    ? baseCall({ start: shiftIso(anchor.end, -(n * WINDOWS - 1)), end: anchor.end }, ["date"])
    : baseCall({ lastNDays: n * WINDOWS }, ["date"]);
  const expectedCalls = Array.from({ length: WINDOWS }, (_, k) => ({
    ...baseCall(windowAt(k)),
    baselineWindow: n,
  }));
  // The calendar-naive twin of expectedCalls[0]: same window, festival
  // peak/post days KEPT in the pool. One extra call; the gap between the
  // two expectations is the festival's measured pull on the baseline.
  const expectedRawCall = { ...baseCall(windowAt(0)), baselineWindow: n, baselineIncludeOccasions: true };

  const [seriesR, expectedRawR, ...expectedR] = await executeMetricCalls([seriesCall, expectedRawCall, ...expectedCalls]);
  if (!seriesR || seriesR.status !== "ok" || !seriesR.series) return null;

  const byDate = new Map<string, number>();
  for (const row of seriesR.series) {
    const v = row["value"];
    if (typeof v === "number") byDate.set(String(row["date"]), v);
  }
  // Newest-first, bucketed into WINDOWS groups of n dates each — bucket 0
  // is this window, bucket k is the k-th prior same-length window.
  const dates = [...byDate.keys()].sort().reverse();
  const observedByWindow: number[] = Array.from({ length: WINDOWS }, (_, k) =>
    dates.slice(k * n, k * n + n).reduce((sum, d) => sum + (byDate.get(d) ?? 0), 0),
  );

  const expectedNow = num(expectedR[0]);
  if (expectedNow === null || expectedNow === 0) return null;
  const deviationPct = ((curTotal - expectedNow) / expectedNow) * 100;

  const priorDeviations: number[] = [];
  for (let k = 1; k < WINDOWS; k++) {
    const exp = num(expectedR[k]);
    const obs = observedByWindow[k];
    if (exp !== null && exp !== 0 && obs !== undefined) {
      priorDeviations.push(Math.abs(((obs - exp) / exp) * 100));
    }
  }
  // TRIMMED mean: with ≥3 prior windows, drop the single largest deviation
  // before averaging. One festival/event window in the history otherwise
  // poisons the spread estimate and deafens the gate — backtested 2026-08-29
  // (eval/ask-munim/checks/anomaly-gate-backtest.mjs): the plain mean let a
  // +19.8% bills move pass as normal because the Aug 1-2 spike sat in its
  // trailing windows.
  const sorted = [...priorDeviations].sort((a, b) => a - b);
  const trimmedPool = sorted.length >= 3 ? sorted.slice(0, -1) : sorted;
  const typicalDeviationPct = trimmedPool.length ? trimmedPool.reduce((a, b) => a + b, 0) / trimmedPool.length : 0;

  // Anomalous iff the deviation exceeds a floor (4%) or 1.5x the (trimmed)
  // typical spread for this window length, whichever is larger — a magic
  // constant alone would flag normal noisy metrics and miss anomalies on
  // quiet ones. Floor raised 3→4 in the same backtest: ultra-stable ratio
  // metrics (ABV, typical deviation ≈1%) were flagging at +3.3%, which is
  // measurement noise for a basket average, not a story.
  const threshold = Math.max(4, 1.5 * typicalDeviationPct);
  const isAnomalous = Math.abs(deviationPct) > threshold;

  const expectedRaw = num(expectedRawR);
  const festivalDiffers = expectedRaw !== null && Math.abs(expectedRaw - expectedNow) > Math.abs(expectedNow) * 0.01;

  return {
    observed: Number(curTotal.toFixed(2)),
    expected: Number(expectedNow.toFixed(2)),
    deviationPct: Number(deviationPct.toFixed(1)),
    typicalDeviationPct: Number(typicalDeviationPct.toFixed(1)),
    isAnomalous,
    ...(festivalDiffers
      ? {
          expectedIncludingFestivals: Number(expectedRaw.toFixed(2)),
          festivalBaselineShiftPct: Number((((expectedRaw - expectedNow) / expectedNow) * 100).toFixed(1)),
        }
      : {}),
  };
}

// ── B6: the investigation window follows the question ────────────────────────

/**
 * The comparison window for a current window — the same length, immediately
 * before it — for every dateRange form the grammar has. `resolved` (the
 * data service's meta.window for the current call) is what an explicit
 * start/end or mtd window needs; a relative form is shifted symbolically so
 * it keeps working with the executor's own anchoring.
 */
export function comparisonWindow(cur: MetricDateRange, resolved?: ResolvedWindow | null): MetricDateRange | null {
  if (cur.calendarMonths) {
    return { calendarMonths: cur.calendarMonths, offsetMonths: (cur.offsetMonths ?? 0) + cur.calendarMonths };
  }
  if (cur.lastNDays) {
    return { ...cur, offsetPeriods: (cur.offsetPeriods ?? 0) + 1 };
  }
  if (cur.start && cur.end) {
    const n = windowLength(cur.start, cur.end);
    return { start: cur.start, end: cur.end, offsetDays: (cur.offsetDays ?? 0) + n };
  }
  if (resolved?.start && resolved.end) {
    // mtd, or a one-sided explicit window: the concrete dates are the only
    // honest description, so both windows become explicit.
    const n = windowLength(resolved.start, resolved.end);
    return { start: resolved.start, end: resolved.end, offsetDays: n };
  }
  return null;
}

/** The current window the RCA engine investigates for a primary call: the
 * question's own dateRange, defaulting to the last 7 days (as before). */
export function currentWindow(primary: MetricCall, namedDay?: string | null): MetricDateRange {
  // The day the question named (plan.namedDay, named-day.ts) wins over the
  // primary call's own window: the planner may keep a 14-day series as the
  // primary for the trend chart while the question was about Monday.
  if (namedDay) return { start: namedDay, end: namedDay };
  const dr = primary.dateRange;
  if (!dr || Object.keys(dr).length === 0) return { lastNDays: 7 };
  return { ...dr };
}

/** A human label for the pair of windows, with real dates when known. */
export function windowLabel(cur: MetricDateRange, curResolved?: ResolvedWindow | null, priorResolved?: ResolvedWindow | null): string {
  const show = (w?: ResolvedWindow | null): string | null =>
    w?.start && w.end ? (w.start === w.end ? w.start : `${w.start} → ${w.end}`) : null;
  const a = show(curResolved);
  const b = show(priorResolved);
  if (a && b) return `${a} vs ${b}`;
  if (cur.calendarMonths) return `${cur.calendarMonths === 1 ? "last complete month" : `last ${cur.calendarMonths} complete months`} vs the ${cur.calendarMonths === 1 ? "month" : "months"} before`;
  if (cur.mtd) return "month to date vs the same number of days before";
  if (cur.start && cur.end) return `${cur.start === cur.end ? cur.start : `${cur.start} → ${cur.end}`} vs the ${windowLength(cur.start, cur.end)} days before`;
  const n = cur.lastNDays ?? 7;
  return `last ${n} days vs the ${n} days before`;
}

// ── v2: metric profile ────────────────────────────────────────────────────────

export type MetricKind = "amount" | "count" | "average" | "rate" | "ratio" | "level";

export interface MetricProfile {
  kind: MetricKind;
  /** SUM/COUNT over rows — shares of a total and impact in units mean something. */
  additive: boolean;
  unit: string;
  seasonality: NonNullable<TableDef["anomalyProfile"]>["seasonality"];
  calendarExclusions?: TableDef["anomalyProfile"] extends infer P ? (P extends { calendarExclusions?: infer C } ? C : never) : never;
  floorPct: number;
  minDenominator: number;
  target?: number;
  /** Declared slices (metric first, then the table default). */
  sliceBy: string[];
  /** Where the kind came from — "declared" (anomalyProfile.kind) or "derived" (spec + unit). */
  kindSource: "declared" | "derived";
  /** Why the derivation landed where it did — for the evidence block. */
  kindReason: string;
}

/** Units that make a SUM a count of things rather than an amount of money
 * or measure. A closed set on purpose: the unit string is semantic-layer
 * metadata every metric already carries; a metric's NAME is never read. */
const COUNT_UNITS = new Set(["count", "bills", "units", "orders", "sessions", "visits", "customers", "items", "events", "lines", "skus", "sku", "stores", "transactions", "footfall", "people", "n"]);

const isCountAggregation = (agg: string): boolean => agg === "COUNT" || agg === "COUNT_DISTINCT";

function sameFilters(a: MetricSpec, b: MetricSpec): boolean {
  const key = (s: MetricSpec): string => (s.kind === "simple" ? JSON.stringify([...(s.filters ?? [])].map((f) => JSON.stringify(f)).sort()) : "");
  return key(a) === key(b);
}

function filtersSuperset(numr: MetricSpec, den: MetricSpec): boolean {
  if (numr.kind !== "simple" || den.kind !== "simple") return false;
  const d = new Set((den.filters ?? []).map((f) => JSON.stringify(f)));
  return (den.filters ?? []).every((f) => (numr.filters ?? []).some((g) => JSON.stringify(g) === JSON.stringify(f))) && (numr.filters ?? []).length > d.size;
}

/** Derive the metric kind from spec + unit alone (§3 of the spec). */
export function deriveKind(spec: MetricSpec, unit: string, table: TableDef | undefined): { kind: MetricKind; reason: string } {
  if (!table?.dateColumn) return { kind: "level", reason: "table has no date column — a stock or balance, no movement to test" };
  if (spec.kind === "registry" || spec.kind === "store_attr" || spec.kind === "not_computable") {
    return { kind: "level", reason: `${spec.kind} spec — no daily series the gate can read` };
  }
  const u = unit.trim().toLowerCase();
  if (spec.kind === "simple") {
    if (spec.latestOnly) return { kind: "level", reason: "latestOnly snapshot semantics — a state, not a flow" };
    if (isCountAggregation(spec.aggregation)) return { kind: "count", reason: `${spec.aggregation} aggregation` };
    if (spec.aggregation === "SUM") {
      if (COUNT_UNITS.has(u)) return { kind: "count", reason: `SUM with a count-like unit (${unit})` };
      return { kind: "amount", reason: `SUM in ${unit || "an amount unit"}` };
    }
    return { kind: "average", reason: `${spec.aggregation} — a per-period statistic, non-additive` };
  }
  // ratio
  const n = spec.numerator;
  const d = spec.denominator;
  if (
    n.kind === "simple" &&
    d.kind === "simple" &&
    n.table === d.table &&
    n.column === d.column &&
    n.aggregation === d.aggregation &&
    (isCountAggregation(n.aggregation) || COUNT_UNITS.has(u)) &&
    filtersSuperset(n, d) &&
    !sameFilters(n, d)
  ) {
    return { kind: "rate", reason: "numerator is the denominator plus extra filters — a proportion with a real denominator" };
  }
  return { kind: "ratio", reason: "ratio of two different sums — numerator and denominator tested separately" };
}

/** The first declared calendar in the semantic layer — the business calendar every dated table shares. */
export function defaultCalendar(): CalendarExclusion | undefined {
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.anomalyProfile?.calendarExclusions) return t.anomalyProfile.calendarExclusions;
  }
  return undefined;
}

export function profileMetric(tableKey: string, metricName: string): MetricProfile | null {
  const table = SEMANTIC_LAYER.tables[tableKey];
  const def = table?.metrics.find((m) => m.name === metricName);
  if (!table || !def) return null;
  const declared = def.anomalyProfile;
  const derived = deriveKind(def.spec, def.unit, table);
  const kind = declared?.kind ?? derived.kind;
  const tp = table.anomalyProfile;
  // The business calendar is one thing, not one per table: a table that
  // declares no calendarExclusions of its own inherits the first declared
  // one (dim_date's occasion phases, declared on v4_trading_day). Without
  // this the SKU / category / order tables backtested their baselines over
  // festival weeks and every band came out festival-wide (gate-05, 15-Sep).
  const calendar = tp?.calendarExclusions ?? (table.dateColumn ? defaultCalendar() : undefined);
  return {
    kind,
    additive: kind === "amount" || kind === "count",
    unit: def.unit,
    seasonality: tp?.seasonality ?? (table.dateColumn ? "weekly" : "none"),
    ...(calendar ? { calendarExclusions: calendar } : {}),
    floorPct: declared?.floorPct ?? def.alertPolicies?.find((p) => p.floorPct !== undefined)?.floorPct ?? 4,
    minDenominator: declared?.minDenominator ?? 30,
    ...(declared?.target !== undefined ? { target: declared.target } : {}),
    sliceBy: declared?.sliceBy?.length ? [...declared.sliceBy] : [...(tp?.sliceBy ?? [])],
    kindSource: declared?.kind ? "declared" : "derived",
    kindReason: declared?.kind ? `declared on the metric (${declared.kind})` : derived.reason,
  };
}

/** A target is declared when the metric says so anywhere the semantic layer
 * can say it: anomalyProfile.target, an alert policy against a target, or a
 * baselineRule that names one (the declared threshold prose). */
export function hasDeclaredTarget(def: MetricDef | undefined): boolean {
  if (!def) return false;
  if (def.anomalyProfile?.target !== undefined) return true;
  if (def.alertPolicies?.some((p) => p.baseline.method === "target")) return true;
  return /\btarget\b/i.test(def.baselineRule ?? "");
}

// ── v2: slice dimensions ──────────────────────────────────────────────────────

export type SliceOrigin = "declared" | "join" | "metric-tree";
export type SliceSource = "question" | "declared" | "llm" | "priors";

export interface SliceCandidate {
  dimension: string;
  origin: SliceOrigin;
  /** Distinct values when cheaply known (enum columns), else undefined. */
  cardinality?: number;
  /** For metric-tree candidates: the driver metric whose table carries it. */
  via?: string;
}

export interface ResolvedSlice {
  dimension: string;
  source: SliceSource;
  /** The pool origin of an LLM pick (declared / join / metric-tree). */
  origin?: SliceOrigin;
  reason?: string;
}

const aliasStem = (d: string): string => d.replace(/_(id|name)$/, "");

/**
 * Candidate dimensions the metric's table does NOT declare but the semantic
 * layer can reach via ONE join (curated joinRegistry entry, or the FK-naming
 * convention findJoinPath scans for — the executor verifies match-rate and
 * functional dependency before trusting any number, so a bad candidate fails
 * loudly rather than producing a wrong aggregate). This is the exploration
 * half of discovery — shared by the RCA engine's scan and the gate's pool:
 * declared dims + priors are the warm start, these keep the scan from
 * locking into only what's declared or what worked before. Question-
 * mentioned columns rank first — the question IS the freshest business
 * context we have.
 */
export function exploratoryDimensions(tableKey: string, question: string, exclude: ReadonlySet<string>): string[] {
  const t = SEMANTIC_LAYER.tables[tableKey];
  if (!t) return [];
  const q = question.toLowerCase();
  const seen = new Set<string>();
  // An alias axis of an already-excluded dimension (store_name for a table
  // that declares store_id) is the same explanatory dimension — exploring it
  // just duplicates every hypothesis and produces tautological drill cells
  // (store_id × store_name). Same rule the declared-dim path applies.
  const excludedStems = new Set([...exclude].map(aliasStem));
  const scored: { name: string; score: number }[] = [];
  for (const right of Object.values(SEMANTIC_LAYER.tables)) {
    if (right.name === tableKey || right.hidden || !right.realSource) continue;
    for (const col of right.columns) {
      const n = col.name;
      if (seen.has(n) || exclude.has(n) || n.endsWith("_id") || col.type === "date" || col.type === "number") continue;
      if (/_(id|name)$/.test(n) && excludedStems.has(aliasStem(n))) continue;
      if (!findJoinPath(tableKey, n)) continue;
      seen.add(n);
      let score = 0;
      if (q.includes(n.replace(/_/g, " ")) || q.includes(n)) score += 2;
      if (col.type === "enum" || col.type === "boolean") score += 1;
      scored.push({ name: n, score });
    }
  }
  return scored.sort((a, z) => z.score - a.score).map((s) => s.name);
}

function cardinalityOf(tableKey: string, dim: string): number | undefined {
  const t = SEMANTIC_LAYER.tables[tableKey];
  const col = t?.columns.find((c) => c.name === dim);
  if (col?.enumValues?.length) return col.enumValues.length;
  for (const other of Object.values(SEMANTIC_LAYER.tables)) {
    const c = other.columns.find((x) => x.name === dim);
    if (c?.enumValues?.length) return c.enumValues.length;
  }
  return undefined;
}

/**
 * The candidate pool (§6.1): the table's declared dimensions, one-hop
 * join-reachable columns, and the dimensions of each declared driver
 * metric's table when reachable from the primary table. Aliases collapse
 * (store_id / store_name are one axis); the date axis and the grain column
 * are never slices. Order = declared, join, metric-tree; the LLM re-ranks.
 */
export function candidateSliceDimensions(tableKey: string, metricName: string, question = ""): SliceCandidate[] {
  const table = SEMANTIC_LAYER.tables[tableKey];
  if (!table) return [];
  const def = table.metrics.find((m) => m.name === metricName);
  const out: SliceCandidate[] = [];
  const stems = new Set<string>();
  const push = (dimension: string, origin: SliceOrigin, via?: string): void => {
    const stem = aliasStem(dimension);
    if (stems.has(stem)) return;
    if (dimension === "date" || dimension === table.dateColumn) return;
    // Identifier rule (see the declared loop below) — applied here too, so a
    // driver metric's table cannot smuggle a session/customer id in through
    // the metric-tree branch.
    if (/_id$/.test(dimension) && !hasEntityPopulation(dimension)) return;
    // A column reached through the table's DATE column (weekday, month,
    // is_payday_window, occasion_phase — attributes of the calendar) is not
    // a slice of the business: on a one-day window it is single-valued, and
    // "is_payday_window=True fell 100 %" is the day not being a payday, not
    // a move. The 14-Sep on-run produced exactly that verdict through a
    // pattern-memory prior. Calendar effects belong to the baseline (the
    // seasonality and exclusions), never to the slices.
    if (!table.dimensions.includes(dimension) && table.dateColumn) {
      const path = findJoinPath(tableKey, dimension);
      if (path?.on === table.dateColumn) return;
    }
    stems.add(stem);
    const card = cardinalityOf(tableKey, dimension);
    out.push({ dimension, origin, ...(card !== undefined ? { cardinality: card } : {}), ...(via ? { via } : {}) });
  };
  // Declared: prefer the human-readable alias when both exist. An identifier
  // column (…_id) is a slice only when the semantic layer declares a ROSTER
  // for it (entity-populations.ts — stores, SKUs, categories): a session,
  // customer or order id has thousands of values a day and no roster, and
  // grouping a 140-day series by it is a 70 s query that yields nothing
  // (15-Sep: the LLM picked munim_session_id for the web conversion rate).
  const raw = table.dimensions.filter((d) => d !== "date" && d !== table.dateColumn);
  for (const d of raw) {
    if (d.endsWith("_id") && raw.includes(d.replace(/_id$/, "_name"))) continue;
    if (/_id$/.test(d) && !hasEntityPopulation(d)) continue;
    push(d, "declared");
  }
  // Join-reachable (one hop), question-mentioned first.
  for (const d of exploratoryDimensions(tableKey, question, new Set([...raw, "date", table.dateColumn ?? ""]))) push(d, "join");
  // Metric tree: the driver tables' dimensions, only when reachable.
  for (const e of def?.drivers ?? []) {
    const dt = SEMANTIC_LAYER.tables[e.table];
    if (!dt) continue;
    for (const d of dt.dimensions) {
      if (d === "date" || d === dt.dateColumn) continue;
      if (e.table === tableKey || table.dimensions.includes(d) || findJoinPath(tableKey, d)) push(d, "metric-tree", `${e.table}.${e.metric}`);
    }
  }
  return out;
}

export const MAX_SLICE_DIMENSIONS = 4;

/** Dimensions the question itself names — a `dimension` on the primary call,
 * or a dimension word in the text ("by store", "per category") — unless an
 * equality filter pins that axis to one value. */
export function questionNamedDimensions(question: string, primary: MetricCall, pool: SliceCandidate[]): string[] {
  const pinned = new Set((primary.filters ?? []).filter((f) => f.op === "eq").map((f) => aliasStem(f.column)));
  const q = ` ${question.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const out: string[] = [];
  for (const d of primary.dimension ?? []) {
    if (d !== "date" && !pinned.has(aliasStem(d)) && !out.includes(d)) out.push(d);
  }
  for (const c of pool) {
    const stem = aliasStem(c.dimension);
    if (pinned.has(stem) || out.some((d) => aliasStem(d) === stem)) continue;
    const word = stem.replace(/_/g, " ");
    if (q.includes(` by ${word} `) || q.includes(` per ${word} `) || q.includes(` across ${word}`) || q.includes(` each ${word} `) || q.includes(` which ${word} `)) out.push(c.dimension);
  }
  return out;
}

/**
 * The final slice set (§6.3): question-named, then declared `sliceBy`, then
 * the LLM's ranked picks (validated against the pool — anything else is
 * dropped and logged), then pattern-memory priors, capped at four. Each
 * entry records where it came from and, for a pick, the pool origin and the
 * model's one-line reason.
 */
export function resolveSliceDimensions(input: {
  question: string;
  primary: MetricCall;
  profile: MetricProfile;
  pool: SliceCandidate[];
  picks?: { dimension: string; reason?: string }[];
  priors?: string[];
  cap?: number;
}): ResolvedSlice[] {
  const cap = input.cap ?? MAX_SLICE_DIMENSIONS;
  const poolByStem = new Map(input.pool.map((c) => [aliasStem(c.dimension), c] as const));
  const out: ResolvedSlice[] = [];
  const has = (d: string): boolean => out.some((s) => aliasStem(s.dimension) === aliasStem(d));
  const add = (dimension: string, source: SliceSource, extra: Partial<ResolvedSlice> = {}): void => {
    if (out.length >= cap || has(dimension)) return;
    const c = poolByStem.get(aliasStem(dimension));
    if (!c) return;
    out.push({ dimension: c.dimension, source, origin: c.origin, ...extra });
  };
  for (const d of questionNamedDimensions(input.question, input.primary, input.pool)) add(d, "question");
  const pinned = new Set((input.primary.filters ?? []).filter((f) => f.op === "eq").map((f) => aliasStem(f.column)));
  for (const d of input.profile.sliceBy) if (!pinned.has(aliasStem(d))) add(d, "declared");
  for (const p of input.picks ?? []) {
    if (!poolByStem.has(aliasStem(p.dimension))) {
      logger.info({ pick: p.dimension, pool: input.pool.map((c) => c.dimension) }, "anomaly-gate: slice pick outside the pool — dropped");
      continue;
    }
    if (pinned.has(aliasStem(p.dimension))) continue;
    add(p.dimension, "llm", p.reason ? { reason: p.reason } : {});
  }
  for (const d of input.priors ?? []) if (!pinned.has(aliasStem(d))) add(d, "priors");
  return out;
}

// ── v2: evidence ──────────────────────────────────────────────────────────────

export type GateVolume = "ok" | "insufficient" | "below-share-floor";

/** One day of the declared calendar: the phase column's value and the occasion label, when declared. */
/** The regime the gate's window sits in (ASK_GATE_REGIMES): the latest level
 * shift before the window, and whether it has run long enough for "normal"
 * to be measured inside it (`applied`). */
export interface GateRegime {
  start: string;
  shiftStart: string;
  ratio: number | null;
  levelBefore: number;
  levelAfter: number;
  days: number;
  /** Days a regime must have run before this window can be judged inside it. */
  needsDays?: number;
  applied: boolean;
}

export interface CalendarDay {
  date: string;
  phase: string;
  label: string | null;
}

export interface GateBaseline {
  chosen: string | null;
  runnerUp?: string | null;
  disagree?: boolean;
  /** The DECISION band: the |deviationPct| beyond which this row's test
   *  flags (z_crit·σ for robust-z, the flip count for Poisson/NB/binomial;
   *  never below the relative floor). "Normal range ±b %": a deviation
   *  inside it is never flagged, one outside it always is — see bandExact. */
  noiseBandPct?: number | null;
  /** The chosen baseline's backtest error (median |error| %) — how well the
   *  baseline predicts, not the flag threshold. */
  backtestErrorPct?: number | null;
  /** flagged ⟺ |deviationPct| > noiseBandPct held for this row; false only
   *  when the BH adjustment across slices withheld a flag the raw test gave. */
  bandExact?: boolean | null;
  runnerUpExpected?: number | null;
  runnerUpDeviationPct?: number | null;
  candidates?: Record<string, { expected: number; errorPct: number | null; points: number }>;
}

/** One flagged day inside a multi-day window's own band — either the
 *  strongest driver of a `spike` pattern, or a diluted spike surfaced on an
 *  otherwise not-flagged row (`hiddenSpikeDay`). */
export interface GateHiddenSpikeDay {
  date: string;
  z: number;
  deviationPct: number | null;
}

/** Which slice(s) explain a scope move on an ADDITIVE metric — see
 *  `concentrationNote` (anomaly_gate.py `_concentration_note`, 16-Sep-2026):
 *  a true Simpson's reversal is impossible for a sum, but the move can
 *  still be one or two slices carrying it while most slices went the other
 *  way. Present only on a scope row of an amount/count-kind metric. */
export interface GateConcentration {
  /** `dimension` is the ONE slice dimension the drivers were found on
   *  (store_id, category, …) — carried so a caller can resolve a display
   *  name the same way every other slice sentence in the gate does
   *  (sliceLabel). Null when the note was built without one to give. */
  drivers: { dimension: string | null; key: string; impactShare: number }[];
  oppositeCount: number;
  totalTested: number;
  /** The named drivers' combined |impact| ÷ the scope's own |impact| — ≥1
   *  by construction (that is the condition for the note to exist at all). */
  shareOfMove: number;
}

/** Mix (slice-mix shift) vs rate (each slice's own rate moved) for a RATIO
 *  scope row with slices — see `_mix_rate_note`, 16-Sep-2026. Exact bridge:
 *  mixEffectPct + rateEffectPct ≡ the scope's own weighted-rate move. Never
 *  present on an "average" (plain AVG-aggregation) metric — that kind has
 *  no denominator series the gate can read today (see the 16-Sep report). */
export interface GateMixShiftComponents {
  mixEffectPct: number;
  rateEffectPct: number;
}

export interface GateRow {
  level: "scope" | "slice" | "subslice";
  dimension?: string;
  dimensionSource?: SliceSource;
  dimensionOrigin?: SliceOrigin;
  dimensionReason?: string;
  key?: string;
  /** For a subslice: the parent slice it sits inside ("store_id=s3"). */
  parent?: string;
  observed: number | null;
  expected: number | null;
  deviationPct: number | null;
  test: string;
  statistic: number | null;
  pValue: number | null;
  pAdj: number | null;
  shareOfTotal: number | null;
  impact: number | null;
  unit: string;
  volume: GateVolume;
  flagged: boolean;
  direction: "up" | "down" | "flat" | null;
  baseline: GateBaseline;
  /** Rates: the counts behind the proportion. */
  numerator?: number;
  denominator?: number;
  shrunkRate?: number;
  /** Ratios: each side measured separately. */
  components?: { role: "numerator" | "denominator"; observed: number | null; expected: number | null; deviationPct: number | null; pValue: number | null; flagged: boolean }[];
  /** Spike vs sustained shift within THIS row's own window (16-Sep-2026,
   *  pattern_analysis in anomaly_gate.py): "spike" — one or two days carry
   *  most of the deviation; "shift" — most days (or ≥3 in a row) move the
   *  same way as the row's own direction; "mixed" — neither. Null for a
   *  1-day window or when there isn't enough backtest history to score a
   *  day. Advisory only — never changes `flagged`. */
  pattern?: "spike" | "shift" | "mixed" | null;
  /** How many days in the window individually crossed the gate's own
   *  anomaly threshold, either direction. */
  daysAnomalous?: number | null;
  /** The longest run of days moving the SAME way as the row's own
   *  direction — what "shift" actually measures. */
  consecutiveAnomalousDays?: number | null;
  /** The single day with the largest level deviation in the window. */
  driverDay?: string | null;
  /** That day's |deviation| ÷ the window's total |deviation|, in [0, 1]
   *  (can exceed 1 when other days partly offset it). */
  driverDayShare?: number | null;
  /** Present only when the row itself is NOT flagged but one day inside it
   *  crossed the threshold on its own — a move the window-level total
   *  diluted away. */
  hiddenSpikeDay?: GateHiddenSpikeDay | null;
  /** Scope row, additive kind only (amount/count) — see GateConcentration. */
  concentration?: GateConcentration | null;
  /** Scope row, ratio kind only — true when the slice MIX explains more of
   *  the move than each slice's own rate did (|mixEffectPct| ≥
   *  |rateEffectPct|). Null when there was no groups scan, or the move
   *  never cleared the metric's own floor. */
  mixShiftSuspected?: boolean | null;
  mixShiftComponents?: GateMixShiftComponents | null;
}

export interface GateEvidence {
  metric: string;
  displayName: string;
  profile: MetricProfile;
  window: { start: string; end: string; n: number } | null;
  scope: GateRow | null;
  rows: GateRow[];
  slices: ResolvedSlice[];
  /** Data-service reading of the declared seasonality. */
  seasonality?: { declared: string; weekdayStrength: number | null } | null;
  /** The declared calendar's occasions inside the question's window and the
   *  same-length comparison window — context the answer may cite, never a
   *  cause (no-cause-guard.ts). Absent when the table declares no calendar. */
  calendar?: { window: CalendarDay[]; comparison: CalendarDay[] } | null;
  /** ASK_GATE_REGIMES: present when the level shifted before the window. */
  regime?: GateRegime | null;
  /** "not-applicable" when the metric is a level or the series could not be read. */
  status: "ok" | "not-applicable" | "error";
  reason?: string;
  /** Round trips to the data service. */
  calls: number;
  ms: number;
}

export type GateVerdict = "not-an-anomaly" | "localized" | "anomaly" | "severe" | "not-applicable";

export interface GateTriage {
  verdict: GateVerdict;
  investigate: { dimension: string; key: string }[];
  reason: string;
  /** "llm" when the triage node decided, "rules" for the deterministic twin (fallback / Actions). */
  by: "llm" | "rules";
}

export interface GateRoute {
  route: "answer" | "rca";
  /** Why RCA runs (or doesn't): "verdict" | "deviation" | "dig-in" | "entity-comparison" | "gap-to-target" | "not-applicable" | "noise-band" | "strict". */
  reason: string;
  policy: GateRcaPolicy;
}

export interface GateOutcome {
  evidence: GateEvidence;
  triage: GateTriage;
  route: GateRoute;
  /** The v1-shaped view of the scope row, so every existing renderer keeps working. */
  anomalyCheck?: AnomalyCheck;
}

interface GateServiceRow {
  level?: string;
  key?: string;
  observed?: number | null;
  expected?: number | null;
  deviationPct?: number | null;
  test?: string;
  statistic?: number | null;
  pValue?: number | null;
  pAdj?: number | null;
  shareOfTotal?: number | null;
  impact?: number | null;
  volume?: GateVolume;
  flagged?: boolean;
  direction?: "up" | "down" | "flat" | null;
  baseline?: GateBaseline;
  numerator?: number;
  denominator?: number;
  shrunkRate?: number;
  components?: GateRow["components"];
  pattern?: "spike" | "shift" | "mixed" | null;
  daysAnomalous?: number | null;
  consecutiveAnomalousDays?: number | null;
  driverDay?: string | null;
  driverDayShare?: number | null;
  hiddenSpikeDay?: GateHiddenSpikeDay | null;
  concentration?: GateConcentration | null;
  mixShiftSuspected?: boolean | null;
  mixShiftComponents?: GateMixShiftComponents | null;
}

interface GateServiceResponse {
  status: "ok" | "NOT_APPLICABLE";
  reason?: string;
  window?: { start: string; end: string; n: number };
  scope?: GateServiceRow;
  rows?: GateServiceRow[];
  seasonality?: { declared: string; weekdayStrength: number | null };
  calendar?: { window: CalendarDay[]; comparison: CalendarDay[] };
  regime?: GateRegime | null;
  detail?: string;
}

const r2 = (v: number | null | undefined): number | null => (typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(4)) : null);

/** The band rule, checked on every row the answer may quote: flagged ⟺
 *  |deviationPct| > noiseBandPct. Null when the row carries no band, or the
 *  service already marked the band inexact (BH withheld the flag). */
export function bandInvariantHolds(row: Pick<GateRow, "flagged" | "deviationPct" | "volume" | "pValue" | "baseline">): boolean | null {
  const band = row.baseline?.noiseBandPct;
  if (band === null || band === undefined || row.deviationPct === null || row.volume !== "ok" || row.pValue === null) return null;
  if (row.baseline.bandExact === false) return null;
  return row.flagged === Math.abs(row.deviationPct) > band;
}

function toRow(r: GateServiceRow, unit: string, level: GateRow["level"], slice?: ResolvedSlice, parent?: string): GateRow {
  const row = toRowRaw(r, unit, level, slice, parent);
  if (bandInvariantHolds(row) === false) {
    logger.warn({ level, dimension: row.dimension, key: row.key, deviationPct: row.deviationPct, band: row.baseline.noiseBandPct, flagged: row.flagged }, "anomaly-gate: band rule violated — the reported band is not the decision band for this row");
  }
  return row;
}

function toRowRaw(r: GateServiceRow, unit: string, level: GateRow["level"], slice?: ResolvedSlice, parent?: string): GateRow {
  return {
    level,
    ...(slice ? { dimension: slice.dimension, dimensionSource: slice.source, ...(slice.origin ? { dimensionOrigin: slice.origin } : {}), ...(slice.reason ? { dimensionReason: slice.reason } : {}) } : {}),
    ...(r.key !== undefined ? { key: String(r.key) } : {}),
    ...(parent ? { parent } : {}),
    observed: r2(r.observed),
    expected: r2(r.expected),
    deviationPct: r2(r.deviationPct),
    test: r.test ?? "not-applicable",
    statistic: r2(r.statistic),
    pValue: typeof r.pValue === "number" ? r.pValue : null,
    pAdj: typeof r.pAdj === "number" ? r.pAdj : null,
    shareOfTotal: r2(r.shareOfTotal),
    impact: r2(r.impact),
    unit,
    volume: r.volume ?? "ok",
    flagged: Boolean(r.flagged),
    direction: r.direction ?? null,
    baseline: r.baseline ?? { chosen: null },
    ...(r.numerator !== undefined ? { numerator: r.numerator } : {}),
    ...(r.denominator !== undefined ? { denominator: r.denominator } : {}),
    ...(r.shrunkRate !== undefined ? { shrunkRate: r.shrunkRate } : {}),
    ...(r.components ? { components: r.components } : {}),
    pattern: r.pattern ?? null,
    daysAnomalous: r.daysAnomalous ?? null,
    consecutiveAnomalousDays: r.consecutiveAnomalousDays ?? null,
    driverDay: r.driverDay ?? null,
    driverDayShare: r2(r.driverDayShare),
    hiddenSpikeDay: r.hiddenSpikeDay ?? null,
    concentration: r.concentration ?? null,
    mixShiftSuspected: r.mixShiftSuspected ?? null,
    mixShiftComponents: r.mixShiftComponents ?? null,
  };
}

/** One POST /data/anomaly-gate — the spec resolved exactly as the executor would, plus any join the dimension needs. */
export async function callGateService(
  primary: MetricCall,
  profile: MetricProfile,
  dateRange: MetricDateRange,
  dimension: string[],
  extraFilters: MetricCall["filters"] = [],
  historyDays = FULL_HISTORY_DAYS,
  /** Hold this metric against a named baseline (the one another metric's backtest chose) where it can be computed. */
  preferBaseline?: string,
): Promise<GateServiceResponse> {
  const call: MetricCall = { ...primary, dimension, filters: [...(primary.filters ?? []), ...(extraFilters ?? [])], dateRange };
  const { joinSupplied, joins } = findJoinForCall(call);
  const spec = resolveSpec(call, joinSupplied);
  if ("error" in spec) return { status: "NOT_APPLICABLE", reason: spec.error };
  const body = {
    spec,
    filters: call.filters ?? [],
    dimension,
    dateRange,
    ...(joins.length > 1 ? { joins } : { join: joins[0] ?? null }),
    profile: {
      kind: profile.kind,
      seasonality: profile.seasonality,
      floorPct: profile.floorPct,
      minDenominator: profile.minDenominator,
      ...(profile.target !== undefined ? { target: profile.target } : {}),
      ...(profile.calendarExclusions ? { exclusions: profile.calendarExclusions } : {}),
      shareFloor: SHARE_FLOOR,
      backtestWindows: 8,
      ...(preferBaseline ? { preferBaseline } : {}),
    },
    historyDays,
    ...(ASK_GATE_REGIMES ? { regimes: true } : {}),
  };
  const bodyText = JSON.stringify(body);
  // Memo per (spec, filters, dimension, window, history) for a minute: the
  // same gate call recurs within a run (a follow-up on the same metric, the
  // Actions pass re-gating a candidate) and the data is immutable between
  // manifest versions. Keyed on the request body, so a different window or
  // filter is a different entry.
  const hit = gateMemo.get(bodyText);
  if (hit && Date.now() - hit.at < GATE_MEMO_TTL_MS) return hit.value;
  const t0 = Date.now();
  const r = await fetch(`${DATA_SVC}/data/anomaly-gate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: bodyText });
  const json = (await r.json()) as GateServiceResponse;
  const ms = Date.now() - t0;
  if (r.ok) {
    if (gateMemo.size > 200) gateMemo.clear();
    gateMemo.set(bodyText, { at: Date.now(), value: json });
  }
  if (ms > SLOW_SCOPE_MS) {
    // Name the call, not just the fact: a 70 s gate call on 14-Sep could
    // not be traced afterwards — the same spec answered in 0.3 s when
    // replayed without the plan's filters/joins.
    logger.warn({ ms, metric: `${primary.table}.${primary.metric}`, dimension, filters: call.filters, joins, historyDays, dateRange }, "anomaly-gate: slow data-service call");
  }
  if (!r.ok) return { status: "NOT_APPLICABLE", reason: String(json.detail ?? `HTTP ${r.status}`) };
  return json;
}

/** /data/dimension-profile: how one dimension has behaved for one metric lately. */
export interface DimensionProfileResponse {
  status: "ok" | "not-tested" | "unavailable";
  reason?: string;
  verdict?: "empty" | "single" | "identifier" | "dominant" | "begins" | "switch" | "informative" | "weak" | "unscored";
  populatedShare?: number | null;
  values?: number;
  topValue?: string | null;
  topShare?: number | null;
  populatedFrom?: string | null;
  topValueFrom?: string | null;
  since?: string;
  weeksScored?: number;
  typicalUnexpectedShare?: number | null;
}

/** One POST /data/dimension-profile for one candidate dimension — the spec and
 * join resolved as the executor would for a call grouped by it. Never throws. */
export async function callDimensionProfile(
  primary: MetricCall,
  profile: MetricProfile,
  dimension: string,
  dateRange: MetricDateRange,
  since?: string,
  scoreTo?: string,
): Promise<DimensionProfileResponse> {
  const none: DimensionProfileResponse = { status: "unavailable" };
  try {
    const call: MetricCall = { ...primary, dimension: [dimension], dateRange };
    const { joinSupplied, joins } = findJoinForCall(call);
    const spec = resolveSpec(call, joinSupplied);
    if ("error" in spec) return { ...none, reason: spec.error };
    const body = {
      spec,
      filters: call.filters ?? [],
      dimension,
      dateRange,
      ...(joins.length > 1 ? { joins } : { join: joins[0] ?? null }),
      profile: { kind: profile.kind },
      ...(since ? { since } : {}),
      ...(scoreTo ? { scoreTo } : {}),
    };
    const r = await fetch(`${DATA_SVC}/data/dimension-profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) return { ...none, reason: `HTTP ${r.status}` };
    return (await r.json()) as DimensionProfileResponse;
  } catch (err) {
    logger.warn({ err, metric: `${primary.table}.${primary.metric}`, dimension }, "dimension-profile: data-service call failed");
    return none;
  }
}

/** What POST /data/event-effect returns: a reading's fields, plus why nothing was measured. */
export type EventEffectResponse = Partial<Omit<EventReading, "asked" | "kind">> & { status: "ok" | "not-tested" | "no-data" | "unavailable"; kind?: EventReading["kind"] };

/** The event to measure, as the data service takes it: an occasion by name
 * (and year) or by its peak, something that began on a date, or a period. */
export type EventSpec =
  | { kind: "occasion"; name: string; year?: number; lastYear?: boolean; peak?: string; preDays?: number; postDays?: number }
  | { kind: "onset"; date?: string; day?: number; month?: number; year?: number; name?: string }
  | { kind: "window"; start: string; end: string; name?: string };

/** A registry metric the data service cannot read day by day, when its unit
 * says it is a sum over rows: money is an amount, a count-like unit a count.
 * Null for anything else (a rate, a pace, a forecast error): not measurable. */
export function summedKindOf(table: string, metric: string): "amount" | "count" | null {
  const def = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric);
  if (def?.spec.kind !== "registry") return null;
  const u = (def.unit ?? "").trim().toLowerCase();
  if (COUNT_UNITS.has(u)) return "count";
  return /^(?:inr|₹|rs\.?|rupees?|usd|\$|eur|€|gbp|£)$/.test(u) ? "amount" : null;
}

/** One POST /data/event-effect — the same resolved spec the gate sends, plus
 * the event. `daily` = the metric's own daily figures (kind and series), for
 * a metric the data service cannot read day by day. Never throws: a failure
 * is status "unavailable". */
export async function callEventEffect(
  primary: MetricCall,
  profile: MetricProfile,
  event: EventSpec,
  daily?: { kind: "amount" | "count"; series: Record<string, number> },
): Promise<EventEffectResponse> {
  const none: EventEffectResponse = { status: "unavailable", verdict: "cannot-tell" };
  try {
    const call: MetricCall = { ...primary, dimension: [], dateRange: undefined };
    const { joinSupplied, joins } = findJoinForCall(call);
    const spec = resolveSpec(call, joinSupplied);
    if ("error" in spec) return { ...none, reason: spec.error };
    const body = {
      spec,
      filters: call.filters ?? [],
      ...(joins.length > 1 ? { joins } : { join: joins[0] ?? null }),
      profile: { kind: daily?.kind ?? profile.kind, floorPct: profile.floorPct, ...(profile.calendarExclusions ? { exclusions: profile.calendarExclusions } : {}) },
      ...(daily ? { series: daily.series } : {}),
      event,
    };
    const r = await fetch(`${DATA_SVC}/data/event-effect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) return { ...none, reason: `HTTP ${r.status}` };
    return (await r.json()) as EventEffectResponse;
  } catch (err) {
    logger.warn({ err, metric: `${primary.table}.${primary.metric}` }, "event-effect: data-service call failed");
    return none;
  }
}

/** An occasion on the brand's calendar, as POST /data/events lists it. */
export interface CalendarEvent {
  kind: "occasion";
  name: string;
  code: string | null;
  peak: string;
  preDays: number;
  postDays: number;
  start: string;
  end: string;
  major: boolean;
}

/** The occasions whose run-up to post days touch [from, to]. Never throws: none on a failure. */
export async function callEventRegister(from: string, to: string): Promise<CalendarEvent[]> {
  try {
    const r = await fetch(`${DATA_SVC}/data/events`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from, to }) });
    if (!r.ok) return [];
    const body = (await r.json()) as { events?: CalendarEvent[] };
    return Array.isArray(body.events) ? body.events : [];
  } catch (err) {
    logger.warn({ err }, "events: data-service call failed");
    return [];
  }
}

/** One located level shift, as /data/change-points returns it. */
export interface LevelShift {
  start: string;
  end: string;
  ratio: number | null;
  f: number;
  levelBefore: number;
  levelAfter: number;
}

export interface ChangePointResponse {
  status: "ok" | "not-tested" | "insufficient-history" | "unavailable";
  reason?: string;
  shifts: LevelShift[];
  regimes: { start: string; end: string; days: number; mean: number }[];
  window?: { start: string; end: string };
}

/** One POST /data/change-points — the same resolved spec the gate sends, over
 * `lookbackDays` ending at the window's end. Never throws: a failure is
 * status "unavailable" and the investigation runs as if nothing was located. */
export async function callChangePointService(
  primary: MetricCall,
  profile: MetricProfile,
  dateRange: MetricDateRange,
  lookbackDays = 112,
): Promise<ChangePointResponse> {
  const none: ChangePointResponse = { status: "unavailable", shifts: [], regimes: [] };
  try {
    const call: MetricCall = { ...primary, dimension: [], dateRange };
    const { joinSupplied, joins } = findJoinForCall(call);
    const spec = resolveSpec(call, joinSupplied);
    if ("error" in spec) return { ...none, reason: spec.error };
    const body = {
      spec,
      filters: call.filters ?? [],
      dateRange,
      ...(joins.length > 1 ? { joins } : { join: joins[0] ?? null }),
      profile: { kind: profile.kind, ...(profile.calendarExclusions ? { exclusions: profile.calendarExclusions } : {}) },
      lookbackDays,
    };
    const r = await fetch(`${DATA_SVC}/data/change-points`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) return { ...none, reason: `HTTP ${r.status}` };
    return (await r.json()) as ChangePointResponse;
  } catch (err) {
    logger.warn({ err, metric: `${primary.table}.${primary.metric}` }, "change-points: data-service call failed");
    return none;
  }
}

/** Below this share of the scope's expected a slice VALUE is listed, not tested. */
export const SHARE_FLOOR = 0.05;
/** History the scope reads: enough for the `last_year` candidate (364 + 56). */
export const FULL_HISTORY_DAYS = 420;
/** History the slices fall back to when the scope call was slow: the 8
 * backtest windows plus the 56-day pool — every candidate but `last_year`.
 * A COUNT DISTINCT over a 3-million-row event table costs ~70 s per 420-day
 * call (14-Sep, web conversion); four slices at that price blow any client
 * timeout, and the slices' verdicts do not need the annual candidate. */
export const SHORT_HISTORY_DAYS = 140;
/** A scope call slower than this switches the slices to SHORT_HISTORY_DAYS and skips the sub-slice. */
export const SLOW_SCOPE_MS = 5_000;
const GATE_MEMO_TTL_MS = 60_000;
type GateMemo = Map<string, { at: number; value: GateServiceResponse }>;
const gateMemo: GateMemo = brandProxy((): GateMemo => new Map(), new Map() as GateMemo); // per brand (multi-brand)
/** Test hook. */
export function resetGateMemoForTests(): void {
  gateMemo.clear();
}

/**
 * The multi-level scan (§6): the scope, then one grouped call per resolved
 * dimension, then (when a slice was flagged and a second dimension exists)
 * one sub-slice call inside the top flagged slice. Never throws — an
 * unreadable metric yields status "not-applicable"/"error" and RCA runs as
 * before.
 */
export async function runGateV2(input: {
  primary: MetricCall;
  profile: MetricProfile;
  slices: ResolvedSlice[];
  dateRange: MetricDateRange;
  displayName?: string;
  /** A scope call already in flight (evaluateGate starts it before the LLM slice picks arrive). */
  scope?: Promise<GateServiceResponse>;
}): Promise<GateEvidence> {
  const t0 = Date.now();
  const metric = `${input.primary.table}.${input.primary.metric}`;
  const base: GateEvidence = {
    metric,
    displayName: input.displayName ?? metric,
    profile: input.profile,
    window: null,
    scope: null,
    rows: [],
    slices: input.slices,
    status: "ok",
    calls: 0,
    ms: 0,
  };
  if (input.profile.kind === "level") {
    return { ...base, status: "not-applicable", reason: `level metric (${input.profile.kindReason})`, ms: Date.now() - t0 };
  }
  try {
    const unit = input.profile.unit;
    // Scope + level-1 slices, one call each (grouped). Sequential on purpose:
    // the data service is one process (pandas/GIL — see the concurrency
    // ceiling note), parallel calls would only queue there.
    // History by data layer: an aggregate table (one row per entity-day) can
    // afford the 420 days the `last_year` candidate needs; a raw or
    // intermediate fact reads 140 days — the eight backtest windows plus the
    // 56-day pool — and gives up the annual candidate. Layer is a declared
    // property of every table (docs/features/data-layers.md), not a name.
    const layer = SEMANTIC_LAYER.tables[input.primary.table]?.layer;
    const scopeHistory = layer === "aggregate" || layer === undefined ? FULL_HISTORY_DAYS : SHORT_HISTORY_DAYS;
    const tScope = Date.now();
    const scopeRes = await (input.scope ?? callGateService(input.primary, input.profile, input.dateRange, [], [], scopeHistory));
    base.calls++;
    if (scopeRes.status !== "ok" || !scopeRes.scope) {
      return { ...base, status: "not-applicable", reason: scopeRes.reason ?? "no series", ms: Date.now() - t0 };
    }
    const slowScope = Date.now() - tScope > SLOW_SCOPE_MS;
    const sliceHistory = slowScope ? SHORT_HISTORY_DAYS : scopeHistory;
    if (slowScope) logger.info({ metric, scopeMs: Date.now() - tScope }, "anomaly-gate: slow scope call — slices read the short history, no sub-slice");
    base.window = scopeRes.window ?? null;
    base.scope = toRow(scopeRes.scope, unit, "scope");
    base.seasonality = scopeRes.seasonality ?? null;
    base.calendar = scopeRes.calendar ?? null;
    if (scopeRes.regime) base.regime = scopeRes.regime;
    for (const slice of input.slices) {
      const res = await callGateService(input.primary, input.profile, input.dateRange, [slice.dimension], [], sliceHistory);
      base.calls++;
      if (res.status !== "ok") {
        logger.info({ metric, dimension: slice.dimension, reason: res.reason }, "anomaly-gate: slice dimension not scannable — skipped");
        continue;
      }
      for (const r of res.rows ?? []) base.rows.push(toRow(r, unit, "slice", slice));
      // The dedicated scope call above (dimension: []) never carries slice
      // data, so anomaly_gate.py's own concentration / mix-vs-rate note is
      // always null on IT — but THIS call fetched scope and this
      // dimension's groups together (run_gate always fetches both when a
      // dimension is given), so its own scope response carries the real
      // note, dimension-tagged. First dimension to produce one wins — the
      // slices are already priority-ordered (question > declared > llm >
      // priors), and only additive/ratio kinds ever populate either field
      // (mutually exclusive by construction in anomaly_gate.py).
      if (base.scope && res.scope) {
        if (base.scope.concentration == null && res.scope.concentration) base.scope.concentration = res.scope.concentration;
        if (base.scope.mixShiftSuspected == null && res.scope.mixShiftSuspected != null) {
          base.scope.mixShiftSuspected = res.scope.mixShiftSuspected;
          base.scope.mixShiftComponents = res.scope.mixShiftComponents ?? null;
        }
      }
    }
    // Sub-slice: inside the top flagged slice, along the next dimension.
    const flagged = base.rows.filter((r) => r.level === "slice" && r.flagged).sort((a, z) => Math.abs(z.impact ?? 0) - Math.abs(a.impact ?? 0));
    const top = flagged[0];
    const other = top ? input.slices.find((s) => s.dimension !== top.dimension) : undefined;
    if (top && other && top.key !== undefined && top.dimension && !slowScope) {
      const res = await callGateService(input.primary, input.profile, input.dateRange, [other.dimension], [{ column: top.dimension, op: "eq", value: top.key }]);
      base.calls++;
      if (res.status === "ok") {
        for (const r of res.rows ?? []) base.rows.push(toRow(r, unit, "subslice", other, `${top.dimension}=${top.key}`));
      }
    }
    base.rows.sort((a, z) => Math.abs(z.impact ?? 0) - Math.abs(a.impact ?? 0));
    return { ...base, ms: Date.now() - t0 };
  } catch (err) {
    logger.warn({ err, metric }, "anomaly-gate: v2 gate failed — RCA runs without it");
    return { ...base, status: "error", reason: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 };
  }
}

/** The v1-shaped view of the scope row (observed / expected / deviation /
 * isAnomalous) so investigationBlock, the actions renderer and the eval
 * judge keep reading one field. `typicalDeviationPct` carries the chosen
 * baseline's backtest error — the same role v1's trimmed spread played. */
export function anomalyCheckFromEvidence(ev: GateEvidence, verdict: GateVerdict): AnomalyCheck | undefined {
  const s = ev.scope;
  if (!s || s.observed === null || s.expected === null) return undefined;
  const alt = s.baseline.runnerUpExpected;
  const shift = alt !== null && alt !== undefined && s.expected !== 0 ? ((alt - s.expected) / s.expected) * 100 : null;
  // The same sentence(s) gateBlock() tells the answer prompt, so a v1-shaped
  // consumer (rca-engine's premise-check narration) doesn't have to re-derive
  // pattern/concentration/mix-vs-rate from the raw row itself.
  const patternNote = [patternNarration(s), hiddenSpikeNarration(s), concentrationNarration(s.concentration), mixShiftNarration(s)].filter((x): x is string => x !== null).join(" ");
  return {
    observed: Number(s.observed.toFixed(2)),
    expected: Number(s.expected.toFixed(2)),
    deviationPct: Number((s.deviationPct ?? 0).toFixed(1)),
    typicalDeviationPct: Number((s.baseline.noiseBandPct ?? 0).toFixed(1)),
    isAnomalous: verdict !== "not-an-anomaly" && verdict !== "not-applicable",
    ...(unjudged(s) ? { untested: true } : {}),
    ...(s.baseline.disagree && alt !== null && alt !== undefined && shift !== null
      ? { expectedIncludingFestivals: Number(alt.toFixed(2)), festivalBaselineShiftPct: Number(shift.toFixed(1)) }
      : {}),
    ...(patternNote ? { patternNote } : {}),
  };
}

// ── v2: triage (rules) ────────────────────────────────────────────────────────

const fmt = (v: number | null | undefined, unit?: string): string => {
  if (v === null || v === undefined) return "—";
  const abs = Math.abs(v);
  const s = abs >= 1e7 ? `${(v / 1e7).toFixed(2)}Cr` : abs >= 1e5 ? `${(v / 1e5).toFixed(1)}L` : abs >= 1000 ? `${Math.round(v).toLocaleString("en-IN")}` : abs < 1 && abs > 0 ? v.toFixed(3) : `${Math.round(v * 100) / 100}`;
  return unit === "INR" || unit === "₹" ? `₹${s}` : s;
};

/** The scope row carries no test result (insufficient volume or no p-value —
 *  data-service evaluate_row: robust_z returned None, or no baseline could be
 *  chosen). Its `flagged: false` means "not tested", never "normal". */
export function unjudged(s: Pick<GateRow, "volume" | "pValue">): boolean {
  return s.volume !== "ok" || s.pValue === null || s.pValue === undefined;
}

/** Deterministic triage — the fallback for the LLM node and the whole story
 * for the Actions background pass. Rules in the spec §7. */
export function triageByRules(ev: GateEvidence): GateTriage {
  if (ev.status !== "ok" || !ev.scope || ev.scope.test === "not-applicable") {
    return { verdict: "not-applicable", investigate: [], reason: ev.reason ?? "no movement test applies to this metric", by: "rules" };
  }
  // A scope the test could not judge (too little history: no p-value, no
  // band) is NOT "within its normal range". Until 24-Nov-2026 it fell
  // through to "not-an-anomaly" because flagged is false by default, and a
  // Batman SKU at −74.4% vs expected went out as "normal, usual swing ±0.0%".
  if (unjudged(ev.scope)) {
    return { verdict: "not-applicable", investigate: [], reason: `${ev.displayName}: too little history to set a normal range, so the move was not tested`, by: "rules" };
  }
  const s = ev.scope;
  const floor = ev.profile.floorPct;
  const noise = s.baseline.noiseBandPct ?? floor;
  const dev = s.deviationPct ?? 0;
  const unit = ev.profile.unit;
  const scopeLine = `${ev.displayName} ${fmt(s.observed, unit)} vs expected ${fmt(s.expected, unit)} (${dev > 0 ? "+" : ""}${dev.toFixed(1)}%, ${s.baseline.chosen ?? "no"} baseline, noise band ±${noise.toFixed(1)}%)`;
  const flaggedSlices = ev.rows.filter((r) => r.level === "slice" && r.flagged && r.volume === "ok");
  const pick = flaggedSlices.slice(0, 3).map((r) => ({ dimension: r.dimension!, key: r.key! }));
  if (s.flagged) {
    const z = s.test === "robust-z" ? Math.abs(s.statistic ?? 0) : 0;
    const severe = z >= 5 || Math.abs(dev) >= 3 * Math.max(floor, noise);
    const slicesNote = pick.length ? `; concentrated in ${pick.map((p) => `${p.dimension}=${p.key}`).join(", ")}` : "";
    return { verdict: severe ? "severe" : "anomaly", investigate: pick, reason: `${scopeLine}${slicesNote}`, by: "rules" };
  }
  const material = flaggedSlices.filter((r) => {
    // A per-period statistic (an average, a ratio) has no share of a total:
    // a slice is material when it moved well beyond the noise floor on its
    // own (twice the floor — a store's basket at −5 % on a ±1 % band is
    // significant but not a story; at −10 % it is).
    if (!ev.profile.additive) return Math.abs(r.deviationPct ?? 0) >= 2 * floor;
    return s.expected ? Math.abs(r.impact ?? 0) >= 0.1 * Math.abs(s.expected) : true;
  });
  if (material.length) {
    return {
      verdict: "localized",
      investigate: material.slice(0, 3).map((r) => ({ dimension: r.dimension!, key: r.key! })),
      reason: `${scopeLine} — within range at the scope, but ${material
        .slice(0, 3)
        .map((r) => `${r.dimension}=${r.key} ${fmt(r.observed, unit)} vs ${fmt(r.expected, unit)} (${(r.deviationPct ?? 0) > 0 ? "+" : ""}${(r.deviationPct ?? 0).toFixed(1)}%)`)
        .join(", ")} moved on its own`,
      by: "rules",
    };
  }
  return { verdict: "not-an-anomaly", investigate: [], reason: `${scopeLine}${flaggedSlices.length ? `; ${flaggedSlices.length} small slice(s) flagged but negligible in impact` : ""}`, by: "rules" };
}

// ── v2: routing ───────────────────────────────────────────────────────────────

/**
 * Always-RCA overrides (§8), detected deterministically in code — the same
 * posture as parseSkillSaveAsk, never model judgment. The gate still runs
 * and its verdict goes into the evidence; these just stop it from blocking.
 */
export function alwaysInvestigate(question: string, def?: MetricDef, plan?: { metricCalls: MetricCall[] }): { dig: boolean; reason: string } {
  const q = question.trim();
  const DIG =
    /\b(?:dig\s+(?:in|deeper|into)|investigate|break\s+(?:it\s+|this\s+)?down|drill\s+(?:in|down)|look\s+into|go\s+deeper)\b[^.?!]*\b(?:anyway|regardless|still|nonetheless|even\s+so|all\s+the\s+same)\b|\b(?:anyway|regardless)\b[^.?!]*\b(?:dig|investigate|break\s+(?:it|this)\s+down|look\s+into|drill|go\s+deeper)\b|\bdig\s+(?:in|deeper)\b/i;
  if (DIG.test(q)) return { dig: true, reason: "dig-in" };
  // The effect of a named occasion, or of something that began on a date the
  // question gives: the event is measured whether or not the window is anomalous.
  if (ASK_RCA_EVENTS && eventInQuestion(q)) return { dig: true, reason: "event" };
  const COMPARE = /\bwhy\b[^.?!]*\b(?:ahead\s+of|behind|better\s+than|worse\s+than|outperform\w*|underperform\w*|higher\s+than|lower\s+than|beat(?:ing|s)?|trail(?:ing|s)?|compared\s+(?:to|with)|vs\.?|versus)\b/i;
  const pairedEntities = (() => {
    const calls = plan?.metricCalls ?? [];
    const byCol = new Map<string, Set<string>>();
    for (const c of calls) {
      if (c.dateRange?.offsetDays || c.dateRange?.offsetPeriods || c.dateRange?.offsetMonths) return false;
      for (const f of c.filters ?? []) {
        if (f.op !== "eq") continue;
        const set = byCol.get(f.column) ?? new Set<string>();
        set.add(String(f.value));
        byCol.set(f.column, set);
      }
    }
    return [...byCol.values()].some((s) => s.size >= 2);
  })();
  if (COMPARE.test(q) && (pairedEntities || /\b(?:ahead\s+of|behind|better\s+than|worse\s+than|outperform\w*|underperform\w*)\b/i.test(q))) {
    return { dig: true, reason: "entity-comparison" };
  }
  if (/\btargets?\b/i.test(q) && hasDeclaredTarget(def)) return { dig: true, reason: "gap-to-target" };
  return { dig: false, reason: "" };
}

/** The route after triage under the policy (§8). */
export function routeGate(triage: GateTriage, ev: GateEvidence, opts: { policy?: GateRcaPolicy; override?: { dig: boolean; reason: string } } = {}): GateRoute {
  const policy = opts.policy ?? ASK_GATE_RCA_POLICY;
  if (opts.override?.dig) return { route: "rca", reason: opts.override.reason, policy };
  if (triage.verdict === "not-applicable") return { route: "rca", reason: "not-applicable", policy };
  // The LLM triage may still say "not-an-anomaly" on an untested scope:
  // an untested move is investigated, never answered as normal.
  if (ev.scope && unjudged(ev.scope)) return { route: "rca", reason: "not-applicable", policy };
  if (triage.verdict !== "not-an-anomaly") return { route: "rca", reason: "verdict", policy };
  if (policy === "strict") return { route: "answer", reason: "strict", policy };
  const s = ev.scope;
  const dev = Math.abs(s?.deviationPct ?? 0);
  const band = Math.max(s?.baseline.noiseBandPct ?? 0, ev.profile.floorPct);
  if (!s || s.volume !== "ok" || dev <= band) return { route: "answer", reason: "noise-band", policy };
  return { route: "rca", reason: "deviation", policy };
}

// ── v2: one call does the whole gate (rules triage) ───────────────────────────

/**
 * Profile → pool → slices → evidence → rules triage → route, for one primary
 * call. Pure apart from the data-service calls: priors and the LLM's picks
 * arrive as inputs, so the graph node (which adds the two LLM calls) and the
 * Actions pass (which adds nothing) share it. Returns null when the metric is
 * unknown to the semantic layer.
 */
export async function evaluateGate(input: {
  question: string;
  primary: MetricCall;
  picks?: { dimension: string; reason?: string }[] | Promise<{ dimension: string; reason?: string }[]>;
  priors?: string[];
  policy?: GateRcaPolicy;
  override?: { dig: boolean; reason: string };
  /** The day the question named (plan.namedDay) — the window to judge, whatever the primary call's own range. */
  namedDay?: string | null;
}): Promise<GateOutcome | null> {
  const table = SEMANTIC_LAYER.tables[input.primary.table];
  const def = table?.metrics.find((m) => m.name === input.primary.metric);
  const profile = profileMetric(input.primary.table, input.primary.metric ?? "");
  if (!table || !def || !profile) return null;
  const pool = candidateSliceDimensions(input.primary.table, def.name, input.question);
  const dateRange = currentWindow(input.primary, input.namedDay);
  // The scope call does not need the slice picks — start it now, so the
  // LLM's ranking (graph.ts) and the data service overlap instead of
  // queueing (15-Sep: anomalyGate median 5.2 s → the max of the two).
  const layer = table.layer;
  const scopeHistory = layer === "aggregate" || layer === undefined ? FULL_HISTORY_DAYS : SHORT_HISTORY_DAYS;
  const scope = profile.kind === "level" ? undefined : callGateService(input.primary, profile, dateRange, [], [], scopeHistory);
  const picks = (await input.picks) ?? [];
  const slices = resolveSliceDimensions({
    question: input.question,
    primary: input.primary,
    profile,
    pool,
    picks,
    priors: input.priors ?? [],
  });
  const evidence = await runGateV2({
    primary: input.primary,
    profile,
    slices,
    dateRange,
    displayName: def.displayName,
    ...(scope ? { scope } : {}),
  });
  const triage = triageByRules(evidence);
  const route = routeGate(triage, evidence, { policy: input.policy, override: input.override });
  const anomalyCheck = anomalyCheckFromEvidence(evidence, triage.verdict);
  return { evidence, triage, route, ...(anomalyCheck ? { anomalyCheck } : {}) };
}

/**
 * Whether the LLM triage has anything to judge (§7). The rules verdict is
 * final when the evidence is unambiguous — no slice flagged, the scope
 * either plainly beyond or plainly inside its band with the runner-up in
 * agreement. The call is spent only where judgment matters: a flagged
 * slice (promote or ignore?), a baseline disagreement, or a scope
 * deviation within a factor of two of its noise band. Measured 15-Sep:
 * skipping it saves ~4 s and ~0.1 ¢ on the plain cases.
 */
export function needsLlmTriage(o: GateOutcome): boolean {
  const ev = o.evidence;
  const s = ev.scope;
  if (ev.status !== "ok" || !s) return false;
  if (ev.rows.some((r) => r.flagged || r.volume === "insufficient")) return true;
  if (s.baseline.disagree) return true;
  if (s.volume !== "ok") return false;
  const band = Math.max(s.baseline.noiseBandPct ?? 0, ev.profile.floorPct);
  const dev = Math.abs(s.deviationPct ?? 0);
  return dev >= band / 2 && dev <= band * 2;
}

/** Re-route an outcome after the LLM triage replaced the rules verdict. */
export function withTriage(outcome: GateOutcome, triage: GateTriage, opts: { policy?: GateRcaPolicy; override?: { dig: boolean; reason: string } } = {}): GateOutcome {
  const route = routeGate(triage, outcome.evidence, opts);
  const anomalyCheck = anomalyCheckFromEvidence(outcome.evidence, triage.verdict);
  return { evidence: outcome.evidence, triage, route, ...(anomalyCheck ? { anomalyCheck } : {}) };
}

// ── v2: the prompt block ──────────────────────────────────────────────────────

const pct = (v: number | null | undefined): string => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);
const pv = (v: number | null | undefined): string => (v === null || v === undefined ? "—" : v < 1e-4 ? v.toExponential(1) : v.toFixed(3));

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Tue 9 Sep" for an ISO date — the owner-readable form the pattern/hidden-
 *  spike sentences cite a day by, never the bare ISO string. */
function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${WEEKDAY_ABBR[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH_ABBR[d.getUTCMonth()]}`;
}

/**
 * Plain-English sentence for a row's day-level pattern (16-Sep-2026): "one
 * day carried it" vs "a sustained shift" vs "a genuine mix, no single
 * story". No statistics jargon — no z, no MAD, no "band". Null when the row
 * carries no pattern (a 1-day window, or not enough history to score one).
 */
export function patternNarration(row: Pick<GateRow, "pattern" | "driverDay" | "driverDayShare" | "consecutiveAnomalousDays" | "direction">): string | null {
  const noun = row.direction === "down" ? "drop" : row.direction === "up" ? "rise" : "move";
  if (row.pattern === "spike" && row.driverDay) {
    const share = row.driverDayShare !== null && row.driverDayShare !== undefined ? ` — about ${Math.round(Math.min(1, row.driverDayShare) * 100)}% of it` : "";
    return `One day — ${shortDate(row.driverDay)} — accounts for most of the ${noun}${share}.`;
  }
  if (row.pattern === "shift") {
    const n = row.consecutiveAnomalousDays;
    const days = n !== null && n !== undefined && n > 0 ? `${n} day${n === 1 ? "" : "s"} in a row` : "most of the window";
    const verb = row.direction === "down" ? "Down" : row.direction === "up" ? "Up" : "Moved";
    return `${verb} on ${days} — a sustained shift, not a one-off.`;
  }
  if (row.pattern === "mixed") {
    return "A mix of up and down days inside the window — no single day and no sustained run explains it.";
  }
  return null;
}

/** The diluted-spike sentence for a row that is NOT flagged overall but
 *  carries one day that crossed the threshold on its own. */
export function hiddenSpikeNarration(row: Pick<GateRow, "hiddenSpikeDay">): string | null {
  const h = row.hiddenSpikeDay;
  if (!h) return null;
  const move = h.deviationPct !== null && h.deviationPct !== undefined ? pct(h.deviationPct) : "a sharp move";
  return `Within its normal range overall, but ${shortDate(h.date)} alone moved ${move} — the window average diluted it away.`;
}

/** The concentration sentence (additive scope only): one or two slices
 *  carried the whole move while most slices went the other way. */
export function concentrationNarration(note: GateConcentration | null | undefined): string | null {
  if (!note) return null;
  // The same (dimension, key) → name resolution every other slice sentence
  // in the gate uses (sliceLabel: store_id → the store's name, storeNameById;
  // anything else reads as its raw value) — a store_id driver reads as
  // "Koramangala", never the bare "s3".
  const names = note.drivers.map((d) => sliceLabel(d.dimension ?? undefined, d.key) || d.key).join(" and ");
  const subject = note.drivers.length > 1 ? `${names} carried it` : `${names} carried it alone`;
  return `${subject}; ${note.oppositeCount} of ${note.totalTested} slices moved the other way.`;
}

/** The mix-vs-rate sentence (ratio scope only): did the average move
 *  because the slice MIX shifted, or because slices' own rates changed? */
export function mixShiftNarration(row: Pick<GateRow, "mixShiftSuspected" | "mixShiftComponents">): string | null {
  if (row.mixShiftSuspected === null || row.mixShiftSuspected === undefined || !row.mixShiftComponents) return null;
  const { mixEffectPct, rateEffectPct } = row.mixShiftComponents;
  return row.mixShiftSuspected
    ? `This moved mostly because WHICH slices sold shifted, not because any slice's own rate changed (mix ${pct(mixEffectPct)} vs rate ${pct(rateEffectPct)}).`
    : `This moved because slices' own rates changed, not because the mix of slices shifted (rate ${pct(rateEffectPct)} vs mix ${pct(mixEffectPct)}).`;
}

/** The evidence, rendered for the answer prompt (and the triage prompt). */
export function gateBlock(o: GateOutcome, opts: { maxRows?: number } = {}): string {
  const ev = o.evidence;
  const unit = ev.profile.unit;
  const lines: string[] = [];
  lines.push(`ANOMALY GATE (v2) — verdict: ${o.triage.verdict.toUpperCase()} (${o.triage.by === "llm" ? "triage" : "rules"}) · route: ${o.route.route} (${o.route.reason}, policy ${o.route.policy})`);
  lines.push(`Metric: ${ev.displayName} (${ev.metric}) · kind: ${ev.profile.kind} (${ev.profile.kindSource}: ${ev.profile.kindReason}) · seasonality ${ev.profile.seasonality}${ev.seasonality?.weekdayStrength !== null && ev.seasonality?.weekdayStrength !== undefined ? ` (weekday strength in the data ${ev.seasonality.weekdayStrength.toFixed(2)})` : ""}`);
  if (ev.window) lines.push(`Window: ${ev.window.start === ev.window.end ? ev.window.start : `${ev.window.start} → ${ev.window.end}`} (${ev.window.n} day${ev.window.n === 1 ? "" : "s"})`);
  if (ev.status !== "ok") {
    lines.push(`Gate did not apply: ${ev.reason ?? ev.status}. RCA ran directly.`);
    return lines.join("\n");
  }
  const s = ev.scope!;
  lines.push(
    `Scope: observed ${fmt(s.observed, unit)} vs expected ${fmt(s.expected, unit)} (${pct(s.deviationPct)}) · test ${s.test}${s.statistic !== null ? ` stat ${s.statistic}` : ""} p ${pv(s.pValue)} · ${s.volume === "ok" ? (s.flagged ? "FLAGGED" : "within range") : s.volume === "insufficient" ? "INSUFFICIENT VOLUME — not judgeable" : s.volume}${s.numerator !== undefined ? ` · ${s.numerator} of ${s.denominator}` : ""}`,
  );
  const patternLine = patternNarration(s);
  if (patternLine) lines.push(`Pattern: ${patternLine}`);
  const hiddenSpikeLine = hiddenSpikeNarration(s);
  if (hiddenSpikeLine) lines.push(`Diluted spike: ${hiddenSpikeLine}`);
  const b = s.baseline;
  lines.push(
    `Baseline: ${b.chosen ?? "none"} chosen by backtest (backtest error ${b.backtestErrorPct !== null && b.backtestErrorPct !== undefined ? `${b.backtestErrorPct.toFixed(1)}%` : "—"}; normal range ±${b.noiseBandPct !== null && b.noiseBandPct !== undefined ? `${b.noiseBandPct.toFixed(1)}%` : "—"} = the deviation beyond which this test flags${b.bandExact === false ? ", inexact for this row after the multiple-testing adjustment" : ""})${b.runnerUp ? `; runner-up ${b.runnerUp} would expect ${fmt(b.runnerUpExpected, unit)} (${pct(b.runnerUpDeviationPct)})${b.disagree ? " — DISAGREES: cite both figures, never hide the gap" : ""}` : ""}`,
  );
  if (b.candidates) {
    lines.push(`  candidates: ${Object.entries(b.candidates).map(([k, c]) => `${k} ${fmt(c.expected, unit)}${c.errorPct !== null ? ` (err ${c.errorPct.toFixed(1)}%)` : ""}`).join(" · ")}`);
  }
  if (ev.regime) {
    const r = ev.regime;
    const lvl = (v: number): string => (Math.abs(v) >= 100 ? String(Math.round(v)) : v.toFixed(1));
    const when = r.shiftStart === r.start ? `on ${r.start}` : `between ${r.shiftStart} and ${r.start}`;
    lines.push(
      r.applied
        ? `Regime: this metric's level changed ${when} (about ${lvl(r.levelBefore)} → ${lvl(r.levelAfter)} a day). "Expected" and the normal range above are measured ONLY on the ${r.days} days since — the level before the change is not part of what is normal now. Say "against the level since ${r.start}" when you cite them.`
        : `Regime: this metric's level changed ${when} (about ${lvl(r.levelBefore)} → ${lvl(r.levelAfter)} a day), only ${r.days} day${r.days === 1 ? "" : "s"} before this window — too recent to be the new normal${r.needsDays ? ` (it takes ${r.needsDays} days at the new level for a window this long)` : ""}. "Expected" above still reflects the level BEFORE the change, so this window will read as far from it: say the level changed on that date, and that it is too soon to say what is normal at the new level.`,
    );
  }
  const concentrationLine = concentrationNarration(s.concentration);
  if (concentrationLine) lines.push(`Concentration: ${concentrationLine}`);
  const mixShiftLine = mixShiftNarration(s);
  if (mixShiftLine) lines.push(`Mix vs rate: ${mixShiftLine}`);
  if (ev.calendar) {
    const cal = (days: CalendarDay[]): string => (days.length ? days.map((d) => `${d.date} ${d.label ?? d.phase} (${d.phase})`).join(", ") : "no declared occasion");
    lines.push(`Calendar (declared occasions — context you may state as fact; NEVER the cause of this window's move): this window — ${cal(ev.calendar.window)}; comparison window — ${cal(ev.calendar.comparison)}`);
  }
  if (s.components?.length) {
    lines.push(`  ratio sides: ${s.components.map((c) => `${c.role} ${fmt(c.observed)} vs ${fmt(c.expected)} (${pct(c.deviationPct)}${c.flagged ? ", flagged" : ""})`).join(" · ")}`);
  }
  if (ev.slices.length) {
    lines.push(`Slices checked: ${ev.slices.map((sl) => `${sl.dimension} [${sl.source}${sl.origin && sl.source === "llm" ? `/${sl.origin}` : ""}${sl.reason ? `: ${sl.reason}` : ""}]`).join("; ")}`);
  }
  const rows = ev.rows.slice(0, opts.maxRows ?? 24);
  if (rows.length) {
    lines.push(`Evidence rows (share = of the scope's expected; impact in ${unit}; p adjusted across slices, Benjamini–Hochberg):`);
    for (const r of rows) {
      const tag = r.volume === "ok" ? (r.flagged ? "FLAG" : "ok") : r.volume === "insufficient" ? "insufficient volume" : "below share floor";
      lines.push(
        `  - ${r.level === "subslice" ? `[${r.parent}] ` : ""}${r.dimension}=${r.key}: ${fmt(r.observed, unit)} vs ${fmt(r.expected, unit)} (${pct(r.deviationPct)}) share ${r.shareOfTotal !== null ? `${(r.shareOfTotal * 100).toFixed(0)}%` : "—"} impact ${fmt(r.impact, unit)} ${r.test} p ${pv(r.pValue)}${r.pAdj !== null ? ` q ${pv(r.pAdj)}` : ""} · ${tag}${r.numerator !== undefined ? ` (${r.numerator} of ${r.denominator})` : ""}`,
      );
    }
  }
  lines.push(`Triage reason: ${o.triage.reason}`);
  if (o.triage.investigate.length) lines.push(`Start the investigation at: ${o.triage.investigate.map((i) => `${i.dimension}=${i.key}`).join(", ")}`);
  if (o.triage.verdict === "localized") {
    const slices = localizedSlices(o);
    lines.push(
      `LOCALIZED CONTRACT (checked in code — a draft that misses it is rewritten once, then corrected): the first sentence says, in plain words, that ${ev.displayName}${windowText(ev)} was within its normal range, with the observed and expected figures above (no "noise band", no statistics terms). Then name EVERY flagged slice by name with its figures: ${slices.length ? slices.map((sl) => describeSlice(sl, unit, ev.profile.minDenominator)).join("; ") : "none"}. Never describe the total as a crash, spike or network-wide move — the anomaly is in the named slices only. A slice marked thin carries its caveat verbatim.${isThinScope(o) ? ` The total itself is thin (${scopeDenominator(o)} in the denominator, under the ${2 * ev.profile.minDenominator} needed for a confident read) — say so, and narrate it with no confident cause.` : ""}`,
    );
  }
  return lines.join("\n");
}

// ── v2: the localized contract and the evidence-built answer ──────────────────
//
// Judged 15-Sep: a localized verdict (total within range, three stores flagged)
// was narrated as a network-wide crash that never named the stores; a second
// question shipped the blanket "I could not put together an answer" over a full
// evidence table. Both are code-checkable — the evidence carries the total's
// verdict and every flagged slice — so the contract is enforced here, not
// hoped for.

/** A flagged slice the answer must name, with the label a reader would use. */
export interface LocalizedSlice {
  dimension: string;
  key: string;
  label: string;
  observed: number | null;
  expected: number | null;
  deviationPct: number | null;
  /** A rate/ratio slice whose denominator sits under the metric's floor — the
   *  answer may name it only with a caveat (gate-07: 2 of 3 attempts). */
  thin: boolean;
  denominator: number | null;
}

/** store_id → the store's name (stores.ts, loaded at startup); other dimensions read as their value. */
export function sliceLabel(dimension: string | undefined, key: string | undefined): string {
  if (!key) return "";
  if (dimension === "store_id") return storeNameById.get(key) ?? key;
  return key;
}

function sliceDenominator(r: GateRow): number | null {
  if (typeof r.denominator === "number") return r.denominator;
  const d = r.components?.find((c) => c.role === "denominator");
  return d && typeof d.observed === "number" ? d.observed : null;
}

/** True when a rate/ratio slice's denominator sits below the metric's floor. */
export function isThinSlice(r: GateRow, profile: MetricProfile): boolean {
  if (profile.kind !== "rate" && profile.kind !== "ratio") return false;
  const n = sliceDenominator(r);
  return n !== null && n < profile.minDenominator;
}

/** The scope's own denominator for a rate/ratio metric (its count, or the ratio's denominator side); null otherwise. */
export function scopeDenominator(o: GateOutcome): number | null {
  const s = o.evidence?.scope;
  if (!s) return null;
  const kind = o.evidence.profile?.kind;
  if (kind !== "rate" && kind !== "ratio") return null;
  return sliceDenominator(s);
}

/** The scope is judgeable but not confidently: its denominator sits under
 *  twice the metric's floor (gate-07: 30 CCAvenue attempts against a floor
 *  of 30 — a normal verdict, but not one to narrate with confidence). */
export function isThinScope(o: GateOutcome): boolean {
  const n = scopeDenominator(o);
  return n !== null && n < 2 * (o.evidence.profile?.minDenominator ?? 30);
}

function thinScopeSuffix(o: GateOutcome): string {
  if (!isThinScope(o)) return "";
  return ` (on only ${scopeDenominator(o)} cases, under the ${2 * o.evidence.profile.minDenominator} needed to be sure)`;
}

/** The sentence a reader needs when the guard has stripped everything that
 *  said the move was normal (gate-05, final pass): the total against
 *  expected, the normal range, the verdict. Null without a scope row. */
export function normalVerdictLine(o: GateOutcome): string | null {
  const ev = o.evidence;
  const s = ev?.scope;
  if (!s || ev.status !== "ok") return null;
  const unit = ev.profile.unit;
  const band = s.baseline.noiseBandPct;
  return `${ev.displayName}${windowText(ev)} was ${fmt(s.observed, unit)} against ${fmt(s.expected, unit)} expected, which is within its normal range${band !== null && band !== undefined ? ` (up to ±${band.toFixed(1)}% is normal for it)` : ""}${thinScopeSuffix(o)}.`;
}

/** The scope's thin-data caveat as a sentence of its own, for an answer that carries none. */
export function thinScopeCaveat(o: GateOutcome): string | null {
  if (!isThinScope(o)) return null;
  return `Note that the overall figure itself rests on ${scopeDenominator(o)} in the denominator — under the ${2 * o.evidence.profile.minDenominator} needed for a confident read — so treat the total with caution.`;
}

/** The flagged slices (volume ok, largest impact first) a localized verdict is about. */
export function localizedSlices(o: GateOutcome): LocalizedSlice[] {
  const ev = o.evidence;
  const rows = ev.rows.filter((r) => r.level === "slice" && r.flagged && r.volume === "ok" && r.key);
  rows.sort((a, b) => Math.abs(b.impact ?? 0) - Math.abs(a.impact ?? 0));
  return rows.map((r) => ({
    dimension: r.dimension ?? "",
    key: r.key!,
    label: sliceLabel(r.dimension, r.key),
    observed: r.observed,
    expected: r.expected,
    deviationPct: r.deviationPct,
    thin: isThinSlice(r, ev.profile),
    denominator: sliceDenominator(r),
  }));
}

/** "6 Aug 2026", or "25 Sep – 1 Oct 2026" for a range — never the bare ISO strings. */
function plainDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${d.getUTCDate()} ${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
function plainRange(start: string, end: string): string {
  if (start === end) return plainDate(start);
  const a = new Date(`${start}T00:00:00Z`);
  const b = new Date(`${end}T00:00:00Z`);
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  return `${a.getUTCDate()} ${MONTH_ABBR[a.getUTCMonth()]}${sameYear ? "" : ` ${a.getUTCFullYear()}`} – ${plainDate(end)}`;
}
function windowText(ev: GateEvidence): string {
  if (!ev.window) return "";
  return ev.window.start === ev.window.end ? ` on ${plainDate(ev.window.start)}` : ` over ${plainRange(ev.window.start, ev.window.end)}`;
}

function describeSlice(s: LocalizedSlice, unit: string, floor: number): string {
  const figures =
    s.observed !== null && s.expected !== null
      ? ` (${fmt(s.observed, unit)} against ${fmt(s.expected, unit)} expected${s.deviationPct !== null ? `, ${pct(s.deviationPct)}` : ""})`
      : s.deviationPct !== null
        ? ` (${pct(s.deviationPct)})`
        : "";
  const caveat = s.thin ? ` — on only ${s.denominator ?? "a few"} cases, under the ${floor} needed, so treat with caution` : "";
  return `${s.label}${figures}${caveat}`;
}

function scopeFigures(o: GateOutcome): string {
  const ev = o.evidence;
  const s = ev.scope;
  if (!s) return "";
  const unit = ev.profile.unit;
  const band = s.baseline.noiseBandPct;
  return `${fmt(s.observed, unit)} against ${fmt(s.expected, unit)} expected (${pct(s.deviationPct)}${band !== null && band !== undefined ? `, where up to ±${band.toFixed(1)}% is normal for it` : ""})${thinScopeSuffix(o)}`;
}

function concentrationLead(slices: LocalizedSlice[]): string {
  const down = slices.filter((s) => (s.deviationPct ?? 0) < 0).length;
  const up = slices.filter((s) => (s.deviationPct ?? 0) > 0).length;
  const noun = down && !up ? "drop" : up && !down ? "rise" : "move";
  return `The ${noun} sits in`;
}

/** The sentence(s) a localized answer must carry — built from the evidence alone. */
export function localizedContractLine(o: GateOutcome): string {
  const ev = o.evidence;
  const figures = scopeFigures(o);
  const total = `${ev.displayName}${windowText(ev)} was within its normal range${figures ? `: ${figures}` : ""}.`;
  const slices = localizedSlices(o);
  if (!slices.length) return total;
  return `${total} ${concentrationLead(slices)} ${slices.map((s) => describeSlice(s, ev.profile.unit, ev.profile.minDenominator)).join(", ")}.`;
}

/** The prose says the total sits inside its range. Mirrors the guard's verdict phrases. */
export const TOTAL_NORMAL_RE =
  /\b(?:within (?:its |the |a )?(?:normal|expected|usual|typical|historical)|normal (?:trading )?(?:range|bounds|band|variation|variance|limits)|not (?:an )?anomal\w*|no anomaly|noise band|within (?:its |the )?(?:band|range)|not unusual|nothing unusual|(?:is|was|remains?|remained|stayed|sits?|held) normal)\b/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether the prose names a slice — by its label, its raw key as a word, or "dimension=key". */
export function answerNamesSlice(text: string, s: LocalizedSlice): boolean {
  const hay = text.toLowerCase();
  if (s.label && hay.includes(s.label.toLowerCase())) return true;
  if (new RegExp(`(?:^|[^a-z0-9_])${escapeRe(s.key.toLowerCase())}(?![a-z0-9_])`).test(hay)) return true;
  return hay.includes(`${s.dimension}=${s.key}`.toLowerCase());
}

export interface LocalizedCheck {
  ok: boolean;
  totalStated: boolean;
  missing: LocalizedSlice[];
  slices: LocalizedSlice[];
}

/** The localized contract, checked in code: the answer states the total as
 *  within normal range AND names every flagged slice (in the answer or the
 *  supporting line). */
export function checkLocalizedAnswer(o: GateOutcome, answer: string, supporting?: string | null): LocalizedCheck {
  const slices = localizedSlices(o);
  const text = [answer, supporting ?? ""].join(" ");
  const totalStated = TOTAL_NORMAL_RE.test(answer);
  const missing = slices.filter((s) => !answerNamesSlice(text, s));
  return { ok: totalStated && missing.length === 0, totalStated, missing, slices };
}

/** The one rewrite instruction when the first draft missed the contract. */
export function localizedRevisionBlock(check: LocalizedCheck, o: GateOutcome): string {
  const ev = o.evidence;
  const lines = ["LOCALIZED CONTRACT — the previous draft missed it; rewrite once, keeping every grounded figure:"];
  if (!check.totalStated) {
    lines.push(`- The first sentence must say, in plain words, that ${ev.displayName}${windowText(ev)} was within its normal range, with the figures: ${scopeFigures(o) || "the gate's observed and expected figures"}.`);
  }
  if (check.missing.length) {
    lines.push(`- Name each of these flagged slices BY NAME with its figures: ${check.missing.map((s) => describeSlice(s, ev.profile.unit, ev.profile.minDenominator)).join("; ")}.`);
  }
  lines.push("- Do not describe the total as a crash, spike or network-wide move; the anomaly is in the named slices only. Keep a thin slice's caveat.");
  return lines.join("\n");
}

/** The blanket non-answer the answer step falls back to when the model returns no prose. */
export const NON_ANSWER_RE = /^\s*I could not put together an answer\b/i;

/** True for an empty answer or the blanket non-answer. */
export function isNonAnswer(answer: string | null | undefined): boolean {
  return !answer || !answer.trim() || NON_ANSWER_RE.test(answer);
}

/**
 * A plain answer built from the evidence alone: the verdict, the scope's
 * figure against expected, the flagged slices. The fallback when the answer
 * step failed or returned the blanket non-answer over a full evidence table
 * (gate-10, 15-Sep). Null when the gate has no evidence to speak from.
 */
export function evidenceAnswer(o: GateOutcome): string | null {
  const ev = o.evidence;
  if (ev.status !== "ok" || !ev.scope) return null;
  const figures = scopeFigures(o);
  const baseline = ev.scope.baseline.chosen ? ` The comparison is the ${ev.scope.baseline.chosen.replace(/_/g, " ")} baseline chosen by backtest.` : "";
  const slices = localizedSlices(o);
  const sliceText = slices.length
    ? ` ${concentrationLead(slices)} ${slices.map((s) => describeSlice(s, ev.profile.unit, ev.profile.minDenominator)).join(", ")}.`
    : "";
  const tail = " I could not write the full narrative for this question, so this is the gate's own reading of the numbers.";
  switch (o.triage.verdict) {
    case "not-an-anomaly":
      return `${ev.displayName}${windowText(ev)} was within its normal range: ${figures}.${baseline}${slices.length ? sliceText : " No slice moved outside what is normal for it."}${tail}`;
    case "localized":
      return `${localizedContractLine(o)}${baseline}${tail}`;
    case "anomaly":
    case "severe":
      return `${ev.displayName}${windowText(ev)} was outside its normal range: ${figures}.${baseline}${sliceText}${tail}`;
    default:
      return null;
  }
}

/** Metric descriptions the triage prompt learns the domain from — display
 * name, formula prose, unit, and the same for any ratio sides and declared
 * drivers. Nothing else about the domain reaches the model. */
export function metricDescriptions(tableKey: string, metricName: string): string {
  const table = SEMANTIC_LAYER.tables[tableKey];
  const def = table?.metrics.find((m) => m.name === metricName);
  if (!table || !def) return `${tableKey}.${metricName}`;
  const lines = [`${def.displayName} (${tableKey}.${metricName}): ${def.formulaDescription} · unit ${def.unit} · baseline rule: ${def.baselineRule}`];
  lines.push(`Table ${table.name}: ${table.description} · grain: ${table.grain}`);
  for (const e of (def.drivers ?? []).slice(0, 4)) {
    const dt = SEMANTIC_LAYER.tables[e.table];
    const dm = dt?.metrics.find((m) => m.name === e.metric);
    if (dm) lines.push(`Driver ${dm.displayName} (${e.kind}, ${e.direction}): ${e.relationship}`);
  }
  return lines.join("\n");
}

