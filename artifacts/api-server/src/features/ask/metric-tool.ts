/**
 * Ask Munim — metric execution.
 *
 * The bridge between the planner's resolved metric calls and the data
 * service's generic executor (POST /data/metric). Numbers in answers come
 * from HERE, never from the model's own arithmetic.
 *
 * Architecture note: this is deliberately NOT Gemini function-calling.
 * Gemini's JSON-output mode and tools are mutually exclusive in a single
 * call, and letting the model decide tool calls at generation time would
 * reintroduce nondeterminism. Instead the planner (temperature 0) emits
 * typed `metricCalls`, this module executes them in code, and the answer
 * call narrates from the actual results — same question, same calls, same
 * numbers, every time.
 *
 * Dictionary-miss escape hatch: a call may carry a `rawSpec` instead of a
 * named metric — same executor, same allowlist (the data service 400s any
 * table/column not in the real schema). Every raw-mode call is logged as a
 * dictionary gap: recurring raw specs are the metrics to promote next.
 */

import { capabilityGatedColumnSpec, capabilityGatedSpec } from "./capability-gate.js";
import {
  SEMANTIC_LAYER,
  isComputable,
  findJoinPath,
  rawTableName,
  realTableNameOf,
  VALUELESS_FILTER_OPS,
  type FilterOp,
  type FilterSpec,
  type MetricDef,
  type MetricSpec,
} from "./semantic-layer/schema.js";
import { logger } from "../../lib/logger.js";
import { getBrand } from "../../lib/brand-profile.js";
import { guardEdge, guardWindowYears } from "./date-context.js";
import { CUSTOMER_RETURN_TABLE, SYNCED_HISTORY } from "./semantic-layer/customer-return.js";
import { DATA_SVC, ASK_PLAN_DEPENDENT_STEPS, ASK_ROLES, ASK_ANSWER_TABLE, ASK_DEFAULT_COMPARISON, ASK_METRIC_GOTCHAS } from "./config.js";
import { comparisonKindOf } from "./default-comparison.js";
import { resolveDimensionFilter, validIdsForColumn } from "./dimension-resolver.js";
import { filterValuesFor, matchColumnValue } from "./column-values.js";
import { isVirtualDimension } from "./semantic-layer/virtual-dimensions.js";
import { entityPopulationNames, hasEntityPopulation } from "./semantic-layer/entity-populations.js";
import { findUploadTable, isUploadTableName, uploadSourceHeaders, type UploadTable } from "./upload-tables.js";
import { storeNameById } from "./stores.js";
import {
  checkDerivedCall,
  derivedColumnLines,
  derivedColumnNames,
  derivedLabel,
  derivedTables,
  normalizeDerivedQuery,
  DERIVED_GATHERED_NOTE,
  type DerivedCallSpec,
  type DerivedColumn,
} from "./derived-query.js";

/**
 * Per-batch execution context (T11, 27-Sep-2026): the session upload tables
 * registered for THIS turn and the user they belong to. `uploads` is the
 * allowlist a FilterSpec.valueFrom / rawSpec.table upload_ reference is
 * checked against in code (checkFilterValues) before the network call;
 * `owner` rides on the /data/metric body so the data service resolves the
 * upload for its owner and nobody else. Absent for every existing caller —
 * behaviour is unchanged unless a caller passes one.
 */
export interface ExecuteOptions {
  uploads?: UploadTable[];
  owner?: string;
  /**
   * The question these calls answer. Present = the window-year guard runs
   * (date-context.ts guardWindowYears): an explicit window in a stale or
   * future year, on a question that names no year, is moved to the most
   * recent matching period on or before the latest data day.
   */
  question?: string;
}

/** A valueFrom that names an EARLIER call of the same plan (T7) rather than a session upload (T11). */
export type CallRef = { call: number; column: string; limit?: number };
export function isCallRef(v: FilterSpec["valueFrom"]): v is CallRef {
  return !!v && typeof v === "object" && "call" in v;
}
type UploadRef = { upload: string; column: string };
function isUploadRef(v: FilterSpec["valueFrom"]): v is UploadRef {
  return !!v && typeof v === "object" && "upload" in v;
}

/**
 * T7 — the most distinct values a dependent step may take from its
 * dependency's rows, and the default when the plan names no `limit`. The
 * list is substituted into the request body as a plain `in` filter, so it
 * has to stay small: 500 ids is ~10 KB, well under the data service's own
 * 5,000-value ceiling on a valueFrom subquery, and a step feeding more than
 * that is not "the top N" of anything — the plan error names the cap and the
 * fix (a topK on the step).
 */
export const MAX_DEPENDENT_VALUES = 500;

/** How a plan step is named in labels and errors: humans count from 1, the gathered block tags from 0. */
export function stepName(index: number): string {
  return `step ${index + 1} [d${index}]`;
}

/**
 * Take calls out of a plan without breaking the steps that point at others.
 *
 * A dependent step names its dependency by POSITION ({"call": 0}), so
 * anything that removes a call and closes the gap moves every later
 * position: the step then reads the wrong call's rows, or one that comes
 * after it. Value discovery does exactly that when it swaps an ambiguous
 * call for one call per candidate (workflow-value-discovery.ts).
 *
 * Every reference on a kept call is rewritten to its dependency's new
 * position. A step whose dependency was removed goes too — it would be
 * filtered by rows that will never exist — and so does any step that
 * depended on it; their old positions come back in `orphaned` so the caller
 * can say so. A reference only ever points backwards (checkDependentSteps),
 * which is what makes one forward pass enough.
 */
export function dropCallsKeepingSteps(
  calls: MetricCall[],
  dropped: ReadonlySet<number>,
): { calls: MetricCall[]; orphaned: number[] } {
  const stepRefs = (c: MetricCall): number[] =>
    [...(c.filters ?? []), ...(c.populationFilters ?? []), ...(c.rawSpec?.filters ?? [])]
      .map((f) => f.valueFrom)
      .filter(isCallRef)
      .map((v) => v.call);
  const newIndex = new Map<number, number>();
  const orphaned: number[] = [];
  calls.forEach((c, i) => {
    if (dropped.has(i)) return;
    if (stepRefs(c).some((at) => !newIndex.has(at))) {
      orphaned.push(i);
      return;
    }
    newIndex.set(i, newIndex.size);
  });
  const moved = (filters: FilterSpec[] | undefined): FilterSpec[] | undefined =>
    filters?.map((f) => (isCallRef(f.valueFrom) ? { ...f, valueFrom: { ...f.valueFrom, call: newIndex.get(f.valueFrom.call)! } } : f));
  const kept = calls
    .filter((_, i) => newIndex.has(i))
    .map((c) =>
      stepRefs(c).length
        ? {
            ...c,
            ...(c.filters ? { filters: moved(c.filters) } : {}),
            ...(c.populationFilters ? { populationFilters: moved(c.populationFilters) } : {}),
            ...(c.rawSpec?.filters ? { rawSpec: { ...c.rawSpec, filters: moved(c.rawSpec.filters) } } : {}),
          }
        : c,
    );
  return { calls: kept, orphaned };
}

/**
 * A raw spec over a table that keeps pre-summed rollup rows beside its own.
 *
 * agg_trading_day and agg_trading_hour hold a row per store AND a NETWORK
 * row (and channel rows) for the same day, told apart by `grain_level`.
 * Every dictionary metric on them filters grain_level = store; a raw spec
 * brings no standing filter with it, so one that does not name the grain
 * sums the stores and their own total together — or, ranked, returns
 * NETWORK and STORES as "the top stores" (28-Sep-2026 switch-on run,
 * dep-02: "the top 3 stores by bills" came back as NETWORK 6,144, STORES
 * 5,429 and Web). The table's own note says ALWAYS filter it; this is that
 * sentence in code. A plan error, so the bounded re-plan adds the filter
 * and the plan says which grain it meant, rather than a silent rewrite.
 */
function rawSpecGrainError(call: MetricCall, raw: RawSpec): string | null {
  const table = SEMANTIC_LAYER.tables[call.table];
  const grain = table?.columns.find((c) => c.name === "grain_level");
  if (!table || !grain) return null;
  const real = table.realSource ? rawTableName(table.realSource) : null;
  if (raw.table !== call.table && raw.table !== real) return null;
  const named =
    [...(call.filters ?? []), ...(raw.filters ?? [])].some((f) => f.column === "grain_level") ||
    (call.dimension ?? []).includes("grain_level") ||
    (raw.preAggregate?.groupBy ?? []).includes("grain_level");
  if (named) return null;
  const values = grain.enumValues?.length ? grain.enumValues.join(" / ") : "store / network";
  return (
    `rawSpec over ${raw.table} has no grain_level filter — the table holds ${values} rows side by side, and the rollup rows ` +
    `would be counted with the stores they already sum. Add {"column": "grain_level", "op": "eq", "value": "store"} to ` +
    `rawSpec.filters (or the grain the question is about)`
  );
}

/**
 * The metric-call date-window grammar. Resolved into concrete dates in ONE
 * place — the data service's date_window.py, anchored on the table's latest
 * date on record — never here. `offsetPeriods` and `offsetDays` add up.
 */
export interface MetricDateRange {
  /** The latest N days on record. */
  lastNDays?: number;
  /** With lastNDays: shift the window back whole N-day periods (1 = the period before). */
  offsetPeriods?: number;
  /**
   * The SAME window shifted back this many days: {lastNDays: 1, offsetDays: 7}
   * is the same day last week, {lastNDays: 7, offsetDays: 7} the week before
   * last week; also valid with start/end. Works on any table and dimension —
   * it is the same call over an earlier window — so a baseline exists at any
   * grain (SKU, category, store).
   */
  offsetDays?: number;
  /** Month start → latest. The CURRENT, partial month. No offsets. */
  mtd?: boolean;
  /**
   * With mtd: "this month" — month to date, or the last COMPLETE month when
   * the current month has fewer than this many days on record (batch-1 f03,
   * 5-Oct-2026). Set in code by thisMonthCall, never by the planner; the data
   * service echoes `shiftedFromMtd` and the answer's window line says why.
   */
  minDays?: number;
  /**
   * The N COMPLETE calendar months ending with the last complete month before
   * the latest day on record. "Last month" with the data stopping on
   * 2026-08-08 is JULY (2026-07-01 → 2026-07-31), not a barely-started
   * August — the mistake an explicit {start, end} kept making (10-Sep).
   * Cannot be combined with lastNDays/start/end/mtd.
   */
  calendarMonths?: number;
  /** With calendarMonths: shift the whole block of months back k months —
   *  {calendarMonths: 1, offsetMonths: 1} is the month before last month. */
  offsetMonths?: number;
  start?: string;
  end?: string;
}

/** The concrete inclusive window the data service resolved a dateRange to (meta.window). */
/** One windowed step of a custom formula (meta.windows). */
export interface StepWindow {
  step: string | null;
  start: string;
  end: string;
  shiftedFromMtd?: ResolvedWindow["shiftedFromMtd"];
}

function shiftedFromMtdOf(raw: unknown): Pick<ResolvedWindow, "shiftedFromMtd"> {
  const x = raw as Record<string, unknown> | null | undefined;
  if (!x || typeof x !== "object" || typeof x["month"] !== "string" || typeof x["days"] !== "number" || typeof x["latest"] !== "string") return {};
  return { shiftedFromMtd: { month: x["month"], days: x["days"], latest: x["latest"] } };
}

export interface ResolvedWindow {
  start: string | null;
  end: string | null;
  /** The asked-for window runs PAST the last day on record, so the figures
   *  only cover up to `latest` — the answer must say so rather than present a
   *  part-month as a whole one. */
  truncatedToLatest?: boolean;
  /** The last day the data actually reaches, when truncatedToLatest. */
  latest?: string | null;
  /** A registry metric clamped the asked-for window to the days its data
   *  covers (brand mode: Shopify sessions, metrics/shopify_sessions.py) —
   *  start/end above are the days actually computed over; the answer must
   *  say so. Never set by a legacy data service. */
  clampedToCoverage?: boolean;
  requestedStart?: string | null;
  requestedEnd?: string | null;
  coverageFrom?: string | null;
  coverageTo?: string | null;
  /** {"mtd": true, "minDays": k} read the last complete month: the current month (`month`) had only `days` days on record. */
  shiftedFromMtd?: { month: string; days: number; latest: string };
}

/**
 * What an includeZeros call was completed against (meta.population) — the
 * roster, its size, and how many of its entities had no row at all. The
 * gathered-data block prints this verbatim: an answer that can see "113 of 120
 * had rows, 7 had none" cannot mistake the subset for the whole, which is the
 * failure this whole path exists to close.
 */
export interface ResolvedPopulation {
  dimension: string;
  table: string;
  column: string;
  total: number;
  withData: number;
  withNoRows: number;
}

/** Which end of the delta ranking the caller wants. */
export type ChangeDirection = "increase" | "decrease" | "absolute";

/**
 * Rank the DIMENSION groups by how much the metric CHANGED between this
 * call's window and the same window shifted back `compareOffsetDays` days,
 * and return only the top `k`.
 *
 * Why this is a call-level field and not part of the metric spec: the metric
 * is unchanged — same table, same column, same aggregation, same standing
 * filters. What changes is which window it runs over and which groups come
 * back. That is exactly what `dimension` and `dateRange` already are, so
 * `topKByChange` sits beside them; nothing is added to a metric DEFINITION
 * and no metric needs a second, "growth" twin in the dictionary. (It is
 * deliberately NOT nested under `rawSpec.preAggregate`: preAggregate is the
 * INNER stage of a two-stage formula — a property of the spec — and would
 * make this unavailable to the named dictionary metrics that are the normal
 * path.)
 *
 * Why it exists at all: without it, "which SKUs grew the most" resolves to
 * two dimensioned calls and the ANSWER MODEL subtracts ~113 pairs of numbers
 * and sorts them in prose. That is the one thing this module's header
 * forbids — "Numbers in answers come from HERE, never from the model's own
 * arithmetic". With it, the delta and the ranking are one DuckDB statement
 * over one scan, and the answer only narrates.
 */
export interface TopKByChange {
  /** Days to shift the window back for the comparison window (30 = the prior 30 days on a lastNDays:30 call). */
  compareOffsetDays: number;
  /** increase = biggest risers (default), decrease = biggest fallers, absolute = biggest movers either way. */
  direction?: ChangeDirection;
  /** How many groups to return. */
  k: number;
  /**
   * An explicit comparison window that overrides the shift (4-Oct-2026,
   * PilotStore J17): a calendar month against the WHOLE previous month — 1-30
   * Sep vs 1-31 Aug — which no single day offset gives. Set in code
   * (driver-population.ts), never by the planner's grammar.
   */
  compareWindow?: { start: string; end: string };
}

const TOP_K_KEYS = new Set(["compareOffsetDays", "compareWindow", "direction", "k"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CHANGE_DIRECTIONS: ChangeDirection[] = ["increase", "decrease", "absolute"];
/** Above this the "top K" framing stops meaning anything and the series cap would truncate it anyway. */
const MAX_TOP_K = 100;

/**
 * Validate a planner-emitted topKByChange against the grammar and return its
 * clean form. Mirrors main.py's `_normalize_top_k_by_change`, so a malformed
 * one is a PLAN error here — fixable by the graph's bounded re-plan — rather
 * than a 400 from the data service. `call` supplies the cross-field checks:
 * ranking needs something to rank (a dimension) and something to shift (a
 * dateRange).
 */
export function normalizeTopKByChange(
  raw: unknown,
  call: Pick<MetricCall, "dimension" | "dateRange" | "baselineWindow">,
): { topKByChange?: TopKByChange } | { error: string } {
  if (raw === undefined || raw === null) return { topKByChange: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "topKByChange must be an object" };
  const t = raw as Record<string, unknown>;
  const unknown = Object.keys(t).filter((k) => !TOP_K_KEYS.has(k));
  if (unknown.length) {
    return { error: `topKByChange has unknown key(s) ${unknown.join(", ")}; allowed: ${[...TOP_K_KEYS].join(", ")}` };
  }
  const off = intField(t, "compareOffsetDays", 1);
  if (typeof off === "object") return off;
  if (off === undefined) return { error: "topKByChange.compareOffsetDays is required (the days to shift the comparison window back)" };
  const k = intField(t, "k", 1);
  if (typeof k === "object") return k;
  if (k === undefined) return { error: "topKByChange.k is required (how many groups to return)" };
  if (k > MAX_TOP_K) return { error: `topKByChange.k must be <= ${MAX_TOP_K}` };
  const rawDir = t["direction"];
  if (rawDir !== undefined && rawDir !== null && !CHANGE_DIRECTIONS.includes(rawDir as ChangeDirection)) {
    return { error: `topKByChange.direction must be one of ${CHANGE_DIRECTIONS.join(", ")}` };
  }
  const direction = (rawDir as ChangeDirection | undefined) ?? "increase";
  if (!call.dimension?.length) {
    return { error: "topKByChange needs a dimension — it ranks the groups of a breakdown, so add e.g. \"dimension\": [\"sku_id\"]" };
  }
  if (!call.dateRange) {
    return { error: "topKByChange needs a dateRange — the comparison window is this call's window shifted back compareOffsetDays" };
  }
  if (call.baselineWindow) {
    return { error: "topKByChange cannot be combined with baselineWindow — pick either the weekday-matched expectation or a period-over-period delta" };
  }
  const cw = t["compareWindow"];
  if (cw !== undefined && cw !== null) {
    const w = cw as Record<string, unknown>;
    if (typeof cw !== "object" || Array.isArray(cw) || Object.keys(w).sort().join(",") !== "end,start" || !ISO_DAY.test(String(w["start"])) || !ISO_DAY.test(String(w["end"]))) {
      return { error: "topKByChange.compareWindow must be {start, end} (ISO dates YYYY-MM-DD)" };
    }
    if (String(w["start"]) > String(w["end"])) return { error: "topKByChange.compareWindow.start must not be after its end" };
    return { topKByChange: { compareOffsetDays: off, direction, k, compareWindow: { start: String(w["start"]), end: String(w["end"]) } } };
  }
  return { topKByChange: { compareOffsetDays: off, direction, k } };
}

/**
 * What a dimensioned result LEFT OUT (meta.nullDropped) — the rows whose
 * dimension key is NULL, which grouping drops by definition.
 *
 * Dropping them is correct (a NULL is not a group); presenting the remainder
 * as the whole was not. `COUNT_DISTINCT(sku_id) BY character_ip` returned six
 * groups totalling 68 of a 120-SKU catalog and said nothing about the 52 with
 * no character_ip, so a share off that total reads 19% where the truth is 11%.
 * Absent whenever nothing was dropped.
 */
export interface NullDropped {
  /** Raw rows excluded from the breakdown (may exceed `value` on a table with
   *  more than one row per entity — dim_sku's SCD history, for instance). */
  rows: number;
  /** The metric itself over those rows — the number a disclosure quotes ("52
   *  SKUs have no character_ip"). Null when a preAggregate made the outer
   *  aggregation undefinable for a NULL key. */
  value: number | null;
  /** Per dimension column, how many rows had a NULL there. */
  byDimension: Record<string, number>;
}

const DATE_RANGE_KEYS = new Set([
  "lastNDays", "offsetPeriods", "offsetDays", "mtd", "minDays", "start", "end", "calendarMonths", "offsetMonths",
]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function intField(dr: Record<string, unknown>, key: string, minimum: number): number | undefined | { error: string } {
  const v = dr[key];
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n)) return { error: `dateRange.${key} must be an integer` };
  if (n < minimum) return { error: `dateRange.${key} must be >= ${minimum}` };
  return n;
}

/**
 * Validate a planner-emitted dateRange against the grammar and return its
 * clean form (undefined = no window). Mirrors date_window.normalize_date_range
 * so a malformed range is a PLAN error here — retried by the graph — instead
 * of a 400 from the data service. Zero offsets are dropped.
 */
export function normalizeDateRange(raw: unknown): { dateRange?: MetricDateRange } | { error: string } {
  if (raw === undefined || raw === null) return { dateRange: undefined };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "dateRange must be an object" };
  const dr = raw as Record<string, unknown>;
  const unknown = Object.keys(dr).filter((k) => !DATE_RANGE_KEYS.has(k));
  if (unknown.length) {
    return { error: `dateRange has unknown key(s) ${unknown.join(", ")}; allowed: ${[...DATE_RANGE_KEYS].join(", ")}` };
  }
  const n = intField(dr, "lastNDays", 1);
  if (typeof n === "object") return n;
  const offP = intField(dr, "offsetPeriods", 0);
  if (typeof offP === "object") return offP;
  const offD = intField(dr, "offsetDays", 0);
  if (typeof offD === "object") return offD;
  const months = intField(dr, "calendarMonths", 1);
  if (typeof months === "object") return months;
  const offM = intField(dr, "offsetMonths", 0);
  if (typeof offM === "object") return offM;
  const mtd = dr["mtd"] === true;
  const minDays = intField(dr, "minDays", 1);
  if (typeof minDays === "object") return minDays;
  if (minDays && !mtd) return { error: "dateRange.minDays needs mtd" };
  const dates: Record<"start" | "end", string | undefined> = { start: undefined, end: undefined };
  for (const k of ["start", "end"] as const) {
    const v = dr[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || !ISO_DATE.test(v) || Number.isNaN(Date.parse(v))) {
      return { error: `dateRange.${k} must be YYYY-MM-DD` };
    }
    dates[k] = v;
  }
  const { start, end } = dates;
  if (start && end && start > end) return { error: "dateRange.start is after dateRange.end" };
  if (mtd && (n || start || end)) return { error: "dateRange.mtd cannot be combined with lastNDays/start/end" };
  if (mtd && (offP || offD)) return { error: "dateRange offsets need lastNDays or start/end, not mtd" };
  // calendarMonths is a whole-month window: not mixable with a day-grain one,
  // and not with mtd — the CURRENT partial month is exactly what it excludes.
  if (months && (n || start || end || mtd)) {
    return { error: "dateRange.calendarMonths cannot be combined with lastNDays/start/end/mtd" };
  }
  if (months && (offP || offD)) {
    return { error: "dateRange.calendarMonths shifts back with offsetMonths, not offsetPeriods/offsetDays" };
  }
  if (offM && !months) return { error: "dateRange.offsetMonths needs calendarMonths" };
  if (offP && !n) return { error: "dateRange.offsetPeriods needs lastNDays" };
  if (offD && !(n || start || end)) return { error: "dateRange.offsetDays needs lastNDays or start/end" };
  if (n && (start || end)) return { error: "dateRange.lastNDays cannot be combined with start/end" };
  const out: MetricDateRange = {};
  if (mtd) out.mtd = true;
  if (minDays) out.minDays = minDays;
  if (n) out.lastNDays = n;
  if (offP) out.offsetPeriods = offP;
  if (offD) out.offsetDays = offD;
  if (months) out.calendarMonths = months;
  if (offM) out.offsetMonths = offM;
  if (start) out.start = start;
  if (end) out.end = end;
  return { dateRange: Object.keys(out).length ? out : undefined };
}

/** Days the window is shifted back: offsetPeriods × N + offsetDays. */
export function shiftDaysOf(dr: MetricDateRange | null | undefined): number {
  if (!dr) return 0;
  return (dr.offsetPeriods ?? 0) * (dr.lastNDays ?? 0) + (dr.offsetDays ?? 0);
}

/**
 * A dateRange in words, for the GATHERED REAL DATA label and the working
 * detail. A shifted window names the shift — "same day last week" for the
 * pulse-card default baseline, otherwise "<window>, D days earlier" — and
 * carries the concrete dates once the data service has echoed them
 * (meta.window), so the answer can head a baseline column with the date.
 * A calendarMonths window always LEADS with its resolved dates — naming the
 * months is the whole point of that form. Other unshifted windows keep their
 * short form ("last 7d", "MTD").
 */
export function describeDateRange(dr: MetricDateRange | null | undefined, window?: ResolvedWindow | null): string {
  if (!dr) return "";
  if (dr.mtd) return "MTD";
  const shift = shiftDaysOf(dr);
  const shown = windowText(window);
  if (dr.calendarMonths) {
    // A calendar window is worthless to the answer unless it NAMES the months
    // — "last month" is the phrasing that got July and August confused in the
    // first place — so the resolved dates lead, and the relative phrase only
    // stands in when the data service has not echoed them yet.
    const many = dr.calendarMonths > 1 ? `${dr.calendarMonths} complete calendar months` : "the last complete calendar month";
    const rel = dr.offsetMonths ? `${many}, ${dr.offsetMonths} month${dr.offsetMonths === 1 ? "" : "s"} earlier` : many;
    return shown ? `${shown} (${rel})` : rel;
  }
  if (dr.lastNDays) {
    if (!shift) return `last ${dr.lastNDays}d`;
    if (dr.lastNDays === 1 && shift === 7) {
      // Brand mode says what this twin is NOT: the 2-Oct brand eval's answers
      // called the same day last week the "expected" figure (f01).
      const not = getBrand() ? " — one earlier day, not the weekday baseline" : "";
      return shown ? `same day last week, ${shown}${not}` : `same day last week${not}`;
    }
    const base = dr.lastNDays === 1 ? "latest day" : `last ${dr.lastNDays}d`;
    return shown ? `${shown}, ${shift} days earlier` : `${base} shifted ${shift} days earlier`;
  }
  if (dr.start || dr.end) {
    const asked = dr.start && dr.end && dr.start === dr.end ? dr.start : `${dr.start ?? "…"} → ${dr.end ?? "latest"}`;
    if (!shift) return asked;
    return shown ? `${shown}, ${shift} days earlier than ${asked}` : `${asked} shifted ${shift} days earlier`;
  }
  return "";
}

/** A resolved window in words: one date when start === end, else a range. */
function windowText(window?: ResolvedWindow | null): string | null {
  if (!window) return null;
  if (window.start && window.end && window.start === window.end) return window.end;
  return `${window.start ?? "…"} → ${window.end ?? "latest"}`;
}

export interface MetricCall {
  /** Semantic table the metric lives under (e.g. "orders"). */
  table: string;
  /** Named dictionary metric — the normal path. */
  metric?: string;
  /** Dictionary-miss path: an inline simple spec, validated by the executor's allowlist.
   *  `preAggregate` makes it a two-stage formula — group + aggregate FIRST, then the
   *  outer aggregation across the groups (e.g. per-store SUM, then AVG across stores:
   *  the "average of the stores" ask the single-stage form cannot express).
   *
   *  `preAggregate.having` and `preAggregate.topK` are two DIFFERENT two-stage
   *  shapes (9-Sep) — GROUP FILTERS rather than aggregations. Both decide
   *  which groups qualify and then run the spec's own `aggregation`/`column`
   *  over every ROW belonging to a survivor, which is normally a DIFFERENT
   *  column from the deciding one:
   *    · `having` — a threshold on the group's own aggregate ("total DISCOUNT
   *      on orders above ₹2000 of NET SALES"): group, compute
   *      `having.aggregation(having.column)` per group, keep the groups whose
   *      value satisfies `op value`.
   *    · `topK` — a RANK ("total SALES of the top 5 SKUs by UNITS"): group,
   *      rank by `topK.aggregation(topK.column)`, keep the best/worst `k`. It
   *      is what a plain dimensioned call cannot do at scale — that returns
   *      EVERY entity for the answer model to sort, fine for 11 stores and
   *      wasteful/unreliable for 120 SKUs or thousands of customers.
   *  Both are mutually exclusive with a plain `preAggregate.aggregation`
   *  two-stage average: when either is set, `aggregation` on preAggregate
   *  itself is unused. They chain with each other (having narrows, topK then
   *  ranks what is left). */
  rawSpec?: {
    table: string;
    aggregation: string;
    column: string;
    filters?: FilterSpec[];
    preAggregate?: {
      groupBy: string[];
      /** Unused, and correctly omitted, when the call is a `having`/`topK`
       *  group filter rather than a two-stage average. */
      aggregation?: string;
      having?: { column: string; aggregation: string; op: FilterOp; value: number };
      topK?: { column: string; aggregation: string; direction: "asc" | "desc"; k: number };
    };
    /** Snapshot semantics (schema.ts MetricSpec.latestOnly): only the rows of
     *  the latest day inside the window. What the planner is taught to set on
     *  an inventory_snapshot rawSpec. */
    latestOnly?: boolean;
    /**
     * Safe division (16-Sep-2026) — the rawSpec ratio shape: the call's own
     * `aggregation(column)` divided by `divideBy.aggregation(divideBy.column)`,
     * over the SAME table/filters/groupBy/dateRange. Compiled to one DuckDB
     * expression (`agg(num) / NULLIF(agg(den), 0)`, metric_sql.run_simple) —
     * the executor does the division, never the planner or answer model, and
     * a zero denominator reads null, never Infinity or a 500. A dictionary
     * `kind:"ratio"` metric already has this (two `_run_spec` calls + a
     * Python zero guard in main.py); this is the same guarantee for a column
     * combination nobody has named as a metric yet. Not combinable with
     * `preAggregate` — the data service 400s that combination with the fix
     * named in the message. */
    divideBy?: { column: string; aggregation: string };
  };
  /**
   * Custom formula / free-form join (2-Oct-2026, derived-query.ts): a short
   * pipeline of named steps — filter, join, group, measure, window, select —
   * the data service compiles to one read-only statement. Used when no
   * dictionary metric or rawSpec can express the question: a measure the
   * user defines, an order sequence, a fact-to-fact semi-join. Carries its
   * own windows and filters inside its steps; `table` is "derived". The
   * result is labelled a custom formula, not a verified metric, and every
   * use is filed as a proposed metric.
   */
  derived?: DerivedCallSpec;
  dimension?: string[];
  filters?: FilterSpec[];
  dateRange?: MetricDateRange;
  /**
   * `latestOnly` placed on the CALL rather than inside rawSpec — the
   * v4_inventory_snapshot alwaysFilter says "latestOnly: true" without saying
   * where it goes, so a plan may carry it here. Honoured for a rawSpec call
   * exactly as rawSpec.latestOnly is (resolveSpec); nothing else reads it.
   */
  latestOnly?: boolean;
  /**
   * Rank this call's dimension groups by their period-over-period CHANGE and
   * keep only the top K — see TopKByChange. Needs `dimension` and
   * `dateRange`; the executor computes both windows, the delta and the
   * ranking in one statement.
   */
  topKByChange?: TopKByChange;
  /**
   * "Which X had NONE" — return every real value of the (single) dimension
   * from its canonical roster, left-joined against the filtered/aggregated
   * result, instead of only the values that HAVE rows. Misses come back as 0
   * for SUM/COUNT/COUNT_DISTINCT and null for AVG/MEDIAN/MAX/P<n>, flagged
   * `_noRows`, and the result carries `population` so the answer can state
   * the denominator. See semantic-layer/entity-populations.ts for why this
   * exists and which dimensions it covers.
   */
  includeZeros?: boolean;
  /**
   * With includeZeros: filters on the ROSTER's own table (e.g. one category's
   * SKUs), as opposed to `filters`, which scope the measurement and never the
   * roster.
   */
  populationFilters?: FilterSpec[];
  /**
   * Ordered-series post-transform: turn the per-dimension series this call
   * ALREADY returns into a running total. Deliberately no data-service
   * grammar — the executor's `dimension: ["date"]` result is exactly the
   * input a cumulative sum needs, already sorted ascending by key, so this is
   * applied here over rows that came back rather than compiled into SQL that
   * would have to be written (and kept in step) in the compiler too. Requires
   * exactly one dimension; each row keeps its own period figure as
   * `period_value` so the answer can show both columns.
   */
  cumulative?: boolean;
  /**
   * Ordered-series post-transform: an N-period MOVING AVERAGE of the series.
   * Unlike `cumulative` this is NOT purely local — the first displayed day's
   * average needs N-1 days of history from BEFORE the asked-for window — so
   * the fetched window is widened by N-1 days here, averaged, then trimmed
   * back to the window that was actually asked for. Requires exactly one
   * dimension, which must be the table's own DAY-grain date column (a
   * week/month-grain axis cannot be widened in days), and a dateRange with
   * lastNDays or an explicit start.
   */
  rollingWindow?: number;
  /**
   * RCA anomaly gate only: request the resolved metric's spec with a
   * call-time `baselineWindow` override instead of running it as normal —
   * sum of each date's own weekday-matched baseline expectation across the
   * latest N days (see schema.ts's MetricSpec and main.py's
   * _run_baseline_window). Applied recursively into both sides of a ratio
   * spec; a no-op on store_attr/not_computable (no date axis).
   */
  baselineWindow?: number;
  /** With baselineWindow: keep festival peak/post days IN the median pool
   * (the raw, calendar-naive expectation). Default excludes them — pairing
   * one call each way measures the festival's pull on the expectation. */
  baselineIncludeOccasions?: boolean;
  /**
   * Value-discovery bookkeeping (17-Sep-2026, ask-value-discovery-answer-first)
   * — marks a call `workflow-value-discovery.ts`'s SKU ambiguous-case answer-
   * first path added: one per candidate (the original filter narrowed to a
   * single confident match) plus one combined call (an `in` filter on every
   * shown candidate). `groupId` ties a set of these back together after
   * execution (`buildAmbiguousSkuDisclosure`, graph.ts's `answer` node) so
   * their REAL `state.gathered` values — never LLM arithmetic — become a
   * deterministic per-candidate table + total. Purely TS-side bookkeeping:
   * metric-tool.ts's outbound `/data/metric` POST body is built field by
   * field (never a spread of the whole call), so this is never sent on.
   */
  valueDiscoveryCandidate?: {
    groupId: string;
    /** Owner-words description ("the soy candle (₹669)"), or "Combined total" for the `combined` row. */
    label: string;
    /** `breakdown`: the combined filter over every shown candidate, keeping the planner's own dimension ("by store") — narrated by the answer, never a row in the disclosure table. */
    kind: "candidate" | "combined" | "breakdown" | "set" | "set-breakdown";
    /** The user's own phrase for the ambiguous product (17-Sep review fix: NOT the planner's own, possibly shorter, filter value) — for the table's closing line. */
    originalQuery: string;
    /** How many confident candidates were found in total (may exceed how many are shown when capped). */
    matchedCount: number;
    /** How many are actually shown as separate rows (<= matchedCount, capped). */
    shownCount: number;
    /**
     * The real sku_id this ROW is for — `kind: "candidate"` only, absent on
     * the `combined` row (no single id). 17-Sep review fix: finalize()'s
     * redaction guard uses this to replace any occurrence of this exact id
     * the answer model's own prose still names literally, with `label`
     * (never a bare id in user-facing text).
     */
    id?: string;
    /**
     * A short section header for the metric this row belongs to ("Units
     * Sold", "Net Sales (₹)") — 17-Sep, ask-value-discovery-multi-metric:
     * when two DIFFERENT metrics (e.g. units and net sales) both ask about
     * the same ambiguous SKU name, `groupId` alone used to merge both into
     * one undifferentiated block and silently drop one of the two combined
     * totals. `groupId` is now unique per (value, metric) pair, and this
     * label is what buildAmbiguousSkuDisclosure prints as each metric's own
     * sub-heading within the shared originalQuery block.
     */
    metricLabel?: string;
  };
}

/** One calendar-week reading beside a rolling 7-day scalar (meta.weekReadings, data service date_window.week_readings). */
export interface WeekReading {
  reading: "week_to_date" | "last_full_week" | "week_before_last";
  start: string;
  end: string;
  /** Days in the window: 7, or 1–6 for the week so far. */
  days: number;
  value: number | null;
}

/** A call the data service can read both ways: a scalar over exactly the last 7 days, no offset. */
export function wantsWeekReadings(call: MetricCall, dateRange: unknown): boolean {
  const dr = dateRange as Record<string, unknown> | null | undefined;
  if (!dr || typeof dr !== "object" || call.derived || (call.dimension ?? []).length || call.topKByChange) return false;
  const keys = Object.keys(dr).filter((k) => dr[k] !== undefined && dr[k] !== null && dr[k] !== 0);
  return keys.length === 1 && keys[0] === "lastNDays" && dr["lastNDays"] === 7;
}

function weekReadingsOf(raw: unknown): { weekReadings: WeekReading[] } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WeekReading[] = [];
  for (const x of raw as Record<string, unknown>[]) {
    if (!x || typeof x !== "object") continue;
    const reading = x["reading"];
    if (reading !== "week_to_date" && reading !== "last_full_week" && reading !== "week_before_last") continue;
    if (typeof x["start"] !== "string" || typeof x["end"] !== "string") continue;
    out.push({ reading, start: x["start"], end: x["end"], days: typeof x["days"] === "number" ? x["days"] : 7, value: typeof x["value"] === "number" ? x["value"] : null });
  }
  return out.length ? { weekReadings: out } : undefined;
}

/** A result against an earlier window of the same call, in the same units (ASK_DEFAULT_COMPARISON). */
export interface SameUnitsComparison {
  /** per_day: both figures per day (additive metric); ratio: the same ratio over each window; period: a distinct count against the previous period. */
  basis: "per_day" | "ratio" | "period";
  /** Absent for a dimensioned ratio (the comparison is per row). */
  own?: number;
  other?: number;
  ownDays: number;
  otherDays: number;
  /** own − other: per day, or (a percent ratio) percentage points. */
  change?: number;
  /** change ÷ other × 100; absent when other is 0. */
  changePct?: number;
  /** The comparison result's label. */
  otherLabel: string;
  /** The comparison window's dates. */
  otherWindow?: ResolvedWindow;
  /** The comparison's [dN] index. */
  otherIndex: number;
  /** A dimensioned result: the row columns the executor added (prior_per_day, share_pct …). */
  rowColumns?: string[];
}

export interface MetricResult {
  call: MetricCall;
  /** The calendar-week (Mon–Sun) readings beside a rolling 7-day scalar (fix 2; reading-lines.ts weekReadingLine). */
  weekReadings?: WeekReading[];
  /**
   * B8 (7-Oct-2026): the week rows the data's last day or the window's first
   * day cuts (clampPartialWeeks) — each labelled by its last day on record,
   * with the days it holds; reading-lines.ts partialWeekLine says them.
   */
  partialWeeks?: PartialWeek[];
  status: "ok" | "NOT_COMPUTABLE" | "error";
  /**
   * The rule that chose this result's window, in the owner's words (batch-4 s7,
   * peak-window.ts: "the peak week is the 7 days in August 2026 with the
   * highest net sales …"); finalize adds it as a "Read as:" line.
   */
  windowRule?: string;
  /** The window-year guard's reading (date-context.ts): "Read as: the question names no year, so August 2026 …". */
  yearRule?: string;
  /** The comparison side of a ranked formula, in the owner's words (batch-4 j5, comparison-side.ts: "Baseline: with no discount code, …"). */
  baseline?: string;
  value?: number | null;
  series?: Record<string, unknown>[];
  reason?: string;
  unblockedBy?: string;
  /**
   * Only set when status is "error" — distinguishes a mistake IN THE PLAN
   * (unknown table/metric/dimension, an invalid filter value like a bad
   * store_id) from an INFRA failure (data service unreachable, 5xx, rate
   * limited). The graph's plan-retry loop (graph.ts routeExecute) only
   * re-plans on "plan" — retrying an infra blip would waste the one bounded
   * retry on an equally-doomed second attempt against the same outage.
   */
  errorKind?: "plan" | "infra";
  /** Human-readable label for the prompt block. */
  label: string;
  /**
   * value − the twin call's value, when this call has an offset/baseline twin
   * in the same batch (see attachOffsetComparisons). Computed by the executor
   * so the answer never has to subtract two figures itself.
   */
  change?: number;
  /** change ÷ the twin's value × 100. Absent when the twin's value is 0. */
  changePct?: number;
  /** Label of the twin the change is against ("Net Sales (₹), same day last week"). */
  comparedTo?: string;
  /**
   * ASK_DEFAULT_COMPARISON: this result against the same call over an EARLIER
   * window of another length (the default comparison, or a calendar month
   * against the month before), in the same units — per day for an additive
   * metric, the same ratio for a ratio. Computed by the executor
   * (attachOffsetComparisons).
   */
  sameUnits?: SameUnitsComparison;
  /** The concrete dates the data service resolved the call's dateRange to (meta.window). */
  window?: ResolvedWindow;
  /** With topKByChange: the concrete dates of the COMPARISON window (meta.compareWindow). */
  compareWindow?: ResolvedWindow;
  /** A custom formula whose steps ran over different windows: each step's (meta.windows). */
  stepWindows?: StepWindow[];
  /** For an includeZeros call: the roster it was completed against (meta.population). */
  population?: ResolvedPopulation;
  /** Rows the breakdown dropped because their dimension key is NULL
   *  (meta.nullDropped). Set only when there were any — see NullDropped. */
  nullDropped?: NullDropped;
  /**
   * A rawSpec grouped result was cut to RAWSPEC_MAX_ROWS rows, biggest
   * groups first (meta.truncated — see metric_sql.run_simple's cap_rows).
   * Never set for a dictionary metric or a call that already carries
   * `preAggregate.topK`/`topKByChange` — those already bound their own row
   * count. `totalRows` is the TRUE number of groups, so the label and the
   * planner-facing note can say "N of M", not just "there is more".
   */
  truncated?: boolean;
  totalRows?: number;
  /**
   * The one-hop enrichment join(s) this call actually ran with
   * (findJoinForCall). Recorded so the working drawer's join path is the
   * executed one rather than the answer model's guess at it. Plural because a
   * call may now carry two parallel joins — see MAX_JOINS_PER_CALL.
   */
  joins?: JoinDescriptor[];
  /**
   * "supporting" — gathered OUTSIDE a root-cause investigation on a causal
   * turn (the agent loop's own run_metric / anomaly_check results, stamped at
   * its hand-off to the answer step: agent-engine.ts markSupportingEvidence).
   * gatheredDataBlock tags the line UNVERIFIED_TAG so rule 17 of the answer
   * prompt applies to it exactly as to an unverified driver: it may be stated
   * as a figure, never as a cause.
   */
  evidenceRole?: "supporting";
  /**
   * T7 — this call filtered by an earlier step's rows (a `call` valueFrom):
   * which step, and how many distinct values it supplied. `call` above is
   * the ORIGINAL planned call (valueFrom intact, no id list), so a stored
   * tile plan or a re-execution resolves it afresh; the working drawer reads
   * this to say "the 5 SKUs from step 1".
   */
  resolvedFrom?: { call: number; count: number };
  /**
   * Brand mode: for a COUNT_DISTINCT split by groups that can share members
   * (overlappingDistinct), the distinct count across ALL groups — the true
   * total, which the rows do not add up to.
   */
  distinctTotal?: number;
  /**
   * Brand mode: this one-day breakdown's rows carry `weekday_baseline` (the
   * group's median of its trailing 4 same weekdays) and `vs_baseline_pct`
   * (dayBreakdownWantsBaseline).
   */
  weekdayBaseline?: boolean;
  /** A derived query's output columns and what each one is (meta.columns) — printed under its label. */
  columns?: DerivedColumn[];
  /**
   * The executor sorted this entity breakdown by `value`, largest first
   * (2-Oct-2026, rankByValue) — the gathered block then states the ranking's
   * size, median and how many rows sit above it, so a table of ten says
   * "top 10 of 440", never "the full list".
   */
  ranked?: boolean;
  /**
   * The direction the rows run when the question or the reading asked for one
   * (answer-table.ts askedOrder, 5-Oct-2026): "asc" for "the lowest repeat
   * rate" / "fastest", "desc" for "the most". Unset: the executor's order
   * (largest first when `ranked`).
   */
  rankDir?: "asc" | "desc";
  /**
   * A ratio metric's own numerator and denominator (2-Oct-2026, data service
   * `ratioParts`): a scalar's here, a breakdown's as `numerator` /
   * `denominator` on every row. The count quoted beside a rate is its
   * denominator — PilotStore g07 put 551 all-time customers beside a 60-day rate
   * whose base was 227.
   */
  ratioParts?: { numerator: number | null; denominator: number | null };
  /** What a ratio's numerator and denominator count, in words, and its scale (100 = a percentage). */
  ratioBasis?: { numerator: string; denominator: string; scale: number };
}

/**
 * The one "not a cause" tag, shared with rca-engine.ts's STANDING_TAG so an
 * agent-gathered line and an unverified investigation item read the same to
 * rule 17 (pipeline-steps.ts) and cannot drift apart.
 */
export const UNVERIFIED_TAG = "[UNVERIFIED — not cause-eligible]";

/** The rawSpec's formula in words, for the label. A group-filter call
 *  (`having`/`topK`) is spelled out as the filter it is — the ad-hoc-formula
 *  disclosure the answer has to make ("total sales of the 5 sku_ids with the
 *  highest SUM(units)") is only honest if the label says which entities
 *  survived and what selected them, and `preAggregate.aggregation` is absent
 *  on those shapes, so the two-stage wording would otherwise read
 *  "per-sku_id undefined of …". */
function rawSpecLabel(raw: NonNullable<MetricCall["rawSpec"]>, uploads?: UploadTable[]): string {
  const pre = raw.preAggregate;
  // A session upload is named by its FILE ("upload promo-list.xlsx"), never
  // by the bare upload_x the answer would otherwise echo into prose.
  const up = findUploadTable(uploads, raw.table);
  const tableName = up ? `upload ${up.name}` : raw.table;
  const measured = `raw:${raw.aggregation}(${tableName}.${raw.column})`;
  // divideBy is mutually exclusive with preAggregate (resolveSpec rejects the
  // combination before this can run), so it never has to compete with the
  // pre?.* branches below for which wording wins.
  if (raw.divideBy) {
    return `${measured} ÷ ${raw.divideBy.aggregation}(${raw.divideBy.column}) [zero denominator → null]`;
  }
  if (pre?.having) {
    const h = pre.having;
    return `${measured} over the ${pre.groupBy.join("+")} whose ${h.aggregation}(${h.column}) ${h.op} ${h.value}`;
  }
  if (pre?.topK) {
    const t = pre.topK;
    const side = t.direction === "asc" ? "lowest" : "highest";
    return `${measured} over the ${t.k} ${pre.groupBy.join("+")} with the ${side} ${t.aggregation}(${t.column})`;
  }
  if (pre?.aggregation) {
    return `raw:${raw.aggregation}(per-${pre.groupBy.join("+")} ${pre.aggregation} of ${tableName}.${raw.column})`;
  }
  return measured;
}

/**
 * One filter in words, for the GATHERED REAL DATA label. The valueless ops
 * print as just `column is_null` — `JSON.stringify(undefined)` is the string
 * "undefined", which would have read as a filter against a literal value.
 */
export function describeFilter(f: FilterSpec, uploads?: UploadTable[]): string {
  if (VALUELESS_FILTER_OPS.has(f.op)) return `${f.column} ${f.op}`;
  // A valueFrom filter (T11) names the FILE and the row count, never the ids —
  // "filtered by 312 SKU from "promo-list.xlsx"" is what the answer narrates.
  if (isUploadRef(f.valueFrom)) {
    const up = findUploadTable(uploads, f.valueFrom.upload);
    return up
      ? `${f.column} filtered by ${up.rowCount} ${f.valueFrom.column} from ${JSON.stringify(up.name)}`
      : `${f.column} in ${f.valueFrom.upload}.${f.valueFrom.column}`;
  }
  // A dependent step (T7) names the STEP and how many values it supplied —
  // "sku_id in the 5 values step 1 [d0] returned" — never the ids, which the
  // executor substituted (the resolved filter still carries the count).
  if (isCallRef(f.valueFrom)) {
    const n = Array.isArray(f.value) ? f.value.length : undefined;
    return n === undefined
      ? `${f.column} in the values ${stepName(f.valueFrom.call)} returns`
      : `${f.column} in the ${n} value${n === 1 ? "" : "s"} ${stepName(f.valueFrom.call)} returned`;
  }
  return `${f.column} ${f.op} ${JSON.stringify(f.value)}`;
}

/**
 * The "— top 5 by increase vs 2026-07-11 → 2026-08-09" tail. Naming the
 * comparison window by its real dates (once the data service has echoed
 * them) is the point: the answer has to be able to say what "prior" was.
 */
function topKText(t: TopKByChange, compareWindow?: ResolvedWindow | null): string {
  const dir = t.direction === "decrease" ? "decrease" : t.direction === "absolute" ? "absolute change" : "increase";
  const vs = windowText(compareWindow) ?? `${t.compareOffsetDays} days earlier`;
  return ` — top ${t.k} by ${dir} vs ${vs}`;
}

function labelFor(
  call: MetricCall,
  window?: ResolvedWindow | null,
  compareWindow?: ResolvedWindow | null,
  latestSnapshot = false,
  /** A rawSpec grouped result the data service capped (meta.truncated/
   *  totalRows) — shown/total row counts, so the label spells out exactly
   *  what was cut rather than leaving the planner to guess whether it saw
   *  everything. */
  rowCap?: { shown: number; total: number } | null,
  /** This turn's session upload tables (T11) — so an upload is named by its file, not upload_x. */
  uploads?: UploadTable[],
): string {
  if (call.derived && typeof call.derived.name === "string") return derivedLabel(call.derived, window);
  const base = call.metric ? `${call.table}.${call.metric}` : call.rawSpec ? rawSpecLabel(call.rawSpec, uploads) : "raw:?";
  // The ordered-series transforms change what `value` MEANS on every row, so
  // the label has to say so — the answer model reads this line to decide what
  // it is narrating, and "net sales by date" over running totals would be
  // narrated as daily figures.
  const transform = call.cumulative
    ? " — cumulative running total"
    : call.rollingWindow
      ? ` — ${call.rollingWindow}-day moving average`
      : "";
  const dims = call.dimension?.length
    ? ` by ${call.dimension.join(", ")}${call.includeZeros ? " (EVERY one, zero-filled)" : ""}`
    : "";
  // The concrete dates are spelled out for a SHIFTED window (a baseline call
  // — "Same day last week, 2026-08-25" as a column head) and for a CALENDAR
  // window, where naming the months IS the point: "last month" is the phrase
  // that got July answered as August. An ordinary unshifted day window keeps
  // its short form.
  const wantsDates = shiftDaysOf(call.dateRange) > 0 || !!call.dateRange?.calendarMonths;
  const drText = describeDateRange(call.dateRange, wantsDates ? window : null);
  // A snapshot table is read as ONE snapshot (meta.latestSnapshot): with no
  // dateRange the latest, named with its day ("as of 2026-08-08"); with one,
  // the latest inside it — "last 7d" alone would read as a 7-day total.
  const dr = drText
    ? latestSnapshot
      ? ` (latest snapshot in ${drText})`
      : ` (${drText})`
    : latestSnapshot && window?.end
      ? ` (latest snapshot, ${window.end})`
      : "";
  // The data edge, stated on the label itself. A window that runs past the
  // last day on record covers less than it names, and the answer reads this
  // line — see the PARTIAL WINDOWS rule in the answer prompt.
  const partial =
    window?.truncatedToLatest && window.latest
      ? ` — PARTIAL: data only runs to ${window.latest}, so these figures are up to ${window.latest}, not the full window asked for`
      : window?.clampedToCoverage && window.start && window.end
        ? ` — PARTIAL: the session data covers only ${window.coverageFrom ?? window.start} to ${window.coverageTo ?? window.end}, so these figures are for ${window.start} to ${window.end}, not the full window asked for (${window.requestedStart ?? "?"} to ${window.requestedEnd ?? "?"})`
        : !call.dateRange && window?.coverageFrom && window.coverageTo
          ? ` (every day the session data covers: ${window.coverageFrom} to ${window.coverageTo})`
          : "";
  const filters = call.filters?.length
    ? ` where ${call.filters.map((f) => describeFilter(f, uploads)).join(" & ")}`
    : "";
  const topK = call.topKByChange ? topKText(call.topKByChange, compareWindow) : "";
  // The row cap (16-Sep-2026): a plan-visible note, not a silent trim — the
  // planner/agent has to see it to know a topK or a filter would show more,
  // rather than reading `shown` rows as the whole breakdown.
  const truncated = rowCap
    ? ` — result truncated to ${rowCap.shown} of ${rowCap.total} rows, biggest first; add topK or a filter to see a different slice`
    : "";
  return `${base}${dims}${transform}${dr}${filters}${topK}${partial}${truncated}`;
}

/**
 * Apply a call-time baselineWindow override — recurses into both sides of
 * a ratio (sum of windowed numerator ÷ sum of windowed denominator, same
 * convention every ratio metric already uses); a no-op on store_attr/
 * not_computable, which have no date axis for the executor to window.
 */
function withBaselineWindow(spec: MetricSpec, days: number, includeOccasions?: boolean): MetricSpec {
  if (spec.kind === "simple") {
    return { ...spec, baselineWindow: days, ...(includeOccasions ? { includeOccasionDays: true } : {}) } as MetricSpec;
  }
  if (spec.kind === "ratio") {
    return {
      ...spec,
      numerator: withBaselineWindow(spec.numerator, days, includeOccasions),
      denominator: withBaselineWindow(spec.denominator, days, includeOccasions),
    };
  }
  return spec;
}

type RawSpec = NonNullable<MetricCall["rawSpec"]>;

/**
 * Find the dictionary metric a rawSpec `column` is naming, if any. Looks in
 * the call's own semantic table first (a "table." prefix on the name picks
 * that table instead), then across every table for a UNIQUE simple metric
 * whose real table is the rawSpec's. A name that is a DECLARED column of the
 * call's table is a column, never a metric.
 */
function findMetricNamedBy(semanticTable: string, raw: RawSpec): { table: string; metric: MetricDef } | undefined {
  let name = raw.column;
  let home = semanticTable;
  const dot = name.indexOf(".");
  if (dot > 0 && SEMANTIC_LAYER.tables[name.slice(0, dot)]) {
    home = name.slice(0, dot);
    name = name.slice(dot + 1);
  }
  const homeTable = SEMANTIC_LAYER.tables[home];
  if (homeTable?.columns.some((c) => c.name === name)) return undefined;
  const own = homeTable?.metrics.find((m) => m.name === name);
  if (own) return { table: home, metric: own };
  const elsewhere = Object.values(SEMANTIC_LAYER.tables).flatMap((t) =>
    t.metrics
      .filter((m) => m.name === name && m.spec.kind === "simple" && m.spec.table === raw.table)
      .map((m) => ({ table: t.name, metric: m })),
  );
  return elsewhere.length === 1 ? elsewhere[0] : undefined;
}

/**
 * A rawSpec whose `table` is really the SEMANTIC name rather than the real
 * table behind it ("products" for dim_sku, "v4_trading_day" for
 * agg_trading_day). The planner is told rawSpec.table is the REAL table, but
 * every reference block in its prompt NAMES tables semantically, so it reaches
 * for the name it was shown — and the data service, whose allowlist is the
 * real universe, 400s with "unknown table 'products'". Observed 9-Sep on three
 * separate catalogue questions ("how many SKUs have 'gift' in their name",
 * "how many active SKUs have no character IP"), each answered "I cannot
 * compute this".
 *
 * Rewrite it from the semantic table's own realSource — the same one-place
 * mapping findJoinPath already resolves joins through, so this cannot invent
 * a table the layer does not declare. A name that is already real (every
 * table whose semantic key IS its file name, e.g. sales_sku_day) is a no-op,
 * and an undeclared name passes through to the executor's honest 400.
 */
function resolveRawSpecTable(raw: RawSpec): RawSpec {
  const t = SEMANTIC_LAYER.tables[raw.table];
  if (!t?.realSource) return raw;
  // A MULTI-SOURCE realSource has no single real table (rawTableName returns
  // null rather than picking whichever file is last) — leave the name alone
  // rather than guess one.
  const real = rawTableName(t.realSource);
  return !real || real === raw.table ? raw : { ...raw, table: real };
}

/**
 * Guard 3 (15-Sep) — a change of measure on a raw fallback. On lat-wf-journeys
 * the agent recovered an 8-week trend by falling back from the dictionary
 * metric (the p75 of page_load_ms) to a raw AVG(page_load_ms), and the answer
 * set the two side by side without saying they are on different scales.
 *
 * Returns the note to attach when `call` is a rawSpec AND the dictionary has
 * a metric for the same column that aggregates it differently; undefined
 * otherwise. The counterpart is found, in order: a metric the column's own
 * `meaning` names ("read percentiles (mobile_page_load_percentile), never the
 * average"), a simple metric over the same real column, a registry metric
 * whose formula aggregates the column ("QUANTILE(page_load_ms)"). Pure, and
 * derived from the call alone, so it survives every re-execution of the
 * ledger and reads the same for both engines.
 */
export function rawFallbackNote(call: MetricCall): string | undefined {
  if (call.metric || !call.rawSpec) return undefined;
  const raw = resolveRawSpecTable(call.rawSpec);
  const agg = String(raw.aggregation ?? "").toUpperCase();
  if (!agg || !raw.column) return undefined;
  const homes = Object.values(SEMANTIC_LAYER.tables).filter(
    (t) => t.name === call.table || (t.realSource && rawTableName(t.realSource) === raw.table),
  );
  const named = homes.flatMap((t) => {
    const meaning = t.columns.find((c) => c.name === raw.column)?.meaning ?? "";
    const tokens = new Set(meaning.split(/[^a-z0-9_]+/i));
    return t.metrics.filter((m) => tokens.has(m.name));
  });
  const simple = homes.flatMap((t) => t.metrics.filter((m) => m.spec.kind === "simple" && m.spec.column === raw.column && m.spec.table === raw.table));
  const formula = homes.flatMap((t) => t.metrics.filter((m) => m.spec.kind === "registry" && m.formulaDescription.includes(`(${raw.column})`)));
  const m = [...named, ...simple, ...formula][0];
  if (!m) return undefined;
  let dictionary: string;
  let same: boolean;
  if (m.spec.kind === "simple") {
    dictionary = `${String(m.spec.aggregation).toUpperCase()}(${m.spec.column})${m.spec.preAggregate ? ` over per-${m.spec.preAggregate.groupBy.join("+")} ${String(m.spec.preAggregate.aggregation).toUpperCase()}` : ""}`;
    same = String(m.spec.aggregation).toUpperCase() === agg && !m.spec.preAggregate && !raw.preAggregate;
  } else {
    const head = m.formulaDescription.split(/ — |; |\. /)[0]!.trim();
    const pct = /\bdefault (p\d+|median)\b/i.exec(m.formulaDescription)?.[1]?.toLowerCase();
    dictionary = `${head.length > 110 ? `${head.slice(0, 109)}…` : head}${pct ? `, ${pct} by default` : ""}`;
    same = !raw.preAggregate && (head.toUpperCase().startsWith(`${agg}(`) || (pct !== undefined && pct === agg.toLowerCase()));
  }
  if (same) return undefined;
  const measured = `${agg}(${raw.column})${raw.preAggregate ? ` (two-stage, per ${raw.preAggregate.groupBy.join("+")})` : ""}`;
  return `computed as ${measured} from raw rows; the dictionary metric ${m.name} (${m.displayName}) is ${dictionary}, so the two are not on the same scale`;
}

type TopK = NonNullable<NonNullable<RawSpec["preAggregate"]>["topK"]>;

/**
 * The RANKING column of a `preAggregate.topK` may name a dictionary metric
 * for exactly the reason the outer `column` may — the planner's semantic
 * index lists metrics, never columns, so "the top 5 SKUs by units sold"
 * naturally comes back as `topK.column: "sku_units"` rather than `"units"`.
 * Resolve it from the metric's own spec, the same way and for the same
 * reason (9-Sep: the outer name was resolved and this one was not, so
 * "total sales of the top 5 SKUs by units" 400'd with "preAggregate.topK
 * column 'sku_units' not on table 'sales_sku_day'", and the bounded re-plan's
 * "fix" — dropping topK altogether — then failed a second time with "unknown
 * preAggregate aggregation None").
 *
 * Returns the resolved topK, `undefined` when there is nothing to resolve
 * (no topK, or a real column), or a plan error the bounded re-plan feeds
 * back to the planner.
 */
function resolveTopKMetricName(semanticTable: string, raw: RawSpec): TopK | { error: string } | undefined {
  const topK = raw.preAggregate?.topK;
  if (!topK) return undefined;
  const hit = findMetricNamedBy(semanticTable, { ...raw, column: topK.column });
  if (!hit) return undefined;
  const ref = `${hit.table}.${hit.metric.name}`;
  const fix = `rank by one of ${raw.table}'s real columns instead`;
  const s = hit.metric.spec;
  if (s.kind !== "simple") {
    return { error: `preAggregate.topK.column "${topK.column}" is the ${s.kind} metric ${ref}, not a column — ${fix}` };
  }
  if (s.preAggregate || s.sameWeekdayWindowDays || s.baselineWindow) {
    return { error: `preAggregate.topK.column "${topK.column}" names ${ref}, which is already a multi-stage metric — ${fix}` };
  }
  if (s.filters?.length) {
    // A standing filter belongs to the RANKING sub-aggregate alone, and the
    // executor filters `rows` once, ahead of BOTH stages — so honouring it
    // here would silently re-scope the outer number too ("net sales of the
    // top 5 SKUs" quietly becoming "net sales of the top 5 SKUs, discounted
    // lines only"). A wrong number that looks right is the one outcome worth
    // refusing for, so this is a plan error, not a merge.
    return {
      error: `preAggregate.topK.column "${topK.column}" names ${ref}, whose standing filters would also re-scope the outer aggregate — ${fix}`,
    };
  }
  // The metric's OWN aggregation ranks the groups: the planner named the
  // metric because it means "that metric per group", and SUM(units) is what
  // sku_units IS. Leaving the planner's guess in place would let the ranking
  // and the name disagree.
  return { ...topK, column: s.column, aggregation: s.aggregation };
}

/**
 * A rawSpec whose `column` is really a DICTIONARY METRIC NAME. The planner's
 * semantic index lists metrics, never columns (order_lines shows only
 * `category_sales`, not `sales_inr`), so an aggregate-of-aggregate plan —
 * "AVG across categories of the per-category SUM" — naturally names the
 * metric as the thing being summed. The data service then 400s ("unknown
 * column 'category_sales'") and the answer says the average could not be
 * computed (3-Sep, pulse-context "category sales with an average row").
 *
 * Resolve it here FROM THE METRIC'S OWN SPEC — same real table, same
 * column, same standing filters — so this stays one computation of that
 * metric with an extra aggregation on top, never a second definition:
 *  - with preAggregate, the inner stage takes the METRIC's aggregation
 *    (per-group value = the metric); the planner's outer aggregation runs
 *    across the groups.
 *  - only a plain simple metric qualifies. Ratio/registry/not_computable
 *    have no single column, and a metric that is itself two-stage
 *    (preAggregate / baseline windows) can't take a third stage — those
 *    return a plan error naming the fix, which the bounded re-plan feeds
 *    back to the planner instead of the data service's bare 400.
 * A column name that is not a metric passes through untouched.
 */
export function resolveRawSpecMetricName(semanticTable: string, raw: RawSpec): RawSpec | { error: string } {
  // The ranking column resolves INDEPENDENTLY of the outer one — a rawSpec
  // may name a real column outside and a metric inside, or the reverse, so
  // this cannot sit behind the `!hit` early return below.
  const resolvedTopK = resolveTopKMetricName(semanticTable, raw);
  if (resolvedTopK && "error" in resolvedTopK) return resolvedTopK;
  const pre = raw.preAggregate;

  const hit = findMetricNamedBy(semanticTable, raw);
  // Outer column is a real one: nothing else changes, and the group filter
  // (`having`/`aggregation`) is left exactly as planned rather than rebuilt.
  if (!hit) return resolvedTopK && pre ? { ...raw, preAggregate: { ...pre, topK: resolvedTopK } } : raw;
  const ref = `${hit.table}.${hit.metric.name}`;
  const s = hit.metric.spec;
  if (s.kind !== "simple") {
    return {
      error: `rawSpec.column "${raw.column}" is the ${s.kind} metric ${ref}, not a column — call it with "metric": "${hit.metric.name}" instead of rawSpec`,
    };
  }
  if (s.preAggregate || s.sameWeekdayWindowDays || s.baselineWindow) {
    return {
      error: `rawSpec.column "${raw.column}" names ${ref}, which is already a multi-stage metric — call it with "metric": "${hit.metric.name}" (add a dimension for a per-entity breakdown) instead of wrapping it in rawSpec`,
    };
  }
  const filters = [...(s.filters ?? []), ...(raw.filters ?? [])];
  return {
    ...raw,
    table: s.table,
    column: s.column,
    filters: filters.length ? filters : undefined,
    // The metric's own snapshot semantics travel with it, same as its
    // standing filters — a latest-snapshot metric wrapped in rawSpec must not
    // quietly become the sum of every snapshot.
    ...(s.latestOnly || raw.latestOnly ? { latestOnly: true } : {}),
    // A GROUP FILTER (`having`/`topK`) is carried through UNCHANGED, and keeps
    // the filter it is: rebuilding preAggregate as a plain {groupBy,
    // aggregation} two-stage here would silently drop the condition and answer
    // "total sales of ALL SKUs" to a "top 5 SKUs" question, or "total discount
    // on ALL orders" to an "orders above ₹2000" one. The inner `aggregation`
    // is only the metric's own when this really is the aggregate-of-aggregate
    // shape. A topK is carried through with its RANKING column resolved.
    preAggregate: pre
      ? pre.having || pre.topK
        ? {
            groupBy: pre.groupBy,
            ...(pre.having ? { having: pre.having } : {}),
            ...(pre.topK ? { topK: resolvedTopK ?? pre.topK } : {}),
          }
        : { groupBy: pre.groupBy, aggregation: s.aggregation }
      : undefined,
  };
}

/**
 * Resolve a call to the executable spec the data service runs. Exported for
 * unit tests. `joinSupplied` names dimensions that don't need to appear in
 * the table's own declared list because executeOne already found (and will
 * attach) a join that brings them in — see findJoinPath in schema.ts.
 * Omitted/empty for every existing caller, so behavior is unchanged unless a
 * caller opts in.
 */
export function resolveSpec(call: MetricCall, joinSupplied?: ReadonlySet<string>): MetricSpec | { error: string } {
  let spec: MetricSpec;
  // includeZeros' shape rules, checked here so a "which X had none" plan that
  // cannot be honoured is a PLAN error the graph re-plans from — with the
  // supported list in the message — instead of a 400 the answer then narrates
  // around. The data service re-checks all of this; it is the authority.
  if (call.includeZeros) {
    const dims = call.dimension ?? [];
    if (dims.length !== 1) {
      return {
        error: `includeZeros needs exactly one dimension — the entity whose full list should be completed (got ${JSON.stringify(dims)})`,
      };
    }
    if (!hasEntityPopulation(dims[0]!)) {
      return {
        error: `includeZeros is not available for dimension "${dims[0]}" — supported: ${entityPopulationNames().join(", ")}`,
      };
    }
    if (call.baselineWindow) {
      return { error: "includeZeros cannot be combined with baselineWindow — an entity with no rows has no weekday-matched expectation, not a zero one" };
    }
    if (call.topKByChange) {
      return { error: "includeZeros cannot be combined with topKByChange — one completes the roster, the other cuts it to the top K movers; run them as separate calls" };
    }
  } else if (call.populationFilters?.length) {
    return { error: 'populationFilters only apply with "includeZeros": true' };
  }
  // Brand gating (capability-gate.ts): a raw-column read of a table this
  // brand has no data for is NOT_COMPUTABLE with the unblocker, the same as a
  // gated named metric. Never taken in legacy mode.
  // Likewise a raw read of a COLUMN that backs only gated metrics (cost
  // columns behind a gated margin), checked on the rawSpec as planned here
  // and again below once a metric-named column has resolved.
  const capabilityGated = call.rawSpec
    ? capabilityGatedSpec([call.table, call.rawSpec.table]) ?? capabilityGatedColumnSpec([call.table], call.rawSpec)
    : null;
  if (capabilityGated) return capabilityGated;
  if (call.rawSpec) {
    // An aggregate of a file the user attached (T11) is not a gap in the
    // dictionary: the table is theirs, lives a day, and its name is a hash.
    // Logged as a miss it would surface on /metrics as "SUM(upload_9e84….
    // Target)", a metric request nobody can approve.
    if (!isUploadTableName(call.rawSpec.table)) {
      // Dictionary miss — log it: this is the promotion backlog.
      logger.warn({ rawSpec: call.rawSpec, dimension: call.dimension }, "ask-metric: dictionary-miss raw spec used");
      // T5 (27-Sep) — the same miss, made durable: one rawspec_gap row per use,
      // keyed on the formula shape, so recurring shapes surface as pre-filled
      // metric requests on /metrics (rawspec-gap-ledger.ts). Loaded lazily and
      // fire-and-forget: never awaited, never throws, safe without a database.
      void import("./rawspec-gap-ledger.js").then((m) => m.recordRawSpecUse({ call })).catch(() => undefined);
    }
    // divideBy (16-Sep-2026) is a PLAIN single-stage shape — same reason
    // includeZeros/topKByChange refuse a baselineWindow above: each of these
    // has its own aggregation machinery, and silently ignoring one of two
    // requested transforms would answer a question nobody asked. Caught here
    // as a plan error (the bounded re-plan can fix it) rather than left to
    // the data service's 400 on the same combination.
    if (call.rawSpec.divideBy && (call.rawSpec.preAggregate || call.baselineWindow || call.topKByChange || call.includeZeros)) {
      return {
        error:
          "rawSpec.divideBy only supports a single-stage aggregate over groupBy/filters/dateRange — not combined with preAggregate, baselineWindow, topKByChange or includeZeros",
      };
    }
    // The TABLE resolves first: findMetricNamedBy matches a metric's own
    // spec.table against this one, so a semantic name here would also stop
    // the column from resolving. A SESSION UPLOAD (T11, upload_<12hex>) is
    // not a semantic table's real source and names no dictionary metric —
    // it runs raw exactly as written (the data service resolves it for its
    // owner; checkFilterValues already confirmed it is one of this turn's).
    const raw = isUploadTableName(call.rawSpec.table)
      ? call.rawSpec
      : resolveRawSpecMetricName(call.table, resolveRawSpecTable(call.rawSpec));
    if ("error" in raw) return raw;
    const columnGated = capabilityGatedColumnSpec([call.table, call.rawSpec.table], raw);
    if (columnGated) return columnGated;
    // After the metric name resolved: a raw spec that names a dictionary
    // metric has just been given that metric's own grain filter.
    const mixedGrain = rawSpecGrainError(call, raw);
    if (mixedGrain) return { error: mixedGrain };
    spec = {
      kind: "simple",
      table: raw.table,
      aggregation: raw.aggregation as never,
      column: raw.column,
      filters: raw.filters,
      // Two-stage ad-hoc formula (e.g. AVG across per-store SUMs). The data
      // service validates groupBy columns and the aggregation name itself
      // (main.py _metric_400s unknowns) — same allowlist as everything else.
      preAggregate: raw.preAggregate as never,
      // Snapshot semantics. This spec is rebuilt field by field, and until
      // 15-Sep latestOnly was not one of the fields: the planner set it on
      // every inventory_snapshot rawSpec and the executor never saw it, so
      // "dead stock for 90+ days" summed all 540 snapshots (₹76 Cr, truth
      // ₹63 L). The data service now also defaults a snapshot call with no
      // dateRange to the latest snapshot; this keeps the flag's own meaning
      // (latest day INSIDE a window) for calls that do carry one.
      ...(raw.latestOnly || call.latestOnly ? { latestOnly: true } : {}),
      // Safe division — passed straight through to the data service, which
      // does the actual `agg(num) / NULLIF(agg(den), 0)` (see schema.ts's
      // MetricSpec.divideBy and metric_sql.run_simple). Never resolved
      // against a dictionary metric name the way `column`/preAggregate.topK
      // are — a minimal shape needs a real column on both sides.
      ...(raw.divideBy ? { divideBy: raw.divideBy as never } : {}),
    };
  } else {
    const table = SEMANTIC_LAYER.tables[call.table];
    if (!table) return { error: `unknown semantic table "${call.table}"` };
    // The planner is told "metric" is the bare dictionary name, but every
    // reference block in its prompt (registry index, semantic index) DISPLAYS
    // metrics as "table.metric" — models sometimes echo that compound form
    // back even though table is already given separately. Strip a redundant
    // "<table>." prefix rather than let a well-formed call fail to resolve.
    const metricName =
      call.metric && call.metric.startsWith(`${call.table}.`)
        ? call.metric.slice(call.table.length + 1)
        : call.metric;
    const metric = table.metrics.find((m) => m.name === metricName);
    if (!metric) return { error: `unknown metric "${call.table}.${call.metric}"` };
    // Dimension validity is checked here in code against the declared list —
    // plus the virtual dimensions the executor materialises (month, channel)
    // and this ONE metric's own extraDimensions (e.g. "period" on the
    // *_by_period web-flow metrics — a label their registry function invents
    // at query time, valid for them alone, so it is not in the table's
    // general dimensions list and would wrongly pass every other metric on
    // the table if it were): the planner is explicitly taught the table-wide
    // and virtual ones, so rejecting them here turned every channel-split
    // plan into a "failed to execute" (1-Sep).
    for (const d of call.dimension ?? []) {
      if (
        !table.dimensions.includes(d) &&
        !joinSupplied?.has(d) &&
        !isVirtualDimension(call.table, d) &&
        !metric.extraDimensions?.includes(d)
      ) {
        const valid = [...table.dimensions, ...(metric.extraDimensions ?? [])];
        return { error: `dimension "${d}" is not valid for ${call.table}.${metricName} (valid: ${valid.join(", ")})` };
      }
    }
    spec = metric.spec;
  }
  // A ratio's completed roster would be 0/0, and a registry function owns its
  // own result shape — neither has an honest zero-fill. Name the way out (the
  // underlying count/sum metric) rather than let the planner keep retrying.
  if (call.includeZeros && spec.kind !== "simple" && spec.kind !== "not_computable") {
    return {
      error: `includeZeros is only supported for a simple metric; ${call.table}.${call.metric} is a ${spec.kind} one — call the underlying count/sum metric with includeZeros to find the entities with none`,
    };
  }
  return call.baselineWindow ? withBaselineWindow(spec, call.baselineWindow, call.baselineIncludeOccasions) : spec;
}

/**
 * Fix up FK-style dimension filters (store_id/drop_id/campaign_id and their
 * display-name aliases) before validation/execution — see
 * dimension-resolver.ts. Handles two failure shapes the planner produces:
 *  - the RIGHT column, a guessed/wrong VALUE (e.g. store_id="malleshwaram"
 *    instead of the real "s6" — the original store_id bug)
 *  - the WRONG column entirely (e.g. store_name on a table that only has
 *    store_id — board-01, 24-Aug eval: silently dropped the store scope
 *    and returned the network-wide total instead of erroring)
 * A value that can't be confidently resolved is rejected loudly here,
 * before the network call, rather than silently matching zero rows or
 * (worse) silently matching everything.
 */
async function resolveKnownDimensionFilters(
  call: MetricCall,
): Promise<{ call: MetricCall; notes: string[] } | { error: string }> {
  const notes: string[] = [];

  async function fixFilters(filters: FilterSpec[] | undefined): Promise<FilterSpec[] | undefined | { error: string }> {
    if (!filters?.length) return filters;
    const out: FilterSpec[] = [];
    for (const f of filters) {
      // Ops whose value is NOT an entity reference pass through untouched.
      //  - is_null/is_not_null carry no value at all;
      //  - `contains` carries a SUBSTRING. Resolving it would be actively
      //    wrong: {sku_name contains "bottle"} would be rewritten to a
      //    single sku_id equality (sku_name is a declared alias column of the
      //    sku family), turning "every SKU with 'bottle' in the name" into
      //    "one particular SKU" — or, worse, rejected as "not a real value".
      //  - a boolean (is_current eq true) is not an id either.
      //  - a valueFrom filter (T11) carries no value here at all — the list
      //    lives in a session upload table and is resolved in SQL; the
      //    column/upload checks are checkFilterValues' job.
      if (VALUELESS_FILTER_OPS.has(f.op) || f.op === "contains" || typeof f.value === "boolean" || f.valueFrom) {
        out.push(f);
        continue;
      }
      const isMulti = f.op === "in" && Array.isArray(f.value);
      const values: (string | number)[] = isMulti ? (f.value as (string | number)[]) : [f.value as string | number];
      let column = f.column;
      const resolvedValues: (string | number)[] = [];
      for (const v of values) {
        const resolution = await resolveDimensionFilter(f.column, v);
        if (resolution === "unresolved") {
          const valid = await validIdsForColumn(f.column);
          return {
            error: `${f.column} ${JSON.stringify(v)} is not a real value — valid ids: ${(valid ?? []).join(", ")}`,
          };
        }
        if (resolution) {
          column = resolution.column;
          resolvedValues.push(resolution.value);
          notes.push(resolution.note);
        } else {
          resolvedValues.push(v);
        }
      }
      out.push({ ...f, column, value: isMulti ? resolvedValues : resolvedValues[0] });
    }
    return out;
  }

  const filters = await fixFilters(call.filters);
  if (filters && "error" in filters) return filters;
  const rawFilters = await fixFilters(call.rawSpec?.filters);
  if (rawFilters && "error" in rawFilters) return rawFilters;

  if (!notes.length) return { call, notes };
  return {
    call: {
      ...call,
      filters: filters as FilterSpec[] | undefined,
      rawSpec: call.rawSpec ? { ...call.rawSpec, filters: rawFilters as FilterSpec[] | undefined } : undefined,
    },
    notes,
  };
}

/**
 * T11 (27-Sep-2026): every reference to a session upload table on a call —
 * a `valueFrom` filter in filters / populationFilters / rawSpec.filters, or a
 * rawSpec whose table is an upload — checked in CODE against this turn's
 * registered uploads before the network call, so a stale or foreign upload_
 * name is a PLAN error with the fix in the message (the data service repeats
 * the ownership check; this saves the round trip and names the real tables).
 * Returns the error, or undefined when every reference is sound.
 */
function checkUploadReferences(call: MetricCall, uploads: UploadTable[] | undefined): { error: string } | undefined {
  const available = uploads?.length
    ? `the attached tables this turn are: ${uploads.map((u) => `${u.table} (${JSON.stringify(u.name)})`).join(", ")}`
    : "no file is registered for this conversation";
  const unknown = (name: string): { error: string } => ({ error: `unknown upload table ${name} — attach the file again (${available})` });
  const checkList = (filters: FilterSpec[] | undefined, where: string): { error: string } | undefined => {
    for (const f of filters ?? []) {
      if (!f.valueFrom) continue;
      const ref = `${where} filter on ${f.column}`;
      // A `call` valueFrom (T7) is checked structurally by checkDependentSteps
      // and resolved by executeMetricCalls BEFORE this runs — by now it
      // carries the substituted id list. One that reaches here unresolved was
      // run outside a plan (a single-call caller), where "an earlier call"
      // does not exist.
      if (isCallRef(f.valueFrom)) {
        if (Array.isArray(f.value)) continue;
        return { error: `${ref}: valueFrom.call names an earlier call of the same plan, which only executeMetricCalls can resolve — this call ran on its own; send the ids as "value" instead` };
      }
      if (f.op !== "in") return { error: `${ref}: valueFrom needs "op": "in" (got ${JSON.stringify(f.op)}) — the upload column supplies the value list` };
      if (f.value !== undefined) return { error: `${ref}: send either "value" or "valueFrom", not both — with valueFrom the list comes from the upload column` };
      const name = String(f.valueFrom.upload ?? "");
      if (!isUploadTableName(name)) return { error: `${ref}: valueFrom.upload ${JSON.stringify(f.valueFrom.upload)} is not an upload table name (upload_<12 hex>) — ${available}` };
      const up = findUploadTable(uploads, name);
      if (!up) return unknown(name);
      const col = String(f.valueFrom.column ?? "");
      if (!up.columns.some((c) => c.name === col)) {
        return { error: `${ref}: ${JSON.stringify(col)} is not a column of ${name} (${JSON.stringify(up.name)}) — its columns are: ${up.columns.map((c) => c.name).join(", ")}` };
      }
    }
    return undefined;
  };
  if (call.rawSpec && isUploadTableName(call.rawSpec.table) && !findUploadTable(uploads, call.rawSpec.table)) return unknown(call.rawSpec.table);
  return checkList(call.filters, "") ?? checkList(call.populationFilters, "population") ?? checkList(call.rawSpec?.filters, "rawSpec");
}

/**
 * Reject a filter value that isn't one of the column's KNOWN values — the
 * LAST silent-wrong-answer shape left in the filter path.
 *
 * A wrong FK value (store_id="malleshwaram") has been caught loudly since
 * 24-Aug by resolveKnownDimensionFilters above; a wrong dimension NAME is
 * caught in resolveSpec. A wrong VALUE on any other column was not caught
 * anywhere: it is a real column with a real op, so the executor's WHERE
 * simply matched zero rows and the call returned `status: "ok", value: null`
 * — indistinguishable from a legitimate "nothing happened in this window".
 * Found live 9-Sep on fact_price_change.reason: the planner guessed
 * "promotion" against real values seasonal_markdown / promotional /
 * cost_increase / correction, and the answer read as an honest no-data rather
 * than a fixable plan mistake.
 *
 * ONE check over THREE value sources, not three parallel checks — declared
 * `enumValues`, a virtual dimension's declared `values`, and the values
 * auto-discovered from data/v3 for a plain low-cardinality string column.
 * column-values.ts's filterValuesFor() owns the precedence between them and
 * matchColumnValue() owns how forgivingly each is matched (a contract
 * strictly, an observed list the way dimension-resolver treats real FK
 * records — see the policy note there). Everything below is indifferent to
 * which source answered.
 *
 * Validated HERE rather than in the data service, for three reasons:
 *  1. Every one of those lists is a TypeScript-owned fact — schema.ts, the
 *     virtual-dimension table, the generated companion file. The data service
 *     has never been told a column is constrained at all, let alone to what.
 *     Threading a column-constraint block through the POST body would be a
 *     protocol change on both sides to move a fact only TypeScript holds.
 *  2. TypeScript already owns exactly this class of check — dimension
 *     validity (`dimension "${d}" is not valid ... (valid: ...)`) and FK
 *     filter values (`... is not a real value — valid ids: ...`) are both
 *     rejected here, before the network call, in the same shape.
 *  3. It costs no round trip: the error is returned with errorKind "plan",
 *     so graph.ts's bounded retry re-plans with the valid list in hand.
 *
 * A confidently-matched near miss is corrected rather than rejected (same
 * spirit as the FK auto-correction) — a retry to fix "Instagram" is a wasted
 * planning pass. Only `eq`/`in` are checked; a range op on a categorical is
 * meaningless and left to the executor.
 *
 * Both filter lists are checked, for the same reason findJoinForCall checks
 * both: the executor applies `spec_filters` and `call_filters` to the same
 * relation. rawSpec filters are only checked when the rawSpec is querying
 * THIS semantic table's own real source — a rawSpec aimed at some other real
 * table may have a same-named column with different legal values, and a false
 * 400 would be worse than the silent null this fixes.
 */
export function checkFilterValues(call: MetricCall, opts?: ExecuteOptions): { call: MetricCall; notes: string[] } | { error: string } {
  // T11 — upload references first, BEFORE the semantic-table early return
  // below: a rawSpec over an upload carries the upload's name as its semantic
  // table too, and its valueFrom filters still need checking.
  const uploadCheck = checkUploadReferences(call, opts?.uploads);
  if (uploadCheck) return uploadCheck;
  const table = SEMANTIC_LAYER.tables[call.table];
  if (!table) return { call, notes: [] };

  const notes: string[] = [];
  let changed = false;
  const check = (filters: FilterSpec[] | undefined): FilterSpec[] | undefined | { error: string } => {
    if (!filters?.length) return filters;
    const out: FilterSpec[] = [];
    for (const f of filters) {
      // A BOOLEAN is never a categorical value to validate (dim_sku's SCD2
      // `is_current eq true`) — it is not in any enumValues list and not in
      // the auto-discovered string values either, so checking it could only
      // ever produce a false "not a value of …" 400 on a call the planner got
      // exactly right. `contains` (a substring, not a value) and the valueless
      // ops never reach here — only eq/in are checked at all.
      // A valueFrom filter (T11) has no literal value to validate — the list
      // is a column of a session upload, checked by checkUploadReferences.
      const known =
        (f.op === "eq" || f.op === "in") && typeof f.value !== "boolean" && !f.valueFrom ? filterValuesFor(table, f.column) : null;
      if (!known) {
        out.push(f);
        continue;
      }
      const isMulti = Array.isArray(f.value);
      const values = (isMulti ? f.value : [f.value]) as (string | number)[];
      const fixed: (string | number)[] = [];
      for (const v of values) {
        const m = matchColumnValue(known, String(v));
        if (!m) {
          // The as-of date only appears for an OBSERVED list — it is what
          // makes the difference between "these are the legal values" and
          // "these are the values that existed when the data was last built"
          // legible to the planner reading the retry.
          const asOf = known.source === "observed" ? ` (values as of ${known.asOf})` : "";
          return {
            error: `${f.column} ${JSON.stringify(v)} is not a value of ${call.table}.${f.column}${asOf} — valid values: ${known.values.join(", ")}`,
          };
        }
        if (m.corrected) {
          changed = true;
          notes.push(`${f.column} ${JSON.stringify(v)} → ${JSON.stringify(m.value)}`);
        }
        fixed.push(m.corrected ? m.value : v);
      }
      out.push({ ...f, value: isMulti ? fixed : fixed[0]! });
    }
    return out;
  };

  const filters = check(call.filters);
  if (filters && "error" in filters) return filters;
  const rawTable = table.realSource ? rawTableName(table.realSource) : null;
  const rawIsThisTable = !!call.rawSpec && call.rawSpec.table === rawTable;
  const rawFilters = rawIsThisTable ? check(call.rawSpec!.filters) : call.rawSpec?.filters;
  if (rawFilters && "error" in rawFilters) return rawFilters;
  if (!changed) return { call, notes: [] };
  return {
    call: {
      ...call,
      filters: filters as FilterSpec[] | undefined,
      rawSpec: call.rawSpec ? { ...call.rawSpec, filters: rawFilters as FilterSpec[] | undefined } : undefined,
    },
    notes,
  };
}

/** One enrichment join: bring `select` onto the base table by `on`. */
export interface JoinDescriptor {
  table: string;
  on: string;
  select: string[];
}

/**
 * At most this many DISTINCT joins per call. Two is what the real questions
 * need — a product attribute and a store attribute together ("Disney SKUs in
 * North zone stores") — and the FK structure here is a STAR, not a chain:
 * sku_id and store_id each hang one dimension table off a hub of facts, so a
 * third distinct dimension on one call is not a shape this schema produces.
 * A call that would need a third is NOT attempted: it falls through to the
 * normal "dimension not valid" / "unknown filter column" error, which is an
 * honest answer, rather than a guess.
 */
export const MAX_JOINS_PER_CALL = 2;

/**
 * For any requested dimension that's genuinely missing from the table (not
 * a wrong-name filter value — that's resolveKnownDimensionFilters' job, no
 * join needed), find the join(s) that supply it — see findJoinPath.
 *
 * Up to MAX_JOINS_PER_CALL DISTINCT joins (different right table or different
 * key) are collected. They are PARALLEL, not chained: every one of them joins
 * back to the ORIGINAL base table on a key the base table already carries, so
 * no join's validity depends on another's — each is found and verified
 * server-side exactly as the single-join case always was (functional
 * dependency + match rate, per join, per column). Columns that resolve to the
 * SAME right table + key still share one descriptor, as before.
 *
 * Row counts are safe by construction: the executor deduplicates each right
 * side to one row per key before joining, so N parallel LEFT JOINs each match
 * at most one row and the base table's row count is unchanged — there is no
 * fan-out to compound.
 *
 * FILTER columns get the same treatment (9-Sep — "total sales for products
 * priced above ₹1500" 400'd on `mrp` not being a column of the sales fact,
 * because this function only ever looked at `dimension`). Checked here are
 * BOTH filter lists the executor accepts on ANY call, named-metric or
 * rawSpec alike — `call.filters` (the outer, always-applied list) and
 * `call.rawSpec.filters` (baked into the spec) — since the executor applies
 * both to the SAME relation, after the join (metric_sql.run_simple compiles
 * the one-hop join first, before anything reads a column, and spec_filters
 * and call_filters are both applied strictly well after that). A filter
 * column no more needs its own code path than a groupBy one does — the join
 * mechanism doesn't care which of the lists asked for a column, only whether
 * one exists.
 *
 * `preAggregate.groupBy`, `preAggregate.having.column` and
 * `preAggregate.topK.column` get the same treatment too (9-Sep, alongside the
 * two group-filter shapes) — a call grouping by an order id and thresholding
 * or ranking on a joined-in column is exactly as valid as a plain filter on
 * one.
 *
 * A rawSpec is only join-eligible when it aggregates the entity's OWN table —
 * then its base rows ARE the rows a metric call would scan, so findJoinPath's
 * answers (which are computed against the SEMANTIC table's columns) apply
 * unchanged. A rawSpec pointed at some other real table has a different base,
 * and the join key findJoinPath named may not even exist there, so it gets no
 * join and falls through to the executor's honest error. The comparison is
 * made AFTER resolveRawSpecTable, because the planner routinely writes the
 * semantic name ("products") where the real one (dim_sku) is meant.
 *
 * Still exactly the same safety property throughout: a CANDIDATE join
 * (shared `_id` key or a curated joinRegistry entry), never a verified one —
 * the data service's match-rate and functional-dependency checks are what
 * actually trust it, same as the dimension case always relied on.
 */
/**
 * Ask uses the STANDARD category by default (founder, 4-Oct-2026, decision 5):
 * in brand mode, a call that groups or filters by dim_sku's `category` — on
 * the catalogue itself, or through the one-hop join from a sales table — reads
 * `category_std` instead (spellings merged across case and plural, the
 * brand's own mapping applied). Legacy has no category_std column (the layer
 * does not declare it), so nothing changes there; a table that carries its
 * own category column is left alone.
 */
export function preferStandardCategory(call: MetricCall): MetricCall {
  if (!getBrand() || call.derived) return call;
  const products = SEMANTIC_LAYER.tables["products"];
  if (!products?.columns.some((c) => c.name === "category_std")) return call;
  const table = SEMANTIC_LAYER.tables[call.table];
  if (!table) return call;
  const scanned = call.rawSpec?.table ? rawTableName(call.rawSpec.table) : realTableNameOf(call.table);
  const viaCatalogue =
    scanned === "dim_sku" ||
    (!table.columns.some((c) => c.name === "category") && findJoinPath(call.table, "category")?.table === "dim_sku");
  if (!viaCatalogue) return call;
  const swap = (c: string): string => (c === "category" ? "category_std" : c);
  const swapF = <F extends { column: string }>(fs?: F[]): F[] | undefined => fs?.map((f) => (f.column === "category" ? { ...f, column: "category_std" } : f));
  const mentions =
    (call.dimension ?? []).includes("category") ||
    (call.filters ?? []).some((f) => f.column === "category") ||
    (call.rawSpec?.filters ?? []).some((f) => f.column === "category") ||
    (call.rawSpec?.preAggregate?.groupBy ?? []).includes("category");
  if (!mentions) return call;
  const out: MetricCall = { ...call };
  if (call.dimension) out.dimension = call.dimension.map(swap);
  if (call.filters) out.filters = swapF(call.filters);
  if (call.rawSpec) {
    out.rawSpec = {
      ...call.rawSpec,
      ...(call.rawSpec.filters ? { filters: swapF(call.rawSpec.filters) } : {}),
      ...(call.rawSpec.preAggregate?.groupBy ? { preAggregate: { ...call.rawSpec.preAggregate, groupBy: call.rawSpec.preAggregate.groupBy.map(swap) } } : {}),
    };
  }
  return out;
}

export function findJoinForCall(call: MetricCall): { joinSupplied: Set<string>; joins: JoinDescriptor[] } {
  const joinSupplied = new Set<string>();
  const joins: JoinDescriptor[] = [];
  const table = SEMANTIC_LAYER.tables[call.table];
  if (!table) return { joinSupplied, joins };

  // See the rawSpec note above. `resolveRawSpecTable` is the same normaliser
  // resolveSpec runs, so this asks the question of the table that will
  // actually be scanned. The gate is a whole-call early return, not a
  // per-list one: an ineligible rawSpec makes EVERY list on the call —
  // `call.filters` included — apply to that other relation, so none of them
  // can be answered by a join found against this semantic table's columns.
  if (call.rawSpec && resolveRawSpecTable(call.rawSpec).table !== realTableNameOf(call.table)) {
    return { joinSupplied, joins };
  }

  const ownColumns = new Set(table.columns.map((c) => c.name));
  const seen = new Set<string>();
  const tryColumn = (col: string, asDimension = false): void => {
    // Dimensions are offered first (see the loop order below), so a column
    // reaching here a second time was already resolved with the stronger
    // `asDimension` flag — one pass per column is enough.
    if (!col || seen.has(col)) return;
    seen.add(col);
    // Already native to the table — never a join candidate (a legitimate
    // filter/dimension on the table's own column, e.g. grain_level, must
    // not trigger a pointless join lookup). Virtual dimensions (month,
    // channel, customer_type) are materialised by the executor itself and
    // must never be sent looking for a join either.
    if (ownColumns.has(col) || isVirtualDimension(call.table, col)) return;
    const path = findJoinPath(call.table, col);
    if (!path) return;
    const existing = joins.find((j) => j.table === path.table && j.on === path.on);
    if (existing) {
      if (!existing.select.includes(col)) existing.select.push(col);
    } else {
      if (joins.length >= MAX_JOINS_PER_CALL) return; // honest bail — see MAX_JOINS_PER_CALL
      joins.push({ ...path, select: [col] });
    }
    // Only a DIMENSION needs to be declared join-supplied: joinSupplied exists
    // to let resolveSpec accept a dimension the table does not declare. A
    // filter/groupBy/having/topK column is never checked against that list.
    if (asDimension) joinSupplied.add(col);
  };

  // Dimensions first, so that when a call needs more joins than the cap
  // allows, the budget goes to the breakdown the answer is shaped around
  // rather than to whichever filter happened to be listed first.
  for (const d of call.dimension ?? []) {
    if (!table.dimensions.includes(d)) tryColumn(d, true);
  }
  for (const f of call.filters ?? []) tryColumn(f.column);
  for (const f of call.rawSpec?.filters ?? []) tryColumn(f.column);
  for (const c of call.rawSpec?.preAggregate?.groupBy ?? []) tryColumn(c);
  const havingCol = call.rawSpec?.preAggregate?.having?.column;
  if (havingCol) tryColumn(havingCol);
  const topKCol = call.rawSpec?.preAggregate?.topK?.column;
  if (topKCol) tryColumn(topKCol);
  return { joinSupplied, joins };
}

/** meta.population, defensively — an older/other data service simply omits it. */
function readPopulation(raw: unknown): ResolvedPopulation | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  const num = (k: string) => (typeof p[k] === "number" ? (p[k] as number) : undefined);
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
  const total = num("total");
  const withData = num("withData");
  const withNoRows = num("withNoRows");
  const dimension = str("dimension");
  const table = str("table");
  const column = str("column");
  if (total === undefined || withData === undefined || withNoRows === undefined) return undefined;
  if (!dimension || !table || !column) return undefined;
  return { dimension, table, column, total, withData, withNoRows };
}

/** meta.nullDropped, defensively — an older data service simply omits it. */
function parseNullDropped(raw: unknown): NullDropped | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as Record<string, unknown>;
  const rows = typeof d["rows"] === "number" ? d["rows"] : 0;
  if (!rows) return undefined;
  const byDimension: Record<string, number> = {};
  const by = d["byDimension"];
  if (by && typeof by === "object") {
    for (const [k, v] of Object.entries(by as Record<string, unknown>)) {
      if (typeof v === "number" && v > 0) byDimension[k] = v;
    }
  }
  return { rows, value: typeof d["value"] === "number" ? d["value"] : null, byDimension };
}

/**
 * One line of honest disclosure for a breakdown that dropped NULL-keyed rows,
 * appended to that result in the gathered block. Leads with the METRIC over
 * the dropped rows where there is one (52 SKUs), because that is the figure
 * that reconciles with the shown groups' total; the raw row count can be
 * larger on a table with several rows per entity.
 */
export function nullDroppedNote(r: MetricResult): string | undefined {
  const nd = r.nullDropped;
  if (!nd) return undefined;
  const cols = Object.keys(nd.byDimension);
  const where = cols.length ? cols.join(" / ") : (r.call.dimension ?? []).join(" / ");
  const amount =
    nd.value !== null
      ? `${nd.value} more with no ${where} on record (${nd.rows} row${nd.rows === 1 ? "" : "s"} excluded)`
      : `${nd.rows} row${nd.rows === 1 ? "" : "s"} with no ${where} on record, excluded`;
  return (
    `NOT IN THE BREAKDOWN ABOVE: ${amount} — grouping cannot place a blank key. ` +
    `The rows above are therefore a PARTIAL total; say so, and compute any share against the ` +
    `full total (an undimensioned call), never against the shown groups' sum.`
  );
}

/**
 * A dimension that IS the table's date column but is not a DAY — widening a
 * window by N-1 DAYS fetches no extra buckets on these, so a rolling average
 * over them would quietly average the wrong number of periods.
 */
const NON_DAY_DATE_DIMS = new Set(["month", "week_ending", "week"]);

/** Float noise, not precision: a running sum or a mean of currency values
 *  lands on 52000.000000000007, and the answer-validator's grounded pool only
 *  contains what the gathered block literally printed — so a number the model
 *  sensibly restates as 52,000 would be stripped as unfounded. Every series
 *  these transforms apply to is money or counts, so 2dp loses nothing. */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Running total over the series as returned — which is already sorted
 * ascending by the dimension key, on both the grouped SQL path (ORDER BY) and
 * every path that feeds it. A day with no data leaves the running total flat
 * rather than breaking the series; its own figure stays visible (and null) in
 * `period_value`, so the answer can still say the day was empty.
 */
export function cumulativeSeries(series: Record<string, unknown>[]): Record<string, unknown>[] {
  let running = 0;
  return series.map((row) => {
    const v = typeof row["value"] === "number" ? row["value"] : null;
    if (v !== null) running += v;
    return { ...row, period_value: v, value: round2(running) };
  });
}

/**
 * N-period moving average over the series as returned. The mean is taken over
 * the values PRESENT in each trailing window, so a gap counts as absent
 * rather than as a zero — averaging in a zero for a day the business simply
 * has no row for would understate every window that touches it.
 *
 * Callers widen the fetched window by N-1 periods first and trim afterwards,
 * so every row that survives to the answer has a FULL window behind it. Rows
 * before that (the widening rows) are computed here too — they are the
 * history, and they're dropped by the trim, not by a special case here.
 */
export function rollingAverageSeries(series: Record<string, unknown>[], n: number): Record<string, unknown>[] {
  return series.map((row, i) => {
    const window = series.slice(Math.max(0, i - n + 1), i + 1);
    const values = window.map((r) => r["value"]).filter((v): v is number => typeof v === "number");
    const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    return {
      ...row,
      period_value: typeof row["value"] === "number" ? row["value"] : null,
      value: avg === null ? null : round2(avg),
    };
  });
}

/**
 * Widen a window by the N-1 periods of history a rolling average needs before
 * its FIRST displayed day. The trim back to the asked-for window happens after
 * the fetch, off the window the data service echoes.
 */
function widenForRolling(dr: MetricDateRange, extra: number): MetricDateRange | { error: string } {
  if (dr.lastNDays) {
    const out: MetricDateRange = { ...dr, lastNDays: dr.lastNDays + extra };
    // offsetPeriods is a MULTIPLE of lastNDays, so widening the window would
    // silently move the shift as well. Convert it to the equivalent day shift
    // against the window the planner ACTUALLY asked for, first.
    if (dr.offsetPeriods) {
      out.offsetDays = (dr.offsetDays ?? 0) + dr.offsetPeriods * dr.lastNDays;
      delete out.offsetPeriods;
    }
    return out;
  }
  if (dr.start) return { ...dr, start: addDays(dr.start, -extra) };
  return { error: "rollingWindow needs a dateRange with lastNDays or an explicit start to widen" };
}

/**
 * Validate an ordered-series transform and say what window to FETCH.
 *
 * Both transforms are post-processing over the per-dimension series the
 * executor already returns — no data-service grammar, so nothing here can
 * disagree with the SQL. `cumulative` is purely local (the running total of
 * the days shown IS the answer). `rollingWindow` is not: the first displayed
 * day's average needs N-1 days of history from before the window, so the
 * FETCHED window is widened here and trimmed after the response.
 *
 * A shape the transform cannot honour is a PLAN error — the graph's bounded
 * retry can re-plan it — never a series quietly averaged over the wrong
 * number of days.
 */
function seriesTransformPlan(call: MetricCall): { fetchDateRange?: MetricDateRange } | { error: string } {
  const { cumulative, rollingWindow } = call;
  if (!cumulative && rollingWindow === undefined) return { fetchDateRange: call.dateRange };
  if (cumulative && rollingWindow !== undefined) {
    return { error: "cumulative and rollingWindow cannot be combined — a running total of a moving average is not a figure anyone asked for" };
  }
  const dims = call.dimension ?? [];
  if (dims.length !== 1) {
    const what = cumulative ? "cumulative" : "rollingWindow";
    return { error: `${what} needs exactly one dimension to order the series by (got ${dims.length ? dims.join(", ") : "none"})` };
  }
  if (cumulative) return { fetchDateRange: call.dateRange };

  const n = rollingWindow as number;
  if (!Number.isInteger(n) || n < 2) return { error: `rollingWindow must be an integer >= 2, got ${JSON.stringify(rollingWindow)}` };
  const dim = dims[0]!;
  const table = SEMANTIC_LAYER.tables[call.table];
  // The widening is expressed in DAYS, so the axis has to be days. A month or
  // week axis would be widened by N-1 days and gain no extra buckets at all —
  // the first rows would average a short window and read as a real dip.
  if (!table || dim !== table.dateColumn || NON_DAY_DATE_DIMS.has(dim)) {
    return {
      error: `rollingWindow needs the series ordered by ${call.table}'s own day-grain date column${table?.dateColumn && !NON_DAY_DATE_DIMS.has(table.dateColumn) ? ` ("${table.dateColumn}")` : ""}, not "${dim}"`,
    };
  }
  if (!call.dateRange || call.dateRange.mtd) {
    return { error: "rollingWindow needs a dateRange with lastNDays or an explicit start (mtd cannot be widened backwards)" };
  }
  const widened = widenForRolling(call.dateRange, n - 1);
  if ("error" in widened) return widened;
  return { fetchDateRange: widened };
}

/**
 * A COUNT_DISTINCT whose groups can share members: grouped by anything but
 * the counted column itself, one entity can fall in several groups (a
 * customer fresh on the 3rd and repeat on the 20th; a SKU sold on two days),
 * so the rows do not add up to the distinct count of the whole. Brand mode
 * only (legacy behaviour unchanged); a ranked, zero-filled or baseline call
 * has its own shape and is left alone.
 */
export function overlappingDistinct(spec: MetricSpec, call: MetricCall): boolean {
  if (!getBrand() || spec.kind !== "simple") return false;
  if (String(spec.aggregation).toUpperCase() !== "COUNT_DISTINCT" || spec.preAggregate || spec.divideBy) return false;
  const dims = call.dimension ?? [];
  if (!dims.length || dims.includes(spec.column)) return false;
  return !call.topKByChange && !call.includeZeros && !call.baselineWindow && !call.cumulative && !call.rollingWindow;
}

/**
 * A one-day breakdown of an additive metric (brand mode only): yesterday's
 * sales by category, say. Its honest comparison is each group's weekday
 * baseline — the median of that group's trailing 4 same-weekday values, what
 * "baseline" means everywhere else — not the same day last week, which is one
 * day and moves with whatever happened on it. A shifted (twin) call, a ranked
 * or zero-filled one, a date-grained breakdown and a non-additive spec are
 * left alone.
 */
export function dayBreakdownWantsBaseline(spec: MetricSpec, call: MetricCall, window?: ResolvedWindow | null): boolean {
  if (!getBrand() || spec.kind !== "simple") return false;
  if (!["SUM", "COUNT"].includes(String(spec.aggregation).toUpperCase())) return false;
  if (spec.preAggregate || spec.sameWeekdayWindowDays || spec.baselineWindow || spec.latestOnly || spec.divideBy) return false;
  const dims = call.dimension ?? [];
  if (!dims.length || dims.some((d) => /date|week|month|day|hour|period/i.test(d))) return false;
  if (!window?.start || window.start !== window.end || shiftDaysOf(call.dateRange) > 0) return false;
  return !call.topKByChange && !call.includeZeros && !call.baselineWindow && !call.cumulative && !call.rollingWindow && !call.rawSpec;
}

/**
 * Each row plus `weekday_baseline` (that group's own weekday-matched
 * expectation for the day, from the data service's baselineWindow — one
 * day's worth) and `vs_baseline_pct`, computed here, never by the answer.
 * Undefined on any failure: the breakdown still stands without it.
 */
async function attachWeekdayBaseline(
  series: Record<string, unknown>[],
  dims: string[],
  headers: Record<string, string>,
  requestBody: Record<string, unknown>,
  wireSpec: MetricSpec,
  label: string,
): Promise<Record<string, unknown>[] | undefined> {
  try {
    const r = await fetch(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers,
      // includeOccasionDays: the plain median of the trailing 4 same weekdays,
      // as agg_trading_day.baseline_inr (v4_trading_day.baseline) has it — the
      // RCA gate's occasion-excluded pool is a different, gate-only figure.
      body: JSON.stringify({ ...requestBody, spec: { ...wireSpec, baselineWindow: 1, includeOccasionDays: true } }),
    });
    if (!r.ok) return undefined;
    const b = (await r.json()) as Record<string, unknown>;
    const rows = Array.isArray(b["series"]) ? (b["series"] as Record<string, unknown>[]) : [];
    if (!rows.length) return undefined;
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(dims.map((d) => row[d] ?? null));
    const base = new Map(rows.map((row) => [keyOf(row), typeof row["value"] === "number" ? (row["value"] as number) : null]));
    return series.map((row) => {
      const bl = base.get(keyOf(row)) ?? null;
      const v = typeof row["value"] === "number" ? (row["value"] as number) : null;
      const pct = bl && v !== null ? Math.round(((v - bl) / bl) * 1000) / 10 : null;
      return { ...row, weekday_baseline: bl === null ? null : Math.round(bl * 100) / 100, vs_baseline_pct: pct };
    });
  } catch (err) {
    logger.warn({ err, call: label }, "ask-metric: weekday baseline for a one-day breakdown failed — breakdown kept without it");
    return undefined;
  }
}

/**
 * Round 6 (p2): the rows of a complete breakdown add up to no more than the
 * distinct total, so no entity is in two groups — the groups are disjoint
 * (any gap is entities with no value for the dimension). Overlap is only
 * provable when the rows sum PAST the distinct total.
 */
export function disjointGroups(series: Record<string, unknown>[], distinctTotal: number): boolean {
  const sum = series.reduce((a, row) => a + (typeof row["value"] === "number" ? (row["value"] as number) : 0), 0);
  return Math.round(sum) <= Math.round(distinctTotal);
}

/** The same request ungrouped: the distinct count across every group. Undefined on any failure (the breakdown still stands). */
async function fetchDistinctTotal(
  headers: Record<string, string>,
  requestBody: Record<string, unknown>,
  label: string,
): Promise<number | undefined> {
  try {
    const r = await fetch(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...requestBody, dimension: [], topKByChange: null }),
    });
    if (!r.ok) return undefined;
    const b = (await r.json()) as Record<string, unknown>;
    const v = b["value"];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  } catch (err) {
    logger.warn({ err, call: label }, "ask-metric: distinct total for an overlapping breakdown failed — breakdown kept without it");
    return undefined;
  }
}

/**
 * A median / average breakdown whose groups' own row counts the answer needs
 * (2-Oct J2: "Stationary 278 days" was the median of ONE repeat customer,
 * read as "seasonal lines take months"). The base of a typical value is how
 * many rows it summarises — the same reasoning as a rate's ratioParts.
 */
export function wantsGroupCounts(spec: MetricSpec, call: MetricCall): boolean {
  if (spec.kind !== "simple" || spec.preAggregate || spec.divideBy) return false;
  const agg = String(spec.aggregation).toUpperCase();
  if (agg !== "MEDIAN" && agg !== "AVG" && !/^P\d{1,2}$/.test(agg)) return false;
  if (!call.dimension?.length) return false;
  return !call.topKByChange && !call.includeZeros && !call.baselineWindow && !call.cumulative && !call.rollingWindow;
}

/** Each group's count of non-empty rows behind its median/average, as `count` on the row; the series unchanged on any failure. */
async function attachGroupCounts(
  series: Record<string, unknown>[],
  dims: string[],
  headers: Record<string, string>,
  requestBody: Record<string, unknown>,
  wireSpec: MetricSpec,
  label: string,
): Promise<Record<string, unknown>[] | undefined> {
  try {
    const r = await fetch(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...requestBody, spec: { ...wireSpec, aggregation: "COUNT" } }),
    });
    if (!r.ok) return undefined;
    const b = (await r.json()) as Record<string, unknown>;
    const rows = Array.isArray(b["series"]) ? (b["series"] as Record<string, unknown>[]) : [];
    const key = (row: Record<string, unknown>) => JSON.stringify(dims.map((d) => row[d] ?? null));
    const counts = new Map(rows.map((row) => [key(row), row["value"]]));
    return series.map((row) => {
      const n = counts.get(key(row));
      return typeof n === "number" ? { ...row, count: n } : row;
    });
  } catch (err) {
    logger.warn({ err, call: label }, "ask-metric: group counts for a median/average breakdown failed — breakdown kept without them");
    return undefined;
  }
}

/**
 * T7 — the filter list as the data service receives it: a resolved dependent
 * filter loses its `call` valueFrom and goes as the plain `in` list it was
 * rewritten to (the step bookkeeping is ours, not the executor's). Every
 * other filter — an upload valueFrom included — is passed through untouched.
 */
function wireFilters(filters: FilterSpec[]): FilterSpec[] {
  return filters.map((f) => (isCallRef(f.valueFrom) ? { column: f.column, op: f.op, value: f.value } : f));
}

/**
 * A derived query (custom formula / free-form join): structural check, the
 * brand capability gate over every table and column it reads, the proposed-
 * metric ledger, then ONE /data/metric call with spec kind "derived". The
 * data service compiles and guards it (derived_query.py); a 400 there is a
 * plan error the re-plan or the agent fixes from the message.
 */
async function executeDerived(call: MetricCall, opts?: ExecuteOptions): Promise<MetricResult> {
  const d = call.derived!;
  const bad = checkDerivedCall(call);
  const label = bad ? `custom formula ${typeof d?.name === "string" ? d.name : "?"}` : derivedLabel(d);
  if (bad) return { call, status: "error", reason: bad.error, label, errorKind: "plan" };
  const tables = derivedTables(d.query);
  const gated =
    capabilityGatedSpec(tables) ??
    derivedColumnNames(d.query).reduce<MetricSpec | null>((hit, col) => hit ?? capabilityGatedColumnSpec(tables, { column: col }), null);
  if (gated && gated.kind === "not_computable") {
    return { call, status: "NOT_COMPUTABLE", reason: gated.reason, unblockedBy: gated.unblockedBy, label };
  }
  logger.warn({ derived: d.name, tables }, "ask-metric: custom formula (derived query) used");
  try {
    const r = await fetch(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: { kind: "derived", query: normalizeDerivedQuery(d.query) }, raw: true, ...(opts?.owner ? { owner: opts.owner } : {}) }),
    });
    const body = (await r.json()) as Record<string, unknown>;
    if (!r.ok) {
      return { call, status: "error", reason: String(body["detail"] ?? `HTTP ${r.status}`), label, errorKind: r.status === 400 ? "plan" : "infra" };
    }
    if (body["status"] === "NOT_COMPUTABLE") {
      return { call, status: "NOT_COMPUTABLE", reason: String(body["reason"] ?? ""), label };
    }
    const meta = (body["meta"] ?? {}) as Record<string, unknown>;
    const w = meta["window"] as Record<string, unknown> | null | undefined;
    const window: ResolvedWindow | undefined =
      w && typeof w === "object"
        ? {
            start: typeof w["start"] === "string" ? w["start"] : null,
            end: typeof w["end"] === "string" ? w["end"] : null,
            ...(w["truncatedToLatest"] === true ? { truncatedToLatest: true, latest: typeof w["latest"] === "string" ? w["latest"] : null } : {}),
            ...shiftedFromMtdOf(w["shiftedFromMtd"]),
          }
        : undefined;
    // every windowed step's window (batch-1 f03: Sep vs Aug), when the steps differ
    const stepWindows: StepWindow[] = Array.isArray(meta["windows"])
      ? (meta["windows"] as Record<string, unknown>[])
          .filter((x) => x && typeof x === "object" && typeof x["start"] === "string" && typeof x["end"] === "string")
          .map((x) => ({ step: typeof x["step"] === "string" ? x["step"] : null, start: x["start"] as string, end: x["end"] as string, ...shiftedFromMtdOf(x["shiftedFromMtd"]) }))
      : [];
    const series = body["series"] as Record<string, unknown>[] | undefined;
    const truncated = meta["truncated"] === true;
    const totalRows = typeof meta["totalRows"] === "number" ? (meta["totalRows"] as number) : undefined;
    const rowCap = truncated && totalRows !== undefined ? { shown: series?.length ?? 0, total: totalRows } : null;
    const columns = Array.isArray(meta["columns"])
      ? (meta["columns"] as Record<string, unknown>[])
          .filter((c) => typeof c["name"] === "string")
          .map((c) => ({ name: String(c["name"]), definition: String(c["definition"] ?? "") }))
      : undefined;
    // The proposed-metric flow: one rawspec_gap row per use that RAN, keyed
    // on the query's shape (rawspec-gap.ts) — an attempt the data service
    // rejected is not a formula anyone used (the 2-Oct re-test filed four
    // shapes for one agent question before this). Fire-and-forget.
    void import("./rawspec-gap-ledger.js").then((m) => m.recordRawSpecUse({ call })).catch(() => undefined);
    return {
      call,
      status: "ok",
      ...(series ? { series } : { value: (body["value"] as number | null | undefined) ?? null }),
      label: derivedLabel(d, window, rowCap),
      ...(window ? { window } : {}),
      ...(stepWindows.length > 1 ? { stepWindows } : {}),
      ...(rowCap ? { truncated: true, totalRows } : {}),
      ...(columns?.length ? { columns } : {}),
    };
  } catch (err) {
    logger.warn({ err, call: label }, "ask-metric: derived query call failed");
    return { call, status: "error", reason: "data service unreachable", label, errorKind: "infra" };
  }
}

/** What a derived query's dry run reports: does it compile and run, and what would it return — never its figures. */
export type DerivedDryRun =
  | { ok: true; columns: DerivedColumn[]; totalRows: number | null; window?: ResolvedWindow }
  | { ok: false; error: string; errorKind: "plan" | "infra" | "not_computable" };

/**
 * Dry-run a derived query (Ask v2 metric composer, 3-Oct-2026): the same
 * structural check, capability gate and data-service compile + join-uniqueness
 * checks as executeDerived, with the output step cut to one row. It returns
 * the output columns, their definitions and the true row count — metadata
 * only, so a composer can validate a spec before it spends an execution. Not
 * filed in the proposed-metric ledger and never lands in `gathered`.
 */
export async function dryRunDerived(d: DerivedCallSpec, opts?: ExecuteOptions): Promise<DerivedDryRun> {
  const bad = checkDerivedCall({ derived: d });
  if (bad) return { ok: false, error: bad.error, errorKind: "plan" };
  const tables = derivedTables(d.query);
  const gated =
    capabilityGatedSpec(tables) ??
    derivedColumnNames(d.query).reduce<MetricSpec | null>((hit, col) => hit ?? capabilityGatedColumnSpec(tables, { column: col }), null);
  if (gated && gated.kind === "not_computable") return { ok: false, error: gated.reason, errorKind: "not_computable" };
  // The whole query runs (the compiler counts the output step's rows before
  // its row cap, and a limit on the step would change that count); only the
  // metadata comes back to the caller.
  const probe = normalizeDerivedQuery(d.query);
  try {
    const r = await fetch(`${DATA_SVC}/data/metric`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: { kind: "derived", query: probe }, raw: true, ...(opts?.owner ? { owner: opts.owner } : {}) }),
    });
    const body = (await r.json()) as Record<string, unknown>;
    if (!r.ok) return { ok: false, error: String(body["detail"] ?? `HTTP ${r.status}`), errorKind: r.status === 400 ? "plan" : "infra" };
    const meta = (body["meta"] ?? {}) as Record<string, unknown>;
    const columns = Array.isArray(meta["columns"])
      ? (meta["columns"] as Record<string, unknown>[]).filter((c) => typeof c["name"] === "string").map((c) => ({ name: String(c["name"]), definition: String(c["definition"] ?? "") }))
      : [];
    const w = meta["window"] as Record<string, unknown> | null | undefined;
    const window: ResolvedWindow | undefined =
      w && typeof w === "object" ? { start: typeof w["start"] === "string" ? w["start"] : null, end: typeof w["end"] === "string" ? w["end"] : null } : undefined;
    const rows = typeof meta["totalRows"] === "number" ? meta["totalRows"] : typeof meta["rows"] === "number" ? meta["rows"] : null;
    return { ok: true, columns, totalRows: rows as number | null, ...(window ? { window } : {}) };
  } catch (err) {
    logger.warn({ err, derived: d.name }, "ask-metric: derived dry run failed");
    return { ok: false, error: "data service unreachable", errorKind: "infra" };
  }
}

async function executeOne(plannedCall: MetricCall, opts?: ExecuteOptions): Promise<MetricResult> {
  if (plannedCall.derived) return executeDerived(plannedCall, opts);
  const uploads = opts?.uploads;
  // The dateRange grammar is checked in code before anything runs — a shape
  // the grammar cannot express ({"sameDayLastWeek": true}, a negative offset)
  // is a plan error the graph's bounded retry can fix, never a silently
  // unwindowed number.
  const dr = normalizeDateRange(plannedCall.dateRange);
  if ("error" in dr) {
    return { call: plannedCall, status: "error", reason: dr.error, label: labelFor(plannedCall, null, null, false, null, uploads), errorKind: "plan" };
  }
  let rawCall: MetricCall = dr.dateRange ? { ...plannedCall, dateRange: dr.dateRange } : plannedCall;
  if (!dr.dateRange) delete rawCall.dateRange;
  // Same contract as the dateRange grammar above: a rank-by-delta request the
  // grammar cannot express (no dimension to rank, no window to shift, k out of
  // range) is a PLAN error the bounded re-plan can fix, never a silently
  // unranked breakdown the answer model would then sort by hand.
  const tk = normalizeTopKByChange(plannedCall.topKByChange, rawCall);
  if ("error" in tk) {
    return { call: rawCall, status: "error", reason: tk.error, label: labelFor(rawCall, null, null, false, null, uploads), errorKind: "plan" };
  }
  if (tk.topKByChange) rawCall = { ...rawCall, topKByChange: tk.topKByChange };
  // A brand's "category" is the STANDARD category (4-Oct-2026, decision 5).
  rawCall = preferStandardCategory(rawCall);
  const resolved = await resolveKnownDimensionFilters(rawCall);
  if ("error" in resolved) {
    return { call: rawCall, status: "error", reason: resolved.error, label: labelFor(rawCall, null, null, false, null, uploads), errorKind: "plan" };
  }
  // A filter value that isn't one of the column's known values — declared,
  // virtual-dimension or auto-discovered — is a plan mistake, not a no-data
  // answer. See checkFilterValues.
  const valuesChecked = checkFilterValues(resolved.call, opts);
  if ("error" in valuesChecked) {
    return {
      call: resolved.call,
      status: "error",
      reason: valuesChecked.error,
      label: labelFor(resolved.call, null, null, false, null, uploads),
      errorKind: "plan",
    };
  }
  const call = valuesChecked.call;
  // Recomputed from the (possibly corrected) call — the GATHERED REAL DATA
  // block should show what was actually executed, not the planner's
  // original (wrong) column/value when a correction happened.
  let labelCall = call;
  let label = labelFor(labelCall, null, null, false, null, uploads);
  const correctionNotes = [...resolved.notes, ...valuesChecked.notes];
  if (correctionNotes.length) {
    logger.info({ call: label, notes: correctionNotes }, "ask-metric: dimension filter auto-corrected");
  }
  const { joinSupplied, joins } = findJoinForCall(call);
  const spec = resolveSpec(call, joinSupplied);
  if ("error" in spec) {
    return { call, status: "error", reason: spec.error, label, errorKind: "plan" };
  }
  if (call.rawSpec && spec.kind === "simple" && (spec.table !== call.rawSpec.table || spec.column !== call.rawSpec.column)) {
    // rawSpec.column named a dictionary metric (resolveRawSpecMetricName) —
    // label what actually ran, same reason the filter correction above does.
    labelCall = { ...call, rawSpec: { ...call.rawSpec, table: spec.table, column: spec.column, preAggregate: spec.preAggregate } };
    label = labelFor(labelCall, null, null, false, null, uploads);
    logger.info({ call: label, named: call.rawSpec.column }, "ask-metric: rawSpec column resolved from a dictionary metric");
  }
  if (joins.length) {
    logger.info({ call: label, joins }, "ask-metric: enriching via one-hop join(s) for column(s) the table lacks");
  }
  if (spec.kind === "not_computable") {
    logger.warn(
      { call: label, reason: spec.reason },
      "ask-metric: NOT_COMPUTABLE metric requested — gap backlog entry",
    );
    return { call, status: "NOT_COMPUTABLE", reason: spec.reason, unblockedBy: spec.unblockedBy, label };
  }
  // An ordered-series transform may need a WIDER window fetched than the one
  // the answer shows (a 7-day moving average over 14 days reads 20 days of
  // history). `call` keeps the window that was ASKED for — it is what the
  // label, the stored tile plan and any follow-up re-execute from.
  const transform = seriesTransformPlan(call);
  if ("error" in transform) {
    return { call, status: "error", reason: transform.error, label, errorKind: "plan" };
  }
  // T7: a resolved dependent filter keeps its `call` valueFrom in-process (so
  // every label and the working drawer can name the step) but goes over the
  // wire as the plain `in` list it was rewritten to — the data service knows
  // nothing about plan steps. An upload valueFrom (T11) is left as is: the
  // data service resolves that one itself.
  const wireSpec = spec.kind === "simple" && spec.filters?.length ? { ...spec, filters: wireFilters(spec.filters) } : spec;
  try {
    // T11: a signed link to each attached table's stored copy, so whichever
    // data-service machine takes the call can load one it does not hold.
    const headers = { "Content-Type": "application/json", ...(await uploadSourceHeaders(opts?.owner, opts?.uploads)) };
    const requestBody = {
      spec: wireSpec,
      dimension: call.dimension ?? [],
      filters: wireFilters(call.filters ?? []),
      dateRange: transform.fetchDateRange ?? null,
      // The single-join case keeps the exact body it has always sent
      // (`join`, an object) — the plural `joins` is purely additive, so
      // nothing that reads or replays a one-join request body changes
      // shape. Only a genuinely multi-join call takes the new key, and the
      // executor rejects both keys being present at once.
      ...(joins.length > 1 ? { joins } : { join: joins[0] ?? null }),
      topKByChange: call.topKByChange ?? null,
      ...(call.includeZeros
        ? { includeZeros: true, populationFilters: wireFilters(call.populationFilters ?? []) }
        : {}),
      // Set ONLY when this call started life as a rawSpec (the dictionary-
      // miss escape hatch) — never for a named metric. Gates the row cap
      // and the query timeout on the data service side (main.py's
      // compute_metric / _run_simple); a dictionary metric's shape was
      // reviewed when it was added and needs neither.
      ...(call.rawSpec ? { raw: true } : {}),
      // A ratio's numerator and denominator beside its value (2-Oct-2026):
      // the rate's own base, for "15 of 227" and the small-base caveat.
      ...(spec.kind === "ratio" ? { ratioParts: true } : {}),
      // Fix 2 (6-Oct-2026): a plain rolling-7-day scalar also gets its calendar-week readings
      // (Mon–Sun; date_window.week_readings), so "last week" / "this week" can be answered both ways.
      ...(wantsWeekReadings(call, transform.fetchDateRange) ? { weekReadings: true } : {}),
      // T11: the user the session upload tables belong to. Sent whenever
      // the caller knows it (harmless on a call that references none); the
      // data service resolves an upload_ table or valueFrom only for its
      // owner and 400s otherwise ("unknown upload table … — attach the
      // file again"), which the 400 branch below classifies as a plan error.
      ...(opts?.owner ? { owner: opts.owner } : {}),
    };
    const r = await fetch(`${DATA_SVC}/data/metric`, { method: "POST", headers, body: JSON.stringify(requestBody) });
    const body = (await r.json()) as Record<string, unknown>;
    if (!r.ok) {
      // 400 = the data service rejected the spec/filters itself (a plan
      // mistake, e.g. an unknown column) — worth a retry. 429/5xx are the
      // data service being unavailable/overloaded — an infra condition a
      // replan can't fix, and retrying would just repeat the same failure.
      return {
        call,
        status: "error",
        reason: String(body["detail"] ?? `HTTP ${r.status}`),
        label,
        errorKind: r.status === 400 ? "plan" : "infra",
      };
    }
    if (body["status"] === "NOT_COMPUTABLE") {
      return {
        call,
        status: "NOT_COMPUTABLE",
        reason: String(body["reason"] ?? ""),
        unblockedBy: body["unblockedBy"] ? String(body["unblockedBy"]) : undefined,
        label,
      };
    }
    // The concrete window the data service resolved the dateRange to — the
    // ONE date computation. A shifted window's label carries it, so the
    // gathered block reads "same day last week, 2026-08-25" rather than an
    // opaque offset.
    const meta = body["meta"] as Record<string, unknown> | undefined;
    const readWindow = (key: string): ResolvedWindow | undefined => {
      const raw = meta?.[key] as Record<string, unknown> | null | undefined;
      if (!raw || typeof raw !== "object") return undefined;
      return {
        start: typeof raw["start"] === "string" ? raw["start"] : null,
        end: typeof raw["end"] === "string" ? raw["end"] : null,
        // Only set when the data service says the window overruns the data
        // edge — an older data service simply omits both, and the label then
        // carries no PARTIAL note, which is the pre-change behaviour.
        ...(raw["truncatedToLatest"] === true
          ? { truncatedToLatest: true, latest: typeof raw["latest"] === "string" ? raw["latest"] : null }
          : {}),
        // Brand mode only (metrics/coverage.py): absent from every legacy reply.
        ...(raw["clampedToCoverage"] === true
          ? {
              clampedToCoverage: true,
              requestedStart: typeof raw["requestedStart"] === "string" ? raw["requestedStart"] : null,
              requestedEnd: typeof raw["requestedEnd"] === "string" ? raw["requestedEnd"] : null,
            }
          : {}),
        ...(typeof raw["coverageFrom"] === "string" && typeof raw["coverageTo"] === "string"
          ? { coverageFrom: raw["coverageFrom"], coverageTo: raw["coverageTo"] }
          : {}),
        ...shiftedFromMtdOf(raw["shiftedFromMtd"]),
      };
    };
    // `window` stays mutable: the rollingWindow trim below rewrites it to the
    // window that was actually ASKED for after dropping the widening rows.
    let window: ResolvedWindow | undefined = readWindow("window");
    // With topKByChange the comparison window is the OTHER half of the answer
    // — the label names it by its real dates so "prior" is never an
    // unexplained column head.
    const compareWindow = readWindow("compareWindow");
    const population = readPopulation(meta?.["population"]);
    const nullDropped = parseNullDropped(meta?.["nullDropped"]);
    if (nullDropped) {
      logger.info(
        { call: label, nullDropped },
        "ask-metric: dimensioned result excluded rows with a NULL dimension key — disclosed to the answer",
      );
    }
    // The rawSpec row cap (16-Sep-2026) — only ever present on a `raw: true`
    // request, and only when the true group count exceeded RAWSPEC_MAX_ROWS
    // (see metric_sql.run_simple's cap_rows / main.py's compute_metric).
    const truncated = meta?.["truncated"] === true;
    const totalRows = typeof meta?.["totalRows"] === "number" ? (meta["totalRows"] as number) : undefined;
    if (truncated) {
      logger.info(
        { call: label, totalRows },
        "ask-metric: rawSpec grouped result exceeded the row cap — truncated, biggest groups first",
      );
    }
    let series = (body["series"] as Record<string, unknown>[] | undefined) ?? undefined;

    // Ordered-series transforms, over the rows that came back. Only a
    // dimensioned result has a series to transform; a scalar one is left
    // alone rather than silently reported as a running total of itself.
    if (series && call.cumulative) {
      series = cumulativeSeries(series);
    } else if (series && call.rollingWindow) {
      const n = call.rollingWindow;
      series = rollingAverageSeries(series, n);
      // Trim the widening back off, by DATE rather than by row count: the
      // widened window is exactly N-1 days longer at the start, so the first
      // day the user asked for is the echoed start plus N-1 — true even when
      // the series is sparse and the row count is not.
      const nominalStart = window?.start ? addDays(window.start, n - 1) : null;
      const dim = call.dimension?.[0];
      if (nominalStart && dim) {
        series = series.filter((row) => String(row[dim] ?? "") >= nominalStart);
        window = { start: nominalStart, end: window?.end ?? null };
      }
    }
    const rowCap = truncated && totalRows !== undefined ? { shown: series?.length ?? 0, total: totalRows } : null;
    const ranked = !!series && ranksByValue(call, series);
    if (ranked) series = rankByValue(series!);
    const partsRaw = meta?.["ratioParts"] as Record<string, unknown> | undefined;
    const ratioParts =
      partsRaw && typeof partsRaw === "object"
        ? {
            numerator: typeof partsRaw["numerator"] === "number" ? (partsRaw["numerator"] as number) : null,
            denominator: typeof partsRaw["denominator"] === "number" ? (partsRaw["denominator"] as number) : null,
          }
        : undefined;
    const ratioBasis =
      spec.kind === "ratio" && (ratioParts || series?.some((row) => "denominator" in row))
        ? { numerator: specWords(spec.numerator), denominator: specWords(spec.denominator), scale: spec.scale || 1 }
        : undefined;
    // Brand mode: a distinct count split by a dimension whose groups can
    // overlap gets its true distinct total from the same call ungrouped —
    // the 2-Oct brand eval summed fresh 394 + repeat 583 into "977
    // customers" when 881 bought (96 were both, on different days).
    const fetchedDistinct = series?.length && overlappingDistinct(spec, call)
      ? await fetchDistinctTotal(headers, requestBody, label)
      : undefined;
    // Round 6 (p2): a complete breakdown whose rows add up to no more than the distinct total does
    // NOT overlap (overlap makes the rows sum past it). DIY100 92 + GG100 46 + DIY250 9 = 147 coded
    // orders against 148 discounted orders: the one extra order has no code, and 147 is the true total.
    // A cut breakdown (truncated, top K) can sum below the total and still overlap: it keeps the total.
    const cut = truncated || !!call.topKByChange || !!call.rawSpec?.preAggregate?.topK;
    const distinctTotal = fetchedDistinct !== undefined && (cut || !disjointGroups(series ?? [], fetchedDistinct)) ? fetchedDistinct : undefined;
    // Each group's share of the DISTINCT total, computed here — "583 of 881
    // (66.2%)". Left to the answer, the share had no operand the validator
    // could trace (a bare 881 in prose is not parsed), the figure was
    // flagged, and the 2-Oct round-two a15 answer was derailed into a gap hunt.
    if (series && distinctTotal) {
      series = series.map((row) =>
        typeof row["value"] === "number"
          ? { ...row, share_of_distinct_pct: Math.round(((row["value"] as number) / distinctTotal) * 1000) / 10 }
          : row,
      );
    }
    // Brand mode: a one-day breakdown carries each group's own weekday
    // baseline beside its value — the 2-Oct brand eval (f01) set yesterday's
    // categories against the same day last week and called that "expected"
    // (Saree ₹52.5K) when the weekday baseline was ₹43.4K.
    const withBaseline = series?.length && dayBreakdownWantsBaseline(spec, call, window)
      ? await attachWeekdayBaseline(series, call.dimension!, headers, requestBody, wireSpec, label)
      : undefined;
    if (withBaseline) series = withBaseline;
    const withCounts = series?.length && wantsGroupCounts(spec, call)
      ? await attachGroupCounts(series, call.dimension!, headers, requestBody, wireSpec, label)
      : undefined;
    if (withCounts) series = withCounts;
    return {
      call,
      status: "ok",
      value: (body["value"] as number | null | undefined) ?? undefined,
      series,
      label:
        window || compareWindow || rowCap
          ? labelFor(labelCall, window, compareWindow, meta?.["latestSnapshot"] === true, rowCap, uploads)
          : label,
      ...(window ? { window } : {}),
      ...(compareWindow ? { compareWindow } : {}),
      ...(population ? { population } : {}),
      ...(nullDropped ? { nullDropped } : {}),
      ...(joins.length ? { joins } : {}),
      ...(rowCap ? { truncated: true, totalRows } : {}),
      ...(distinctTotal !== undefined ? { distinctTotal } : {}),
      ...(withBaseline ? { weekdayBaseline: true } : {}),
      ...(ranked ? { ranked: true } : {}),
      ...(ratioParts ? { ratioParts } : {}),
      ...(ratioBasis ? { ratioBasis } : {}),
      ...(weekReadingsOf(meta?.["weekReadings"]) ?? {}),
    };
  } catch (err) {
    logger.warn({ err, call: label }, "ask-metric: executor call failed");
    return { call, status: "error", reason: "data service unreachable", label, errorKind: "infra" };
  }
}

/** The executor's hard cap on metric calls per plan — exported (17-Sep, ask-value-discovery-multi-metric) so workflow-value-discovery.ts's answer-first path can budget its own added calls against the SAME number, rather than risk executeMetricCalls silently truncating (and a candidate/combined row silently vanishing from the disclosure table with no signal at all) when several metrics share one ambiguous value. */
export const MAX_CALLS = 8;

/**
 * The cap for a plan value discovery expanded (17-Sep, ask-value-discovery-breakdown).
 * An ambiguous product turns each affected call into one call per candidate
 * plus a combined total, plus one combined breakdown call when the planner
 * asked for one ("net sales by store"). Two metrics over three candles with a
 * store breakdown is 9 calls: at 8 the breakdown could never run. These are
 * scalar reads (plus one series), cheap to execute and to narrate; the
 * planner's own plans stay under MAX_CALLS.
 */
export const MAX_CALLS_VALUE_DISCOVERY = 12;

/** The three filter lists a call carries, each with where it lives — for the dependent-step walk. */
function filterLists(call: MetricCall): { where: "filters" | "populationFilters" | "rawSpec.filters"; filters: FilterSpec[] }[] {
  return [
    { where: "filters", filters: call.filters ?? [] },
    { where: "populationFilters", filters: call.populationFilters ?? [] },
    { where: "rawSpec.filters", filters: call.rawSpec?.filters ?? [] },
  ];
}

/**
 * T7 — the structural check on every `call` valueFrom in a plan, in CODE,
 * before anything runs: the flag, the op, no literal value beside it, the
 * index (an integer naming an EARLIER call — `call < own index`, which is
 * also what makes a cycle impossible, so nothing here can ever wait on
 * itself), the column and the optional limit. Returns, per call, either the
 * plan error or the distinct earlier calls it depends on (empty for an
 * independent call). Mirrors checkUploadReferences' wording so the bounded
 * re-plan reads the same kind of message for both valueFrom shapes.
 */
export function checkDependentSteps(calls: MetricCall[]): ({ error: string } | { on: number[] })[] {
  return calls.map((call, i) => {
    const on = new Set<number>();
    for (const { where, filters } of filterLists(call)) {
      for (const f of filters) {
        if (!isCallRef(f.valueFrom)) continue;
        const ref = `${where === "filters" ? "" : `${where} `}filter on ${f.column}`;
        if (!ASK_PLAN_DEPENDENT_STEPS) {
          return { error: `${ref}: valueFrom.call (a step filtered by an earlier step's rows) is not enabled — ASK_PLAN_DEPENDENT_STEPS is off; send the ids as a plain "in" list or answer from the earlier step's rows` };
        }
        if (f.op !== "in") return { error: `${ref}: valueFrom needs "op": "in" (got ${JSON.stringify(f.op)}) — the earlier step's rows supply the value list` };
        if (f.value !== undefined) return { error: `${ref}: send either "value" or "valueFrom", not both — with valueFrom the list comes from the earlier step's rows` };
        const j = f.valueFrom.call;
        if (!Number.isInteger(j) || j < 0) return { error: `${ref}: valueFrom.call must be the 0-based index of an earlier call in metricCalls (got ${JSON.stringify(j)})` };
        if (j >= i) {
          return {
            error: `${ref}: valueFrom.call ${j} must name an EARLIER call than this one (call ${i}) — a step can only filter by rows already computed, so put the ranking call first and reference it by its index`,
          };
        }
        const col = String(f.valueFrom.column ?? "");
        if (!col) return { error: `${ref}: valueFrom.column must name a column of ${stepName(j)}'s rows (its dimension column, e.g. its entity id)` };
        const limit = f.valueFrom.limit;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_DEPENDENT_VALUES)) {
          return { error: `${ref}: valueFrom.limit must be an integer from 1 to ${MAX_DEPENDENT_VALUES} (got ${JSON.stringify(limit)})` };
        }
        on.add(j);
      }
    }
    return { on: [...on] };
  });
}

function planErrorResult(call: MetricCall, reason: string, opts?: ExecuteOptions): MetricResult {
  return { call, status: "error", reason, label: labelFor(call, null, null, false, null, opts?.uploads), errorKind: "plan" };
}

/**
 * T7 — substitute an earlier step's rows into this call's `call` valueFrom
 * filters. Pure over the results it is handed. Outcomes, in the order they
 * are checked per filter:
 *  - the dependency failed or was NOT_COMPUTABLE → a plan error naming the
 *    step (the bounded re-plan sees which step to fix);
 *  - it returned a single figure (no rows) → a plan error saying the step
 *    needs a dimension — there are no ids to filter by;
 *  - it returned NO rows → `empty`: this call is NOT run against the whole
 *    table (that would answer "every SKU" to a "those SKUs" question); the
 *    caller returns an honest empty result with the note;
 *  - the column is on none of the rows → a plan error listing the row keys;
 *  - more distinct values than `limit` (default MAX_DEPENDENT_VALUES) → a
 *    plan error naming the cap;
 *  - otherwise the filter becomes `{column, op: "in", value: [ids]}` with its
 *    valueFrom kept for the label; the ids are read from the RAW dimension
 *    key (`row[column]`), never from a decorated `_name`/`_image` field.
 */
export function resolveDependentCall(
  call: MetricCall,
  results: MetricResult[],
): { call: MetricCall; resolvedFrom?: { call: number; count: number } } | { error: string } | { empty: { call: MetricCall; from: number } } {
  let resolvedFrom: { call: number; count: number } | undefined;
  // The original call with ONE filter's list emptied — what the honest-empty
  // result is labelled from ("in the 0 values step 1 [d0] returned").
  const emptied = (f: FilterSpec, from: number): { empty: { call: MetricCall; from: number } } => {
    const swap = (list: FilterSpec[] | undefined) => list?.map((x) => (x === f ? { ...f, value: [] as (string | number)[] } : x));
    return {
      empty: {
        call: {
          ...call,
          filters: swap(call.filters),
          populationFilters: swap(call.populationFilters),
          ...(call.rawSpec ? { rawSpec: { ...call.rawSpec, filters: swap(call.rawSpec.filters) } } : {}),
        },
        from,
      },
    };
  };
  const resolveList = (filters: FilterSpec[] | undefined, where: string): FilterSpec[] | undefined | { error: string } | { empty: { call: MetricCall; from: number } } => {
    if (!filters?.length) return filters;
    const out: FilterSpec[] = [];
    for (const f of filters) {
      if (!isCallRef(f.valueFrom)) {
        out.push(f);
        continue;
      }
      const j = f.valueFrom.call;
      const dep = results[j];
      const step = stepName(j);
      const ref = `${where}filter on ${f.column}`;
      if (!dep) return { error: `${ref}: ${step} did not run, so this step had nothing to filter by` };
      if (dep.status !== "ok") {
        return { error: `${ref}: ${step} ${dep.status === "NOT_COMPUTABLE" ? "was not computable" : "failed"} (${dep.reason ?? "no reason given"}), so this step could not be filtered by its rows — fix that step first` };
      }
      if (!dep.series) {
        return { error: `${ref}: ${step} returned a single figure, not rows — give it "dimension": ["${f.valueFrom.column}"] so this step has ids to filter by` };
      }
      if (!dep.series.length) return emptied(f, j);
      const col = f.valueFrom.column;
      if (!dep.series.some((row) => col in row)) {
        const keys = [...new Set(dep.series.flatMap((row) => Object.keys(row)))].filter((k) => !k.startsWith("_"));
        return { error: `${ref}: "${col}" is not a column of ${step}'s rows — its columns are: ${keys.join(", ")}` };
      }
      const values: (string | number)[] = [];
      const seen = new Set<string>();
      for (const row of dep.series) {
        const v = row[col];
        if (v === null || v === undefined || v === "") continue;
        if (typeof v !== "string" && typeof v !== "number") continue;
        const key = `${typeof v}:${v}`;
        if (seen.has(key)) continue;
        seen.add(key);
        values.push(v);
      }
      const limit = f.valueFrom.limit ?? MAX_DEPENDENT_VALUES;
      if (values.length > limit) {
        return {
          error: `${ref}: ${step} returned ${values.length} distinct ${col} values, over the ${limit} this step may filter by — bound the step with topKByChange or a preAggregate.topK, or raise valueFrom.limit (max ${MAX_DEPENDENT_VALUES})`,
        };
      }
      if (!values.length) return emptied(f, j);
      resolvedFrom ??= { call: j, count: values.length };
      out.push({ ...f, value: values });
    }
    return out;
  };
  const filters = resolveList(call.filters, "");
  if (filters && ("error" in filters || "empty" in filters)) return filters;
  const populationFilters = resolveList(call.populationFilters, "populationFilters ");
  if (populationFilters && ("error" in populationFilters || "empty" in populationFilters)) return populationFilters;
  const rawFilters = resolveList(call.rawSpec?.filters, "rawSpec.filters ");
  if (rawFilters && ("error" in rawFilters || "empty" in rawFilters)) return rawFilters;
  return {
    call: {
      ...call,
      ...(filters ? { filters: filters as FilterSpec[] } : {}),
      ...(populationFilters ? { populationFilters: populationFilters as FilterSpec[] } : {}),
      ...(call.rawSpec ? { rawSpec: { ...call.rawSpec, ...(rawFilters ? { filters: rawFilters as FilterSpec[] } : {}) } } : {}),
    },
    resolvedFrom,
  };
}

/**
 * The call with a redundant "<table>." prefix stripped from its metric
 * ("customer_facts.median_days_to_second_order" on table customer_facts) when
 * the bare name is a registered metric of that table. The executor already
 * resolved the compound form, but the RESULT kept it, so every later lookup
 * of the metric's definition by name missed — 4-Oct-2026 round 3, J2: the
 * calendar-days convention never reached the answer and "N days" was never
 * rewritten. Unchanged otherwise (the same object).
 */
export function bareMetricCall(call: MetricCall): MetricCall {
  const m = call.metric;
  if (!m || !m.startsWith(`${call.table}.`)) return call;
  const bare = m.slice(call.table.length + 1);
  return SEMANTIC_LAYER.tables[call.table]?.metrics.some((d) => d.name === bare) ? { ...call, metric: bare } : call;
}

/**
 * Execute the planner's resolved calls. Independent calls run in parallel,
 * as they always have — they're independent reads. A call that filters by an
 * earlier step's rows (T7, a `call` valueFrom) is a promise chained on its
 * dependency's promise: `promises[i]` awaits `promises[j]` for each j it
 * names, and since checkDependentSteps only admits j < i every promise it
 * waits on already exists — a topological order by construction, with no
 * explicit sort and no way to wait on itself. Each dependent call keeps the
 * ORIGINAL planned call on its result (valueFrom intact) plus `resolvedFrom`;
 * only the rewritten call is what the data service saw.
 * `opts` (T11): this turn's session upload tables and their owner — see ExecuteOptions.
 */
export async function executeMetricCalls(calls: MetricCall[], maxCalls: number = MAX_CALLS, opts?: ExecuteOptions): Promise<MetricResult[]> {
  // The window-year guard (date-context.ts): only when the caller names the question.
  const edge = opts?.question !== undefined ? await guardEdge() : undefined;
  const guard = opts?.question !== undefined ? guardWindowYears(calls.slice(0, maxCalls), opts.question, edge ?? null) : null;
  if (guard?.notes.size) logger.info({ question: opts?.question, notes: [...guard.notes.values()] }, "ask-metric: window moved to the most recent matching year");
  let results = await executeMetricCallsUnguarded(guard ? [...guard.calls, ...calls.slice(maxCalls)] : calls, maxCalls, opts);
  // B8: a week the data's last day cuts is labelled by that day and marked partial (the edge is read only when a week came back).
  if (results.some(hasWeekRows)) results = clampPartialWeeks(results, edge === undefined ? await guardEdge() : edge);
  if (!guard?.notes.size) return results;
  return results.map((r, i) => (guard.notes.has(i) ? { ...r, yearRule: guard.notes.get(i)! } : r));
}

/** A week row cut by the data's last day (or the window's first day): its days on record. */
export interface PartialWeek {
  /** The row's label before the clamp (the Saturday the week ends on). */
  label: string;
  /** First and last day of the week that the row holds, ISO. */
  start: string;
  end: string;
  /** Days of the 7 on record. */
  days: number;
  /** "data": the data ends inside the week; "window": the window starts inside it. */
  cutBy: "data" | "window";
}

/** The week keys a row can carry: the virtual `week` dimension and the weekly tables' `week_ending` (Saturday-ending weeks, virtual_dims/dates.py). */
const WEEK_KEY = /^(week|week_ending)$/;

const weekKeyOf = (r: MetricResult): string | undefined =>
  r.status === "ok" && r.series?.length ? [...(r.call.dimension ?? []), ...Object.keys(r.series[0] ?? {})].find((k) => WEEK_KEY.test(k)) : undefined;
const hasWeekRows = (r: MetricResult) => !!weekKeyOf(r);

const isoPlus = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * B8 (7-Oct-2026; batch-5 s1, defects.csv n=76): a week is labelled by the
 * Saturday it ends on, so with data to Thursday 1 Oct the last week read
 * "week ending 3 Oct" — two days the data does not have. In code, after
 * execution: a week row whose Saturday is past the data's last day is
 * relabelled with that day, the window's end is clamped the same way, and
 * every week row the data's edge or the window's start cuts is listed on the
 * result (partialWeeks) with the days it holds. The figures are untouched.
 * Pure; a no-op without an edge or a week key.
 */
export function clampPartialWeeks(results: MetricResult[], edge: string | null): MetricResult[] {
  if (!edge || !/^\d{4}-\d{2}-\d{2}$/.test(edge)) return results;
  return results.map((r) => {
    const key = weekKeyOf(r);
    if (!key || !r.series) return r;
    // a weekly table's window is in week labels: its first row is a whole week
    const weeklyTable = SEMANTIC_LAYER.tables[r.call.table]?.dateColumn === "week_ending";
    const windowStart = !weeklyTable && r.window?.start && /^\d{4}-\d{2}-\d{2}/.test(r.window.start) ? r.window.start.slice(0, 10) : null;
    const partialWeeks: PartialWeek[] = [];
    let clamped = false;
    const series = r.series.map((row) => {
      const label = row[key];
      if (typeof label !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(label)) return row;
      const weekStart = isoPlus(label, -6);
      const end = label > edge ? edge : label;
      const start = windowStart && windowStart > weekStart ? windowStart : weekStart;
      if (end < start) return row;
      const days = daysBetween(start, end);
      if (days < 7) {
        if (!partialWeeks.some((w) => w.label === label)) partialWeeks.push({ label, start, end, days, cutBy: end < label ? "data" : "window" });
      }
      if (end === label) return row;
      clamped = true;
      return { ...row, [key]: end };
    });
    if (!partialWeeks.length && !clamped) return r;
    const window = r.window?.end && r.window.end.slice(0, 10) > edge ? { ...r.window, end: edge, truncatedToLatest: true, latest: edge } : r.window;
    return { ...r, series, ...(window ? { window } : {}), ...(partialWeeks.length ? { partialWeeks } : {}) };
  });
}

async function executeMetricCallsUnguarded(calls: MetricCall[], maxCalls: number, opts?: ExecuteOptions): Promise<MetricResult[]> {
  const capped = calls.slice(0, maxCalls).map(bareMetricCall);
  if (calls.length > maxCalls) {
    logger.warn({ requested: calls.length }, "ask-metric: metric calls capped");
  }
  const steps = checkDependentSteps(capped);
  const promises: Promise<MetricResult>[] = [];
  capped.forEach((c, i) => {
    const step = steps[i]!;
    if ("error" in step) {
      promises.push(Promise.resolve(planErrorResult(c, step.error, opts)));
      return;
    }
    if (!step.on.length) {
      promises.push(executeOne(c, opts));
      return;
    }
    promises.push(
      (async (): Promise<MetricResult> => {
        const deps = await Promise.all(step.on.map((j) => promises[j]!));
        const byIndex: MetricResult[] = [];
        step.on.forEach((j, k) => {
          byIndex[j] = deps[k]!;
        });
        const resolved = resolveDependentCall(c, byIndex);
        if ("error" in resolved) return planErrorResult(c, resolved.error, opts);
        if ("empty" in resolved) {
          const { call: emptied, from } = resolved.empty;
          const label = `${labelFor(emptied, null, null, false, null, opts?.uploads)} — ${stepName(from)} returned no rows, so nothing to filter by`;
          logger.info({ call: label, from }, "ask-metric: dependent step's dependency returned no rows — answered empty, not run against the whole table");
          return { call: c, status: "ok", ...(c.dimension?.length ? { series: [] } : { value: null }), label, resolvedFrom: { call: from, count: 0 } };
        }
        logger.info({ from: resolved.resolvedFrom, call: labelFor(resolved.call, null, null, false, null, opts?.uploads) }, "ask-metric: dependent step resolved from an earlier step's rows");
        const r = await executeOne(resolved.call, opts);
        return { ...r, call: c, ...(resolved.resolvedFrom ? { resolvedFrom: resolved.resolvedFrom } : {}) };
      })(),
    );
  });
  return attachOffsetComparisons(await Promise.all(promises));
}

/**
 * Every field of a call EXCEPT its date window, in a stable string — two
 * calls with the same signature are the same question over two periods.
 * Key order is normalised because the planner and the baseline appender
 * (pulse-card-baseline.ts) build their objects independently.
 */
function callShapeSignature(call: MetricCall): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([k]) => k !== "dateRange")
          .sort(([a], [z]) => (a < z ? -1 : a > z ? 1 : 0))
          .map(([k, x]) => [k, stable(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(stable(call));
}

/** The shift-invariant part of a window: same lastNDays/start/end/mtd, different offset. */
function windowShapeSignature(dr: MetricDateRange | null | undefined): string {
  return JSON.stringify([dr?.lastNDays ?? null, dr?.start ?? null, dr?.end ?? null, dr?.mtd ?? false]);
}

/**
 * Attach the period-over-period delta the answer would otherwise have to work
 * out in its head.
 *
 * When the planner asks the same question twice over the same window shifted
 * back — `{lastNDays:1}` and `{lastNDays:1, offsetDays:7}`, the shape
 * pulse-card-baseline.ts appends and the planner emits for any "vs last week"
 * — the difference and the percentage change are the two figures the answer
 * is certain to state, and the model computing them itself is what the review
 * gate then flags (route-simple, 10-Sep: "₹1.30Cr" and its percentage both
 * flagged, both correct). Computing them HERE keeps the rule that a number in
 * an answer came from code, not from the model.
 *
 * Scalars only: a dimensioned pair would need rows matched entity by entity
 * across two result sets, which is a different (and riskier) job. Existing
 * values are never touched — this only adds fields.
 */
export function attachOffsetComparisons(results: MetricResult[]): MetricResult[] {
  results.forEach((r, i) => {
    if (r.status !== "ok" || typeof r.value !== "number" || !Number.isFinite(r.value) || r.series) return;
    const shift = shiftDaysOf(r.call.dateRange);
    const shape = callShapeSignature(r.call);
    const windowShape = windowShapeSignature(r.call.dateRange);
    // The nearest earlier twin: with three windows on one metric, "change" is
    // against the period immediately before, not the oldest one.
    let twin: MetricResult | undefined;
    results.forEach((other, k) => {
      if (other === r || other.status !== "ok" || typeof other.value !== "number" || other.series) return;
      // T7: a dependent step and the step it filtered by are two different
      // questions ("bills by store" and "bills at THOSE stores"), never a
      // before/after pair. Their ORIGINAL shapes already differ (one carries
      // the valueFrom filter, the other cannot reference itself), so the
      // signature test below would not pair them — this makes it explicit.
      if (r.resolvedFrom?.call === k || other.resolvedFrom?.call === i) return;
      if (callShapeSignature(other.call) !== shape) return;
      if (windowShapeSignature(other.call.dateRange) !== windowShape) return;
      const otherShift = shiftDaysOf(other.call.dateRange);
      if (otherShift <= shift) return;
      if (!twin || otherShift < shiftDaysOf(twin.call.dateRange)) twin = other;
    });
    if (!twin || typeof twin.value !== "number") return;
    r.change = r.value - twin.value;
    if (twin.value !== 0) r.changePct = ((r.value - twin.value) / twin.value) * 100;
    r.comparedTo = twin.label;
  });
  if (ASK_DEFAULT_COMPARISON) attachSameUnitComparisons(results);
  return results;
}

const DAY_MS = 86_400_000;
function resolvedDays(w: ResolvedWindow | undefined): number | null {
  if (!w?.start || !w.end) return null;
  const d = Math.round((Date.parse(`${w.end}T00:00:00Z`) - Date.parse(`${w.start}T00:00:00Z`)) / DAY_MS) + 1;
  return Number.isFinite(d) && d > 0 ? d : null;
}

/** A row's key across two result sets: its non-numeric, non-internal fields. */
function rowKey(row: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(row).filter((k) => k !== "value" && !k.startsWith("_") && typeof row[k] !== "number").sort().map((k) => [k, row[k]]));
}

/**
 * ASK_DEFAULT_COMPARISON (default-comparison.ts): the same call over an
 * EARLIER window of ANOTHER length — the default comparison's trailing 7 / 30
 * days, or the month before a calendar month — is a comparison only in the
 * same units. For each result with no twin yet: an additive metric is set per
 * day against the earlier window's daily average, a ratio against the same
 * ratio, and the figures land on `sameUnits`. A dimensioned result gets the
 * same per row (prior_per_day / prior_value, and each period's share of its
 * total), unless the code-built answer table folds the twin itself
 * (ASK_ANSWER_TABLE). Only adds fields.
 */
export function attachSameUnitComparisons(results: MetricResult[]): MetricResult[] {
  results.forEach((r, i) => {
    if (r.status !== "ok" || r.change !== undefined || r.sameUnits || !r.call.metric) return;
    const kind = comparisonKindOf(r.call.table, r.call.metric);
    const ownDays = resolvedDays(r.window);
    if (!kind || !ownDays || !r.window?.start) return;
    const shape = callShapeSignature(r.call);
    let twin: { res: MetricResult; k: number } | undefined;
    results.forEach((other, k) => {
      if (k === i || other.status !== "ok" || !other.window?.end || !resolvedDays(other.window)) return;
      if (!!other.series !== !!r.series || (!other.series && typeof other.value !== "number")) return;
      if (r.resolvedFrom?.call === k || other.resolvedFrom?.call === i) return;
      if (callShapeSignature(other.call) !== shape) return;
      if (!(other.window.end < r.window!.start!)) return;
      if (!twin || other.window.end > twin.res.window!.end!) twin = { res: other, k };
    });
    if (!twin) return;
    const s = twin.res;
    const otherDays = resolvedDays(s.window)!;
    const perDay = kind === "additive";
    if (kind === "period" && r.series) return;
    const base = { basis: perDay ? ("per_day" as const) : kind === "period" ? ("period" as const) : ("ratio" as const), ownDays, otherDays, otherLabel: s.label, otherWindow: s.window, otherIndex: twin.k };
    if (!r.series && typeof r.value === "number" && typeof s.value === "number") {
      const own = perDay ? r.value / ownDays : r.value;
      const other = perDay ? s.value / otherDays : s.value;
      r.sameUnits = { ...base, own: round2(own), other: round2(other), change: round2(own - other), ...(other !== 0 ? { changePct: round2(((own - other) / other) * 100) } : {}) };
      return;
    }
    if (!r.series || !s.series || ASK_ANSWER_TABLE) return;
    const prior = new Map(s.series.map((row) => [rowKey(row), row] as const));
    const complete = (x: MetricResult) => !x.truncated && !x.call.topKByChange;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const sum = (rows: Record<string, unknown>[]) => rows.reduce((t, row) => t + (num(row["value"]) ?? 0), 0);
    const [ownTotal, otherTotal] = [sum(r.series), sum(s.series)];
    const shares = perDay && complete(r) && complete(s) && ownTotal > 0 && otherTotal > 0;
    const cols: string[] = [];
    const priorKey = ownDays === 1 ? "prior_per_day" : ownDays === otherDays ? "prior_value" : `prior_scaled_to_${ownDays}_days`;
    r.series = r.series.map((row) => {
      const v = num(row["value"]);
      const p = prior.get(rowKey(row));
      const pv = p ? num(p["value"]) : complete(s) && perDay ? 0 : null;
      const out: Record<string, unknown> = { ...row };
      if (perDay) {
        // Same units as the row's own figure (9-Oct, f08: a September total sat beside an August daily
        // average): one day → the prior daily average; N days → the prior scaled to N days (equal
        // lengths: the prior total itself). Never a per-day figure beside a total.
        if (pv !== null) out[priorKey] = round2(ownDays === otherDays ? pv : (pv / otherDays) * ownDays);
        if (shares && v !== null) out["share_pct"] = round2((v / ownTotal) * 100);
        if (shares && pv !== null) out["prior_share_pct"] = round2((pv / otherTotal) * 100);
      } else if (pv !== null) {
        out["prior_value"] = pv;
      }
      for (const c of Object.keys(out)) if (!(c in row) && !cols.includes(c)) cols.push(c);
      return out;
    });
    const totals = perDay ? { own: round2(ownTotal / ownDays), other: round2(otherTotal / otherDays), change: round2(ownTotal / ownDays - otherTotal / otherDays) } : {};
    r.sameUnits = { ...base, ...totals, rowColumns: cols };
  });
  return results;
}

/**
 * ASK_METRIC_GOTCHAS: a metric's own gotchas on its line of the semantic
 * index — only the ones that metric alone carries (a note every metric of the
 * table repeats is the table's, and printing it per metric would multiply the
 * static prompt). Empty when there are none.
 */
export function metricOwnGotchas(t: { gotchas?: string[]; metrics: { gotchas?: string[] }[] }, m: { gotchas?: string[] }): string {
  const own = (m.gotchas ?? []).filter((g) => !(t.gotchas ?? []).includes(g) && t.metrics.filter((o) => o.gotchas?.includes(g)).length === 1);
  return own.length ? ` — NOTE: ${own.join(" · ")}` : "";
}

/**
 * ASK_METRIC_GOTCHAS: the metric's OWN gotchas (MetricDef.gotchas — "under-reports
 * checkout sessions, read orders"), under the first result that used it. Table
 * gotchas are printed with the table; these never reached the answer before.
 */
export function metricNoteLines(r: MetricResult, noted: Set<string>): string[] {
  if (!ASK_METRIC_GOTCHAS || !r.call.metric) return [];
  const key = `${r.call.table}.${r.call.metric}`;
  if (noted.has(key)) return [];
  noted.add(key);
  const table = SEMANTIC_LAYER.tables[r.call.table];
  const def = table?.metrics.find((m) => m.name === r.call.metric);
  const own = (def?.gotchas ?? []).filter((g) => !(table?.gotchas ?? []).includes(g));
  return own.length ? [`  METRIC NOTE (${def!.displayName}): ${own.join(" · ")}`] : [];
}

/** The same-units comparison under a result in GATHERED REAL DATA (ASK_DEFAULT_COMPARISON). */
export function sameUnitsLines(r: MetricResult): string[] {
  const c = r.sameUnits;
  if (!c) return [];
  const period = (w: ResolvedWindow | undefined) => (w?.start && w.end ? (w.start === w.end ? w.start : `${w.start} to ${w.end}`) : "the earlier window");
  const otherWhen = `[d${c.otherIndex}] ${period(c.otherWindow)}, ${c.otherDays} day${c.otherDays === 1 ? "" : "s"}`;
  const pct = c.changePct === undefined ? "" : ` (${c.changePct > 0 ? "+" : ""}${c.changePct.toFixed(1)}%)`;
  const tail = " — computed by the data service; state these, do not recompute them, and never set this result's total against the other window's total";
  if (c.rowColumns) {
    const cols = c.rowColumns.join(", ");
    return [
      `  SAME-UNITS COMPARISON with ${otherWhen}: each row carries ${cols} — ` +
        (c.basis === "per_day"
          ? `${c.ownDays === 1 ? "prior_per_day = the same row's daily average over the comparison window" : c.ownDays === c.otherDays ? "prior_value = the same row's total over the comparison window (same length)" : `prior_scaled_to_${c.ownDays}_days = the same row over the comparison window, per day × ${c.ownDays} (the same units as the row's own ${c.ownDays}-day total)`}; share_pct / prior_share_pct = the row's share of each period's total`
          : "prior_value = the same ratio for the row over the comparison window") +
        `${tail}. A row the comparison window does not hold has no prior figure. ` +
        `When the question names no other comparison, this IS the answer's comparison: show the prior column (headed by the comparison period, e.g. "27 Sep – 3 Oct daily avg" or "Aug, scaled to 30 days") and the two shares as columns beside each row of the table, and say in the prose how the leading rows compare.${ADDITIVE}`,
    ];
  }
  if (c.own === undefined || c.other === undefined || c.change === undefined) return [];
  if (c.basis === "period") {
    const days = c.ownDays === c.otherDays ? "" : ` (${c.ownDays} days against ${c.otherDays}: a distinct count, never put per day)`;
    return [`  SAME-UNITS COMPARISON with ${otherWhen}: ${c.own} against ${c.other} over the previous period${days}; difference ${c.change > 0 ? "+" : ""}${c.change}${pct}${tail}.${STATE_IT}`];
  }
  if (c.basis === "per_day") {
    const own = c.ownDays === 1 ? `${c.own} on the day` : `${c.own} per day over ${c.ownDays} days`;
    return [`  SAME-UNITS COMPARISON with ${otherWhen}: ${own} against a daily average of ${c.other}; difference ${c.change > 0 ? "+" : ""}${c.change} per day${pct}${tail}.${STATE_IT}`];
  }
  return [`  SAME-UNITS COMPARISON with ${otherWhen}: ${c.own} against ${c.other}, the same ratio over that window; difference ${c.change > 0 ? "+" : ""}${c.change}${/%|pct|rate|share/i.test(r.label) ? " percentage points" : ""}${pct}${tail}.${STATE_IT}`];
}

const ADDITIVE = " The comparison is added to the answer, never in place of a figure the question asks for: keep every asked figure (counts, spend, shares).";
const STATE_IT = ` When the question names no other comparison, this IS the answer's comparison: state the prior figure and the change beside the figure.${ADDITIVE}`;

// 120, not 40: an entity × date breakdown (11 stores × 7 days = 77 rows) must
// reach the answer whole — a truncated series made the model fill the
// missing cells and the gate strip them (3-Sep, "net sales by store, last 7
// days"). Prompt size is bounded by the planner's 1-6 calls, not this cap.
const SERIES_ROW_CAP = 120;

/**
 * Truncate an includeZeros series WITHOUT dropping a single `_noRows` row.
 * On a roster larger than the cap, plain slicing would silently discard some
 * of the entities-with-nothing — which is the exact failure the call was made
 * to avoid. Order is preserved; the rows that survive the cut are the ones
 * that had data.
 */
/**
 * Which rows of an over-cap entity breakdown the answer sees (2-Oct-2026).
 * The data service returns a grouped result in DIMENSION order, so a ranking
 * over ~450 products used to show the first 120 TITLES alphabetically — the
 * PilotStore g11 answer named the "fastest launches" from that slice and missed
 * the real top three. Over the cap, an entity breakdown keeps its BIGGEST
 * values (order preserved); a time series keeps its order (it is read as a
 * trend, and its dimension is a date). Under the cap nothing changes.
 */
export const TIME_DIMENSION = /(^|_)(date|day|week|month|hour|period|year)(_|$)|_at$|^week_ending$/;
function capSeriesRows(series: Record<string, unknown>[], cap: number): Record<string, unknown>[] {
  if (series.length <= cap) return series;
  const keys = Object.keys(series[0] ?? {}).filter((k) => k !== "value" && !k.startsWith("_"));
  if (keys.some((k) => TIME_DIMENSION.test(k))) return series.slice(0, cap);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.abs(v) : -1);
  const keep = new Set(
    series.map((r, i) => [i, num(r["value"])] as const).sort((x, y) => y[1] - x[1]).slice(0, cap).map(([i]) => i),
  );
  return series.filter((_, i) => keep.has(i));
}

/**
 * Ranked lists (2-Oct-2026, PilotStore g11): an entity breakdown comes back in
 * DIMENSION order, and the answer copied that order into a "fastest launches"
 * table (141 above 217). The executor sorts it by `value`, largest first, so
 * every reader — the answer, the table fallback, a dependent step's `limit` —
 * sees the ranking. A date, an ordinal band or a numeric dimension
 * (orders_count 1, 2, 3 …) keeps its own order: it is an axis, not a ranking.
 */
export const ORDINAL_DIMENSION = /(^|_)(band|bucket|bin|range|tier|seq|rank|dow|weekday|quarter|age|size|position)(_|$)|^day_of_week$/;
export function ranksByValue(call: MetricCall, series: Record<string, unknown>[]): boolean {
  const dims = call.dimension ?? [];
  if (!dims.length || call.topKByChange || call.cumulative || call.rollingWindow || call.includeZeros) return false;
  if (dims.some((d) => TIME_DIMENSION.test(d) || ORDINAL_DIMENSION.test(d))) return false;
  if (series.some((r) => dims.some((d) => typeof r[d] === "number"))) return false;
  return series.filter((r) => typeof r["value"] === "number" && Number.isFinite(r["value"])).length >= 2;
}

/** Largest `value` first; rows with no value last; ties keep their order. */
export function rankByValue(series: Record<string, unknown>[]): Record<string, unknown>[] {
  const v = (r: Record<string, unknown>) => (typeof r["value"] === "number" && Number.isFinite(r["value"]) ? (r["value"] as number) : null);
  return series
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const x = v(a.r);
      const y = v(b.r);
      if (x === null || y === null) return x === null && y === null ? a.i - b.i : x === null ? 1 : -1;
      return y - x || a.i - b.i;
    })
    .map(({ r }) => r);
}

/** A ranked breakdown longer than this gets the RANKED line (a list the answer will cut). */
const RANKED_NOTE_MIN_ROWS = 10;
const fmtStat = (n: number) => String(Math.round(n * 100) / 100);

/** "RANKED …" — size, median and rows above it, so a cut list says "top K of N". */
function rankedLine(r: MetricResult): string | undefined {
  if (!r.ranked || !r.series || r.series.length <= RANKED_NOTE_MIN_ROWS) return undefined;
  const vals = r.series.map((row) => row["value"]).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (vals.length <= RANKED_NOTE_MIN_ROWS) return undefined;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const above = vals.filter((x) => x > median).length;
  const empty = r.series.length - vals.length;
  const what = (r.call.dimension ?? []).join(" × ");
  const way = r.rankDir === "asc" ? "smallest first" : "largest first";
  return (
    `  RANKED by value, ${way}: ${vals.length} ${what} rows with a value${empty ? ` (+${empty} with none)` : ""}; ` +
    `median ${fmtStat(median)}; ${above} above the median. A table or list that shows fewer rows is "the top K of ${vals.length}" ` +
    `(or "K of the ${above} above the median") and keeps this order — never "the full list" or "all".`
  );
}

/**
 * Ranking with low volume (founder, 4-Oct-2026, decision 6). The ranking is
 * kept as it is; when MOST rows of a ranked list rest on a handful of units,
 * orders or customers (under LOW_VOLUME_MIN each), the answer highlights the
 * top 5–10 and says the rest are low volume instead of reading a long tail of
 * 1s and 2s as a ranking. The volume of a row is the base it carries: a
 * rate's denominator, an average's count, a custom formula's units / orders /
 * customers column, else the value itself when the metric counts units,
 * orders or customers.
 */
export const LOW_VOLUME_MIN = 5;
const LOW_VOLUME_MIN_ROWS = 10;
const VOLUME_COLUMN = /(^|_)(units?|qty|quantity|orders?|order_count|customers?|buyers?|count|n)$/i;
const VOLUME_UNIT = /^(units?|orders?|customers?|buyers?|bills?)$/i;
/** A base column named with the noun first ("customers_acquired", "orders_total"). */
const VOLUME_BASE = /^(?:total_)?(orders?|customers?|buyers?|units?)(_[a-z]+)?$/i;
/** Money, rates and ratios are never a volume ("first_order_discount_inr" names an order but counts rupees). */
const VOLUME_NOT = /_inr$|(^|_)(discount|sales|revenue|value|amount|price|cost|spend|pct|rate|share|avg|mean|median|per)(_|$)/i;
/** A count of an OUTCOME among the base — a rate's numerator, never the volume. */
const VOLUME_OUTCOME = /(^|_)(repeat\w*|returning|second|converted|retained|churned|lost|lapsed|came_back)(_|$)/i;
const VOLUME_CLASSES = [/(^|_)(orders?|order_count|bills?)(_|$)/i, /(^|_)(customers?|buyers?)(_|$)/i, /(^|_)(units?|qty|quantity)(_|$)/i, /(^|_)(count|n)$/i];

export function volumeOf(r: MetricResult): { column: string; what: string } | null {
  const rows = r.series ?? [];
  const first = rows[0] ?? {};
  if (rows.some((row) => typeof row["denominator"] === "number")) return { column: "denominator", what: "in the base" };
  if (rows.some((row) => typeof row["count"] === "number")) return { column: "count", what: "rows behind the value" };
  if (r.call.derived) {
    // A custom formula's volume is its BASE — the orders, else the customers
    // the code / group brought — never an OUTCOME count that is a rate's
    // numerator (4-Oct J20 round 2: "repeat_customers" made DIY100, with 92
    // orders and 0 repeaters, "low volume"). Orders first, then customers /
    // buyers, then units, then a plain count.
    const keys = Object.keys(first).filter((k) => rows.some((row) => typeof row[k] === "number"));
    const base = keys.filter((k) => (VOLUME_COLUMN.test(k) || VOLUME_BASE.test(k)) && !VOLUME_OUTCOME.test(k) && !VOLUME_NOT.test(k));
    // retest-b9 J18: within a class, a column at or above every other one on every row is the base — a count
    // among the base (a numerator the outcome words above do not name, "customers_returned" beside
    // "customers") is never the volume. Columns that cross (two periods' units) keep the first.
    const atOrAbove = (k: string, o: string) => rows.every((row) => typeof row[k] !== "number" || typeof row[o] !== "number" || (row[k] as number) >= (row[o] as number));
    const baseOfClass = (ks: string[]) => ks.find((k) => ks.every((o) => o === k || atOrAbove(k, o))) ?? ks[0];
    const col = VOLUME_CLASSES.map((re) => baseOfClass(base.filter((k) => re.test(k)))).find(Boolean);
    // "orders_count" reads "orders" ("2 orders", never "2 orders count")
    return col ? { column: col, what: col.replace(/_count$/, "").replace(/_/g, " ") } : null;
  }
  const def = r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
  if (def && VOLUME_UNIT.test(def.unit.trim())) return { column: "value", what: def.unit.trim() };
  return null;
}

// ── The minimum base scales with the data (batch-4 j3, j18; founder, 5-Oct-2026) ──
//
// A fixed floor of 5 let "EDP Perfume, 3 of 6 first-order customers (50%)"
// lead a repeat-rate ranking whose real leaders sit on 30-66 customers, and
// let 8- and 9-customer categories headline "which categories lose
// customers". A RATE ranked across rows needs a base big enough that the rate
// is more than one or two events: at the rows' pooled rate p (the rarer of p
// and 1 - p: repeat or loss is the same reading) a row's base must expect at
// least RATE_EVENTS_MIN events, i.e. a base of RATE_EVENTS_MIN / p, capped at
// RATE_BASE_MAX (the small-base line's own 30) and never under LOW_VOLUME_MIN.
// It never rises above the MIN_QUALIFYING-th largest base, so a short list
// still ranks its biggest rows. A result that is not a rate (a count, a sum, an
// average, a per-X over rupees) keeps LOW_VOLUME_MIN.

/** A rate's floor never asks for more than this many in a row's base (the small-base line's minimum). */
export const RATE_BASE_MAX = 30;
/** The pooled rate must expect at least this many events in a row's base. */
const RATE_EVENTS_MIN = 2;
/** The floor never leaves fewer than this many rows ranked. */
const MIN_QUALIFYING = 5;
const RATE_COLUMN = /(^|_)(pct|percent|percentage|rate|share)(_|$)/i;

const finiteNum = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** The rows' pooled rate (0-1) over their base column, when the result is a rate over that base; null otherwise. */
export function pooledRate(r: Pick<MetricResult, "series" | "call">, baseColumn: string): number | null {
  const rows = r.series ?? [];
  if (!rows.length) return null;
  if (baseColumn === "denominator") {
    let num = 0;
    let den = 0;
    for (const row of rows) {
      const a = finiteNum(row["numerator"]);
      const b = finiteNum(row["denominator"]);
      if (a === null || b === null || b <= 0) continue;
      if (a < 0 || a > b) return null; // not a share of the base
      num += a;
      den += b;
    }
    return den > 0 ? num / den : null;
  }
  // a formula: a share / rate / pct column beside the base (repeat_rate_pct over first_order_customers)
  const keys = Object.keys(rows[0] ?? {}).filter((k) => k !== baseColumn && !k.startsWith("_") && RATE_COLUMN.test(k) && rows.some((row) => finiteNum(row[k]) !== null));
  for (const k of keys) {
    const vals = rows.map((row) => finiteNum(row[k])).filter((x): x is number => x !== null);
    if (vals.some((x) => x < 0 || x > 100)) continue;
    const scale = vals.some((x) => x > 1) ? 100 : 1;
    let weighted = 0;
    let base = 0;
    for (const row of rows) {
      const v = finiteNum(row[k]);
      const b = finiteNum(row[baseColumn]);
      if (v === null || b === null || b <= 0) continue;
      weighted += (v / scale) * b;
      base += b;
    }
    if (base > 0) return weighted / base;
  }
  return null;
}

/**
 * The minimum base a row needs to be ranked: LOW_VOLUME_MIN, or for a rate the
 * base at which the pooled rate expects RATE_EVENTS_MIN events (capped at
 * RATE_BASE_MAX, never above the MIN_QUALIFYING-th largest base). A list of
 * fewer than LOW_VOLUME_MIN_ROWS rows keeps LOW_VOLUME_MIN.
 */
export function volumeFloor(r: Pick<MetricResult, "series" | "call">, vol: { column: string } | null = volumeOf(r as MetricResult)): number {
  // a short list (under LOW_VOLUME_MIN_ROWS rows) is read whole: only a long ranking has a tail to cut
  if (!vol || vol.column === "value" || !r.series || r.series.length < LOW_VOLUME_MIN_ROWS) return LOW_VOLUME_MIN;
  const p = pooledRate(r, vol.column);
  if (p === null) return LOW_VOLUME_MIN;
  const rare = Math.min(p, 1 - p);
  let floor = rare > 0 ? Math.max(LOW_VOLUME_MIN, Math.min(RATE_BASE_MAX, Math.ceil(RATE_EVENTS_MIN / rare))) : RATE_BASE_MAX;
  const bases = r.series
    .map((row) => finiteNum(row[vol.column]))
    .filter((x): x is number => x !== null)
    .sort((a, b) => b - a);
  if (bases.length >= MIN_QUALIFYING) floor = Math.min(floor, Math.max(LOW_VOLUME_MIN, bases[MIN_QUALIFYING - 1]!));
  return floor;
}

/** "LOW VOLUME …" under a ranked list whose rows mostly rest on fewer than the floor's units / orders / customers. */
export function lowVolumeLine(r: MetricResult): string | undefined {
  if (r.status !== "ok" || !r.series || r.series.length < LOW_VOLUME_MIN_ROWS) return undefined;
  if (!r.ranked && !r.call.derived && !r.call.topKByChange) return undefined;
  const vol = volumeOf(r);
  if (!vol) return undefined;
  const min = volumeFloor(r, vol);
  const vols = r.series.map((row) => row[vol.column]).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (vols.length < LOW_VOLUME_MIN_ROWS) return undefined;
  const low = vols.filter((x) => x < min).length;
  if (low * 2 <= vols.length) return undefined;
  const k = Math.min(10, Math.max(5, vols.length - low));
  return (
    `  LOW VOLUME: ${low} of ${vols.length} rows have under ${min} ${vol.what} ("${vol.column}"). Keep this ranking as given, ` +
    `but highlight only its top ${k} rows that qualify (not marked _lowVolume) and say the other ${vols.length - k} are low volume (most under ${min} ${vol.what}) — never present the order of the low-volume tail as meaningful.`
  );
}

/**
 * The rows of a ranked result below the minimum-volume rule (fewer than
 * LOW_VOLUME_MIN in the row's OWN volume column: a rate's denominator, an
 * average's count, a custom formula's orders / customers column). 4-Oct J20:
 * MUSKAAN100 — one acquired customer — led "cost per repeat customer" above
 * GG100's 324. The answer may not lead with such a row (answer-conventions.ts
 * lowVolumeLeadFindings, repaired at finalize). Null when the result is not a
 * ranking, its volume IS its value (a "fewest orders" question legitimately
 * leads with a small row), or no row / every row is low.
 */
export function lowVolumeRows(r: MetricResult): { column: string; what: string; low: Set<number>; min: number } | null {
  if (r.status !== "ok" || !r.series || r.series.length < 2) return null;
  if (!r.ranked && !r.call.derived && !r.call.topKByChange) return null;
  const vol = volumeOf(r);
  if (!vol || vol.column === "value") return null;
  // batch-4 j3 / j18: the floor scales with the data (volumeFloor)
  const min = volumeFloor(r, vol);
  const low = new Set<number>();
  let qualifying = 0;
  r.series.forEach((row, i) => {
    const v = row[vol.column];
    if (typeof v !== "number" || !Number.isFinite(v)) return;
    if (v < min) low.add(i);
    else qualifying++;
  });
  return low.size && qualifying ? { ...vol, low, min } : null;
}

/**
 * "LEAD MEASURE …" (ASK_ROLES, 4-Oct J20 round 3) — a custom formula with two
 * or more per-X columns over one denominator (first-order discount ÷ repeat
 * customers, all the code's discount ÷ repeat customers): the one it is
 * ORDERED by is the question's reading (graph.ts orders it so, answer-
 * conventions.ts readingOrder); the others are partial readings, each named
 * with its own label only.
 */
function leadMeasureLine(r: MetricResult): string | undefined {
  const steps = (r.call.derived?.query as { steps?: { orderBy?: unknown }[] } | undefined)?.steps;
  const ob = steps?.length ? steps[steps.length - 1]!.orderBy : undefined;
  const col = Array.isArray(ob) && typeof ob[0] === "string" ? ob[0].replace(/^[-+]/, "") : null;
  const m = col ? /^(.+)_per_(.+)$/.exec(col) : null;
  if (!m || !r.series?.length) return undefined;
  const sibs = Object.keys(r.series[0] ?? {}).filter((k) => k !== col && new RegExp(`_per_${m[2]}$`).test(k) && r.series!.some((row) => typeof row[k] === "number"));
  if (!sibs.length) return undefined;
  return (
    `  LEAD MEASURE: "${col}" is the question's reading — lead with it and rank by it. ${sibs.map((k) => `"${k}"`).join(", ")} ${sibs.length === 1 ? "is a partial reading" : "are partial readings"}: ` +
    "name each only with its own label, never as the total, and never put one number under another's name."
  );
}

/** "LOW-VOLUME ROWS …" — what the _lowVolume mark on a ranked result's rows means (ASK_ROLES). */
function lowVolumeMarkLine(r: MetricResult, lv: { column: string; what: string; low: Set<number>; min: number }): string {
  return (
    `  LOW-VOLUME ROWS: ${lv.low.size} of ${r.series!.length} rows are marked "_lowVolume": true (under ${lv.min} ${lv.what}, "${lv.column}"). ` +
    `They are listed AFTER the rows that qualify (in their own ranked order), and the answer never LEADS with one nor ranks one above a qualifying row: the headline is the first row without the mark, a table lists the qualifying rows first; name a marked row only as low volume.`
  );
}

/** A rate's base is small when it has fewer than this many in the denominator… */
const SMALL_BASE_MIN_DENOMINATOR = 30;
/** …or, for a share of the base (a %), fewer than this many in the numerator. */
const SMALL_BASE_MIN_EVENTS = 20;

function isSmallBase(num: unknown, den: unknown, scale: number): boolean {
  if (typeof den !== "number" || !Number.isFinite(den)) return false;
  if (den < SMALL_BASE_MIN_DENOMINATOR) return true;
  return scale === 100 && typeof num === "number" && num >= 0 && num <= den && num < SMALL_BASE_MIN_EVENTS;
}

/** "RATE BASIS …" and "SMALL BASE …" under a ratio result (ratioParts). */
function rateBasisLines(r: MetricResult): string[] {
  const b = r.ratioBasis;
  if (!b) return [];
  const pct = b.scale === 100 ? " × 100" : b.scale !== 1 ? ` × ${b.scale}` : "";
  const out: string[] = [];
  if (r.series?.some((row) => "denominator" in row)) {
    out.push(
      `  RATE BASIS: value = numerator ÷ denominator${pct} on every row; numerator = ${b.numerator}; denominator = ${b.denominator} — both within this call's window and filters. ` +
        `The count to show beside this rate is its own denominator ("numerator of denominator"), never a count from another call (a different population).`,
    );
    const dims = r.call.dimension ?? [];
    const small = r.series.filter((row) => isSmallBase(row["numerator"], row["denominator"], b.scale));
    if (small.length) {
      const name = (row: Record<string, unknown>) =>
        typeof row["_name"] === "string" && row["_name"] ? row["_name"] : dims.map((d) => String(row[d] ?? "—")).join(" / ");
      // Two tiers (2-Oct J18): a base under 30 is too small to RANK at all
      // (0 of 14 read as "loses every customer"); a base of 30+ with few
      // events is rankable but needs its caveat — every category's repeat
      // rate has under 20 repeaters, and the lowest of them IS the answer.
      const tooSmall = (row: Record<string, unknown>) => typeof row["denominator"] === "number" && (row["denominator"] as number) < SMALL_BASE_MIN_DENOMINATOR;
      out.push(
        `  SMALL BASE: ${small.slice(0, 12).map((row) => `${name(row)} (${row["numerator"]} of ${row["denominator"]}${tooSmall(row) ? ", too small to rank" : ""})`).join(", ")}${small.length > 12 ? ` and ${small.length - 12} more` : ""} — ` +
          `fewer than ${SMALL_BASE_MIN_DENOMINATOR} in the base or ${SMALL_BASE_MIN_EVENTS} counted: a handful of cases moves this rate by points. Say so beside it. ` +
          `A group marked "too small to rank" is never the leader or the worst: leave it out of a highest/lowest list, or name it only as too small to judge.`,
      );
    }
  } else if (r.ratioParts) {
    const { numerator: n, denominator: d } = r.ratioParts;
    out.push(`  RATE BASIS: ${r.value ?? "no data"} = ${n ?? "—"} ÷ ${d ?? "—"}${pct}; numerator = ${b.numerator}; denominator = ${b.denominator}. Quote ${d ?? "the denominator"} as this rate's base.`);
    if (isSmallBase(n, d, b.scale)) {
      out.push(`  SMALL BASE: ${n} of ${d} — a handful of cases moves this rate by points; say so beside it.`);
    }
  }
  return out;
}

/** "BASE …" and "SMALL BASE …" under a median/average breakdown whose rows carry `count` (attachGroupCounts). */
function groupCountLines(r: MetricResult): string[] {
  if (!r.series?.some((row) => typeof row["count"] === "number") || r.ratioBasis) return [];
  const dims = r.call.dimension ?? [];
  const name = (row: Record<string, unknown>) => dims.map((d) => String(row[d] ?? "—")).join(" / ");
  const out = [
    `  BASE: "count" on each row is how many rows (e.g. customers) that row's value summarises. Quote it beside the value ("10 days, over 209 repeat customers"), never a count from another call.`,
  ];
  const small = r.series.filter((row) => typeof row["count"] === "number" && (row["count"] as number) < SMALL_BASE_MIN_DENOMINATOR);
  if (small.length) {
    out.push(
      `  SMALL BASE: ${small.slice(0, 12).map((row) => `${name(row)} (over ${row["count"]})`).join(", ")}${small.length > 12 ? ` and ${small.length - 12} more` : ""} — ` +
        `fewer than ${SMALL_BASE_MIN_DENOMINATOR} rows: one or two cases set this value. Never present it as the group's typical figure or a pattern; leave it out, or name it as too few to judge.`,
    );
  }
  return out;
}

/** A ratio side in words: "SUM(repeat_within_60d) on customer_facts". */
function specWords(spec: MetricSpec): string {
  if (spec.kind === "simple") {
    const where = spec.filters?.length ? ` where ${spec.filters.map((f) => `${f.column} ${f.op} ${JSON.stringify(f.value)}`).join(" and ")}` : "";
    return `${spec.aggregation}(${spec.column})${where} on ${spec.table}`;
  }
  if (spec.kind === "registry") return `${spec.fn}()`;
  if (spec.kind === "store_attr") return `store ${spec.attr}`;
  if (spec.kind === "ratio") return `(${specWords(spec.numerator)}) ÷ (${specWords(spec.denominator)})`;
  return spec.kind;
}

/**
 * The series rows the gathered block prints for a result — every model call
 * (answer, revise, agent) and the validator's trace see exactly these. A
 * result in the asked direction (rankDir) keeps its first rows; otherwise the
 * SERIES_ROW_CAP largest values. Anything built from a result for the reader
 * (pipeline-steps applyVizFallbacks) keeps to these rows, or its figures can
 * never trace (24-Nov-2026 prod: a 327-row forced table, rows 121+ flagged).
 */
export function shownSeriesRows(r: Pick<MetricResult, "series" | "population" | "rankDir">): Record<string, unknown>[] {
  const series = r.series ?? [];
  return r.population ? keepNoRows(series, SERIES_ROW_CAP) : r.rankDir ? series.slice(0, SERIES_ROW_CAP) : capSeriesRows(series, SERIES_ROW_CAP);
}

function keepNoRows(series: Record<string, unknown>[], cap: number): Record<string, unknown>[] {
  if (series.length <= cap) return series;
  const zero = series.filter((r) => r["_noRows"] === true);
  if (zero.length >= cap) return zero; // pathological: the answer is the whole roster
  const budget = cap - zero.length;
  let kept = 0;
  return series.filter((r) => (r["_noRows"] === true ? true : kept++ < budget));
}

/**
 * A lakh/crore reading of a rupee scalar, printed beside the raw integer in
 * the gathered block so the model states it instead of converting it.
 * cal-02 (gap-fixes run, 10-Sep-2026): the executor returned 178445233 and
 * the answer wrote "₹1.78Cr" — a dropped digit in the Indian grouping — in
 * every rupee figure of the answer; the review gate cleared the table cells
 * but the prose shipped wrong. Only for labels that say they are rupees.
 */
export function inrHint(label: string, n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "";
  if (!/₹|\bINR\b|\bRs\.?\b|_inr\b/i.test(label)) return "";
  const a = Math.abs(n);
  if (a < 1000) return "";
  const sign = n < 0 ? "-" : "";
  if (a >= 1e7) return ` (= ${sign}₹${(a / 1e7).toFixed(2)}Cr)`;
  if (a >= 1e5) return ` (= ${sign}₹${(a / 1e5).toFixed(a >= 1e6 ? 1 : 2)}L)`;
  return ` (= ${sign}₹${Math.round(a).toLocaleString("en-IN")})`;
}

/**
 * The GATHERED REAL DATA prompt block — computed figures the answer call
 * must write from. Numbers here came from the executor, not the model.
 */
/**
 * A result whose answer table is built in code (answer-table.ts): the block
 * prints its ANSWER TABLE and FACTS lines instead of its rows, and the
 * same-dimension results folded into that table as columns print one line
 * instead of theirs. Plain data, so this module does not import the builder.
 */
export interface BuiltTableBlock {
  index: number;
  folded: number[];
  lines: string[];
}

/**
 * A row keyed by store_id gets the store's name beside the id, so the answer
 * names stores the way the owner knows them (prod, 5-Oct: a custom-formula
 * answer listed "s10 at 422.93, s6 at 444.8…"). The name comes from this
 * brand's store list (storeNameById is per brand); "web" reads "Online". A
 * row that already carries a name, or an id with no known name, is unchanged.
 */
export function withStoreName(row: Record<string, unknown>): Record<string, unknown> {
  const id = row["store_id"];
  if (typeof id !== "string" || "store_name" in row) return row;
  const name = storeNameById.get(id) ?? (id === "web" ? "Online" : undefined);
  if (!name) return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v;
    if (k === "store_id") out["store_name"] = name;
  }
  return out;
}

export function gatheredDataBlock(results: MetricResult[], opts: { answerTable?: BuiltTableBlock | null } = {}): string | undefined {
  if (!results.length) return undefined;
  const lines: string[] = [];
  let historyNoted = false;
  // ASK_METRIC_GOTCHAS: each metric's own gotchas, once per block.
  const notedMetrics = new Set<string>();
  // The [dN] tag names each result set so a component tile's slots can reference
  // it by dataset (Fix A — multiple executed result sets). N is the call index.
  results.forEach((r, i) => {
    // A supporting result (agent-gathered on a causal turn) carries the same
    // "not a cause" tag an unverified investigation item does.
    const tag = `[d${i}] ${r.status === "ok" && r.evidenceRole === "supporting" ? `${UNVERIFIED_TAG} ` : ""}`;
    // Guard 3: a raw fallback measured differently from its dictionary metric
    // says so directly under its own label (rawFallbackNote).
    const measureNote = r.status === "ok" ? rawFallbackNote(r.call) : undefined;
    const built = opts.answerTable?.index === i ? opts.answerTable : null;
    if (r.status === "ok" && r.series && opts.answerTable?.folded.includes(i)) {
      lines.push(`${tag}${r.label}: its figures are columns of the ANSWER TABLE of [d${opts.answerTable.index}] (${r.series.length} rows, not repeated here).`);
      if (r.distinctTotal !== undefined) lines.push(`  DISTINCT TOTAL across all groups: ${r.distinctTotal} — the groups overlap, so the rows do NOT add up to it; never add them together.`);
    } else if (r.status === "ok" && r.series && built) {
      // The rows are summarised by the built table: its notes stay, the
      // SMALL BASE caveats (a different threshold) and the ranking notes go.
      lines.push(`${tag}${r.label}:`);
      if (measureNote) lines.push(`  MEASURE NOTE: ${measureNote}`);
      lines.push(...derivedColumnLines(r.columns));
      lines.push(...[...rateBasisLines(r), ...groupCountLines(r)].filter((l) => !l.startsWith("  SMALL BASE")));
      lines.push(...built.lines);
      const note = nullDroppedNote(r);
      if (note) lines.push(`  ${note}`);
      if (getBrand() && r.call.table === CUSTOMER_RETURN_TABLE && !historyNoted) {
        historyNoted = true;
        lines.push(`  HISTORY: ${SYNCED_HISTORY}.`);
      }
    } else if (r.status === "ok" && r.series) {
      // A result in the asked direction (rankDir) keeps its first rows — the
      // smallest when the question asked for the lowest.
      const shown = shownSeriesRows(r);
      lines.push(`${tag}${r.label}:`);
      if (measureNote) lines.push(`  MEASURE NOTE: ${measureNote}`);
      lines.push(...derivedColumnLines(r.columns));
      lines.push(...rateBasisLines(r));
      lines.push(...groupCountLines(r));
      lines.push(...sameUnitsLines(r));
      lines.push(...metricNoteLines(r, notedMetrics));
      const rankedNote = rankedLine(r);
      if (rankedNote) lines.push(rankedNote);
      const lowVolume = lowVolumeLine(r);
      if (lowVolume) lines.push(lowVolume);
      // ASK_ROLES: rows under the minimum volume are MARKED in the ranked
      // result itself, so the answer can see which row may not lead.
      const lv = ASK_ROLES ? lowVolumeRows(r) : null;
      const lowRows = lv ? new Set([...lv.low].map((i) => r.series![i])) : null;
      if (lv) lines.push(lowVolumeMarkLine(r, lv));
      const leadMeasure = ASK_ROLES ? leadMeasureLine(r) : undefined;
      if (leadMeasure) lines.push(leadMeasure);
      // B8: a week the data's last day (or the window's start) cuts — its label is its last day on record
      for (const w of r.partialWeeks ?? []) lines.push(`  PARTIAL WEEK: the row labelled ${w.end} holds ${w.start} to ${w.end}, ${w.days} of 7 days (${w.cutBy === "data" ? "the data ends on that day" : "the window starts mid-week"}) — call it partial, never a full week.`);
      // Completeness, stated before the rows. This is the whole point of an
      // includeZeros call: the answer must be able to say "7 of 120" and must
      // not be able to mistake a subset for the whole (9-Sep — see
      // semantic-layer/entity-populations.ts).
      if (r.population) {
        const p = r.population;
        lines.push(
          `  COMPLETE POPULATION: all ${p.total} ${p.dimension} values from ${p.table} — ` +
            `${p.withData} had rows in this window, ${p.withNoRows} had NONE (those rows are ` +
            `marked "_noRows": true). This list is exhaustive: every ${p.dimension} that exists ` +
            `is below, so the entities with no activity are exactly the _noRows rows — name all ` +
            `${p.withNoRows} of them, and never answer this from a different metric's row count.`,
        );
      }
      // ASK_ROLES (4-Oct J20, round 2): the qualifying rows first, then the
      // low-volume ones, each group in the result's own order — the ranked
      // result the answer reads is never headed by a row under the minimum.
      const ordered = lowRows ? [...shown.filter((row) => !lowRows.has(row)), ...shown.filter((row) => lowRows.has(row))] : shown;
      for (const row of ordered) {
        const named = withStoreName(row);
        lines.push(`  ${JSON.stringify(lowRows?.has(row) ? { ...named, _lowVolume: true } : named)}`);
      }
      if (r.series.length > SERIES_ROW_CAP) {
        const byValue = !r.population && !r.rankDir && shown !== r.series && shown.length === SERIES_ROW_CAP
          && !Object.keys(r.series[0] ?? {}).some((k) => k !== "value" && !k.startsWith("_") && TIME_DIMENSION.test(k));
        lines.push(`  (+${r.series.length - SERIES_ROW_CAP} more rows${byValue ? ` — the ${SERIES_ROW_CAP} largest values are shown; the rest are smaller` : r.rankDir ? ` — the first ${SERIES_ROW_CAP} in this order are shown; the rest come after them` : ""})`);
      }
      // What the grouping had to leave out. Directly under its own result,
      // not in a footnote — the model is reading these rows to write a total.
      const note = nullDroppedNote(r);
      if (note) lines.push(`  ${note}`);
      if (getBrand() && r.call.table === CUSTOMER_RETURN_TABLE && !historyNoted) {
        historyNoted = true;
        lines.push(`  HISTORY: ${SYNCED_HISTORY}.`);
      }
      if (r.weekdayBaseline) {
        lines.push(
          "  weekday_baseline = each group's OWN weekday baseline for this day (median of its trailing 4 same-weekday values) and vs_baseline_pct = value vs it, computed by the data service. " +
            "This is the baseline / the expected figure; a result labelled \"same day last week\" is ONE earlier day — call it that, never the baseline or what was expected.",
        );
      }
      if (r.distinctTotal !== undefined) {
        const counted = r.call.metric ?? r.call.rawSpec?.column ?? "the count";
        const rowsSum = r.series.reduce((a, row) => a + (typeof row["value"] === "number" ? (row["value"] as number) : 0), 0);
        const overlap = Math.round(rowsSum - r.distinctTotal);
        lines.push(
          `  DISTINCT TOTAL across all groups: ${r.distinctTotal} — the ${r.call.dimension?.join(", ")} groups OVERLAP` +
            (overlap > 0 ? `: ${overlap} are in more than one group` : " (one entity can be in more than one)") +
            `, so these rows do NOT add up to it. State ${r.distinctTotal} as the total of ${counted}; never add the rows together. ` +
            `share_of_distinct_pct is each group's share of ${r.distinctTotal}, computed by the data service — quote it as is; the shares overlap, so they sum past 100%. ` +
            `In a table, label the total row so it says so, e.g. "All (distinct${overlap > 0 ? `; ${overlap} in both` : ""})", with "—" in its share cell.`,
        );
      }
    } else if (r.status === "ok") {
      lines.push(`${tag}${r.label}: ${r.value ?? "no data"}${inrHint(r.label, r.value)}`);
      if (measureNote) lines.push(`  MEASURE NOTE: ${measureNote}`);
      lines.push(...derivedColumnLines(r.columns));
      lines.push(...rateBasisLines(r));
      // The delta against this call's own earlier twin, computed by the
      // executor (attachOffsetComparisons). Printed under the value so the
      // answer states it rather than subtracting the two figures itself.
      if (r.change !== undefined) {
        const pct = r.changePct === undefined ? "" : ` (${(Math.round(r.changePct * 10) / 10).toFixed(1)}%)`;
        lines.push(
          `  change vs ${r.comparedTo ?? "the earlier window"}: ${Math.round(r.change * 100) / 100}${inrHint(r.label, r.change)}${pct}` +
            ` — computed by the data service; state these, do not recompute them`,
        );
      }
      lines.push(...sameUnitsLines(r));
      lines.push(...metricNoteLines(r, notedMetrics));
    } else if (r.status === "NOT_COMPUTABLE") {
      lines.push(`${tag}${r.label}: NOT COMPUTABLE — ${r.reason ?? "no data source"}`);
      // Brand mode: what would unblock it, in the contract's own words — the
      // 2-Oct re-run's answers turned "unit costs are entered for 71% of
      // sales" into "cost data is not loaded".
      if (getBrand() && r.unblockedBy && !(r.reason ?? "").includes(r.unblockedBy)) {
        lines.push(`  NEEDS: ${r.unblockedBy} — say it in these words (a share that IS entered stays a share, never "not loaded" or "not available").`);
      }
    } else {
      lines.push(`${tag}${r.label}: FAILED — ${r.reason ?? "unknown error"}`);
    }
  });
  const hasRaw = results.some((r) => !r.call.metric && r.call.rawSpec);
  const hasDropped = results.some((r) => r.nullDropped);
  const hasTopK = results.some((r) => r.status === "ok" && r.call.topKByChange);
  const hasSupporting = results.some((r) => r.status === "ok" && r.evidenceRole === "supporting");
  const hasMeasureNote = results.some((r) => r.status === "ok" && rawFallbackNote(r.call));
  // Custom formulas (derived-query.ts): absent from every block that has none,
  // so a turn without one reads byte-for-byte as before.
  const hasDerived = results.some((r) => r.status === "ok" && r.call.derived);
  // A rate with its base (ratioParts): one rule, only on a turn that has one.
  const hasRateBasis = results.some((r) => r.status === "ok" && r.ratioBasis);
  return `GATHERED REAL DATA (computed by the data service for THIS question — every number you state must come from here or the snapshot; never compute your own derived figures)
${lines.join("\n")}${
    hasRaw
      ? `\nResults labeled raw: are AD-HOC FORMULAS composed for this question, not dictionary metrics — code executed them, but you must SAY how each was calculated in plain words (e.g. "average of each store's total sales") and that it isn't a standard dictionary metric yet, so the owner can confirm the formula is what they meant.`
      : ""
  }${
    hasTopK
      ? `\nResults labeled "top N by increase/decrease/absolute change" were RANKED BY THE DATA SERVICE across BOTH windows: each row's "value" is this window, "prior" the comparison window, "change" = value − prior, all computed in SQL over every group before the top N was cut. Report the rows and the order exactly as given — do not re-rank them, do not re-subtract them, and do not claim a group is the biggest mover unless it is in this list.`
      : ""
  }${
    hasDropped
      ? `\nA "NOT IN THE BREAKDOWN ABOVE" line means that breakdown is INCOMPLETE by exactly that much. Your answer must disclose it in plain words — e.g. "13 of the 68 categorised SKUs (52 SKUs have no character IP on record)" — and any share or percentage must use the full total, not the sum of the shown groups. Never present the shown groups' sum as the total.`
      : ""
  }${
    hasSupporting
      ? `\nResults tagged ${UNVERIFIED_TAG} were gathered OUTSIDE the root-cause investigation: they are SUPPORTING CONTEXT, not verified causes (rule 17). State their figures if they help, but never as the cause, a contributing or "compounding" factor, or with "because", "due to", "driven by", "on top of this" or their kin. Only the investigation's CAUSE-ELIGIBLE items may be stated as causes; with no investigation, or none CAUSE-ELIGIBLE, the cause is not established.`
      : ""
  }${
    hasMeasureNote
      ? `\nA MEASURE NOTE under a result means it was computed from raw rows with a DIFFERENT aggregation than the dictionary metric for the same column: the two are NOT on the same scale. Whenever you state that result's figures, say so in plain words beside them (e.g. "an average of every page load, not the p75 above, so the two are not on the same scale") — never set them beside the dictionary metric's figures as one series, one trend or a like-for-like comparison.`
      : ""
  }${hasDerived ? `\n${DERIVED_GATHERED_NOTE}` : ""}${
    hasRateBasis
      ? `\nA RATE BASIS line gives a rate's own numerator and denominator. State every rate with its basis: the window, who is counted in the denominator (e.g. "of the 227 customers watched for 60 days") and any rule its columns name (first order's highest-total category, the current product title). A customer or order count shown beside a rate — in prose or in a table column — is that rate's denominator from these rows, never a count from another call. A SMALL BASE line names groups whose rate rests on a handful of cases: caveat each one where you state it.`
      : ""
  }`;
}

export interface ExecutedDataset {
  /** dN, matching the [dN] tag in the gathered-data block (call index). */
  name: string;
  label: string;
  rows: Record<string, string | number>[];
}

/**
 * The executor's result sets, named d0/d1/… for a component tile to reference by
 * `dataset` (Fix A). Rows are the REAL executed series — a component binding to
 * these gets code-computed numbers, not the answer model's transcription.
 */
export function executedDatasets(results: MetricResult[]): ExecutedDataset[] {
  const out: ExecutedDataset[] = [];
  results.forEach((r, i) => {
    if (r.status === "ok" && r.series && r.series.length) {
      out.push({
        name: `d${i}`,
        label: r.label,
        rows: r.series.map((row) => {
          const o: Record<string, string | number> = {};
          for (const [k, v] of Object.entries(row)) o[k] = typeof v === "number" || typeof v === "string" ? v : String(v);
          return o;
        }),
      });
    }
  });
  return out;
}

export interface BreakdownResult {
  dimension: string;
  rows: Record<string, string | number>[];
}

/**
 * First executed result that's a real per-entity breakdown (dimension
 * requested, ok status, 3+ rows). Used both to flag multi-entity answers
 * and to deterministically rebuild tableData when the answer call ignores
 * the breakdown it was handed — see ask-service.ts's revision-pass guard.
 */
export function findBreakdown(results: MetricResult[]): BreakdownResult | undefined {
  const hit = results.find(
    (r) => r.status === "ok" && (r.call.dimension?.length || r.call.derived) && r.series && r.series.length >= 3,
  );
  if (!hit || !hit.series) return undefined;
  // A custom formula's rows have no call-level dimension: the row label is its
  // first text column (the month, the category), else its first column.
  const first = hit.series[0] ?? {};
  const dimension = hit.call.dimension?.[0] ?? Object.keys(first).find((k) => typeof first[k] === "string") ?? Object.keys(first)[0] ?? "label";
  return {
    dimension,
    rows: hit.series.map((row) => {
      const out: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === "number" || typeof v === "string" ? v : String(v);
      }
      return out;
    }),
  };
}

/** Names of computable metrics, for prompt guidance. */
export function computableMetricNames(): string[] {
  return Object.values(SEMANTIC_LAYER.tables).flatMap((t) =>
    t.metrics.filter(isComputable).map((m) => `${t.name}.${m.name}`),
  );
}
