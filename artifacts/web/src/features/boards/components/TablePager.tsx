/**
 * The ONE pager for board tables (long-table rule, founder 3-Oct-2026): a
 * table with more than TABLE_PAGINATE_OVER data rows shows the top
 * TABLE_PAGE_SIZE by its ranked order and pages the rest — "‹ 1 2 3 … 18 ›".
 *
 * Two consumers, one look:
 *  - `DataTable` (BoardChrome) pages ANY flat table inside a tile on its own
 *    (`planPages` below), after its header sort, so page 1 is always the top
 *    of whatever order the reader chose.
 *  - Renderers that page a ranked population themselves (`RankedActionList`,
 *    the Web Flow search / product tables) draw the same `TablePager`.
 *
 * Summary rows (Total, All areas, Others …, or a `Tr emphasis` row) never
 * count towards the page and stay on every page where the tile put them.
 */
import { isValidElement, useState, type CSSProperties, type ReactElement, type ReactNode } from "react"
import { TABLE_PAGE_SIZE, TABLE_PAGINATE_OVER } from "@workspace/board-grammar"
import { isSummaryLabel } from "@/features/ask/table-sort"
import { SummaryDividerRow, flattenChildren, leafTexts } from "./table-sort-grammar"

export { TABLE_PAGE_SIZE, TABLE_PAGINATE_OVER }

/** The page buttons to draw: 0-based page indexes, `null` for a gap ("…").
 *  Always the first and last page, and the current page ±1. */
export function pageButtons(pageIdx: number, pages: number): (number | null)[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i)
  const keep = new Set([0, pages - 1, pageIdx - 1, pageIdx, pageIdx + 1])
  if (pageIdx <= 2) [1, 2, 3].forEach((i) => keep.add(i))
  if (pageIdx >= pages - 3) [pages - 4, pages - 3, pages - 2].forEach((i) => keep.add(i))
  const idx = [...keep].filter((i) => i >= 0 && i < pages).sort((a, b) => a - b)
  const out: (number | null)[] = []
  idx.forEach((i, k) => {
    if (k > 0 && i - idx[k - 1]! > 1) out.push(null)
    out.push(i)
  })
  return out
}

export function TablePager({
  page,
  pages,
  setPage,
  total,
  perPage = TABLE_PAGE_SIZE,
  noun = "rows",
}: {
  /** 0-based current page. */
  page: number
  pages: number
  setPage: (p: number) => void
  /** Total data rows across all pages — names the range shown. */
  total?: number
  perPage?: number
  noun?: string
}) {
  if (pages <= 1) return null
  const btn = (disabled: boolean): CSSProperties => ({ opacity: disabled ? 0.4 : 1 })
  return (
    <div
      className="sticky left-0 flex flex-wrap items-center justify-center gap-1 py-2.5 text-[11.5px]"
      style={{ color: "var(--mut)" }}
      data-no-print
      data-testid="table-pager"
    >
      <button
        type="button"
        onClick={() => setPage(Math.max(0, page - 1))}
        disabled={page === 0}
        className="num px-2"
        style={btn(page === 0)}
        aria-label="Previous page"
      >
        ‹
      </button>
      {pageButtons(page, pages).map((p, i) =>
        p === null ? (
          <span key={`gap-${i}`} className="num px-1" aria-hidden="true">…</span>
        ) : (
          <button
            key={p}
            type="button"
            onClick={() => setPage(p)}
            aria-current={p === page ? "page" : undefined}
            aria-label={`Page ${p + 1}`}
            className="num min-w-[22px] rounded-[6px] px-1.5 py-0.5"
            style={
              p === page
                ? { color: "var(--ink)", background: "var(--hov)", fontWeight: 600 }
                : undefined
            }
          >
            {p + 1}
          </button>
        ),
      )}
      <button
        type="button"
        onClick={() => setPage(Math.min(pages - 1, page + 1))}
        disabled={page >= pages - 1}
        className="num px-2"
        style={btn(page >= pages - 1)}
        aria-label="Next page"
      >
        ›
      </button>
      {total != null && (
        <span className="num ml-2" style={{ color: "var(--mut2)" }}>
          {page * perPage + 1}–{Math.min(total, (page + 1) * perPage)} of {total} {noun}
        </span>
      )}
    </div>
  )
}

/** Is this rendered body row a data row, a summary row (pinned, not paged),
 *  or a full-width row ATTACHED to the row above (an open drill panel, which
 *  pages with its row)? Null for anything else (an opaque component, an empty
 *  row) — such a body is left unpaged. */
function rowKind(row: ReactNode, rowTypes: unknown[]): "data" | "summary" | "attached" | null {
  if (!isValidElement(row)) return null
  const p = row.props as Record<string, unknown>
  const t = row.type as unknown
  if (t === SummaryDividerRow || p["data-summary-divider"]) return "summary"
  if (typeof t === "function" && (t as { plainRow?: boolean }).plainRow) {
    return rowKind((t as (props: unknown) => ReactNode)(p), rowTypes)
  }
  if (t !== "tr" && !rowTypes.includes(t)) return null
  if (p.emphasis === true) return "summary"
  const cells = flattenChildren(p.children as ReactNode)
  if (cells.length === 0) return null
  for (const c of cells) {
    if (!isValidElement(c)) return null
    const cp = c.props as Record<string, unknown>
    if (cp.colSpan != null && Number(cp.colSpan) > 1) return "attached"
  }
  const first = cells[0] as ReactElement<{ children?: ReactNode }>
  return isSummaryLabel(leafTexts(first.props.children).join(" ")) ? "summary" : "data"
}

export interface PagePlan {
  /** The body rows to draw for the page (summary rows kept in place). */
  rows: ReactNode[]
  pages: number
  /** Data rows across all pages. */
  total: number
  pageIdx: number
}

/** Page a table body. Null when it does not page: too few data rows, or a
 *  body that is not a plain list of rows. `rowTypes` are the components that
 *  render one <tr> (BoardChrome's Tr) — passed in, as planFlatTable does,
 *  because a function name does not survive minification. */
export function planPages(
  rows: ReactNode[],
  page: number,
  rowTypes: unknown[],
  over: number = TABLE_PAGINATE_OVER,
  perPage: number = TABLE_PAGE_SIZE,
): PagePlan | null {
  const kinds = rows.map((r) => rowKind(r, rowTypes))
  if (kinds.some((k) => k === null) || kinds[0] === "attached") return null
  const total = kinds.filter((k) => k === "data").length
  if (total <= over) return null
  const pages = Math.ceil(total / perPage)
  const pageIdx = Math.min(Math.max(0, page), pages - 1)
  const lo = pageIdx * perPage
  const hi = lo + perPage
  let d = -1
  let lastShown = true
  const kept = rows.filter((_, i) => {
    if (kinds[i] === "summary") return (lastShown = true)
    if (kinds[i] === "attached") return lastShown
    d += 1
    return (lastShown = d >= lo && d < hi)
  })
  return { rows: kept, pages, total, pageIdx }
}

/** Page one GROUP of an already-ordered list (a SectionedTable section, a
 *  FacetedTable dimension): items before `summaryFrom` page, the pinned
 *  summary items after it stay on every page. Null when it does not page. */
export function pageGroup<T>(
  items: T[],
  summaryFrom: number,
  page: number,
  over: number = TABLE_PAGINATE_OVER,
  perPage: number = TABLE_PAGE_SIZE,
): { items: T[]; pageIdx: number; pages: number; total: number; summaryAt: number } | null {
  const cut = summaryFrom >= 0 ? summaryFrom : items.length
  const data = items.slice(0, cut)
  if (data.length <= over) return null
  const pages = Math.ceil(data.length / perPage)
  const pageIdx = Math.min(Math.max(0, page), pages - 1)
  const shown = data.slice(pageIdx * perPage, pageIdx * perPage + perPage)
  return {
    items: [...shown, ...items.slice(cut)],
    pageIdx,
    pages,
    total: data.length,
    summaryAt: summaryFrom >= 0 ? shown.length : -1,
  }
}

/** The pager as a full-width table row, for a group inside one <table>. */
export function GroupPagerRow({
  colSpan,
  ...pager
}: {
  colSpan: number
  page: number
  pages: number
  setPage: (p: number) => void
  total?: number
  noun?: string
}) {
  return (
    <tr data-no-print data-pager-row>
      <td colSpan={colSpan} style={{ padding: 0, borderTop: "1px solid var(--rule)" }}>
        <TablePager {...pager} />
      </td>
    </tr>
  )
}

/** Per-group page state, keyed by group id; `reset` when the order changes. */
export function useGroupPages(resetKey: string): { pageOf: (id: string) => number; setPage: (id: string, p: number) => void } {
  const [state, setState] = useState<{ key: string; pages: Record<string, number> }>({ key: resetKey, pages: {} })
  const pages = state.key === resetKey ? state.pages : {}
  return {
    pageOf: (id) => pages[id] ?? 0,
    setPage: (id, p) => setState({ key: resetKey, pages: { ...pages, [id]: p } }),
  }
}
