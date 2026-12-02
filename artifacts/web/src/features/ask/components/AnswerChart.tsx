import {
  Area,
  AreaChart,
  Cell,
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import type { ChartKind } from "../api"

interface ChartPoint {
  label: string
  value: number
  /** One entry per series when the chart has 2+ series; values[0] === value. */
  values?: number[] | null
}

export function compactNumber(value: number): string {
  return new Intl.NumberFormat("en-IN", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value)
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "2026-08-08" → "8 Aug" — a dated axis should read as dates, not codes. */
function tickLabel(label: string): string {
  const m = ISO_DATE.exec(label)
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`
  return label.length > 13 ? `${label.slice(0, 12)}…` : label
}

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--rule)",
  borderRadius: 8,
  boxShadow: "var(--shadow-sm)",
  color: "var(--text)",
  fontSize: 12,
}

const CHART_KINDS: readonly ChartKind[] = ["line", "bar", "hbar", "stacked_bar", "stacked_area"]

/** Any string that isn't one of the five known shapes falls back — never to
 *  nothing, per the ask-chart-types spec's "degrade, never break" rule. */
export function normalizeChartKind(t: string | null | undefined, fallback: ChartKind = "bar"): ChartKind {
  return t && (CHART_KINDS as readonly string[]).includes(t) ? (t as ChartKind) : fallback
}

/** line/bar take 1-3 series (2+ = comparison); hbar is a ranking, 1-2; the
 *  two stacked kinds hold 2-6 parts of one whole. Malformed data (more series
 *  than the shape allows) degrades to the cap rather than overflowing the chart. */
function seriesCap(kind: ChartKind): number {
  if (kind === "hbar") return 2
  if (kind === "stacked_bar" || kind === "stacked_area") return 6
  return 3
}

function maxValuesLength(data: ChartPoint[]): number {
  let max = 1
  for (const d of data) if (d.values && d.values.length > max) max = d.values.length
  return max
}

function resolveSeriesCount(kind: ChartKind, data: ChartPoint[], series?: string[] | null): number {
  const raw = series?.length ?? maxValuesLength(data)
  return Math.max(1, Math.min(raw, seriesCap(kind)))
}

/** Recharts rows: `{ label, s0: values[0] ?? value, s1: values[1], … }` —
 *  the shape the spec calls for, built once so every chart kind reads it
 *  the same way. */
function toRows(data: ChartPoint[], seriesCount: number): Record<string, unknown>[] {
  return data.map((d) => {
    const row: Record<string, unknown> = { label: d.label }
    for (let i = 0; i < seriesCount; i++) row[`s${i}`] = i === 0 ? (d.values?.[0] ?? d.value) : d.values?.[i]
    return row
  })
}

/**
 * Two-and-three-series comparisons (line/bar/hbar): the first series is the
 * primary measure and keeps the app's accent; a baseline/comparison series
 * reads as secondary in the same muted tone the waterfall's total bar uses
 * (WF_COLORS.total below) — a third (line/bar only) borrows the blue "s1"
 * series hue already validated for both themes (index.css, "Chart series
 * hues"). Single-series charts stay exactly the accent they always were.
 */
const COMPARISON_COLORS = ["var(--acc)", "var(--mut2)", "var(--s1)"]

/**
 * Stacked parts (2-6, stacked_bar/stacked_area): a distinguishable,
 * colorblind-safe palette, harmonised with the app's warm theme rather than
 * raw Okabe-Ito hues. Extends the existing "Chart series hues" pair (--s1
 * blue, --s2 orange, index.css) to six slots — added here because neither the
 * shadcn --chart-1..5 tokens (red accent next to green "positive", the
 * classic colorblind confusion pair) nor a 2-slot palette cover 6 stacked
 * parts. Defined for light AND dark in index.css.
 */
const STACK_COLORS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)"]

function colorsFor(kind: ChartKind, seriesCount: number): string[] {
  if (seriesCount <= 1) return ["var(--acc)"]
  return (kind === "stacked_bar" || kind === "stacked_area" ? STACK_COLORS : COMPARISON_COLORS).slice(0, seriesCount)
}

function seriesNamesFor(seriesCount: number, series?: string[] | null): string[] {
  if (seriesCount <= 1) return []
  return Array.from({ length: seriesCount }, (_, i) => series?.[i]?.trim() || `Series ${i + 1}`)
}

/** Ranking charts (hbar) need room for full store/SKU names, not a fixed
 *  52px axis — widen to the longest label, capped so the plot area survives. */
function hbarLabelWidth(data: ChartPoint[]): number {
  const longest = data.reduce((max, d) => Math.max(max, d.label.length), 0)
  return Math.min(180, Math.max(64, Math.round(longest * 6.2) + 14))
}

/** Bars/stacked shapes start their value axis at zero unless the data
 *  actually goes negative — an explicit domain, never left to recharts'
 *  own guess. Lines keep an auto domain (a trend reads better zoomed to
 *  its own range). */
function valueDomain(data: ChartPoint[]): [number, "auto"] | undefined {
  let min = Infinity
  for (const d of data) {
    const vals = d.values && d.values.length ? d.values : [d.value]
    for (const v of vals) if (Number.isFinite(v)) min = Math.min(min, v)
  }
  if (!Number.isFinite(min) || min < 0) return undefined
  return [0, "auto"]
}

/**
 * The shared axes/grid/tooltip, as a KEYED ARRAY — never a fragment.
 * Recharts (2.15.x) discovers axes, grid and tooltip by scanning its direct
 * children by element type; React flattens arrays into the child list but
 * does NOT flatten fragments, so the previous `<>{…}</>` wrapper made
 * recharts see none of them. Every chart shipped with no axis labels, no
 * gridlines and a dead hover — the owner's exact production report. Keep
 * these inline (array or literal children), never re-wrap them.
 *
 * Exported for the regression test, which renders a fixed-size chart with
 * exactly these children and counts what actually hit the DOM.
 *
 * `type` widened to the five chart kinds (15-Sep-2026): hbar swaps axes
 * (value on X, category on Y, full-width labels); bar-shaped/stacked kinds
 * get an explicit zero-based value domain. line/bar keep their original
 * furniture untouched — the existing regression test still calls this with
 * just "line"/"bar" and a plain {label,value}[] and must render identically.
 */
export function chartFurniture(type: ChartKind, data: ChartPoint[]) {
  const labelEvery = data.length <= 14
  const domain = type === "line" ? undefined : valueDomain(data)

  if (type === "hbar") {
    return [
      <CartesianGrid key="grid" stroke="var(--rule)" horizontal={false} />,
      <XAxis
        key="x"
        type="number"
        domain={domain}
        tickFormatter={(value: number) => compactNumber(value)}
        tick={{ fontSize: 10, fill: "var(--mut2)" }}
        tickLine={false}
        axisLine={{ stroke: "var(--rule2)" }}
      />,
      <YAxis
        key="y"
        type="category"
        dataKey="label"
        tick={{ fontSize: 10.5, fill: "var(--mut2)" }}
        tickLine={false}
        axisLine={false}
        width={hbarLabelWidth(data)}
        tickFormatter={(l: string) => (l.length > 22 ? `${l.slice(0, 21)}…` : l)}
      />,
      <Tooltip
        key="tip"
        contentStyle={tooltipStyle}
        formatter={(value: number, name: string) => [value.toLocaleString("en-IN"), name]}
      />,
    ]
  }

  return [
    <CartesianGrid key="grid" stroke="var(--rule)" vertical={false} />,
    <XAxis
      key="x"
      dataKey="label"
      tick={{ fontSize: 10, fill: "var(--mut2)" }}
      tickLine={false}
      axisLine={{ stroke: "var(--rule2)" }}
      tickFormatter={tickLabel}
      {...((type === "bar" || type === "stacked_bar") && labelEvery
        ? { interval: 0 as const, angle: -35, textAnchor: "end" as const, height: 58 }
        : { interval: "preserveStartEnd" as const, minTickGap: 24 })}
    />,
    <YAxis
      key="y"
      tickFormatter={(value: number) => compactNumber(value)}
      tick={{ fontSize: 10, fill: "var(--mut2)" }}
      tickLine={false}
      axisLine={false}
      width={52}
      domain={domain}
    />,
    <Tooltip
      key="tip"
      contentStyle={tooltipStyle}
      formatter={(value: number, name: string) => [value.toLocaleString("en-IN"), name]}
    />,
  ]
}

/** Small legend row, shown only for 2+ series — the series' own names, each
 *  with the dot it's drawn in. */
function ChartLegend({ names, colors }: { names: string[]; colors: string[] }) {
  return (
    <div
      data-testid="answer-chart-legend"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5"
    >
      {names.map((name, i) => (
        <span key={i} className="inline-flex items-center gap-1.5 text-[10.5px]" style={{ color: "var(--mut)" }}>
          <span
            aria-hidden
            style={{ width: 8, height: 8, borderRadius: 999, background: colors[i], display: "inline-block", flexShrink: 0 }}
          />
          {name}
        </span>
      ))}
    </div>
  )
}

const CHART_TITLE: Record<ChartKind, string> = {
  line: "Trend",
  bar: "Breakdown",
  hbar: "Ranking",
  stacked_bar: "Breakdown",
  stacked_area: "Trend",
}

const CHART_ARIA_LABEL: Record<ChartKind, string> = {
  line: "Line",
  bar: "Bar",
  hbar: "Horizontal bar",
  stacked_bar: "Stacked bar",
  stacked_area: "Stacked area",
}

export function AnswerChart({
  data,
  type,
  series,
}: {
  data: ChartPoint[]
  type: ChartKind
  /** Series names, first = the primary measure — absent/length<=1 for a
   *  plain single-series chart (today's shape). */
  series?: string[] | null
}) {
  const seriesCount = resolveSeriesCount(type, data, series)
  const seriesNames = seriesNamesFor(seriesCount, series)
  const colors = colorsFor(type, seriesCount)
  const rows = toRows(data, seriesCount)
  const labelEvery = data.length <= 14
  // The top-of-bar value label only ever fit a single series without
  // overlapping — a grouped/stacked bar keeps the tooltip instead.
  const showValueLabels = seriesCount === 1 && labelEvery && (type === "bar" || type === "stacked_bar" || type === "hbar")
  const isHorizontal = type === "hbar"
  const seriesFor = (i: number) => (seriesCount > 1 ? seriesNames[i]! : "Value")

  const height = isHorizontal
    ? Math.max(180, Math.min(420, data.length * 30 + 40))
    : (type === "bar" || type === "stacked_bar") && labelEvery
      ? 264
      : 230

  return (
    <div
      className="mt-4"
      data-testid="answer-chart"
      data-chart-type={type}
      role="img"
      aria-label={`${CHART_ARIA_LABEL[type]} chart with ${data.length} data point${data.length === 1 ? "" : "s"}${
        seriesCount > 1 ? `, ${seriesCount} series` : ""
      }`}
    >
      <div className="text-[12px] font-semibold" style={{ color: "var(--mut)" }}>
        {CHART_TITLE[type]}
      </div>
      {seriesCount > 1 && <ChartLegend names={seriesNames} colors={colors} />}
      <div className="mt-2.5 min-w-0" style={{ height }} data-chart-frame>
        <ResponsiveContainer width="100%" height="100%">
          {type === "line" ? (
            <LineChart data={rows} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
              {chartFurniture(type, data)}
              {Array.from({ length: seriesCount }, (_, i) => (
                <Line
                  key={i}
                  type="monotone"
                  dataKey={`s${i}`}
                  name={seriesFor(i)}
                  stroke={colors[i]}
                  strokeWidth={2.5}
                  dot={{ r: data.length <= 12 ? 3 : 0, fill: colors[i], strokeWidth: 0 }}
                  activeDot={{ r: 4 }}
                  connectNulls={false}
                />
              ))}
            </LineChart>
          ) : type === "hbar" ? (
            <BarChart data={rows} layout="vertical" margin={{ top: 6, right: 24, bottom: 0, left: 0 }} barCategoryGap="22%">
              {chartFurniture(type, data)}
              {Array.from({ length: seriesCount }, (_, i) => (
                <Bar key={i} dataKey={`s${i}`} name={seriesFor(i)} fill={colors[i]} radius={[0, 4, 4, 0]} maxBarSize={22}>
                  {showValueLabels && (
                    <LabelList
                      dataKey="s0"
                      position="right"
                      formatter={(value: number) => compactNumber(value)}
                      style={{ fontSize: 9.5, fill: "var(--mut2)" }}
                    />
                  )}
                </Bar>
              ))}
            </BarChart>
          ) : type === "stacked_bar" ? (
            <BarChart data={rows} margin={{ top: 14, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%">
              {chartFurniture(type, data)}
              {Array.from({ length: seriesCount }, (_, i) => (
                <Bar
                  key={i}
                  dataKey={`s${i}`}
                  name={seriesFor(i)}
                  stackId="answer"
                  fill={colors[i]}
                  radius={i === seriesCount - 1 ? [4, 4, 0, 0] : undefined}
                  maxBarSize={48}
                />
              ))}
            </BarChart>
          ) : type === "stacked_area" ? (
            <AreaChart data={rows} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
              {chartFurniture(type, data)}
              {Array.from({ length: seriesCount }, (_, i) => (
                <Area
                  key={i}
                  type="monotone"
                  dataKey={`s${i}`}
                  name={seriesFor(i)}
                  stackId="answer"
                  stroke={colors[i]}
                  fill={colors[i]}
                  fillOpacity={0.55}
                />
              ))}
            </AreaChart>
          ) : (
            <BarChart data={rows} margin={{ top: 14, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%">
              {chartFurniture(type, data)}
              {Array.from({ length: seriesCount }, (_, i) => (
                <Bar key={i} dataKey={`s${i}`} name={seriesFor(i)} fill={colors[i]} radius={[4, 4, 0, 0]} maxBarSize={48}>
                  {showValueLabels && (
                    <LabelList
                      dataKey="s0"
                      position="top"
                      formatter={(value: number) => compactNumber(value)}
                      style={{ fontSize: 9.5, fill: "var(--mut2)" }}
                    />
                  )}
                </Bar>
              ))}
            </BarChart>
          )}
        </ResponsiveContainer>
      </div>
    </div>
  )
}

interface WaterfallStep {
  label: string
  value: number
  kind: "start" | "delta" | "end"
}

const WF_COLORS = {
  total: "var(--mut2, #8a877c)",
  pos: "var(--pos, #16a34a)",
  neg: "var(--neg, #dc2626)",
}

/**
 * Contribution bridge: prior → per-contributor deltas → current. Data is
 * code-built server-side (report-mode.ts buildWaterfallBlock) from the RCA's
 * verified numbers. Rendered as a stacked bar with an invisible base — the
 * standard recharts waterfall — through the same chartFurniture so axes and
 * hover behave like every other chart. The y-domain reserves 12% headroom so
 * the value label above the tallest bar can never clip (the mock's tall
 * columns lost their labels to the chart edge — owner feedback).
 */
export function WaterfallChart({ steps }: { steps: WaterfallStep[] }) {
  let running = 0
  const rows = steps.map((step) => {
    const signed = step.kind === "delta" && step.value > 0 ? `+${compactNumber(step.value)}` :
      step.kind === "delta" ? `−${compactNumber(Math.abs(step.value))}` : compactNumber(step.value)
    if (step.kind !== "delta") {
      running = step.value
      return { label: step.label, base: 0, size: Math.abs(step.value), tag: signed, fill: WF_COLORS.total }
    }
    const from = running
    running += step.value
    return {
      label: step.label,
      base: Math.min(from, running),
      size: Math.abs(step.value),
      tag: signed,
      fill: step.value >= 0 ? WF_COLORS.pos : WF_COLORS.neg,
    }
  })
  const top = Math.max(...rows.map((r) => r.base + r.size))

  return (
    <div
      className="mt-4"
      data-testid="answer-waterfall"
      role="img"
      aria-label={`Contribution waterfall with ${steps.length} steps`}
    >
      <div className="text-[12px] font-semibold" style={{ color: "var(--mut)" }}>
        Contribution
      </div>
      <div className="mt-2.5 min-w-0" style={{ height: 264 }} data-chart-frame>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 16, right: 8, bottom: 0, left: 0 }} barCategoryGap="18%">
            <CartesianGrid stroke="var(--rule)" vertical={false} />
            <XAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "var(--mut2)" }}
              tickLine={false}
              axisLine={{ stroke: "var(--rule2)" }}
              tickFormatter={(l: string) => (l.length > 13 ? `${l.slice(0, 12)}…` : l)}
              interval={0}
              angle={-35}
              textAnchor="end"
              height={58}
            />
            <YAxis
              tickFormatter={(value: number) => compactNumber(value)}
              tick={{ fontSize: 10, fill: "var(--mut2)" }}
              tickLine={false}
              axisLine={false}
              width={52}
              domain={[0, Math.ceil(top * 1.12)]}
            />
            <Tooltip
              contentStyle={tooltipStyle}
              formatter={(_v: number, _n: string, entry: { payload?: { tag?: string } }) => [
                entry?.payload?.tag ?? "",
                "Change",
              ]}
            />
            <Bar dataKey="base" stackId="wf" fill="transparent" isAnimationActive={false} />
            <Bar dataKey="size" stackId="wf" radius={[3, 3, 0, 0]} isAnimationActive={false}>
              {rows.map((row, index) => (
                <Cell key={index} fill={row.fill} />
              ))}
              <LabelList dataKey="tag" position="top" style={{ fontSize: 9.5, fill: "var(--mut)" }} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
