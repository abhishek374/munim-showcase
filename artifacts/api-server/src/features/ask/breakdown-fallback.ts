/**
 * A "which products / which categories" question is answered at that grain
 * (founder, 5-Oct-2026, Munim Ask batch-3 f03 on PilotStore, data to 1 Oct 2026).
 *
 * "Which products are gaining and losing momentum this month, and by how many
 * rupees?" went to the composer during a Gemini 503 storm; it fetched only
 * store-wide daily totals and the answer said "product-level sales were not
 * gathered in this pass — ask again and I will fetch …". The data could answer
 * it: product net sales September vs August.
 *
 * Before the answer is written (the compose node, and executeMetrics on the
 * planner's path), code checks the gathered results: a "which / top" question
 * about products or categories with no result at that grain gets ONE
 * deterministic query — net sales by product_title (sales_sku_day) or by
 * category (order_lines), over the question's window, ranked by its change
 * against the previous period when the question asks about change
 * (topKByChange, absolute, the whole previous month for a month) — and the
 * results that only hold totals or a time series make way for it. The answer
 * then narrates the breakdown; it never answers a "which" question with
 * totals. If the draft still names none of the breakdown's rows, finalize
 * writes the lead from the rows in code (fallbackAnswer).
 *
 * Deterministic; no LLM. The query runs through the same executor as every
 * planned call, so the figures are the data service's.
 */
import { compactInr } from "./compact-inr.js";
import { executeMetricCalls, type ExecuteOptions, type MetricCall, type MetricResult } from "./metric-tool.js";

export type Grain = "product" | "category";

/** "which products", "top 5 categories", "best-selling items": the entity is what the question ranks. */
const WHICH = /\b(?:which|what|top|best|worst|biggest|leading|lagging)(?:[- ]selling)?\s+(?:\d+\s+)?(?:\w+\s+)?(products?|items?|skus?|categor(?:y|ies)|collections?)\b/i;
const CATEGORY = /^(?:categor(?:y|ies)|collections?)$/i;
/** The fallback reads net sales: a question about another measure (returns, discounts, stock …) is not its to answer. */
const OTHER_MEASURE = /\b(?:return\w*|refund\w*|discount\w*|margin\w*|profit\w*|stock\w*|inventor\w*|cost\w*|ratings?|reviews?|sessions?|views?|carts?|conversion\w*|repeat\w*|customers?|cancel\w*|rto)\b/i;
/** A question about movement between two periods. */
const CHANGE =
  /\b(?:gain\w*|los(?:e|es|ing|ers?|t)|momentum|grow\w*|declin\w*|up and down|risers?|fallers?|winners?|movers?|chang\w*|improv\w*|slipp\w*|drop\w*|ris(?:e|es|ing)|trending|vs\.?|versus|compared?)\b/i;

/** The grain a "which" question asks for, or null. */
export function askedGrain(question: string): Grain | null {
  const m = WHICH.exec(question);
  if (!m || OTHER_MEASURE.test(question)) return null;
  return CATEGORY.test(m[1]!) ? "category" : "product";
}

const GRAIN_KEY: Record<Grain, RegExp> = {
  product: /^(?:product_title|product_id|product|product_name|sku_id|sku_name|sku|title|item)$/i,
  category: /^(?:category|category_std|product_type|first_order_category|collection)$/i,
};

/** A result with rows at the grain (its dimension, or a formula's text column). */
export function hasGrain(r: Pick<MetricResult, "call" | "status" | "series">, grain: Grain): boolean {
  if (r.status !== "ok" || !r.series?.length) return false;
  if ((r.call.dimension ?? []).some((d) => GRAIN_KEY[grain].test(d))) return true;
  if (Object.keys(r.series[0]!).some((k) => GRAIN_KEY[grain].test(k))) return true;
  // batch-4 j8: a formula that groups or PAIRS on the grain column ("item_a / item_b" from pairs over
  // product_title) holds that grain under its own column names — its rows are text-labelled
  const texty = Object.keys(r.series[0]!).some((k) => !k.startsWith("_") && r.series!.some((row) => typeof row[k] === "string"));
  return texty && formulaGroupsOn(r.call.derived?.query, GRAIN_KEY[grain]);
}

/** True when a formula's steps group by, or pair on, a column the regex names. */
function formulaGroupsOn(query: unknown, key: RegExp): boolean {
  const steps = (query as { steps?: { groupBy?: unknown; pairs?: { item?: unknown } }[] } | undefined)?.steps ?? [];
  return steps.some((st) => (Array.isArray(st.groupBy) && st.groupBy.some((g) => typeof g === "string" && key.test(g))) || (typeof st.pairs?.item === "string" && key.test(st.pairs.item)));
}

/** A result that only holds totals or a time series (no entity it ranks). */
const TIME = /(^|_)(date|day|week|week_7d|week_ending|month|period|year|hour)$/i;
function totalsOnly(r: MetricResult): boolean {
  if (r.status !== "ok") return true;
  if (!r.series?.length) return true;
  const textKeys = Object.keys(r.series[0]!).filter((k) => !TIME.test(k) && r.series!.some((row) => typeof row[k] === "string"));
  const dims = (r.call.dimension ?? []).filter((d) => !TIME.test(d));
  return !textKeys.length && !dims.length;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const addDays = (s: string, n: number) => {
  const d = day(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const monthStart = (s: string) => `${s.slice(0, 8)}01`;
const prevMonthEnd = (s: string) => addDays(monthStart(s), -1);
const between = (a: string, b: string) => Math.round((day(b).getTime() - day(a).getTime()) / 86_400_000);

const THIS_MONTH = /\bthis month\b|\bcurrent month\b|\bmonth[- ]to[- ]date\b|\bmtd\b/i;
const LAST_MONTH = /\blast month\b|\bprevious month\b|\bprior month\b/i;
const LAST_N = /\b(?:last|past|previous)\s+(\d{1,3})\s+days?\b/i;
const WEEK = /\bthis week\b|\blast week\b|\bpast week\b/i;
/** "This month" with fewer days of data than this reads the last full month (window-line.ts THIS_MONTH_MIN_DAYS). */
const MIN_DAYS = 7;

export interface FallbackWindow {
  current: { start: string; end: string };
  previous: { start: string; end: string };
}

/** The question's window and the period before it, anchored on the latest data day. */
export function fallbackWindow(question: string, edge: string): FallbackWindow {
  const wholeMonthBefore = (end: string) => ({ start: monthStart(end), end });
  if ((THIS_MONTH.test(question) && Number(edge.slice(8, 10)) < MIN_DAYS && !/\bmtd\b|month[- ]to[- ]date/i.test(question)) || LAST_MONTH.test(question)) {
    const current = wholeMonthBefore(prevMonthEnd(edge));
    return { current, previous: wholeMonthBefore(prevMonthEnd(current.start)) };
  }
  if (THIS_MONTH.test(question)) {
    const current = { start: monthStart(edge), end: edge };
    const n = between(current.start, current.end);
    const pStart = monthStart(prevMonthEnd(current.start));
    const pEnd = addDays(pStart, n) > prevMonthEnd(current.start) ? prevMonthEnd(current.start) : addDays(pStart, n);
    return { current, previous: { start: pStart, end: pEnd } };
  }
  const n = Number(LAST_N.exec(question)?.[1] ?? (WEEK.test(question) ? 7 : 30));
  const current = { start: addDays(edge, -(n - 1)), end: edge };
  return { current, previous: { start: addDays(current.start, -n), end: addDays(current.start, -1) } };
}

/** The one fallback query for a question at `grain`, over its window (edge = the latest data day). */
export function fallbackCall(question: string, grain: Grain, edge: string): MetricCall {
  const w = fallbackWindow(question, edge);
  const base: MetricCall =
    grain === "product"
      ? { table: "sales_sku_day", metric: "sku_net_sales", dimension: ["product_title"], dateRange: { ...w.current } }
      : { table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { ...w.current } };
  if (!CHANGE.test(question)) return base;
  return {
    ...base,
    topKByChange: { compareOffsetDays: Math.max(1, between(w.previous.start, w.current.start)), direction: "absolute", k: 100, compareWindow: { ...w.previous } },
  };
}

export interface FallbackOutcome {
  results: MetricResult[];
  /** The query that ran, when it did. */
  call?: MetricCall;
  note?: string;
}

type Run = (calls: MetricCall[], max?: number, opts?: ExecuteOptions) => Promise<MetricResult[]>;

/**
 * `results` with the breakdown a "which" question needs: unchanged when the
 * question asks for no grain, a result (this node's or an earlier one's)
 * already holds it, there is no latest data day, or the query fails; else
 * the fallback's result, and of `results` only those that rank an entity.
 */
export async function withBreakdownFallback(args: {
  question: string;
  prior: MetricResult[];
  results: MetricResult[];
  edge: string | null | undefined;
  exec?: ExecuteOptions;
  run?: Run;
}): Promise<FallbackOutcome> {
  const { question, prior, results, edge } = args;
  const grain = askedGrain(question);
  if (!grain || !edge) return { results };
  if ([...prior, ...results].some((r) => hasGrain(r, grain))) return { results };
  const call = fallbackCall(question, grain, edge);
  const run = args.run ?? executeMetricCalls;
  let out: MetricResult[];
  try {
    out = await run([call], 1, args.exec);
  } catch {
    return { results };
  }
  const r = out[0];
  if (!r || r.status !== "ok" || !r.series?.length) return { results };
  const kept = results.filter((x) => !totalsOnly(x));
  return {
    results: [...kept, r],
    call,
    note: `breakdown fallback: no result at ${grain} grain for a "which" question — ran ${call.table}.${call.metric} by ${call.dimension![0]}${call.topKByChange ? " ranked by change" : ""}; ${results.length - kept.length} totals-only result(s) set aside`,
  };
}

// ── the lead, when the draft names none of the rows ──────────────────────────

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export { compactInr };

const list = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));
const wholeMonth = (w: { start: string; end: string }) => w.start.endsWith("-01") && addDays(w.end, 1).endsWith("-01") && w.start.slice(0, 7) === w.end.slice(0, 7);

/** "September vs August", "the 30 days to 1 Oct vs the 30 days before". */
function periodWords(w: FallbackWindow): string {
  if (wholeMonth(w.current) && wholeMonth(w.previous)) return `${MONTHS[Number(w.current.start.slice(5, 7)) - 1]} vs ${MONTHS[Number(w.previous.start.slice(5, 7)) - 1]}`;
  const n = between(w.current.start, w.current.end) + 1;
  return `the ${n} days to ${Number(w.current.end.slice(8, 10))} ${MONTHS[Number(w.current.end.slice(5, 7)) - 1]!.slice(0, 3)} vs the ${n} days before`;
}

/** The fallback's result in `gathered`, by its call. */
export function fallbackResult(gathered: MetricResult[], question: string, edge: string | null | undefined): MetricResult | null {
  const grain = askedGrain(question);
  if (!grain || !edge) return null;
  const key = JSON.stringify(fallbackCall(question, grain, edge));
  return gathered.find((r) => r.status === "ok" && JSON.stringify(r.call) === key) ?? null;
}

/**
 * When the fallback ran and the draft names none of its leading rows (it was
 * written without them, or ignored them), the owner's prose is built from the
 * rows: the top three gainers and losers with their rupee change, or the top
 * three by net sales. Null when nothing needs replacing.
 */
export function fallbackAnswer(answer: string, gathered: MetricResult[], question: string, edge: string | null | undefined): string | null {
  const r = fallbackResult(gathered, question, edge);
  if (!r?.series?.length || !edge) return null;
  const key = r.call.dimension![0]!;
  const label = (row: Record<string, unknown>) => String(row[key] ?? "").trim();
  const rows = r.series.filter((row) => label(row));
  const named = rows.slice(0, 10).some((row) => answer.toLowerCase().includes(label(row).toLowerCase()));
  if (named) return null;
  const noun = askedGrain(question) === "category" ? "categories" : "products";
  const w = fallbackWindow(question, edge);
  if (r.call.topKByChange) {
    const change = (row: Record<string, unknown>) => (typeof row["change"] === "number" ? (row["change"] as number) : 0);
    const up = rows.filter((row) => change(row) > 0).sort((a, b) => change(b) - change(a)).slice(0, 3);
    const down = rows.filter((row) => change(row) < 0).sort((a, b) => change(a) - change(b)).slice(0, 3);
    const parts: string[] = [];
    if (up.length) parts.push(`Net sales, ${periodWords(w)}: the ${noun} gaining most are ${list(up.map((row) => `${label(row)} (${compactInr(change(row), true)})`))}.`);
    if (down.length) parts.push(`${up.length ? "Losing most" : `Net sales, ${periodWords(w)}: the ${noun} losing most are`} ${list(down.map((row) => `${label(row)} (${compactInr(change(row), true)})`))}.`);
    return parts.length ? parts.join(" ").replace("Losing most ", "Losing most: ") : null;
  }
  const val = (row: Record<string, unknown>) => (typeof row["value"] === "number" ? (row["value"] as number) : 0);
  const top = [...rows].sort((a, b) => val(b) - val(a)).slice(0, 3);
  return `The top ${noun} by net sales, ${rangeWords(w.current)}: ${list(top.map((row) => `${label(row)} (${compactInr(val(row))})`))}.`;
}

function rangeWords(w: { start: string; end: string }): string {
  const d = (s: string) => `${Number(s.slice(8, 10))} ${MONTHS[Number(s.slice(5, 7)) - 1]!.slice(0, 3)}`;
  return wholeMonth(w) ? MONTHS[Number(w.start.slice(5, 7)) - 1]! : `${d(w.start)} – ${d(w.end)}`;
}
