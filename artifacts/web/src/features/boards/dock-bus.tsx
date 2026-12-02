import { createContext } from "react"

/**
 * The Studio dock bus: any Ask entry point rendered inside a DockFrame — a
 * tile's Munim button, the board header's, Munim's-read follow-up — opens the
 * docked panel instead of navigating to the /ask tab. `null` tile means
 * whole-board context. Outside a DockFrame the context itself is null and
 * callers fall back to the old navigate-to-/ask flow (pulse pages, etc.).
 */
export const DockBus = createContext<
  ((tile: { ref: string; label: string } | null) => void) | null
>(null)

/**
 * A verified tile edit being previewed ON the board (design ruling §3:
 * verify → preview → approve happens on the tile, chat only points at it).
 * `cardId` null = a brand-new tile, previewed as a ghost at the end of the
 * grid. The answer is the code-executed proposal — the board's stored card
 * is untouched until onApprove.
 */
export interface TilePreviewState {
  cardId: string | null
  title: string
  /** The proposed AskAnswer (typed loosely here to keep boards ↛ ask deps). */
  answer: unknown
  busy: boolean
  onApprove: () => void
  onDiscard: () => void
}

/**
 * The studio's shared board-side state: the active on-tile preview, and which
 * tile the dock's context has focused (drives Focus mode — the grid collapses
 * to a thumbnail rail around that tile). Null outside a DockFrame; consumers
 * then keep their non-studio behavior.
 */
export const StudioBus = createContext<{
  preview: TilePreviewState | null
  setPreview: (p: TilePreviewState | null) => void
  /** Card id parsed from the dock's tile context (`slug:cardId` refs only). */
  focusCardId: string | null
  /** "← Back to board" — drops the tile context, dock goes whole-board. */
  clearFocus: () => void
  /** Focus a different tile from the thumbnail rail. */
  focusTile: (tile: { ref: string; label: string }) => void
} | null>(null)
