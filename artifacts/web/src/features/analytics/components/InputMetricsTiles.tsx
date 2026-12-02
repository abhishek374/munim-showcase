/**
 * Input metrics tiles — the WIP board's "Input scorecard" and "Inputs vs
 * target" tiles (board-specs.ts keys wip:input-scorecard, wip:inputs-vs-target).
 *
 * Both read the SAME endpoint (useV3InputsScorecard → GET
 * /api/v3/inputs/scorecard), which is itself one computation shared with Ask
 * Munim's registry metrics (data-service metrics/input_metrics.py) — see
 * .claude/skills/munim-add-metric. This file only formats and lays the
 * numbers out; it computes nothing.
 */
import { useMemo, useState } from "react"
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react"
import {
  DataTable, Th, Td, Tr, MetricCell, StatusBadge, inr, num,
} from "@/features/boards/components/BoardChrome"
import {
  useV3InputsScorecard,
  type V3InputMetricKey,
  type V3InputScorecardRow,
  type V3InputStatus,
} from "../api-v3"

function pctVal(v: number | null, digits = 1): string {
  return v == null ? "—" : `${v.toFixed(digits)}%`
}

const METRIC_FORMAT: Record<V3InputMetricKey, (v: number | null) => string> = {
  footfall: (v) => num(v),
  conversion_rate: (v) => pctVal(v),
  avg_bill: (v) => inr(v),
  items_per_bill: (v) => (v == null ? "—" : v.toFixed(2)),
  in_stock_rate: (v) => pctVal(v),
  new_sku_share: (v) => pctVal(v),
  repeat_customer_share: (v) => pctVal(v),
}

const SHORT_LABEL: Record<V3InputMetricKey, string> = {
  footfall: "Footfall",
  conversion_rate: "Conversion",
  avg_bill: "Avg bill",
  items_per_bill: "Items/bill",
  in_stock_rate: "In-stock",
  new_sku_share: "New-SKU",
  repeat_customer_share: "Repeat",
}

/** watch/attention only — "within" stays ink-black (design law: colour is
 * the exception, a healthy board is mostly ink). */
function exceptionColor(status: V3InputStatus): string | undefined {
  if (status === "attention") return "var(--neg)"
  if (status === "watch") return "var(--warn)"
  return undefined
}

function badgeTone(status: V3InputStatus): "positive" | "warning" | "negative" | "neutral" {
  if (status === "attention") return "negative"
  if (status === "watch") return "warning"
  if (status === "within") return "positive"
  return "neutral"
}

function badgeLabel(status: V3InputStatus): string {
  if (status === "attention") return "Attention"
  if (status === "watch") return "Watch"
  if (status === "within") return "Within"
  return "—"
}

function deltaPct(current: number | null, baseline: number | null): number | null {
  if (current == null || baseline == null || baseline === 0) return null
  return ((current - baseline) / Math.abs(baseline)) * 100
}

// ── Tile: Input scorecard (stores x inputs) ─────────────────────────────────

export function InputScorecardTile() {
  const { data, isLoading, error } = useV3InputsScorecard(7)
  const [sortKey, setSortKey] = useState<V3InputMetricKey | null>(null)
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc")

  const sortedRows = useMemo(() => {
    if (!data) return []
    const network = data.rows.filter((r) => r.isNetwork)
    const stores = data.rows.filter((r) => !r.isNetwork)
    if (!sortKey) return [...network, ...stores]
    const dir = sortDir === "asc" ? 1 : -1
    const sorted = [...stores].sort((a, b) => {
      const av = a.inputs[sortKey]?.current
      const bv = b.inputs[sortKey]?.current
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
      return (av - bv) * dir
    })
    return [...network, ...sorted]
  }, [data, sortKey, sortDir])

  if (isLoading) return <TileEmpty text="Loading the input scorecard…" />
  if (error || !data) return <TileEmpty text="Munim could not reach the input scorecard." />

  const metrics = data.metrics

  function onSort(key: V3InputMetricKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === "desc" ? "asc" : "desc"))
    } else {
      setSortKey(key)
      setSortDir("desc")
    }
  }

  return (
    <div className="overflow-x-auto">
      <DataTable>
        <thead>
          <tr>
            <Th>Store</Th>
            {metrics.map((m) => (
              <Th key={m.key} align="right">
                <button
                  onClick={() => onSort(m.key)}
                  className="inline-flex items-center gap-0.5 hover:opacity-70"
                  aria-label={`Sort by ${m.label}`}
                >
                  {SHORT_LABEL[m.key]}
                  {sortKey === m.key ? (
                    sortDir === "desc" ? <ArrowDown className="w-3 h-3" /> : <ArrowUp className="w-3 h-3" />
                  ) : (
                    <ArrowUpDown className="w-3 h-3 opacity-40" />
                  )}
                </button>
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sortedRows.map((r) => (
            <ScorecardRow key={r.storeId} row={r} metrics={metrics.map((m) => m.key)} />
          ))}
        </tbody>
      </DataTable>
    </div>
  )
}

function ScorecardRow({ row, metrics }: { row: V3InputScorecardRow; metrics: V3InputMetricKey[] }) {
  return (
    <Tr emphasis={row.isNetwork}>
      <Td emphasis={row.isNetwork}>{row.storeName}</Td>
      {metrics.map((key) => {
        const cell = row.inputs[key]
        const delta = deltaPct(cell?.current ?? null, cell?.baseline ?? null)
        return (
          <Td key={key} align="right">
            <MetricCell
              main={METRIC_FORMAT[key](cell?.current ?? null)}
              sub={delta == null ? undefined : `${delta > 0 ? "+" : ""}${delta.toFixed(0)}% vs base`}
              subColor={exceptionColor(cell?.statusVsBaseline ?? null)}
            />
          </Td>
        )
      })}
    </Tr>
  )
}

// ── Tile: Inputs vs target (network level, one row per input) ──────────────

export function InputsVsTargetTile() {
  const { data, isLoading, error } = useV3InputsScorecard(7)
  if (isLoading) return <TileEmpty text="Loading inputs vs target…" />
  if (error || !data) return <TileEmpty text="Munim could not reach the input scorecard." />

  const network = data.rows.find((r) => r.isNetwork)
  if (!network) return <TileEmpty text="No network row in the input scorecard." />

  return (
    <div className="overflow-x-auto">
      <DataTable>
        <thead>
          <tr>
            <Th>Input</Th>
            <Th align="right">Current</Th>
            <Th align="right">Baseline</Th>
            <Th align="right">Target</Th>
            <Th align="right">Own best</Th>
            <Th align="right">Status</Th>
            <Th align="right">₹ gap</Th>
          </tr>
        </thead>
        <tbody>
          {data.metrics.map((m) => {
            const cell = network.inputs[m.key]
            const fmt = METRIC_FORMAT[m.key]
            const worstOf = cell.statusVsTarget === "attention" || cell.statusVsBaseline === "attention"
              ? "attention"
              : cell.statusVsTarget === "watch" || cell.statusVsBaseline === "watch"
                ? "watch"
                : cell.statusVsBaseline ?? cell.statusVsTarget
            return (
              <Tr key={m.key}>
                <Td>{m.label}</Td>
                <Td align="right" mono>{fmt(cell.current)}</Td>
                <Td align="right" mono style={{ color: "var(--mut2)" }}>{fmt(cell.baseline)}</Td>
                <Td align="right" mono style={{ color: "var(--mut2)" }}>{fmt(cell.target)}</Td>
                <Td align="right" mono style={{ color: "var(--mut2)" }}>{fmt(cell.ownBest)}</Td>
                <Td align="right">
                  <StatusBadge tone={badgeTone(worstOf as V3InputStatus)}>{badgeLabel(worstOf as V3InputStatus)}</StatusBadge>
                </Td>
                <Td align="right" mono style={{ color: cell.gapInr ? "var(--neg)" : "var(--mut2)" }}>
                  {cell.gapInr && cell.gapInr > 0 ? inr(cell.gapInr) : "—"}
                </Td>
              </Tr>
            )
          })}
        </tbody>
      </DataTable>
    </div>
  )
}

function TileEmpty({ text }: { text: string }) {
  return (
    <div className="px-4 md:px-5 py-6 text-[13px]" style={{ color: "var(--mut)" }}>
      {text}
    </div>
  )
}
