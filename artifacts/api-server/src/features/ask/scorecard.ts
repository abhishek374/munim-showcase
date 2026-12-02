/**
 * The business scorecard (ASK_SCORECARD, founder 20-Nov-2026): "how is my
 * business doing" is answered against a fixed set of comparisons computed in
 * code, never a single comparison the model happened to pick.
 *
 *   - the latest data day vs the same weekday a week earlier;
 *   - month to date vs the same days of last month;
 *   - month to date against the target pace, where the brand has targets.
 *
 * The figures run through the same executor as every other call, so they are
 * gathered results the answer cites and the validator grounds. The table under
 * the answer is built here, one metric per row with the metric's name first,
 * so it can never lead with a number or mix two windows in one column.
 */
import type { PyramidHeadline } from "./answer-layout.js";
import { compactInr } from "./compact-inr.js";
import { metricDef } from "./knowledge-graph.js";
import { executeMetricCalls, type ExecuteOptions, type MetricCall, type MetricResult } from "./metric-tool.js";
import { dayText } from "./window-line.js";

/** The rows of the scorecard, in order. A metric the brand's layer lacks is skipped. */
export const SCORECARD_METRICS: readonly { table: string; metric: string; label: string }[] = [
  { table: "v4_trading_day", metric: "net_sales", label: "Net sales" },
  { table: "v4_trading_day", metric: "bills", label: "Orders" },
  { table: "v4_trading_day", metric: "avg_bill_value", label: "Avg order value" },
];
/** The target pace (MTD sales ÷ the pro-rated monthly target × 100), when the layer has it. */
export const SCORECARD_PACE = { table: "v4_trading_day", metric: "mtd_pace" } as const;

/**
 * A question about the business as a whole: "how is my business doing",
 * "how are things today", "business update", "how did we do yesterday".
 * A question about one product, category or store ("how are sales of DIY
 * kits", "how is Koramangala doing") is not one.
 */
const OVERVIEW_RE =
  /\b(?:how(?:'s|\s+is|\s+are|\s+was|\s+were|\s+did|\s+has|\s+have)\s+(?:(?:my|our|the)\s+)?(?:business|store's business|brand|network|stores|shop|company|things|we|performance(?:\s+of\s+(?:(?:my|our|the)\s+)?business)?|sales)(?!\s+(?:of|for|in|on|by|at|from)\b)|(?:business|sales)\s+(?:update|summary|health|overview|snapshot|performance|pulse)|overall\s+(?:performance|business|sales)|state\s+of\s+(?:my|our|the)\s+business)\b/i;

export function isOverviewQuestion(question: string): boolean {
  return OVERVIEW_RE.test(question);
}

export interface ScorecardRow {
  label: string;
  unit: "INR" | "count";
  day: number | null;
  dayPrev: number | null;
  mtd: number | null;
  lmtd: number | null;
}

export interface Scorecard {
  /** The executed results, for the gathered pool. */
  results: MetricResult[];
  /** The text block the answer cites (grounded with the board reads). */
  block: string;
  /** The table under the answer. */
  tableData: Record<string, string>[];
  /** The answer's "Window:" line for the scorecard's own windows (the generic window line cannot read them). */
  windowLine: string;
  /** Line 1's headline: the first metric month to date against the same days last month (answer-layout.ts shapePyramid). */
  headline: PyramidHeadline | null;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Month to date (1–19 Nov), net sales are ₹16.5L, up 29.0% on the same days of October" — from the figures alone. */
export function scorecardHeadline(row: ScorecardRow | undefined, w: { mtd: [string, string]; lmtd: [string, string] }): PyramidHeadline | null {
  if (!row || row.mtd === null) return null;
  const p = pct(row.mtd, row.lmtd);
  const month = MONTHS[Number(w.lmtd[0].slice(5, 7)) - 1];
  const change = p === null ? "" : `, ${p >= 0 ? "up" : "down"} ${Math.abs(p).toFixed(1)}% on the same days of ${month}`;
  return { mtd: row.mtd, pct: p, text: `Month to date (${mtdText(w.mtd[0], w.mtd[1])}), ${row.label.toLowerCase()} ${row.label.endsWith("s") ? "are" : "is"} ${fmtVal(row.mtd, row.unit)}${change}` };
}

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The same days of last month for a month-to-date ending on `lastDay`: 1–19 Nov → 1–19 Oct (clamped to the month's end). */
export function sameDaysLastMonth(lastDay: string): { start: string; end: string } {
  const [y, m, d] = lastDay.split("-").map(Number) as [number, number, number];
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const days = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  return { start: iso(py, pm, 1), end: iso(py, pm, Math.min(d, days)) };
}

function pct(now: number | null, then: number | null): number | null {
  if (now === null || then === null || !Number.isFinite(now) || !Number.isFinite(then) || then === 0) return null;
  return ((now - then) / Math.abs(then)) * 100;
}

const fmtPct = (p: number | null) => (p === null ? "—" : `${p > 0 ? "+" : p < 0 ? "−" : ""}${Math.abs(p).toFixed(1)}%`);
const fmtVal = (v: number | null, unit: ScorecardRow["unit"]) =>
  v === null ? "—" : unit === "INR" ? compactInr(v) : Math.round(v).toLocaleString("en-IN");

const valueOf = (r: MetricResult | undefined) => (r?.status === "ok" && typeof r.value === "number" ? r.value : null);

/** "1–19 Nov" for a month-to-date window. */
function mtdText(start: string, end: string): string {
  const a = dayText(start, false).split(" ");
  const b = dayText(end, false);
  return start === end ? b : `${a[0]}–${b}`;
}

/**
 * The table: metric name first, then each window with its comparison beside
 * it. Headers carry the dates, so no column mixes two windows.
 */
export function scorecardTable(rows: ScorecardRow[], w: { day: string; dayPrev: string; mtd: [string, string]; lmtd: [string, string] }, pace: number | null): Record<string, string>[] {
  const dayH = dayText(w.day, false);
  const vsDayH = `vs ${dayText(w.dayPrev, false)}`;
  const mtdH = mtdText(w.mtd[0], w.mtd[1]);
  const vsMtdH = `vs ${mtdText(w.lmtd[0], w.lmtd[1])}`;
  const out = rows.map((r) => ({
    Metric: r.label,
    [dayH]: fmtVal(r.day, r.unit),
    [vsDayH]: fmtPct(pct(r.day, r.dayPrev)),
    [mtdH]: fmtVal(r.mtd, r.unit),
    [vsMtdH]: fmtPct(pct(r.mtd, r.lmtd)),
  }));
  if (pace !== null) out.push({ Metric: "Sales vs target pace", [dayH]: "—", [vsDayH]: "—", [mtdH]: `${pace.toFixed(1)}%`, [vsMtdH]: "—" });
  return out;
}

/** The block the answer reads: every figure and comparison, each with its dates. */
export function scorecardBlock(rows: ScorecardRow[], w: { day: string; dayPrev: string; mtd: [string, string]; lmtd: [string, string] }, pace: number | null): string {
  const lines = [
    "BUSINESS SCORECARD — computed in code for this question (the latest data day vs the same weekday a week earlier; month to date vs the same days last month; the target pace). The table under the answer shows it; the answer reads it, it does not repeat it cell by cell.",
    "How to read it: month to date against the same days last month is the headline comparison — the answer opens on it. The latest day against the same weekday a week earlier sits beside it, and the target pace when it is given. Say which way each moved and what drove it (orders or order value).",
  ];
  // 20-Nov-2026 prod: with no target pace the answer went looking for one and wrote a line about it
  if (pace === null) lines.push("No target pace: this brand has no monthly targets set up. Say nothing about targets.");
  for (const r of rows) {
    const day = r.day === null ? "no figure" : `${fmtVal(r.day, r.unit)} on ${dayText(w.day)}${r.dayPrev !== null ? `, ${fmtPct(pct(r.day, r.dayPrev))} vs ${fmtVal(r.dayPrev, r.unit)} on ${dayText(w.dayPrev)}` : ""}`;
    const mtd = r.mtd === null ? "no figure" : `${fmtVal(r.mtd, r.unit)} over ${mtdText(w.mtd[0], w.mtd[1])}${r.lmtd !== null ? `, ${fmtPct(pct(r.mtd, r.lmtd))} vs ${fmtVal(r.lmtd, r.unit)} over ${mtdText(w.lmtd[0], w.lmtd[1])}` : ""}`;
    lines.push(`- ${r.label}: ${day}. Month to date: ${mtd}.`);
  }
  if (pace !== null) lines.push(`- Sales vs target pace, month to date: ${pace.toFixed(1)}% of the pro-rated monthly target (100% = on plan).`);
  return lines.join("\n");
}

const unitOf = (table: string, metric: string): ScorecardRow["unit"] => (metricDef(table, metric)?.unit === "INR" ? "INR" : "count");

/**
 * Run the scorecard: the day, its week-earlier twin, month to date and the
 * target pace first; then the same days of last month, dated from the data's
 * own last day (never the wall clock). Null when the brand's layer has none
 * of the metrics or the day itself has no figure.
 */
export async function buildScorecard(exec?: ExecuteOptions, run: typeof executeMetricCalls = executeMetricCalls): Promise<Scorecard | null> {
  const metrics = SCORECARD_METRICS.filter((m) => metricDef(m.table, m.metric));
  if (!metrics.length) return null;
  const withPace = Boolean(metricDef(SCORECARD_PACE.table, SCORECARD_PACE.metric));
  const first: MetricCall[] = metrics.flatMap((m) => [
    { table: m.table, metric: m.metric, dateRange: { lastNDays: 1 } },
    { table: m.table, metric: m.metric, dateRange: { lastNDays: 1, offsetDays: 7 } },
    { table: m.table, metric: m.metric, dateRange: { mtd: true } },
  ]);
  if (withPace) first.push({ table: SCORECARD_PACE.table, metric: SCORECARD_PACE.metric, dateRange: { mtd: true } });
  const a = await run(first, first.length, exec);
  const day0 = a[0];
  const lastDay = day0?.status === "ok" ? (day0.window?.end ?? null) : null;
  const mtdStart = a[2]?.status === "ok" ? (a[2].window?.start ?? null) : null;
  if (!lastDay || !mtdStart) return null;
  const lm = sameDaysLastMonth(lastDay);
  const second: MetricCall[] = metrics.map((m) => ({ table: m.table, metric: m.metric, dateRange: { start: lm.start, end: lm.end } }));
  const b = await run(second, second.length, exec);
  const rows: ScorecardRow[] = metrics.map((m, i) => ({
    label: m.label,
    unit: unitOf(m.table, m.metric),
    day: valueOf(a[i * 3]),
    dayPrev: valueOf(a[i * 3 + 1]),
    mtd: valueOf(a[i * 3 + 2]),
    lmtd: valueOf(b[i]),
  }));
  const pace = withPace ? valueOf(a[a.length - 1]) : null;
  const dayPrev = a[1]?.status === "ok" ? (a[1].window?.end ?? null) : null;
  const w = {
    day: lastDay,
    dayPrev: dayPrev ?? shiftDays(lastDay, -7),
    mtd: [mtdStart, lastDay] as [string, string],
    lmtd: [lm.start, lm.end] as [string, string],
  };
  const windowLine = `Window: ${dayText(w.day)} against ${dayText(w.dayPrev, false)} (the same weekday a week earlier); ${mtdText(w.mtd[0], w.mtd[1])} against ${mtdText(w.lmtd[0], w.lmtd[1])} (the same days last month).`;
  return { results: [...a, ...b], block: scorecardBlock(rows, w, pace), tableData: scorecardTable(rows, w, pace), windowLine, headline: scorecardHeadline(rows[0], w) };
}

function shiftDays(isoDay: string, n: number): string {
  return new Date(Date.parse(`${isoDay}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
