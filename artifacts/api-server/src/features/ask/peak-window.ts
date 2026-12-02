/**
 * "Peak week" is picked by a stated rule (founder, 5-Oct-2026, Munim Ask
 * batch-4 s7 on PilotStore, data to 1 Oct 2026).
 *
 * "Show me the daily net sales trend during our peak week in August" — the
 * planner wrote dateRange 22–28 Aug itself. No executed call chose it: the
 * best 7 days in August were 19–25 Aug (₹3.65L) and the best Monday–Sunday
 * week 17–23 Aug (₹3.47L); 22–28 Aug was neither, and the answer never said
 * how the week was picked.
 *
 * After execution (executeMetrics), when the question asks for the peak (or
 * the slowest) day / week / fortnight of a named month and a result is a daily
 * series over an explicit window of that length inside the month, ONE query
 * runs the same metric by day over the whole month; the window with the
 * highest (lowest) sum over that many consecutive days is the reading. When it
 * differs from the planned window, every result over the planned window is
 * re-run over the chosen one (same metric, same filters), and the result
 * carries the rule in words (`windowRule`) for finalize's "Read as:" line —
 * with the best Monday–Sunday week beside it for a week. Deterministic; the
 * figures are the data service's; no LLM.
 */
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { executeMetricCalls, type ExecuteOptions, type MetricCall, type MetricResult } from "./metric-tool.js";
import { rangeText } from "./window-line.js";
import { rupeesShort } from "./reading-lines.js";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_RE = new RegExp(`\\b(${MONTHS.join("|")}|${MONTHS.map((m) => m.slice(0, 3)).join("|")})\\b`, "i");
const PEAK = /\b(peak|best|busiest|biggest|highest|strongest|top|slowest|worst|weakest|quietest|lowest)\s+(day|week|fortnight|month)\b/i;
const LOW = /^(slowest|worst|weakest|quietest|lowest)$/i;
const PERIOD_DAYS: Record<string, number> = { day: 1, week: 7, fortnight: 14 };
const DAY_DIM = /^(date|day)$/i;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

export interface PeakAsk {
  phrase: string;
  dir: "max" | "min";
  days: number;
  span: { start: string; end: string };
  monthName: string;
}

/** What the question asks: "peak week in August" → the 7-day max inside August (the latest August on or before the data day). */
export function peakAsk(question: string, edge: string): PeakAsk | null {
  const p = PEAK.exec(question);
  const m = MONTH_RE.exec(question);
  if (!p || !m) return null;
  const days = PERIOD_DAYS[p[2]!.toLowerCase()];
  if (!days) return null;
  const idx = MONTHS.findIndex((x) => x.startsWith(m[1]!.toLowerCase().slice(0, 3)));
  let year = Number(edge.slice(0, 4));
  if (idx + 1 > Number(edge.slice(5, 7))) year -= 1;
  const start = `${year}-${String(idx + 1).padStart(2, "0")}-01`;
  const monthEnd = iso(new Date(Date.UTC(year, idx + 1, 0)));
  const end = monthEnd < edge ? monthEnd : edge;
  if (daysBetween(start, end) + 1 < days) return null;
  const monthName = `${MONTHS[idx]![0]!.toUpperCase()}${MONTHS[idx]!.slice(1)} ${year}`;
  return { phrase: p[0]!.toLowerCase(), dir: LOW.test(p[1]!) ? "min" : "max", days, span: { start, end }, monthName };
}

/** The result a peak question planned: a daily series over an explicit window of the period's length inside the month. */
export function plannedPeak(results: MetricResult[], ask: PeakAsk): MetricResult | null {
  return (
    results.find((r) => {
      const dr = r.call.dateRange as { start?: string; end?: string } | undefined;
      const dims = r.call.dimension ?? [];
      return (
        r.status === "ok" &&
        !r.call.derived &&
        dims.length === 1 &&
        DAY_DIM.test(dims[0]!) &&
        !!dr?.start &&
        !!dr.end &&
        daysBetween(dr.start, dr.end) + 1 === ask.days &&
        dr.start >= ask.span.start &&
        dr.end <= ask.span.end
      );
    }) ?? null
  );
}

/** The best run of `days` consecutive days by sum (ties: the earliest), over a daily series; days with no row count as 0. */
export function bestRun(series: Record<string, unknown>[], span: { start: string; end: string }, days: number, dir: "max" | "min"): { start: string; end: string; sum: number } | null {
  const byDay = new Map<string, number>();
  for (const row of series) {
    const d = String(row["date"] ?? row["day"] ?? "").slice(0, 10);
    const v = typeof row["value"] === "number" ? (row["value"] as number) : 0;
    if (d) byDay.set(d, (byDay.get(d) ?? 0) + v);
  }
  const n = daysBetween(span.start, span.end) + 1;
  const vals = Array.from({ length: n }, (_, i) => byDay.get(addDays(span.start, i)) ?? 0);
  let best: { start: string; end: string; sum: number } | null = null;
  for (let i = 0; i + days <= n; i++) {
    const sum = vals.slice(i, i + days).reduce((a, x) => a + x, 0);
    if (!best || (dir === "max" ? sum > best.sum + 1e-9 : sum < best.sum - 1e-9)) best = { start: addDays(span.start, i), end: addDays(span.start, i + days - 1), sum };
  }
  return best;
}

/** The best Monday–Sunday week wholly inside the span, by sum. */
function bestCalendarWeek(series: Record<string, unknown>[], span: { start: string; end: string }, dir: "max" | "min"): { start: string; end: string; sum: number } | null {
  let first = span.start;
  while (new Date(`${first}T00:00:00Z`).getUTCDay() !== 1) first = addDays(first, 1);
  let best: { start: string; end: string; sum: number } | null = null;
  for (let s = first; addDays(s, 6) <= span.end; s = addDays(s, 7)) {
    const run = bestRun(series, { start: s, end: addDays(s, 6) }, 7, dir)!;
    if (!best || (dir === "max" ? run.sum > best.sum + 1e-9 : run.sum < best.sum - 1e-9)) best = run;
  }
  return best;
}

type Run = (calls: MetricCall[], max?: number, opts?: ExecuteOptions) => Promise<MetricResult[]>;

export interface PeakOutcome {
  results: MetricResult[];
  note?: string;
}

/**
 * `results` with the planned window replaced by the one the rule picks (and
 * the rule written on the result). Unchanged when the question asks for no
 * peak period of a named month, nothing planned a daily series for it, there
 * is no latest data day, or a query fails.
 */
export async function withPeakWindow(args: { question: string; results: MetricResult[]; edge: string | null | undefined; exec?: ExecuteOptions; run?: Run }): Promise<PeakOutcome> {
  const { question, results, edge } = args;
  if (!edge) return { results };
  const ask = peakAsk(question, edge);
  if (!ask) return { results };
  const planned = plannedPeak(results, ask);
  if (!planned) return { results };
  const run: Run = args.run ?? ((calls, max, opts) => executeMetricCalls(calls, max, opts));
  const monthCall: MetricCall = { ...planned.call, dateRange: { start: ask.span.start, end: ask.span.end } };
  const [month] = await run([monthCall], undefined, args.exec);
  if (!month || month.status !== "ok" || !month.series?.length) return { results };
  const best = bestRun(month.series, ask.span, ask.days, ask.dir);
  if (!best) return { results };
  const week = ask.days === 7 ? bestCalendarWeek(month.series, ask.span, ask.dir) : null;
  const def = planned.call.metric ? SEMANTIC_LAYER.tables[planned.call.table]?.metrics.find((m) => m.name === planned.call.metric) : undefined;
  const measure = (def?.displayName ?? planned.call.metric ?? "the figure").replace(/\s*\([^)]*\)\s*$/, "").toLowerCase();
  const money = /₹|inr/i.test(def?.unit ?? "") || /\(₹\)/.test(def?.displayName ?? "");
  const fig = (v: number) => (money ? rupeesShort(v) : Math.round(v).toLocaleString("en-IN"));
  const word = ask.dir === "max" ? "highest" : "lowest";
  const weekText = week && (week.start !== best.start || week.end !== best.end) ? `; the ${word} Monday–Sunday week was ${rangeText(week.start, week.end)} (${fig(week.sum)})` : "";
  const rule = `Read as: the ${ask.phrase} is the ${ask.days} day${ask.days === 1 ? "" : "s"} in ${ask.monthName} with the ${word} ${measure} — ${rangeText(best.start, best.end)} (${fig(best.sum)})${weekText}.`;
  const dr = planned.call.dateRange as { start: string; end: string };
  if (dr.start === best.start && dr.end === best.end) {
    return { results: results.map((r) => (r === planned ? { ...r, windowRule: rule } : r)), note: `peak window: the planned ${rangeText(dr.start, dr.end)} is the ${word} ${ask.days}-day run` };
  }
  // every result over the planned window moves to the chosen one
  const same = (r: MetricResult) => {
    const x = r.call.dateRange as { start?: string; end?: string } | undefined;
    return x?.start === dr.start && x?.end === dr.end;
  };
  const moved = results.filter(same);
  const rerun = await run(moved.map((r) => ({ ...r.call, dateRange: { start: best.start, end: best.end } })), undefined, args.exec);
  if (rerun.length !== moved.length || rerun.some((r) => r.status !== "ok")) return { results };
  let k = 0;
  const out = results.map((r) => {
    if (!same(r)) return r;
    const x = rerun[k++]!;
    return r === planned ? { ...x, windowRule: rule } : x;
  });
  return { results: out, note: `peak window: ${rangeText(dr.start, dr.end)} → ${rangeText(best.start, best.end)} (${word} ${ask.days}-day ${measure} in ${ask.monthName})` };
}
