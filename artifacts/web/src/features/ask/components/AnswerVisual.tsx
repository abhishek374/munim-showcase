import { useMemo, useState } from "react"
import { ArrowDown, ArrowUp, ArrowUpDown, BarChart3, Table2 } from "lucide-react"
import type { AskAnswer, AskAnswerCardEntry, AskChartPoint, AskReportBlock } from "../api"
import { tableCsv } from "../answer-csv"
import { dataColumns, hasImages, rowImage } from "../table-decorations"
import {
  columnKind,
  nextTableSort,
  parseCellNumber,
  readTableSort,
  sortDirLabel,
  sortRows,
  summaryDetector,
  writeTableSort,
  type TableSort,
} from "../table-sort"
import { renderFromSlots } from "@/features/boards/components/renderers/fromSlots"
import { inr } from "@/features/boards/components/BoardChrome"
import { AnswerChart, normalizeChartKind, WaterfallChart, compactNumber } from "./AnswerChart"
import { AnswerProse } from "./AnswerProse"

/** A malformed `values` entry (wrong length, non-finite numbers) degrades to
 *  the point's own `value` rather than corrupting the chart — same "never to
 *  nothing" rule the server applies. */
function cleanValues(point: AskChartPoint): number[] | undefined {
  if (!Array.isArray(point.values) || !point.values.length) return undefined
  return point.values.every((v) => typeof v === "number" && Number.isFinite(v)) ? point.values : undefined
}

function chartPointsOf(answer: AskAnswer): AskChartPoint[] {
  return Array.isArray(answer.chartData)
    ? answer.chartData.filter(
        (point): point is AskChartPoint =>
          point !== null &&
          typeof point === "object" &&
          typeof point.label === "string" &&
          point.label.trim().length > 0 &&
          typeof point.value === "number" &&
          Number.isFinite(point.value),
      ).map((point) => ({ ...point, values: cleanValues(point) }))
    : []
}

function statsOf(
  answer: AskAnswer,
  points: { label: string; value: number }[],
): { label: string; value: string }[] {
  if (Array.isArray(answer.stats) && answer.stats.length) return answer.stats.slice(0, 3)
  if (!points.length) return []

  const total = points.reduce((sum, point) => sum + point.value, 0)
  const top = [...points].sort((x, y) => y.value - x.value)[0]
  return [
    // House number rule (answer-prompt rule 2, applied client-side too):
    // past 4 digits a figure reads in L/K/Cr with 1–2 decimals, never as a
    // comma wall — "3,31,04,43,261" on a glance card told the owner nothing.
    { label: "Total", value: Math.abs(total) >= 10_000 ? compactNumber(total) : total.toLocaleString("en-IN") },
    { label: "Highest", value: top?.label ?? "—" },
    { label: "Points", value: String(points.length) },
  ]
}

// ── Table → chart derivation (30-Aug) ────────────────────────────────────────
// The engine picks ONE native form per answer (chart/table are exclusive
// server-side), but the reader can flip either way: a chart flattens to rows,
// and a table charts by parsing the label/value columns out of the rows it
// already shows — so the chart can never carry a number the table doesn't.

/**
 * Chart points derived from table rows: label = the first mostly-text column,
 * value = the first mostly-parseable other column. Null when the table has no
 * plottable shape — that answer keeps its table and shows no toggle.
 */
function tableChartPoints(rows: Record<string, unknown>[]): { label: string; value: number }[] | null {
  if (rows.length < 2) return null
  const sample = rows.slice(0, 20)
  const columns = dataColumns(Array.from(new Set(sample.flatMap((r) => Object.keys(r)))))
  if (columns.length < 2) return null

  const parseCount = (col: string) => sample.filter((r) => parseCellNumber(r[col]) !== null).length
  const labelCol =
    columns.find((c) => parseCount(c) <= sample.length / 2) ?? columns[0]!
  const valueCol = columns.find((c) => c !== labelCol && parseCount(c) >= Math.max(3, sample.length / 2))
  if (!valueCol) return null
  // Rows of different measures (₹ sales, an order count, a % rate) share no
  // axis: a bar chart of them compares nothing (founder, 20-Nov-2026), so the
  // table has no chart form.
  if (mixedUnits(sample.map((r) => r[valueCol]))) return null

  const points = sample.flatMap((r) => {
    const value = parseCellNumber(r[valueCol])
    const label = r[labelCol]
    return value !== null && label != null && String(label).trim()
      ? [{ label: String(label), value }]
      : []
  })
  return points.length >= 3 ? points : null
}

/**
 * The table's columns in display order. A stored answer's rows come back from
 * jsonb with their keys re-sorted (shortest first: "Actual" before "Metric"),
 * so the server's own order (tableColumns) wins; an older answer without it
 * gets its naming column — the mostly-text one — moved to the front.
 */
export function orderedColumns(rows: Record<string, unknown>[], order?: string[] | null): string[] {
  const all = dataColumns(Array.from(new Set(rows.flatMap((row) => Object.keys(row)))))
  if (order?.length) {
    const known = order.filter((c) => all.includes(c))
    return [...known, ...all.filter((c) => !known.includes(c))]
  }
  const sample = rows.slice(0, 20)
  const texty = (c: string) =>
    sample.filter((r) => r[c] != null && r[c] !== "—" && parseCellNumber(r[c]) === null).length > sample.length / 2
  if (!all.length || texty(all[0]!)) return all
  const label = all.find(texty)
  return label ? [label, ...all.filter((c) => c !== label)] : all
}

/** The unit a cell is written in: ₹, %, or a plain number. */
function cellUnit(v: unknown): "inr" | "pct" | "num" | null {
  if (typeof v === "number") return Number.isFinite(v) ? "num" : null
  if (typeof v !== "string" || parseCellNumber(v) === null) return null
  if (v.includes("₹")) return "inr"
  if (v.trim().endsWith("%")) return "pct"
  return "num"
}

/** True when a column's cells are written in more than one unit. */
export function mixedUnits(cells: unknown[]): boolean {
  return new Set(cells.map(cellUnit).filter(Boolean)).size > 1
}

/** A raw rupee amount as the data service writes it ("₹3,95,326.67"), not
 *  one already in the house tiers ("₹3.9L", "₹64.9K"). */
const RAW_INR = /^[−-]?₹\s*-?[\d,]+(?:\.\d+)?$/

export function cellText(value: unknown): string {
  if (value == null) return "—"
  if (typeof value === "number") return value.toLocaleString("en-IN")
  if (typeof value === "boolean") return value ? "Yes" : "No"
  // ₹ in lakh / crore like every other card (24-Nov-2026: an answer card
  // showed ₹3,95,326.67 next to cards reading ₹1.3k). The CSV keeps the
  // exact value — only the cell's display is tiered.
  if (typeof value === "string" && RAW_INR.test(value.trim())) {
    const n = parseCellNumber(value)
    return n === null ? value : inr(n)
  }
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const TONE_COLOR: Record<string, string> = {
  pos: "var(--pos, #16a34a)",
  neg: "var(--neg, #dc2626)",
  warn: "var(--warn, #d97706)",
  mut: "var(--mut2)",
}

/** Rows painted in the DOM. The rest live behind the Download CTA, not a scrollbar. */
const TABLE_PREVIEW_ROWS = 100
/** Below this the table is small enough that the card-menu CSV export suffices. */
const TABLE_CTA_MIN_ROWS = 30

function downloadRowsCsv(rows: Record<string, unknown>[]) {
  const content = tableCsv(rows)
  if (!content) return
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = "munim-table.csv"
  a.click()
  URL.revokeObjectURL(url)
}

function DataTable({
  rows,
  sortStorageKey,
  columnOrder,
  collapseAt,
}: {
  rows: Record<string, unknown>[]
  sortStorageKey?: string
  columnOrder?: string[] | null
  /** Show only the first N rows (in the current sort) with a "Show all" toggle.
   *  Digest and pulse cards pass 15 (founder, 24-Nov-2026: "top 15 with an
   *  option to expand"). Absent: every row, as in chat. */
  collapseAt?: number
}) {
  const [expanded, setExpanded] = useState(false)
  const columns = rows.length ? orderedColumns(rows, columnOrder) : []
  // Header-click sort. Default = the engine's own order (never stored);
  // an override is remembered per person per tile when a storage key is
  // given (board tiles), and ignored when that column has gone away.
  const [sortState, setSortState] = useState<TableSort | null>(() =>
    sortStorageKey ? readTableSort(sortStorageKey) : null,
  )
  const sort = sortState && columns.includes(sortState.column) ? sortState : null
  const sortKind = sort ? columnKind(rows, sort.column) : "text"
  const sorted = useMemo(() => sortRows(rows, sort, sortKind), [rows, sort, sortKind])
  // While sorted, the pinned summary rows (Total / Average / Others — see
  // summaryDetector) sit at the bottom under a divider so they read as a
  // footer, not as the smallest values.
  const firstSummaryIndex = useMemo(() => {
    if (!sort) return -1
    const isSummary = summaryDetector(rows, sort.column, sortKind)
    return sorted.findIndex((row) => isSummary(row))
  }, [rows, sorted, sort, sortKind])
  if (!columns.length) return null
  const preview = sorted.slice(0, TABLE_PREVIEW_ROWS)
  // A collapse that hides one or two rows saves nothing — show them.
  const collapsible = collapseAt !== undefined && preview.length > collapseAt + 2
  const shown = collapsible && !expanded ? preview.slice(0, collapseAt) : preview
  // Server-attached image decorations ("_image") render as a leading
  // thumbnail column — a decoration key is never a data column (see
  // table-decorations.ts), so a row without one just leaves the cell empty.
  const withImages = hasImages(preview)

  function applySort(next: TableSort | null) {
    setSortState(next)
    if (sortStorageKey) writeTableSort(sortStorageKey, next)
  }
  function onHeaderClick(column: string) {
    applySort(nextTableSort(sort, column, columnKind(rows, column)))
  }
  function headerTitle(column: string): string {
    const kind = columnKind(rows, column)
    const next = nextTableSort(sort, column, kind)
    return next ? `Sort by ${column}, ${sortDirLabel(next.dir, kind)}` : "Back to default order"
  }

  const showFooter = rows.length > TABLE_CTA_MIN_ROWS || sort !== null
  return (
    <div className="rounded-[10px] border" style={{ borderColor: "var(--rule)" }}>
      {/* Scrolls both ways: sideways for wide tables, down through the preview. */}
      <div className="overflow-x-auto overflow-y-auto" style={{ maxHeight: 430 }}>
        <table className="w-full border-collapse text-[12px]" data-testid="answer-table">
          <thead>
            <tr style={{ background: "var(--bg)" }}>
              {withImages && (
                <th aria-label="Image" className="w-[44px]" style={{ borderBottom: "1px solid var(--rule)" }} />
              )}
              {columns.map((column) => {
                const active = sort?.column === column
                return (
                  <th
                    key={column}
                    scope="col"
                    aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                    className="px-3 py-2 text-left font-medium whitespace-nowrap"
                    style={{ color: active ? "var(--acc)" : "var(--mut2)", borderBottom: "1px solid var(--rule)" }}
                  >
                    <button
                      type="button"
                      onClick={() => onHeaderClick(column)}
                      aria-label={`Sort by ${column}`}
                      title={headerTitle(column)}
                      className="group inline-flex items-center gap-1 hover:opacity-70"
                      style={{ color: "inherit" }}
                      data-testid="sort-header"
                    >
                      {column}
                      {active ? (
                        sort.dir === "desc" ? <ArrowDown size={12} /> : <ArrowUp size={12} />
                      ) : (
                        <ArrowUpDown size={12} className="opacity-0 group-hover:opacity-40" data-no-print />
                      )}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) => (
              <tr
                key={index}
                className="border-t"
                style={{
                  borderColor: "var(--rule)",
                  ...(index === firstSummaryIndex ? { borderTopWidth: 2, borderTopColor: "var(--mut2)" } : {}),
                }}
                data-summary-row={firstSummaryIndex >= 0 && index >= firstSummaryIndex ? "true" : undefined}
              >
                {withImages && (
                  <td className="pl-3 pr-0 py-1.5">
                    {rowImage(row) && (
                      <img
                        src={rowImage(row)!}
                        alt=""
                        loading="lazy"
                        className="w-8 h-8 rounded-[8px] object-cover border"
                        style={{ borderColor: "var(--rule)", background: "var(--hov)" }}
                        data-testid="row-thumb"
                        onError={(e) => {
                          e.currentTarget.style.visibility = "hidden"
                        }}
                      />
                    )}
                  </td>
                )}
                {columns.map((column) => (
                  <td key={column} className="px-3 py-2 whitespace-nowrap">
                    {cellText(row[column])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {collapsible && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full px-3 py-2 text-[11.5px] font-medium border-t text-left"
          style={{ color: "var(--acc)", borderColor: "var(--rule)" }}
          aria-expanded={expanded}
          data-testid="table-expand"
          data-no-print
        >
          {expanded
            ? `Show top ${collapseAt} only`
            : `Show all ${preview.length.toLocaleString("en-IN")} rows (${(preview.length - collapseAt!).toLocaleString("en-IN")} more)`}
        </button>
      )}
      {showFooter && (
        <div
          className="px-3 py-2 text-[11px] flex items-center justify-between gap-2 border-t"
          style={{ color: "var(--mut2)", borderColor: "var(--rule)" }}
          data-no-print
        >
          <span data-testid="table-footer-note">
            {sort && (
              <>
                Sorted by {sort.column}, {sortDirLabel(sort.dir, sortKind)}
                {" · "}
                <button
                  type="button"
                  onClick={() => applySort(null)}
                  className="font-medium underline underline-offset-2"
                  style={{ color: "var(--acc)" }}
                  data-testid="reset-sort"
                >
                  Reset to default order
                </button>
                {rows.length > TABLE_CTA_MIN_ROWS && " · "}
              </>
            )}
            {rows.length > TABLE_PREVIEW_ROWS
              ? `Showing first ${TABLE_PREVIEW_ROWS} of ${rows.length.toLocaleString("en-IN")} rows`
              : rows.length > TABLE_CTA_MIN_ROWS
                ? `${rows.length.toLocaleString("en-IN")} rows`
                : null}
          </span>
          {rows.length > TABLE_CTA_MIN_ROWS && (
            <button
              type="button"
              onClick={() => downloadRowsCsv(sorted)}
              className="font-medium underline underline-offset-2"
              style={{ color: "var(--acc)" }}
              data-testid="download-all-rows"
            >
              Download all {rows.length.toLocaleString("en-IN")} rows (CSV)
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Report mode: the server's answer-stage gate decided this answer is a
 * mini-report and validated every block (structure + chart values grounded
 * against executed numbers), so the client's job is only to draw them in
 * order. Takes precedence over the single flat chart/table, which the server
 * still fills as the fallback for surfaces that don't render blocks.
 */
function ReportBlocks({ blocks, sortStorageKey }: { blocks: AskReportBlock[]; sortStorageKey?: string }) {
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="answer-report">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "stats":
            return (
              <div key={index} className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {block.stats.map((stat, statIndex) => (
                  <div key={statIndex} className="rounded-[10px] px-3 py-2" style={{ background: "var(--bg)" }}>
                    <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
                      {stat.label}
                    </div>
                    <div className="num mt-0.5 font-semibold" style={{ fontSize: 17, letterSpacing: "-0.02em" }}>
                      {stat.value}
                    </div>
                    {stat.change && (
                      <div className="text-[10.5px] mt-0.5" style={{ color: TONE_COLOR[stat.changeTone ?? "mut"] }}>
                        {stat.change}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )
          case "note":
            return (
              <p key={index} className="text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
                {block.text}
              </p>
            )
          case "chart":
            return (
              <div key={index}>
                <div className="text-[12px] font-medium mb-1" style={{ color: "var(--mut)" }}>
                  {block.title}
                </div>
                <AnswerChart data={block.data} type={block.chartType} />
              </div>
            )
          case "table":
            return (
              <div key={index}>
                <div className="text-[12px] font-medium mb-1" style={{ color: "var(--mut)" }}>
                  {block.title}
                </div>
                <DataTable rows={block.rows} sortStorageKey={sortStorageKey ? `${sortStorageKey}:block${index}` : undefined} />
              </div>
            )
          case "waterfall":
            return (
              <div key={index}>
                <div className="text-[12px] font-medium mb-1" style={{ color: "var(--mut)" }}>
                  {block.title}
                </div>
                <WaterfallChart steps={block.steps} />
              </div>
            )
          default:
            return null
        }
      })}
    </div>
  )
}

/** One entry of a card set, rendered as a framed mini-answer. Recursion is
 *  safe: the mini-answer never carries `cards` of its own. */
function AnswerSetCard({ card, index }: { card: AskAnswerCardEntry; index: number }) {
  const mini: AskAnswer = {
    answer: card.answer,
    stats: card.stats ?? undefined,
    tableData: card.tableData ?? undefined,
    chartData: card.chartData ?? undefined,
    chartType: card.chartType ?? undefined,
    chartSeries: card.chartSeries ?? undefined,
  }
  return (
    <div className="rounded-[12px] border p-3.5" style={{ borderColor: "var(--rule)" }}>
      <div
        className="text-[10.5px] font-semibold uppercase tracking-wide mb-1.5"
        style={{ color: "var(--acc)" }}
      >
        Card {index + 1} · {card.title}
      </div>
      <AnswerVisual answer={mini} />
    </div>
  )
}

export function AnswerVisual({
  answer,
  fallbackTitle,
  onVizChange,
  surface = "chat",
  tableSortKey,
  collapseAt,
}: {
  answer: AskAnswer
  fallbackTitle?: string
  /** localStorage key under which this table remembers the reader's column
   *  sort (see table-sort.ts). Board tiles pass one (per user + board +
   *  tile); chat answers have no stable identity, so they sort but forget. */
  tableSortKey?: string
  /** Fires when the reader flips the chart↔table toggle — the chat card
   *  listens so "Add to a pulse" saves the view they were actually using. */
  onVizChange?: (viz: "chart" | "table") => void
  /** "tile" = rendered on a board tile: conversational prose stays in chat
   *  ("You can approve the proposal…" on an approved tile read as a stuck
   *  chat message — Abhishek, 1-Sep). The tile keeps the headline, stats,
   *  and the chart/table; the paragraph is a chat artefact, not tile
   *  content. */
  surface?: "chat" | "tile"
  /** Long tables show their first N rows with a "Show all" toggle (pulse and
   *  digest cards pass 15). Absent: every row. */
  collapseAt?: number
}) {
  const model = answerVisualModel(answer, fallbackTitle)
  const { chartPoints, stats, tableRows } = model
  // On a tile the headline (a short data callout) may stand; the answer
  // paragraph never does — and it must not leak in as the title either,
  // which is what `headline ?? answer` does when the model skipped the
  // headline.
  const title = surface === "tile" ? (answer.headline ?? null) : model.title
  const body = surface === "tile" ? undefined : model.body
  // ONE visual at a time: chart or table, flipped by the small icon toggle.
  // A saved card opens in the view it was saved/toggled in (preferredViz)
  // rather than reverting to the chart; a chart-only answer derives its
  // table rows from the chart's own points — same numbers, different form.
  const [view, setView] = useState<"chart" | "table">(
    answer.preferredViz === "table"
      ? "table"
      : answer.preferredViz === "chart"
        ? "chart"
        : chartPoints.length > 0
          ? "chart"
          : "table",
  )

  // A user-enumerated card set outranks everything else: the user asked for
  // exactly these cards, so the answer IS the set. The flat visuals below
  // still exist server-side as the combined fallback for other surfaces.
  const cardSet = Array.isArray(answer.cards)
    ? answer.cards.filter((c): c is AskAnswerCardEntry => c !== null && typeof c === "object" && "title" in c)
    : []
  if (cardSet.length >= 2) {
    return (
      <>
        <AnswerProse text={title ?? ""} />
        {body && (
          <p className="mt-1.5 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
            {body}
          </p>
        )}
        <div className="mt-3.5 flex flex-col gap-3">
          {cardSet.map((c, i) => (
            <AnswerSetCard key={i} card={c} index={i} />
          ))}
        </div>
      </>
    )
  }

  // Report mode wins outright: the server validated the blocks and ordered
  // them as the story; the flat chart/table it also filled is only the
  // fallback for surfaces that can't draw blocks.
  const reportBlocks = Array.isArray(answer.blocks)
    ? answer.blocks.filter((b): b is AskReportBlock => b !== null && typeof b === "object" && "kind" in b)
    : []
  if (reportBlocks.length) {
    return (
      <>
        {title && <AnswerProse text={title} />}
        {body && (
          <p className="mt-1.5 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
            {body}
          </p>
        )}
        <ReportBlocks blocks={reportBlocks} sortStorageKey={tableSortKey} />
      </>
    )
  }
  const slotSpec = answer.boardCard?.spec
  // A named component WINS over the flat table/chart fallback. It used to lose:
  // the guard was `!hasFlatVisual && component`, and since almost every answer
  // carries tableData, the registry renderers were unreachable in practice —
  // the richer view was built, validated server-side, and then never drawn.
  // renderFromSlots returns null for anything unmapped, so the flat fallbacks
  // below still catch that case.
  const slotBody = slotSpec?.component
    ? renderFromSlots(
        slotSpec.component,
        slotSpec.slots,
        tableRows,
        slotSpec.datasets ?? [],
      )
    : null

  return (
    <>
      {/* A refreshed digest card passes fallbackTitle="" to suppress the top
          prose — its note renders below the table instead. */}
      {title && <AnswerProse text={title} />}
      {body && (
        <p className="mt-1.5 text-[13px] leading-relaxed" style={{ color: "var(--mut)" }}>
          {body}
        </p>
      )}

      {stats.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 mt-3.5">
          {stats.map((stat, index) => (
            <div key={index} className="rounded-[10px] px-3 py-2" style={{ background: "var(--bg)" }}>
              <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
                {stat.label}
              </div>
              <div
                className="num mt-0.5 font-semibold"
                style={{ fontSize: 18, letterSpacing: "-0.02em" }}
              >
                {stat.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {slotBody && <div className="mt-4">{slotBody}</div>}

      {!slotBody && (chartPoints.length > 0 || tableRows.length > 0) && (() => {
        // The chart form: the server's own points when the answer is
        // chart-native, otherwise derived from the table's columns. Null
        // means this table has no plottable shape — no toggle, table only.
        const chartable = chartPoints.length > 0 ? chartPoints : tableChartPoints(tableRows)
        const showChart = view === "chart" && chartable !== null
        return (
          <div className="mt-4">
            {showChart ? (
              <AnswerChart
                data={chartable}
                // A derived chart (from table columns) is always a plain
                // comparison of rows — bars, one series. The server's own
                // chartType/chartSeries apply only to the server's own
                // native points, widened to all five shapes.
                type={chartPoints.length > 0 ? normalizeChartKind(answer.chartType) : "bar"}
                series={chartPoints.length > 0 ? answer.chartSeries : undefined}
              />
            ) : tableRows.length > 0 ? (
              <DataTable rows={tableRows} sortStorageKey={tableSortKey} columnOrder={answer.tableColumns} collapseAt={collapseAt} />
            ) : (
              <DataTable rows={chartPoints.map((p) => ({ Label: p.label, Value: p.value }))} sortStorageKey={tableSortKey} />
            )}

            {/* The flip sits BELOW the visual (Abhishek, 30-Aug: above the
                table it read as the table's header — "maybe this table is a
                chart"). Under the visual it can only be a control, and in a
                multi-card answer each visual carries its own. The label
                names the form you'd switch TO, spelled out. */}
            {chartable !== null && (
              <div className="flex justify-end mt-1.5" data-no-print>
                <button
                  type="button"
                  aria-label={showChart ? "View as table" : "View as chart"}
                  title={showChart ? "View as table" : "View as chart"}
                  onClick={() => {
                    const next = showChart ? "table" : "chart"
                    setView(next)
                    onVizChange?.(next)
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium"
                  style={{ color: "var(--acc)", background: "var(--acc-soft)" }}
                >
                  {showChart ? <Table2 size={13} /> : <BarChart3 size={13} />}
                  {showChart ? "View as table" : "View as chart"}
                </button>
              </div>
            )}
          </div>
        )
      })()}
    </>
  )
}

export function answerVisualModel(answer: AskAnswer, fallbackTitle?: string) {
  const title = answer.headline ?? answer.answer ?? fallbackTitle ?? "Answer"
  const body = answer.summary ?? (answer.headline ? answer.answer : undefined)
  const chartPoints = chartPointsOf(answer)
  const stats = statsOf(answer, chartPoints)
  const tableRows = Array.isArray(answer.tableData)
    ? answer.tableData.filter(
        (row): row is Record<string, unknown> =>
          row !== null && typeof row === "object" && !Array.isArray(row),
      )
    : []
  const tableColumns = tableRows.length
    ? Array.from(new Set(tableRows.flatMap((row) => Object.keys(row))))
    : []
  return { title, body, chartPoints, stats, tableRows, tableColumns }
}