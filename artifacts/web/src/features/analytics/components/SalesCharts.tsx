/**
 * The Sales board's chart cards and customer-types card — the "What moved it"
 * section, ported from the accepted mockup (scripts/build_lab_charts.py).
 *
 * Chart doctrine carried over verbatim:
 * - Never a dual axis. Stores run ~7× the website, so "sales through the day"
 *   is SMALL MULTIPLES — two panels, one shared x, each with its own y.
 * - Within a panel the story is "yesterday against a normal day at this hour":
 *   yesterday in the series hue, the 7-day norm as a recessive line.
 * - Weekday before/after (90-day rate → 30-day rate) is a dumbbell: one hue
 *   in two shades, never two hues.
 * - The forward view is part-to-whole per day: stacked columns with a 2px
 *   surface gap between segments.
 * - Series hues are --s1/--s2 (validated against both Munim surfaces); text
 *   wears text tokens, never the series colour.
 */
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  LabelList,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { useState } from "react"
import {
  TileCard,
  TileLoading,
  TileError,
  DataTable,
  Th,
  Td,
  Tr,
  inr,
  num,
  pct,
} from "@/features/boards/components/BoardChrome"
import { dayLabel, daysInMonth, deltaToneColor, type WindowDef, type TradingRow } from "@/features/boards/lib/windows"
import { useHasPhysicalStores } from "@/features/boards/capabilities"
import { useMarkLabels, usePlotHeight } from "@/features/boards/lib/phone"
import { OverallNote, channelHue, useChannelModel } from "@/features/boards/channels"
import { onlineChannelKey } from "@workspace/board-grammar"
import {
  useV3TradingHour,
  useV3CustomerWindows,
  type V3ForecastRow,
  type V3Store,
} from "../api-v3"

const S1 = "var(--s1)"
const S2 = "var(--s2)"
const NORM = "var(--mut2)"

function LegendChip({ color, label, recessive }: { color: string; label: string; recessive?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px]" style={{ color: "var(--mut)" }}>
      <span
        className="inline-block w-[14px] rounded-full"
        style={{ height: recessive ? 1.5 : 2.5, background: color }}
      />
      {label}
    </span>
  )
}

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--rule2)",
  borderRadius: 9,
  fontSize: 12,
  color: "var(--ink)",
}

/** Weekday tooltip — the three bars plus last-week-vs-last-30 move. */
function WeekdayTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ payload: { r90: number; r30: number; lw: number } }>; label?: string }) {
  if (!active || !payload?.length) return null
  const d = payload[0].payload
  const move = d.r30 ? (d.lw / d.r30 - 1) * 100 : null
  const row = (k: string, v: number) => (
    <div className="flex justify-between gap-4">
      <span style={{ color: "var(--mut)" }}>{k}</span>
      <span className="num">{inr(v)}</span>
    </div>
  )
  return (
    <div className="text-[12px]" style={{ ...tooltipStyle, padding: "7px 10px" }}>
      <div className="font-semibold mb-1">{label}</div>
      {row("Last week", d.lw)}
      {row("Last 30 days/day", d.r30)}
      {row("Last 90 days/day", d.r90)}
      {move != null && (
        <div className="mt-1 num" style={{ color: deltaToneColor(move) }}>
          {move >= 0 ? "+" : ""}{move.toFixed(0)}% last week vs last-30
        </div>
      )}
    </div>
  )
}

// ── 1 · Sales through the day — small multiples ───────────────────────────────

/** The window the hour panels average over, in calendar days. */
export const HOURS_WINDOW_DAYS = 7

/**
 * One hour's 7-day average: the window's sales in that hour ÷ the window's
 * CALENDAR days. An hour with no orders on some days is still an hour of
 * those days — dividing by only the days that sold in it (as the panels did
 * until 4-Oct-2026) inflated the quiet overnight hours up to 3.5× on an
 * online brand that trades round the clock.
 */
export function hourlyAverage(windowSales: number, days: number = HOURS_WINDOW_DAYS): number {
  return days > 0 ? windowSales / days : 0
}

export interface HourPoint {
  hour: string
  yesterday: number
  avg7: number
  basket: number | null
}

/**
 * One panel's points from /trading/hour rows (already filtered to the panel's
 * stores): yesterday's sales and basket per hour, and the hour's 7-day
 * average. `fullClock` draws all 24 hours (online trades round the clock);
 * otherwise only the hours that carry rows.
 */
export function hourPanelData(
  rows: readonly { date?: string; hour: number; netSales: number; bills: number }[],
  latest: string | undefined,
  fullClock: boolean,
): HourPoint[] {
  const byHour = new Map<number, { yday: number; ybills: number; norm: number }>()
  for (const r of rows) {
    const h = byHour.get(r.hour) ?? { yday: 0, ybills: 0, norm: 0 }
    if (r.date === latest) {
      h.yday += r.netSales
      h.ybills += r.bills
    }
    h.norm += r.netSales
    byHour.set(r.hour, h)
  }
  const mk = (hour: number, v?: { yday: number; ybills: number; norm: number }): HourPoint => ({
    hour: `${hour}`,
    yesterday: v ? v.yday : 0,
    avg7: hourlyAverage(v?.norm ?? 0),
    basket: v && v.ybills ? v.yday / v.ybills : null,
  })
  // The website runs the full 24-hour clock — show 0–23 so real overnight web
  // trade lands where it belongs; recorded hours only fill part of it today.
  return fullClock
    ? Array.from({ length: 24 }, (_, h) => mk(h, byHour.get(h)))
    : [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([hour, v]) => mk(hour, v))
}

export function HoursSmallMultiples({
  slug,
  stores,
}: {
  slug: string
  stores: V3Store[]
}) {
  const hours = useV3TradingHour({ grain: "store", days: HOURS_WINDOW_DAYS })
  const typeOf = new Map(stores.map((s) => [s.storeId, s.storeType]))
  // A brand with no physical stores has no retail panel — hidden, never an
  // empty one (capability gating; both panels in legacy mode).
  const hasStores = useHasPhysicalStores()
  // One panel per channel (channel model: legacy Retail stores + Website; a
  // one-channel brand gets a single Overall panel and a note naming it).
  const model = useChannelModel(stores)
  const panelDefs: { key: string; kind: "physical" | "online"; label: string; match: (storeId: string) => boolean }[] =
    model.breakdown || model.channels.length === 0
      ? model.channels.map((c) => ({
          key: c.key,
          kind: c.kind,
          label: c.label,
          match: (id: string) =>
            c.key === "stores"
              ? typeOf.get(id) === "physical"
              : c.key === "web"
                ? typeOf.get(id) === "online"
                : onlineChannelKey(id) === c.key,
        }))
      : [
          {
            key: "all",
            kind: model.channels[0]!.kind,
            label: "Overall",
            match: (id: string) => typeOf.get(id) === "physical" || typeOf.get(id) === "online",
          },
        ]

  const panels = panelDefs.map(({ key, kind, label, match }) => {
    const rows = (hours.data?.rows ?? []).filter((r) => match(r.storeId))
    const latest = hours.data?.date
    const data = hourPanelData(rows, latest, kind === "online")
    return { key, kind, label, data }
  })
  // The chain's "basket" is an online brand's AOV (average order value).
  const basketLabel = hasStores ? "Avg basket" : "AOV"

  return (
    <TileCard
      title="Sales through the day"
      subtitle={
        hasStores
          ? "Yesterday against the last-7-day average for each hour, drawn as columns, with average basket size as a line overlay. Two panels rather than two — the retail stores run about seven times the website, so each keeps its own vertical scale. The website panel runs the full 24-hour clock."
          : "Yesterday against the last-7-day average for each hour of the full 24-hour clock, drawn as columns, with AOV (average order value) as a line overlay. Hours are when orders were placed, in the shop's own timezone."
      }
      tileRef={`${slug}:hours-chart`}
      legend={
        <>
          <span>
            The solid column is yesterday in the series hue; the pale column is the 7-day average for that hour.
            The dashed line is the {hasStores ? "average basket" : "AOV"} that hour (right axis, a ratio — not a level).
          </span>
          {hasStores ? (
            <span>
              Named gap: a round-the-clock website ledger and a per-hour <b>demand forecast</b> are day-grain in
              this build — the website&rsquo;s off-hours read zero on the full axis, and the 7-day average stands in
              for the forecast.
            </span>
          ) : (
            <span>
              Each hour is the real orders placed in it. Named gap: there is no per-hour <b>demand forecast</b> — the
              7-day average stands in for it.
            </span>
          )}
        </>
      }
      action={
        hasStores
          ? "A morning gap that persists past 2pm is a day problem, not noise. Check footfall before checking price."
          : "A gap that persists across several hours is a day problem, not noise. Check traffic and the checkout before checking price."
      }
    >
      {hours.isLoading ? (
        <TileLoading rows={6} />
      ) : hours.isError ? (
        <TileError error={hours.error} />
      ) : (
        <div className="grid gap-4 px-4 md:px-5 pb-4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(280px, 100%), 1fr))" }} data-print-stack>
          {panels.map(({ key, kind, label, data }) => {
            const hue = key === "all" ? "var(--ink)" : kind === "physical" ? S1 : channelHue(model, key)
            return (
              <div key={key}>
                <div className="flex items-baseline justify-between pt-1 pb-1.5 flex-wrap gap-1">
                  <span className="text-[12px] font-semibold">
                    {label} · {kind === "physical" ? "10–20h" : "0–24h"}
                  </span>
                  <span className="flex gap-3 flex-wrap">
                    <LegendChip color={hue} label="Yesterday" />
                    <LegendChip color={NORM} label="7-day avg" recessive />
                    <LegendChip color="var(--acc)" label={basketLabel} recessive />
                  </span>
                </div>
                <ResponsiveContainer width="100%" height={160}>
                  <ComposedChart data={data} margin={{ top: 4, right: 6, bottom: 0, left: 0 }} barGap={1} barCategoryGap={kind === "online" ? "8%" : "18%"}>
                    <CartesianGrid stroke="var(--rule)" vertical={false} />
                    <XAxis dataKey="hour" tick={{ fontSize: 9, fill: "var(--mut2)" }} tickLine={false} axisLine={{ stroke: "var(--rule2)" }} interval={kind === "online" ? 2 : 0} />
                    <YAxis yAxisId="sales" tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={50} />
                    <YAxis yAxisId="basket" orientation="right" tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 9, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={40} />
                    <Tooltip
                      contentStyle={tooltipStyle}
                      formatter={(v: number, name: string) => [v == null ? "—" : inr(v), name === "yesterday" ? "Yesterday" : name === "avg7" ? "7-day avg" : basketLabel]}
                      labelFormatter={(l) => `${l}:00`}
                    />
                    <Bar yAxisId="sales" dataKey="yesterday" fill={hue} radius={[2, 2, 0, 0]} />
                    <Bar yAxisId="sales" dataKey="avg7" fill={NORM} fillOpacity={0.5} radius={[2, 2, 0, 0]} />
                    <Line yAxisId="basket" type="monotone" dataKey="basket" stroke="var(--acc)" strokeWidth={1.5} strokeDasharray="3 3" dot={false} connectNulls={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )
          })}
        </div>
      )}
      <OverallNote model={model} />
    </TileCard>
  )
}

// ── 2 · Which days of the week sell — dumbbell ────────────────────────────────

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

export function WeekdayDumbbell({ slug, netRows, latest }: { slug: string; netRows: TradingRow[]; latest: string | undefined }) {
  // Staff and roster are the retail chain's levers; an online brand plans
  // stock and ad spend on the same bar.
  const hasStores = useHasPhysicalStores()
  const data = WEEKDAYS.map((wd) => {
    const rate = (days: number) => {
      if (!latest) return 0
      const from = addDaysISO(latest, -(days - 1))
      const inWin = netRows.filter((r) => r.date >= from && r.date <= latest && weekdayOf(r.date) === wd)
      return inWin.length ? inWin.reduce((a, r) => a + r.netSales, 0) / inWin.length : 0
    }
    // Last week's actual occurrence of this weekday — the single day in the last
    // seven that fell on it.
    const lastWeek = () => {
      if (!latest) return 0
      for (let i = 0; i < 7; i++) {
        const d = addDaysISO(latest, -i)
        if (weekdayOf(d) === wd) return netRows.filter((r) => r.date === d).reduce((a, r) => a + r.netSales, 0)
      }
      return 0
    }
    const r90 = rate(90)
    const r30 = rate(30)
    return { wd: wd.slice(0, 3), r90, r30, lw: lastWeek(), move: r90 ? (r30 / r90 - 1) * 100 : 0 }
  })
  // 3 bars × 7 days = 21 labels: on a phone they overlap, so values move to
  // the tap tooltip (lib/phone).
  const labels = useMarkLabels(data.length * 3)
  const plotH = usePlotHeight(210)

  return (
    <TileCard
      title="Which days of the week sell"
      subtitle="Each weekday's last-week actual next to its last-30-day and last-90-day average day. Tap or hover a group for the move — last week against its own last-30 rate."
      tileRef={`${slug}:weekday-chart`}
      legend={
        <span>
          Rates are per occurrence of the day, so a festival Saturday counts once, not seven times. <b>Last week</b>{" "}
          is that weekday&rsquo;s single most recent actual — noisier than the rates, read it as a spot check, not a trend.
        </span>
      }
      action={
        hasStores
          ? "Staff and stock follow the 30-day bar, not the 90 — if Saturday has moved, the roster should have moved with it."
          : "Stock and ad spend follow the 30-day bar, not the 90 — if Saturday has moved, the restock and campaign calendar should move with it."
      }
    >
      <div className="px-4 md:px-5 pb-4 pt-1">
        <div className="flex gap-4 pb-1.5 flex-wrap">
          <LegendChip color="var(--s2)" label="Last week (actual)" />
          <LegendChip color="var(--s1)" label="Last 30 days / day" />
          <LegendChip color="var(--s1)" label="Last 90 days / day" recessive />
        </div>
        <ResponsiveContainer width="100%" height={plotH}>
          <BarChart data={data} margin={{ top: labels ? 18 : 6, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%" barGap={2}>
            <CartesianGrid stroke="var(--rule)" vertical={false} />
            <XAxis dataKey="wd" tick={{ fontSize: 11, fill: "var(--mut2)" }} tickLine={false} axisLine={{ stroke: "var(--rule2)" }} />
            <YAxis tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={52} />
            <Tooltip cursor={{ fill: "var(--hov)" }} content={<WeekdayTooltip />} />
            <Bar dataKey="lw" fill="var(--s2)" radius={[3, 3, 0, 0]}>
              {labels && <LabelList dataKey="lw" position="top" formatter={(v: number) => inr(v)} style={{ fontSize: 8.5, fill: "var(--mut)" }} />}
            </Bar>
            <Bar dataKey="r30" fill="var(--s1)" radius={[3, 3, 0, 0]}>
              {labels && <LabelList dataKey="r30" position="top" formatter={(v: number) => inr(v)} style={{ fontSize: 8.5, fill: "var(--mut)" }} />}
            </Bar>
            <Bar dataKey="r90" fill="var(--s1)" fillOpacity={0.35} radius={[3, 3, 0, 0]}>
              {labels && <LabelList dataKey="r90" position="top" formatter={(v: number) => inr(v)} style={{ fontSize: 8.5, fill: "var(--mut)" }} />}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </TileCard>
  )
}

function weekdayOf(d: string): string {
  const [y, m, day] = d.split("-").map(Number)
  return new Date(y, m - 1, day).toLocaleDateString("en-IN", { weekday: "long" })
}

function addDaysISO(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number)
  const x = new Date(y, m - 1, day + n)
  const p = (v: number) => String(v).padStart(2, "0")
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}

// ── 3 · What is coming — 30 days of expected sales, stacked ───────────────────

export function ForwardStacked({
  slug,
  forecastRows,
  networkRows,
  stores,
  storeRows,
  latest,
}: {
  slug: string
  forecastRows: V3ForecastRow[]
  /** Network forward rows — carry the network's own 80% band (net sales). */
  networkRows?: V3ForecastRow[]
  stores: V3Store[]
  storeRows: TradingRow[]
  latest: string | undefined
}) {
  const [open, setOpen] = useState(false)
  // No physical stores: no Retail stack, legend or roll-up (capability gating).
  const hasStores = useHasPhysicalStores()
  const typeOf = new Map(stores.map((s) => [s.storeId, s.storeType]))
  const nameOf = new Map(stores.map((s) => [s.storeId, s.storeName]))
  // With no retail stores the one series IS the business: name it from the
  // data ("Online store"), not "Website" beside nothing.
  const onlineStores = stores.filter((s) => s.storeType === "online")
  const onlineLabel = hasStores ? "Website" : onlineStores.length === 1 ? onlineStores[0]!.storeName : "Online"
  const byDate = new Map<string, { retail: number; web: number }>()
  for (const r of forecastRows) {
    if (r.horizon !== "forward" || !r.storeId) continue
    const d = byDate.get(r.date) ?? { retail: 0, web: 0 }
    if (typeOf.get(r.storeId) === "online") d.web += r.forecastNetSales
    else d.retail += r.forecastNetSales
    byDate.set(r.date, d)
  }
  // The network's own 80% range (a sum of store bands is not a band of the sum)
  const bandOf = new Map(
    (networkRows ?? [])
      .filter((r) => r.horizon === "forward" && r.lower80NetSales != null && r.upper80NetSales != null)
      .map((r) => [r.date, [r.lower80NetSales as number, r.upper80NetSales as number] as const]),
  )
  const data = [...byDate.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, v]) => {
      const b = bandOf.get(date)
      return { date, label: dayLabel(date).slice(4), ...v, lo: b ? b[0] : null, hi: b ? b[1] : null }
    })
  const hasBand = data.some((d) => d.lo != null)
  // The y axis follows the bars, not the band: a band that runs past 1.8x the
  // tallest day is drawn to the top edge and named in the legend.
  const tallest = Math.max(...data.map((d) => d.retail + d.web), 0)
  const cap = tallest * 1.8
  const highest = Math.max(tallest, ...data.map((d) => d.hi ?? 0))
  const yTop = tallest > 0 ? Math.min(highest, cap) * 1.05 : undefined
  const bandOff = hasBand && tallest > 0 ? data.filter((d) => d.hi != null && d.hi > cap) : []
  const firstOff = bandOff.length ? bandOff[0].label : null

  // ── Forward table: per store, tomorrow / next 7 / next 30 / rest of month ──
  const dm = (d: string) => {
    const [, m, day] = d.split("-").map(Number)
    return `${String(day).padStart(2, "0")} ${new Date(2000, m - 1, 1).toLocaleDateString("en-IN", { month: "short" })}`
  }
  const tom = latest ? addDaysISO(latest, 1) : ""
  const monthEnd = latest ? `${latest.slice(0, 7)}-${String(daysInMonth(latest)).padStart(2, "0")}` : ""
  const restDays = latest ? Math.max(daysInMonth(latest) - Number(latest.slice(8, 10)), 0) : 0
  const last7from = latest ? addDaysISO(latest, -6) : ""
  const last30from = latest ? addDaysISO(latest, -29) : ""
  const monthName = latest
    ? new Date(Number(latest.slice(0, 4)), Number(latest.slice(5, 7)) - 1, 1).toLocaleDateString("en-IN", { month: "long" })
    : ""
  const sumF = (sid: string, from: string, to: string) =>
    forecastRows
      .filter((r) => r.horizon === "forward" && r.storeId === sid && r.date >= from && r.date <= to)
      .reduce((a, r) => a + r.forecastNetSales, 0)
  const sumA = (sid: string, from: string, to: string) =>
    storeRows.filter((r) => r.storeId === sid && r.date >= from && r.date <= to).reduce((a, r) => a + r.netSales, 0)

  const storeIds = [...new Set(forecastRows.filter((r) => r.horizon === "forward" && r.storeId).map((r) => r.storeId as string))]
  const tableRows = storeIds
    .map((sid) => {
      const tomorrow = sumF(sid, tom, tom)
      const next7 = sumF(sid, tom, addDaysISO(tom, 6))
      const next30 = sumF(sid, tom, addDaysISO(tom, 29))
      const restMonth = monthEnd && tom <= monthEnd ? sumF(sid, tom, monthEnd) : 0
      const prev7 = sumA(sid, last7from, latest ?? "")
      const prev30 = sumA(sid, last30from, latest ?? "")
      return {
        sid,
        name: nameOf.get(sid) ?? sid,
        online: typeOf.get(sid) === "online",
        tomorrow,
        next7,
        next7Vs: prev7 ? (next7 / prev7 - 1) * 100 : null,
        next30,
        next30Vs: prev30 ? (next30 / prev30 - 1) * 100 : null,
        restMonth,
        prev7,
        prev30,
      }
    })
    .sort((a, b) => b.next30 - a.next30)
  // Three roll-ups above the stores: all retail · online · everything together.
  const rollup = (name: string, rows: typeof tableRows) => {
    const s = rows.reduce(
      (a, r) => ({ tom: a.tom + r.tomorrow, n7: a.n7 + r.next7, n30: a.n30 + r.next30, rest: a.rest + r.restMonth, p7: a.p7 + r.prev7, p30: a.p30 + r.prev30 }),
      { tom: 0, n7: 0, n30: 0, rest: 0, p7: 0, p30: 0 },
    )
    return {
      name,
      tomorrow: s.tom,
      next7: s.n7,
      next7Vs: s.p7 ? (s.n7 / s.p7 - 1) * 100 : null,
      next30: s.n30,
      next30Vs: s.p30 ? (s.n30 / s.p30 - 1) * 100 : null,
      restMonth: s.rest,
    }
  }
  const rollups = [
    ...(hasStores ? [rollup("All retail stores", tableRows.filter((r) => !r.online))] : []),
    rollup(hasStores ? "Online store" : onlineLabel, tableRows.filter((r) => r.online)),
    ...(hasStores ? [rollup("All stores", tableRows)] : []),
  ]
  const storeRowsOnly = tableRows.filter((r) => !r.online)
  const netCell = (v: number, vs: number | null) => (
    <div className="text-right">
      <div className="num text-[14.5px] leading-tight">{inr(v)}</div>
      {vs != null && (
        <div className="num text-[11px] leading-tight" style={{ color: deltaToneColor(vs) }}>
          {pct(vs)}
        </div>
      )}
    </div>
  )

  return (
    <TileCard
      title="What is coming"
      subtitle={
        hasStores
          ? "The next 30 days of expected sales, retail stores and website stacked, with the 80% range — the forecast knows the festival calendar, so the shape IS the plan. Open the table for the per-store forward book."
          : "The next 30 days of expected sales, with the 80% range — the forecast knows the festival calendar, so the shape IS the plan. Open the table for the forward book."
      }
      tileRef={`${slug}:forward-chart`}
      legend={
        <span>
          Expected net sales per day from the demand model.{" "}
          {hasStores
            ? "Segments are separated by a hairline of surface, and the two hues are the same pair as the hourly panels. "
            : ""}
          The dashed lines are the 80% range for the whole
          day: about 8 days in 10 land between them, and the range widens the further ahead the day is.
          {firstOff ? ` From ${firstOff} the top of the range runs past the chart: that far ahead the forecast has missed big swings before.` : ""}{" "}
          In the table, <b>Next 7</b> and <b>Next 30</b> are compared with the matching actual window just gone.
        </span>
      }
      action={
        hasStores
          ? "The tall days are already known — confirm staffing and stock cover for them this week, not the week they arrive."
          : "The tall days are already known — confirm stock cover and the ad calendar for them this week, not the week they arrive."
      }
    >
      {data.length === 0 ? (
        <TileLoading rows={5} />
      ) : (
        <div className="px-4 md:px-5 pb-4 pt-1">
          <div className="flex gap-4 pb-1.5">
            {hasStores && <LegendChip color={S1} label="Retail stores" />}
            <LegendChip color={S2} label={onlineLabel} />
            {hasBand && <LegendChip color={NORM} label="80% range" recessive />}
          </div>
          <ResponsiveContainer width="100%" height={190}>
            <ComposedChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }} barCategoryGap="18%">
              <CartesianGrid stroke="var(--rule)" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 10, fill: "var(--mut2)" }}
                tickLine={false}
                axisLine={{ stroke: "var(--rule2)" }}
                interval={6}
              />
              <YAxis
                tickFormatter={(v: number) => inr(v)}
                tick={{ fontSize: 10, fill: "var(--mut2)" }}
                tickLine={false}
                axisLine={false}
                width={52}
                domain={[0, yTop ?? "auto"]}
                allowDataOverflow
              />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number, name: string) => [
                  inr(v),
                  name === "retail" ? "Retail stores" : name === "web" ? onlineLabel : name === "hi" ? "80% range, high" : "80% range, low",
                ]}
              />
              {hasStores && <Bar dataKey="retail" stackId="fwd" fill={S1} stroke="var(--surface)" strokeWidth={1} />}
              <Bar dataKey="web" stackId="fwd" fill={S2} stroke="var(--surface)" strokeWidth={1} radius={[3, 3, 0, 0]} />
              {hasBand && (
                <Line dataKey="hi" type="monotone" stroke={NORM} strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls />
              )}
              {hasBand && (
                <Line dataKey="lo" type="monotone" stroke={NORM} strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls />
              )}
            </ComposedChart>
          </ResponsiveContainer>

          {/* Click-to-expand per-store forward book */}
          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="mt-2 flex items-center gap-2 text-[12px] font-semibold"
            data-no-print
          >
            <span
              className="num flex items-center justify-center w-[15px] h-[15px] rounded-[3px] border text-[11px] leading-none"
              style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
            >
              {open ? "−" : "+"}
            </span>
            {hasStores
              ? open ? "Hide the per-store forward book" : "Show the per-store forward book"
              : open ? "Hide the forward book" : "Show the forward book"}
          </button>

          {open && (
            <div className="mt-2 -mx-4 md:-mx-5">
              <DataTable>
                <thead>
                  <tr>
                    {/* No stores: the one row is the whole business — not a "Store". */}
                    <Th>{hasStores ? "Store" : "Total"}</Th>
                    <Th align="right">Tomorrow{tom ? <div className="font-normal" style={{ color: "var(--mut2)" }}>{dm(tom)}</div> : null}</Th>
                    <Th align="right">Next 7 days<div className="font-normal" style={{ color: "var(--mut2)" }}>vs {last7from ? dm(last7from) : ""}–{latest ? dm(latest) : ""}</div></Th>
                    <Th align="right">Next 30 days<div className="font-normal" style={{ color: "var(--mut2)" }}>vs {last30from ? dm(last30from) : ""}–{latest ? dm(latest) : ""}</div></Th>
                    <Th align="right">Rest of {monthName}<div className="font-normal" style={{ color: "var(--mut2)" }}>{restDays} days to month end</div></Th>
                  </tr>
                </thead>
                <tbody>
                  {rollups.map((r) => (
                    <Tr key={r.name} emphasis>
                      <Td emphasis>{r.name}</Td>
                      <Td align="right" mono>{inr(r.tomorrow)}</Td>
                      <Td align="right">{netCell(r.next7, r.next7Vs)}</Td>
                      <Td align="right">{netCell(r.next30, r.next30Vs)}</Td>
                      <Td align="right" mono>{inr(r.restMonth)}</Td>
                    </Tr>
                  ))}
                  {storeRowsOnly.map((r) => (
                    <Tr key={r.sid}>
                      <Td>{r.name}</Td>
                      <Td align="right" mono>{inr(r.tomorrow)}</Td>
                      <Td align="right">{netCell(r.next7, r.next7Vs)}</Td>
                      <Td align="right">{netCell(r.next30, r.next30Vs)}</Td>
                      <Td align="right" mono>{inr(r.restMonth)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </DataTable>
            </div>
          )}
        </div>
      )}
    </TileCard>
  )
}

// ── Customer types — first-time, regular, returning ───────────────────────────

type CustMeasure = "sales" | "customers" | "spend"
const CUST_LABEL: Record<CustMeasure, string> = { sales: "Sales", customers: "Customers", spend: "Spend each" }
const CUST_OPTIONS: CustMeasure[] = ["sales", "customers", "spend"]

function ChartChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className="rounded-full px-2.5 py-[3px] text-[12px] font-medium border transition-colors"
      style={{
        background: active ? "var(--acc)" : "transparent",
        color: active ? "#fff" : "var(--mut)",
        borderColor: active ? "var(--acc)" : "var(--rule)",
      }}
    >
      {children}
    </button>
  )
}

export function CustomerTypesCard({ slug, windows }: { slug: string; windows: WindowDef[] }) {
  // Retail wording only where there are retail stores (capability gating).
  const hasStores = useHasPhysicalStores()
  const queries = useV3CustomerWindows(windows)
  const loading = queries.some((q) => q.isLoading)
  const firstError = queries.find((q) => q.isError)
  const [measures, setMeasures] = useState<CustMeasure[]>(["sales", "spend"])
  const allOn = CUST_OPTIONS.every((o) => measures.includes(o))
  const toggle = (m: CustMeasure) => {
    if (measures.includes(m)) {
      if (measures.length > 1) setMeasures(measures.filter((x) => x !== m))
    } else {
      setMeasures(CUST_OPTIONS.filter((o) => measures.includes(o) || o === m))
    }
  }

  // Customer type is the column GROUP (the mockup grid); windows are the rows.
  const SEGS: { seg: "First-time" | "Regular" | "Returning"; label: string }[] = [
    { seg: "First-time", label: "First-time" },
    { seg: "Regular", label: "Regular" },
    { seg: "Returning", label: "Returning" },
  ]

  const valueLines = (
    vals: { sales: number; customers: number; spendEach: number | null; salesMixPct?: number | null },
    days: number,
  ) => {
    const lines = measures.map((m, i) => {
      let value: string
      let label: string | null = null
      if (m === "sales") {
        value = inr(vals.sales / days)
        if (vals.salesMixPct != null && measures.length > 1) label = null
      } else if (m === "customers") {
        value = num(Math.round(vals.customers)) // distinct — never divided by days
        label = "customers"
      } else {
        value = vals.spendEach == null ? "—" : inr(vals.spendEach)
        label = "each"
      }
      return { key: m, value, label: measures.length > 1 ? label : null, primary: i === 0 }
    })
    return (
      <div className="text-right">
        {lines.map((l) => (
          <div
            key={l.key}
            className={l.primary ? "num text-[14.5px] leading-tight" : "num text-[11px] leading-tight"}
            style={{ color: l.primary ? undefined : "var(--mut2)" }}
          >
            {l.label && !l.primary && <span className="mr-1" style={{ color: "var(--mut2)" }}>{l.label}</span>}
            {l.value}
          </div>
        ))}
      </div>
    )
  }

  return (
    <TileCard
      title="First-time, regular, returning"
      subtitle={
        hasStores
          ? "The same grid as sales by channel, with customer type as the column group. Identified customers only — about half of retail-store bills carry a phone number, and roughly two thirds of web orders."
          : "The same grid as sales by channel, with customer type as the column group. Identified customers only — orders placed against a customer record."
      }
      tileRef={`${slug}:customer-types`}
      legend={
        <>
          <span>
            Classified by the gap since that customer&rsquo;s own previous purchase: <b>first-time</b> = first
            ever · <b>regular</b> = within 30 days · <b>returning</b> = more than 30 days since their last
            visit.
          </span>
          <span>
            <b>Spend each</b> is the window&rsquo;s sales ÷ its distinct customers — over 30 days that is what
            a customer of that type spent in total, never divided by days. Customer counts are distinct per
            window, so they are never summed across rows.
          </span>
        </>
      }
      action="Returning volume is what a win-back campaign is supposed to move. If it is flat in the week after a send, the campaign did not work — whatever the open rate says."
    >
      <div className="gg-chips flex items-center gap-1.5 flex-wrap px-4 md:px-5 pt-1 pb-2.5 text-[12px]" data-no-print>
        <span className="uppercase text-[10px] font-semibold mr-1" style={{ color: "var(--mut2)", letterSpacing: ".06em" }}>
          Measures
        </span>
        <ChartChip active={allOn} onClick={() => setMeasures(allOn ? [CUST_OPTIONS[0]] : [...CUST_OPTIONS])}>
          All
        </ChartChip>
        {CUST_OPTIONS.map((m) => (
          <ChartChip key={m} active={measures.includes(m)} onClick={() => toggle(m)}>
            {CUST_LABEL[m]}
          </ChartChip>
        ))}
      </div>
      {loading ? (
        <TileLoading rows={5} />
      ) : firstError ? (
        <TileError error={firstError.error} />
      ) : (
        <DataTable>
          <thead>
            <tr>
              <Th>Window</Th>
              {SEGS.map((s) => (
                <Th key={s.seg} align="right">{s.label}</Th>
              ))}
              <Th align="right">All identified</Th>
            </tr>
          </thead>
          <tbody>
            {windows.map((w, i) => {
              const d = queries[i]?.data
              const bySeg = new Map((d?.segments ?? []).map((s) => [s.seg, s]))
              return (
                <Tr key={w.key}>
                  <Td>
                    {w.label}
                    <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
                      {w.note}
                    </div>
                  </Td>
                  {SEGS.map(({ seg }) => {
                    const s = bySeg.get(seg)
                    return (
                      <Td key={seg} align="right">
                        {s ? valueLines(s, w.days) : <span style={{ color: "var(--mut2)" }}>—</span>}
                      </Td>
                    )
                  })}
                  <Td align="right">
                    {d ? valueLines({ ...d.all, salesMixPct: 100 }, w.days) : <span style={{ color: "var(--mut2)" }}>—</span>}
                  </Td>
                </Tr>
              )
            })}
          </tbody>
        </DataTable>
      )}
    </TileCard>
  )
}
