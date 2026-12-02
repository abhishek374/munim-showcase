/**
 * Per-question-type finish checks (ASK_AGENT_VERIFY) — the finish guard's
 * second half.
 *
 * checkFinishCoverage (agent-engine.ts) already proves every contract item
 * cites real, ok ledger evidence, and holds a why-question to the causal rule.
 * What it could not see is whether the evidence has the SHAPE the question
 * needs: a lookup answered from last week's figure when the question named
 * Monday, a comparison with only one side fetched, a "trend" from one
 * number, a "which store" ranking from a filtered breakdown, a board ask that
 * never proposed a card. This module classifies the question in code and
 * checks the ledger for that shape. Pure: no IO, the data edge is a parameter.
 *
 * Classification — the ONE taxonomy (question-type.ts resolveQuestionType):
 * the router's type FIRST whenever the router gave one (any of the seven
 * types); otherwise the code rules there (fallbackQuestionType), first match
 * wins — the contract the loop wrote (set_contract: items, outputShape,
 * causal), finish's own `intent`, then the question's and the items' words:
 *   why        contract causal                       → the existing causal rule only
 *   board_edit finish intent board                   → the proposal rule
 *   pulse      finish intent pulse                   → the proposal rule
 *   comparison vs / compared with / against / a baseline or target
 *   ranking    top / bottom N, best / worst, which store / category / SKU …
 *   trend      trend, over time, day by day, by week …
 *   lookup     everything else — a number or a table for one window
 * A routing label (needs_new_data, edit_previous, pushback), "unknown" or the
 * router off → the code rules. The check records which one decided (source).
 *
 * The rules (a problem list; empty = the shape is there):
 *   lookup     each covered item's cited result is for the metric the item
 *              names (when it names one in the dictionary's words) and its
 *              window is the one asked for — a named day (named-day.ts, the
 *              agent's own normaliser) or "last N days".
 *   comparison both sides are in the ledger over the SAME window length — an
 *              offset twin, a baseline / target metric over the same window,
 *              two entities, or an executor-computed change. The delta is
 *              never checked here: the answer computes it from the two sides.
 *   trend      a dated series of at least 3 points (a date / week / month
 *              dimension), or at least 3 single-day calls of one metric.
 *   ranking    a breakdown by the asked dimension with enough rows for the N
 *              asked; with no N, every entity (no k cap, no filter on it).
 *   board_edit propose_card / draft_pulse produced a proposal — attachable,
 *   pulse      or its errors went back to the model (the answer says so).
 */
import { brandState } from "../../lib/brand-context.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";
import type { AgentProposal } from "./propose-card.js";
import { namedDayInQuestion } from "./named-day.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { RANKING_WORDS, resolveQuestionType, type QuestionType, type QuestionTypeContract, type ResolvedQuestionType } from "./question-type.js";

/** The finish check's types ARE the shared taxonomy (question-type.ts). */
export type FinishQuestionType = QuestionType;

/** The contract fields classification reads (agent-engine.ts AgentContract). */
export type FinishTypeContract = QuestionTypeContract;

/** The type, what decided it, and whether the router or the code rules did (question-type.ts). */
export type FinishTypeClass = ResolvedQuestionType;

/** A contract item finish marked covered, with the ok ledger indexes it cites (checkFinishCoverage resolves them). */
export interface CoveredItem {
  item: string;
  ids: number[];
}

export interface FinishTypeCheck {
  type: FinishQuestionType;
  by: string;
  /** "router" — the router's type label; "fallback" — the code rules (question-type.ts). */
  source: "router" | "fallback";
  problems: string[];
  /** What the model should do before the next finish. */
  hint: string;
}

// ── Classification ───────────────────────────────────────────────────────────

/** A comparison between PERIODS (not entities): the two sides must differ in window, not only in metric or filter. */
const PERIOD_WORDS =
  /\b(?:the )?(?:day|week|weekend|month|year|period|quarter) before\b|\b(?:previous|prior) (?:day|week|weekend|month|year|period|quarter)\b|\bsame (?:day|week|weekend|month|period)\b|\b(?:week|month|year)[- ]on[- ]|\b(?:wow|mom|yoy)\b|\b(?:vs\.?|versus|against|compared (?:to|with))\s+(?:the\s+)?(?:last|previous|prior|same)\b/i;
/** A comparison against a reference series: a different metric over the same window is the other side. */
const REFERENCE_WORDS = /\b(?:baseline|target|forecast|plan)\b/i;
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20 };
const RANK_N = new RegExp(`\\b(?:top|bottom|best|worst|highest|lowest|leading)\\s+(\\d{1,3}|${Object.keys(NUMBER_WORDS).join("|")})\\b`, "i");

/**
 * The question type for the finish check — question-type.ts resolveQuestionType:
 * the router's type first, else the code rules. Undefined contract = nothing to
 * classify (no contract, no check).
 */
export function classifyFinishType(input: {
  question: string;
  contract: FinishTypeContract;
  /** finish's own `intent` argument. */
  finishIntent?: string;
  /** The router's label, when the MODEL gave one (ASK_ROUTER; graph.ts routeLabelOf). */
  routeLabel?: string;
}): FinishTypeClass {
  return resolveQuestionType(input);
}

// ── Windows ──────────────────────────────────────────────────────────────────

function daysInclusive(start: string, end: string): number {
  const a = Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1, +start.slice(8, 10));
  const b = Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 1, +end.slice(8, 10));
  return Math.round((b - a) / 86_400_000) + 1;
}

interface Span {
  start?: string;
  end?: string;
  days?: number;
  months?: number;
  /** Identity of the window (two results over the same window share it). */
  key: string;
  text: string;
}

function hasOffset(call: MetricCall): boolean {
  const dr = call.dateRange;
  return Boolean(dr?.offsetDays || dr?.offsetPeriods || dr?.offsetMonths);
}

/** The window a result covers: the resolved window when the executor echoed it, else the call's dateRange. */
function spanOf(r: MetricResult): Span {
  const w = r.window;
  if (w?.start && w.end) {
    return { start: w.start, end: w.end, days: daysInclusive(w.start, w.end), key: `${w.start}..${w.end}`, text: w.start === w.end ? w.start : `${w.start} → ${w.end}` };
  }
  const dr = r.call.dateRange ?? {};
  const off = `${dr.offsetDays ?? 0}/${dr.offsetPeriods ?? 0}/${dr.offsetMonths ?? 0}`;
  const shifted = off === "0/0/0" ? "" : " (shifted back)";
  if (dr.start && dr.end) {
    return { start: dr.start, end: dr.end, days: daysInclusive(dr.start, dr.end), key: `${dr.start}..${dr.end}@${off}`, text: `${dr.start === dr.end ? dr.start : `${dr.start} → ${dr.end}`}${shifted}` };
  }
  if (dr.lastNDays) return { days: dr.lastNDays, key: `last${dr.lastNDays}@${off}`, text: `the latest ${dr.lastNDays} day${dr.lastNDays === 1 ? "" : "s"}${shifted}` };
  if (dr.calendarMonths) return { months: dr.calendarMonths, key: `cm${dr.calendarMonths}@${off}`, text: `${dr.calendarMonths} calendar month${dr.calendarMonths === 1 ? "" : "s"}${shifted}` };
  if (dr.mtd) return { key: "mtd", text: "month to date" };
  return { key: "none", text: "no window" };
}

function lengthKey(s: Span): string | undefined {
  return s.days ? `${s.days}d` : s.months ? `${s.months}m` : undefined;
}
function lengthText(s: Span): string {
  return s.days ? `${s.days} day${s.days === 1 ? "" : "s"}` : s.months ? `${s.months} month${s.months === 1 ? "" : "s"}` : s.text;
}

type Wanted = { kind: "day"; date: string; text: string } | { kind: "days"; n: number; text: string };

/** The window a piece of text asks for: a single named day (needs the data edge), or "last N days / weeks". */
function wantedWindow(text: string, edge: string | null | undefined): Wanted | null {
  if (edge) {
    const day = namedDayInQuestion(text, edge);
    if (day) return { kind: "day", date: day.date, text: `${day.date} ("${day.phrase}")` };
  }
  const q = text.toLowerCase();
  const nDays = /\b(?:last|past|previous|trailing|latest)\s+(\d{1,3})\s+days?\b/.exec(q);
  if (nDays) return { kind: "days", n: Number(nDays[1]), text: `the last ${nDays[1]} days` };
  const nWeeks = /\b(?:last|past|previous|trailing|latest)\s+(\d{1,2})\s+weeks?\b/.exec(q);
  if (nWeeks) return { kind: "days", n: 7 * Number(nWeeks[1]), text: `the last ${nWeeks[1]} weeks (${7 * Number(nWeeks[1])} days)` };
  if (/\b(?:last|past)\s+week\b/.test(q) && !/\bweek before\b/.test(q)) return { kind: "days", n: 7, text: "last week (7 days)" };
  if (/\b(?:last|past)\s+fortnight\b/.test(q)) return { kind: "days", n: 14, text: "the last fortnight (14 days)" };
  return null;
}

function tableDateColumn(table: string): string | null {
  return SEMANTIC_LAYER.tables[table]?.dateColumn ?? null;
}

/** A breakdown over a date axis: date / week / month, the table's own date column, or a *_date column. */
function isDateSeries(r: MetricResult): boolean {
  if (!r.series || !r.call.dimension?.length) return false;
  const dc = tableDateColumn(r.call.table);
  return r.call.dimension.some((d) => d === "date" || d === "week" || d === "month" || d === dc || /(?:^|_)date$|^week_ending$|^period_start$/.test(d));
}

function windowMatches(r: MetricResult, want: Wanted, edge: string | null | undefined): boolean {
  const s = spanOf(r);
  if (want.kind === "days") return s.days === want.n;
  if (s.start && s.end) return (s.start === want.date && s.end === want.date) || (isDateSeries(r) && s.start <= want.date && want.date <= s.end);
  const n = r.call.dateRange?.lastNDays;
  // An unresolved "latest N days" window ends on the data edge.
  if (n && edge && want.date === edge) return n === 1 || isDateSeries(r);
  return false;
}

// ── The metric an item names ────────────────────────────────────────────────

const norm = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
/** Too generic to say which metric an item means. */
const GENERIC = new Set(["value", "count", "rate", "total", "amount", "number", "units", "target value"]);

const vocabulary_st = brandState(() => ({ v: null as string[] | null })); // per brand (multi-brand)
/** Every dictionary metric's name and display name, normalised — the words that make an item "name a metric". */
function metricVocabulary(): string[] {
  const hit_vocabulary = vocabulary_st().v;
  if (hit_vocabulary) return hit_vocabulary;
  const out = new Set<string>();
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    for (const m of t.metrics) {
      for (const raw of [m.name.replace(/_/g, " "), m.displayName.replace(/\([^)]*\)/g, " ")]) {
        const p = norm(raw).trim();
        if (p.length >= 4 && !GENERIC.has(p)) out.add(p);
      }
    }
  }
  const built = [...out];
  vocabulary_st().v = built;
  return built;
}

/** The phrases of the metric vocabulary an item names — longest first, a phrase inside a longer match dropped. */
function namedMetricPhrases(item: string): string[] {
  const text = norm(item);
  const hits = metricVocabulary().filter((p) => text.includes(` ${p} `));
  return hits.filter((p) => !hits.some((o) => o !== p && o.length > p.length && ` ${o} `.includes(` ${p} `)));
}

/** A result's own metric words (name + display name + label): an item phrase contained in them is the same metric, or a narrower name of it. */
function metricWords(r: MetricResult): string | null {
  const m = r.call.metric;
  if (!m) return null; // a rawSpec formula — the words cannot be judged
  const def = SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((x) => x.name === m);
  return [norm(m.replace(/_/g, " ")), def ? norm(def.displayName.replace(/\([^)]*\)/g, " ")) : "", norm(r.label)].join(" ");
}

function metricName(r: MetricResult): string {
  return r.call.metric ? `${r.call.table}.${r.call.metric}` : "a raw formula";
}

// ── The rules ────────────────────────────────────────────────────────────────

interface RuleInput {
  question: string;
  contract: FinishTypeContract;
  ledger: MetricResult[];
  covered: CoveredItem[];
  proposal?: AgentProposal;
  dataEdge?: string | null;
}

function lookupProblems(input: RuleInput): string[] {
  const problems: string[] = [];
  const questionWants = wantedWindow(input.question, input.dataEdge);
  for (const { item, ids: cited } of input.covered) {
    const results = cited.map((i) => ({ i, r: input.ledger[i]! })).filter(({ r }) => r?.status === "ok");
    if (!results.length) continue;
    // The metric: every dictionary metric the item names has a cited result for it.
    for (const phrase of namedMetricPhrases(item)) {
      const judged = results.filter(({ r }) => metricWords(r) !== null);
      if (!judged.length) break;
      if (!judged.some(({ r }) => metricWords(r)!.includes(` ${phrase} `))) {
        problems.push(`"${item}": cites ${judged.map(({ i, r }) => `e${i} (${metricName(r)})`).join(", ")}, not ${phrase}`);
      }
    }
    // The window: the item's own, else the question's. A shifted (baseline) result is not this item's window.
    const want = wantedWindow(item, input.dataEdge) ?? questionWants;
    // A custom query carries its windows inside its steps (often several, one
    // per side): the call-level window rule cannot read it, so it is not judged.
    const current = results.filter(({ r }) => !hasOffset(r.call) && !r.call.derived);
    if (!want || !current.length) continue;
    if (!current.some(({ r }) => windowMatches(r, want, input.dataEdge))) {
      problems.push(`"${item}": cites ${current.map(({ i, r }) => `e${i} over ${spanOf(r).text}`).join(", ")}, but the question asks for ${want.text}`);
    }
  }
  return problems;
}

const dimKey = (c: MetricCall): string => JSON.stringify([...(c.dimension ?? [])].sort());
const metricKey = (c: MetricCall): string => (c.metric ? `${c.table}.${c.metric}` : `raw:${JSON.stringify(c.rawSpec ?? {})}`);
const filtersKey = (c: MetricCall): string => JSON.stringify(c.filters ?? []);

function comparisonProblems(input: RuleInput): string[] {
  const ok = input.ledger.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "ok");
  // The executor already joined the two sides (an offset twin's change, a topKByChange's compare window).
  if (ok.some(({ r }) => typeof r.change === "number" || r.compareWindow)) return [];
  // A custom query composes both sides as columns of one result (conditional
  // measures side by side, the difference a select column) — the shape the
  // derived grammar teaches; its rows are the comparison.
  if (ok.some(({ r }) => r.call.derived && (r.series?.length ?? 0) >= 1)) return [];
  const words = [input.question, ...input.contract.items].join(" \n ");
  const periods = PERIOD_WORDS.test(words) && !REFERENCE_WORDS.test(words);
  let mismatch: string | undefined;
  for (let a = 0; a < ok.length; a++) {
    for (let b = a + 1; b < ok.length; b++) {
      const x = ok[a]!;
      const y = ok[b]!;
      if (dimKey(x.r.call) !== dimKey(y.r.call)) continue; // a total and a breakdown are not two sides
      const sx = spanOf(x.r);
      const sy = spanOf(y.r);
      const otherWindow = sx.key !== sy.key;
      const otherSide = otherWindow || (!periods && (metricKey(x.r.call) !== metricKey(y.r.call) || filtersKey(x.r.call) !== filtersKey(y.r.call)));
      if (!otherSide) continue;
      const lx = lengthKey(sx);
      const ly = lengthKey(sy);
      if (lx && ly && lx !== ly) {
        mismatch ??= `e${x.i} covers ${lengthText(sx)} and e${y.i} covers ${lengthText(sy)} — the two sides of a comparison need the same window length`;
        continue;
      }
      return [];
    }
  }
  if (mismatch) return [mismatch];
  // Two entities side by side in one breakdown ("Koramangala vs Indiranagar").
  if (!periods && ok.some(({ r }) => r.series && !isDateSeries(r) && r.series.length >= 2)) return [];
  const have = ok.length ? `the ledger holds ${ok.map(({ i, r }) => `e${i} (${metricName(r)}, ${spanOf(r).text})`).join(", ")}` : "the ledger is empty";
  return [`a comparison needs both sides over the same window length; only one side has evidence (${have})`];
}

function trendProblems(input: RuleInput): string[] {
  const ok = input.ledger.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "ok");
  const series = ok.filter(({ r }) => isDateSeries(r));
  if (series.some(({ r }) => (r.series?.length ?? 0) >= 3)) return [];
  // A custom query grouped by a period (month / week / date column) with at least 3 rows.
  if (
    ok.some(
      ({ r }) =>
        r.call.derived &&
        (r.series?.length ?? 0) >= 3 &&
        Object.keys(r.series![0] ?? {}).some((k) => /(?:^|_)(?:date|day|week|month|year|period)(?:$|_)|^m$|^wk$/.test(k)),
    )
  ) {
    return [];
  }
  // A per-day call: at least 3 single-day windows of the same metric and filters.
  const days = new Map<string, Set<string>>();
  for (const { r } of ok) {
    if (r.series) continue;
    const s = spanOf(r);
    if (s.days !== 1) continue;
    const k = `${metricKey(r.call)}|${filtersKey(r.call)}`;
    days.set(k, (days.get(k) ?? new Set()).add(s.key));
  }
  if ([...days.values()].some((d) => d.size >= 3)) return [];
  if (series.length) {
    const { i, r } = series[0]!;
    return [`e${i} has only ${r.series!.length} dated point${r.series!.length === 1 ? "" : "s"} — a trend needs at least 3`];
  }
  return ["a trend needs a dated series — the metric by date (or week / month), at least 3 points; the ledger has none"];
}

const RANK_NOUNS: { re: RegExp; roots: string[]; dim: string }[] = [
  { re: /^(?:stores?|outlets?|branch(?:es)?|locations?)$/, roots: ["store"], dim: "store_id" },
  { re: /^categor(?:y|ies)$/, roots: ["categ"], dim: "category" },
  { re: /^(?:skus?|products?|items?)$/, roots: ["sku", "product", "item"], dim: "sku_id" },
  { re: /^channels?$/, roots: ["channel"], dim: "channel" },
  { re: /^cit(?:y|ies)$/, roots: ["city"], dim: "city" },
  { re: /^occasions?$/, roots: ["occasion"], dim: "occasion" },
  { re: /^brands?$/, roots: ["brand"], dim: "brand" },
  { re: /^customers?$/, roots: ["customer"], dim: "customer_id" },
  { re: /^hours?$/, roots: ["hour"], dim: "hour" },
  { re: /^weekdays?$/, roots: ["weekday", "dow", "day_of_week"], dim: "weekday" },
  { re: /^(?:days?|dates?)$/, roots: ["date", "day"], dim: "date" },
];

/** The dimension a ranking asks about (the first ranked noun in the question), and the N it asks for. */
export function rankingAsk(question: string): { noun: string | null; roots: string[] | null; dim: string | null; n: number | null } {
  const tokens = question.toLowerCase().match(/[a-z]+/g) ?? [];
  let hit: (typeof RANK_NOUNS)[number] | undefined;
  let noun: string | null = null;
  for (const t of tokens) {
    hit = RANK_NOUNS.find((x) => x.re.test(t));
    if (hit) {
      noun = t;
      break;
    }
  }
  const m = RANK_N.exec(question);
  const n = m ? (/^\d+$/.test(m[1]!) ? Number(m[1]) : (NUMBER_WORDS[m[1]!.toLowerCase()] ?? null)) : null;
  return { noun, roots: hit?.roots ?? null, dim: hit?.dim ?? null, n };
}

/** A count that belongs to a window ("last 7 days", "over 30 days"), not to a list. */
const WINDOW_LEAD = /^(?:last|past|previous|prior|next|over|within|in|for|every)$/;
/** Dimensions a list is not named by: a time axis has no names, and a customer id is never printed. */
const UNNAMED_LIST_DIMS = new Set(["date", "hour", "weekday", "customer_id"]);
const BOTTOM_WORDS = /\b(?:bottom|worst|lowest|least|weakest|fewest|slowest)\b/i;

/** "Which 5 SKUs sold the most", "top 5 stores", "the 3 stores with the fewest bills": a list of N named things. */
export interface CountedListAsk {
  n: number;
  noun: string;
  /** What the dimension column of the ranked rows contains (RANK_NOUNS). */
  roots: string[];
  direction: "desc" | "asc";
}

/**
 * The list a ranking question COUNTS: the N and the noun the N stands before
 * ("top 10 SKUs", "which 5 stores", "our 3 best-selling products"). rankingAsk
 * above reads the first ranked noun and an N only after top / bottom / best …,
 * which is what the finish check needs; the answer's completeness check
 * (pipeline-steps.ts completeRankedList) needs the counted noun, and "which 5
 * SKUs" carries no such word before its number. Null when the question is not
 * a ranking, counts nothing, or counts something a list cannot be named by.
 */
export function countedListAsk(question: string): CountedListAsk | null {
  if (!RANKING_WORDS.test(question)) return null;
  const tokens = question.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const n = /^\d{1,2}$/.test(t) ? Number(t) : NUMBER_WORDS[t];
    if (!n || n < 2 || n > 20 || (i > 0 && WINDOW_LEAD.test(tokens[i - 1]!))) continue;
    // the noun the count stands before, at most two words on ("3 best-selling SKUs")
    for (const noun of tokens.slice(i + 1, i + 4)) {
      const hit = RANK_NOUNS.find((x) => x.re.test(noun));
      if (!hit) continue;
      if (UNNAMED_LIST_DIMS.has(hit.dim)) break;
      return { n, noun, roots: hit.roots, direction: BOTTOM_WORDS.test(question) ? "asc" : "desc" };
    }
  }
  return null;
}

/**
 * A custom query's ranked rows (3-Oct-2026, Ask v2): a derived result has no
 * `call.dimension` — its group-by lives inside its steps — so the ranking rule
 * could never see it, and J3 r3's correct per-product result was rejected as
 * "the ledger has no breakdown". A derived result IS a breakdown when it has
 * at least two rows and a label column (a non-numeric value: the entity the
 * model chose to group by). Its own having / limit are part of the definition
 * the model composed (minimum base, top N), not a filter the rule second-guesses.
 */
export function derivedBreakdownColumns(r: MetricResult): string[] | null {
  if (!r.call.derived || r.status !== "ok" || !r.series || r.series.length < 2) return null;
  const first = r.series[0] ?? {};
  const labels = Object.keys(first).filter((k) => r.series!.some((row) => typeof row[k] === "string" && (row[k] as string).trim() !== ""));
  return labels.length ? labels : null;
}

function rankingProblems(input: RuleInput): string[] {
  const ask = rankingAsk(input.question);
  const ok = input.ledger.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "ok");
  // A custom query grouped by an entity counts as a breakdown: its label
  // columns stand in for call.dimension. Re-shaped here rather than rejected
  // for a format reason: the evidence is there, only its form differs.
  const derived = ok.filter(({ r }) => derivedBreakdownColumns(r) !== null);
  if (derived.length) {
    const onRoots = ({ r }: { r: MetricResult }) => !ask.roots || derivedBreakdownColumns(r)!.some((c) => ask.roots!.some((x) => c.toLowerCase().includes(x)));
    // Prefer one grouped by the asked entity; any labelled derived list is
    // accepted when none names it ("discount code … per repeat customer"
    // reads "customer" as the noun — the model's own grouping decides).
    const hit = derived.find(onRoots) ?? derived[0]!;
    const rows = hit.r.series!.length;
    if (!ask.n || rows >= ask.n || !hit.r.truncated) return [];
  }
  const breakdowns = ok.filter(({ r }) => r.series && r.call.dimension?.length);
  const onDim = (col: string) => ask.roots!.some((x) => col.toLowerCase().includes(x));
  const matching = ask.roots ? breakdowns.filter(({ r }) => r.call.dimension!.some(onDim)) : breakdowns.filter(({ r }) => !isDateSeries(r));
  const what = ask.noun ?? "the ranked dimension";
  if (!matching.length) {
    const dims = breakdowns.map(({ i, r }) => `e${i} by ${r.call.dimension!.join(",")}`).join(", ");
    return [`a ranking needs a breakdown by ${what}; ${dims ? `the breakdowns are ${dims}` : "the ledger has no breakdown"}`];
  }
  const verdicts = matching.map(({ i, r }) => {
    const rows = r.series!.length;
    const cap = r.call.topKByChange?.k;
    const filtered = ask.roots ? (r.call.filters ?? []).some((f) => onDim(f.column)) : false;
    // Every entity there is: nothing capped the rows and no filter picked some of them.
    const whole = !cap && !filtered;
    const enough = ask.n ? rows >= ask.n || whole : whole;
    return { i, rows, cap, filtered, enough };
  });
  if (verdicts.some((v) => v.enough)) return [];
  const v = verdicts[0]!;
  const why = [v.cap ? `capped at k=${v.cap}` : "", v.filtered ? `filtered to some ${what}` : ""].filter(Boolean).join(", ");
  return [`e${v.i} has ${v.rows} row${v.rows === 1 ? "" : "s"}${why ? ` (${why})` : ""} — the question asks for ${ask.n ? `the top ${ask.n}` : `every ${what}`}`];
}

function proposalProblems(input: RuleInput): string[] {
  // Attachable, or unattachable with its errors already sent back to the model
  // (the answer then says what could not be built) — either is an outcome.
  if (input.proposal) return [];
  return ["a board or pulse ask needs its proposal: no propose_card or draft_pulse call produced one"];
}

const PROPOSAL_HINT =
  "Call propose_card (a board or tile card) or draft_pulse (a scheduled report) citing the evidence ids, then finish. If it cannot be built, its errors come back to you and the answer says so.";

const HINTS: Record<Exclude<FinishQuestionType, "why">, string> = {
  lookup:
    "Re-run the call for the metric each item names over the window the question names (a named day is start = end = that date; 'last N days' is lastNDays N), cite that evidence id, then finish.",
  comparison:
    "Fetch the other side: the same call over the comparison window (offsetDays / offsetPeriods for a period; the baseline or target metric over the SAME window length), cite both ids, then finish. Do not compute the change — the executor's twin figures or the answer will.",
  trend: "run_metric with dimension ['date'] (or 'week' / 'month') over the window the question names — at least 3 dated points — cite it, then finish.",
  ranking: "run_metric with the asked dimension as the breakdown over the window, with no k cap below what the question asks for and no filter on that dimension, cite it, then finish.",
  board_edit: PROPOSAL_HINT,
  pulse: PROPOSAL_HINT,
};

/** The type rule for this turn; undefined for a why-question (the causal rule already covers it). */
export function checkFinishType(input: RuleInput & { finishIntent?: string; routeLabel?: string }): FinishTypeCheck | undefined {
  const cls = classifyFinishType(input);
  if (cls.type === "why") return undefined;
  const problems =
    cls.type === "lookup"
      ? lookupProblems(input)
      : cls.type === "comparison"
        ? comparisonProblems(input)
        : cls.type === "trend"
          ? trendProblems(input)
          : cls.type === "ranking"
            ? rankingProblems(input)
            : proposalProblems(input);
  return { ...cls, problems, hint: HINTS[cls.type] };
}

/** How the answer names the type in its sub-question. */
const TYPE_WORDS: Record<FinishQuestionType, string> = {
  why: "why",
  lookup: "lookup",
  comparison: "comparison",
  trend: "trend",
  ranking: "ranking",
  board_edit: "board",
  pulse: "pulse",
};

/** The second failing finish: the open sub-question that makes the answer say plainly what the evidence could not establish. */
export function typeNotEstablishedLine(check: FinishTypeCheck): string {
  return `This ${TYPE_WORDS[check.type]} question's evidence is incomplete — ${check.problems.join("; ")}. Say plainly what could not be established; do not present it as answered.`;
}

/** Test hook: the metric vocabulary is built lazily once. */
export function resetFinishTypeCaches(): void {
  vocabulary_st().v = null;
}
