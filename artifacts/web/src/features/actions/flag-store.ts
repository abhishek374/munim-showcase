/**
 * The one shared flag store — HANDOFF-actions-across-boards.md §3.
 *
 * "Flagging here, in the Pulse Digest, or on the board itself is the same
 * record — the highlight appears in all three." That rules out per-component
 * `useState`: the product board's tile and the Actions pane mount separately
 * and would each keep their own truth.
 *
 * Deliberately client-side for now. The digest's flags live server-side
 * (`/api/digest/cards/:id/disposition`) but those are keyed by digest card id,
 * which board exceptions do not have — they are recomputed from board data on
 * every load, not persisted rows. Rather than invent a server table ahead of
 * the "what gets picked into this surface" work Abhishek has parked, this
 * keeps flags in localStorage behind an interface a server store can replace:
 * swap the two `read`/`write` functions and every caller is unaffected.
 *
 * Snoozing is deliberately absent (§3) — flag replaced it.
 */
import * as React from "react"
import { flagKey, type BoardActionItem } from "./types"

const STORAGE_KEY = "munim.board-action-flags.v1"

type FlagSet = ReadonlySet<string>

// ── Storage seam ─────────────────────────────────────────────────────────────
// The only two functions that know flags are local. Replace both to move the
// store server-side.

function read(): FlagSet {
  if (typeof window === "undefined") return new Set()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((k): k is string => typeof k === "string")) : new Set()
  } catch {
    // A corrupt or unavailable store must not take the board down with it.
    return new Set()
  }
}

function write(keys: FlagSet): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...keys]))
  } catch {
    // Private mode / quota. The in-memory set below still drives this session.
  }
}

// ── Subscription ─────────────────────────────────────────────────────────────
// A module-level store rather than React context so a tile deep inside a board
// page does not need a provider above it to stay in sync with the Actions pane.

let flags: FlagSet = read()
const listeners = new Set<() => void>()

function emit(): void {
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): FlagSet {
  return flags
}

/** Cross-tab: another tab flagging the same item updates this one. */
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return
    flags = read()
    emit()
  })
}

/**
 * Test-only: drop the in-memory cache and re-read storage.
 *
 * The module keeps `flags` in a closure so every subscriber sees one value
 * without a round-trip to localStorage. That cache outlives the per-test
 * `localStorage.clear()` in test/setup.ts, so without this a flag set in one
 * test leaks into the next.
 */
export function __resetFlagStoreForTests(): void {
  flags = read()
  emit()
}

export function toggleFlag(item: Pick<BoardActionItem, "boardSlug" | "sourceTileKey" | "id">): void {
  const key = flagKey(item)
  const next = new Set(flags)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  flags = next
  write(next)
  emit()
}

/** True when this exact item is flagged for follow-up. */
export function useIsFlagged(item: Pick<BoardActionItem, "boardSlug" | "sourceTileKey" | "id">): boolean {
  const key = flagKey(item)
  return React.useSyncExternalStore(
    subscribe,
    () => snapshot().has(key),
    () => false,
  )
}

/**
 * How many of `items` are flagged — the `⚑ n flagged` header count (§3).
 * Counts against the items actually on screen rather than the whole store, so
 * a flag on a board that has since dropped off the pane cannot inflate it.
 */
export function useFlaggedCount(items: readonly BoardActionItem[]): number {
  const keys = React.useMemo(() => items.map(flagKey), [items])
  return React.useSyncExternalStore(
    subscribe,
    // Recomputed per call rather than memoised: useSyncExternalStore compares
    // the returned number by value, so a fresh count is stable when nothing
    // changed and there is no snapshot-identity trap to fall into.
    () => {
      const current = snapshot()
      return keys.reduce((n, k) => (current.has(k) ? n + 1 : n), 0)
    },
    () => 0,
  )
}
