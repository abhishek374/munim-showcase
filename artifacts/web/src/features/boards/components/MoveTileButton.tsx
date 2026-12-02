/**
 * "Move to another board…" tile-menu action.
 *
 * uuid answer tiles only (AnswerTile in Board.tsx renders exclusively board_
 * card rows) — template/spec tiles (SpecBoard's component-registry tiles) are
 * read-only by design and never get this button. Opens the SAME board picker
 * "Add to a board" uses (BoardPickerDialog), per the standing rule that a
 * board target is chosen in exactly one place. On confirm, moves the card
 * (same cardId — see POST .../move) and shows an Undo toast that moves it
 * straight back.
 */
import { useState } from "react"
import { toast } from "sonner"
import { FolderInput } from "lucide-react"
import { useAuthUserId } from "@/features/auth/context/AuthContext"
import { BoardPickerDialog } from "./BoardPickerDialog"
import { useMoveCardToBoard, type BoardSummary } from "../api"
import { recordBoardTarget } from "../lib/board-targets"

export function MoveTileButton({
  slug,
  cardId,
  title,
}: {
  /** The tile's CURRENT board slug. */
  slug: string
  cardId: string
  title: string
}) {
  const [open, setOpen] = useState(false)
  const move = useMoveCardToBoard()
  const userId = useAuthUserId()

  function moveTo(target: BoardSummary, fromSlug: string) {
    move.mutate(
      { slug: fromSlug, cardId, toBoardId: target.id },
      {
        onSuccess: () => {
          setOpen(false)
          recordBoardTarget(userId, target.slug)
          toast(`Moved “${title}” to ${target.title}`, {
            action: {
              label: "Undo",
              onClick: () =>
                move.mutate(
                  { slug: target.slug, cardId, toBoardId: fromSlug },
                  {
                    onSuccess: () => toast("Move undone"),
                    onError: () => toast("Couldn't undo the move"),
                  },
                ),
            },
          })
        },
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't move the tile"),
      },
    )
  }

  return (
    <>
      <button
        aria-label="Move tile to another board"
        title="Move to another board…"
        onClick={() => setOpen(true)}
        disabled={move.isPending}
        className="rounded-[6px] p-1 transition-colors"
        style={{ color: move.isPending ? "var(--acc)" : "var(--mut2)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
      >
        <FolderInput className="w-3.5 h-3.5" />
      </button>
      <BoardPickerDialog
        open={open}
        onOpenChange={setOpen}
        title="Move to another board"
        excludeSlug={slug}
        allowCreate={false}
        onPick={(b) => moveTo(b, slug)}
        pickBusy={move.isPending}
      />
    </>
  )
}
