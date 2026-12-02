/**
 * IST (Asia/Kolkata) calendar helpers for the refresh scheduler.
 *
 * IST has a fixed UTC+5:30 offset with no DST, so converting an IST
 * wall-clock date/time back to a UTC instant is a plain arithmetic shift —
 * no timezone database lookup needed for that direction. Reading IST fields
 * FROM a UTC instant does need Intl (calendar day/hour boundaries don't line
 * up with UTC ones), so that direction goes through Intl.DateTimeFormat.
 */

const IST_TIME_ZONE = "Asia/Kolkata";
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export interface IstParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
}

function istFormatter(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: IST_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
}

/** Read the IST calendar date + hour for a given UTC instant (default now). */
export function getIstParts(date: Date = new Date()): IstParts {
  const parts = istFormatter().formatToParts(date);
  const byType: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") byType[part.type] = part.value;
  }
  return {
    year: Number(byType.year),
    month: Number(byType.month),
    day: Number(byType.day),
    // Intl reports IST midnight as hour "24" under some ICU builds with
    // hourCycle "h23" — normalize to 0 rather than trust the raw string.
    hour: Number(byType.hour) % 24,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** IST calendar date key, e.g. "2026-08-24" — the daily cadence window key. */
export function istDateKey(date: Date = new Date()): string {
  const { year, month, day } = getIstParts(date);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** IST date+hour key, e.g. "2026-08-24T07" — the hourly cadence window key. */
export function istHourWindowKey(date: Date = new Date()): string {
  const { hour } = getIstParts(date);
  return `${istDateKey(date)}T${pad2(hour)}`;
}

/** The IST hour-of-day (0-23) for a given UTC instant. */
export function istHour(date: Date = new Date()): number {
  return getIstParts(date).hour;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Current IST hour, clamped to [min, max] (used for the Sales Live board). */
export function currentIstHour(date: Date = new Date(), min = 10, max = 21): number {
  return clamp(istHour(date), min, max);
}

/**
 * Convert an IST wall-clock date/time (year, 1-based month, day, hour,
 * minute) to the UTC instant it names. Overflowing fields (hour 24, day 32,
 * month 13, …) roll forward correctly — Date.UTC normalizes them the same
 * way it normalizes any other out-of-range component.
 */
export function istWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): Date {
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - IST_OFFSET_MS);
}
