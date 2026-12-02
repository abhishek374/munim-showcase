/**
 * ScorecardTable — the ONE generic renderer for the `scorecard_table` component:
 * a small fixed set of KPIs read across time rows (weeks then month-closes)
 * against a target row, each KPI coloured by its own direction. The running
 * (MTD) row is never coloured against a closed-period target.
 *
 * Config-driven: each column carries its own value formatter, colour rule, and
 * target-row cell; each row carries its label + running flag + data. So a
 * generated `{component:"scorecard_table", slots}` tile fills the same columns
 * and draws through this renderer, identical to the built-in inv-scorecard.
 */
import type { ReactNode } from "react"
import { DataTable, Th, Td, Tr } from "@/features/boards/components/BoardChrome"

export interface ScoreColumn<Row> {
  label: ReactNode
  /** The KPI cell, formatted (pct, rounded, ×…). */
  value: (r: Row) => ReactNode
  /** Colour by this column's own direction; `running` suppresses it. */
  color?: (r: Row, running: boolean) => string | undefined
  /** The muted target-row cell ("≤ 8%", "55–65", "≥ 2.0"). */
  target: ReactNode
}

export interface ScoreRow<Row> {
  key: string
  label: ReactNode
  /** MTD row — carries the marker and is never coloured vs a closed target. */
  running: boolean
  data: Row
}

interface ScorecardTableProps<Row> {
  /** First-column header ("Week / month"). */
  firstColLabel: ReactNode
  columns: ScoreColumn<Row>[]
  rows: ScoreRow<Row>[]
  /** First-column label on the target row (default "Target"). */
  targetLabel?: ReactNode
}

export function ScorecardTable<Row>({
  firstColLabel,
  columns,
  rows,
  targetLabel = "Target",
}: ScorecardTableProps<Row>) {
  return (
    <DataTable>
      <thead>
        <tr>
          <Th>{firstColLabel}</Th>
          {columns.map((c, i) => (
            <Th key={i} align="right">{c.label}</Th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <Tr key={r.key}>
            <Td>
              {r.label}
              {r.running && <span className="text-[10px] ml-1.5" style={{ color: "var(--mut2)" }}>MTD</span>}
            </Td>
            {columns.map((c, i) => (
              <Td key={i} align="right" mono style={{ color: c.color?.(r.data, r.running) }}>
                {c.value(r.data)}
              </Td>
            ))}
          </Tr>
        ))}
        <tr style={{ borderTop: "1px dashed var(--rule2)" }}>
          <Td style={{ color: "var(--mut)", fontWeight: 500 }}>{targetLabel}</Td>
          {columns.map((c, i) => (
            <Td key={i} align="right" mono style={{ color: "var(--mut)" }}>{c.target}</Td>
          ))}
        </tr>
      </tbody>
    </DataTable>
  )
}
