/**
 * RankedActionList — the ONE generic renderer for the `ranked_action_list`
 * component. Two shapes, one grammar:
 *
 *   - an ACTION list ranked by ₹ impact, its small tail folded behind
 *     "+ show N more under ₹X" (inv-transfers), OR
 *   - a plain REFERENCE ranking that pages instead of folding, closing on a
 *     recomputed-ratio total, not a column sum (prod-top-sellers).
 *
 * The renderer owns the reusable half: the thead skeleton, where the control
 * sits, the fold-tail XOR pager footer + its state, and the bold total row's
 * placement. The tile supplies its exact cells (`renderRow`) and builds its own
 * total row (`totalRow`) — a sum for an action list, a recomputed ratio for a
 * reference list — so both stay byte-identical to the bespoke versions while
 * sharing one engine. `fold` and `paging` are mutually exclusive (guidelines:
 * "never both").
 */
import { Fragment, useEffect, useState, type ReactNode } from "react"
import { DataTable, Tr } from "@/features/boards/components/BoardChrome"
import { TablePager } from "@/features/boards/components/TablePager"
import {
  SortFooter,
  SummaryDividerRow,
  columnKinds,
  flattenChildren,
  headerLabel,
  orderGroup,
  rowLeaves,
  sortableHead,
  useGrammarSort,
} from "@/features/boards/components/table-sort-grammar"

/** Action-list tail fold: rows below `threshold` on `measure` collapse. */
export interface FoldConfig<Row> {
  measure: (r: Row) => number
  threshold: number
  /** Full button label when expanded (carries its own − prefix). */
  expandedLabel: string
  /** Full button label when collapsed, given the folded-row count. */
  collapsedLabel: (hiddenCount: number) => string
}

/** Reference-list paging: a long ranking pages instead of folding. */
export interface PagingConfig {
  perPage: number
  /** Page-count basis — the total ranked population (e.g. all selling SKUs). */
  total: number
  /** Page resets to 0 when this changes (a control switched the population). */
  resetKey?: string
}

interface RankedActionListProps<Row> {
  /** thead cells — the tile passes its <Th/> elements (incl. the # column). */
  head: ReactNode
  /** Optional control bar rendered above the table (right-aligned segments). */
  control?: ReactNode
  /** The full ranked list, already sorted by the chosen measure. */
  rows: Row[]
  /** The tile's exact data row — `i` is the visible index (for a rank #). */
  renderRow: (row: Row, i: number) => ReactNode
  /** The bold total/summary row (a full <tr>) — sum or recomputed ratio. */
  totalRow: ReactNode
  fold?: FoldConfig<Row>
  paging?: PagingConfig
}

export function RankedActionList<Row>({
  head,
  control,
  rows,
  renderRow,
  totalRow,
  fold,
  paging,
}: RankedActionListProps<Row>) {
  const [showSmall, setShowSmall] = useState(false)
  const [page, setPage] = useState(0)
  // A control switch changes the ranked population — reset to the first page,
  // exactly as the bespoke tile did on segment change.
  useEffect(() => {
    setPage(0)
  }, [paging?.resetKey])

  // Header sort (guidelines §16) runs over the FULL ranked list, before the
  // fold or the pager slices it — sorting one page of a ranking is nonsense.
  // With a sort active a row keeps its original rank number (the position the
  // list came in with), because the rank is information, not a row counter.
  const labels = flattenChildren(head).map(headerLabel)
  const g = useGrammarSort(labels)
  const leaves = rows.map((r, i) => rowLeaves(renderRow(r, i), labels.length, [Tr]))
  const kinds = columnKinds(leaves.filter((l): l is string[][] => l !== null), labels.length)
  const sortableCols = labels.map((_, c) => leaves.some((row) => (row?.[c]?.length ?? 0) > 0))
  const ordered = orderGroup(rows, leaves, g, kinds)
  const rankOf = new Map<Row, number>(ordered.items.map((r, i) => [r, ordered.originalIndex[i]!]))
  const summaryItems = new Set<Row>(ordered.summaryFrom >= 0 ? ordered.items.slice(ordered.summaryFrom) : [])

  // ── Fold mode: split the small tail off, show it behind a toggle ──
  let visible = ordered.items
  let foldFooter: ReactNode = null
  if (fold) {
    const small = ordered.items.filter((r) => fold.measure(r) < fold.threshold)
    visible = showSmall ? ordered.items : ordered.items.filter((r) => fold.measure(r) >= fold.threshold)
    if (small.length > 0) {
      foldFooter = (
        <button
          onClick={() => setShowSmall((v) => !v)}
          className="text-[11.5px] font-medium px-4 md:px-5 py-2.5"
          style={{ color: "var(--acc)" }}
          data-no-print
        >
          {showSmall ? fold.expandedLabel : fold.collapsedLabel(small.length)}
        </button>
      )
    }
  }

  // ── Paging mode: slice to the current page, render a pager ──
  let pagerFooter: ReactNode = null
  if (paging) {
    const pages = Math.max(1, Math.ceil(paging.total / paging.perPage))
    const pageIdx = Math.min(page, pages - 1)
    visible = ordered.items.slice(pageIdx * paging.perPage, pageIdx * paging.perPage + paging.perPage)
    pagerFooter = <TablePager page={pageIdx} pages={pages} setPage={setPage} total={paging.total} perPage={paging.perPage} />
  }

  return (
    <>
      {control}
      <DataTable sortable={false} paginate={false}>
        <thead>
          <tr>{sortableHead(head, g, kinds, sortableCols)}</tr>
        </thead>
        <tbody>
          {visible.map((r, i) => {
            const first = summaryItems.has(r) && (i === 0 || !summaryItems.has(visible[i - 1]!))
            return (
              <Fragment key={`ranked-${rankOf.get(r) ?? i}`}>
                {first && <SummaryDividerRow colSpan={labels.length} />}
                {renderRow(r, g.sort ? (rankOf.get(r) ?? i) : i)}
              </Fragment>
            )
          })}
          {totalRow}
        </tbody>
        <SortFooter colSpan={labels.length} g={g} kinds={kinds} />
      </DataTable>
      {foldFooter}
      {pagerFooter}
    </>
  )
}
