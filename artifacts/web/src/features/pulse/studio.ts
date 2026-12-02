/**
 * Pulse Studio state — the pulse page's half of the board `DockFrame`
 * (docs/design/pulse-studio/README.md, "State"):
 *
 *   dockOpen         per session
 *   configCollapsed  persisted per pulse (localStorage) once the user has
 *                    toggled it; before that, auto-collapsed below xl when
 *                    the dock opens (OPEN-QUESTIONS §2 — "a persisted user
 *                    toggle wins")
 *   context          {pulse} | {card, cardId} | {wa, cardId}
 *   preview          a verified proposal being previewed ON the digest card
 *                    (cardId null = a ghost card at the end) — page state,
 *                    never written to the pulse until Approve
 *
 * Any entry point sets dockOpen + context (and may seed/submit the composer);
 * close keeps the thread and clears nothing; "whole pulse" only changes the
 * context. The thread itself belongs to EditChatPanel.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import type { EditChatPanelHandle } from "@/features/ask/components/EditChatPanel"

export type PulseDockContext = { kind: "pulse" } | { kind: "card"; cardId: string } | { kind: "wa"; cardId: string }

export interface CardPreviewState {
  /** null = a brand-new card, previewed as a ghost at the end of the digest. */
  cardId: string | null
  title: string
  kind: "answer" | "report" | "tile"
  reportType?: string | null
  cardSpec: unknown
  /** The card's CURRENT answer, for the struck/NEW row tags on the preview. */
  currentAnswer?: unknown
  busy: boolean
  onApprove: () => void
  onDiscard: () => void
}

export interface OpenOptions {
  /** Pre-fill the composer, cursor at the end, nothing sent. */
  seed?: string
  /** Send this as if typed. */
  send?: string
}

export function collapsedKey(pulseId: string): string {
  return `pulse-dock-config-collapsed:${pulseId}`
}

/**
 * A proposal that is previewing but not yet approved survives a refresh or a
 * trip away from the page (Abhishek, 2-Sep: "let it stay in the draft
 * stage"). Stored per pulse; cleared on Approve / Add / Discard. The digest
 * and the send never see it — only this page does.
 */
export interface StoredPreview {
  /** null = a new card (ghost); otherwise the card being replaced. */
  cardId: string | null
  title: string
  write: { title: string; kind?: string; reportType?: string | null; cardSpec?: unknown }
  currentAnswer?: unknown
}

export function previewKey(pulseId: string): string {
  return `pulse-dock-preview:${pulseId}`
}

export function readStoredPreview(pulseId: string): StoredPreview | null {
  try {
    const raw = localStorage.getItem(previewKey(pulseId))
    if (!raw) return null
    const p = JSON.parse(raw) as StoredPreview
    return p && typeof p === "object" && p.write && typeof p.write.title === "string" ? p : null
  } catch {
    return null
  }
}

export function writeStoredPreview(pulseId: string, p: StoredPreview | null) {
  try {
    if (p) localStorage.setItem(previewKey(pulseId), JSON.stringify(p))
    else localStorage.removeItem(previewKey(pulseId))
  } catch {
    /* private mode — the preview just doesn't survive a refresh */
  }
}

/**
 * "Undo that" — the stack of cards an approve replaced, per pulse, newest
 * last. No pulse spec versions yet (OPEN-QUESTIONS §7): each entry is a
 * snapshot of the card as it was before the edit, and undo re-PATCHes it.
 * Persisted so an edit approved before a reload can still be undone (live
 * test, 3-Sep: the per-session ref was empty after a refresh). Capped at
 * UNDO_CAP; entries for a card that no longer exists are dropped on read.
 */
export interface UndoEntry {
  cardId: string
  title: string
  /** The CardWrite that was replaced — re-PATCHing it is the undo. */
  card: StoredCardWrite
  /** ISO timestamp of the approve that pushed it. */
  at: string
}

export type StoredCardWrite = StoredPreview["write"]

export const UNDO_CAP = 5

export function undoKey(pulseId: string): string {
  return `pulse-dock-undo:${pulseId}`
}

function isUndoEntry(e: unknown): e is UndoEntry {
  const u = e as UndoEntry | null
  return Boolean(u && typeof u === "object" && typeof u.cardId === "string" && u.card && typeof u.card.title === "string")
}

export function readUndoStack(pulseId: string): UndoEntry[] {
  try {
    const raw = localStorage.getItem(undoKey(pulseId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter(isUndoEntry) : []
  } catch {
    return []
  }
}

export function writeUndoStack(pulseId: string, entries: UndoEntry[]) {
  try {
    if (entries.length) localStorage.setItem(undoKey(pulseId), JSON.stringify(entries))
    else localStorage.removeItem(undoKey(pulseId))
  } catch {
    /* private mode — undo just doesn't survive a refresh */
  }
}

/** Record what an approve replaced. Newest last; the oldest falls off past the cap. */
export function pushUndo(pulseId: string, entry: UndoEntry) {
  writeUndoStack(pulseId, [...readUndoStack(pulseId), entry].slice(-UNDO_CAP))
}

/**
 * Take the newest entry whose card still exists (`liveCardIds`); entries for
 * cards that are gone are discarded on the way. null = nothing to undo.
 */
export function popUndo(pulseId: string, liveCardIds: Iterable<string>): UndoEntry | null {
  const live = new Set(liveCardIds)
  const stack = readUndoStack(pulseId).filter((e) => live.has(e.cardId))
  const last = stack.pop() ?? null
  writeUndoStack(pulseId, stack)
  return last
}

/** A card was removed — its snapshots have nothing to restore into. */
export function dropUndoForCard(pulseId: string, cardId: string) {
  writeUndoStack(
    pulseId,
    readUndoStack(pulseId).filter((e) => e.cardId !== cardId),
  )
}

/** The pulse was deleted — every entry (and a pending preview) goes with it. */
export function clearPulseStorage(pulseId: string) {
  writeUndoStack(pulseId, [])
  writeStoredPreview(pulseId, null)
}

/** Where the previewed card renders — the scroll target and the ring. */
export function previewElementId(cardId: string | null): string {
  return cardId ? `pulse-card-${cardId}` : "pulse-card-ghost"
}

export function scrollToPreview(cardId: string | null) {
  if (typeof document === "undefined") return
  document.getElementById(previewElementId(cardId))?.scrollIntoView?.({ behavior: "smooth", block: "start" })
}

/** Below Tailwind's xl the three panes leave the preview ~250px; the digest
 *  tables declare a 520px minimum, so config folds to the rail by default. */
export const AUTO_COLLAPSE_BELOW_PX = 1280

/** "1" / "0" once the user has toggled the rail; null = no preference yet. */
function readPreference(pulseId: string): "1" | "0" | null {
  try {
    const v = localStorage.getItem(collapsedKey(pulseId))
    return v === "1" || v === "0" ? v : null
  } catch {
    return null
  }
}

function writePreference(pulseId: string, v: boolean) {
  try {
    localStorage.setItem(collapsedKey(pulseId), v ? "1" : "0")
  } catch {
    /* private mode — the rail just doesn't persist */
  }
}

function initialCollapsed(pulseId: string): { collapsed: boolean; auto: boolean } {
  const pref = readPreference(pulseId)
  if (pref !== null) return { collapsed: pref === "1", auto: false }
  const narrow = typeof window !== "undefined" && window.innerWidth < AUTO_COLLAPSE_BELOW_PX
  return { collapsed: narrow, auto: narrow }
}

export function usePulseStudio(pulseId: string) {
  const [dockOpen, setDockOpen] = useState(false)
  const [context, setContext] = useState<PulseDockContext>({ kind: "pulse" })
  const [configCollapsed, setCollapsed] = useState(false)
  /** Collapsed for space, not by the user — drives the chevron's tooltip. */
  const [autoCollapsed, setAutoCollapsed] = useState(false)
  const [preview, setPreview] = useState<CardPreviewState | null>(null)
  /** cardId → how many approved edits this session (drives "UPDATED · vN"). */
  const [applied, setApplied] = useState<Record<string, number>>({})
  const handleRef = useRef<EditChatPanelHandle | null>(null)
  const pendingRef = useRef<OpenOptions | null>(null)
  const [openNonce, setOpenNonce] = useState(0)
  // Mirrors for open()'s gate — it must read the LIVE preview and context,
  // not the render they were captured in.
  const previewRef = useRef<CardPreviewState | null>(null)
  previewRef.current = preview
  const contextRef = useRef<PulseDockContext>(context)
  contextRef.current = context

  // The dock mounts on open; its handle exists by the time this effect runs
  // (child layout effects commit first). Seed/submit the pending entry-point
  // action then, once, so "Redraw" and the add-card chip land in the thread.
  useEffect(() => {
    if (!dockOpen) return
    const pending = pendingRef.current
    const h = handleRef.current
    if (!pending || !h) return
    pendingRef.current = null
    if (pending.send) h.submit(pending.send)
    else if (pending.seed) h.seedComposer(pending.seed)
  }, [dockOpen, openNonce])

  const open = useCallback(
    (ctx: PulseDockContext, opts?: OpenOptions) => {
      // One card at a time (Abhishek, 2-Sep): while a proposal is previewing,
      // the context stays on it — approve or discard first. The dock still
      // opens, and the page scrolls back to the card that needs the decision.
      const pending = previewRef.current
      const cur = contextRef.current
      const sameContext =
        ctx.kind === cur.kind && (ctx.kind === "pulse" || (cur.kind !== "pulse" && ctx.cardId === cur.cardId))
      if (pending && !sameContext) {
        toast(`Approve or discard the change previewing on “${pending.title}” first — one card at a time.`)
        scrollToPreview(pending.cardId)
        setDockOpen(true)
        return
      }
      setContext(ctx)
      setDockOpen((was) => {
        if (!was) {
          const init = initialCollapsed(pulseId)
          setCollapsed(init.collapsed)
          setAutoCollapsed(init.auto)
        }
        return true
      })
      if (opts && (opts.seed || opts.send)) {
        pendingRef.current = opts
        setOpenNonce((n) => n + 1)
      }
    },
    [pulseId],
  )

  const close = useCallback(() => {
    setDockOpen(false)
    // Closing the dock always restores full config (Decision 3) — on screen;
    // the user's persisted preference is kept for the next open.
    setCollapsed(false)
    setAutoCollapsed(false)
  }, [])

  const toggleCollapsed = useCallback(() => {
    setCollapsed((v) => {
      writePreference(pulseId, !v)
      return !v
    })
    setAutoCollapsed(false)
  }, [pulseId])

  const widen = useCallback(() => setContext({ kind: "pulse" }), [])

  const markApplied = useCallback((cardId: string) => {
    setApplied((a) => ({ ...a, [cardId]: (a[cardId] ?? 0) + 1 }))
  }, [])

  /** "Undo that" put the previous card back — the UPDATED badge steps back
   *  too (live test, 2-Sep: it stayed at v2 after the undo). */
  const markRestored = useCallback((cardId: string) => {
    setApplied((a) => {
      const n = (a[cardId] ?? 0) - 1
      const next = { ...a }
      if (n <= 0) delete next[cardId]
      else next[cardId] = n
      return next
    })
  }, [])

  return {
    dockOpen,
    context,
    configCollapsed: dockOpen && configCollapsed,
    autoCollapsed: dockOpen && configCollapsed && autoCollapsed,
    preview,
    applied,
    handleRef,
    open,
    close,
    toggleCollapsed,
    widen,
    setPreview,
    markApplied,
    markRestored,
    contextCardId: context.kind === "pulse" ? null : context.cardId,
  }
}

export type PulseStudio = ReturnType<typeof usePulseStudio>
