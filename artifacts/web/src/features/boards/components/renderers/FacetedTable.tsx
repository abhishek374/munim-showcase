/**
 * FacetedTable — the ONE generic renderer for the faceted `sectioned_table`
 * variant: one sub-table per dimension (category, colour, character…), each a
 * bold dimension header with its own unit/sales totals, then that dimension's
 * values with a per-row + that opens the value's top SKUs. The attributes tile
 * is this.
 *
 * It is a distinct primitive from the ± section outline: here the disclosure is
 * PER ROW (a value → its top SKUs), and each facet carries totals in its header
 * — which is why it is its own renderer rather than a mode of SectionedTable.
 * The renderer owns the shell + the per-row expand state; the caller supplies
 * the dimension tables and the mode.
 */
import { Fragment, useState, type ReactNode } from "react"
import { DataTable, Td, num, inr, pct } from "@/features/boards/components/BoardChrome"
import type { V3AttrTable } from "@/features/analytics/api-v3"
import {
  SortFooter,
  SummaryDividerRow,
  flattenChildren,
  headerLabel,
  orderGroup,
  sortableHead,
  useGrammarSort,
  type GrammarSort,
} from "@/features/boards/components/table-sort-grammar"
import type { ColumnKind } from "@/features/ask/table-sort"
import { GroupPagerRow, pageGroup, useGroupPages } from "@/features/boards/components/TablePager"

/** A value that sold nothing in 30 days (nor yesterday) is not a peer of the
 *  ones that did: a large catalogue carries dozens of such tags / options, and
 *  listing them at 0% buried the working ones (PilotStore test, 2-Oct-2026). */
function sold(r: AttrRow): boolean {
  return r.units30 > 0 || r.sales30 > 0 || r.unitsYest > 0
}

type AttrRow = V3AttrTable["rows"][number]

/** The nine columns AttrDimension draws, in order — what each sorts on. The
 *  head the tile passes must have exactly these nine cells for sort to arm. */
const ATTR_COLUMNS: ((r: AttrRow) => unknown)[] = [
  (r) => r.value,
  (r) => r.unitsYest,
  (r) => r.shareYest,
  (r) => r.share7,
  (r) => r.share15,
  (r) => r.share30,
  (r) => r.units30,
  (r) => r.sales30,
  (r) => r.index,
]
const ATTR_KINDS: ColumnKind[] = ["text", "number", "number", "number", "number", "number", "number", "number", "number"]

function attrLeaves(rows: AttrRow[], columns: ((r: AttrRow) => unknown)[] = ATTR_COLUMNS): string[][][] {
  return rows.map((r) =>
    columns.map((col) => {
      const v = col(r)
      return v == null ? [] : [String(v)]
    }),
  )
}

function AttrDimension({
  t,
  mode,
  expanded,
  toggle,
  g,
  page,
  setPage,
  showIndex,
}: {
  t: V3AttrTable
  mode: "count" | "value"
  expanded: Set<string>
  toggle: (k: string) => void
  g: GrammarSort | null
  page: number
  setPage: (p: number) => void
  showIndex: boolean
}) {
  const columns = showIndex ? ATTR_COLUMNS : ATTR_COLUMNS.slice(0, -1)
  const kinds = showIndex ? ATTR_KINDS : ATTR_KINDS.slice(0, -1)
  if (t.nValues === 0) return null
  const live = t.rows.filter(sold)
  if (live.length === 0) return null
  const unsold = t.rows.length - live.length
  // Sort inside this dimension (guidelines §16); the dimension header row and
  // its totals stay where they are. A value's open top-SKU drill travels with
  // its row. Then the long-table rule: more than 20 values page 10 at a time.
  const ordered = g ? orderGroup(live, attrLeaves(live, columns), g, kinds) : null
  const paged = pageGroup(ordered ? ordered.items : live, ordered ? ordered.summaryFrom : -1, page)
  const rowsToDraw = paged ? paged.items : ordered ? ordered.items : live
  const summaryAt = paged ? paged.summaryAt : ordered ? ordered.summaryFrom : -1
  return (
    <>
      <tr>
        <td colSpan={5} className="px-3 py-[7px] first:pl-5 text-[12px] font-semibold" style={{ background: "var(--hov)", borderTop: "1px solid var(--rule)" }}>
          {t.label}
        </td>
        <td className="text-[12px] font-semibold text-right px-3 py-[7px]" style={{ background: "var(--hov)" }}>{num(t.unitsTot)}</td>
        <td className="text-[12px] font-semibold text-right px-3 py-[7px]" style={{ background: "var(--hov)" }}>{inr(t.salesTot)}</td>
        <td colSpan={showIndex ? 2 : 1} className="text-[10.5px] text-right px-3 py-[7px]" style={{ background: "var(--hov)", color: "var(--mut2)" }}>{mode === "count" ? "count" : "value"} share of {live.length} selling values, 30d{unsold > 0 ? ` · ${unsold} with no sales not listed` : ""}</td>
      </tr>
      {rowsToDraw.map((r, i) => {
        const key = `${t.code}:${r.value}`
        const open = expanded.has(key)
        const idxTone = r.index == null ? undefined : r.index >= 120 ? "var(--pos)" : r.index <= 80 ? "var(--neg)" : undefined
        return (
          <Fragment key={key}>
            {i === summaryAt && <SummaryDividerRow colSpan={columns.length} />}
            <tr style={{ borderTop: "1px solid var(--rule)" }}>
              <Td>
                <span className="inline-flex items-center gap-1.5">
                  <button
                    onClick={() => r.topSkus.length && toggle(key)}
                    aria-label={open ? "Collapse" : "Expand"}
                    className="num shrink-0"
                    data-no-print
                    style={{ width: 15, height: 15, border: "1px solid var(--rule2)", borderRadius: 3, background: "var(--surface)", color: "var(--mut)", fontSize: 12, lineHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", cursor: r.topSkus.length ? "pointer" : "default", padding: 0 }}
                  >
                    {r.topSkus.length ? (open ? "−" : "+") : "·"}
                  </button>
                  {r.value}
                </span>
              </Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{num(r.unitsYest)}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{pct(r.shareYest, 1).replace("+", "")}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{pct(r.share7, 1).replace("+", "")}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{pct(r.share15, 1).replace("+", "")}</Td>
              <Td align="right" mono>{pct(r.share30, 1).replace("+", "")}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{num(r.units30)}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{inr(r.sales30)}</Td>
              {showIndex && <Td align="right" mono emphasis style={{ color: idxTone }}>{r.index == null ? "—" : Math.round(r.index)}</Td>}
            </tr>
            {open && r.topSkus.map((s, i) => (
              <tr key={`${key}-${i}`} style={{ borderTop: "1px solid var(--rule)" }}>
                <td className="text-[12px] py-[7px]" style={{ paddingLeft: 40, paddingRight: 12 }}>{s.name}</td>
                <td colSpan={6} className="text-[11.5px] num text-right px-3" style={{ color: "var(--mut2)" }}>{pct(s.sharePct, 1).replace("+", "")} of {r.value} · 30d</td>
                <td className="num text-[12px] text-right px-3" style={{ color: "var(--mut2)" }}>{inr(s.sales)}</td>
                {showIndex && <td />}
              </tr>
            ))}
          </Fragment>
        )
      })}
      {paged && (
        <GroupPagerRow colSpan={columns.length} page={paged.pageIdx} pages={paged.pages} total={paged.total} noun="values" setPage={setPage} />
      )}
    </>
  )
}

export function FacetedTable({
  control,
  head,
  dims,
  mode,
  showIndex = true,
}: {
  control?: ReactNode
  head: ReactNode
  dims: V3AttrTable[]
  mode: "count" | "value"
  /** False when the brand has no reliable stock: the index (sales share ÷
   *  stock-value share) has no denominator, so its column is not drawn. */
  showIndex?: boolean
}) {
  const columns = showIndex ? ATTR_COLUMNS : ATTR_COLUMNS.slice(0, -1)
  const kinds = showIndex ? ATTR_KINDS : ATTR_KINDS.slice(0, -1)
  // Per-value drill state, keyed `${dimCode}:${value}`; persists across a mode
  // switch (the value's disclosure stays open), matching the bespoke tile.
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const toggle = (k: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      next.has(k) ? next.delete(k) : next.add(k)
      return next
    })
  // Header sort arms only when the tile's head matches the nine drawn columns.
  const headCells = flattenChildren(head)
  const canSort = headCells.length === columns.length
  const g = useGrammarSort(canSort ? headCells.map(headerLabel) : [])
  const pages = useGroupPages(`${mode}|${g.sort?.column ?? ""}|${g.sort?.dir ?? ""}`)

  return (
    <div>
      {control}
      <DataTable sortable={false} paginate={false}>
        <thead>
          <tr>{canSort ? sortableHead(head, g, kinds, columns.map(() => true)) : head}</tr>
        </thead>
        <tbody>
          {dims.map((t) => (
            <AttrDimension
              key={t.code}
              t={t}
              mode={mode}
              expanded={expanded}
              toggle={toggle}
              g={canSort ? g : null}
              page={pages.pageOf(t.code)}
              setPage={(p) => pages.setPage(t.code, p)}
              showIndex={showIndex}
            />
          ))}
        </tbody>
        {canSort && <SortFooter colSpan={columns.length} g={g} kinds={kinds} />}
      </DataTable>
    </div>
  )
}
