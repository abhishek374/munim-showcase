/**
 * SectionedTable — the ONE generic renderer for the `sectioned_table` component.
 *
 * A per-row list (SKUs, SKU×store, categories…) that is flat, band-split,
 * section-split, or faceted. It owns the reusable half — the design GRAMMAR:
 * the thead skeleton, the section-header rows with their ± outline toggle,
 * the top-N fold + "showing top N · + for all M" note, the open/closed state,
 * and where the control bar sits. Each tile supplies only its DATA half: the
 * column headers, the rows, and a `renderRow` that emits that tile's exact
 * cells. That split is what lets four structurally different inventory tiles
 * (fixed sections, band-derived sections, a flat table, different column sets,
 * different controls) share one renderer AND stay byte-identical to the bespoke
 * versions — the tile keeps its cells, the shell keeps the law.
 *
 * The same renderer draws an Ask-generated `{component:"sectioned_table",
 * slots}` tile: a thin slots→props adapter feeds it columns + rows, so a
 * generated tile IS the component, not an AnswerTile approximation.
 */
import { Fragment, type ReactNode } from "react"
import { DataTable, Tr } from "@/features/boards/components/BoardChrome"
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
import {
  OutlineToggle,
  StatusBadge,
  sectionNote,
  useSectionDensity,
  TOP_N,
  type StatusTone,
} from "@/features/boards/components/TableGrammar"
import { GroupPagerRow, TABLE_PAGE_SIZE, pageGroup, useGroupPages } from "@/features/boards/components/TablePager"

/** One collapsible section of same-shaped rows inside the single table. */
export interface TableSection<Row> {
  /** Stable id — also the open-state key. */
  id: string
  /** Open on first render? (action-bearing sections open, reference collapsed.) */
  defaultOpen: boolean
  rows: Row[]
  /** The tile's exact data row — returns a full keyed <tr>. */
  renderRow: (row: Row, i: number) => ReactNode
  /** Unit word for the auto fold note ("pairs", "SKUs"). */
  unit?: string
  /** Static note before the "· showing top N …" auto fold text. */
  notePrefix?: string
  /** A fixed note used verbatim, INSTEAD of `notePrefix · showing top N…`. */
  noteText?: string
  /** Stacked-header layout: a bold title line above the note. */
  title?: string
  /** Inline-header layout: a status badge + bold count before the note. */
  badge?: { tone: StatusTone; label: string }
  count?: number
  /** Override the default top-N fold (5). */
  topN?: number
  /** false = no ± toggle, all rows always shown (a fixed sub-group). Default true. */
  collapsible?: boolean
  /** Render a plain bold-label header cell (a subtotal divider), no toggle/note. */
  plainHeader?: boolean
}

interface SectionedTableProps<Row> {
  /** thead cells — the tile passes its <Th/> elements. */
  head: ReactNode
  /** Column count, for the full-width section header cell. */
  colSpan: number
  /** Optional control bar (store selector, window toggle…) rendered above. */
  control?: ReactNode
  /** Sectioned mode: one <table>, section-header rows between groups. */
  sections?: TableSection<Row>[]
  /** Flat mode: rows rendered directly, no section headers. */
  rows?: Row[]
  renderRow?: (row: Row, i: number) => ReactNode
  /** Content after the table (a fold footer, a total note…). */
  footer?: ReactNode
}

/** The full-width section-header row: toggle + (title | badge+count) + note. */
function SectionHeaderRow<Row>({
  colSpan,
  open,
  onToggle,
  sec,
  note,
}: {
  colSpan: number
  open: boolean
  onToggle: () => void
  sec: TableSection<Row>
  note: string
}) {
  // Plain subtotal divider — a bold label cell, no toggle/note (catalog-pulse).
  if (sec.plainHeader) {
    return (
      <tr data-print-section-head>
        <td
          colSpan={colSpan}
          className="px-3 py-[7px] first:pl-5 text-[12px] font-semibold"
          style={{ background: "var(--hov)", borderTop: "1px solid var(--rule)" }}
        >
          {sec.title}
        </td>
      </tr>
    )
  }
  const collapsible = sec.collapsible !== false
  // data-print-section-head: a section title never strands at the foot of a
  // printed sheet with its rows on the next (index.css, break-after: avoid).
  return (
    <tr data-print-section-head>
      <td
        colSpan={colSpan}
        className="px-3 py-[7px] first:pl-5"
        style={{ background: "var(--hov)", borderTop: "1px solid var(--rule)" }}
      >
        <div className="flex items-start gap-2.5">
          {collapsible && <OutlineToggle open={open} onClick={onToggle} />}
          {sec.badge ? (
            // Inline layout — Status badge + count + note on one line (bands).
            <div className="flex items-center gap-2">
              <StatusBadge tone={sec.badge.tone}>{sec.badge.label}</StatusBadge>
              {sec.count != null && <span className="text-[12px] font-semibold">{sec.count}</span>}
              <span className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
                {note}
              </span>
            </div>
          ) : (
            // Stacked layout — bold title line above a muted note (fixed sections).
            <div>
              <span className="text-[12px] font-semibold">{sec.title}</span>
              <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
                {note}
              </div>
            </div>
          )}
        </div>
      </td>
    </tr>
  )
}

export function SectionedTable<Row>({
  head,
  colSpan,
  control,
  sections,
  rows,
  renderRow,
  footer,
}: SectionedTableProps<Row>) {
  // Open state layers a hand toggle over each section's defaultOpen — see
  // useSectionDensity, the one place that rule lives.
  const { isOpen, toggle } = useSectionDensity()

  // Header sort (guidelines §16), applied INSIDE each group: the flat rows are
  // one group, every section another. Sections keep their place and their
  // header rows; the top-N fold then shows the top N by the chosen column.
  // Cell values are read out of the tile's own <tr> elements, so a tile adds
  // nothing to get this.
  const labels = flattenChildren(head).map(headerLabel)
  const g = useGrammarSort(labels)
  const flatItems = rows ?? []
  const flatLeaves = flatItems.map((r, i) => rowLeaves(renderRow!(r, i), colSpan, [Tr]))
  const sectionLeaves = (sections ?? []).map((sec) =>
    sec.rows.map((r, i) => rowLeaves(sec.renderRow(r, i), colSpan, [Tr])),
  )
  const everyRow = [...flatLeaves, ...sectionLeaves.flat()].filter((l): l is string[][] => l !== null)
  const kinds = columnKinds(everyRow, colSpan)
  const sortableCols = labels.map((_, c) => everyRow.some((row) => (row[c]?.length ?? 0) > 0))
  const flat = orderGroup(flatItems, flatLeaves, g, kinds)
  // Long-table rule (TablePager): a group — the flat rows, or an OPEN section
  // — with more than 20 rows pages 10 at a time after the sort, with its own
  // pager row under it. A collapsed section's top-N fold is left as it is.
  const groupPages = useGroupPages(`${g.sort?.column ?? ""}|${g.sort?.dir ?? ""}`)
  const flatPaged = pageGroup(
    flat.items.map((r, i) => ({ r, oi: flat.originalIndex[i]! })),
    flat.summaryFrom,
    groupPages.pageOf("__flat"),
  )
  const flatShown = flatPaged ? flatPaged.items : flat.items.map((r, i) => ({ r, oi: flat.originalIndex[i]! }))
  const flatSummaryAt = flatPaged ? flatPaged.summaryAt : flat.summaryFrom
  const flatBase = flatPaged ? flatPaged.pageIdx * TABLE_PAGE_SIZE : 0

  return (
    <>
      {control}
      <DataTable sortable={false} paginate={false}>
        <thead>
          <tr>{sortableHead(head, g, kinds, sortableCols)}</tr>
        </thead>
        <tbody>
          {/* Flat rows (if any) render first, then labelled sections below them. */}
          {flatShown.map(({ r, oi }, i) => (
            <Fragment key={`flat-${oi}`}>
              {i === flatSummaryAt && <SummaryDividerRow colSpan={colSpan} />}
              {renderRow!(r, g.sort ? oi : flatBase + i)}
            </Fragment>
          ))}
          {flatPaged && (
            <GroupPagerRow
              colSpan={colSpan}
              page={flatPaged.pageIdx}
              pages={flatPaged.pages}
              total={flatPaged.total}
              setPage={(p) => groupPages.setPage("__flat", p)}
            />
          )}
          {sections?.map((sec, si) => {
            const collapsible = sec.collapsible !== false
            const open = isOpen(sec.id, sec.defaultOpen)
            const n = sec.topN ?? TOP_N
            const ordered = orderGroup(sec.rows, sectionLeaves[si]!, g, kinds)
            const all = ordered.items.map((r, i) => ({ r, oi: ordered.originalIndex[i]! }))
            const paged = collapsible && !open ? null : pageGroup(all, ordered.summaryFrom, groupPages.pageOf(sec.id))
            const shown = collapsible && !open ? all.slice(0, n) : paged ? paged.items : all
            const summaryAt = paged ? paged.summaryAt : ordered.summaryFrom
            const base = paged ? paged.pageIdx * TABLE_PAGE_SIZE : 0
            const note =
              sec.noteText ?? `${sec.notePrefix} · ${sectionNote(sec.rows.length, open, sec.unit ?? "rows")}`
            return (
              <Fragment key={sec.id}>
                <SectionHeaderRow
                  colSpan={colSpan}
                  open={open}
                  onToggle={() => toggle(sec.id, open)}
                  sec={sec}
                  note={note}
                />
                {shown.map(({ r, oi }, i) => (
                  <Fragment key={`${sec.id}-${oi}`}>
                    {i === summaryAt && <SummaryDividerRow colSpan={colSpan} />}
                    {sec.renderRow(r, g.sort ? oi : base + i)}
                  </Fragment>
                ))}
                {paged && (
                  <GroupPagerRow
                    colSpan={colSpan}
                    page={paged.pageIdx}
                    pages={paged.pages}
                    total={paged.total}
                    noun={sec.unit ?? "rows"}
                    setPage={(p) => groupPages.setPage(sec.id, p)}
                  />
                )}
              </Fragment>
            )
          })}
        </tbody>
        <SortFooter colSpan={colSpan} g={g} kinds={kinds} />
      </DataTable>
      {footer}
    </>
  )
}
