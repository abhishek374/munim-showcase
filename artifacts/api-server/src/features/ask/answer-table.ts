/**
 * The answer table, built in code (founder, 4-Oct-2026). The computed numbers
 * were right, but the model's SUMMARY of them was not: J2 showed the nine
 * biggest categories and crowned DIY kit (10 days) while bookmark (2 days, 6
 * repeaters) sat in "103 other groups"; J18 dropped rows and grouped by tier;
 * J20 crowned a code with 2 orders. Round 4 repaired those after the fact;
 * this module builds the table so there is nothing to repair.
 *
 * buildAnswerTable(result, reading) takes ONE ranking / breakdown result (one
 * label dimension, one primary measure, an optional base column and secondary
 * columns) and:
 *   1. sorts by the primary measure in the asked direction (question, then the
 *      router's reading, then the measure's nature: a time-to-event reads
 *      fastest first, anything else largest first);
 *   2. applies the volume rule on the BASE column (metric-tool volumeOf: a
 *      rate's denominator, a median's count, a custom formula's orders /
 *      customers) — a row under LOW_VOLUME_MIN is shown marked, never crowned;
 *   3. shows up to 10 qualifying rows, then the qualifying rows whose per-X
 *      figure is infinite (X = 0), then the low-volume rows that would
 *      otherwise rank ahead of the winner, marked; everything else is ONE
 *      remainder line (count, min–max, median);
 *   4. computes the facts: winner(s) and runner-up among the qualifying rows,
 *      the other end, the remainder extreme if it beats the winner (only a
 *      low-volume row can), the total and the count;
 *   5. labels every column with the metric's display name and unit.
 *
 * The answer model gets this table and a FACTS block instead of the raw rows,
 * and is told not to write tableData for it; finalize attaches the built
 * table, and the only prose check left is that each superlative about the
 * measure names the computed winner (replaced in place when it does not).
 *
 * Shapes NOT covered (today's behaviour): time series, single numbers,
 * breakdowns over two or more dimensions or a numeric / ordinal dimension
 * (an axis, not a ranking), comparisons of one measure across windows
 * (topKByChange value / prior / change, weekday baselines), complete
 * populations (includeZeros rosters), truncated results, and a short
 * breakdown (≤ 10 rows, no direction asked, no low-volume row) whose table the
 * model may enrich with derived columns.
 */
import {
  CATCH_ALL,
  clauseNumbers,
  divisorOf,
  shapeDraftAnswer,
  shapeFinalAnswer,
  fmtNum,
  infiniteRows,
  measureScore,
  questionDirection,
  rankColumn,
  rowLabel,
  statedMinimum,
  statesFigure,
  superlativeClaims,
  TIMEISH,
  type Gathered,
} from "./answer-conventions.js";
import { logger } from "../../lib/logger.js";
import { dayLabel } from "./date-context.js";
import { columnHonesty } from "./derived-lineage.js";
import { describeDateRange, LOW_VOLUME_MIN, ORDINAL_DIMENSION, TIME_DIMENSION, volumeFloor, volumeOf, type MetricResult } from "./metric-tool.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { ASK_DEFAULT_COMPARISON } from "./config.js";
import { comparisonKindOf } from "./default-comparison.js";

type Row = Record<string, unknown>;
type Cell = string | number;
export type Dir = "asc" | "desc";

/** Up to this many qualifying rows are shown. */
export const SHOWN_MAX = 10;
/** At most this many infinite / low-volume rows each are shown before the remainder line. */
const SIDE_MAX = 10;
/** When a result has no more low-volume rows with a figure than this, all of them are shown, marked. */
const LOW_SHOWN_ALL = 3;
/** A table longer than this paginates (as the boards do). */
export const PAGE_SIZE = 20;
/** This many or more qualifying rows level on the measure are one row of the table. */
export const TIE_COLLAPSE_MIN = 4;
/** A tied row names at most this many members. */
const TIE_NAMES_MAX = 25;
/** At most this many secondary columns (after label, measure and base). */
const SECONDARY_MAX = 5;

/** What the builder reads of the question: its words, and the router's reading of the measure when there is one. */
export interface AnswerTableReading {
  question: string;
  /** RolesReading.measure ("median days to second order by first-order category"). */
  measure?: string;
  /** The router's work type ("ranking", "breakdown", "comparison" …) — the fallback when the question's words do not say. */
  type?: string;
  /** The answer as written (finalize): a low-volume row it names is shown in the table, marked. */
  answer?: string;
}

/**
 * What the question asks of the rows (fix5, founder): a RANKING ("which …",
 * "top 5 …", "the fastest / highest / lowest …") shows its top N (10 unless
 * the question names N); a full BREAKDOWN ("… by category", "for each …",
 * "how does it differ by …") shows every qualifying row. Ranking words win;
 * then breakdown words; then the router's type; else a breakdown.
 */
export type QuestionKind = { kind: "ranking"; cap: number } | { kind: "breakdown" };
const TOP_N = /\b(?:top|bottom|best|worst|first|last|highest|lowest|largest|smallest|fastest|slowest)\s+(\d{1,3})\b|\b(\d{1,3})\s+(?:highest|lowest|best|worst|biggest|smallest|largest|fastest|slowest|most|least|top|bottom)\b/i;
const RANKING_Q = /\b(?:which|top|bottom|best|worst|fastest|slowest|quickest|highest|lowest|largest|smallest|biggest|most|least|fewest|rank(?:ed|ing)?|leaders?|laggards?)\b/i;
const BREAKDOWN_Q = /\b(?:by|for each|each|per|across|break\s?-?down|split|differ(?:s|ence|ent)?)\b/i;

export function questionKind(reading: AnswerTableReading): QuestionKind {
  const q = reading.question;
  const n = TOP_N.exec(q);
  if (n) return { kind: "ranking", cap: Math.max(1, Math.min(50, Number(n[1] ?? n[2]))) };
  if (RANKING_Q.test(q)) return { kind: "ranking", cap: SHOWN_MAX };
  if (BREAKDOWN_Q.test(q)) return { kind: "breakdown" };
  return reading.type === "ranking" ? { kind: "ranking", cap: SHOWN_MAX } : { kind: "breakdown" };
}

export interface FactRow {
  label: string;
  value: number;
  base: number | null;
}

export interface AnswerFacts {
  /** Every row of the result. */
  count: number;
  qualifying: number;
  lowVolume: number;
  /** Qualifying rows whose per-X figure divides by zero. */
  infinite: string[];
  /** Rows with no figure (not infinite). */
  noFigure: number;
  /** The winner(s): the qualifying finite rows at the extreme in the asked direction (ties together). */
  winners: FactRow[];
  /** The next distinct value after the winners. */
  runnerUp: FactRow[];
  /** The qualifying finite rows at the other end. */
  otherEnd: FactRow[];
  /** Every qualifying finite row, in ranking order (the runner-up check reads it). */
  ranking: FactRow[];
  /** Qualifying rows level with the winner that are not shown (J18: 20 categories at 0%). */
  tiedNotShown: number;
  /** The best row of the remainder when it beats the winner — a low-volume row by construction. */
  remainderBeatsWinner: (FactRow & { lowVolume: boolean }) | null;
  /** Sum of the measure over every row, when the measure adds up (sales, counts); else null. */
  total: number | null;
  /** Sum of the base column over every row; null without a base. */
  baseTotal: number | null;
  /** The rows the remainder line stands for: ranked + lowVolume + noFigure = count (disjoint). */
  remainder: { count: number; ranked: number; lowVolume: number; noFigure: number; min: number | null; max: number | null; median: number | null } | null;
  /** Low-volume rows shown in the table (marked). */
  lowVolumeShown: number;
  /** A two-sided change ranking (batch-1 f03): the gainers and the losers, each its own top N; null otherwise. */
  sides: { gainers: FactRow[]; losers: FactRow[]; gainersShown: number; losersShown: number } | null;
}

export interface AnswerTable {
  /** Index of the result in `gathered`, and of the same-dimension results folded in as columns. */
  index: number;
  folded: number[];
  resultLabel: string;
  /** The label column's key on the result rows, and its plural noun ("categories"). */
  labelKey: string;
  noun: string;
  measure: { key: string; header: string; name: string; unit: string };
  base: { key: string; header: string; what: string } | null;
  direction: Dir;
  /** "fastest first", "lowest first" … */
  directionWords: string;
  /** Ranking (top N) or full breakdown (every qualifying row). */
  kind: QuestionKind;
  /** A change ranking shown as gainers then losers, each ranked on its own (batch-1 f03). */
  twoSided: boolean;
  /** The volume rule reads the larger of the base and this column (a change ranking's other period). */
  pairBase: string | null;
  /** The minimum base a row needs to be ranked (metric-tool volumeFloor: LOW_VOLUME_MIN, or a rate's floor; batch-4 j3). */
  minBase: number;
  /** Every row's label, shown or not (a mention check needs the longer names a shown label sits inside). */
  labels: string[];
  columns: string[];
  rows: Record<string, Cell>[];
  paginate: boolean;
  facts: AnswerFacts;
}

// ── small helpers ─────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const titleCase = (key: string) =>
  key
    .replace(/_inr$/, "")
    .split(/_+/)
    .filter(Boolean)
    .map((w) => (w.length <= 3 && /^(pct|utm|sku|id|aov|gmv|rto)$/i.test(w) ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ")
    .replace(/\bPCT\b/, "%");

const plural = (w: string) => (/[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : /(s|x|ch|sh)$/.test(w) ? `${w}es` : `${w}s`);

/** "first_order_category" → "categories", "discount_code" → "codes", "product_title" → "products". */
function nounOf(key: string): string {
  const parts = key.replace(/_(title|name|id|key|label)$/, "").split("_").filter(Boolean);
  const last = parts.at(-1);
  return last ? plural(last.toLowerCase()) : "groups";
}

/** "one row per identified customer (customer_id)…" → "customers". */
function grainNoun(table: string): string {
  const g = SEMANTIC_LAYER.tables[table]?.grain ?? "";
  const m = /one row per (?:identified |unique |distinct )?([a-z]+)/i.exec(g);
  return m ? plural(m[1]!.toLowerCase()) : "rows";
}

/** What a median's / an average's `count` base counts: "customers in the median". */
function countBaseWhat(r: Gathered): string {
  const def = r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
  const agg = (def?.spec as { aggregation?: string } | undefined)?.aggregation ?? "";
  const noun = grainNoun(r.call.table);
  return agg === "MEDIAN" ? `${noun} in the median` : agg === "AVG" ? `${noun} in the average` : `${noun} counted`;
}

/** A fraction shown as a percentage (0.72 → "72%"): a growth or change ratio. */
const FRACTION = "fraction";
const GROWTH_FRACTION = /(^|_)(growth|change|uplift|decline|delta)_(ratio|frac(tion)?)$|(^|_)growth_ratio(_|$)/i;

/** The unit a column name implies: ₹ (…_inr, a per-X over rupees), %, days, else "". */
function unitOfColumn(key: string, row: Row): string {
  // batch-3 a17: "sales_growth_ratio" (change ÷ last month) was shown as "₹0.72" — a ratio of rupees is no
  // rupee amount; a growth / change ratio reads as a percentage, any other ratio as a plain number
  if (GROWTH_FRACTION.test(key)) return FRACTION;
  if (/(^|_)(ratio|index|multiple)(_|$)/i.test(key)) return "";
  if (/_inr$|(^|_)(sales|revenue|discount|spend|cost|amount|price)(_|$)/i.test(key) && !/(^|_)(pct|rate|share|count|orders?|customers?)$/i.test(key)) return "₹";
  const per = /^(.+)_per_(.+)$/.exec(key);
  if (per && Object.keys(row).some((k) => k !== key && k.includes(per[1]!) && /_inr$/.test(k))) return "₹";
  if (/(^|_)(pct|percent|rate|share)(_|$)/i.test(key)) return "%";
  if (/(^|_)days?(_|$)/i.test(key)) return "days";
  return "";
}

function formatValue(n: number, unit: string): Cell {
  const u = unit.trim();
  if (u === FRACTION) return `${fmtNum(Math.round(n * 1000) / 10)}%`;
  if (/^(₹|inr|rs\.?)$/i.test(u)) return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
  if (u === "%") return `${fmtNum(Math.round(n * 100) / 100)}%`;
  return Math.round(n * 100) / 100;
}

const fmtUnit = (n: number, unit: string) => {
  const v = formatValue(n, unit);
  return typeof v === "number" ? fmtNum(v) : v;
};

/** A word unit ("days") after the figure; ₹ and % are already in it, a count's unit is the base's. */
const unitWord = (unit: string) => (/^[a-z]+$/i.test(unit.trim()) && !/^(customers?|orders?|units?|buyers?|count|fraction)$/i.test(unit.trim()) ? ` ${unit.trim()}` : "");
const withUnit = (n: number, unit: string) => `${fmtUnit(n, unit)}${unitWord(unit)}`;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length / 2;
  return s.length % 2 ? s[Math.floor(mid)]! : (s[mid - 1]! + s[mid]!) / 2;
}

const listNames = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));

// ── shape ────────────────────────────────────────────────────────────────────

interface Shape {
  labelKey: string;
  col: string;
}

/** The label column and the primary measure of a one-dimension ranking / breakdown, or null for the shapes this does not cover. */
export function shapeOf(r: Gathered & Partial<Pick<MetricResult, "population" | "weekdayBaseline">>): Shape | null {
  const labelKey = labelKeyOf(r);
  if (!labelKey) return null;
  const rows = r.series!;
  // the ranked column; a custom formula with no orderBy ranks by the column it divides into (fix6 J20);
  // a value-vs-prior ranking (topKByChange) by its change (batch-1 f03)
  const ranked = r.call.topKByChange ? "change" : (rankColumn(r) ?? divisionColumn(r));
  // batch-4 j18: a formula that divides by its base but is ORDERED by that base ("-total_customers") ranks
  // by size, not by the rate it was built for; the table ranks by the first rate over that base
  const col = ranked && r.call.derived && volumeOf(r as MetricResult)?.column === ranked ? (rateOverColumn(r, ranked) ?? ranked) : ranked;
  if (!col || rows.filter((row) => num(row[col]) !== null).length < 2) return null;
  return { labelKey, col };
}

/** True when `expr` divides by `den` (directly, or as a percentage: (x / den) * 100). */
function dividesBy(expr: unknown, den: string): boolean {
  const e = expr as { op?: string; args?: unknown[] } | null;
  if (!e || typeof e !== "object" || !Array.isArray(e.args)) return false;
  if (e.op === "/") return e.args[1] === den;
  if (e.op === "*") return e.args.some((a) => dividesBy(a, den));
  return false;
}

/** The first column a custom formula defines as a share of `den` (one_time_share_pct = one_time / total × 100), or null. */
function rateOverColumn(r: Gathered, den: string): string | null {
  const steps = (r.call.derived?.query as { steps?: { compute?: unknown[]; select?: unknown[] }[] } | undefined)?.steps ?? [];
  const first = r.series?.[0] ?? {};
  for (const st of [...steps].reverse()) {
    for (const e of [...(st.select ?? []), ...(st.compute ?? [])] as { name?: string; expr?: unknown }[]) {
      if (e?.name && e.name !== den && e.name in first && dividesBy(e.expr, den)) return e.name;
    }
  }
  return null;
}

/** The last column a custom formula defines as a division ("discount_per_repeat_customer" = discount ÷ repeaters). */
function divisionColumn(r: Gathered): string | null {
  const steps = (r.call.derived?.query as { steps?: { compute?: unknown[]; select?: unknown[] }[] } | undefined)?.steps ?? [];
  const first = r.series?.[0] ?? {};
  let out: string | null = null;
  for (const st of steps) {
    for (const e of [...(st.compute ?? []), ...(st.select ?? [])] as { name?: string; expr?: { op?: string } }[]) {
      if (e?.name && e.expr?.op === "/" && e.name in first) out = e.name;
    }
  }
  return out;
}

/** The label column of a one-dimension breakdown (no time, ordinal or numeric key), or null. */
function labelKeyOf(r: Gathered & Partial<Pick<MetricResult, "population" | "weekdayBaseline">>): string | null {
  if (r.status !== "ok" || !r.series || r.series.length < 2 || r.truncated) return null;
  const c = r.call;
  if (c.cumulative || c.rollingWindow || c.includeZeros || r.population || r.weekdayBaseline) return null;
  const rows = r.series;
  // a value-vs-prior ranking (topKByChange) is a change ranking: its label is the one dimension (batch-1 f03)
  if (c.topKByChange ? !rows.some((row) => typeof row["change"] === "number") : rows.some((row) => "prior" in row || "change" in row)) return null;
  let labelKey: string | null = null;
  if (c.derived) {
    const keys = Object.keys(rows[0] ?? {}).filter((k) => !k.startsWith("_") && rows.some((row) => typeof row[k] === "string"));
    // fix7 J20: the executor kept the first step's "code_clean" beside the last step's alias "discount_code" —
    // two text columns with the same value on every row are ONE label; the formula's own output name wins
    const same = keys.length > 1 && rows.every((row) => keys.every((k) => row[k] === row[keys[0]!]));
    if (keys.length !== 1 && !same) return null;
    const steps = (c.derived.query as { steps?: { select?: { name?: string }[]; keep?: string[] }[] } | undefined)?.steps ?? [];
    const named = new Set(steps.at(-1) ? [...(steps.at(-1)!.select ?? []).map((x) => x.name), ...(steps.at(-1)!.keep ?? [])] : []);
    labelKey = keys.find((k) => named.has(k)) ?? keys.at(-1)!;
  } else {
    const dims = c.dimension ?? [];
    if (dims.length !== 1) return null;
    labelKey = dims[0]!;
  }
  if (TIME_DIMENSION.test(labelKey) || ORDINAL_DIMENSION.test(labelKey)) return null;
  if (rows.some((row) => typeof row[labelKey!] === "number")) return null;
  return labelKey;
}

// batch-4 j18: a share or rate ("one_time_share_pct") is never a time-to-event, whatever its name says
// round 6 j5: a rupee measure ("avg 60d spend per customer") is never a time-to-event either — "fastest first" on spend
const timeish = (r: Gathered, col: string, unit: string) =>
  /^(days?|hours?|minutes?|weeks?)$/i.test(unit.trim()) || (unit.trim() !== "%" && unit.trim() !== FRACTION && unit.trim() !== "₹" && TIMEISH.test(`${r.label ?? ""} ${col}`));

/** A topKByChange result's value / prior / change columns: the metric's unit; null for any other column. */
function changeUnit(r: Gathered, col: string): string | null {
  if (!r.call.topKByChange || !/^(?:value|prior|change)$/.test(col) || !r.call.metric) return null;
  return SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric)?.unit ?? null;
}

/** The measure's display name and unit: the metric's own, else the column's in words. */
function measureOf(r: Gathered, col: string): { name: string; unit: string } {
  const def = col === "value" && r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
  if (def) return { name: def.displayName, unit: def.unit };
  // batch-3 f03: a change ranking's change and prior are in the metric's own unit (₹ for net sales)
  const own = changeUnit(r, col);
  if (own !== null) return { name: titleCase(col), unit: own };
  if (col === "value") return { name: titleCase((r.call.metric ?? r.call.rawSpec?.column ?? "value").replace(/^.*\./, "")), unit: "" };
  // a division of rupees is rupees (fix5 J20: cost_per_repeat_customer = total_discount_inr / repeat_cust)
  const div = divisorOf(r, col);
  const name = honestName(r, col);
  // batch-3 a17: a ratio (rupees over rupees) is never rupees
  if (/(^|_)(ratio|index|multiple)(_|$)/i.test(col)) return { name, unit: unitOfColumn(col, r.series![0] ?? {}) };
  if (div?.num && /_inr$/.test(div.num)) return { name, unit: "₹" };
  if (div?.num && unitOfColumn(div.num, r.series![0] ?? {}) === "₹") return { name, unit: "₹" };
  return { name, unit: unitOfColumn(col, r.series![0] ?? {}) };
}

/** A formula column's name in words — relabelled when it claims a total but counts first orders only, or the reverse (derived-lineage.ts). */
function honestName(r: Gathered, col: string): string {
  const plain = titleCase(col);
  return r.call.derived ? (columnHonesty(r.call.derived, col, plain)?.header ?? plain) : plain;
}

/** "[label] …" findings for every formula column whose name says the opposite of what it is computed from (fix6 J20). */
export function labelFindings(gathered: Gathered[]): string[] {
  const out: string[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !r.call.derived || !r.series?.length) continue;
    for (const k of Object.keys(r.series[0] ?? {})) {
      if (k.startsWith("_") || !r.series.some((row) => typeof row[k] === "number")) continue;
      const h = columnHonesty(r.call.derived, k, titleCase(k));
      if (h) out.push(h.finding);
    }
  }
  return [...new Set(out)];
}

const header = (name: string, unit: string) => {
  const u = unit.trim() === FRACTION ? "%" : unit.trim();
  if (!u || name.toLowerCase().includes(u.toLowerCase()) || /^(customers?|orders?|units?|buyers?|count)$/i.test(u)) return name;
  return `${name} (${u})`;
};

/** The direction the question (then the reading) asks for; null when neither says. */
export function askedDirection(r: Gathered, col: string, reading: AnswerTableReading): Dir | null {
  const t = timeish(r, col, measureOf(r, col).unit);
  return questionDirection(reading.question, t) ?? (reading.measure ? questionDirection(reading.measure, t) : null);
}

/** The direction the table runs: asked, else a time-to-event fastest first, else largest first. */
function directionOf(r: Gathered, col: string, reading: AnswerTableReading): Dir {
  const asked = askedDirection(r, col, reading);
  if (asked) return asked;
  return timeish(r, col, measureOf(r, col).unit) ? "asc" : "desc";
}

function directionWords(dir: Dir, time: boolean): string {
  return time ? (dir === "asc" ? "fastest first" : "slowest first") : dir === "asc" ? "lowest first" : "highest first";
}

/** True when the measure adds up across rows (a SUM / COUNT metric, a money or count column), so a total means something. */
function additive(r: Gathered, col: string): boolean {
  if (col === "value" && r.call.metric) {
    const def = SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric);
    const spec = def?.spec as { kind?: string; aggregation?: string } | undefined;
    return spec?.kind === "simple" && ["SUM", "COUNT"].includes(spec.aggregation ?? "");
  }
  return /(_inr|_count|orders|customers|units|sales|revenue)$/i.test(col) && !/(^|_)(per|pct|rate|avg|mean|median|share)(_|$)/i.test(col);
}

// ── change rankings: gainers and losers (batch-1 f03) ───────────────────────

/** A column that is a change between two periods: its name says so, or the formula defines it as a difference. */
export function isChangeColumn(r: Gathered, col: string): boolean {
  if (r.call.topKByChange && col === "change") return true;
  if (/(^|_)(delta|change|diff|difference|growth|gain|momentum|movement|swing|uplift)(_|$)/i.test(col)) return true;
  const steps = (r.call.derived?.query as { steps?: { compute?: unknown[]; select?: unknown[] }[] } | undefined)?.steps ?? [];
  for (const st of steps) {
    for (const e of [...(st.compute ?? []), ...(st.select ?? [])] as { name?: string; expr?: { op?: string } }[]) {
      if (e?.name === col && e.expr?.op === "-") return true;
    }
  }
  return false;
}

/** The question asks for both directions of a change ("gaining and losing", "winners and losers", "up and down"). */
const BOTH_WAYS =
  /\b(?:gain\w*|grow\w*|ris\w*|winn\w*|up|increas\w*|improv\w*|best|top|accelerat\w*)\s+(?:and|&|vs\.?|versus|or)\s+(?:los\w*|declin\w*|fall\w*|shrink\w*|down|decreas\w*|worsen\w*|worst|bottom|slow\w*|decelerat\w*)\b|\bmovers\b|\bwinners? and losers?\b|\bboth (?:ways|directions)\b/i;

export function asksBothWays(question: string): boolean {
  return BOTH_WAYS.test(question);
}

/** The same volume in the other period: "curr_qty" <-> "prev_qty", "units_this" <-> "units_last". */
export function pairedVolumeKey(key: string, row: Row): string | null {
  const swaps: [RegExp, string][] = [
    [/(^|_)curr(?:ent)?(_|$)/i, "$1prev$2"],
    [/(^|_)curr(?:ent)?(_|$)/i, "$1prior$2"],
    [/(^|_)curr(?:ent)?(_|$)/i, "$1previous$2"],
    [/(^|_)this(_|$)/i, "$1last$2"],
    [/(^|_)prev(?:ious)?(_|$)/i, "$1curr$2"],
    [/(^|_)prior(_|$)/i, "$1curr$2"],
  ];
  for (const [re, to] of swaps) {
    if (!re.test(key)) continue;
    const k = key.replace(re, to);
    if (k !== key && typeof row[k] === "number") return k;
  }
  return null;
}

/** True when a result's "value" adds up across its rows (window-line.ts seriesTotalRepair: a stated total over a time series). */
export const additiveResult = (r: Gathered): boolean => additive(r, "value");

// ── the builder ──────────────────────────────────────────────────────────────

interface Secondary {
  key: string;
  header: string;
  unit: string;
  get: (label: string, row: Row) => number | null;
  /** Rows add up on this column (a per-day average of a sum, a share): a tied run shows their sum. */
  additive?: boolean;
  /** The remainder line's cell: the rows' combined figure ("sum", a share) or their span ("range", a per-day average); else "—". */
  rest?: "sum" | "range";
  /** A share shown to one decimal ("12.3%"). */
  oneDecimal?: boolean;
}

/** Days in a result's resolved window, inclusive; null without one. */
function windowDays(r: Gathered): number | null {
  const w = (r as Partial<Pick<MetricResult, "window">>).window;
  if (!w?.start || !w.end) return null;
  const d = Math.round((Date.parse(`${w.end}T00:00:00Z`) - Date.parse(`${w.start}T00:00:00Z`)) / 86_400_000) + 1;
  return Number.isFinite(d) && d > 0 ? d : null;
}

/** True when a result's rows are every group of its dimension: not cut to a row cap or a top K, no filter on the label. */
function completeSeries(r: Gathered, labelKey: string): boolean {
  const c = r.call;
  if (r.truncated || c.topKByChange || c.rawSpec?.preAggregate?.topK) return false;
  return !(c.filters ?? []).some((f) => (f as { column?: string }).column === labelKey);
}

/**
 * The same additive registry metric (a SUM / COUNT in rupees or a count — never a rate, ratio, average or
 * percent) by the same dimension and filters over windows of different lengths: the day counts, else null.
 * Decided from the executed calls alone — never from the question's words.
 */
function differentLengthTwin(r: Gathered, s: Gathered, col: string): { own: number; other: number } | null {
  const [a, b] = [r.call, s.call];
  if (col !== "value" || !a.metric || a.metric !== b.metric || a.table !== b.table || a.derived || b.derived || a.rawSpec || b.rawSpec) return null;
  if (JSON.stringify(a.dimension ?? []) !== JSON.stringify(b.dimension ?? []) || JSON.stringify(a.filters ?? []) !== JSON.stringify(b.filters ?? [])) return null;
  // ASK_DEFAULT_COMPARISON: the metric's declared comparison rule also counts (orders and sessions are
  // distinct counts of things that belong to one day, so they add up across days)
  const sums = additive(r, "value") || (ASK_DEFAULT_COMPARISON && comparisonKindOf(a.table, a.metric) === "additive");
  if (!sums || /^(%|fraction)$/i.test(measureOf(r, "value").unit.trim())) return null;
  const [own, other] = [windowDays(r), windowDays(s)];
  return own && other && own !== other ? { own, other } : null;
}

/**
 * A result's period for a column header: "8 Oct 2026" for one day, "Sep 2026"
 * for a whole calendar month, "1 – 7 Oct 2026" for a range — from the dates
 * the data service resolved (meta.window); else the call's window in words
 * (describeDateRange); null when neither says.
 */
export function periodOf(r: Gathered): string | null {
  const w = (r as Partial<Pick<MetricResult, "window">>).window;
  if (w?.start && w.end) {
    const day = (iso: string) => dayLabel(iso).replace(/^\S+ /, ""); // "Thu 8 Oct 2026" → "8 Oct 2026"
    const [a, b] = [day(w.start), day(w.end)];
    if (w.start === w.end) return a;
    const monthEnd = new Date(Date.UTC(Number(w.end.slice(0, 4)), Number(w.end.slice(5, 7)), 0)).getUTCDate();
    if (w.start.slice(0, 7) === w.end.slice(0, 7) && w.start.endsWith("-01") && Number(w.end.slice(8, 10)) === monthEnd) return b.replace(/^\d+ /, "");
    const [da, ma, ya] = a.split(" ");
    const [, mb, yb] = b.split(" ");
    return ya !== yb ? `${a} – ${b}` : ma !== mb ? `${da} ${ma} – ${b}` : `${da} – ${b}`;
  }
  return describeDateRange(r.call.dateRange).replace(/^the /, "") || null;
}

/**
 * The secondary columns: the result's own other numeric columns, then the value of same-dimension results (folded in).
 * `reserved` are the headers the table already uses (the primary measure's, the label's, the base's): a folded
 * column whose header is taken is named by its period, and the primary measure by its own (`qualifyMeasure`).
 */
function secondaries(
  r: Gathered,
  shape: Shape,
  baseKey: string | null,
  gathered: Gathered[],
  self: number,
  reserved: { measure: string; others: string[] },
): { cols: Secondary[]; folded: number[]; qualifyMeasure: string | null } {
  const rows = r.series!;
  const skip = new Set([shape.labelKey, shape.col, baseKey ?? ""]);
  const cols: Secondary[] = [];
  for (const k of Object.keys(rows[0] ?? {})) {
    if (skip.has(k) || k.startsWith("_") || !rows.some((row) => num(row[k]) !== null)) continue;
    if (/^share_of_distinct_pct$/.test(k)) continue;
    const name = k === "numerator" ? "Counted" : k === "denominator" ? "Base" : honestName(r, k);
    const unit = k === "numerator" || k === "denominator" || k === "count" ? "" : (changeUnit(r, k) ?? unitOfColumn(k, rows[0] ?? {}));
    cols.push({ key: k, header: header(name, unit), unit, get: (_l, row) => num(row[k]) });
  }
  const folded: number[] = [];
  // 9-Oct (prod WhatsApp): the same metric over last month was folded in under the primary's own header and
  // overwrote every row's 1-day figure — a folded column whose header is taken is named by its period
  const ownPeriod = periodOf(r);
  let qualifyMeasure: string | null = null;
  const reservedHeader = (h: string) => h === reserved.measure || reserved.others.includes(h);
  const taken = (h: string) => reservedHeader(h) || cols.some((c) => c.header === h);
  const labels = new Set(rows.map((row) => rowLabel(r, row)?.toLowerCase()).filter(Boolean));
  gathered.forEach((s, j) => {
    if (j === self || s.status !== "ok" || !s.series?.length) return;
    const sLabelKey = labelKeyOf(s);
    if (!sLabelKey) return;
    const sLabels = s.series.map((row) => rowLabel(s, row)?.toLowerCase()).filter(Boolean) as string[];
    const overlap = sLabels.filter((l) => labels.has(l)).length;
    if (overlap < Math.min(labels.size, sLabels.length) * 0.8) return;
    let added = 0;
    let clashed = 0;
    const byLabel = new Map(s.series.map((row) => [rowLabel(s, row)?.toLowerCase(), row] as const));
    // Founder, 9-Oct: a month's total beside one day's figure is no comparison. The same additive metric over a
    // window of another length is shown per day (or per the primary's N days), and — when both results hold
    // every group — each period's share of its own total beside it.
    const twin = differentLengthTwin(r, s, shape.col);
    const period = periodOf(s);
    if (twin && period && ownPeriod && period !== ownPeriod) {
      const plain = reserved.measure;
      const room = 6 - 2 - (baseKey ? 1 : 0) - 1 - cols.length; // label, measure, base, Note: at most 6 columns
      const avgHeader = `${plain} · ${period} ${twin.own === 1 ? "daily avg" : `avg per ${twin.own} days`}`;
      if (room < 1 || taken(avgHeader)) {
        logger.warn({ result: s.label, header: avgHeader }, "answer table: no room for the per-day column — not folded");
        return;
      }
      const scale = twin.own / twin.other;
      const unit = measureOf(s, "value").unit;
      const sVal = (label: string) => num(byLabel.get(label.toLowerCase())?.["value"]);
      qualifyMeasure = `${plain} · ${ownPeriod}`;
      cols.push({ key: `${j}.value`, header: avgHeader, unit, additive: true, rest: "range", get: (label) => {
        const x = sVal(label);
        return x === null ? null : x * scale;
      } });
      const sumOf = (xs: Row[], k: string) => xs.reduce((t, row) => t + (num(row[k]) ?? 0), 0);
      const [ownTotal, otherTotal] = [sumOf(rows, shape.col), sumOf(s.series, "value")];
      const ownShare = `Share · ${ownPeriod}`;
      const otherShare = `Share · ${period}`;
      if (room >= 3 && ownTotal > 0 && otherTotal > 0 && completeSeries(r, shape.labelKey) && completeSeries(s, sLabelKey) && !taken(ownShare) && !taken(otherShare)) {
        const share = { unit: "%", additive: true, rest: "sum" as const, oneDecimal: true };
        cols.push({ key: `${self}.share`, header: ownShare, ...share, get: (_l, row) => {
          const x = num(row[shape.col]);
          return x === null ? null : (x / ownTotal) * 100;
        } });
        cols.push({ key: `${j}.share`, header: otherShare, ...share, get: (label) => {
          const x = sVal(label);
          return x === null ? null : (x / otherTotal) * 100;
        } });
      }
      folded.push(j);
      return;
    }
    const keys = s.call.derived ? Object.keys(s.series[0] ?? {}).filter((k) => k !== sLabelKey && !k.startsWith("_") && s.series!.some((row) => num(row[k]) !== null)) : ["value"];
    for (const k of keys) {
      const m = k === "value" ? measureOf(s, "value") : { name: honestName(s, k), unit: unitOfColumn(k, s.series[0] ?? {}) };
      let h = header(m.name, m.unit);
      // the same column already shown (J18's second formula repeats the first's columns)
      if ((k !== "value" && k in (rows[0] ?? {})) || cols.some((c) => c.key === k)) continue;
      if (taken(h)) {
        // the same name over another period: each column says which period it is
        const period = periodOf(s);
        const qualified = period && period !== ownPeriod ? `${h} · ${period}` : null;
        if (!qualified || taken(qualified)) {
          // a clash with the table's own columns blocks the fold; a repeat of another folded column is skipped as before
          if (reservedHeader(h)) {
            clashed++;
            logger.warn({ result: s.label, column: k, header: h, period }, "answer table: a folded column's header is taken and no period tells it apart — not folded");
          }
          continue;
        }
        if (h === reserved.measure && ownPeriod) qualifyMeasure = `${reserved.measure} · ${ownPeriod}`;
        h = qualified;
      }
      const get = (label: string) => num(byLabel.get(label.toLowerCase())?.[k]);
      // the same figures as a column already shown (fix5: J2's repeat-customer count is the median's base; J18's customer count is the rate's)
      const own = [baseKey, ...cols.map((c) => c.key)].filter((x): x is string => !!x && !x.includes("."));
      const repeats = own.some((o) => rows.every((row) => {
        const x = get(rowLabel(r, row) ?? "");
        return x === null || x === num(row[o]);
      }));
      if (repeats) continue;
      cols.push({ key: `${j}.${k}`, header: h, unit: m.unit, get });
      added++;
    }
    // a result whose figures cannot be told apart from the table's own columns is not folded: its rows
    // reach the model on their own
    if (!added && clashed) return;
    folded.push(j);
  });
  return { cols: cols.slice(0, SECONDARY_MAX), folded, qualifyMeasure };
}

/**
 * The first row the prose names together with its own measure figure, reading
 * the prose sentences in order (code-built lines skipped); null when none. A
 * label inside a longer label ("Hair" in "Hair Accessories") is not a mention.
 */
function proseLeadRow(answer: string, candidates: number[], label: (i: number) => string, val: (i: number) => number | null, pct = false): number | null {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prose = answer
    .split(/\n{2,}/)
    .filter((p) => !/^(?:_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:|Ranked by)/.test(p.trim()))
    .join(" ");
  const labels = candidates.map(label);
  for (const sentence of prose.split(/(?<=[.!?])\s+/)) {
    let best: { i: number; at: number } | null = null;
    for (const i of candidates) {
      const l = label(i);
      const longer = labels.filter((x) => x.length > l.length && x.toLowerCase().includes(l.toLowerCase()));
      const own = longer.reduce((t, x) => t.replace(new RegExp(esc(x), "gi"), " ".repeat(x.length)), sentence);
      const m = new RegExp(`(?<![A-Za-z0-9])${esc(l)}(?![A-Za-z0-9])`, "i").exec(own);
      if (!m) continue;
      // the row's own clause: from its name to the next ";" (or 80 characters on)
      const clause = sentence.slice(m.index, m.index + l.length + 80).split(";")[0]!;
      // a share is also named by its complement ("100% drop-off" for a 0% repeat rate): the same row, the same end
      const nums = clauseNumbers(clause);
      if (!statesFigure(nums, val(i)!) && !(pct && statesFigure(nums, 100 - val(i)!))) continue;
      if (!best || m.index < best.at) best = { i, at: m.index };
    }
    if (best) return best.i;
  }
  return null;
}

/**
 * The answer table for one ranking / breakdown result, or null when the
 * result is not a shape this covers (see the module note). `gathered` and
 * `index` let same-dimension results join as columns (J2: customers per first
 * category beside the median days).
 *
 * Every row is sorted by the measure in the asked direction BEFORE anything
 * is cut (a "bottom 10" is the 10 smallest of all rows, never of a subset).
 */
export function buildAnswerTable(result: Gathered, reading: AnswerTableReading, gathered: Gathered[] = [result], index = gathered.indexOf(result)): AnswerTable | null {
  const shape = shapeOf(result);
  if (!shape) return null;
  const r = result;
  const rows = r.series!;
  const { col, labelKey } = shape;
  const vol = volumeOf(r as MetricResult);
  const baseKey = vol && vol.column !== "value" && vol.column !== col ? vol.column : null;
  const m = measureOf(r, col);
  const time = timeish(r, col, m.unit);
  let dir = directionOf(r, col, reading);
  const asked = askedDirection(r, col, reading);
  const kind = questionKind(reading);

  const label = (i: number) => rowLabel(r, rows[i]!) ?? "(blank)";
  const val = (i: number) => num(rows[i]![col]);
  const baseOf = (i: number) => (baseKey ? num(rows[i]![baseKey]) : null);
  // A change ranking (batch-1 f03): its volume is the larger of the two periods' — a product that fell from
  // 553 units to 2 is not low volume (Pixel Character was folded into "353 other products").
  const change = isChangeColumn(r, col);
  const pairKey = change && baseKey ? pairedVolumeKey(baseKey, rows[0] ?? {}) : null;
  const volOf = (i: number) => {
    const b = baseOf(i);
    const p = pairKey ? num(rows[i]![pairKey]) : null;
    return b === null ? p : p === null ? b : Math.max(b, p);
  };
  // batch-4 j3 / j18: the floor scales with the data — a rate's floor is the base its pooled rate needs
  const minBase = baseKey ? volumeFloor(r as MetricResult, { column: baseKey }) : LOW_VOLUME_MIN;
  const low = (i: number) => {
    const b = volOf(i);
    return b !== null && b < minBase;
  };
  // Uncategorised / Deleted product / a blank key: always a row of its own when it has a figure (fix5 J2).
  const catchAll = (i: number) => rowLabel(r, rows[i]!) === null || CATCH_ALL.test(label(i).trim());
  const inf = new Set(infiniteRows(r, col));
  const better = (a: number, b: number) => (dir === "asc" ? a < b : a > b);
  const order = (a: number, b: number) => {
    const d = dir === "asc" ? val(a)! - val(b)! : val(b)! - val(a)!;
    if (Math.abs(d) > 1e-9) return d;
    return (baseOf(b) ?? 0) - (baseOf(a) ?? 0) || a - b; // ties: the larger base first, then the result's own order
  };
  const all = rows.map((_, i) => i);
  // ALL rows, sorted, before any cut
  let qualifying = all.filter((i) => val(i) !== null && !low(i)).sort(order);
  let lowFinite = all.filter((i) => val(i) !== null && low(i)).sort(order);
  // Fix 1 (round 6 j18): with no direction asked, the table runs the way the prose leads. The first row the
  // prose names WITH its measure figure sits at the other end of the ranking ("fur slipper … 0% repeat
  // rate" on "which categories lose customers") → the table and its Ranked-by line turn round, so the rows
  // the answer is about are shown, not folded into "90 other categories". Structural: a row label and its figure.
  if (!asked && reading.answer && qualifying.length > 2) {
    const lead = proseLeadRow(reading.answer, rows.map((_, i) => i).filter((i) => val(i) !== null && !low(i)), label, val, m.unit.trim() === "%");
    const first = val(qualifying[0]!)!;
    const last = val(qualifying.at(-1)!)!;
    if (lead !== null && Math.abs(val(lead)! - last) < 1e-9 && Math.abs(last - first) > 1e-9) {
      dir = dir === "asc" ? "desc" : "asc";
      qualifying = qualifying.sort(order);
      lowFinite = lowFinite.sort(order);
    }
  }

  // Not worth a built table: a short breakdown with nothing to cut, no direction asked, no low-volume row.
  if (!asked && rows.length <= SHOWN_MAX && !all.some((i) => low(i))) return null;
  if (!qualifying.length) return null;

  // Rows level on the measure form runs; a run of TIE_COLLAPSE_MIN or more is
  // ONE row of the table (J18: twenty categories at 0% are one fact, and the
  // rows after them — slipper, Keychain, Stationary … — stay in view). A
  // catch-all keeps its own row.
  const runs: number[][] = [];
  for (const i of qualifying) {
    const last = runs.at(-1);
    if (last && !catchAll(i) && !catchAll(last[0]!) && Math.abs(val(last[0]!)! - val(i)!) < 1e-9) last.push(i);
    else runs.push([i]);
  }
  const allSlots: number[][] = runs.flatMap((run) => (run.length >= TIE_COLLAPSE_MIN ? [run] : run.map((i) => [i])));
  // A two-sided change ranking (batch-1 f03): the gainers ranked on their own, then the losers ranked on
  // their own, each its own top N — no qualifying loser is folded into the remainder because the gainers
  // filled the table.
  const gainIx = qualifying.filter((i) => val(i)! > 0).sort((a, b) => val(b)! - val(a)! || (volOf(b) ?? 0) - (volOf(a) ?? 0) || a - b);
  const loseIx = qualifying.filter((i) => val(i)! < 0).sort((a, b) => val(a)! - val(b)! || (volOf(b) ?? 0) - (volOf(a) ?? 0) || a - b);
  const twoSided = change && gainIx.length > 0 && loseIx.length > 0 && (asksBothWays(reading.question) || (!!reading.measure && asksBothWays(reading.measure)));
  const sideCap = kind.kind === "ranking" ? kind.cap : SHOWN_MAX;
  const gainShown = twoSided ? gainIx.slice(0, sideCap) : [];
  const loseShown = twoSided ? loseIx.slice(0, sideCap) : [];
  // A ranking shows its top N; a full breakdown every qualifying row (paginated past PAGE_SIZE).
  const slots = twoSided ? [...gainShown, ...loseShown].map((i) => [i]) : kind.kind === "ranking" ? allSlots.slice(0, kind.cap) : allSlots;
  const shownQ = slots.flat();
  const sideOf = (i: number) => (!twoSided ? "" : gainShown.includes(i) ? "gaining" : loseShown.includes(i) ? "losing" : "");
  const winnerVal = val(qualifying[0]!)!;
  const shownSet = new Set(shownQ);
  // catch-alls with a figure the cut left out (qualifying or not), in ranking order
  const shownCatch = [...qualifying, ...lowFinite].filter((i) => catchAll(i) && !shownSet.has(i));
  // qualifying infinite rows are always named (fix5 J20: DIY100, PILOTSTORE100, BTS100)
  const shownInf = [...inf];
  // low-volume rows with a figure: those ahead of the winner, those the answer names (fix6 J20: muskaan100
  // was only in the prose), or every one when there are no more than LOW_SHOWN_ALL
  // "named" = the label AND one of its own figures in the same sentence ("low-volume muskaan100 (₹299.00)"),
  // so a label that is also a word ("impulse fashion items") is not a mention
  // batch-4 j18: a label inside a longer row's label ("Hair" in "Hair Accessories") is not a mention of its own
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const allLabels = all.map(label);
  const named = (i: number) => {
    if (!reading.answer) return false;
    const re = new RegExp(`(?<![A-Za-z0-9])${esc(label(i))}(?![A-Za-z0-9])`, "i");
    const figures = [val(i), baseOf(i)].filter((x): x is number => x !== null);
    const longer = allLabels.filter((l) => l.length > label(i).length && l.toLowerCase().includes(label(i).toLowerCase()));
    return reading.answer.split(/(?<=[.!?])\s+/).some((sentence) => {
      const own = longer.reduce((text, l) => text.replace(new RegExp(esc(l), "gi"), " "), sentence);
      return re.test(own) && figures.some((f) => statesFigure(clauseNumbers(sentence), f));
    });
  };
  const fewLow = lowFinite.filter((i) => !catchAll(i)).length <= LOW_SHOWN_ALL;
  // two-sided: a low-volume row is shown when it would lead either side
  const loserVal = loseIx.length ? val(loseIx[0]!)! : null;
  const leadsSide = (i: number) => (twoSided ? val(i)! > winnerVal || (loserVal !== null && val(i)! < loserVal) : better(val(i)!, winnerVal));
  const shownLow = lowFinite.filter((i) => !catchAll(i) && (fewLow || leadsSide(i) || named(i))).slice(0, SIDE_MAX);
  const shown = new Set([...shownQ, ...shownCatch, ...shownInf, ...shownLow]);
  const rest = all.filter((i) => !shown.has(i));

  const labelHeader = titleCase(labelKey);
  const grain = grainNoun(r.call.table);
  const countWhat = baseKey === "count" ? countBaseWhat(r) : null;
  const baseHeader = countWhat
    ? countWhat[0]!.toUpperCase() + countWhat.slice(1)
    : baseKey === "denominator"
      ? `${titleCase(grain)} (base)`
      : baseKey
        ? titleCase(baseKey)
        : null;
  const baseWhat = countWhat ?? (baseKey === "denominator" ? grain : baseKey ? baseKey.replace(/_count$/, "").replace(/_/g, " ") : "");
  const plainMeasureHeader = header(m.name, m.unit);
  const fold = secondaries(r, shape, baseKey, gathered, index, { measure: plainMeasureHeader, others: [labelHeader, ...(baseHeader ? [baseHeader] : []), "Note"] });
  const { folded } = fold;
  const measureHeader = fold.qualifyMeasure ?? plainMeasureHeader;
  // Column headers are unique: a row maps header → cell, so a repeated header overwrites one column's figure
  // with another's (9-Oct). A secondary whose header is already taken is dropped.
  const seen = new Set([labelHeader, measureHeader, ...(baseHeader ? [baseHeader] : []), "Note"]);
  const sec = fold.cols.filter((s) => {
    if (!seen.has(s.header)) {
      seen.add(s.header);
      return true;
    }
    logger.warn({ result: r.label, column: s.key, header: s.header }, "answer table: duplicate column header — secondary column dropped");
    return false;
  });
  const columns = [labelHeader, measureHeader, ...(baseHeader ? [baseHeader] : []), ...sec.map((s) => s.header), "Note"];
  const noun = nounOf(labelKey);

  const div = divisorOf(r, col);
  const infNote = (() => {
    if (!div) return "infinite";
    const words = div.denWords.split(" ");
    const last = words.at(-1)!;
    return `infinite (0 ${[...words.slice(0, -1), /s$/.test(last) ? last : plural(last)].join(" ")})`;
  })();
  const infWhy = infNote.replace(/^infinite \((.*)\)$/, "$1");
  const secCell = (s: Secondary, x: number): Cell => (s.oneDecimal ? `${fmtNum(Math.round(x * 10) / 10)}%` : formatValue(x, s.unit));
  const rowOf = (i: number, note: string): Record<string, Cell> => {
    const out: Record<string, Cell> = { [labelHeader]: label(i) };
    const v = val(i);
    out[measureHeader] = v === null ? (inf.has(i) ? `∞ (${infWhy})` : "—") : formatValue(v, m.unit);
    if (baseHeader) out[baseHeader] = baseOf(i) ?? "—";
    for (const s of sec) {
      const x = s.get(label(i), rows[i]!);
      out[s.header] = x === null ? "—" : secCell(s, x);
    }
    out["Note"] = note;
    return out;
  };
  const countLike = (s: Secondary) => !/%|per |rate|median|average|avg/i.test(s.header) && rows.every((row) => s.get(rowLabel(r, row) ?? "", row) === null || Number.isInteger(s.get(rowLabel(r, row) ?? "", row)));
  const tieRow = (run: number[]): Record<string, Cell> => {
    const names = run.map(label);
    const out: Record<string, Cell> = {
      [labelHeader]: `${names.slice(0, TIE_NAMES_MAX).join(", ")}${names.length > TIE_NAMES_MAX ? ` and ${names.length - TIE_NAMES_MAX} more` : ""}`,
      [measureHeader]: formatValue(val(run[0]!)!, m.unit),
    };
    if (baseHeader) out[baseHeader] = run.reduce((a, i) => a + (baseOf(i) ?? 0), 0);
    for (const s of sec) {
      const xs = run.map((i) => s.get(label(i), rows[i]!));
      const total = xs.every((x) => x !== null) ? xs.reduce<number>((a, x) => a + x!, 0) : null;
      out[s.header] = total === null ? "—" : s.additive ? secCell(s, total) : countLike(s) ? total : "—";
    }
    out["Note"] = `${run.length} ${noun} tied at ${fmtUnit(val(run[0]!)!, m.unit)}`;
    return out;
  };
  const lowNote = `low volume (under ${minBase})`;
  const table: Record<string, Cell>[] = [
    ...slots.map((slot) => (slot.length > 1 ? tieRow(slot) : rowOf(slot[0]!, sideOf(slot[0]!)))),
    ...shownCatch.map((i) => rowOf(i, low(i) ? `catch-all; ${lowNote}` : "catch-all, outside the top rows")),
    ...shownInf.map((i) => rowOf(i, "infinite: ranks worst")),
    ...shownLow.map((i) => rowOf(i, lowNote)),
  ];

  // The remainder: disjoint counts that add up to its size — ranked (qualifying,
  // with a figure), low volume (any figure or none), no figure (qualifying).
  const restRankedIx = rest.filter((i) => !low(i) && val(i) !== null);
  const restLowIx = rest.filter((i) => low(i));
  const restNoFigIx = rest.filter((i) => !low(i) && val(i) === null);
  const restVals = rest.map(val).filter((x): x is number => x !== null);
  const remainder = rest.length
    ? {
        count: rest.length,
        ranked: restRankedIx.length,
        lowVolume: restLowIx.length,
        noFigure: restNoFigIx.length,
        min: restVals.length ? Math.min(...restVals) : null,
        max: restVals.length ? Math.max(...restVals) : null,
        median: median(restVals),
      }
    : null;
  if (remainder) {
    const span = (xs: number[]) => (Math.min(...xs) === Math.max(...xs) ? withUnit(xs[0]!, m.unit) : `${fmtUnit(Math.min(...xs), m.unit)}–${withUnit(Math.max(...xs), m.unit)}`);
    const rankedVals = restRankedIx.map((i) => val(i)!);
    const lowVals = restLowIx.map(val).filter((x): x is number => x !== null);
    const range = rankedVals.length
      ? `${span(rankedVals)}, median ${fmtUnit(median(rankedVals)!, m.unit)}`
      : lowVals.length
        ? `${span(lowVals)} (low volume)`
        : "no figure";
    const summary: Record<string, Cell> = { [labelHeader]: `${remainder.count} other ${noun}`, [measureHeader]: range };
    if (baseHeader) {
      const b = rest.map(baseOf).filter((x): x is number => x !== null);
      summary[baseHeader] = b.length ? b.reduce((a, x) => a + x, 0) : "—";
    }
    for (const s of sec) {
      const xs = rest.map((i) => s.get(label(i), rows[i]!)).filter((x): x is number => x !== null);
      if (!s.rest || !xs.length) summary[s.header] = "—";
      else if (s.rest === "sum") summary[s.header] = secCell(s, xs.reduce((a, x) => a + x, 0));
      else summary[s.header] = Math.min(...xs) === Math.max(...xs) ? withUnit(xs[0]!, s.unit) : `${fmtUnit(Math.min(...xs), s.unit)}–${withUnit(Math.max(...xs), s.unit)}`;
    }
    summary["Note"] = [
      remainder.ranked ? `${remainder.ranked} ranked` : "",
      remainder.lowVolume ? `${remainder.lowVolume} low volume${lowVals.length ? ` (${span(lowVals)}${lowVals.length < remainder.lowVolume ? `; ${remainder.lowVolume - lowVals.length} of them with no figure` : ""})` : ", no figure"}` : "",
      remainder.noFigure ? `${remainder.noFigure} with no figure` : "",
    ]
      .filter(Boolean)
      .join("; ");
    table.push(summary);
  }
  if (table.every((row) => !row["Note"])) {
    for (const row of table) delete row["Note"];
    columns.pop();
  }

  const fact = (i: number): FactRow => ({ label: label(i), value: val(i)!, base: baseOf(i) });
  const winners = qualifying.filter((i) => Math.abs(val(i)! - winnerVal) < 1e-9);
  const after = qualifying.find((i) => Math.abs(val(i)! - winnerVal) >= 1e-9);
  const runnerUp = after === undefined ? [] : qualifying.filter((i) => Math.abs(val(i)! - val(after)!) < 1e-9);
  const lastVal = val(qualifying.at(-1)!)!;
  const otherEnd = qualifying.length > 1 ? qualifying.filter((i) => Math.abs(val(i)! - lastVal) < 1e-9) : [];
  const restBest = rest.filter((i) => val(i) !== null).sort(order)[0];
  const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
  const facts: AnswerFacts = {
    count: rows.length,
    qualifying: all.filter((i) => !low(i)).length,
    lowVolume: all.filter(low).length,
    infinite: [...inf].map(label),
    noFigure: all.filter((i) => val(i) === null && !inf.has(i)).length,
    winners: winners.map(fact),
    runnerUp: runnerUp.map(fact),
    otherEnd: otherEnd.map(fact),
    ranking: qualifying.map(fact),
    tiedNotShown: winners.filter((i) => !shown.has(i)).length,
    remainderBeatsWinner: restBest !== undefined && better(val(restBest)!, winnerVal) ? { ...fact(restBest), lowVolume: low(restBest) } : null,
    total: additive(r, col) ? ((r as MetricResult).distinctTotal ?? sum(all.map(val))) : null,
    baseTotal: baseKey ? sum(all.map(baseOf)) : null,
    remainder,
    lowVolumeShown: [...shownLow, ...shownCatch].filter(low).length,
    sides: twoSided ? { gainers: gainIx.map(fact), losers: loseIx.map(fact), gainersShown: gainShown.length, losersShown: loseShown.length } : null,
  };
  return {
    index,
    folded,
    resultLabel: r.label ?? "",
    labelKey,
    noun,
    measure: { key: col, header: measureHeader, name: m.name, unit: m.unit },
    base: baseKey ? { key: baseKey, header: baseHeader!, what: baseWhat } : null,
    direction: dir,
    directionWords: twoSided ? "gainers highest first, then losers lowest first" : directionWords(dir, time),
    kind,
    twoSided,
    pairBase: pairKey,
    minBase,
    labels: all.map(label),
    columns,
    rows: table,
    paginate: table.length > PAGE_SIZE,
    facts,
  };
}

/**
 * The result a turn's answer table is built for: among the results with a
 * covered shape, the one whose measure the question (or the reading) names
 * best; on a tie, the one that carries a base (a rate or a median over a
 * count beats the plain count beside it). Null when none is covered.
 */
export function answerTableFor(gathered: Gathered[], reading: AnswerTableReading): AnswerTable | null {
  let best: { i: number; score: number; based: boolean } | null = null;
  gathered.forEach((r, i) => {
    const shape = shapeOf(r);
    if (!shape) return;
    const score = Math.max(measureScore(r, shape.col, reading.question), reading.measure ? measureScore(r, shape.col, reading.measure) : 0);
    const vol = volumeOf(r as MetricResult);
    const based = !!vol && vol.column !== "value";
    if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) < 1e-9 && based && !best.based)) best = { i, score, based };
  });
  if (!best) return null;
  return buildAnswerTable(gathered[(best as { i: number }).i]!, reading, gathered, (best as { i: number }).i);
}

// ── Part A: results reach the model in the asked direction ───────────────────

/**
 * Breakdown results sorted by their measure in the direction the question or
 * the reading asks for ("the lowest repeat rate", "fastest"), rows with no
 * figure last — rather than the executor's largest-first or the data
 * service's alphabetical order. Only the result whose measure the question
 * names (best, per set of row labels), and only where the direction is known;
 * `rankDir` records it so the RANKED line says which way it runs.
 */
export function askedOrder<T extends Gathered & { rankDir?: Dir }>(results: T[], reading: AnswerTableReading): T[] {
  const scored = results.map((r) => {
    const shape = shapeOf(r);
    return shape ? { shape, score: measureScore(r, shape.col, reading.question) } : null;
  });
  const top = Math.max(0, ...scored.map((s) => s?.score ?? 0));
  const candidates = scored.filter(Boolean).length;
  return results.map((r, i) => {
    const s = scored[i];
    if (!s || (candidates > 1 && (s.score <= 0 || s.score < top - 1e-9))) return r;
    const dir = askedDirection(r, s.shape.col, reading);
    if (!dir) return r;
    const col = s.shape.col;
    const v = (row: Row) => num(row[col]);
    const series = r
      .series!.map((row, k) => ({ row, k }))
      .sort((a, b) => {
        const x = v(a.row);
        const y = v(b.row);
        if (x === null || y === null) return x === null && y === null ? a.k - b.k : x === null ? 1 : -1;
        return (dir === "asc" ? x - y : y - x) || a.k - b.k;
      })
      .map(({ row }) => row);
    return { ...r, series, rankDir: dir };
  });
}

// ── finalize: the built table replaces the model's, the prose check is the winner ─

interface Shapeable {
  answer?: string | null;
  tableData?: Row[] | null;
  answerType?: string | null;
  blocks?: { kind: string }[] | null;
}

/** The built table goes in as the answer's table (and any table block that showed the model's). Mutates `result`. */
export function attachAnswerTable(result: Shapeable, t: AnswerTable): void {
  const before = result.tableData ? JSON.stringify(result.tableData) : null;
  result.tableData = t.rows.map((row) => ({ ...row }));
  if (result.answerType === "prose" || !result.answerType) result.answerType = "table";
  if (before && result.blocks?.length) {
    result.blocks = result.blocks.map((b) => (b.kind === "table" && JSON.stringify((b as { rows?: unknown }).rows) === before ? { ...b, rows: result.tableData } : b));
  }
}

/**
 * finalize, before the card is cut: the low-volume lead and the lead measure
 * as before (answer-conventions.ts shapeDraftAnswer), then the built table in
 * place of the model's. Returns the table (null: today's behaviour). Mutates.
 */
export function shapeDraftWithTable(result: Shapeable, gathered: Gathered[], reading: AnswerTableReading): AnswerTable | null {
  const t = answerTableFor(gathered, { ...reading, answer: result.answer ?? "" });
  shapeDraftAnswer(result as Parameters<typeof shapeDraftAnswer>[0], gathered, { builtTable: !!t });
  if (t) attachAnswerTable(result, t);
  return t;
}

/**
 * finalize, after the last validate pass: the built table again (finalizeStep
 * may have touched it), calendar days, the winner check in place of the table
 * repairs, the tile / finite / waterfall steps, then the reading-and-volume
 * line when the volume rule applied and the answer does not state it. Mutates.
 */
export function shapeFinalWithTable(finalized: Shapeable & { answer: string }, reading: AnswerTableReading, gathered: Gathered[]): { removed: string[]; table: AnswerTable | null } {
  const t = answerTableFor(gathered, { ...reading, answer: finalized.answer });
  if (!t) return { ...shapeFinalAnswer(finalized as Parameters<typeof shapeFinalAnswer>[0], reading.question, gathered), table: null };
  attachAnswerTable(finalized, t);
  const shaped = shapeFinalAnswer(finalized as Parameters<typeof shapeFinalAnswer>[0], reading.question, gathered, {
    builtTable: true,
    superlative: (a) => runnerUpRepair(winnerRepair(a, t, gathered), t),
  });
  const line = volumeRuleLine(finalized.answer, t);
  if (line) finalized.answer = `${finalized.answer} ${line}`.trim();
  return { ...shaped, table: t };
}

// ── what the answer model reads ──────────────────────────────────────────────

const factList = (all: FactRow[], t: AnswerTable, max = 5) => {
  const items = all.slice(0, max).map((f) => `${f.label} (${withUnit(f.value, t.measure.unit)}${f.base !== null && t.base ? `; ${fmtNum(f.base)} ${t.base.what}` : ""})`);
  const more = all.length - items.length;
  return more > 0 ? `${items.join(", ")} and ${more} more at the same figure` : listNames(items);
};

/** The reading in one line: the measure, the direction, and the volume rule when it applied — its counts the table's own. */
export function readingLine(t: AnswerTable): string {
  const f = t.facts;
  const inRest = f.lowVolume - f.lowVolumeShown;
  const where = [f.lowVolumeShown ? `${f.lowVolumeShown} shown, marked low volume` : "", inRest ? `${inRest} in the "other ${t.noun}" line` : ""].filter(Boolean).join("; ");
  const what = t.base && t.pairBase ? `${t.base.what} in one of the two periods (${t.base.key.replace(/_/g, " ")} or ${t.pairBase.replace(/_/g, " ")})` : t.base?.what;
  const rule = t.base && f.lowVolume ? `; only ${t.noun} with at least ${t.minBase} ${what} are ranked (${f.lowVolume} of ${f.count} are below that${where ? `: ${where}` : ""})` : "";
  // batch-4 j3: beside a rate's floor, the largest row is the comparison side (Marine Life 6.39% on 955)
  const big = t.base && t.minBase > LOW_VOLUME_MIN ? [...f.ranking].sort((a, b) => (b.base ?? 0) - (a.base ?? 0))[0] : undefined;
  const largest = big && big.base !== null && !f.winners.some((w) => w.label === big.label) ? `; the largest, ${big.label}, is at ${withUnit(big.value, t.measure.unit)} (${fmtNum(big.base)} ${t.base!.what})` : "";
  return `Ranked by ${t.measure.name.toLowerCase()}, ${t.directionWords}${rule}${largest}.`;
}

/** "highest" / "lowest" / "fastest" / "slowest" — the word for the table's winner. */
const winnerWord = (t: AnswerTable) =>
  t.direction === "asc" ? (t.directionWords.startsWith("fastest") ? "fastest" : "lowest") : t.directionWords.startsWith("slowest") ? "slowest" : "highest";

/** The ANSWER TABLE and FACTS lines the gathered block prints in place of the result's rows. */
export function answerTablePromptLines(t: AnswerTable): string[] {
  const f = t.facts;
  const finite = f.infinite.length && t.direction === "desc" ? " of the finite figures" : "";
  const lines = [
    `  ANSWER TABLE (built in code from all ${f.count} rows${t.kind.kind === "ranking" ? `; the top ${t.kind.cap} asked for` : "; every qualifying row"}; attached to the answer as is — set "tableData" to null and never write a table of your own for this result):`,
    `  | ${t.columns.join(" | ")} |`,
    ...t.rows.map((row) => `  | ${t.columns.map((c) => String(row[c] ?? "")).join(" | ")} |`),
    `  FACTS (judged over every row, shown or not — the prose states these, crowns no other row and names no row the table does not show):`,
    `  - reading: ${readingLine(t)}`,
    `  - ${winnerWord(t)}${finite}: ${factList(f.winners, t)}${f.winners.length > 1 ? ` (${f.winners.length} tied)` : ""}${f.tiedNotShown ? `; ${f.tiedNotShown} of them are not in the table` : ""}`,
  ];
  if (f.sides) {
    lines.push(`  - gaining (${f.sides.gainers.length} ${t.noun} up; the top ${f.sides.gainersShown} shown, highest first): ${factList(f.sides.gainers.slice(0, f.sides.gainersShown), t, f.sides.gainersShown)}`);
    lines.push(`  - losing (${f.sides.losers.length} ${t.noun} down; the top ${f.sides.losersShown} shown, biggest fall first): ${factList(f.sides.losers.slice(0, f.sides.losersShown), t, f.sides.losersShown)}`);
    lines.push(`  - name the gainers AND the losers the table shows, each side in its own order; never fold a shown loser into "other ${t.noun}"`);
  }
  if (f.runnerUp.length) lines.push(`  - next: ${factList(f.runnerUp, t, 3)}`);
  if (f.otherEnd.length) lines.push(`  - the other end of the qualifying rows: ${factList(f.otherEnd, t, 3)}`);
  if (f.infinite.length) lines.push(`  - infinite (divides by zero; not ranked with the finite figures): ${listNames(f.infinite)}`);
  if (f.remainderBeatsWinner) lines.push(`  - beyond the table, ${f.remainderBeatsWinner.label} (${fmtUnit(f.remainderBeatsWinner.value, t.measure.unit)}) is past the winner but ${f.remainderBeatsWinner.lowVolume ? "low volume" : "not ranked"}`);
  if (f.total !== null) lines.push(`  - total over all ${f.count} ${t.noun}: ${fmtUnit(f.total, t.measure.unit)}`);
  if (f.baseTotal !== null && t.base) lines.push(`  - ${t.base.what} over all ${f.count} ${t.noun}: ${fmtNum(f.baseTotal)}`);
  if (t.paginate) lines.push(`  - the table has ${t.rows.length} rows and is paginated (${PAGE_SIZE} a page)`);
  return lines;
}

/** The FACTS lines alone, without the rows — for a call that already has the table (the rulebook revision, rulebook.ts revisionContext). */
export function answerTableFactLines(t: AnswerTable): string[] {
  const lines = answerTablePromptLines(t);
  const at = lines.findIndex((l) => l.trimStart().startsWith("FACTS ("));
  return lines.slice(at + 1).map((l) => l.trim().replace(/^- /, ""));
}

/** What gatheredDataBlock takes: the result's index, the results folded into it, and the lines it prints instead of their rows. */
export function answerTablePrompt(t: AnswerTable): { index: number; folded: number[]; lines: string[] } {
  return { index: t.index, folded: t.folded, lines: answerTablePromptLines(t) };
}

// ── the one prose check left: a superlative names the computed winner ───────

interface WinnerMiss {
  sentence: string;
  subject: string;
  word: string;
  subjectValue: number;
  winners: FactRow[];
}

/** The labels the table shows (a tied row's members included). */
function tableLabels(t: AnswerTable): Set<string> {
  const head = t.columns[0]!;
  const out = new Set<string>();
  for (const row of t.rows) {
    const cell = String(row[head] ?? "");
    out.add(cell.toLowerCase());
    if (/tied at/.test(String(row["Note"] ?? ""))) for (const n of cell.replace(/ and \d+ more$/, "").split(", ")) out.add(n.toLowerCase());
  }
  return out;
}

/**
 * Which column a superlative is about: the subject's figure nearest AFTER the
 * word (else nearest before it) that the clause states. fix5 J2: "DIY kit took
 * 10 days across the largest group of 223 repeat buyers" — "largest" is about
 * the 223 (the base), not the 10 days.
 */
function claimColumn(clause: string, word: string, row: Row, keys: string[]): string | null {
  const at = clause.toLowerCase().indexOf(word.toLowerCase());
  const nums = [...clause.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => ({ n: Number(m[0].replace(/,/g, "")), at: m.index! }));
  const ordered = [...nums.filter((x) => x.at > at).sort((a, b) => a.at - b.at), ...nums.filter((x) => x.at < at).sort((a, b) => b.at - a.at)];
  for (const x of ordered) {
    const k = keys.find((key) => typeof row[key] === "number" && statesFigure([x.n], row[key] as number));
    if (k) return k;
  }
  return null;
}

function winnerMisses(answer: string, t: AnswerTable, gathered: Gathered[]): WinnerMiss[] {
  const r = gathered[t.index];
  if (!r) return [];
  const rows = r.series!;
  const out: WinnerMiss[] = [];
  const seen = new Set<string>();
  for (const c of superlativeClaims(answer, gathered)) {
    if (c.r !== r || seen.has(c.sentence)) continue;
    const row = rows[c.index]!;
    const sv = num(row[t.measure.key]);
    if (sv === null) continue;
    // a claim about THIS measure: the figure the superlative points at is the subject's measure
    const keys = [t.measure.key, ...Object.keys(row).filter((k) => k !== t.measure.key && !k.startsWith("_"))];
    if (claimColumn(c.clause, c.word, row, keys) !== t.measure.key) continue;
    // a low-volume subject is lowVolumeLeadRepair's (draft), whatever the clause
    const b = t.base ? num(row[t.base.key]) : null;
    if (b !== null && b < t.minBase) continue;
    const sameWay = (c.dir === "min") === (t.direction === "asc");
    const winners = sameWay ? t.facts.winners : t.facts.otherEnd;
    if (!winners.length || winners.some((w) => w.label.toLowerCase() === c.subject.toLowerCase())) continue;
    const min = statedMinimum(c.sentence);
    if (min !== null && winners.every((w) => w.base !== null && w.base < min)) continue;
    seen.add(c.sentence);
    out.push({ sentence: c.sentence.trim(), subject: c.subject, word: c.word.replace(/^the /i, ""), subjectValue: sv, winners });
  }
  return out;
}

/** "[superlative] …" — a superlative about the table's measure that does not name the computed winner. */
export function winnerFindings(answer: string, t: AnswerTable, gathered: Gathered[]): string[] {
  return winnerMisses(answer, t, gathered).map(
    (w) => `[superlative] "${w.sentence}" — the ${w.word} by ${t.measure.name.toLowerCase()} is ${factList(w.winners, t)}, not ${w.subject} (${withUnit(w.subjectValue, t.measure.unit)}).`,
  );
}

/**
 * Each such SENTENCE replaced whole with the computed winner (fix5 J2: a
 * replaced clause left "…, mugs is the largest (60 days …); DIY kit is at 10
 * days" inside a longer sentence). "Of the finite figures" when qualifying
 * rows divide by zero and the winner is the largest (fix5 J20). A row the
 * table does not show is never named: the sentence then states only the
 * subject's own figure, or goes when the subject is not shown either.
 */
export function winnerRepair(answer: string, t: AnswerTable, gathered: Gathered[]): string {
  let out = answer;
  const shown = tableLabels(t);
  for (const w of winnerMisses(answer, t, gathered)) {
    const at = out.indexOf(w.sentence);
    if (at < 0) continue;
    const visible = w.winners.filter((x) => shown.has(x.label.toLowerCase()));
    const sv = withUnit(w.subjectValue, t.measure.unit);
    let text: string;
    if (visible.length) {
      const top = visible.slice(0, 5);
      const more = visible.length - top.length;
      const names = more > 0 ? `${top.map((x) => x.label).join(", ")} and ${more} more` : listNames(top.map((x) => x.label));
      const v = withUnit(visible[0]!.value, t.measure.unit);
      const bases = t.base && !more ? top.map((x) => (x.base !== null ? `${fmtNum(x.base)} ${t.base!.what}` : "")).filter(Boolean) : [];
      const finite = t.facts.infinite.length && /^(highest|largest|biggest|greatest|most|costliest)$/i.test(w.word) ? " of the finite figures" : "";
      text = `By ${t.measure.name.toLowerCase()}, ${names} ${visible.length > 1 ? "are" : "is"} the ${w.word}${finite} (${v}${bases.length ? `; ${listNames(bases)}` : ""}); ${w.subject} is at ${sv}.`;
    } else if (shown.has(w.subject.toLowerCase())) {
      text = `${w.subject} is at ${sv} by ${t.measure.name.toLowerCase()}.`;
    } else {
      text = "";
    }
    out = `${out.slice(0, at)}${text}${out.slice(at + w.sentence.length)}`.replace(/\s{2,}/g, " ").trim();
  }
  return out;
}

/** The reading-and-volume line finalize adds when the volume rule applied and the answer does not already state a minimum. Null otherwise. */
export function volumeRuleLine(answer: string, t: AnswerTable): string | null {
  if (!t.base || !t.facts.lowVolume) return null;
  const stated = statedMinimum(answer);
  if ((stated !== null && stated >= t.minBase) || new RegExp(`(?:at least|≥|>=|minimum of)\\s*${t.minBase}\\b`, "i").test(answer)) return null;
  return readingLine(t);
}

// ── Round 7 (fix7 J20): "followed by …" follows the computed ranking ────────

const FOLLOWED = /\b(followed by|then by|then|next(?: comes| is)?)\s+/i;

/**
 * A "followed by / then / next" list after a ranked row must name the rows
 * that come next in the computed ranking, in order (fix7 J20: "gg100 …,
 * followed by august100 at ₹801.84" skipped diy250 at ₹953.36). The list is
 * REPLACED in place with the rows from the anchor down to the furthest one it
 * named, each with its figure. Unchanged when the list is right, names no
 * ranked row, or has no ranked row before it in the sentence.
 */
export function runnerUpRepair(answer: string, t: AnswerTable): string {
  const rank = t.facts.ranking;
  if (rank.length < 3) return answer;
  const pos = new Map(rank.map((f, i) => [f.label.toLowerCase(), i] as const));
  // batch-4 j3: a label found INSIDE a longer label's mention is not a mention of its own — "DIY Block Set TV"
  // inside "DIY Block Set TV - Under Mount Fuji" stretched a two-row "followed by" list to 50 rows
  const mentions = (text: string, labels: string[]) =>
    labels
      .map((label) => {
        const m = new RegExp(`(?<![A-Za-z0-9])${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "i").exec(text);
        return m ? { label, at: m.index, end: m.index + m[0].length } : null;
      })
      .filter((x): x is { label: string; at: number; end: number } => !!x);
  const others = (t.labels ?? []).filter((l) => !pos.has(l.toLowerCase()));
  const find = (text: string) => {
    const hits = mentions(text, rank.map((f) => f.label));
    const all = [...hits, ...mentions(text, others)];
    return hits.filter((h) => !all.some((o) => o !== h && o.at <= h.at && o.end >= h.end && o.end - o.at > h.end - h.at)).sort((a, b) => a.at - b.at);
  };
  let out = answer;
  for (const sentence of answer.split(/(?<=[.!?])\s+/)) {
    const m = FOLLOWED.exec(sentence);
    if (!m) continue;
    const before = find(sentence.slice(0, m.index));
    // the list ends at its clause: a contrast ("while DIY kit took 10 days"), a ";" or a dash
    const fullTail = sentence.slice(m.index + m[0].length);
    const cut = fullTail.search(/\s*,?\s*\b(?:while|whereas|but|although|though)\b|;\s|\s[—–]\s/);
    const tail = cut < 0 ? fullTail : fullTail.slice(0, cut);
    const listed = find(tail);
    if (!before.length || !listed.length) continue;
    const anchor = pos.get(before.at(-1)!.label.toLowerCase())!;
    // batch-4 j18: a list that follows the anchor's BASE ("DIY kit leads with 4,308 acquired customers, followed
    // by Jigsaw Puzzle …") is a ranking by size, not by the table's measure — left as written
    const lead = rank[anchor]!;
    const nums = clauseNumbers(sentence.slice(0, m.index));
    if (lead.base !== null && statesFigure(nums, lead.base) && !statesFigure(nums, lead.value)) continue;
    const idx = listed.map((l) => pos.get(l.label.toLowerCase())!);
    const furthest = Math.max(...idx);
    if (furthest <= anchor) continue;
    const expected = rank.slice(anchor + 1, furthest + 1);
    const ok = idx.length === expected.length && idx.every((x, k) => x === anchor + 1 + k || rank[x]!.value === expected[k]!.value);
    if (ok) continue;
    const items = expected.map((f) => `${f.label} at ${withUnit(f.value, t.measure.unit)}`);
    const list = items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]!;
    // the list runs to the end of its clause
    const rest = cut < 0 ? (/[.!?]$/.test(fullTail) ? fullTail.slice(-1) : "") : fullTail.slice(cut);
    const fixed = `${sentence.slice(0, m.index + m[0].length)}${list}${rest}`;
    out = out.replace(sentence, fixed);
  }
  return out;
}
