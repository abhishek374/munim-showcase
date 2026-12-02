/**
 * "Data as of" wording for a brand with freshness (d2c brand contract §1).
 * The server's twin is api-server lib/freshness.ts (pulse cards, Ask); both
 * say the same thing: the data reaches `dataThrough`, later time is not
 * synced yet — never ₹0.
 */
import type { V3Freshness, V3HourlyToday } from "./api-v3"

function dayLabel(isoDay: string): string {
  const [y, m, d] = isoDay.split("-").map(Number)
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(y!, m! - 1, d!)),
  )
}

function stamp(iso: string, tz: string): string {
  const d = new Date(iso)
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: tz }).format(d)
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz }).format(d)
  return `${day} ${time}`
}

/** "1 Oct" when the data ends at a day boundary, else "2 Oct 14:00". */
export function dataAsOfShort(f: Pick<V3Freshness, "dataThrough" | "lastDay" | "timezone">): string {
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: f.timezone }).format(
    new Date(f.dataThrough),
  )
  return time === "00:00" && f.lastDay ? dayLabel(f.lastDay) : stamp(f.dataThrough, f.timezone)
}

/** "Data as of 1 Oct · synced 2 Oct 08:53" — the board header stamp; with a live
 *  slice "Data as of 1 Oct · today live to 2 Oct 14:00 · synced …". */
export function dataAsOfLabel(f: V3Freshness): string {
  const live = f.liveThrough ? ` · today live to ${stamp(f.liveThrough, f.timezone)}` : ""
  return `Data as of ${dataAsOfShort(f)}${live}${f.lastSyncAt ? ` · synced ${stamp(f.lastSyncAt, f.timezone)}` : ""}`
}

/** "since 2 Oct 00:00 not synced yet" — said once the clock has passed the data. */
export function notSyncedLabel(f: Pick<V3Freshness, "notSyncedFrom" | "timezone">): string | null {
  return f.notSyncedFrom ? `after ${stamp(f.notSyncedFrom, f.timezone)} not synced yet` : null
}

/**
 * How an hourly tile names its cut: "by 15:00" (legacy, or a part day), or
 * "1 Oct, whole day" when the brand's latest synced day is complete — a past
 * day is never cut at the wall clock.
 */
export function hourlyCutLabel(d: Pick<V3HourlyToday, "nowHour" | "dayComplete" | "date" | "live">): string {
  if (d.dayComplete) return `${dayLabel(String(d.date).slice(0, 10))}, whole day`
  return d.live ? `live, by ${d.nowHour}:00` : `by ${d.nowHour}:00`
}
