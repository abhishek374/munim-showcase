/**
 * DualTable — the ONE generic renderer for the `dual_table` component: two
 * DIFFERENTLY-shaped tables in one tile (e.g. a cohort grid + an age-contribution
 * grid, or an out-of-stock list + biggest-sellers). The design law it enforces:
 * two shapes = two <table> ELEMENTS, never nested into one — the exact drift the
 * SKU-maturity mockup once got wrong.
 *
 * Each table is a proper DataTable (head + body). A tile may add a `caption`
 * above any table, a shared `control` at the top, and a `preamble` block between
 * the control and the tables (the hourly product-status stat row). A table the
 * tile omits (an empty out-of-stock list) simply isn't in the array — no empty
 * <table> is rendered.
 */
import { Fragment, type ReactNode } from "react"
import { DataTable } from "@/features/boards/components/BoardChrome"

export interface DualTableSpec {
  /** Optional styled label rendered above this table. */
  caption?: ReactNode
  /** thead cells (the tile's <Th/> elements). */
  head: ReactNode
  /** tbody rows (the tile's exact rows). */
  body: ReactNode
}

export function DualTable({
  control,
  preamble,
  tables,
}: {
  control?: ReactNode
  /** Non-table chrome between the control and the tables (e.g. a stat row). */
  preamble?: ReactNode
  tables: DualTableSpec[]
}) {
  return (
    <div>
      {control}
      {preamble}
      {tables.map((t, i) => (
        <Fragment key={i}>
          {t.caption}
          <DataTable>
            <thead>
              <tr>{t.head}</tr>
            </thead>
            <tbody>{t.body}</tbody>
          </DataTable>
        </Fragment>
      ))}
    </div>
  )
}
