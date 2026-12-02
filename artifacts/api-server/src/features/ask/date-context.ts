/**
 * Dates in the Ask prompts, and the window-year guard (founder, 6-Oct-2026).
 *
 * Live eval s7 on PilotStore (data to 1 Oct 2026): "daily net sales during our
 * peak week in August" was composed as August 2024. No prompt layer that
 * plans or writes an answer said what today is or how far the data reaches,
 * so a month with no year was the model's guess. Founder: "The context layer
 * should always have the updated current date using a formula in IST."
 *
 * Two parts, one module:
 *
 *  1. `askDates()` — today in IST (Intl, Asia/Kolkata, at request time) and
 *     the brand's latest complete data day (/data/version businessDate, the
 *     same day date_window.anchor_day anchors every relative window on —
 *     named-day.ts latestDataDay). `datesLine()` turns them into ONE line
 *     that rides in the per-question, uncached part of the planner, composer,
 *     agent and answer prompts; the static prefixes stay byte-identical so
 *     prefix caching still applies. The demo (legacy, no brand folder) plays
 *     its fixed data day back as "today", as the boards do (LEGACY_NOW_HOUR):
 *     the demo stays deterministic whatever the wall clock says.
 *
 *  2. `guardWindowYears()` — the code rule behind the prompt line. A planned
 *     explicit window ({start, end}, top-level or on a derived step) that
 *     lies entirely AFTER the latest data day, or ends more than
 *     STALE_MONTHS before it, while the question names no year, is moved by
 *     whole years to the most recent matching period on or before the data
 *     day. Structural, not phrase-matching: it reads the window's dates, the
 *     data day and whether the question says a year at all. Applied where
 *     every engine's calls are resolved (metric-tool executeMetricCalls,
 *     when the caller passes the question), and recorded as a "Read as:"
 *     line on the result.
 */
import { getBrand } from "../../lib/brand-profile.js";
import { latestDataDay } from "./named-day.js";
import type { MetricCall } from "./metric-tool.js";

const IST = "Asia/Kolkata";
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The calendar day in India for an instant (default now), as YYYY-MM-DD. */
export function istToday(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** "Tue 6 Oct 2026" for an ISO day. */
export function dayLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export interface AskDates {
  /** Today in IST (YYYY-MM-DD); for the demo, its fixed data day. */
  todayIst: string;
  /** The latest complete data day (businessDate), or null when it cannot be read. */
  latestDataDay: string | null;
  /** True for the demo / legacy workspace, whose clock is its data day. */
  fixedClock: boolean;
}

/** The one DATES line the per-question part of each prompt carries. */
export function datesLine(d: AskDates): string {
  const today = d.fixedClock
    ? `today is ${dayLabel(d.todayIst)} (this sample workspace's clock is fixed at its latest data day)`
    : `today is ${dayLabel(d.todayIst)} (IST)`;
  if (!d.latestDataDay) {
    return `DATES: ${today}. Resolve "this/last week/month", "yesterday" and a month with no year against the most recent data on record, never a past year you assume.`;
  }
  return (
    `DATES: ${today}. The latest complete data day is ${dayLabel(d.latestDataDay)}. ` +
    `Resolve "this/last week/month", "yesterday" and a named month or day against the latest data day, ` +
    `and a month or day with no year against the most recent one on or before it (never an earlier year).`
  );
}

/**
 * Today in IST and the latest data day, read at request time. The data day
 * comes from latestDataDay() (cached five minutes per brand). Never throws.
 */
export async function askDates(now: Date = new Date()): Promise<AskDates> {
  let latest: string | null = null;
  try {
    latest = (await latestDataDay()) ?? null;
  } catch {
    latest = null;
  }
  let demo = false;
  try {
    demo = getBrand() === null;
  } catch {
    demo = false;
  }
  if (demo && latest) return { todayIst: latest, latestDataDay: latest, fixedClock: true };
  return { todayIst: istToday(now), latestDataDay: latest, fixedClock: false };
}

/** The latest data day for the guard; null when it cannot be read. Never throws. */
export async function guardEdge(): Promise<string | null> {
  try {
    return (await latestDataDay()) ?? null;
  } catch {
    return null;
  }
}

/** askDates() rendered as the DATES line. */
export async function askDatesLine(now: Date = new Date()): Promise<string> {
  return datesLine(await askDates(now));
}

// ── the window-year guard ────────────────────────────────────────────────────

/** A window ending more than this many months before the data day is a stale year. */
export const STALE_MONTHS = 13;

/** The question says a year: "2024", "FY25", "last year", "year on year", "YoY". Then the guard stands aside. */
export function questionNamesYear(question: string): boolean {
  return /\b(?:19|20)\d{2}\b|\bfy\s?'?\d{2}\b|\byears?\b|\byoy\b/i.test(question);
}

const daysInMonth = (y: number, m0: number) => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();

/** `iso` moved k whole years; a month end stays a month end, 29 Feb becomes 28 Feb. */
export function addYears(iso: string, k: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const ny = y + k;
  const wasEnd = d === daysInMonth(y, m - 1);
  const nd = wasEnd ? daysInMonth(ny, m - 1) : Math.min(d, daysInMonth(ny, m - 1));
  return `${ny}-${String(m).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}

function minusMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) - n;
  const ny = Math.floor(total / 12);
  const nm0 = total % 12;
  return `${ny}-${String(nm0 + 1).padStart(2, "0")}-${String(Math.min(d, daysInMonth(ny, nm0))).padStart(2, "0")}`;
}

type Win = { start: string; end: string };

function explicitWindow(dr: unknown): Win | null {
  if (!dr || typeof dr !== "object") return null;
  const r = dr as Record<string, unknown>;
  if (typeof r["start"] !== "string" || typeof r["end"] !== "string") return null;
  if (!ISO.test(r["start"]) || !ISO.test(r["end"]) || r["start"] > r["end"]) return null;
  return { start: r["start"], end: r["end"] };
}

/** Every explicit window on a call: its own dateRange, and each derived step's. */
function windowsOf(call: MetricCall): Win[] {
  const out: Win[] = [];
  const own = explicitWindow(call.dateRange);
  if (own) out.push(own);
  for (const s of call.derived?.query?.steps ?? []) {
    const w = explicitWindow(s.dateRange);
    if (w) out.push(w);
  }
  return out;
}

/** A forecast reads days after the data day by design — its windows are never moved. */
function isForecast(call: MetricCall): boolean {
  const names = [call.metric, call.table, call.rawSpec?.column, call.rawSpec?.table].filter((x): x is string => typeof x === "string");
  return names.some((n) => /forecast/i.test(n));
}

/** A window starting this few days after the data day is today and the unsynced days: never moved by a year. */
export const UNSYNCED_DAYS = 7;

function daysAfter(edge: string, day: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${edge}T00:00:00Z`)) / 86_400_000);
}

/**
 * Whole years to move a window so it is the most recent matching period on or before `edge`; 0 = leave it.
 * `today` (IST, default the wall clock) bounds the days not synced yet.
 */
export function yearShift(w: Win, edge: string, today: string = istToday()): number {
  const future = w.start > edge;
  const stale = w.end < minusMonths(edge, STALE_MONTHS);
  if (!future && !stale) return 0;
  // Between the data day and today are the days not synced yet, not a wrong year (20-Nov-2026,
  // prod: "how is the business doing today" read 20 Nov 2026 as 20 Nov 2025 and quoted last year).
  // A few days past the data day count too, for a clock a little behind the data's timezone.
  if (future && (w.start <= today || daysAfter(edge, w.start) <= UNSYNCED_DAYS)) return 0;
  let k = Number(edge.slice(0, 4)) - Number(w.start.slice(0, 4));
  if (addYears(w.start, k) > edge) k -= 1;
  return k;
}

function shiftWindow(dr: Record<string, unknown>, k: number): Record<string, unknown> {
  return { ...dr, start: addYears(String(dr["start"]), k), end: addYears(String(dr["end"]), k) };
}

function windowText(w: Win): string {
  const a = new Date(`${w.start}T00:00:00Z`);
  const b = new Date(`${w.end}T00:00:00Z`);
  const wholeMonth = a.getUTCDate() === 1 && b.getUTCDate() === daysInMonth(b.getUTCFullYear(), b.getUTCMonth()) && w.start.slice(0, 7) === w.end.slice(0, 7);
  if (wholeMonth) return `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][a.getUTCMonth()]} ${a.getUTCFullYear()}`;
  const day = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return w.start === w.end ? day(a) : `${day(a)} – ${day(b)}`;
}

export interface YearGuardOutcome {
  calls: MetricCall[];
  /** Per call index, the "Read as:" line for a call whose window was moved. */
  notes: Map<number, string>;
}

/**
 * Move stale-year or future windows to the most recent matching period on or
 * before `edge`, when the question names no year. A batch that already holds
 * an in-range explicit window is anchored correctly — its older windows are
 * deliberate comparisons and stay. Pure; the calls are untouched (same
 * objects) when nothing moves.
 */
export function guardWindowYears(calls: MetricCall[], question: string, edge: string | null | undefined): YearGuardOutcome {
  const notes = new Map<number, string>();
  if (!edge || !ISO.test(edge) || questionNamesYear(question)) return { calls, notes };
  const all = calls.filter((c) => !isForecast(c)).flatMap(windowsOf);
  if (!all.length) return { calls, notes };
  // An explicit window already in range: the plan knew the year; leave it.
  if (all.some((w) => yearShift(w, edge) === 0)) return { calls, notes };
  const out = calls.map((c, i) => {
    if (isForecast(c)) return c;
    const moved: { from: Win; to: Win }[] = [];
    const move = (dr: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      const w = explicitWindow(dr);
      if (!dr || !w) return dr;
      const k = yearShift(w, edge);
      if (!k) return dr;
      const next = shiftWindow(dr, k);
      moved.push({ from: w, to: { start: String(next["start"]), end: String(next["end"]) } });
      return next;
    };
    let next: MetricCall = c;
    const own = move(c.dateRange as Record<string, unknown> | undefined);
    if (own !== c.dateRange) next = { ...next, dateRange: own as MetricCall["dateRange"] };
    const steps = c.derived?.query?.steps;
    if (steps?.length) {
      const newSteps = steps.map((s) => {
        const dr = move(s.dateRange);
        return dr === s.dateRange ? s : { ...s, dateRange: dr };
      });
      if (newSteps.some((s, j) => s !== steps[j])) next = { ...next, derived: { ...c.derived!, query: { ...c.derived!.query, steps: newSteps } } };
    }
    if (moved.length) {
      const first = moved[0]!;
      notes.set(
        i,
        `Read as: the question names no year, so ${windowText(first.to)} — the most recent one on or before the latest data day, ${dayLabel(edge)} — not ${windowText(first.from)}.`,
      );
    }
    return next;
  });
  return { calls: out, notes };
}
