/**
 * Date windows, one rule, always stated (founder, 5-Oct-2026, after the Munim
 * Ask batch-1 judgement on PilotStore, data to 1 Oct 2026).
 *
 * The rule (the dates themselves are resolved in ONE place, the data
 * service's date_window.py, anchored on the tenant's latest data day):
 *   - "last N days"  = the N days ending on the latest data day (a13 read
 *     1-30 Sep for "the last 30 days" because fact_returns' last row was
 *     30 Sep; the data service now anchors every table on the data day);
 *   - "last N weeks" = N 7-day blocks ending on the latest data day, unless
 *     the question says calendar weeks (a18 grouped Saturday-ending weeks and
 *     ended on a 5-day partial) — rollingWeekCall, a plan rewrite;
 *   - "this month" with fewer than 7 days of data = the last full month, and
 *     the answer says why (f03) — thisMonthCall, a plan rewrite the data
 *     service resolves ({"mtd": true, "minDays": 7});
 *   - every answer that used a window carries one code-built line naming it,
 *     plus the comparison window when there is one (windowLine);
 *   - a total the text states over a time series matches the series (a18
 *     left out a row) — seriesTotalRepair.
 *
 * Pure: calls and results in, text out. No LLM, no I/O.
 */
import type { MetricCall, MetricResult, ResolvedWindow, StepWindow } from "./metric-tool.js";
import { ASK_DEFAULT_COMPARISON } from "./config.js";

// ── plan rewrites ────────────────────────────────────────────────────────────

/** The question asks for calendar weeks (a named start day, ISO weeks, week numbers). */
const CALENDAR_WEEKS =
  /\bcalendar weeks?\b|\biso weeks?\b|\bweek numbers?\b|\bweeks? of the year\b|\bweeks? (?:starting|beginning|ending|that (?:start|end)s?)\b|\b(?:sun|mon|satur)day(?:[- ]to[- ]\w+day|[- ](?:start(?:ing)?|end(?:ing)?)|\s+weeks?)\b/i;

/**
 * "Last N weeks" = N 7-day blocks ending on the latest data day: a call that
 * groups by `week` over a whole number of weeks (lastNDays a multiple of 7,
 * two weeks or more) groups by `week_7d` instead, unless the question asks for
 * calendar weeks. A call that filters on a `week` value keeps it (the value
 * is a Saturday). Unchanged otherwise (the same object).
 */
export function rollingWeekCall(call: MetricCall, question: string): MetricCall {
  const dims = call.dimension ?? [];
  const n = call.dateRange?.lastNDays;
  if (!dims.includes("week") || !n || n % 7 !== 0 || n < 14) return call;
  if (CALENDAR_WEEKS.test(question)) return call;
  if ((call.filters ?? []).some((f) => f.column === "week")) return call;
  if (call.rawSpec?.preAggregate?.groupBy?.includes("week")) return call;
  return { ...call, dimension: dims.map((d) => (d === "week" ? "week_7d" : d)) };
}

const THIS_MONTH = /\bthis month\b|\bcurrent month\b|\bthis month's\b/i;
const MONTH_TO_DATE = /\bmonth[- ]to[- ]date\b|\bmtd\b|\bso far (?:this|in the) month\b/i;
/** "This month" reads the last full month when the current one has fewer than this many days of data. */
export const THIS_MONTH_MIN_DAYS = 7;

/**
 * "This month" when the current month has fewer than THIS_MONTH_MIN_DAYS days
 * of data = the last full month: an mtd call on a question that says "this
 * month" (and not "month to date" / "MTD") carries minDays, which the data
 * service resolves (date_window.mtd_shifted) and echoes as shiftedFromMtd.
 * Unchanged otherwise (the same object).
 */
export function thisMonthCall(call: MetricCall, question: string): MetricCall {
  const dr = call.dateRange;
  if (!dr?.mtd || dr.minDays || !THIS_MONTH.test(question) || MONTH_TO_DATE.test(question)) return call;
  return { ...call, dateRange: { ...dr, minDays: THIS_MONTH_MIN_DAYS } };
}

/** Both rewrites, in order. */
export function windowRuleCall(call: MetricCall, question: string): MetricCall {
  return thisMonthCall(rollingWeekCall(call, question), question);
}

// ── the window line ──────────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const parts = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return { y: y!, m: m!, d: d! };
};

/** "2 Sep 2026"; with `year` false, "2 Sep". */
export function dayText(iso: string, year = true): string {
  const { y, m, d } = parts(iso);
  return `${d} ${MONTHS[m - 1]}${year ? ` ${y}` : ""}`;
}

/** "2 Sep – 1 Oct 2026", "18 – 24 Sep 2026", "1 Oct 2026", "28 Dec 2025 – 3 Jan 2026". */
export function rangeText(start: string, end: string): string {
  if (start === end) return dayText(end);
  const a = parts(start);
  const b = parts(end);
  if (a.y !== b.y) return `${dayText(start)} – ${dayText(end)}`;
  if (a.m !== b.m) return `${dayText(start, false)} – ${dayText(end)}`;
  return `${a.d} – ${dayText(end)}`;
}

const isMonthStart = (iso: string) => parts(iso).d === 1;
const isMonthEnd = (iso: string) => {
  const { y, m, d } = parts(iso);
  return d === new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const monthName = (iso: string) => `${MONTH_NAMES[parts(iso).m - 1]} ${parts(iso).y}`;
const wholeMonth = (w: Span) => isMonthStart(w.start) && isMonthEnd(w.end) && w.start.slice(0, 7) === w.end.slice(0, 7);

interface Span {
  start: string;
  end: string;
  /** Why this reading, in words ("30 days ending on the latest data day"). */
  why?: string;
  shifted?: ResolvedWindow["shiftedFromMtd"];
}

const days = (w: Span) => Math.round((Date.parse(w.end) - Date.parse(w.start)) / 86_400_000) + 1;

/** What the call's dateRange says about its window, in words; undefined when it says nothing worth adding. */
function whyOf(call: MetricCall, w: Span): string | undefined {
  const dr = call.dateRange;
  if (w.shifted) {
    const cur = `${MONTH_NAMES[Number(w.shifted.month.slice(5, 7)) - 1]}`;
    return `${monthName(w.start)}, the last full month: ${cur} has ${w.shifted.days} day${w.shifted.days === 1 ? "" : "s"} of data`;
  }
  if (!dr) return undefined;
  const shifted = (dr.offsetDays ?? 0) + (dr.offsetPeriods ?? 0) > 0 || (dr.offsetMonths ?? 0) > 0;
  if (shifted) return undefined;
  if (dr.lastNDays) {
    if (dr.lastNDays === 1) return "the latest data day";
    if ((call.dimension ?? []).includes("week_7d") && dr.lastNDays % 7 === 0) return `${dr.lastNDays / 7} weeks of 7 days ending on the latest data day`;
    return `${dr.lastNDays} days ending on the latest data day`;
  }
  if (dr.mtd) return "month to date";
  if (dr.calendarMonths) return dr.calendarMonths === 1 ? `${monthName(w.start)}, the last full month` : `the last ${dr.calendarMonths} full months`;
  return undefined;
}

/** Every window an executed result ran over (a custom formula's steps each), in result order. */
function spansOf(r: Pick<MetricResult, "call" | "status" | "window" | "compareWindow" | "stepWindows">): { own: Span[]; compare: Span[] } {
  if (r.status !== "ok") return { own: [], compare: [] };
  const own: Span[] = [];
  const compare: Span[] = [];
  const steps: StepWindow[] = r.stepWindows ?? [];
  if (steps.length > 1) {
    for (const s of steps) own.push({ start: s.start, end: s.end, ...(s.shiftedFromMtd ? { shifted: s.shiftedFromMtd } : {}) });
  } else if (r.window?.start && r.window.end) {
    const span: Span = { start: r.window.start, end: r.window.end, ...(r.window.shiftedFromMtd ? { shifted: r.window.shiftedFromMtd } : {}) };
    own.push({ ...span, why: whyOf(r.call, span) });
  }
  if (r.compareWindow?.start && r.compareWindow.end) compare.push({ start: r.compareWindow.start, end: r.compareWindow.end });
  return { own, compare };
}

const key = (w: Span) => `${w.start}|${w.end}`;
const covers = (a: Span, b: Span) => a.start <= b.start && a.end >= b.end && key(a) !== key(b);

export interface WindowLineContext {
  question: string;
  /** The tenant's latest data day (freshness lastDay), when known. */
  edge?: string | null;
}

/**
 * The one line every answer that used a window carries: "Window: 2 Sep – 1 Oct
 * 2026 (30 days ending on the latest data day)." plus ", compared with 18 – 24
 * Sep 2026" when another window ran beside it. "This month" read as the last
 * full month says why ("October has 1 day of data, so this compares September
 * with August"). Null when nothing ran over a window, or the line is already
 * in the answer.
 */
export function windowLine(gathered: Pick<MetricResult, "call" | "status" | "window" | "compareWindow" | "stepWindows" | "value" | "series">[], ctx: WindowLineContext, answer = ""): string | null {
  const all: Span[] = [];
  const cmp: Span[] = [];
  for (const r of gathered) {
    const { own, compare } = spansOf(r);
    all.push(...own);
    cmp.push(...compare);
  }
  if (!all.length) return null;
  const stated = statedWindow(answer, ctx.edge ?? null);
  // batch-4 j8: the line is the window of the call behind the headline — a headline figure from a call with
  // no window (all history) never gets another call's 30 days as its window
  const headline = headlineResult(gathered, answer);
  if (headline && !spansOf(headline).own.length) {
    // round 6 (s4): a call that HAS a date range whose window the data service did not echo is not all
    // history — the window is the one another call with the same date range ran over
    const twin = windowedCall(headline.call) ? gathered.find((r) => r !== headline && sameDateRange(r.call, headline.call) && spansOf(r).own.length) : undefined;
    if (!twin) {
      const allLine = `Window: all history${ctx.edge ? `, to ${dayText(ctx.edge)}` : ""}.`;
      // round 6 (s5): the answer states a window another executed call ran over ("the trailing 30 days"):
      // that window, and the rest said to be all history
      const match = stated && !("allHistory" in stated) && !windowedCall(headline.call) ? matchingSpan(gathered, stated) : null;
      if (match) {
        const why = match.why ?? (stated && "lastNDays" in stated ? `${stated.lastNDays} days ending on the latest data day` : undefined);
        const head = `Window: ${rangeText(match.start, match.end)}${why ? ` (${why})` : ""}`;
        if (answer.includes(head)) return null;
        return `${head}; the other figures cover all history${ctx.edge ? `, to ${dayText(ctx.edge)}` : ""}.`;
      }
      return answer.includes("Window: all history") ? null : allLine;
    }
  }
  // one span per window; the first reading of a window keeps its words
  const uniq = new Map<string, Span>();
  for (const w of [...all, ...cmp]) {
    const had = uniq.get(key(w));
    if (!had || (!had.why && w.why)) uniq.set(key(w), { ...had, ...w, why: w.why ?? had?.why });
    // batch-2: an mtd call read as the last full month keeps its shift even when a calendarMonths
    // call over the same month came first — the line must still say why
    const now = uniq.get(key(w))!;
    const shifted = w.shifted ?? had?.shifted;
    if (!now.shifted && shifted) uniq.set(key(w), { ...now, shifted });
  }
  // a window that only spans two others (a formula's "both months" step) adds nothing
  let spans = [...uniq.values()];
  spans = spans.filter((w) => !spans.filter((o) => covers(w, o)).length || spans.filter((o) => covers(w, o)).length < 2);
  // the primary window: the latest-ending, longest of them; the rest are comparisons
  spans.sort((a, b) => (a.end === b.end ? days(b) - days(a) : a.end < b.end ? 1 : -1));
  let primary = spans[0]!;
  let others = spans.slice(1).filter((w) => w.end < primary.start || w.start > primary.end);
  const edge = ctx.edge ?? null;
  // "this month" answered with the last full month (the planner or the composer chose it): say why
  const thisMonth = THIS_MONTH.test(ctx.question) && !MONTH_TO_DATE.test(ctx.question);
  // batch-2 f03: a formula over two or more whole months ("calendarMonths: 2", Sep vs Aug by a
  // month filter) on a "this month" question is the last full month compared with the one before
  if (thisMonth && edge && !primary.shifted && isMonthStart(primary.start) && isMonthEnd(primary.end) && primary.start.slice(0, 7) < primary.end.slice(0, 7) && edge.slice(0, 7) > primary.end.slice(0, 7)) {
    const whole = primary;
    const lastStart = `${whole.end.slice(0, 8)}01`;
    const prevEnd = new Date(Date.parse(lastStart) - 86_400_000).toISOString().slice(0, 10);
    primary = { start: lastStart, end: whole.end };
    others = [{ start: `${prevEnd.slice(0, 8)}01`, end: prevEnd }, ...others.filter((w) => w.end < whole.start || w.start > whole.end)];
  }
  let why = primary.why;
  if (thisMonth && wholeMonth(primary) && edge && edge.slice(0, 7) > primary.end.slice(0, 7) && !primary.shifted) {
    const d = parts(edge).d;
    const prev = others.find((o) => wholeMonth(o));
    why = `${MONTH_NAMES[parts(edge).m - 1]} has ${d} day${d === 1 ? "" : "s"} of data, so this ${prev ? `compares ${MONTH_NAMES[parts(primary.start).m - 1]} with ${MONTH_NAMES[parts(prev.start).m - 1]}` : `reads ${monthName(primary.start)}, the last full month`}`;
  } else if (primary.shifted) {
    const prev = others.find((o) => wholeMonth(o));
    const d = primary.shifted.days;
    why = `${MONTH_NAMES[Number(primary.shifted.month.slice(5, 7)) - 1]} has ${d} day${d === 1 ? "" : "s"} of data, so this ${prev ? `compares ${MONTH_NAMES[parts(primary.start).m - 1]} with ${MONTH_NAMES[parts(prev.start).m - 1]}` : `reads ${monthName(primary.start)}, the last full month`}`;
  }
  let head = `Window: ${rangeText(primary.start, primary.end)}${why ? ` (${why})` : ""}`;
  // round 6 (s4, s7): the window the answer states, when it differs from the call's — an executed
  // window it names is the primary; days inside a daily series' window are what the answer reads
  // Retest-b9 s1: a window the answer names that is the COMPARISON ("down from 716 in the previous week
  // (18–24 Sep)") is never the head — the line read "Window: 18 – 24 Sep, compared with 18 – 24 Sep".
  if (stated && "start" in stated && key(stated) !== key(primary) && !others.some((o) => key(o) === key(stated))) {
    const named = spans.find((w) => key(w) === key(stated));
    if (named) head = `Window: ${rangeText(named.start, named.end)}${named.why ? ` (${named.why})` : ""}`;
    else if (stated.start >= primary.start && stated.end <= primary.end && dailyOver(gathered, primary)) {
      head = `Window: ${rangeText(stated.start, stated.end)} (the days the answer reads, from daily rows for ${rangeText(primary.start, primary.end)})`;
    }
  }
  if (ASK_DEFAULT_COMPARISON) {
    // 9-Oct regression check (f08, a12, p1, s4): the default comparison's twins never take the head from the
    // window the answer reads, and "compared with" names only a comparison window whose figure the prose states
    const twinKeys = new Set(gathered.filter((r) => r.status === "ok" && shiftedCall(r.call) && r.window?.start && r.window.end).map((r) => `${r.window!.start}|${r.window!.end}`));
    const cmpKeys = new Set(cmp.map(key));
    let headSpan = primary;
    if (stated && "start" in stated && key(stated) !== key(primary) && !twinKeys.has(key(stated))) {
      const named = spans.find((w) => key(w) === key(stated));
      if (named) {
        headSpan = named;
        head = `Window: ${rangeText(named.start, named.end)}${named.why ? ` (${named.why})` : ""}`;
      }
    } else if (twinKeys.has(key(primary))) {
      const own = spans.find((w) => !twinKeys.has(key(w)));
      if (own) {
        headSpan = own;
        head = `Window: ${rangeText(own.start, own.end)}${own.why ? ` (${own.why})` : ""}`;
      }
    }
    const prose = answer.split(/\n{2,}/).filter((p) => p.trim() && !CODE_PARA.test(p.trim())).join(" ");
    others = spans.filter(
      (w) => (twinKeys.has(key(w)) || cmpKeys.has(key(w))) && (w.end < headSpan.start || w.start > headSpan.end) && (cmpKeys.has(key(w)) || statesFigureOf(gathered, w, prose)),
    );
  }
  const compared = others.length ? `, compared with ${others.map((o) => rangeText(o.start, o.end)).join(" and ")}` : "";
  const line = `${head}${compared}.`;
  if (answer.includes(line) || answer.includes(head)) return null;
  return line;
}

const shiftedCall = (c: MetricCall) => !!c.dateRange && (!!c.dateRange.offsetDays || !!c.dateRange.offsetPeriods || !!c.dateRange.offsetMonths);

/** The figures in owner prose, with K / L / Cr read as thousands, lakhs and crores. */
export function proseFigures(text: string): number[] {
  const scale: Record<string, number> = { k: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, cr: 1e7, crore: 1e7 };
  return [...text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?(k|l|lakhs?|cr|crore)?(?![a-z])/gi)].map((m) => Number(m[1]!.replace(/,/g, "")) * (scale[(m[2] ?? "").toLowerCase()] ?? 1)).filter(Number.isFinite);
}

/** True when the prose states a figure of the comparison window: its own result's value or rows, or a same-units figure computed against it. */
function statesFigureOf(gathered: Parameters<typeof windowLine>[0], w: Span, prose: string): boolean {
  const figs: number[] = [];
  for (const r of gathered as (Parameters<typeof windowLine>[0][number] & Partial<Pick<MetricResult, "sameUnits">>)[]) {
    if (r.status !== "ok") continue;
    if (r.window?.start === w.start && r.window.end === w.end) figs.push(...figuresOf(r));
    const c = r.sameUnits;
    if (c?.otherWindow?.start === w.start && c.otherWindow.end === w.end) {
      for (const x of [c.other, c.change, c.changePct]) if (typeof x === "number" && Number.isFinite(x)) figs.push(Math.abs(x));
      for (const row of r.series ?? []) for (const k of c.rowColumns ?? []) if (/^prior/.test(k) && typeof row[k] === "number") figs.push(row[k] as number);
    }
  }
  const stated = proseFigures(prose).filter((n) => n > 0);
  return figs.some((f) => f !== 0 && stated.some((n) => Math.abs(n - Math.abs(f)) <= Math.max(0.051, Math.abs(f) * 0.012)));
}

// ── round 6: the window the answer states ───────────────────────────────────

export type StatedWindow = { start: string; end: string } | { lastNDays: number } | { allHistory: true };

const MONTH_RE = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
const DAY_RE = "(\\d{1,2})(?:st|nd|rd|th)?";
const SEP_RE = "\\s*(?:–|—|-|to|until|through)\\s*";
/** "2 Sep – 1 Oct 2026", "19 Aug to 25 Aug 2026", "25 September to 1 October 2026". */
const TWO_MONTH_RANGE = new RegExp(`\\b${DAY_RE}\\s+${MONTH_RE}(?:\\s+(\\d{4}))?${SEP_RE}${DAY_RE}\\s+${MONTH_RE},?(?:\\s+(\\d{4}))?`, "i");
/** "19–25 August 2026", "18 – 24 Sep 2026". */
const ONE_MONTH_RANGE = new RegExp(`\\b${DAY_RE}${SEP_RE}${DAY_RE}\\s+${MONTH_RE},?(?:\\s+(\\d{4}))?`, "i");
const LAST_N_DAYS = /\b(?:last|past|trailing|previous)\s+(\d{1,3})\s+days?\b/i;
const ALL_HISTORY = /\ball (?:order |sales |of (?:the |our )?)?history\b|\ball[- ]time\b/i;

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const monthNo = (s: string) => MONTHS.findIndex((m) => m.toLowerCase() === s.slice(0, 3).toLowerCase()) + 1;

/**
 * The window the answer's first sentence states: a date range, "the last N
 * days", or all history; null when it states none. A year left out is the
 * other end's, else the latest data day's.
 */
export function statedWindow(answer: string, edge: string | null): StatedWindow | null {
  const prose = answer.split(/\n{2,}/).find((p) => p.trim() && !CODE_PARA.test(p.trim())) ?? "";
  const first = prose.split(/(?<=[.!?])\s+(?=[A-Z"'(₹\d•])/)[0] ?? "";
  const fallbackYear = edge ? parts(edge).y : null;
  let m = TWO_MONTH_RANGE.exec(first);
  if (m) {
    const y2 = Number(m[6] ?? m[3] ?? fallbackYear);
    const m1 = monthNo(m[2]!);
    const m2 = monthNo(m[5]!);
    if (y2 && m1 && m2) {
      const y1 = m[3] ? Number(m[3]) : m1 > m2 ? y2 - 1 : y2;
      return { start: iso(y1, m1, Number(m[1])), end: iso(y2, m2, Number(m[4])) };
    }
  }
  m = ONE_MONTH_RANGE.exec(first);
  if (m) {
    const y = Number(m[4] ?? fallbackYear);
    const mo = monthNo(m[3]!);
    if (y && mo && Number(m[1]) <= Number(m[2])) return { start: iso(y, mo, Number(m[1])), end: iso(y, mo, Number(m[2])) };
  }
  const n = LAST_N_DAYS.exec(first);
  if (n) return { lastNDays: Number(n[1]) };
  if (ALL_HISTORY.test(first)) return { allHistory: true };
  return null;
}

type DatedCall = Pick<MetricResult, "call">["call"];

/** Every date range a call carries: its own, or its custom formula's steps'. */
function dateRangesOf(call: DatedCall): unknown[] {
  const own = call.dateRange && Object.keys(call.dateRange).length ? [call.dateRange] : [];
  const steps = ((call.derived as { query?: { steps?: { dateRange?: unknown }[] } } | undefined)?.query?.steps ?? []).map((s) => s.dateRange).filter((d) => d && typeof d === "object" && Object.keys(d as object).length);
  return [...own, ...steps];
}
const windowedCall = (call: DatedCall) => dateRangesOf(call).length > 0;
const sameDateRange = (a: DatedCall, b: DatedCall) => {
  const x = dateRangesOf(a);
  const y = dateRangesOf(b);
  return x.length === 1 && y.length === 1 && JSON.stringify(x[0]) === JSON.stringify(y[0]);
};

/** The executed span the stated window names: the same dates, or a call over the same last N days. */
function matchingSpan(gathered: Parameters<typeof windowLine>[0], stated: StatedWindow): Span | null {
  for (const r of gathered) {
    for (const w of spansOf(r).own) {
      if ("start" in stated && key(w) === key(stated)) return w;
      if ("lastNDays" in stated && dateRangesOf(r.call).some((d) => (d as { lastNDays?: number }).lastNDays === stated.lastNDays)) return w;
    }
  }
  return null;
}

/** A result grouped by day ran over this span, so any days inside it can be read from its rows. */
function dailyOver(gathered: Parameters<typeof windowLine>[0], span: Span): boolean {
  return gathered.some((r) => r.status === "ok" && (r.call.dimension ?? []).some((d) => /^(?:date|day)$/i.test(d)) && spansOf(r).own.some((w) => key(w) === key(span)));
}

/** The numbers a sentence states ("2,298.00" → 2298; "₹4.15L" → 4.15). */
const sentenceNumbers = (text: string): number[] => [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ""))).filter(Number.isFinite);

/** Every figure a result holds: its value, and each number on its rows (a time axis left out). */
function figuresOf(r: Pick<MetricResult, "value" | "series">): number[] {
  const out: number[] = [];
  if (typeof r.value === "number" && Number.isFinite(r.value)) out.push(r.value);
  for (const row of r.series ?? []) for (const [k, v] of Object.entries(row)) if (!k.startsWith("_") && !/(^|_)(date|day|hour|week|month|year)$/.test(k) && typeof v === "number" && Number.isFinite(v)) out.push(v);
  return out;
}

const CODE_PARA = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;

/**
 * The executed result behind the answer's headline: the first result (in call
 * order) with a figure of 2 or more the first sentence of the prose states
 * exactly (a count, or a value to two decimals). Null when the first sentence
 * states none.
 */
export function headlineResult<T extends Pick<MetricResult, "call" | "status" | "value" | "series">>(gathered: T[], answer: string): T | null {
  const prose = answer.split(/\n{2,}/).find((p) => p.trim() && !CODE_PARA.test(p.trim())) ?? "";
  const first = prose.split(/(?<=[.!?])\s+(?=[A-Z"'(₹\d•])/)[0] ?? "";
  const nums = sentenceNumbers(first).filter((n) => n >= 2);
  if (!nums.length) return null;
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    const figs = figuresOf(r);
    if (nums.some((n) => figs.some((f) => (Number.isInteger(f) ? f === n : Math.abs(f - n) < 0.005)))) return r;
  }
  return null;
}

// ── a stated total matches the series ────────────────────────────────────────

const TIME_KEY = /(^|_)(date|day|week|week_7d|month|period)(_|$)|^week_ending$/;
const TOTAL_CLAUSE = /\b(?:total(?:led)?|combined|altogether|in all|overall|sum(?:med)?)\b[^.;]*?(₹\s?\d[\d,]*(?:\.\d+)?\s?(?:L|lakh|K|k|Cr|crore)?)(?![\w])/gi;

function parseRupees(text: string): { value: number; unit: "L" | "K" | "Cr" | ""; decimals: number } | null {
  const m = /₹\s?(\d[\d,]*(?:\.(\d+))?)\s?(L|lakh|K|k|Cr|crore)?/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ""));
  const u = (m[3] ?? "").toLowerCase();
  const unit = u === "l" || u === "lakh" ? "L" : u === "k" ? "K" : u === "cr" || u === "crore" ? "Cr" : "";
  const mult = unit === "L" ? 1e5 : unit === "K" ? 1e3 : unit === "Cr" ? 1e7 : 1;
  return { value: n * mult, unit, decimals: m[2]?.length ?? 0 };
}

function formatLike(value: number, like: { unit: "L" | "K" | "Cr" | ""; decimals: number }): string {
  const mult = like.unit === "L" ? 1e5 : like.unit === "K" ? 1e3 : like.unit === "Cr" ? 1e7 : 1;
  const x = value / mult;
  const s = like.unit ? x.toFixed(like.decimals) : Math.round(value).toLocaleString("en-IN", { maximumFractionDigits: like.decimals });
  return `₹${s}${like.unit}`;
}

/**
 * A total the answer states over a ONE-dimension time series must be the
 * series' total (a18: "Total net sales across these 4 weeks reached ₹13.15L"
 * left out the table's fifth row, ₹67.1K; the five rows add up to ₹13.82L).
 * The stated figure is replaced in place by the series' total, in the same
 * unit and precision. Unchanged when no such series ran, the series is not a
 * sum (a rate or an average), or the stated total already matches at its own
 * precision.
 */
export function seriesTotalRepair(answer: string, gathered: Pick<MetricResult, "call" | "status" | "series">[], additive: (r: Pick<MetricResult, "call" | "status" | "series">) => boolean): { answer: string; fixed: string[] } {
  const series = gathered.filter((r) => {
    if (r.status !== "ok" || !r.series?.length || r.series.length < 2) return false;
    const dims = r.call.dimension ?? [];
    return dims.length === 1 && TIME_KEY.test(dims[0]!) && r.series.every((row) => typeof row["value"] === "number") && additive(r);
  });
  if (series.length !== 1) return { answer, fixed: [] };
  const total = series[0]!.series!.reduce((a, row) => a + (row["value"] as number), 0);
  const fixed: string[] = [];
  const out = answer.replace(TOTAL_CLAUSE, (clause, fig: string) => {
    const stated = parseRupees(fig);
    if (!stated) return clause;
    const step = (stated.unit === "L" ? 1e5 : stated.unit === "K" ? 1e3 : stated.unit === "Cr" ? 1e7 : 1) / 10 ** stated.decimals;
    if (Math.abs(stated.value - total) <= step / 2 + 1e-6) return clause;
    // only a figure the series could be meant to total (within a third of it), never another clause's number
    if (Math.abs(stated.value - total) > total / 3) return clause;
    const right = formatLike(total, stated);
    fixed.push(`${fig.trim()} → ${right}`);
    return clause.replace(fig, right);
  });
  return { answer: out, fixed };
}

// ── batch-3: "this month" shifted, said first and named ──────────────────────

export interface WindowShift {
  /** The month the question meant ("October"), and its days of data. */
  current: string;
  days: number;
  /** The month the answer reads ("September"), and the one it compares with ("August"), if any. */
  month: string;
  prev: string | null;
}

const SHIFT_REASON = /\((January|February|March|April|May|June|July|August|September|October|November|December) has (\d+) days? of data, so this (?:compares (\w+) with (\w+)|reads (\w+) \d{4}, the last full month)\)/;

/** The "this month" shift the window line states for this turn, or null when the window was not shifted. */
export function windowShift(gathered: Parameters<typeof windowLine>[0], ctx: WindowLineContext): WindowShift | null {
  const line = windowLine(gathered, ctx, "");
  const m = line ? SHIFT_REASON.exec(line) : null;
  if (!m) return null;
  return { current: m[1]!, days: Number(m[2]), month: m[3] ?? m[5]!, prev: m[4] ?? null };
}

/** The shift in one sentence: "October has 1 day of data, so this compares September with August." */
export function shiftSentence(s: WindowShift): string {
  const d = `${s.days} day${s.days === 1 ? "" : "s"}`;
  return s.prev ? `${s.current} has ${d} of data, so this compares ${s.month} with ${s.prev}.` : `${s.current} has ${d} of data, so this reads ${s.month}, the last full month.`;
}

const CODE_LINE = /^(?:Data note:|_?Data as of|Window:|Convention:|Counted as:|Definition:|Returns:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;
const NOUN_AFTER = String.raw`(?=\s+(?:net|gross|sales|units?|revenue|orders?|figures?|totals?|numbers?|volume|value|customers?|share|change|growth|discounts?)\b)`;

/** "this month" / "last month" in the owner's words → the month names the answer actually reads. */
function nameMonths(text: string, s: WindowShift): string {
  const cap = (orig: string, rep: string) => (/^[A-Z]/.test(orig) ? rep.charAt(0).toUpperCase() + rep.slice(1) : rep);
  const swap = (t: string, which: "this" | "last", name: string) =>
    t
      .replace(new RegExp(String.raw`\b${which} month's\b`, "gi"), `${name}'s`)
      .replace(new RegExp(String.raw`\b(in|for|during|of|from|over|across|than|vs\.?|versus|with) (?:the )?${which} month\b`, "gi"), (_m, p: string) => `${p} ${name}`)
      .replace(new RegExp(String.raw`\b${which} month\b${NOUN_AFTER}`, "gi"), name)
      .replace(new RegExp(String.raw`\b${which} month\b`, "gi"), (m) => cap(m, `in ${name}`));
  let out = swap(text, "this", s.month).replace(/\bthe current month\b/gi, s.month);
  if (s.prev) out = swap(out, "last", s.prev).replace(/\b(?:the )?previous month\b/gi, s.prev);
  return out;
}

/**
 * Batch-3 (a17; f03 in batch 2): "this month" answered with the last full month says so FIRST —
 * "October has 1 day of data, so this compares September with August." leads the answer — and the
 * owner's words and the table's headers name the months ("DIY kit sold the most in September",
 * "September Net Sales (₹)"), never "this month" for September. The window line still closes the
 * answer with the dates. Mutates `result`; returns true when it changed anything.
 */
export function statedShiftRepair(result: { answer: string; tableData?: Record<string, unknown>[] | null; blocks?: unknown[] | null }, s: WindowShift | null): boolean {
  if (!s) return false;
  const before = JSON.stringify([result.answer, result.tableData]);
  const paras = result.answer.split(/\n{2,}/);
  const named = paras.map((p) => (CODE_LINE.test(p.trim()) ? p : nameMonths(p, s)));
  const prose = named.filter((p) => !CODE_LINE.test(p.trim())).join(" ");
  const said = new RegExp(String.raw`\b${s.current} has \d+ days? of data\b`).test(prose);
  if (!said) {
    const at = named.findIndex((p) => !CODE_LINE.test(p.trim()));
    if (at >= 0) named[at] = `${shiftSentence(s)} ${named[at]!.trim()}`;
    else named.unshift(shiftSentence(s));
  }
  result.answer = named.join("\n\n");
  // a change ranking's "Value" / "Prior" columns are the two months (f03's built table)
  const paired = (row: Record<string, unknown>) => Object.keys(row).some((k) => /^Change\b/.test(k)) && Object.keys(row).some((k) => /^Prior\b/.test(k));
  const header = (k: string, row: Record<string, unknown>) => {
    if (s.prev && paired(row)) {
      if (/^Value\b/.test(k)) return k.replace(/^Value/, s.month);
      if (/^Prior\b/.test(k)) return k.replace(/^Prior/, s.prev);
    }
    return nameMonths(k, s).replace(/^In /, "");
  };
  const rename = (rows: Record<string, unknown>[]) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [header(k, row), v])));
  if (Array.isArray(result.tableData)) {
    const old = JSON.stringify(result.tableData);
    result.tableData = rename(result.tableData);
    if (Array.isArray(result.blocks)) {
      result.blocks = result.blocks.map((b) => {
        const blk = b as { kind?: string; rows?: Record<string, unknown>[] };
        return blk.kind === "table" && Array.isArray(blk.rows) && JSON.stringify(blk.rows) === old ? { ...blk, rows: result.tableData } : b;
      });
    }
  }
  return JSON.stringify([result.answer, result.tableData]) !== before;
}
