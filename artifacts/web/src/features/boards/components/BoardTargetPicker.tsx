/**
 * BoardTargetPicker — the board adapter over TargetPicker (board-picker
 * design §2.9). Turns useBoardTargets' ranking into groups; the hosts
 * (InlineBoardTarget's popover/sheet, BoardPickerDialog) add only chrome.
 */
import * as React from "react"
import type { BoardSummary } from "../api"
import { boardTargetGroups, type BoardTargets } from "../lib/board-targets"
import { TargetPicker, type TargetPickerHandle } from "./TargetPicker"

export interface BoardCreateOptions {
  private: boolean
  /** The suggested board's function label, so the new board lands beside it. */
  section?: string
}

export const BoardTargetPicker = React.forwardRef<
  TargetPickerHandle,
  {
    targets: BoardTargets
    /** Row test ids: `${prefix}${slug}` — board-proposal-option- / board-picker-option-. */
    testIdPrefix: string
    /** Off for Move: no create row. */
    allowCreate: boolean
    /** The card title — the new board's prefilled name. */
    defaultName: string
    busy?: boolean
    createBusy?: boolean
    onPick: (board: BoardSummary) => void
    onCreate?: (name: string, opts: BoardCreateOptions) => void
  }
>(function BoardTargetPicker({ targets, testIdPrefix, allowCreate, defaultName, busy, createBusy, onPick, onCreate }, ref) {
  const { groups, searchable, highlightedId } = React.useMemo(
    () => boardTargetGroups({ editable: targets.editable, ranked: targets.ranked, testIdPrefix }),
    [targets.editable, targets.ranked, testIdPrefix],
  )
  const n = targets.editable.length
  const section = targets.primary?.board.section
  return (
    <TargetPicker
      ref={ref}
      groups={groups}
      highlightedId={highlightedId}
      searchable={searchable}
      searchPlaceholder="Find a board…"
      listLabel="Boards"
      noun="board"
      footer={`${n} board${n === 1 ? "" : "s"} you can edit`}
      busy={busy}
      onPick={(slug) => {
        const b = targets.editable.find((x) => x.slug === slug)
        if (b) onPick(b)
      }}
      create={
        allowCreate && onCreate
          ? {
              rowLabel: "New board",
              defaultName,
              nameLabel: "Board name",
              submitLabel: "Create and add",
              privateLabel: "Only I can see this board",
              busy: createBusy,
              onCreate: (name, opts) => onCreate(name, { private: opts.private, ...(section ? { section } : {}) }),
            }
          : undefined
      }
    />
  )
})
