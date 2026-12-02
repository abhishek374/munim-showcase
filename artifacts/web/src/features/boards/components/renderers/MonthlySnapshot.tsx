/**
 * MonthlySnapshot — the ONE generic renderer for the `monthly_snapshot`
 * component: a slow scorecard read month-on-month. Metrics are ROWS, months are
 * the COLUMNS (the sanctioned dates-as-columns case — the month grid IS the
 * point), a target column on the right, and an optional category breakdown that
 * opens below. The running month carries an MTD marker and is never coloured
 * against a closed-period target; a metric's colour fires only past its target
 * bar (a flag, not a verdict — high GMROI on low turns can still be healthy).
 *
 * The month grid is config-driven (each metric supplies its cell formatter,
 * colour rule, and target cell). The category-breakdown drill is bespoke
 * interaction, so the tile composes it and passes it as `breakdown` — the
 * renderer owns the law-bearing grid, the tile owns the drill.
 */
import type { ReactNode } from "react"
import { DataTable, Th, Td, Tr } from "@/features/boards/components/BoardChrome"

/** A month column — `running` flags the in-progress (MTD) month. */
export interface SnapshotMonth {
  month: string
  running: boolean
}

export interface SnapshotMetric<M> {
  label: ReactNode
  /** Muted sub-line under the label (e.g. "month-end value"). */
  sub?: ReactNode
  /** The per-month cell content, formatted. */
  value: (m: M) => ReactNode
  /** Colour past the metric's target bar; running month stays uncoloured. */
  color?: (m: M) => string | undefined
  /** The muted target-column cell ("55–65", "≤ 10%", "—"). */
  target: ReactNode
  /** Show an inline "MTD" marker before the value on the running month. */
  mtdInline?: boolean
}

interface MonthlySnapshotProps<M extends SnapshotMonth> {
  months: M[]
  /** The column header for a month (its label + running/closed sub-line). */
  monthHeader: (m: M) => ReactNode
  metrics: SnapshotMetric<M>[]
  /** First-column header (default "Metric"). */
  firstColLabel?: ReactNode
  /** The composed category-breakdown block, rendered under the grid. */
  breakdown?: ReactNode
}

export function MonthlySnapshot<M extends SnapshotMonth>({
  months,
  monthHeader,
  metrics,
  firstColLabel = "Metric",
  breakdown,
}: MonthlySnapshotProps<M>) {
  return (
    <div>
      {/* Metrics are the ROWS here — sorting turns/GMROI/aged% against one
          another by a month's value is meaningless, so this grid opts out of
          the grammar's default header sort (guidelines §16). */}
      <DataTable sortable={false}>
        <thead>
          <tr>
            <Th>{firstColLabel}</Th>
            {months.map((m) => (
              <Th key={m.month} align="right">{monthHeader(m)}</Th>
            ))}
            <Th align="right">Target</Th>
          </tr>
        </thead>
        <tbody>
          {metrics.map((metric, i) => (
            <Tr key={i}>
              <Td>
                {metric.label}
                {metric.sub && <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>{metric.sub}</div>}
              </Td>
              {months.map((m) => (
                <Td key={m.month} align="right" mono style={{ color: metric.color?.(m) }}>
                  {metric.mtdInline && m.running && (
                    <span className="text-[9.5px] mr-1" style={{ color: "var(--mut2)" }}>MTD</span>
                  )}
                  {metric.value(m)}
                </Td>
              ))}
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{metric.target}</Td>
            </Tr>
          ))}
        </tbody>
      </DataTable>
      {breakdown}
    </div>
  )
}
