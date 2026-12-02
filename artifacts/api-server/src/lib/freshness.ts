/**
 * How far the brand's data reaches — d2c brand contract §1 "freshness".
 *
 * d2c writes `freshness` into capabilities.json on every refresh; the data
 * service is its one reader (brand.py `freshness()`) and serves it on
 * GET /data/version as `freshness`:
 *
 *   { dataThrough: "2026-10-02T00:00:00+05:30",  // sales complete up to (not incl.) this
 *     lastDay: "2026-10-01",                     // the last complete brand-local day
 *     lastSyncAt: "2026-10-02T03:23:09Z",        // the pull it came from
 *     timezone: "Asia/Kolkata",
 *     notSyncedFrom: "2026-10-02T00:00:00+05:30" | null }   // set once the clock is past dataThrough
 *
 * `fetchDataVersion()` (materializations/data-version.ts) records it here every
 * time it reads /data/version, so synchronous code (a pulse card's footer) can
 * stamp "Data as of" without a request of its own. Null — legacy, or a brand
 * whose capabilities.json has no freshness — means today's behaviour exactly:
 * no stamp, no note.
 */

export interface Freshness {
  dataThrough: string;
  lastDay: string | null;
  lastSyncAt: string | null;
  timezone: string;
  notSyncedFrom: string | null;
  /**
   * Live (d2c munim-export.md "Live"): today's part day is on the board, hourly,
   * complete up to (not incl.) this whole hour. Only the live surfaces (the
   * hourly board and pulse, the Web Flow stat band) read it; every settled
   * figure still ends at `dataThrough`. Absent: no live slice.
   */
  liveThrough?: string | null;
}

import { brandState } from "./brand-context.js";

/** Per brand (multi-brand): one brand's freshness never stamps another's card. */
const state = brandState(() => ({ current: null as Freshness | null }));

/** Parse the /data/version `freshness` block; null for anything that is not one. */
export function freshnessFrom(raw: unknown): Freshness | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o["dataThrough"] !== "string" || Number.isNaN(Date.parse(o["dataThrough"]))) return null;
  const str = (k: string) => (typeof o[k] === "string" && o[k] ? (o[k] as string) : null);
  const liveThrough = str("liveThrough");
  return {
    dataThrough: o["dataThrough"],
    lastDay: str("lastDay"),
    lastSyncAt: str("lastSyncAt"),
    timezone: str("timezone") ?? "Asia/Kolkata",
    notSyncedFrom: str("notSyncedFrom"),
    ...(liveThrough && !Number.isNaN(Date.parse(liveThrough)) ? { liveThrough } : {}),
  };
}

/** Recorded by fetchDataVersion(); tests may pin it. */
export function setFreshness(f: Freshness | null): void {
  state().current = f;
}

/** The last freshness the data service reported, or null (legacy / none). */
export function currentFreshness(): Freshness | null {
  return state().current;
}

function fmt(iso: string, tz: string, withTime: boolean): string {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: tz }).format(d);
  if (!withTime) return day;
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz }).format(d);
  return `${day} ${time}`;
}

/**
 * "1 Oct" when the data ends at a day boundary (complete days), else
 * "2 Oct 14:00" — the instant the data reaches, in the brand's timezone.
 */
export function dataAsOfShort(f: Freshness): string {
  const d = new Date(f.dataThrough);
  const local = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: f.timezone }).format(d);
  if (local === "00:00" && f.lastDay) {
    const [y, m, dd] = f.lastDay.split("-").map(Number);
    return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y!, m! - 1, dd!)));
  }
  return fmt(f.dataThrough, f.timezone, true);
}

/** "live to 2 Oct 14:00" when today's part day is on the board, else null. */
export function liveShort(f: Pick<Freshness, "liveThrough" | "timezone">): string | null {
  return f.liveThrough ? `live to ${fmt(f.liveThrough, f.timezone, true)}` : null;
}

/** "1 Oct" / "1 Oct, live to 2 Oct 14:00" — a pulse card footer's "data as of". */
export function dataAsOfStamp(f: Freshness): string {
  const live = liveShort(f);
  return live ? `${dataAsOfShort(f)}, ${live}` : dataAsOfShort(f);
}

/** "Data as of 1 Oct (synced 2 Oct 08:53)" — the stamp boards and pulse cards carry;
 *  "Data as of 1 Oct, today live to 2 Oct 14:00 (synced …)" with a live slice. */
export function dataAsOfLabel(f: Freshness): string {
  const synced = f.lastSyncAt ? ` (synced ${fmt(f.lastSyncAt, f.timezone, true)})` : "";
  const live = liveShort(f);
  return `Data as of ${dataAsOfShort(f)}${live ? `, today ${live}` : ""}${synced}`;
}

/** The brand-local calendar day of an instant ("2026-10-02"). */
function localDay(iso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Does a date window that ends on `endDate` (YYYY-MM-DD, inclusive) reach the
 * edge of the synced data while time beyond it has already passed? Windows
 * anchor on the latest data day, so "today" / "so far" / "this week" end ON
 * the last synced day while the owner's clock is later: the answer must say
 * what it is as of. False when the data is current (the clock has not passed
 * dataThrough) or the window ends before the last synced day (settled past).
 */
export function windowTouchesUnsynced(f: Freshness, endDate: string | null | undefined, now: Date = new Date()): boolean {
  if (now.getTime() <= Date.parse(f.dataThrough)) return false;
  if (!endDate) return true;
  const lastComplete = f.lastDay ?? localDay(new Date(Date.parse(f.dataThrough) - 1).toISOString(), f.timezone);
  return endDate.slice(0, 10) >= lastComplete;
}

/** One sentence for an answer whose window reaches unsynced time. */
export function unsyncedNote(f: Freshness): string {
  return `${dataAsOfLabel(f)}; anything after that is not synced yet, so it is not counted (it is not zero).`;
}
