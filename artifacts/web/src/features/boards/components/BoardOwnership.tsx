/**
 * The board's "⋯" menu — one control in the header's status row instead of a
 * strip of chips (Owned by · Public · Save a copy · Transfer).
 *
 * Three groups, top to bottom, each a different KIND of thing (16-Sep-2026
 * review — the menu had grown by accretion and read as a list of unrelated
 * rows):
 *
 *   status        : who owns it, public or private. A label, not an action —
 *                   first, because it is what you check before you act.
 *   This board    : actions on the board record inside Munim — Make private /
 *                   public and Transfer to… (editors), Duplicate to my boards
 *                   (everyone: a private board of your own, the Tableau move
 *                   instead of editing someone else's).
 *   Export        : actions on the rendered page that leave Munim — Print /
 *                   Save as PDF. Kept structurally apart from Duplicate
 *                   because "Save a copy" and "Save as PDF" read as the same
 *                   verb; one makes a board, the other makes a file.
 *
 * Grouped-table density (Open / Collapsed) used to live here too. It was
 * removed with the SectionsContext behind it: each grouped tile keeps its own
 * ± outline toggles and its design defaults, which is the control next to
 * what it drives (BOARD-DESIGN-GUIDELINES §7).
 *
 * What stays OUTSIDE the menu is state you should see without opening it:
 * a "View only" chip when you cannot edit, a "Private" chip when only you
 * and admins can see the board, and — for an admin editing someone else's
 * board — a standing warning rather than a modal on every click.
 */
import { useState } from "react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { Copy, Globe, Lock, MoreHorizontal, Printer, UserRoundPlus } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useWorkspaceUsers } from "@/features/pulse/pulses-api"
import { handleBoardError, useDuplicateBoard, useTransferBoard, useUpdateBoard } from "@/features/boards/api"
import { finishPrint, preparePrint } from "@/lib/print-prepare"

export interface OwnershipBoard {
  slug: string
  title: string
  isSystem?: boolean
  ownerEmail?: string | null
  visibility?: "public" | "private" | string
  canEdit?: boolean
  isOwner?: boolean
  viewerIsAdmin?: boolean
}

const chip = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"

/**
 * Print / Save as PDF.
 *
 * The filename: Chrome's own "Save as PDF" destination proposes the DOCUMENT
 * TITLE as the filename, and ours is the app-wide "Munim" on every route, so
 * the board's name and today's date are swapped in for the print — verified
 * 16-Sep-2026: "Sales Deep Dive — Munim — 2026-09-16.pdf" landed in Downloads
 * with exactly this title, and the same string sits in the PDF metadata of a
 * print through Windows' "Microsoft Print to PDF" printer too. That printer's
 * own "Save Print Output As" box does NOT read the job title (it names the
 * file itself), which is a driver behaviour and not something the page can
 * change — pick "Save as PDF" in Chrome's Destination list to get the name.
 * `afterprint` restores the real title, and it fires whether the dialog was
 * used or cancelled. The timeout is the belt: if a browser ever skips
 * `afterprint`, the tab does not keep a board's name for the rest of the
 * session.
 *
 * The preparation (lib/print-prepare.ts) runs BEFORE window.print(): the
 * document enters print mode (the board at the printed column's width),
 * deferred tiles mount, lazy SKU thumbnails load and decode, charts
 * re-measure at that column, over-wide tables are fitted and tiles that fit
 * a sheet are marked to print whole. It is bounded, and a failure in it must
 * never stop the print — the page prints as it is.
 */
async function printBoard(boardTitle?: string) {
  const previous = document.title
  if (boardTitle) {
    const stamp = new Date().toISOString().slice(0, 10)
    document.title = `${boardTitle} — Munim — ${stamp}`
  }
  let timer = 0
  function restore() {
    document.title = previous
    finishPrint(document)
    window.removeEventListener("afterprint", restore)
    window.clearTimeout(timer)
  }
  window.addEventListener("afterprint", restore)
  timer = window.setTimeout(restore, 60_000)
  try {
    await preparePrint(document)
  } catch {
    // Print anyway — a stalled image or query is not a reason to lose the page.
  }
  window.print()
}

/** A group heading inside the menu — the same small caps the app uses for
 *  section kickers, so a group reads as a heading and never as an item. */
function GroupLabel({ children }: { children: string }) {
  return (
    <DropdownMenuLabel
      className="px-2 pt-1.5 pb-0.5 text-[10.5px] font-semibold uppercase"
      style={{ color: "var(--mut2)", letterSpacing: "0.06em" }}
    >
      {children}
    </DropdownMenuLabel>
  )
}

export function BoardOwnership({
  board,
  compact = false,
}: {
  /** null while the boards list is still loading — the menu then carries only Export. */
  board: OwnershipBoard | null
  compact?: boolean
}) {
  const [, navigate] = useLocation()
  const update = useUpdateBoard()
  const transfer = useTransferBoard()
  const duplicate = useDuplicateBoard()
  const [open, setOpen] = useState(false)
  // Only fetched while the menu is open — the account list is for "Transfer to…".
  const users = useWorkspaceUsers({ enabled: open && Boolean(board?.canEdit) })

  const isPrivate = board?.visibility === "private"
  const ownerLabel = board?.isOwner ? "you" : (board?.ownerEmail ?? "an admin")
  const canEdit = board?.canEdit ?? true
  const adminOnOthers = Boolean(board && board.canEdit && !board.isOwner && board.viewerIsAdmin)

  function toggleVisibility() {
    if (!board) return
    update.mutate(
      { slug: board.slug, visibility: isPrivate ? "public" : "private" },
      {
        onSuccess: (b) => toast(b.visibility === "private" ? "Only you and admins can see this board now" : "Everyone signed in can see this board now"),
        onError: (e) => {
          if (!handleBoardError(e)) toast(e instanceof Error ? e.message : "Couldn't change visibility")
        },
      },
    )
  }

  function duplicateToMine() {
    if (!board) return
    duplicate.mutate(
      { slug: board.slug },
      {
        onSuccess: (b) => {
          toast(`Duplicated to your boards as “${b.title}” — private to you`)
          navigate(`/boards/${b.slug}`)
        },
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't duplicate the board"),
      },
    )
  }

  function transferTo(toUserId: string) {
    if (!board) return
    transfer.mutate(
      { slug: board.slug, toUserId },
      {
        onSuccess: (b) => toast(`“${b.title}” now belongs to ${b.ownerEmail ?? "them"}`),
        onError: (e) => {
          if (!handleBoardError(e)) toast(e instanceof Error ? e.message : "Couldn't transfer the board")
        },
      },
    )
  }

  const candidates = (users.data ?? []).filter((u) => u.email !== board?.ownerEmail)

  return (
    <div className="flex flex-col items-end gap-1.5" data-testid="board-ownership">
      <div className="flex items-center gap-2">
        {board && !canEdit && (
          <span className={chip} style={{ borderColor: "var(--rule2)", color: "var(--mut2)", background: "var(--surface)" }} data-testid="view-only-chip" title={`${board.ownerEmail ?? "An admin"} owns this board`}>
            View only
          </span>
        )}
        {isPrivate && (
          <span className={chip} style={{ borderColor: "var(--rule2)", color: "var(--warn)", background: "var(--surface)" }} data-testid="private-chip" title="Only you and admins can see this board">
            <Lock className="w-3 h-3" />
            Private
          </span>
        )}
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            {/* Same 33px footprint as the Ask Munim glyph it sits beside in
                BoardHeader's status row — two controls of one size read as a
                pair; a 24px button next to a 33px one read as an afterthought. */}
            <button
              aria-label="Board options"
              title="Board options"
              data-testid="board-menu"
              data-no-print
              className="flex items-center justify-center w-[33px] h-[33px] rounded-[9px] border shrink-0 transition-colors"
              style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--surface)" }}
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            {board && (
              <>
                {/* Status first: what you check before you act on the board. */}
                <DropdownMenuLabel className="font-normal" data-testid="board-status">
                  <div className="text-[12px] font-medium truncate" title={board.ownerEmail ?? undefined}>Owned by {ownerLabel}</div>
                  <div className="text-[11px] flex items-center gap-1" style={{ color: "var(--mut2)" }}>
                    {isPrivate ? <Lock className="w-3 h-3" /> : <Globe className="w-3 h-3" />}
                    {isPrivate ? "Private — only you and admins" : "Public — everyone signed in"}
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <GroupLabel>This board</GroupLabel>
                {board.canEdit && !board.isSystem && (
                  <DropdownMenuItem onClick={toggleVisibility} disabled={update.isPending} data-testid="visibility-toggle">
                    {isPrivate ? <Globe /> : <Lock />}
                    {isPrivate ? "Make public" : "Make private"}
                  </DropdownMenuItem>
                )}
                {board.canEdit && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger data-testid="transfer-owner">
                      <UserRoundPlus />
                      Transfer to…
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-60 max-h-[260px] overflow-y-auto" data-testid="transfer-picker">
                      {users.isLoading && (
                        <div className="px-2 py-1.5 text-[12px]" style={{ color: "var(--mut2)" }}>Loading accounts…</div>
                      )}
                      {candidates.map((u) => (
                        <DropdownMenuItem key={u.id} onClick={() => transferTo(u.id)} className="truncate">
                          {u.email}
                        </DropdownMenuItem>
                      ))}
                      {users.data && candidates.length === 0 && (
                        <div className="px-2 py-1.5 text-[12px]" style={{ color: "var(--mut2)" }}>No other accounts yet.</div>
                      )}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                {/* The verb is "duplicate" and the destination is in the
                    label, so it cannot be mistaken for the file export below. */}
                <DropdownMenuItem onClick={duplicateToMine} disabled={duplicate.isPending} data-testid="save-a-copy">
                  <Copy />
                  {duplicate.isPending ? "Duplicating…" : "Duplicate to my boards"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            {/* Export needs no board record: window.print() plus the app-wide
                @media print rules in index.css (hide chrome, force the light
                palette, keep a tile on one sheet). */}
            <GroupLabel>Export</GroupLabel>
            <DropdownMenuItem onClick={() => printBoard(board?.title)} data-testid="board-print">
              <Printer />
              Print / Save as PDF
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {!compact && board && !canEdit && (
        <p className="text-[11.5px]" style={{ color: "var(--mut2)" }} data-testid="view-only-note">
          View only — {board.ownerEmail ?? "an admin"} owns this board. Duplicate it to your boards to make your own edits.
        </p>
      )}
      {!compact && adminOnOthers && (
        <p
          className="text-[11.5px] rounded-[8px] border px-2 py-1"
          data-testid="admin-editing-note"
          style={{
            color: "var(--warn)",
            borderColor: "color-mix(in srgb, var(--warn) 30%, transparent)",
            background: "color-mix(in srgb, var(--warn) 7%, transparent)",
          }}
        >
          You're editing {board?.ownerEmail ?? "someone else"}'s board as an admin — changes land on their board. Duplicate it to your boards if you meant your own.
        </p>
      )}
    </div>
  )
}
