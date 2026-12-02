/**
 * RowDrillPanel — the ONE generic renderer for the `row_drill_panel` component:
 * occasion/event rows where TAPPING a row opens a full detail panel beneath it
 * (a disclosure primitive distinct from the ± section outline). Both demand-
 * calendar tiles (ahead + behind) are this.
 *
 * The renderer owns the reusable half: the table skeleton, the single-open row
 * state, the clickable row wrapper, and the full-width drill row. The tile
 * supplies its exact cells (`renderRow`), the panel body (`renderDrill`), and —
 * for the ahead board, where only some rows have a drill — a `canDrill` guard.
 */
import { Fragment, useState, type ReactNode } from "react"
import { DataTable } from "@/features/boards/components/BoardChrome"

interface RowDrillPanelProps<Row> {
  /** thead cells — the tile passes its <Th/> elements. */
  head: ReactNode
  /** Column count, for the full-width drill row. */
  colSpan: number
  rows: Row[]
  /** The tile's exact row cells (the <Td>s inside the clickable <tr>). */
  renderRow: (row: Row, i: number) => ReactNode
  /** The detail panel body shown when the row is open. */
  renderDrill: (row: Row, i: number) => ReactNode
  /** Which rows are tappable (default: all). Ahead gates on `row.drill`. */
  canDrill?: (row: Row) => boolean
}

export function RowDrillPanel<Row>({
  head,
  colSpan,
  rows,
  renderRow,
  renderDrill,
  canDrill,
}: RowDrillPanelProps<Row>) {
  const [open, setOpen] = useState<number | null>(null)

  return (
    <DataTable>
      <thead>
        <tr>{head}</tr>
      </thead>
      <tbody>
        {rows.map((r, i) => {
          const drillable = canDrill ? canDrill(r) : true
          return (
            <Fragment key={i}>
              <tr
                onClick={() => drillable && setOpen(open === i ? null : i)}
                style={{ borderTop: "1px solid var(--rule)", cursor: drillable ? "pointer" : "default" }}
              >
                {renderRow(r, i)}
              </tr>
              {open === i && drillable && (
                <tr>
                  <td colSpan={colSpan} style={{ background: "var(--hov)" }}>
                    {renderDrill(r, i)}
                  </td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </DataTable>
  )
}
