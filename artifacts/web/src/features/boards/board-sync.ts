/**
 * Multi-user plumbing for board writes.
 *
 * 1. Revision-aware requests. Every board write sends `expectedRevision` —
 *    the revision this browser loaded (from the query cache). The server
 *    answers 409 { code: "revision_conflict", board } when someone else wrote
 *    first; that becomes a BoardConflictError carrying the live board and a
 *    `retry` that resends WITHOUT the check (the explicit "overwrite").
 *
 * 2. A conflict bus. Any mutation anywhere (tile grid, header rename, dock)
 *    raises the conflict here; BoardConflictDialog, mounted once on the board
 *    page, shows "changed by X — Reload / Overwrite". Mutations that do not
 *    want the dialog can catch the error themselves first.
 *
 * 3. Cross-tab sync. The same account with five tabs open used to have five
 *    stale copies of a board, each ready to conflict with the others. A
 *    BroadcastChannel tells sibling tabs which board changed so they refetch
 *    (and drop their stale revision) before the user touches anything.
 */
import { useEffect } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export interface ConflictBoard {
  slug: string
  revision: number
  title: string
  ownerEmail?: string | null
  [k: string]: unknown
}

export class BoardConflictError extends Error {
  constructor(
    readonly slug: string,
    readonly board: ConflictBoard | null,
    readonly currentRevision: number,
    /** Resend the same write without the revision check. */
    readonly retry: () => Promise<unknown>,
  ) {
    super("This board changed since you loaded it")
    this.name = "BoardConflictError"
  }
}

export class BoardForbiddenError extends Error {
  constructor(
    readonly slug: string,
    readonly ownerEmail: string | null,
    message: string,
  ) {
    super(message)
    this.name = "BoardForbiddenError"
  }
}

/** The revision this browser last loaded for a board, from the query cache. */
export function cachedRevision(qc: QueryClient, slug: string): number | undefined {
  const detail = qc.getQueryData<{ revision?: number }>(["board", slug])
  if (typeof detail?.revision === "number") return detail.revision
  const list = qc.getQueryData<{ boards?: { slug: string; revision?: number }[] }>(["boards"])
  const row = list?.boards?.find((b) => b.slug === slug)
  return typeof row?.revision === "number" ? row.revision : undefined
}

export interface BoardWriteRequest {
  qc: QueryClient
  slug: string
  method: "POST" | "PUT" | "PATCH" | "DELETE"
  /** Path under /api/boards/<slug>; "" for the board itself. */
  path?: string
  body?: Record<string, unknown>
  /** false = never send expectedRevision (refresh, pin — nothing to conflict). */
  checkRevision?: boolean
  fallbackError: string
}

/**
 * One request shape for every board write. On 409 revision_conflict the
 * cache is primed with the server's board (so a plain re-render already shows
 * the other person's change) and a BoardConflictError is thrown with a retry
 * that overwrites.
 */
export async function boardWrite<T>(req: BoardWriteRequest, force = false): Promise<T> {
  const { qc, slug, method, path = "", body, checkRevision = true, fallbackError } = req
  const expectedRevision = !force && checkRevision ? cachedRevision(qc, slug) : undefined
  const payload = body || expectedRevision !== undefined ? { ...(body ?? {}), ...(expectedRevision !== undefined ? { expectedRevision } : {}) } : undefined
  const r = await fetch(`${BASE}/api/boards/${slug}${path}`, {
    method,
    credentials: "include",
    headers: payload ? { "Content-Type": "application/json" } : undefined,
    body: payload ? JSON.stringify(payload) : undefined,
  })
  const parsed = (await r.json().catch(() => null)) as
    | { error?: string; code?: string; board?: ConflictBoard; currentRevision?: number; ownerEmail?: string | null }
    | null
  if (r.ok) return parsed as T
  if (r.status === 409 && parsed?.code === "revision_conflict") {
    if (parsed.board) qc.setQueryData(["board", slug], (old: unknown) => ({ ...(old as object), ...parsed.board }))
    throw new BoardConflictError(slug, parsed.board ?? null, parsed.currentRevision ?? -1, () =>
      boardWrite<T>(req, true),
    )
  }
  if (r.status === 403 && parsed?.code === "forbidden") {
    throw new BoardForbiddenError(slug, parsed.ownerEmail ?? null, parsed.error ?? fallbackError)
  }
  throw new Error(parsed?.error ?? fallbackError)
}

// ── Conflict bus ─────────────────────────────────────────────────────────────

export interface PendingConflict {
  error: BoardConflictError
  /** What to do once the retry (overwrite) succeeds. */
  onResolved?: () => void
}

type Listener = (c: PendingConflict | null) => void
const _listeners = new Set<Listener>()
let _pending: PendingConflict | null = null

export function raiseConflict(error: BoardConflictError, onResolved?: () => void): void {
  _pending = { error, onResolved }
  for (const l of _listeners) l(_pending)
}

export function clearConflict(): void {
  _pending = null
  for (const l of _listeners) l(null)
}

export function subscribeConflicts(l: Listener): () => void {
  _listeners.add(l)
  l(_pending)
  return () => {
    _listeners.delete(l)
  }
}

/** Route a mutation error: conflicts go to the dialog, everything else to
 *  the caller's toast. Returns true when the dialog took it. */
export function handleBoardError(err: unknown, onResolved?: () => void): boolean {
  if (err instanceof BoardConflictError) {
    raiseConflict(err, onResolved)
    return true
  }
  return false
}

// ── Cross-tab sync ───────────────────────────────────────────────────────────

const CHANNEL = "munim-boards"
let _channel: BroadcastChannel | null = null
function channel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null
  if (!_channel) {
    try {
      _channel = new BroadcastChannel(CHANNEL)
    } catch {
      return null
    }
  }
  return _channel
}

/** Tell sibling tabs this board changed. Called after every successful write. */
export function announceBoardChange(slug: string): void {
  try {
    channel()?.postMessage({ type: "board-changed", slug })
  } catch {
    /* BroadcastChannel unavailable — nothing to sync */
  }
}

/** Refetch a board's queries when another tab of this browser changed it. */
export function useCrossTabBoardSync(): void {
  const qc = useQueryClient()
  useEffect(() => {
    const ch = channel()
    if (!ch) return
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; slug?: string } | null
      if (msg?.type !== "board-changed") return
      qc.invalidateQueries({ queryKey: ["boards"] })
      if (msg.slug) {
        qc.invalidateQueries({ queryKey: ["board", msg.slug] })
        qc.invalidateQueries({ queryKey: ["board-versions", msg.slug] })
      }
    }
    ch.addEventListener("message", onMessage)
    return () => ch.removeEventListener("message", onMessage)
  }, [qc])
}

/** Invalidate this tab's queries AND tell the other tabs. */
export function afterBoardWrite(qc: QueryClient, slug: string, extraSlug?: string): void {
  qc.invalidateQueries({ queryKey: ["board", slug] })
  qc.invalidateQueries({ queryKey: ["board-versions", slug] })
  qc.invalidateQueries({ queryKey: ["boards"] })
  if (extraSlug) {
    qc.invalidateQueries({ queryKey: ["board", extraSlug] })
    qc.invalidateQueries({ queryKey: ["board-versions", extraSlug] })
  }
  announceBoardChange(slug)
  if (extraSlug) announceBoardChange(extraSlug)
}
