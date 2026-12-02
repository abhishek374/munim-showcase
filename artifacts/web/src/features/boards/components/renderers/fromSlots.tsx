/**
 * Slots → props adapters — the bridge that lets an Ask-generated
 * `{component, slots}` tile draw through the SAME renderer cores the built-in
 * tiles use. A built-in tile feeds a core via a render-prop closure; a
 * generated tile feeds the SAME core through one of these declarative adapters
 * (columns/rows/sections → head/renderRow/sections). Both converge on one
 * renderer, so a generated tile is byte-identical to the built-in tile of its
 * type — the Phase B reproducibility guarantee.
 *
 * `renderFromSlots(component, slots, rows)` is the dispatch used by AnswerTile:
 * a stored card with a validated `component` draws here; anything unmapped
 * returns null and the caller keeps its flat table/chart fallback.
 *
 * MVP: `sectioned_table` (flat + fixed filter-sections; num/text/verdict cells).
 * The rows are the card's stored `tableData` (real, executed numbers) — the
 * slots carry only STRUCTURE, never invented data (a missing required slot
 * shows an explicit empty state, never fabricated content).
 */
import type { ReactNode } from "react"
import { Th, Td, Tr, StatusBadge, inr } from "@/features/boards/components/BoardChrome"
import { fmtNum } from "@/features/boards/components/TableGrammar"
import { SectionedTable, type TableSection } from "./SectionedTable"
import { StatBand } from "./StatBand"
import { SummaryQueue } from "./SummaryQueue"
import { RankedActionList } from "./RankedActionList"
import { ScorecardTable, type ScoreColumn, type ScoreRow } from "./ScorecardTable"
import { DualTable } from "./DualTable"
import { MonthlySnapshot, type SnapshotMetric } from "./MonthlySnapshot"
import { RowDrillPanel } from "./RowDrillPanel"
import { BandColumnsChart, type BandChannel } from "./BandColumnsChart"
import { CumulativeLineChart, type ChannelKey, type ByDate } from "./CumulativeLineChart"

/** Channel key → its fixed series hue (the model emits keys, never CSS vars). */
const CHANNEL_HUE: Record<string, string> = { all: "var(--ink)", stores: "var(--s1)", web: "var(--s2)" }

/** Executed result set (Fix A) — a multi-table component binds to these by name. */
export interface CardDataset {
  name: string
  rows: Row[]
}

/** Semantic tone name (what the LLM emits) → the CSS colour var. */
function toneColor(tone: unknown): string {
  return tone === "pos" ? "var(--pos)" : tone === "neg" ? "var(--neg)" : tone === "warn" ? "var(--warn)" : "var(--mut)"
}

type Row = Record<string, unknown>

/** How a RAW numeric cell is formatted by the renderer (fix B). */
export type SlotFormat = "inr" | "pct" | "days" | "x" | "int" | "number"

/** Colour a RAW numeric cell red only when it MISSES the threshold (design law:
 *  "colour only past a threshold; red carries the verb" — no green noise). */
export interface SlotColour {
  rule: "ceiling" | "band" | "floor"
  /** ceiling (≤ good) / floor (≥ good). */
  value?: number
  /** band [lo, hi] good. */
  lo?: number
  hi?: number
}

export interface SlotColumn {
  key: string
  label: string
  /** num → right-aligned mono + digit-budget format; verdict → a status badge. */
  type?: "num" | "text" | "verdict"
  align?: "left" | "right"
  /** Format a RAW number the renderer receives (fix B). String cells pass through. */
  format?: SlotFormat
  /** Colour the cell red when it misses this threshold (needs a raw number). */
  colour?: SlotColour
}

export interface SlotSection {
  id: string
  title: string
  /** Rows where `row[filterKey]` equals `filterValue` fall in this section. */
  filterKey?: string
  filterValue?: string | number
  defaultOpen?: boolean
  notePrefix?: string
  unit?: string
}

export interface SectionedTableSlots {
  columns: SlotColumn[]
  sections?: SlotSection[]
}

function EmptyTile({ note }: { note: string }) {
  return (
    <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
      {note}
    </div>
  )
}

/** Format a cell (fix B): a RAW number goes through the digit-budget grammar per
 *  `format`; a pre-formatted string (older answers) passes through; missing = —. */
export function fmtValue(v: unknown, format?: SlotFormat): ReactNode {
  if (v == null || v === "") return "—"
  if (typeof v !== "number") return String(v)
  switch (format) {
    case "inr": return inr(v)
    case "pct": return `${v.toFixed(1)}%`
    case "days": return String(Math.round(v))
    case "x": return `${v.toFixed(1)}×`
    case "int": return v.toLocaleString("en-IN")
    default: return fmtNum(v)
  }
}

/** Red only on a miss (design law); undefined (ink) when inside the threshold or
 *  when the cell isn't a raw number to compare. */
export function colourOf(v: unknown, colour?: SlotColour): string | undefined {
  if (!colour || typeof v !== "number") return undefined
  const miss = "var(--neg)"
  if (colour.rule === "ceiling" && typeof colour.value === "number") return v <= colour.value ? undefined : miss
  if (colour.rule === "floor" && typeof colour.value === "number") return v >= colour.value ? undefined : miss
  if (colour.rule === "band" && typeof colour.lo === "number" && typeof colour.hi === "number")
    return v >= colour.lo && v <= colour.hi ? undefined : miss
  return undefined
}

function cell(c: SlotColumn, row: Row): ReactNode {
  const v = row[c.key]
  if (c.type === "verdict") {
    return (
      <Td key={c.key}>
        {v == null || v === "" ? "—" : <StatusBadge>{String(v)}</StatusBadge>}
      </Td>
    )
  }
  // A column is numeric if typed num OR given a numeric format.
  const numeric = c.type === "num" || c.format != null
  const align = c.align ?? (numeric ? "right" : "left")
  const colour = colourOf(v, c.colour)
  const display = c.format != null ? fmtValue(v, c.format) : v == null ? "—" : typeof v === "number" && numeric ? fmtNum(v) : String(v)
  return (
    <Td key={c.key} align={align} mono={numeric} style={colour ? { color: colour } : undefined}>
      {display}
    </Td>
  )
}

function SectionedTableFromSlots({ slots, rows }: { slots: SectionedTableSlots; rows: Row[] }) {
  const columns = slots.columns ?? []
  if (!columns.length) return <EmptyTile note="This tile has no columns to show." />

  const head = (
    <>
      {columns.map((c) => (
        <Th key={c.key} align={c.align ?? (c.type === "num" ? "right" : "left")}>
          {c.label}
        </Th>
      ))}
    </>
  )
  const renderRow = (row: Row, i: number) => <Tr key={i}>{columns.map((c) => cell(c, row))}</Tr>

  if (slots.sections?.length) {
    const sections: TableSection<Row>[] = slots.sections.map((s) => ({
      id: s.id,
      defaultOpen: s.defaultOpen ?? true,
      title: s.title,
      notePrefix: s.notePrefix ?? "",
      unit: s.unit ?? "rows",
      rows:
        s.filterKey != null
          ? rows.filter((r) => String(r[s.filterKey!]) === String(s.filterValue))
          : rows,
      renderRow,
    }))
    return <SectionedTable colSpan={columns.length} head={head} sections={sections} />
  }

  return <SectionedTable colSpan={columns.length} head={head} rows={rows} renderRow={renderRow} />
}

// ── ranked_action_list ────────────────────────────────────────────────────────
export interface RankedActionListSlots {
  columns: SlotColumn[]
  /** The bold total/summary row (a pre-formatted value). */
  total?: { label: string; value: string | number }
}

function RankedActionListFromSlots({ slots, rows }: { slots: RankedActionListSlots; rows: Row[] }) {
  const columns = slots.columns ?? []
  if (!columns.length) return <EmptyTile note="This tile has no columns to show." />
  const head = (
    <>
      {columns.map((c) => (
        <Th key={c.key} align={c.align ?? (c.type === "num" ? "right" : "left")}>{c.label}</Th>
      ))}
    </>
  )
  const renderRow = (row: Row, i: number) => <Tr key={i}>{columns.map((c) => cell(c, row))}</Tr>
  const totalRow = slots.total ? (
    <tr style={{ borderTop: "2px solid var(--rule2)" }}>
      <td className="text-[13px] font-semibold px-3 py-[9px] first:pl-5" colSpan={Math.max(1, columns.length - 1)}>
        {slots.total.label}
      </td>
      <td className="num text-[13px] font-semibold text-right px-3 py-[9px] last:pr-5">{String(slots.total.value)}</td>
    </tr>
  ) : (
    <></>
  )
  return <RankedActionList rows={rows} renderRow={renderRow} head={head} totalRow={totalRow} />
}

// ── stat_band ─────────────────────────────────────────────────────────────────
export interface StatBandSlots {
  stats: { label: string; value: string; change?: string; changeTone?: string; foot?: string; valueTone?: string }[]
}

function StatBandFromSlots({ slots }: { slots: StatBandSlots }) {
  const stats = slots.stats ?? []
  if (!stats.length) return <EmptyTile note="No KPIs to show." />
  return (
    <StatBand
      cards={stats.map((s) => ({
        label: s.label,
        value: s.value,
        change: s.change ?? "",
        changeTone: toneColor(s.changeTone),
        foot: s.foot,
        valueTone: s.valueTone ? toneColor(s.valueTone) : undefined,
      }))}
    />
  )
}

// ── summary_queue ─────────────────────────────────────────────────────────────
export interface SummaryQueueSlots {
  items: { headline: string; line?: string; action?: string; tone?: string }[]
}

function SummaryQueueFromSlots({ slots }: { slots: SummaryQueueSlots }) {
  const items = slots.items ?? []
  return (
    <SummaryQueue
      items={items}
      emptyText="Nothing needs your attention right now."
      renderItem={(it, { index }) => (
        <div key={index} className="flex gap-3 px-4 md:px-5 py-3.5 border-t first:border-t-0" style={{ borderColor: "var(--rule)" }}>
          <span className="w-[5px] rounded-[3px] shrink-0 self-stretch" style={{ background: toneColor(it.tone) }} />
          <div>
            <div className="text-[13.5px] font-semibold">{it.headline}</div>
            {it.line && <div className="text-[12.5px] mt-0.5 leading-relaxed" style={{ color: "var(--mut)" }}>{it.line}</div>}
            {it.action && <div className="text-[12px] mt-1 font-medium" style={{ color: "var(--acc)" }}>→ {it.action}</div>}
          </div>
        </div>
      )}
    />
  )
}

// ── scorecard_table (fix B — needs raw numbers for the colour-vs-target) ────────
export interface ScorecardSlots {
  firstColLabel?: string
  /** tableData key whose value labels each row (a week / month). */
  periodKey: string
  /** tableData key whose truthy value marks the running (MTD) row. */
  runningKey?: string
  /** Each KPI column: raw-number `format` + `colour` (vs target) + a target cell. */
  columns: (SlotColumn & { target?: string })[]
}

function ScorecardTableFromSlots({ slots, rows }: { slots: ScorecardSlots; rows: Row[] }) {
  const cols = slots.columns ?? []
  if (!cols.length || !slots.periodKey) return <EmptyTile note="This scorecard has no columns to show." />
  const columns: ScoreColumn<Row>[] = cols.map((c) => ({
    label: c.label,
    value: (r) => fmtValue(r[c.key], c.format),
    // The running (MTD) row is never coloured against a closed-period target.
    color: (r, running) => (running ? undefined : colourOf(r[c.key], c.colour)),
    target: c.target ?? "—",
  }))
  const scoreRows: ScoreRow<Row>[] = rows.map((r, i) => ({
    key: String(i),
    label: String(r[slots.periodKey] ?? ""),
    running: slots.runningKey ? Boolean(r[slots.runningKey]) : false,
    data: r,
  }))
  return <ScorecardTable firstColLabel={slots.firstColLabel ?? "Period"} columns={columns} rows={scoreRows} />
}

// ── dual_table (Fix A — each table binds to an executed dataset dN) ─────────────
export interface DualTableSlots {
  tables: { title?: string; dataset: string; columns: SlotColumn[] }[]
}

function DualTableFromSlots({ slots, datasets }: { slots: DualTableSlots; datasets: CardDataset[] }) {
  const byName = new Map(datasets.map((d) => [d.name, d.rows]))
  const tables = (slots.tables ?? []).map((t) => {
    const cols = t.columns ?? []
    const rows = byName.get(t.dataset) ?? []
    return {
      caption: t.title ? (
        <div className="px-4 md:px-5 pt-3.5 pb-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>{t.title}</div>
      ) : undefined,
      head: (
        <>
          {cols.map((c) => (
            <Th key={c.key} align={c.align ?? (c.type === "num" || c.format != null ? "right" : "left")}>{c.label}</Th>
          ))}
        </>
      ),
      body: rows.length ? (
        rows.map((r, i) => <Tr key={i}>{cols.map((c) => cell(c, r))}</Tr>)
      ) : (
        <Tr><Td>—</Td></Tr>
      ),
    }
  })
  if (!tables.length) return <EmptyTile note="This tile has no tables to show." />
  return <DualTable tables={tables} />
}

// ── monthly_snapshot (metrics=rows, months=cols; rows are the months) ──────────
export interface MonthlySnapshotSlots {
  firstColLabel?: string
  /** tableData key with the month label. */
  monthKey: string
  /** tableData key whose truthy value marks the running (MTD) month. */
  runningKey?: string
  /** Each metric = one ROW of the grid: a tableData key + format + target + colour. */
  metrics: (SlotColumn & { sub?: string; target?: string; mtdInline?: boolean })[]
}

function MonthlySnapshotFromSlots({ slots, rows }: { slots: MonthlySnapshotSlots; rows: Row[] }) {
  const mcs = slots.metrics ?? []
  if (!mcs.length || !slots.monthKey) return <EmptyTile note="This snapshot has no metrics to show." />
  type M = Row & { month: string; running: boolean }
  const months: M[] = rows.map((r) => ({
    ...r,
    month: String(r[slots.monthKey] ?? ""),
    running: slots.runningKey ? Boolean(r[slots.runningKey]) : false,
  }))
  const metrics: SnapshotMetric<M>[] = mcs.map((mc) => ({
    label: mc.label,
    sub: mc.sub,
    value: (m) => fmtValue(m[mc.key], mc.format),
    color: (m) => (m.running ? undefined : colourOf(m[mc.key], mc.colour)),
    target: mc.target ?? "—",
    mtdInline: mc.mtdInline,
  }))
  return (
    <MonthlySnapshot
      months={months}
      firstColLabel={slots.firstColLabel ?? "Metric"}
      monthHeader={(m) => (
        <>
          {m.month}
          <div className="text-[9.5px] font-normal" style={{ color: "var(--mut2)" }}>{m.running ? "running · MTD" : "closed"}</div>
        </>
      )}
      metrics={metrics}
    />
  )
}

// ── row_drill_panel (a row list; tap a row → its fields as a detail panel) ───────
export interface RowDrillPanelSlots {
  columns: SlotColumn[]
  /** Fields shown in the drill panel (default: the row's non-column fields). */
  detailColumns?: SlotColumn[]
}

function RowDrillPanelFromSlots({ slots, rows }: { slots: RowDrillPanelSlots; rows: Row[] }) {
  const cols = slots.columns ?? []
  if (!cols.length) return <EmptyTile note="This tile has no columns to show." />
  const colKeys = new Set(cols.map((c) => c.key))
  const detailCols = (r: Row): SlotColumn[] =>
    slots.detailColumns?.length
      ? slots.detailColumns
      : Object.keys(r)
          .filter((k) => !colKeys.has(k))
          .map((k) => ({ key: k, label: k }))
  return (
    <RowDrillPanel
      colSpan={cols.length}
      head={<>{cols.map((c) => <Th key={c.key} align={c.align ?? (c.type === "num" || c.format != null ? "right" : "left")}>{c.label}</Th>)}</>}
      rows={rows}
      renderRow={(r) => cols.map((c) => cell(c, r))}
      renderDrill={(r) => {
        const dc = detailCols(r)
        if (!dc.length) return <div className="p-3.5 text-[12px]" style={{ color: "var(--mut2)" }}>No further detail.</div>
        return (
          <div className="p-3.5 grid gap-x-6 gap-y-1.5" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))" }}>
            {dc.map((d) => (
              <div key={d.key} className="flex justify-between text-[12px]">
                <span style={{ color: "var(--mut)" }}>{d.label}</span>
                <span className="num">{fmtValue(r[d.key], d.format)}</span>
              </div>
            ))}
          </div>
        )
      }}
    />
  )
}

// ── band_columns_chart (per-period value vs its forecast BAND) ──────────────────
// NOTE: the band {lo,hi} is authored in the slots for now. The real path is a
// forecast-interval metric (see forecast_model.py's lower_80/upper_80) surfaced
// as an executed dataset — TODO, then this binds to it instead of authored data.
export interface BandColumnsSlots {
  nowHour?: number
  channels: {
    label: string
    soldSoFar?: number
    expectedByNow?: number
    index?: number | null
    plan?: number
    projectedClose?: number | null
    hours: { hour: number; actual: number | null; lo: number; hi: number; avg7?: number | null }[]
  }[]
}

function BandColumnsChartFromSlots({ slots }: { slots: BandColumnsSlots }) {
  const channels: BandChannel[] = (slots.channels ?? []).map((c) => ({
    label: c.label,
    soldSoFar: c.soldSoFar ?? 0,
    expectedByNow: c.expectedByNow ?? 0,
    index: c.index ?? null,
    plan: c.plan ?? 0,
    projectedClose: c.projectedClose ?? null,
    hours: (c.hours ?? []).map((h) => ({ hour: h.hour, actual: h.actual ?? null, lo: h.lo ?? 0, hi: h.hi ?? 0, avg7: h.avg7 ?? null })),
  }))
  if (!channels.length) return <EmptyTile note="This chart has no channels to show." />
  return <BandColumnsChart channels={channels} nowHour={slots.nowHour ?? 16} />
}

// ── cumulative_line_chart (cumulative actual-then-forecast lines per channel) ───
export interface CumulativeSlots {
  channels?: { key: ChannelKey; label: string }[]
  panels: { title: string; note: string; from: string; to: string; tickEvery: number }[]
  latest: string
  actual?: Partial<Record<ChannelKey, Record<string, number>>>
  forecast?: Partial<Record<ChannelKey, Record<string, number>>>
}

function CumulativeLineChartFromSlots({ slots }: { slots: CumulativeSlots }) {
  const toByDate = (o?: Partial<Record<ChannelKey, Record<string, number>>>): ByDate => {
    const r: ByDate = { all: new Map(), stores: new Map(), web: new Map() }
    ;(["all", "stores", "web"] as ChannelKey[]).forEach((k) => {
      for (const [d, v] of Object.entries(o?.[k] ?? {})) r[k].set(d, Number(v))
    })
    return r
  }
  const channels = (slots.channels ?? [
    { key: "all", label: "Overall" },
    { key: "stores", label: "Retail" },
    { key: "web", label: "Website" },
  ]).map((c) => ({ key: c.key, label: c.label, hue: CHANNEL_HUE[c.key] ?? "var(--ink)" }))
  if (!slots.panels?.length || !slots.latest) return <EmptyTile note="This chart has no periods to show." />
  return (
    <CumulativeLineChart
      channels={channels}
      panels={slots.panels}
      latest={slots.latest}
      actualByDate={toByDate(slots.actual)}
      forecastByDate={toByDate(slots.forecast)}
    />
  )
}

/**
 * Dispatch a validated `{component, slots}` to its generic renderer. `rows` is
 * the card's tableData (single-table components); `datasets` are the executed
 * result sets a multi-table component binds to by name (Fix A). Returns null for
 * any component not yet wired, so the caller falls back to its flat table/chart.
 */
export function renderFromSlots(
  component: string | undefined,
  slots: unknown,
  rows: Row[],
  datasets: CardDataset[] = [],
): ReactNode | null {
  if (!component || !slots || typeof slots !== "object") return null
  switch (component) {
    case "sectioned_table":
      return <SectionedTableFromSlots slots={slots as SectionedTableSlots} rows={rows} />
    case "ranked_action_list":
      return <RankedActionListFromSlots slots={slots as RankedActionListSlots} rows={rows} />
    case "stat_band":
      return <StatBandFromSlots slots={slots as StatBandSlots} />
    case "summary_queue":
      return <SummaryQueueFromSlots slots={slots as SummaryQueueSlots} />
    case "scorecard_table":
      return <ScorecardTableFromSlots slots={slots as ScorecardSlots} rows={rows} />
    case "dual_table":
    case "faceted_table":
      // Faceted = the same N-tables shape, one sub-table per facet/dimension.
      return <DualTableFromSlots slots={slots as DualTableSlots} datasets={datasets} />
    case "monthly_snapshot":
      return <MonthlySnapshotFromSlots slots={slots as MonthlySnapshotSlots} rows={rows} />
    case "row_drill_panel":
      return <RowDrillPanelFromSlots slots={slots as RowDrillPanelSlots} rows={rows} />
    case "band_columns_chart":
      return <BandColumnsChartFromSlots slots={slots as BandColumnsSlots} />
    case "cumulative_line_chart":
      return <CumulativeLineChartFromSlots slots={slots as CumulativeSlots} />
    default:
      return null
  }
}
