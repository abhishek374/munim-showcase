/**
 * The subtle right-hand timestamp on every chat message.
 *
 * Shortest string that still answers "when was this": today's messages show
 * only the time, this year's show day + month, older ones add the year. The
 * full date-time always sits in the tooltip, so the short form can stay terse.
 */

const TIME = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", hour12: true })
const DAY = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" })
const DAY_YEAR = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" })
const FULL = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
})

export function messageTimestamp(
  iso: string | null | undefined,
  now: Date = new Date(),
): { short: string; full: string } | null {
  if (!iso) return null
  const then = new Date(iso)
  if (Number.isNaN(then.getTime())) return null

  const sameDay =
    then.getFullYear() === now.getFullYear() &&
    then.getMonth() === now.getMonth() &&
    then.getDate() === now.getDate()

  const short = sameDay
    ? TIME.format(then)
    : then.getFullYear() === now.getFullYear()
      ? `${DAY.format(then)}, ${TIME.format(then)}`
      : `${DAY_YEAR.format(then)}, ${TIME.format(then)}`

  return { short, full: FULL.format(then) }
}
