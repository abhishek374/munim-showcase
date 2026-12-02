/**
 * ISO day arithmetic.
 *
 * `windows.ts` keeps its date helpers private on purpose — tiles reason in
 * comparison windows, not in dates. Month framing is the standing exception,
 * and it is now needed in two places (the Sales board page and the board-action
 * providers), so the one helper lives here rather than being copied again.
 */

import { dayLabel } from "@workspace/board-grammar"

/** `addDaysISO("2026-08-25", -7)` → `"2026-08-18"`. Local-time, calendar-safe. */
export function addDaysISO(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number)
  const x = new Date(y, m - 1, day + n)
  const p = (v: number) => String(v).padStart(2, "0")
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}

/**
 * A row label as the boards write a day — "Thu 1 Oct" — when the payload
 * sends a bare ISO date ("2026-10-01"); any other label ("7-day average",
 * "September") is returned as it is. Catalog pulse and SKU maturity printed
 * the ISO form beside tiles that all say "Thu 1 Oct" (4-Oct-2026).
 */
export function dayRowLabel(label: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(label) ? dayLabel(label) : label
}
