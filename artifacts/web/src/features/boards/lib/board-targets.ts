/**
 * Board targets — which board a card goes on (board-picker design §2.2).
 *
 * One ranking, used by every board host (the answer strip, "…" → Add to a
 * board, Move to another board): the board named in the question › the board
 * the conversation came from › the boards with the most similar tiles (the
 * server's suggestBoardTargets, arriving on boardProposal.candidates or from
 * POST /api/boards/suggest) › pinned › recently used as a target (this
 * browser, v1) › WIP. Only boards the user can EDIT are targets; each board
 * appears once, at its highest rank.
 */
import * as React from "react"
import type { BoardTargetSuggestion } from "@workspace/api-client-react"
import { useAuthUserId } from "@/features/auth/context/AuthContext"
import { SECTIONS, sectionLabel, useBoards, type BoardSummary } from "../api"
import type { TargetGroup, TargetItem } from "../components/TargetPicker"

export type { BoardTargetSuggestion }

export type BoardReasonKind = "named" | "origin" | "similar" | "pinned" | "recent" | "wip"

export interface RankedBoard {
  board: BoardSummary
  reasonKind: BoardReasonKind | null
  /** Printed verbatim beside the primary button and in the Suggested group. */
  reason: string
}

/** Ranks worth a place in the Suggested group; pinned / recent / WIP are just listed. */
const SUGGESTED: ReadonlySet<BoardReasonKind> = new Set(["named", "origin", "similar"])
const SUGGESTED_MAX = 3
/** From this many editable boards the picker shows a search field and groups. */
export const SEARCH_THRESHOLD = 8

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A board the ask names by its title, as whole words — the longest such title wins. */
export function namedBoardIn<T extends { title: string }>(question: string, boards: T[]): T | null {
  let best: T | null = null
  for (const b of boards) {
    const title = b.title.trim()
    if (title.length < 3) continue
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(title)}($|[^\\p{L}\\p{N}])`, "iu")
    if (re.test(question) && (!best || title.length > best.title.length)) best = b
  }
  return best
}

/** The board half of a conversation's context — a board ref, or "slug:cardId" for a tile. */
export function originBoardSlug(context: { kind: string; ref?: string | null } | null | undefined): string | null {
  if (!context?.ref) return null
  if (context.kind === "board") return context.ref
  if (context.kind === "tile") {
    const sep = context.ref.indexOf(":")
    return sep > 0 ? context.ref.slice(0, sep) : null
  }
  return null
}

// ── Recents (localStorage, per user — v1) ─────────────────────────────────────

const RECENTS_MAX = 8
const recentsKey = (userId: string | null) => `munim:board-targets:${userId ?? "anon"}`

export function readRecentTargets(userId: string | null): { slug: string; at: number }[] {
  try {
    const raw = window.localStorage.getItem(recentsKey(userId))
    const list = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(list)
      ? list.filter((r): r is { slug: string; at: number } => typeof r?.slug === "string" && typeof r?.at === "number")
      : []
  } catch {
    return []
  }
}

/** Written by every successful add / move / create. */
export function recordBoardTarget(userId: string | null, slug: string, at = Date.now()): void {
  try {
    const next = [{ slug, at }, ...readRecentTargets(userId).filter((r) => r.slug !== slug)].slice(0, RECENTS_MAX)
    window.localStorage.setItem(recentsKey(userId), JSON.stringify(next))
  } catch {
    // Private window / blocked storage: recents are a convenience only.
  }
}

/**
 * Every reason in this file answers "why is THIS board the suggestion?" — and
 * the recent one has to say so out loud (Abhishek, 16-Sep-2026). Printed
 * beside the primary button it read "Add to Sales Deep Dive · added here
 * today", which sounds like this card has already been added to something.
 * Nothing is added until the click; what happened today was a previous card
 * of yours going onto that board.
 */
function recentReason(at: number, now: number): string {
  const days = Math.floor((now - at) / 86_400_000)
  if (days <= 0) return "you added a card here today"
  if (days === 1) return "you added a card here yesterday"
  return `you added a card here ${days} days ago`
}

/** Boards the user can target: editable, minus the excluded one (Move's current board). */
export function editableTargets(boards: BoardSummary[], excludeSlug?: string): BoardSummary[] {
  return boards.filter((b) => b.canEdit !== false && b.slug !== excludeSlug)
}

export function rankBoardTargets({
  boards,
  question,
  originSlug,
  similar,
  recents,
  excludeSlug,
  now = Date.now(),
}: {
  boards: BoardSummary[]
  question: string
  originSlug?: string | null
  similar?: BoardTargetSuggestion[] | null
  recents: { slug: string; at: number }[]
  excludeSlug?: string
  now?: number
}): RankedBoard[] {
  const editable = editableTargets(boards, excludeSlug)
  const bySlug = new Map(editable.map((b) => [b.slug, b]))
  const out: RankedBoard[] = []
  const seen = new Set<string>()
  const push = (b: BoardSummary | undefined, reasonKind: BoardReasonKind, reason: string) => {
    if (!b || seen.has(b.slug)) return
    seen.add(b.slug)
    out.push({ board: b, reasonKind, reason })
  }
  const named = question ? namedBoardIn(question, editable) : null
  if (named) push(named, "named", "named in your question")
  if (originSlug) push(bySlug.get(originSlug), "origin", "you came from this board")
  // The server's named / origin / similar ranks; its pinned and WIP ranks are
  // recomputed here so recents slot in between them.
  for (const s of similar ?? []) {
    if (s.reasonKind === "named" || s.reasonKind === "origin" || s.reasonKind === "similar") push(bySlug.get(s.slug), s.reasonKind, s.reason)
  }
  for (const b of editable) if (b.isPinned) push(b, "pinned", "pinned")
  for (const r of [...recents].sort((a, b) => b.at - a.at)) push(bySlug.get(r.slug), "recent", recentReason(r.at, now))
  push(bySlug.get("wip"), "wip", "your working board")
  return out
}

/** Groups for the TargetPicker: Suggested (≤3, with reasons) › Pinned › All boards by function. Flat under 8. */
export function boardTargetGroups({
  editable,
  ranked,
  testIdPrefix,
}: {
  editable: BoardSummary[]
  ranked: RankedBoard[]
  testIdPrefix: string
}): { groups: TargetGroup[]; searchable: boolean; highlightedId: string | null } {
  const item = (b: BoardSummary, reason?: string): TargetItem => ({
    id: b.slug,
    label: b.title,
    meta: `${b.cardCount} tile${b.cardCount === 1 ? "" : "s"}`,
    ...(reason ? { reason } : {}),
    private: b.visibility === "private",
    keywords: [sectionLabel(b.section), b.description ?? ""],
    testId: `${testIdPrefix}${b.slug}`,
  })
  const suggested = ranked.filter((r) => r.reasonKind && SUGGESTED.has(r.reasonKind)).slice(0, SUGGESTED_MAX)
  const used = new Set(suggested.map((r) => r.board.slug))
  const highlightedId = ranked[0]?.board.slug ?? editable[0]?.slug ?? null
  const searchable = editable.length >= SEARCH_THRESHOLD

  if (!searchable) {
    // Under 8: one flat list — the suggestions (with their reasons) first,
    // then the rest in rank order, then board order.
    const rest = [...ranked.map((r) => r.board), ...editable].filter((b, i, all) => !used.has(b.slug) && all.findIndex((x) => x.slug === b.slug) === i)
    return { groups: [{ id: "boards", items: [...suggested.map((r) => item(r.board, r.reason)), ...rest.map((b) => item(b))] }], searchable, highlightedId }
  }

  const pinned = editable.filter((b) => b.isPinned && !used.has(b.slug))
  for (const b of pinned) used.add(b.slug)
  const sectionOrder = (s: string) => {
    const i = SECTIONS.findIndex((x) => x.key === s)
    return i < 0 ? SECTIONS.length : i
  }
  const all = editable
    .filter((b) => !used.has(b.slug))
    .sort((a, b) => sectionOrder(a.section) - sectionOrder(b.section) || a.title.localeCompare(b.title))
    .map((b) => ({ ...item(b), subgroup: sectionLabel(b.section) }))
  const groups: TargetGroup[] = []
  if (suggested.length) groups.push({ id: "suggested", heading: "Suggested", items: suggested.map((r) => item(r.board, r.reason)) })
  if (pinned.length) groups.push({ id: "pinned", heading: "Pinned", items: pinned.map((b) => item(b)) })
  if (all.length) groups.push({ id: "all", heading: "All boards", showCount: true, items: all })
  return { groups, searchable, highlightedId }
}

export interface BoardTargets {
  /** Boards are still loading. */
  loading: boolean
  editable: BoardSummary[]
  ranked: RankedBoard[]
  /** The strip's one-click guess — rank 1, or the first editable board when nothing ranks. */
  primary: RankedBoard | null
}

export function useBoardTargets({
  question = "",
  originSlug,
  similar,
  excludeSlug,
}: {
  question?: string
  originSlug?: string | null
  similar?: BoardTargetSuggestion[] | null
  excludeSlug?: string
}): BoardTargets {
  const { data } = useBoards()
  const userId = useAuthUserId()
  return React.useMemo(() => {
    const boards = data?.boards ?? []
    const editable = editableTargets(boards, excludeSlug)
    const ranked = rankBoardTargets({ boards, question, originSlug, similar, recents: readRecentTargets(userId), excludeSlug })
    const primary = ranked[0] ?? (editable[0] ? { board: editable[0], reasonKind: null, reason: "" } : null)
    return { loading: !data, editable, ranked, primary }
  }, [data, question, originSlug, similar, excludeSlug, userId])
}
