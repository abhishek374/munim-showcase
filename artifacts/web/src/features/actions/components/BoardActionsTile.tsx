/**
 * BoardActionsTile — the ONE body for every board's "What needs you today"
 * tile (HANDOFF-actions-across-boards.md §2, founder direction 5-Sep-2026).
 *
 * Every board used to draw its own list: three boards through <ActionItem>,
 * Web Flow through plain divs with its own copy, and two different orderings
 * (Inventory by rupee, the cross-board pane by severity). The tile and the
 * pane are now the same rows in the same order — the pane only adds the
 * board chip and combines boards. A board's tile is therefore exactly what
 * the pane will show for that board, nothing more and nothing less.
 *
 *   ordering   — compareActions: severity band first, rupee impact within it
 *   collapse   — the first `collapseAt` rows, then "Show more · N more"
 *   row        — <ActionItem showBoardChip={false}> (expand, WHAT MOVED IT,
 *                Ask Munim / WhatsApp / Flag / review / Investigate again)
 *   empty      — the pane's own "Nothing is outside its normal range today."
 */
import type { ReactNode } from "react"
import { TileError, TileLoading } from "@/features/boards/components/BoardChrome"
import { SummaryQueue } from "@/features/boards/components/renderers/SummaryQueue"
import { ActionItem } from "./ActionItem"
import { compareActions, type BoardActionItem } from "../types"
import { collapseSharedRows } from "../providers/with-insights"

export const EMPTY_TEXT = "Nothing is outside its normal range today."

export function BoardActionsTile({
  items,
  isLoading,
  isError,
  error,
  collapseAt = 4,
  skeletonRows = 3,
  tourFirstItem = false,
  showBoardChip = false,
  footnote,
}: {
  items: BoardActionItem[]
  isLoading: boolean
  isError?: boolean
  error?: unknown
  /** Rows shown before "Show more". Pass `undefined` explicitly to never collapse. */
  collapseAt?: number
  skeletonRows?: number
  /**
   * When true, the FIRST rendered row (after ranking) carries the onboarding
   * tour's needs-you-first-* targets — row, WhatsApp icon, Ask Munim icon —
   * so the tour steps right after Sales's `stat-band` have a real row to
   * spotlight. Sales-only today; the cross-board pane spotlights its own
   * first row a different way (ActionsAcrossBoards.tsx's `first-action-item`).
   */
  tourFirstItem?: boolean
  /** On when the rows span more than one board (ActionsTodayTile "all"). */
  showBoardChip?: boolean
  /** One muted line under the rows — "Couldn't read Web Flow…" and the like. */
  footnote?: ReactNode
}) {
  if (isLoading) return <TileLoading rows={skeletonRows} />
  if (isError) return <TileError error={error} />
  // One real-world thing, one row — the same de-dup the cross-board pane
  // applies (§18.3), so the tile never shows two rows the pane shows as one.
  const ranked = collapseSharedRows([...items].sort(compareActions))
  return (
    <>
    <SummaryQueue
      items={ranked}
      emptyText={EMPTY_TEXT}
      wrapperClassName="pb-1"
      collapseAt={collapseAt}
      renderItem={(it, { index }) => {
        const isTourRow = tourFirstItem && index === 0
        return (
          <div key={it.id} className="px-4 md:px-5 py-3 border-t first:border-t-0" style={{ borderColor: "var(--rule)" }}>
            {/* No board chip when this IS the board; one when the scope spans
                boards. Everything else is the same component the cross-board
                pane draws, which is the point. */}
            <ActionItem
              item={it}
              showBoardChip={showBoardChip}
              tourTarget={isTourRow ? "needs-you-first-item" : undefined}
              whatsappTourTarget={isTourRow ? "needs-you-first-whatsapp" : undefined}
              askTourTarget={isTourRow ? "needs-you-first-ask" : undefined}
            />
          </div>
        )
      }}
    />
    {footnote && (
      <p className="px-4 md:px-5 pb-3 text-[11.5px]" style={{ color: "var(--mut2)" }} data-testid="actions-footnote">
        {footnote}
      </p>
    )}
    </>
  )
}
