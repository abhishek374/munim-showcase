/**
 * The default comparison (ASK_DEFAULT_COMPARISON, founder spec of 9-Oct-2026).
 *
 * A period answer whose question names NO comparison carries one that adds
 * value, in the SAME UNITS:
 *   - an additive metric (net sales, orders, sessions) is compared per day:
 *       1-day window   → the daily average of the 7 days before it;
 *       2–7 days       → the daily average of the 30 days before it;
 *       longer         → the previous equal-length period (a calendar month →
 *                        the month before; per-day figures when the day counts
 *                        differ);
 *   - a ratio / rate / average (conversion, AOV, cart-to-purchase) is compared
 *     with the same ratio computed over that trailing window (a ratio of sums,
 *     which is what the data service computes for any window — never an
 *     average of daily ratios).
 * With a dimension, the comparison call carries the same dimension; the
 * executor puts each row's per-day average (or the same ratio) and both
 * periods' shares beside the row.
 *
 * Where it lives: the rule is declared on the METRIC (MetricDef.
 * defaultComparison, "additive" | "ratio" | "none"); a metric that declares
 * none gets the generic default by its spec's kind (comparisonKindOf). This
 * module only BUILDS the extra calls; the executor (metric-tool.ts
 * attachOffsetComparisons) computes every per-day figure, share and change, so
 * the answer model never does the arithmetic. When the question names its own
 * comparison ("vs last week", "compared with September") or says "no
 * comparison", nothing is added. Pure; no model, no I/O.
 */
import type { MetricCall, MetricDateRange } from "./metric-tool.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";

/** "period": a distinct count (customers) that does not add up across days — compared with the previous equal period only. */
export type ComparisonKind = "additive" | "ratio" | "period";
/** What the question asks of a comparison — the planner's "comparison" field (or the fallback below). */
export type ComparisonIntent = "named" | "none" | "default";
export const COMPARISON_INTENTS: readonly ComparisonIntent[] = ["named", "none", "default"];

/** The executor's cap (metric-tool.ts MAX_CALLS) — never push a plan over it. */
const MAX_CALLS = 8;
/** Comparisons are added for the headline calls only — the first two the plan makes. */
const MAX_HEADLINE = 2;

/** The user turned comparisons off (the pulse card's own rule, pulse-card-baseline.ts). */
export const NO_COMPARISON_RE = /\b(no|without( an?| the)?|skip( the)?|drop( the)?|remove( the)?)\s+(baseline|comparison)\b/i;
/**
 * Fallback only, when the planner returned no "comparison" field: the question
 * names a comparison of its own. Unlike the pulse card's NAMED_BASELINE_RE,
 * "last month" alone is a WINDOW here ("net sales last month"), not a named
 * comparison.
 */
export const NAMED_COMPARISON_RE =
  /\b(vs\.?|versus|compared?|comparison|comparing|against|than|relative to|change[ds]?|growth|grew|grow|up or down|same day last|week[- ]on[- ]week|month[- ]on[- ]month|year[- ]on[- ]year|wow|mom|yoy|target|budget|baseline|forecast)\b/i;

const UNIT_MONEY = /^(?:inr|₹|rs\.?|rupees?|usd|\$|eur|€|gbp|£)$/i;
const UNIT_COUNT = new Set(["count", "bills", "units", "orders", "sessions", "visits", "customers", "items", "events", "lines", "transactions", "footfall", "people", "n"]);
const UNIT_RATIO = /%|percent|pct|ratio|rate|per |\/|x$/i;
/** Date axes: a trend carries its own comparison (the earlier points). */
const DATE_AXIS = /(^|_)(date|day|week|month|hour|period|year)(_|$)|^week_ending$/;

function metricDef(table: string, metric: string | undefined) {
  if (!metric) return undefined;
  return SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric);
}

/**
 * How a metric is compared: the metric's declared rule, else the generic
 * default by kind — a SUM / COUNT (a flow that adds up across days) is
 * additive; a ratio, an average or a percent-unit metric is compared as the
 * same ratio; anything else (a snapshot, a median, a distinct count across
 * days, a reference series) gets no default comparison.
 */
export function comparisonKindOf(table: string, metric: string | undefined): ComparisonKind | null {
  const def = metricDef(table, metric);
  if (!def) return null;
  if (def.defaultComparison) return def.defaultComparison === "none" ? null : def.defaultComparison;
  if (def.role === "reference") return null;
  if (!SEMANTIC_LAYER.tables[table]?.dateColumn) return null;
  const unit = (def.unit ?? "").trim().toLowerCase();
  const spec = def.spec;
  if (spec.kind === "simple") {
    if (spec.latestOnly) return null;
    if (spec.aggregation === "SUM" || spec.aggregation === "COUNT") return "additive";
    if (spec.aggregation === "AVG") return "ratio";
    if (spec.aggregation === "COUNT_DISTINCT") return "period";
    return null;
  }
  if (spec.kind === "ratio") return "ratio";
  if (spec.kind === "registry") {
    if (UNIT_RATIO.test(unit)) return "ratio";
    if (UNIT_MONEY.test(unit) || UNIT_COUNT.has(unit)) return "additive";
  }
  return null;
}

/** The number of days a window spans, when the window says it without the data edge. */
export function windowLength(dr: MetricDateRange | undefined): number | null {
  if (!dr || dr.mtd || dr.calendarMonths) return null;
  if (dr.lastNDays) return dr.lastNDays;
  if (dr.start && dr.end) {
    const d = Math.round((Date.parse(`${dr.end}T00:00:00Z`) - Date.parse(`${dr.start}T00:00:00Z`)) / 86_400_000) + 1;
    return d > 0 ? d : null;
  }
  return null;
}

const shiftIso = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * The default comparison window for a call's window (null when there is none):
 * 1 day → the 7 days before; 2–7 days → the 30 days before; longer → the
 * previous equal-length period; a calendar month (or N) → the month(s) before.
 * A shifted window (already a comparison) and month-to-date get none.
 */
export function defaultComparisonWindow(dr: MetricDateRange | undefined): MetricDateRange | null {
  if (!dr || dr.offsetDays || dr.offsetPeriods || dr.offsetMonths || dr.mtd) return null;
  if (dr.calendarMonths) return { calendarMonths: dr.calendarMonths, offsetMonths: dr.calendarMonths };
  const days = windowLength(dr);
  if (!days) return null;
  const span = days === 1 ? 7 : days <= 7 ? 30 : days;
  if (dr.lastNDays) return { lastNDays: span, offsetDays: days };
  const end = shiftIso(dr.start!, -1);
  return { start: shiftIso(end, -(span - 1)), end };
}

function isShifted(dr: MetricDateRange | undefined): boolean {
  return !!dr && (!!dr.offsetDays || !!dr.offsetPeriods || !!dr.offsetMonths);
}

/** True when the plan already carries a comparison of some kind (a shifted twin, a baseline or target metric, a weekday baseline). */
export function planHasComparison(calls: MetricCall[]): boolean {
  return calls.some(
    (c) => isShifted(c.dateRange) || !!c.baselineWindow || !!c.topKByChange || /baseline|target|forecast/i.test(c.metric ?? "") || metricDef(c.table, c.metric)?.role === "reference",
  );
}

/**
 * The comparison the question asks for: "none" when it says no comparison;
 * else the planner's own reading when it gave one; else "named" when the
 * question's words name one; else "default".
 */
export function comparisonIntent(question: string, planned?: ComparisonIntent): ComparisonIntent {
  if (NO_COMPARISON_RE.test(question)) return "none";
  if (planned && COMPARISON_INTENTS.includes(planned)) return planned;
  return NAMED_COMPARISON_RE.test(question) ? "named" : "default";
}

/** A distinct count's comparison: the previous period of the same length (the same day last week for one day). */
export function previousPeriodWindow(dr: MetricDateRange | undefined): MetricDateRange | null {
  if (!dr || dr.offsetDays || dr.offsetPeriods || dr.offsetMonths || dr.mtd) return null;
  if (dr.calendarMonths) return { calendarMonths: dr.calendarMonths, offsetMonths: dr.calendarMonths };
  const days = windowLength(dr);
  if (!days) return null;
  const shift = days === 1 ? 7 : days;
  if (dr.lastNDays) return { lastNDays: days, offsetDays: shift };
  return { start: shiftIso(dr.start!, -shift), end: shiftIso(dr.end!, -shift) };
}

/** The comparison window for a call by its metric's kind. */
export function comparisonWindowFor(c: MetricCall): MetricDateRange | null {
  const kind = comparisonKindOf(c.table, c.metric);
  if (!kind) return null;
  return kind === "period" ? previousPeriodWindow(c.dateRange) : defaultComparisonWindow(c.dateRange);
}

/**
 * The plan as the anomaly gate must see it: without the default comparison's
 * calls, so the gate's primary, windows and verdict are the ones prod reads
 * (9-Oct regression a12: the twin moved the gate's reading into the prose).
 */
export function withoutDefaultComparison<P extends { metricCalls: MetricCall[]; comparison?: { calls?: MetricCall[] } }>(plan: P): P {
  const added = plan.comparison?.calls;
  if (!added?.length) return plan;
  const keys = new Set(added.map((c) => JSON.stringify(c)));
  return { ...plan, metricCalls: plan.metricCalls.filter((c) => !keys.has(JSON.stringify(c))) };
}

/** A call the default comparison can follow: a registered metric with a comparison kind, a window it can shift, no shape of its own that already compares. */
function comparable(c: MetricCall): boolean {
  if (!c.metric || c.rawSpec || c.derived || c.table === "derived") return false;
  if (c.topKByChange || c.baselineWindow || c.cumulative || c.rollingWindow || c.includeZeros) return false;
  if ((c.dimension ?? []).some((d) => DATE_AXIS.test(d))) return false;
  return !!comparisonWindowFor(c);
}

const sameCall = (a: MetricCall, b: MetricCall) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Append the default comparison calls: for each of the first MAX_HEADLINE
 * comparable calls, the same call (metric, dimension, filters) over the
 * default comparison window. Returns the calls unchanged unless the intent is
 * "default" and the plan has no comparison of its own; never past MAX_CALLS.
 */
export function withDefaultComparison(calls: MetricCall[], intent: ComparisonIntent, maxCalls = MAX_CALLS): { calls: MetricCall[]; added: MetricCall[] } {
  if (intent !== "default" || planHasComparison(calls)) return { calls, added: [] };
  const out = [...calls];
  const added: MetricCall[] = [];
  // a many-part plan (three or more calls) gets one comparison, so the asked figures keep the room (9-Oct, f08)
  for (const c of calls.filter(comparable).slice(0, calls.length >= 3 ? 1 : MAX_HEADLINE)) {
    if (out.length >= maxCalls) break;
    const twin: MetricCall = { ...c, dateRange: comparisonWindowFor(c)! };
    if (out.some((o) => sameCall(o, twin))) continue;
    out.push(twin);
    added.push(twin);
  }
  return { calls: out, added };
}
