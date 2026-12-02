/**
 * Client-side pulse draft — the pulse does not exist server-side until
 * "Create pulse" on PulseCreateStep (HANDOFF-pulse-create-step.md §4A, rule
 * 01). Held in sessionStorage rather than a server draft table, keyed by a
 * key carried in the route (/pulse/new?draft=<key>) so the "Ask Munim to
 * create an additional card" round trip (§4A) survives navigating away to
 * /ask and back.
 */

export interface DraftCard {
  title: string
  kind?: "report" | "answer" | "tile"
  reportType?: string | null
  cardSpec?: unknown
}

export interface PulseDraft {
  origin: "ask" | "board" | "config"
  name: string
  sourceKind?: string
  sourceRef?: string | null
  sourceLabel?: string
  cards: DraftCard[]
  /** What the reader had on screen at the tile — collapsed sections today. */
  presentation?: Record<string, unknown> | null
  refreshMode: "daily" | "live"
  /** The Ask thread this draft came from (ask-origin only) — stamped onto
   *  the created pulse so follow-up/back links resume that conversation. */
  threadId?: string | null
}

const PREFIX = "munim:pulse-draft:"

export function saveDraft(draft: PulseDraft): string {
  const key =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  sessionStorage.setItem(PREFIX + key, JSON.stringify(draft))
  return key
}

export function loadDraft(key: string | null | undefined): PulseDraft | null {
  if (!key) return null
  const raw = sessionStorage.getItem(PREFIX + key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as PulseDraft
  } catch {
    return null
  }
}

/** Reads, applies `updater`, writes back, and returns the result — null if
 *  the draft is gone (e.g. the tab was closed and reopened). */
export function updateDraft(
  key: string,
  updater: (draft: PulseDraft) => PulseDraft,
): PulseDraft | null {
  const current = loadDraft(key)
  if (!current) return null
  const next = updater(current)
  sessionStorage.setItem(PREFIX + key, JSON.stringify(next))
  return next
}

export function clearDraft(key: string): void {
  sessionStorage.removeItem(PREFIX + key)
}
