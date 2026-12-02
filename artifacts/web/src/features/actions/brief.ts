/**
 * The owner's brief — how "Actions across boards" sorts what it shows
 * (founder, 20-Nov-2026: "a quick summary of everything in the business that
 * needs immediate action from the owner"). Pure, so the page stays a layout.
 *
 * - The flagged items are the substance, as before: a board's rule found a
 *   metric outside its range and the root-cause engine looked at it. They go
 *   into three sections by band — Act today, Needs a look, Plan ahead
 *   (worth knowing) — never by board.
 * - An item a person marked done (ledger status `resolved`) leaves the list;
 *   the Done list shows it. If it is still flagged after the grace days, the
 *   ledger reopens it and it comes back here tagged "Back again".
 * - The summary across boards contributes its headline and its "fine"
 *   points (On track). Its other points without an item are dropped: they
 *   restate items, sometimes with older figures, and are not actions.
 */
import { groupByCluster, type ClusteredRow } from "./cluster-view"
import type { SummaryDto } from "./ledger-api"
import type { BoardActionItem } from "./types"

export type BriefSectionKey = "act_today" | "needs_look" | "plan_ahead"

export interface OnTrackPoint {
  about: string
  text: string
}

export interface Brief {
  act_today: ClusteredRow[]
  needs_look: ClusteredRow[]
  plan_ahead: ClusteredRow[]
  onTrack: OnTrackPoint[]
}

/** A board whose summary says it had nothing to read is a coverage gap, not "on track". */
const NO_FIGURES = /no (server-side )?figures/i

export function buildBrief(
  items: BoardActionItem[],
  summary: Pick<SummaryDto, "points"> | null,
  noFigureBoards: ReadonlySet<string> = new Set(),
): Brief {
  const open = items.filter((it) => it.insight?.status !== "resolved")
  const grouped = groupByCluster(open)
  const onTrack = (summary?.points ?? [])
    .filter((p) => p.severity === "fine" && !noFigureBoards.has(p.about) && !NO_FIGURES.test(p.text))
    .map((p) => ({ about: p.about, text: p.text }))
  return {
    act_today: grouped.filter((g) => g.item.severity === "act_today"),
    needs_look: grouped.filter((g) => g.item.severity === "needs_look"),
    plan_ahead: grouped.filter((g) => g.item.severity === "worth_knowing"),
    onTrack,
  }
}

/** The one-line verdict, from counts only — the model's headline sits under it. */
export function verdictLine(brief: Pick<Brief, "act_today" | "needs_look" | "plan_ahead">): string {
  const act = brief.act_today.length
  const look = brief.needs_look.length
  const plan = brief.plan_ahead.length
  const first = act > 0 ? `${act} ${act === 1 ? "thing needs" : "things need"} you today.` : "Nothing is urgent today."
  const second =
    look > 0
      ? ` ${look} ${look === 1 ? "item needs" : "items need"} a look this week.`
      : plan > 0
        ? ` ${plan} ${plan === 1 ? "thing" : "things"} to plan for.`
        : act === 0
          ? " Every board is within its normal range."
          : ""
  return first + second
}

const DAY = 24 * 3600 * 1000

export interface AgeTag {
  label: string
  tone: "new" | "open" | "back"
}

const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })

/** "New", "Open 8 days", or "Back again · done 14 Nov" — null when the ledger has not seen the item. */
export function ageTag(item: BoardActionItem, now: number = Date.now()): AgeTag | null {
  const ins = item.insight
  if (!ins?.firstSeenAt) return null
  if (ins.resolvedAt && ins.status !== "resolved") return { label: `Back again · done ${shortDate(ins.resolvedAt)}`, tone: "back" }
  const days = Math.floor((now - Date.parse(ins.firstSeenAt)) / DAY)
  if (!Number.isFinite(days) || days < 1) return { label: "New", tone: "new" }
  return { label: `Open ${days} ${days === 1 ? "day" : "days"}`, tone: "open" }
}

export interface DoneEntry {
  key: string
  boardSlug: string
  itemId: string
  title: string
  doneOn: string
  outcome: "recovered" | "still_off" | "done"
}

/** The Done list's rows, from the ledger rows marked done in the last week. */
export function doneEntries(
  rows: { ledgerKey: string; status: string; title: string | null; itemRefs: { boardSlug: string; itemId: string; title: string }[]; resolvedAt?: string | null; lastSeenAt?: string }[],
): DoneEntry[] {
  return rows.flatMap((r) => {
    const ref = r.itemRefs[0]
    if (!ref || !r.resolvedAt) return []
    const outcome: DoneEntry["outcome"] =
      r.status === "recovered"
        ? "recovered"
        : r.lastSeenAt && Date.parse(r.lastSeenAt) > Date.parse(r.resolvedAt)
          ? "still_off"
          : "done"
    return [{ key: r.ledgerKey, boardSlug: ref.boardSlug, itemId: ref.itemId, title: r.title ?? ref.title, doneOn: shortDate(r.resolvedAt), outcome }]
  })
}
