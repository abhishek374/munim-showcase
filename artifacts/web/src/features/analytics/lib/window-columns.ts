/**
 * Window columns for the Sales board's dimension tables (areas, categories,
 * products): which windows to draw and how the group header spans them.
 *
 * Hidden, never empty: a window none of the tile's rows reach is not drawn.
 * "Today" is the day after the data's latest day — a brand synced through
 * yesterday has no row there, and the column read as a stack of dashes
 * (PilotStore, 4-Oct-2026). Data that does carry today's part day keeps it.
 */

import { dayLabel } from "@workspace/board-grammar"

export interface GroupedWindow {
  key: string
  grp: string
  from: string
  to: string
}

/** The windows at least one row falls into, in their original order. */
export function windowsWithData<W extends GroupedWindow>(wins: readonly W[], rows: readonly { date: string }[]): W[] {
  return wins.filter((w) => rows.some((r) => r.date >= w.from && r.date <= w.to))
}

/** The group header row for these windows: one cell per group still present, spanning its windows. */
export function windowGroups(wins: readonly GroupedWindow[]): { label: string; span: number }[] {
  const out: { label: string; span: number }[] = []
  for (const w of wins) {
    const last = out[out.length - 1]
    if (last && last.label === w.grp) last.span += 1
    else out.push({ label: w.grp, span: 1 })
  }
  return out
}

/**
 * The "Before" column of Best and worst products: the window the lists are
 * ranked against — the day before for a 1-day ranking, else the N days before
 * the ranking window. A faller's row shows what it fell from there (PilotStore,
 * 4-Oct-2026: eight fallers read "—" in every window, their prior sales on no
 * column at all).
 */
export function priorWindowHeader(rankDays: number, prior: { from: string; to: string }): { label: string; note: string } {
  const short = (d: string) => dayLabel(d).slice(4)
  return rankDays === 1
    ? { label: "Day before", note: short(prior.to) }
    : { label: `Prior ${rankDays} days`, note: `${short(prior.from)} – ${short(prior.to)}` }
}
