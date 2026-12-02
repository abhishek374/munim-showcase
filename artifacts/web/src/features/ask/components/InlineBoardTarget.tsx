/**
 * The answer's board strip — shown ONLY when the answer carries a board
 * proposal (the user asked to add it; Decision 1, 15-Sep: the tool proposes
 * the CARD, the user picks the board). Board-picker design §1:
 *
 *   BOARD CARD  Net Sales by Store · last 7 days
 *   [ Add to Sales Deep Dive ]   3 similar tiles         Change board ▾
 *
 * One primary action — the board Munim thinks the card belongs on, with the
 * reason printed — and "Change board", which opens the searchable picker
 * (popover on desktop, bottom sheet under 640px). Nothing is added until a
 * click; the click is the pick. With no board the user can edit, creating one
 * is the primary action. The confirmation that replaces this strip is
 * AnswerCard's (TargetConfirmation), shared with the "…" path.
 */
import * as React from "react"
import { ChevronDown, LayoutGrid, Plus } from "lucide-react"
import type { BoardSummary } from "@/features/boards/api"
import { useBoardTargets, type BoardTargetSuggestion } from "@/features/boards/lib/board-targets"
import { BoardTargetPicker, type BoardCreateOptions } from "@/features/boards/components/BoardTargetPicker"
import { PickerSurface } from "@/features/boards/components/PickerSurface"
import type { TargetPickerHandle } from "@/features/boards/components/TargetPicker"

/** How the pick was made — the primary guess, or a row in the picker. */
export type AddVia = "primary" | "picker"

const NAME_MAX = 60

export function InlineBoardTarget({
  cardTitle,
  question,
  originSlug,
  candidates,
  busy,
  onAdd,
  onCreate,
}: {
  cardTitle: string
  /** The user's question — a board named in it ranks first. */
  question: string
  /** The conversation's origin board (threadContext board / tile). */
  originSlug?: string | null
  /** boardProposal.candidates — the server's ranking, similar tiles included. */
  candidates?: BoardTargetSuggestion[] | null
  busy: boolean
  onAdd: (board: BoardSummary, via: AddVia) => void
  onCreate: (name: string, opts: BoardCreateOptions) => void
}) {
  const targets = useBoardTargets({ question, originSlug, similar: candidates })
  const [open, setOpen] = React.useState(false)
  const pickerRef = React.useRef<TargetPickerHandle>(null)
  const [name, setName] = React.useState(cardTitle.slice(0, NAME_MAX))
  const primary = targets.primary

  const btn = "text-[12px] font-semibold px-[11px] py-1.5 rounded-[8px] inline-flex items-center gap-1.5 disabled:opacity-60"
  const primaryStyle = { background: "var(--acc)", color: "#fff" }

  return (
    <div
      data-testid="board-proposal-strip"
      data-no-print
      role="group"
      aria-label="Add this card to a board"
      aria-busy={busy || undefined}
      className="flex flex-col gap-[7px] px-4 md:px-5 py-2.5 border-t"
      style={{ borderColor: "var(--rule)", background: "var(--hov)" }}
    >
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="kicker">Board card</span>
        <span className="text-[12.5px] font-medium truncate" style={{ color: "var(--ink)" }}>
          {cardTitle}
        </span>
      </div>

      {targets.loading ? (
        <div>
          <button disabled className={btn} style={primaryStyle}>
            Loading boards…
          </button>
        </div>
      ) : !primary ? (
        // No board the user can edit: create is the primary action, inline.
        <div className="flex items-center gap-2 flex-wrap">
          <input
            aria-label="New board name"
            value={name}
            maxLength={NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            className="flex-1 min-w-[180px] text-[12.5px] px-2.5 py-1.5 rounded-[8px] border outline-none"
            style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
          />
          <button
            onClick={() => onCreate(name.trim() || cardTitle.slice(0, NAME_MAX), { private: false })}
            disabled={busy}
            className={btn}
            style={primaryStyle}
          >
            <Plus className="w-3 h-3" aria-hidden />
            {busy ? "Creating…" : "Create a board with this card"}
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 flex-wrap">
          <button onClick={() => onAdd(primary.board, "primary")} disabled={busy} className={btn} style={primaryStyle}>
            {busy ? "Adding…" : `Add to ${primary.board.title}`}
          </button>
          {primary.reason && (
            <span data-testid="board-proposal-reason" className="text-[11.5px] inline-flex items-center gap-[5px]" style={{ color: "var(--mut)" }}>
              <LayoutGrid className="w-3 h-3" style={{ color: "var(--mut2)" }} aria-hidden />
              {primary.reason}
            </span>
          )}
          <PickerSurface
            open={open}
            onOpenChange={setOpen}
            label="Choose a board"
            pickerRef={pickerRef}
            trigger={
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={open}
                className="ml-auto text-[12px] px-2 py-[5px] rounded-[8px] border border-transparent inline-flex items-center gap-1 aria-expanded:bg-[var(--surface)] aria-expanded:border-[var(--rule2)]"
                style={{ color: "var(--mut)" }}
              >
                Change board
                <ChevronDown className="w-3 h-3" aria-hidden />
              </button>
            }
          >
            <BoardTargetPicker
              ref={pickerRef}
              targets={targets}
              testIdPrefix="board-proposal-option-"
              allowCreate
              defaultName={cardTitle.slice(0, NAME_MAX)}
              busy={busy}
              createBusy={busy}
              onPick={(b) => {
                setOpen(false)
                onAdd(b, "picker")
              }}
              onCreate={(n, o) => {
                setOpen(false)
                onCreate(n, o)
              }}
            />
          </PickerSurface>
        </div>
      )}
    </div>
  )
}
