/**
 * Figures the model derives over executed rows are recomputed in code
 * (founder, 5-Oct-2026, Munim Ask batch-2 on PilotStore, data to 1 Oct 2026).
 *
 * The validator grounds a percentage when SOME pair of gathered numbers gives
 * it (isDerivedPercent) — with 24 hourly rows, almost any share passes, which
 * is how a11's "between 11 AM and 8 PM … 54% of daily order volume" (truth
 * 58.7%) and its earlier "7 PM to 11 PM accounts for 29.3%" (truth 30.3%)
 * shipped. The executor computed every row; a share, sum or difference the
 * text states OVER those rows is the code's arithmetic, never the model's:
 *
 *   1. a share over a range of an ordered series ("between 11 AM and 8 PM",
 *      "7 PM to 11 PM") is recomputed from the rows and replaced when it is
 *      off by more than its own rounding;
 *   2. a share of a change attributed to a contributor ("GoKwik checkout,
 *      accounting for 63% of the decrease") must be the investigation's own
 *      share for that contributor (rca-engine shareOfDelta); replaced when it
 *      is not;
 *   (round 6, p2) a share is only ever replaced by one computed over the SAME
 *      base the sentence names: "2.82% of all orders" over 3,263 orders is
 *      never swapped for DIY100's share of the 147 coded orders. A share that
 *      traces to another total the turn holds is left alone; a base the
 *      sentence names that no total matches is flagged, never swapped;
 *   3. a weekly single-row value (a MAX over a Saturday-week table, e.g.
 *      customer_cohorts.new_customers) read over a window longer than a week
 *      is the busiest week's value, not the window's: a sentence that states
 *      it without saying "week" + "peak / highest / busiest" goes (a16's
 *      "822 new identified customer visits … across the month", the week
 *      ending 26 Sep, beside the month's 2,960).
 *
 * Pure: answer, results and investigation in; answer and notes out. Runs in
 * finalize after the last validate pass, like seriesTotalRepair.
 */
import type { MetricResult } from "./metric-tool.js";
import type { Investigation } from "./rca-engine.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { executedDimensionValues, maskDimensionValues } from "./dimension-values.js";

type Row = Record<string, unknown>;
type Gathered = Pick<MetricResult, "call" | "status" | "series" | "value" | "window"> & Partial<Pick<MetricResult, "distinctTotal" | "label">>;

export interface DerivedRepair {
  answer: string;
  fixed: string[];
  removed: string[];
  /** Shares whose stated base no total matches: left as written, reported (round 6). */
  flagged: string[];
}

/** Sentences, keeping decimals ("₹4.15L") intact. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_•])/).filter((s) => s.trim());
}

const pctText = (v: number, decimals: number) => `${v.toFixed(Math.max(1, decimals))}%`;
/** Half a unit of the place the percentage was written at ("54%" ±0.5, "58.7%" ±0.05). */
const slack = (token: string) => 0.5 * Math.pow(10, -((/\.(\d+)/.exec(token)?.[1]?.length) ?? 0));
const decimalsOf = (token: string) => /\.(\d+)/.exec(token)?.[1]?.length ?? 0;

/**
 * Retest-b9 s2: a registered metric's "value" is a share of the rows' total only
 * when the groups add up to it. A metric declared as an average, a median, a
 * max / min or a ratio ("average order value by channel") has no total to take
 * a share of; a SUM, a COUNT, or a registry function keeps the share repair.
 */
function valueAdds(r: Gathered): boolean {
  if (!r.call.metric) return true;
  const spec = SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric)?.spec as { kind?: string; aggregation?: string } | undefined;
  if (spec?.kind === "ratio") return false;
  return !(spec?.kind === "simple" && ["AVG", "MEDIAN", "MAX", "MIN"].includes(spec.aggregation ?? ""));
}

// ── 1. a share over a range of hours ─────────────────────────────────────────

const HOUR = String.raw`(?:(\d{1,2})(?::\d{2})?\s*([AaPp])\.?\s*[Mm]\.?|noon|midnight)`;
const HOUR_RANGE = new RegExp(String.raw`(?:between|from)?\s*${HOUR}\s*(?:to|and|until|till|through|[–—-])\s*${HOUR}`, "g");
/** "54% of daily order volume", "29.3% of all orders", "accounts for 58.7%", "a 30% share". */
const SHARE_PCT = /(\d+(?:\.\d+)?)\s*%(?=\s+(?:of\s+(?:all\s+|the\s+|total\s+|daily\s+|our\s+|your\s+|overall\s+)*(?:\w+\s+){0,2}?(?:orders?|order volume|volume|sales|net sales|revenue|bills?|business)\b|share\b))|(?<=\b(?:accounts?|accounting|accounted)\s+for\s+)(\d+(?:\.\d+)?)\s*%/gi;

function hourOf(text: string): number | null {
  const m = new RegExp(`^${HOUR}$`).exec(text.trim());
  if (!m) return null;
  if (/noon/i.test(text)) return 12;
  if (/midnight/i.test(text)) return 0;
  const h = Number(m[1]) % 12;
  return /[pP]/.test(m[2]!) ? h + 12 : h;
}

/** The one hour-of-day series this turn ran (0-23 keyed rows) and the measure column a share wording points at. */
function hourSeries(gathered: Gathered[], wording: string): { rows: { hour: number; v: number }[]; column: string } | null {
  const found: { rows: { hour: number; v: number }[]; column: string }[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length) continue;
    const key = Object.keys(r.series[0]!).find((k) => /^(?:hour|hour_of_day|order_hour|hr)$/i.test(k));
    if (!key) continue;
    const nums = Object.keys(r.series[0]!).filter((k) => k !== key && r.series!.every((row) => typeof row[k] === "number") && !/total|share|pct|percent|rate|avg|average/i.test(k) && (k !== "value" || valueAdds(r)));
    const want = /order|bill/i.test(wording) ? /order|bill|count|value/i : /sales|revenue/i.test(wording) ? /sales|revenue|value/i : /./;
    const column = nums.find((k) => want.test(k)) ?? (nums.includes("value") ? "value" : undefined);
    if (!column) continue;
    found.push({ rows: r.series.map((row: Row) => ({ hour: Number(row[key]), v: row[column] as number })), column });
  }
  return found.length === 1 ? found[0]! : null;
}

function inRange(h: number, a: number, b: number): boolean {
  return a <= b ? h >= a && h <= b : h >= a || h <= b;
}

/** Single hours a sentence names outside its hour range ("bottoming at 5 AM"), with their offsets. */
function singleHours(sentence: string, rangeAt: number, rangeEnd: number): { at: number; end: number; hour: number }[] {
  const out: { at: number; end: number; hour: number }[] = [];
  for (const m of sentence.matchAll(new RegExp(HOUR, "g"))) {
    const at = m.index!;
    if (at >= rangeAt && at < rangeEnd) continue;
    const hour = hourOf(m[0]);
    if (hour !== null) out.push({ at, end: at + m[0].length, hour });
  }
  return out;
}

function repairRangeShares(sentence: string, gathered: Gathered[], fixed: string[], flagged: string[] = []): string {
  const ranges = [...sentence.matchAll(HOUR_RANGE)];
  if (ranges.length !== 1) return sentence;
  const [a, b] = ranges[0]![0].replace(/^\s*(?:between|from)\s*/i, "").split(/\s*(?:to|and|until|till|through|[–—-])\s*/i).map(hourOf);
  if (a === null || b === null || a === undefined || b === undefined) return sentence;
  const rangeAt = ranges[0]!.index!;
  const rangeEnd = rangeAt + ranges[0]![0].length;
  const singles = singleHours(sentence, rangeAt, rangeEnd);
  return sentence.replace(SHARE_PCT, (token: string, p1?: string, p2?: string, offset?: number) => {
    // batch-3 a11: "between 3 AM and 6 AM, bottoming at 5 AM with just 10 orders (0.31% share)" — a share
    // after a single hour named past the range is that hour's own share (repairRowShares), never the range's
    const at = offset ?? 0;
    if (at > rangeEnd && singles.some((h) => h.at >= rangeEnd && h.end <= at)) return token;
    const series = hourSeries(gathered, sentence.slice(offset ?? 0));
    if (!series) return token;
    const total = series.rows.reduce((s, r) => s + r.v, 0);
    if (!total) return token;
    const inside = series.rows.filter((r) => inRange(r.hour, a, b)).reduce((s, r) => s + r.v, 0);
    const stated = Number(p1 ?? p2);
    if (Math.abs(stated - (inside / total) * 100) <= slack(token) + 1e-9) return token;
    // round 6: only over the base the sentence names
    const v = baseVerdict(stated, token, inside, total, sentence.slice(at + token.length), gathered);
    if (v.kind === "keep") return token;
    if (v.kind === "flag") {
      flagged.push(`${token.trim()} (hours ${a}–${b}): ${v.why}`);
      return token;
    }
    const share = v.share;
    if (Math.abs(stated - share) <= slack(token) + 1e-9) return token;
    const right = pctText(share, decimalsOf(token));
    fixed.push(`${token.trim()} → ${right} (hours ${a}–${b} of the ${v.base || `${series.column} rows`})`);
    return token.replace(/\d+(?:\.\d+)?\s*%/, right);
  });
}

// ── 2. a contributor's share of a change: the investigation's own ───────────

const CHANGE_SHARE = /(\d+(?:\.\d+)?)\s*%\s+of\s+(?:the\s+)?(?:(?:total|overall|month[- ]over[- ]month|week[- ]over[- ]week|period[- ]over[- ]period|year[- ]over[- ]year|net|whole)\s+)*(?:decrease|drop|decline|fall|dip|increase|rise|growth|gain|jump|change|delta|move(?:ment)?|gap|swing)\b/gi;

/** Every contributor the investigation measured, with its exact share of the change (0.628 → 62.8). */
function contributorShares(inv: Investigation): { key: string; pct: number }[] {
  const out: { key: string; pct: number }[] = [];
  for (const scan of inv.dimensionsScanned ?? []) {
    for (const c of scan.topContributors ?? []) if (c.shareOfDelta !== null && c.key) out.push({ key: String(c.key), pct: Math.abs(c.shareOfDelta) * 100 });
  }
  for (const h of inv.hypotheses ?? []) {
    if (h.verification?.contributionPct !== null && h.verification?.contributionPct !== undefined && !out.some((o) => o.key === h.contributorKey)) {
      out.push({ key: h.contributorKey, pct: Math.abs(h.verification.contributionPct) });
    }
  }
  return out;
}

function repairChangeShares(sentence: string, inv: Investigation | null | undefined, fixed: string[]): string {
  if (!inv) return sentence;
  const shares = contributorShares(inv);
  const named = shares.filter((s) => s.key.length >= 3 && sentence.toLowerCase().includes(s.key.toLowerCase()));
  // one named contributor, so the share is unambiguous
  const keys = [...new Set(named.map((n) => n.key))];
  if (keys.length !== 1) return sentence;
  const pct = named.find((n) => n.key === keys[0])!.pct;
  return sentence.replace(CHANGE_SHARE, (token: string, n: string) => {
    if (Math.abs(Number(n) - pct) <= slack(n) + 1e-9) return token;
    const right = pctText(pct, decimalsOf(n));
    fixed.push(`${n}% → ${right} (${keys[0]}'s share of the change, from the investigation)`);
    return token.replace(/\d+(?:\.\d+)?\s*%/, right);
  });
}

// ── 3. a busiest-week value read as the window's ─────────────────────────────

const daysOf = (w: { start: string; end: string }) => Math.round((Date.parse(w.end) - Date.parse(w.start)) / 86_400_000) + 1;

/** Values of weekly single-row metrics (MAX over a Saturday-week table) run over more than a week. */
export function weekPeakValues(gathered: Gathered[]): number[] {
  const out: number[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || typeof r.value !== "number" || !r.call.metric || r.call.dimension?.length) continue;
    const t = SEMANTIC_LAYER.tables[r.call.table];
    const def = t?.metrics.find((m) => m.name === r.call.metric);
    const spec = def?.spec as { kind?: string; aggregation?: string } | undefined;
    if (!t || t.dateColumn !== "week_ending" || spec?.kind !== "simple" || spec.aggregation !== "MAX") continue;
    const long = r.window?.start && r.window.end ? daysOf({ start: r.window.start, end: r.window.end }) > 7 : !!(r.call.dateRange?.calendarMonths || (r.call.dateRange?.lastNDays ?? 0) > 7);
    if (long) out.push(r.value);
  }
  return out;
}

const PEAK_WEEK = /\b(?:peak|highest|busiest|largest|biggest|best|max(?:imum)?|top)\b[^.]*\bweek\b|\bweek\b[^.]*\b(?:peak|highest|busiest|largest|biggest|best|max(?:imum)?)\b/i;

function statesValue(sentence: string, v: number): boolean {
  for (const m of sentence.matchAll(/(?<![\d.,₹])(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\d%])/g)) {
    if (Number(m[1]!.replace(/,/g, "")) === Math.round(v)) return true;
  }
  return false;
}

// ── the base a share is stated over (round 6, p2) ────────────────────────────

/** A total a share may be taken over, other than a breakdown's own row sum: an ungrouped result's value, a breakdown's distinct total. */
interface Base {
  value: number;
  words: string;
  /** The metric's own name, for an exact match on the noun ("orders"). */
  metric: string;
}

function basesOf(gathered: Gathered[]): Base[] {
  const out: Base[] = [];
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    const words = `${r.call.metric ?? ""} ${r.call.table ?? ""} ${r.label ?? ""} ${r.call.derived?.name ?? ""}`.toLowerCase();
    if (typeof r.value === "number" && Number.isFinite(r.value) && r.value > 0 && !r.series?.length && !(r.call.dimension ?? []).length) out.push({ value: r.value, words, metric: (r.call.metric ?? "").toLowerCase() });
    if (typeof r.distinctTotal === "number" && r.distinctTotal > 0) out.push({ value: r.distinctTotal, words, metric: "" });
  }
  return out;
}

/** "of the 148 total orders", "of all 3,263 orders": the count the sentence names as the base. */
const BASE_NUMBER = /^\s*of\s+(?:(?:the|all|our|your|total|overall)\s+)*(\d{1,3}(?:,\d{3})+|\d+)(?![\d.%])/i;
/** "of all orders", "of total sales", "of the overall orders": the whole population. */
const BASE_WHOLE = /^\s*of\s+(?:all|every|total|overall|the\s+(?:total|overall|entire|whole))\b(?:\s+(?:the|our|your|total|overall))*\s+([a-z]+)/i;

type BaseVerdict = { kind: "swap"; share: number; base: string } | { kind: "keep" } | { kind: "flag"; why: string };

/**
 * May the stated share be replaced by `share` (over the rows' own total)? Only
 * when the sentence's base IS that total: a share that traces to another total
 * the turn holds stays; a named count matches the rows' total (swap), another
 * total (recomputed over it), or nothing (flag); "of all <noun>" over rows that
 * are not the whole recomputes over the one total named by that noun, else flags.
 */
function baseVerdict(stated: number, token: string, rowValue: number, rowsTotal: number, after: string, gathered: Gathered[]): BaseVerdict {
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.5;
  const others = basesOf(gathered).filter((b) => !near(b.value, rowsTotal));
  if (others.some((b) => Math.abs((rowValue / b.value) * 100 - stated) <= slack(token) + 1e-9)) return { kind: "keep" };
  const num = BASE_NUMBER.exec(after);
  if (num) {
    const n = Number(num[1]!.replace(/,/g, ""));
    if (near(n, rowsTotal)) return { kind: "swap", share: (rowValue / rowsTotal) * 100, base: `${n}` };
    if (others.some((b) => near(b.value, n))) return { kind: "swap", share: (rowValue / n) * 100, base: `${n}` };
    return { kind: "flag", why: `the sentence names ${n} as the base; the rows add up to ${Math.round(rowsTotal)} and no total of ${n} ran` };
  }
  const whole = BASE_WHOLE.exec(after);
  if (whole && others.length) {
    const stem = whole[1]!.toLowerCase().replace(/e?s$/, "");
    const named = others.filter((b) => b.words.includes(stem));
    const exact = named.filter((b) => b.metric.replace(/e?s$/, "") === stem);
    const pick = exact.length === 1 ? exact[0] : named.length === 1 ? named[0] : undefined;
    if (pick) return { kind: "swap", share: (rowValue / pick.value) * 100, base: `all ${whole[1]} (${Math.round(pick.value)})` };
    return { kind: "flag", why: `the sentence names all ${whole[1]} as the base; the rows add up to ${Math.round(rowsTotal)}, which is not that total` };
  }
  return { kind: "swap", share: (rowValue / rowsTotal) * 100, base: "" };
}

// ── 4. a share of one row (batch-3 a11) ──────────────────────────────────────

/** Where a clause starts: after a comma, semicolon, spaced dash or colon. */
const CLAUSE_EDGE = /[,;:]\s+|\s+[—–]\s+/g;

function clauseStart(sentence: string, at: number): number {
  let start = 0;
  for (const m of sentence.matchAll(CLAUSE_EDGE)) {
    if (m.index! + m[0].length <= at) start = m.index! + m[0].length;
  }
  return start;
}

/** A breakdown's rows as label → value for the column the wording points at; null when the rows may be a cut (top K, truncated). */
interface LabelSeries {
  labels: string[];
  values: number[];
  column: string;
  measureWords: string;
}

const TIME_KEY = /(^|_)(date|day|week|week_7d|month|period|year|hour|hour_of_day)$/i;

function labelSeries(gathered: Gathered[], wording: string): LabelSeries[] {
  const out: LabelSeries[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length || r.series.length < 2) continue;
    const c = r.call;
    if (c.topKByChange || c.rawSpec?.preAggregate?.topK || (r as { truncated?: boolean }).truncated || c.includeZeros) continue;
    const first = r.series[0]!;
    const textKeys = Object.keys(first).filter((k) => !k.startsWith("_") && !TIME_KEY.test(k) && r.series!.every((row) => typeof row[k] === "string" || row[k] === null));
    if (textKeys.length !== 1) continue;
    const key = textKeys[0]!;
    const nums = Object.keys(first).filter((k) => k !== key && r.series!.every((row) => typeof row[k] === "number") && !/total|share|pct|percent|rate|avg|average|aov|per_/i.test(k) && (k !== "value" || valueAdds(r)));
    const words = `${c.metric ?? ""} ${c.rawSpec?.column ?? ""} ${c.derived?.name ?? ""}`;
    const want = /order|bill/i.test(wording) ? /order|bill|count/i : /sales|revenue|₹/i.test(wording) ? /sales|revenue|value/i : null;
    const column = nums.length === 1 ? nums[0]! : (want ? nums.find((k) => want.test(k)) : undefined) ?? (nums.includes("value") ? "value" : undefined);
    if (!column) continue;
    out.push({
      labels: r.series.map((row) => String(row[key] ?? "")),
      values: r.series.map((row) => row[column] as number),
      column,
      measureWords: `${column === "value" ? words : column} ${words}`.toLowerCase(),
    });
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A share stated for ONE row ("bottoming at 5 AM with just 10 orders (2.11% share)", "Google brought
 * 285 orders (29.8% of orders)") is that row's value over the rows' total, recomputed and replaced when
 * off by more than its rounding. The row is the one hour or the one breakdown label its clause names;
 * a clause naming two rows, or a range, is left alone.
 */
function repairRowShares(sentence: string, gathered: Gathered[], fixed: string[], flagged: string[] = []): string {
  return sentence.replace(SHARE_PCT, (token: string, p1?: string, p2?: string, offset?: number) => {
    const at = offset ?? 0;
    const from = clauseStart(sentence, at);
    const clause = sentence.slice(from, at);
    const tail = sentence.slice(at, at + 60);
    if ([...clause.matchAll(HOUR_RANGE)].length) return token;
    const stated = Number(p1 ?? p2);
    let share: number | null = null;
    let what = "";
    const hours = [...clause.matchAll(new RegExp(HOUR, "g"))].map((m) => hourOf(m[0])).filter((h): h is number => h !== null);
    if (hours.length && new Set(hours).size === 1) {
      const series = hourSeries(gathered, `${clause} ${tail}`);
      if (!series) return token;
      const total = series.rows.reduce((s, r) => s + r.v, 0);
      const row = series.rows.find((r) => r.hour === hours[0]);
      if (!total || !row) return token;
      const v = baseVerdict(Number(p1 ?? p2), token, row.v, total, sentence.slice(at + token.length), gathered);
      if (v.kind === "keep") return token;
      if (v.kind === "flag") {
        flagged.push(`${token.trim()} (hour ${hours[0]}): ${v.why}`);
        return token;
      }
      share = v.share;
      what = `hour ${hours[0]} of the ${v.base || `${series.column} rows`}`;
    } else if (!hours.length) {
      const all = labelSeries(gathered, `${clause} ${tail}`);
      const hits: { s: LabelSeries; i: number }[] = [];
      for (const s of all) {
        const named = s.labels.map((l, i) => ({ l, i })).filter(({ l }) => l.length >= 2 && new RegExp(`(?<![\\w])${escapeRe(l)}(?![\\w])`, "i").test(clause));
        if (named.length === 1) hits.push({ s, i: named[0]!.i });
        else if (named.length > 1) return token;
      }
      // the same label in two breakdowns (orders and sales by source): the wording picks one
      const words = `${clause} ${tail}`;
      const pick = hits.length === 1 ? hits[0] : hits.filter((h) => (/order|bill/i.test(words) ? /order|bill|count/.test(h.s.measureWords) : /sales|revenue/i.test(words) ? /sales|revenue/.test(h.s.measureWords) : false));
      const one = Array.isArray(pick) ? (pick.length === 1 ? pick[0] : undefined) : pick;
      if (!one) return token;
      const total = one.s.values.reduce((a, v) => a + v, 0);
      if (!total) return token;
      const v = baseVerdict(Number(p1 ?? p2), token, one.s.values[one.i]!, total, sentence.slice(at + token.length), gathered);
      if (v.kind === "keep") return token;
      if (v.kind === "flag") {
        flagged.push(`${token.trim()} (${one.s.labels[one.i]}): ${v.why}`);
        return token;
      }
      share = v.share;
      what = v.base ? `${one.s.labels[one.i]} of ${v.base}` : `${one.s.labels[one.i]} of the ${one.s.column} rows`;
    }
    if (share === null || Math.abs(stated - share) <= slack(token) + 1e-9) return token;
    const right = pctText(share, decimalsOf(token));
    fixed.push(`${token.trim()} → ${right} (${what})`);
    return token.replace(/\d+(?:\.\d+)?\s*%/, right);
  });
}

// ── 5. a count of empty rows (batch-3 f06) ───────────────────────────────────

const UNIT_KEY: Record<string, RegExp> = { day: /^(?:date|day)$/i, hour: /^(?:hour|hour_of_day|order_hour|hr)$/i, week: /^(?:week|week_7d|week_ending)$/i };
/** "17 days recorded no refunds", "16 days with zero orders", "no refunds on 16 days", "16 zero-refund days". */
const ZERO_COUNT = [
  /\b(\d+)\s+(day|date|hour|week)s?\b(?=(?:\s+\w+){0,2}?\s+(?:no|zero|nil|without)\b)/gi,
  /(?<=\b(?:no|zero)\s+\w+(?:\s+\w+)?\s+(?:on|in|for|across|during)\s+)(\d+)\s+(day|date|hour|week)s?\b/gi,
  /\b(\d+)\s+(?:zero|empty|blank)[- ](?:\w+[- ])?(day|hour|week)s?\b/gi,
];

const daysIn = (w: { start: string; end: string }) => Math.round((Date.parse(w.end) - Date.parse(w.start)) / 86_400_000) + 1;

/** Rows of a one-dimension time series with nothing in them (0, null, or a slot the window has and the rows lack). */
function emptySlots(gathered: Gathered[], unit: string): number | null {
  const found: number[] = [];
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length || (r.call.dimension ?? []).length !== 1) continue;
    const key = r.call.dimension![0]!;
    if (!UNIT_KEY[unit]?.test(key) || !r.series.every((row) => typeof row["value"] === "number" || row["value"] === null)) continue;
    const zero = r.series.filter((row) => !row["value"]).length;
    let slots = r.series.length;
    if (unit === "hour") slots = 24;
    else if (unit === "day" && r.window?.start && r.window.end) slots = daysIn({ start: r.window.start, end: r.window.end });
    found.push(zero + Math.max(0, slots - r.series.length));
  }
  return found.length === 1 ? found[0]! : null;
}

function repairZeroCounts(sentence: string, gathered: Gathered[], fixed: string[]): string {
  let out = sentence;
  for (const re of ZERO_COUNT) {
    out = out.replace(re, (token: string, n: string, unitWord: string) => {
      const unit = unitWord.toLowerCase() === "date" ? "day" : unitWord.toLowerCase();
      const right = emptySlots(gathered, unit);
      if (right === null || Number(n) === right) return token;
      fixed.push(`${n} ${unit}s with none → ${right} (the ${unit} series' empty rows)`);
      return token.replace(n, String(right));
    });
  }
  return out;
}

// ── the repair ───────────────────────────────────────────────────────────────

/** Code-built lines (window, convention, counted-as, data as of) are not prose. */
const CODE_LINE_RE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

export function repairDerivedFigures(answer: string, gathered: Gathered[], investigation?: Investigation | null): DerivedRepair {
  const fixed: string[] = [];
  const removed: string[] = [];
  const flagged: string[] = [];
  if (!answer) return { answer, fixed, removed, flagged };
  const peaks = weekPeakValues(gathered);
  // a number inside a dimension value the rows carry ("₹300–₹699" band) is a name, not a stated value (kn-02)
  const labelValues = peaks.length ? executedDimensionValues(gathered, investigation) : [];
  const paras = answer.split(/\n{2,}/).map((para) => {
    if (CODE_LINE_RE.test(para.trim())) return para;
    const ss = sentences(para);
    const out = ss.map((s, i) => {
      let t = repairRangeShares(s, gathered, fixed, flagged);
      t = repairRowShares(t, gathered, fixed, flagged);
      t = repairZeroCounts(t, gathered, fixed);
      t = repairChangeShares(t, investigation, fixed);
      const peak = peaks.find((v) => statesValue(labelValues.length ? maskDimensionValues(t, labelValues) : t, v));
      // never the only sentence with a figure: the answer keeps its headline
      if (peak !== undefined && !PEAK_WEEK.test(t) && ss.some((o, j) => j !== i && /\d/.test(o))) {
        removed.push(`"${t.trim()}" — ${peak} is the busiest week's value of a weekly metric, not the window's`);
        return "";
      }
      return t;
    });
    return out.filter((s) => s.trim()).join(" ");
  });
  if (!fixed.length && !removed.length) return { answer, fixed, removed, flagged };
  return { answer: paras.filter((p) => p.trim()).join("\n\n"), fixed, removed, flagged };
}

/**
 * Batch-3: the validator's view of the same checks — one finding per share, count or busiest-week
 * value the text states that the executed rows do not give. Recorded on the review as repaired in
 * code (finalize applies repairDerivedFigures after the last validate pass), so no paid revision
 * pass is bought for a figure code puts right.
 */
export function derivedFigureFindings(answer: string, gathered: Gathered[], investigation?: Investigation | null): string[] {
  const r = repairDerivedFigures(answer, gathered, investigation);
  return [
    ...r.fixed.map((f) => `answer states a figure that does not trace to the executed rows: ${f} (repaired in code)`),
    ...r.removed.map((f) => `answer states a figure that does not trace to the executed rows: ${f} (removed in code)`),
    ...r.flagged.map((f) => `a share's stated base does not match the rows it could be recomputed from: ${f} (not repaired: a share is only replaced over the base the sentence names)`),
  ];
}
