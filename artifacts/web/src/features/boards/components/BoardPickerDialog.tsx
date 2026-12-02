/**
 * Board picker dialog — "…" → Add to a board, and the tile menu's "Move to
 * another board". The dialog host of the ONE board list (BoardTargetPicker on
 * TargetPicker, board-picker design §2.9): the same ranking, search, groups
 * and create row as the answer strip's popover; only the title bar differs.
 * Picking a row commits at once — there is no separate confirm step.
 */
import * as React from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { BoardSummary } from "../api"
import { useBoardTargets, type BoardTargetSuggestion } from "../lib/board-targets"
import { BoardTargetPicker, type BoardCreateOptions } from "./BoardTargetPicker"
import type { TargetPickerHandle } from "./TargetPicker"

export function BoardPickerDialog({
  open,
  onOpenChange,
  title = "Add to a board",
  excludeSlug,
  allowCreate = true,
  onPick,
  pickBusy,
  onCreate,
  createBusy,
  defaultName = "",
  question,
  originSlug,
  similar,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: string
  /** Hide this board — the tile's current board, when moving it. */
  excludeSlug?: string
  /** Off for Move: no create row. */
  allowCreate?: boolean
  onPick: (board: BoardSummary) => void
  pickBusy?: boolean
  onCreate?: (name: string, opts: BoardCreateOptions) => void
  createBusy?: boolean
  /** The card title — the new board's prefilled name. */
  defaultName?: string
  /** A board named in it ranks first. */
  question?: string
  /** The conversation's origin board. */
  originSlug?: string | null
  /** Server-ranked suggestions (POST /api/boards/suggest). */
  similar?: BoardTargetSuggestion[] | null
}) {
  const targets = useBoardTargets({ question, originSlug, similar, excludeSlug })
  const pickerRef = React.useRef<TargetPickerHandle>(null)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        onEscapeKeyDown={(e) => {
          // Esc in the create sub-state goes back to the list, not out.
          if (pickerRef.current?.back()) e.preventDefault()
        }}
        className="sm:max-w-[420px] p-0 gap-0 overflow-hidden"
        style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
      >
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle className="text-base">{title}</DialogTitle>
        </DialogHeader>
        <div className="border-t" style={{ borderColor: "var(--rule)" }}>
          {targets.loading ? (
            <div className="px-4 py-3 text-[12.5px]" style={{ color: "var(--mut)" }}>
              Loading boards…
            </div>
          ) : (
            <BoardTargetPicker
              ref={pickerRef}
              targets={targets}
              testIdPrefix="board-picker-option-"
              allowCreate={allowCreate && Boolean(onCreate)}
              defaultName={defaultName}
              busy={pickBusy}
              createBusy={createBusy}
              onPick={onPick}
              onCreate={onCreate}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
