/**
 * The in-place confirmation after a pick (board-picker design §2.7):
 * "✓ Added to <target> · Open board · Undo". Same strip container as the
 * suggestion it replaces, announced politely. Undo is offered for 30 s, then
 * drops away and leaves "Added to … · Open board". Every path that adds a card
 * from an answer — the strip, "…" → Add to a board, Add to a pulse… — ends
 * here, never in a toast.
 */
import * as React from "react"
import { Check } from "lucide-react"

export interface TargetDone {
  kind: "added" | "created"
  /** The board / pulse name. */
  name: string
  href: string
}

export const UNDO_WINDOW_MS = 30_000

export function TargetConfirmation({
  done,
  openLabel,
  onOpen,
  onUndo,
  undoBusy,
  testId,
}: {
  done: TargetDone
  /** "Open board" / "Open pulse". */
  openLabel: string
  onOpen: (href: string) => void
  /** Omitted: no Undo (e.g. a just-created board). */
  onUndo?: () => void
  undoBusy?: boolean
  testId: string
}) {
  const [undoable, setUndoable] = React.useState(Boolean(onUndo))
  const canUndo = Boolean(onUndo)
  React.useEffect(() => {
    setUndoable(canUndo)
    if (!canUndo) return
    const t = window.setTimeout(() => setUndoable(false), UNDO_WINDOW_MS)
    return () => window.clearTimeout(t)
  }, [done, canUndo])

  return (
    <div
      data-testid={testId}
      data-no-print
      role="status"
      aria-live="polite"
      aria-busy={undoBusy || undefined}
      className="flex items-center gap-1.5 flex-wrap px-4 md:px-5 py-2.5 border-t text-[12.5px]"
      style={{ borderColor: "var(--rule)", background: "var(--hov)", color: "var(--mut)" }}
    >
      <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: "var(--pos)" }}>
        <Check className="w-3.5 h-3.5" aria-hidden />
        {done.kind === "created" ? (
          <span>
            Created “<b style={{ color: "var(--ink)", fontWeight: 600 }}>{done.name}</b>” and added this
          </span>
        ) : (
          <span>
            Added to <b style={{ color: "var(--ink)", fontWeight: 600 }}>{done.name}</b>
          </span>
        )}
      </span>
      <span aria-hidden style={{ color: "var(--mut2)" }}>
        ·
      </span>
      <a
        href={done.href}
        onClick={(e) => {
          e.preventDefault()
          onOpen(done.href)
        }}
        className="font-medium underline underline-offset-2"
        style={{ color: "var(--acc)" }}
      >
        {openLabel}
      </a>
      {onUndo && undoable && (
        <button
          type="button"
          onClick={onUndo}
          disabled={undoBusy}
          className="ml-auto text-[12px] underline underline-offset-2 disabled:opacity-60"
          style={{ color: "var(--mut)" }}
        >
          {undoBusy ? "Undoing…" : "Undo"}
        </button>
      )}
    </div>
  )
}
