/**
 * Plain words for a change — docs/ACTIONS-RENDERING-GUIDELINES.md §0.4.
 *
 * Shared by the browser providers and the api-server scans, because an action
 * item's TITLE is the join between a ledger row and the row the board shows:
 * both sides must word a change identically.
 *
 * `howMuch`: "half", "a third", "double" when the ratio is within 2 points of
 * it; otherwise a whole percent. Never a sign — the caller's verb carries the
 * direction ("more", "less", "above", "below").
 */
export function howMuch(pctChange: number): string {
  const v = Math.abs(pctChange)
  if (pctChange <= -48 && pctChange >= -52) return "half"
  if (pctChange <= -31.3 && pctChange >= -35.3) return "a third"
  if (pctChange >= 98 && pctChange <= 102) return "double"
  const r = Math.round(v)
  return `${r === 0 && v > 0 ? "<1" : r}%`
}

/** A whole percent, unsigned: "7%". */
export function wholePct(pctChange: number): string {
  return `${Math.round(Math.abs(pctChange))}%`
}

/** "7% more than" / "7% less than" / "about the same as" (under 1%). */
export function moreOrLess(pctChange: number): string {
  if (Math.abs(pctChange) < 1) return "about the same as"
  return `${wholePct(pctChange)} ${pctChange > 0 ? "more" : "less"} than`
}

/** "7% above" / "7% below" / "level with" (under 1%). */
export function aboveOrBelow(pctChange: number): string {
  if (Math.abs(pctChange) < 1) return "level with"
  return `${wholePct(pctChange)} ${pctChange > 0 ? "above" : "below"}`
}

// ── Card sentences (product catalogue): before → now, forecasts, last year ──

/**
 * How much less (or more) `now` is than `before`, in words a reader says:
 * "less than half what it did", "half what it did", "a third less than before",
 * "51% less than before", "double what it did". Null when there is no before.
 */
export function changeWords(now: number, before: number | null | undefined): string | null {
  if (before == null || !(before > 0)) return null
  const r = now / before
  const near = (x: number) => Math.abs(r - x) <= 0.02
  if (r <= 0) return "nothing, down from before"
  if (near(0.5)) return "half what it did"
  if (r < 0.48) return near(1 / 3) ? "a third of what it did" : r < 0.3 ? `${Math.round((1 - r) * 100)}% less than before` : "less than half what it did"
  if (near(2 / 3)) return "a third less than before"
  if (near(2)) return "double what it did"
  if (r > 2.02) return `${(Math.round(r * 10) / 10).toString()} times what it did`
  const p = Math.round(Math.abs(1 - r) * 100)
  return r < 1 ? `${p}% less than before` : `${p}% more than before`
}

/** "about the same as", "7% more than", "3% less than" — a forecast against a recent period. */
export function compareWords(pctChange: number | null | undefined): string {
  if (pctChange == null) return "compared with"
  const p = Math.round(Math.abs(pctChange))
  if (p < 5) return "about the same as"
  return pctChange > 0 ? `${p}% more than` : `${p}% less than`
}

/** Last year's uplift in words: "more than double a normal period", "a third above a normal period". */
export function upliftWords(up: number | null | undefined): string | null {
  if (up == null) return null
  const r = 1 + up / 100
  if (r >= 2.02) return r >= 2.9 ? `${Math.round(r)} times a normal period` : "more than double a normal period"
  if (Math.abs(r - 2) <= 0.02) return "double a normal period"
  return `${Math.round(up)}% above a normal period`
}
