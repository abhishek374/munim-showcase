/**
 * Named-day window normaliser — a deterministic post-plan step.
 *
 * "Why did Indiranagar's bills drop on Monday?" was planned as
 * `{lastNDays: 14}` in every 14-Sep run: the prompt asks the model to emit a
 * specific date for a named day, and it did not. This is the code rule the
 * prompt rule could not guarantee: when the QUESTION names a single day —
 * a weekday ("on Monday", "last Tuesday", "this Friday"), a calendar date
 * ("on 3 Aug", "on 3 August", "August 3rd", "3/8"), "yesterday", "the day
 * before yesterday" — every planned call whose window is a relative
 * multi-day one (`lastNDays` > 1 with no offset) or has no window is
 * rewritten to the explicit single-day range, resolved against the data
 * edge (the latest day on record), never the wall clock:
 *   · a weekday → the most recent such weekday at or before the edge
 *     ("last Monday" and "on Monday" mean the same thing here; "this
 *     Monday" too — the edge is the present);
 *   · a day-month → that date in the edge's year, or the previous year when
 *     that would land after the edge;
 *   · "yesterday" → the edge itself (the edge IS yesterday's close).
 * A call that already carries an explicit start/end, a calendarMonths or
 * mtd window, or an offset (a comparison twin), is left alone — the model
 * did the work. Pure; the edge is a parameter.
 */
import { brandState } from "../../lib/brand-context.js";
import type { MetricCall, MetricDateRange } from "./metric-tool.js";
import { DATA_SVC } from "./config.js";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_RE = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

export interface NamedDay {
  /** ISO date the phrase resolves to. */
  date: string;
  /** What was matched, for the log. */
  phrase: string;
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function utc(isoDate: string): Date {
  return new Date(`${isoDate}T00:00:00Z`);
}
function monthIndex(token: string): number {
  const t = token.toLowerCase();
  return MONTHS.findIndex((m) => m.startsWith(t.slice(0, 3)));
}

/**
 * The single day a question names, or null when it names none / names a
 * range. `latest` is the data edge (ISO). Multi-day phrases ("this week",
 * "last 7 days", "in July") deliberately return null.
 */
export function namedDayInQuestion(question: string, latest: string): NamedDay | null {
  const q = question.toLowerCase();
  const edge = utc(latest);

  // "the day before yesterday" first (it contains "yesterday").
  if (/\bthe day before yesterday\b/.test(q)) {
    const d = new Date(edge);
    d.setUTCDate(d.getUTCDate() - 1);
    return { date: iso(d), phrase: "the day before yesterday" };
  }
  if (/\byesterday\b/.test(q)) return { date: latest, phrase: "yesterday" };

  // A weekday, alone or with on/last/this (never "every Monday" / "Mondays").
  const wd = /\b(?:on|last|this|since)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b(?!s\b)/.exec(q);
  const every = /\b(?:every|each)\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/.test(q);
  // A day-month or month-day date, with or without a year / ordinal suffix.
  const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})\\b(?:\\s+(\\d{4}))?`, "i").exec(q);
  const md = new RegExp(`\\b(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, "i").exec(q);
  const isoDate = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(q);
  // An ISO date is a day on its own (its hyphens are not a range).
  if (isoDate) {
    const d = `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}`;
    return d <= latest ? { date: d, phrase: isoDate[0] } : null;
  }
  // A range ("3 to 8 Aug", "between 1 and 7 August", "Aug 1–3") is not a day.
  const rangey = /\b(?:between|from)\b[^.?]*\b(?:and|to)\b|\d\s*[–-]\s*\d/.test(q);
  const dmy = dm ? { day: Number(dm[1]), month: monthIndex(dm[2]!), year: dm[3] ? Number(dm[3]) : null, phrase: dm[0] } : md ? { day: Number(md[2]), month: monthIndex(md[1]!), year: md[3] ? Number(md[3]) : null, phrase: md[0] } : null;
  if (dmy && dmy.month >= 0 && dmy.day >= 1 && dmy.day <= 31 && !rangey) {
    const year = dmy.year ?? edge.getUTCFullYear();
    let d = new Date(Date.UTC(year, dmy.month, dmy.day));
    if (!dmy.year && d > edge) d = new Date(Date.UTC(year - 1, dmy.month, dmy.day));
    if (d.getUTCMonth() !== dmy.month) return null; // 31 June
    return d <= edge ? { date: iso(d), phrase: dmy.phrase.trim() } : null;
  }
  if (wd && !every) {
    const want = WEEKDAYS.indexOf(wd[1]!);
    const d = new Date(edge);
    const back = (d.getUTCDay() - want + 7) % 7;
    d.setUTCDate(d.getUTCDate() - back);
    return { date: iso(d), phrase: wd[0].trim() };
  }
  return null;
}

/** A window the model chose that a named day should override. */
function isOverridable(dr: MetricDateRange | undefined): boolean {
  if (!dr || Object.keys(dr).length === 0) return true;
  if (dr.start || dr.end || dr.mtd || dr.calendarMonths) return false;
  if (dr.offsetDays || dr.offsetPeriods || dr.offsetMonths) return false;
  return true; // a plain lastNDays window, of any length
}

/**
 * Rewrite the plan's calls for a named day. Returns the calls (new objects
 * where changed) and a note for the log; the calls are untouched when the
 * question names no single day.
 */
export function normalizeNamedDayWindows(question: string, calls: MetricCall[], latest: string): { calls: MetricCall[]; note: string | null; day: string | null } {
  const day = namedDayInQuestion(question, latest);
  if (!day) return { calls, note: null, day: null };
  // A step another call is filtered by is the RANKING half of a two-step
  // question, and its window is a different part of the sentence: in
  // "yesterday's net sales at the 3 stores that sold the least over the last
  // 7 days", "yesterday" belongs to the measure. Rewriting the ranking step
  // to the single day ranked the stores on the wrong window and the answer
  // still said "over the last 7 days" (28-Sep-2026 switch-on run, dep-05).
  // A ranking step with no window of its own is still given the day.
  const rankingSteps = new Set(
    calls.flatMap((c) =>
      [...(c.filters ?? []), ...(c.populationFilters ?? []), ...(c.rawSpec?.filters ?? [])].flatMap((f) =>
        f.valueFrom && "call" in f.valueFrom ? [f.valueFrom.call] : [],
      ),
    ),
  );
  let changed = 0;
  const out = calls.map((c, i) => {
    if (!isOverridable(c.dateRange)) return c;
    if (rankingSteps.has(i) && c.dateRange && Object.keys(c.dateRange).length > 0) return c;
    // A date-dimensioned trend call over a named day makes no sense as a
    // single day — leave series calls alone.
    if (c.dimension?.includes("date") || c.dimension?.includes("week")) return c;
    changed++;
    return { ...c, dateRange: { start: day.date, end: day.date } };
  });
  // `day` is returned even when no call changed (every call was a series or
  // already explicit): the plan carries it as `namedDay`, so the RCA engine
  // and the gate judge that day whichever call ends up as the primary.
  return { calls: out, note: changed ? `"${day.phrase}" → ${day.date}: ${changed} call${changed === 1 ? "" : "s"} set to that single day` : null, day: day.date };
}

// ── The data edge ────────────────────────────────────────────────────────────

// Per brand (multi-brand): each brand has its own latest day.
const edgeCache_st = brandState(() => ({ v: null as { at: number; value: string | null } | null }));
const EDGE_TTL_MS = 5 * 60 * 1000;

/**
 * The latest business day on record (GET /data/version → businessDate),
 * cached five minutes. Null when the data service is unreachable — the
 * normaliser then leaves the plan alone rather than guessing a date.
 */
export async function latestDataDay(): Promise<string | null> {
  const hit = edgeCache_st().v;
  if (hit && Date.now() - hit.at < EDGE_TTL_MS) return hit.value;
  try {
    const r = await fetch(`${DATA_SVC}/data/version`, { signal: AbortSignal.timeout(3000) });
    const j = (await r.json()) as { businessDate?: unknown };
    const value = typeof j.businessDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(j.businessDate) ? j.businessDate : null;
    edgeCache_st().v = { at: Date.now(), value };
    return value;
  } catch {
    edgeCache_st().v = { at: Date.now(), value: null };
    return null;
  }
}

/** Test hook. */
export function resetDataEdgeCache(): void {
  edgeCache_st().v = null;
}
