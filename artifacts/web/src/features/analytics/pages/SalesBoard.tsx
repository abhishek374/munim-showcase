/**
 * Sales — the flagship board (replaces Network Pulse; slug stays
 * `network-pulse` so deep links and pulse refs keep working).
 *
 * Shape follows the accepted mockup (scripts/build_board_sales.py):
 * one headline · stat band · "What needs you today" leads · Sales snapshot ·
 * Sales by channel · store month-pace. Every tile ends in an action, every
 * comparison window comes from the shared row grammar (boards/lib/windows.ts),
 * and every number comes from the v3 universe (api-v3.ts) — the only
 * universe since the legacy /api/network hooks were removed (8-Sep-2026).
 *
 * Deferred from the mockup, tracked in .agents/specs/sales-board-data.md:
 * store-by-day grid, category/area/product cards, customer segments, charts
 * (need more v3 endpoints), and the phone rows-become-cards layout.
 */
import { useState, type ReactNode } from "react"
import {
  BoardHeader,
  BoardLoadingStrip,
  KpiBand,
  TileCard,
  TileLoading,
  TileError,
  DataTable,
  Th,
  Td,
  Tr,
  MetricCell,
  inr,
  num,
  pct,
  type Kpi,
} from "@/features/boards/components/BoardChrome"
import { SkuCell } from "@/features/boards/components/TableGrammar"
import {
  buildSections,
  buildCompact,
  aggregateWindow,
  buildSnapshotModel,
  sumWindow,
  deltaTone,
  deltaToneColor,
  dateLabel,
  dayLabel,
  monthName,
  daysInMonth,
  type TradingRow,
  type WindowDef,
} from "@/features/boards/lib/windows"
import {
  useV3Meta,
  useV3TradingDay,
  useV3ForecastNetwork,
  useV3ForecastStores,
  useV3Targets,
  useV3Categories,
  useV3ProductMovers,
  type V3ProdMoverItem,
  type V3ProdMoverDaily,
} from "../api-v3"
import {
  HoursSmallMultiples,
  WeekdayDumbbell,
  ForwardStacked,
  CustomerTypesCard,
} from "../components/SalesCharts"
import { ActionsTodayTile } from "@/features/actions/components/ActionsTodayTile"
import { useNetworkPulseActions } from "@/features/actions/providers/network-pulse"
import { useIsMobile } from "@/hooks/use-mobile"
import { SalesSnapshotTile } from "../components/SalesSnapshotTile"
import { ForecastAccuracyCard } from "../components/ForecastAccuracy"
import { ForecastMonthsCard } from "../components/ForecastMonths"
import { SnapshotFreshness } from "../components/SnapshotFreshness"
import { priorWindowHeader, windowGroups, windowsWithData } from "../lib/window-columns"
import { categoriesCopy, productsCopy } from "../lib/sales-board-copy"
import { useHasPhysicalStores, useMetricAvailable, useSalesVocabulary, useTileVisible } from "@/features/boards/capabilities"
import { OverallNote, useChannelModel } from "@/features/boards/channels"

const SLUG = "network-pulse"

// ── Small pieces ──────────────────────────────────────────────────────────────

/** Uppercase section band between tile groups — the mockup's `.vh`.
 *  data-print-heading: never the last thing on a printed sheet. */
function SectionBand({ children }: { children: string }) {
  return (
    <div
      className="mt-7 text-[11px] font-semibold uppercase"
      style={{ color: "var(--mut2)", letterSpacing: ".07em" }}
      data-print-heading
    >
      {children}
    </div>
  )
}



// ── Measure multiselect (shared by the area and category cards) ───────────────

type Measure = "sales" | "bills" | "basket" | "units" | "avgprice"
const MEASURE_LABEL: Record<Measure, string> = {
  sales: "Sales",
  bills: "Bills",
  basket: "Avg basket",
  units: "Units",
  avgprice: "Avg price",
}

/** Single-select segment (Everything / Retail / Website). */
// Channel segment options, typed so SegmentPicker infers T without explicit
// JSX type arguments (<SegmentPicker<"all" | …>> breaks a dev-time
// JSX metadata plugin, which injects attributes right after the tag name).
type ChannelSegment = "all" | "stores" | "web"
const CHANNEL_OPTIONS: { key: ChannelSegment; label: string }[] = [
  { key: "all", label: "Everything" },
  { key: "stores", label: "Retail stores" },
  { key: "web", label: "Website" },
]
// Instantiation expression: pins T once, so call sites need no JSX type args.
const ChannelSegmentPicker = SegmentPicker<ChannelSegment>

function SegmentPicker<T extends string>({
  value,
  onChange,
  options,
  dense,
}: {
  value: T
  onChange: (v: T) => void
  options: { key: T; label: string }[]
  dense?: boolean
}) {
  return (
    <div
      className={`gg-chips flex items-center gap-1.5 flex-wrap text-[12px]${dense ? "" : " px-4 md:px-5 pb-2.5"}`}
      data-no-print
    >
      <span
        className="uppercase text-[10px] font-semibold mr-1"
        style={{ color: "var(--mut2)", letterSpacing: ".06em" }}
      >
        Show
      </span>
      {options.map((o) => (
        <Chip key={o.key} active={value === o.key} onClick={() => onChange(o.key)}>
          {o.label}
        </Chip>
      ))}
    </div>
  )
}

/** One pill in a measure/segment picker — accent when active. */
function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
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

/**
 * Measures multiselect: pick any of Sales / Bills / Avg basket, or All. Never
 * empties — the last measure can't be turned off, so a cell always has a value.
 */
function MeasurePicker({
  value,
  onChange,
  options,
  dense,
}: {
  value: Measure[]
  onChange: (m: Measure[]) => void
  options: Measure[]
  dense?: boolean
}) {
  const allOn = options.every((o) => value.includes(o))
  const toggle = (m: Measure) => {
    if (value.includes(m)) {
      if (value.length > 1) onChange(value.filter((x) => x !== m))
    } else {
      onChange(options.filter((o) => value.includes(o) || o === m))
    }
  }
  return (
    <div
      className={`gg-chips flex items-center gap-1.5 flex-wrap text-[12px]${dense ? "" : " px-4 md:px-5 pt-1 pb-2.5"}`}
      data-no-print
    >
      <span
        className="uppercase text-[10px] font-semibold mr-1"
        style={{ color: "var(--mut2)", letterSpacing: ".06em" }}
      >
        Measures
      </span>
      <Chip active={allOn} onClick={() => onChange(allOn ? [options[0]] : [...options])}>
        All
      </Chip>
      {options.map((m) => (
        <Chip key={m} active={value.includes(m)} onClick={() => toggle(m)}>
          {MEASURE_LABEL[m]}
        </Chip>
      ))}
    </div>
  )
}

// ── The board ─────────────────────────────────────────────────────────────────

export default function SalesBoard() {
  const isMobile = useIsMobile()
  // Capability gating (brand contract §1): a tile this brand's data cannot
  // feed is not drawn — hidden, never zero. `show` is keyed by the tileRefs in
  // board-specs.ts LEGACY_TILE_METRICS; every tile shows in legacy mode.
  const show = useTileVisible()
  const hasStores = useHasPhysicalStores()
  // Bills / avg bill for the chain (legacy, the demo); Orders / AOV for a
  // brand with no physical stores.
  const vocab = useSalesVocabulary()
  const metricAvailable = useMetricAvailable()
  const meta = useV3Meta()
  // Channel model (docs/features/boards.md, "Channels"): legacy keeps
  // Everything / Retail stores / Website; a one-channel brand gets no switch
  // at all (every option would be the same rows) and a note naming Overall.
  const channelModel = useChannelModel(meta.data?.stores)
  const onlineChannels = channelModel.channels.filter((c) => c.kind === "online")
  const channelOptions: { key: ChannelSegment; label: string }[] =
    channelModel.channels.length === 0
      ? hasStores // stores not loaded yet: the switch as it always was
        ? CHANNEL_OPTIONS
        : CHANNEL_OPTIONS.filter((o) => o.key !== "stores")
      : channelModel.breakdown
    ? [
        CHANNEL_OPTIONS[0]!,
        ...(hasStores && channelModel.channels.some((c) => c.kind === "physical") ? [CHANNEL_OPTIONS[1]!] : []),
        ...(onlineChannels.length
          ? [{ key: "web" as const, label: onlineChannels.length === 1 ? onlineChannels[0]!.label : "All online" }]
          : []),
      ]
    : []
  const net = useV3TradingDay("network")
  const chan = useV3TradingDay("channel")
  const stores = useV3TradingDay("store")
  const fwdNet = useV3ForecastNetwork("forward")
  const monthFc = useV3ForecastStores("all")
  const targets = useV3Targets()
  const categories = useV3Categories(65)
  const [prodMeasures, setProdMeasures] = useState<Measure[]>(["sales"])
  const [prodChannel, setProdChannel] = useState<"all" | "stores" | "web">("all")
  const [prodRank, setProdRank] = useState<number>(30)
  const [prodClosed, setProdClosed] = useState<Record<string, boolean>>({})
  const movers = useV3ProductMovers(prodChannel, prodRank)
  // "What needs you today" is computed by the shared board-action provider so
  // this tile and "Actions across boards" state the same exceptions.
  const { items: actions, isLoading: actionsLoading } = useNetworkPulseActions()

  // Board-level "still loading" strip (BOARD-DESIGN-GUIDELINES / founder
  // report: the board sat blank for many seconds on a cold load, which read
  // as broken rather than slow). True while ANY of the board's own queries
  // hasn't returned its first page yet — every one of these gates something
  // visible above the fold or feeds the KPI/pace numbers.
  const boardLoading =
    meta.isLoading ||
    net.isLoading ||
    chan.isLoading ||
    stores.isLoading ||
    fwdNet.isLoading ||
    monthFc.isLoading ||
    targets.isLoading ||
    categories.isLoading ||
    movers.isLoading ||
    actionsLoading

  const latest = net.data?.latest
  const netRows: TradingRow[] = net.data?.rows ?? []
  const storeRows: TradingRow[] = stores.data?.rows ?? []
  const storeName = new Map((meta.data?.stores ?? []).map((s) => [s.storeId, s.storeName]))

  // Month framing (all derived from the data's latest day, never the clock)
  const m0 = latest ? `${latest.slice(0, 7)}-01` : null
  const monthKey = latest?.slice(0, 7)
  const dayOfMonth = latest ? Number(latest.slice(8, 10)) : 0
  const totalDays = latest ? daysInMonth(latest) : 0
  const daysLeft = Math.max(totalDays - dayOfMonth, 1)

  // Calendar-weighted pace: the month is not sold evenly (festival calendar),
  // so "should be by now" is target × the share of the month the FORECAST
  // expects to have landed by the latest day — never day/daysInMonth linear.
  const monthTargets = (targets.data?.rows ?? []).filter((t) => t.month === monthKey)
  const fcRows = (monthFc.data?.rows ?? []).filter((r) => m0 && r.date >= m0 && r.date.slice(0, 7) === monthKey)
  const calShare = new Map<string, number>()
  if (latest && fcRows.length) {
    const byStore = new Map<string, { gone: number; all: number }>()
    for (const r of fcRows) {
      const s = byStore.get(r.storeId ?? "") ?? { gone: 0, all: 0 }
      s.all += r.forecastNetSales
      if (r.date <= latest) s.gone += r.forecastNetSales
      byStore.set(r.storeId ?? "", s)
    }
    for (const [sid, { gone, all }] of byStore) {
      calShare.set(sid, all ? Math.min(Math.max(gone / all, 0.02), 0.98) : dayOfMonth / totalDays)
    }
  }
  const linShare = totalDays ? dayOfMonth / totalDays : 0

  // Per-store month state
  const paceRows = monthTargets
    .map((t) => {
      const rows = storeRows.filter((r) => r.storeId === t.storeId)
      const mtd = rows.filter((r) => m0 && r.date >= m0 && r.date <= (latest ?? "")).reduce((a, r) => a + r.netSales, 0)
      const run7 =
        latest == null
          ? 0
          : rows.filter((r) => r.date > addDaysISO(latest, -7) && r.date <= latest).reduce((a, r) => a + r.netSales, 0) / 7
      const share = calShare.get(t.storeId) ?? linShare
      const shouldBe = t.target * share
      const vsPace = shouldBe ? (mtd / shouldBe - 1) * 100 : null
      const needPerDay = (t.target - mtd) / daysLeft
      const stretch = run7 > 0 ? (needPerDay / run7 - 1) * 100 : null
      // Lead columns: yesterday and the last-7-day daily average, each with its
      // own average ticket, so a store's recent run-rate reads before its month.
      const yAgg = latest
        ? aggregateWindow(rows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 })
        : null
      const w7Agg = latest
        ? aggregateWindow(rows, { key: "w7", label: "", note: "", from: addDaysISO(latest, -6), to: latest, days: 7 })
        : null
      return {
        storeId: t.storeId,
        name: storeName.get(t.storeId) ?? t.storeId,
        mtd,
        target: t.target,
        shouldBe,
        vsPace,
        needPerDay,
        stretch,
        yAgg,
        w7Agg,
      }
    })
    .sort((a, b) => (a.vsPace ?? 0) - (b.vsPace ?? 0))

  // ── Stat band ──────────────────────────────────────────────────────────────
  const yday = latest ? aggregateWindow(netRows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 }) : null
  const mtdNet = paceRows.reduce((a, r) => a + r.mtd, 0)
  const targetNet = paceRows.reduce((a, r) => a + r.target, 0)
  const shouldBeNet = paceRows.reduce((a, r) => a + r.shouldBe, 0)
  const pacePct = shouldBeNet ? (mtdNet / shouldBeNet) * 100 : null

  const kpis: Kpi[] = latest && yday
    ? [
        {
          id: "sales",
          label: `Sales · ${dateLabel(latest)}`,
          value: inr(yday.totalSales),
          delta: yday.vsExpectedPct,
          footnote: "vs expected (demand forecast)",
        },
        {
          id: "bills",
          label: vocab.orders,
          value: num(Math.round(yday.totalBills)),
          footnote: `${vocab.avgOrderLower} ${inr(yday.avgBill)}`,
        },
        {
          id: "margin",
          label: "Margin after discount",
          value: yday.marginAfterDiscountPct == null ? "—" : `${yday.marginAfterDiscountPct.toFixed(1)}%`,
          footnote:
            yday.discountPct == null ? undefined : `${yday.discountPct.toFixed(1)}% of gross discounted`,
        },
        {
          id: "pace",
          label: `${monthName(latest)} vs target pace`,
          value: pacePct == null ? "—" : `${Math.round(pacePct)}%`,
          delta: pacePct == null ? null : pacePct - 100,
          footnote: `${inr(mtdNet)} of ${inr(targetNet)} · pace is forecast-weighted, not linear`,
        },
      ]
        .filter((k) => k.id !== "pace" || metricAvailable("v4_trading_day.mtd_pace"))
        // Margin is 1 − COGS ÷ sales: with no unit costs it reads a false 100%.
        .filter((k) => k.id !== "margin" || metricAvailable("v4_trading_day.gross_margin_pct"))
    : []

  // ── Snapshot sections (the row grammar) ────────────────────────────────────
  const sections = latest ? buildSections(latest) : []
  const [areaMeasures, setAreaMeasures] = useState<Measure[]>(["sales", "basket"])
  const [catMeasures, setCatMeasures] = useState<Measure[]>(["sales", "avgprice"])
  const [catChannel, setCatChannel] = useState<"all" | "stores" | "web">("all")
  const compact = latest ? buildCompact(latest) : []
  const webRows = (chan.data?.rows ?? []).filter((r) => r.storeId === "web")
  const storesChanRows = (chan.data?.rows ?? []).filter((r) => r.storeId === "STORES")
  // The same builder the pulse adapter calls server-side, so a card made from
  // this tile shows the numbers the tile is showing right now.
  const snapshotModel = latest
    ? buildSnapshotModel(latest, netRows, storesChanRows, webRows)
    : null

  // ── Store-by-day grid (last 14 days, dates as columns — the one card where
  // the grid IS the point) ───────────────────────────────────────────────────
  const gridDates = latest ? Array.from({ length: 14 }, (_, i) => addDaysISO(latest, i - 13)) : []
  const byStoreDate = new Map<string, TradingRow>()
  for (const r of storeRows) byStoreDate.set(`${r.storeId}|${r.date}`, r)
  const gridStores = (meta.data?.stores ?? [])
    .map((s) => ({
      id: s.storeId,
      name: s.storeName,
      yday: latest ? (byStoreDate.get(`${s.storeId}|${latest}`)?.netSales ?? 0) : 0,
    }))
    .sort((a, b) => b.yday - a.yday)

  // ── Profit per store (yesterday, vs its own weekday-matched baseline) ─────
  // grossProfit/baselineProfit come straight through /api/v3/trading/day —
  // the SAME agg_trading_day columns Ask Munim's semantic layer
  // (v4_trading_day.gross_profit/.baseline_profit) and the pulse card read.
  // Never recomputed from sales_sku_day/dim_sku a second way.
  const profitSourceRows = stores.data?.rows ?? []
  const profitRows = latest
    ? (meta.data?.stores ?? [])
        .map((s) => {
          const todayFull = profitSourceRows.find((r) => r.storeId === s.storeId && r.date === latest)
          const vsBaseline =
            todayFull?.baselineProfit && todayFull.baselineProfit > 0
              ? ((todayFull.grossProfit - todayFull.baselineProfit) / todayFull.baselineProfit) * 100
              : null
          const trend7 = profitSourceRows
            .filter((r) => r.storeId === s.storeId && r.date > addDaysISO(latest, -7) && r.date <= latest)
            .sort((a, b) => (a.date < b.date ? -1 : 1))
            .map((r) => r.grossProfit)
          return {
            id: s.storeId,
            name: s.storeName,
            grossProfit: todayFull?.grossProfit ?? null,
            vsBaseline,
            marginPct: todayFull?.grossMarginPct ?? null,
            trend7,
          }
        })
        .filter((r) => r.grossProfit != null)
        .sort((a, b) => (b.grossProfit ?? 0) - (a.grossProfit ?? 0))
    : []

  // ── Zones (client-side rollup: stores carry their forecast, so a zone's
  // "vs expected" is a real bottom-up figure, not an approximation) ──────────
  const zoneOf = new Map((meta.data?.stores ?? []).map((s) => [s.storeId, s.zone ?? "Online"]))
  const zoneRows = new Map<string, TradingRow[]>()
  for (const r of storeRows) {
    const z = zoneOf.get(r.storeId)
    if (!z) continue
    const arr = zoneRows.get(z) ?? []
    arr.push(r)
    zoneRows.set(z, arr)
  }
  const isWebZone = (z: string) => z === "Online" || z === "Website"
  const zones = [...zoneRows.entries()]
    .map(([zone, rows]) => ({ zone: isWebZone(zone) ? "Website" : zone, rows }))
    .sort((a, b) => {
      // Website is an area in its own right — pinned first, then biggest zone.
      if (isWebZone(a.zone) !== isWebZone(b.zone)) return isWebZone(a.zone) ? -1 : 1
      const ya = latest ? a.rows.filter((r) => r.date === latest).reduce((x, r) => x + r.netSales, 0) : 0
      const yb = latest ? b.rows.filter((r) => r.date === latest).reduce((x, r) => x + r.netSales, 0) : 0
      return yb - ya
    })

  // ── Area window set: single day · average per day · month totals ───────────
  const augStart = m0 ?? ""
  const julEnd = m0 ? addDaysISO(m0, -1) : ""
  const julStart = julEnd ? `${julEnd.slice(0, 7)}-01` : ""
  const julDays = julEnd ? daysInMonth(julEnd) : 1
  interface AreaWin extends WindowDef {
    grp: "Single day" | "Average per day" | "Total"
  }
  const areaWins: AreaWin[] =
    latest && m0
      ? [
          { grp: "Single day", key: "today", label: "Today", note: "", from: addDaysISO(latest, 1), to: addDaysISO(latest, 1), days: 1 },
          { grp: "Single day", key: "yday", label: "Yesterday", note: "", from: latest, to: latest, days: 1 },
          { grp: "Average per day", key: "l7", label: "Last 7 days", note: "", from: addDaysISO(latest, -6), to: latest, days: 7 },
          { grp: "Average per day", key: "l30", label: "Last 30 days", note: "", from: addDaysISO(latest, -29), to: latest, days: 30 },
          { grp: "Average per day", key: "augA", label: monthName(latest), note: "", from: augStart, to: latest, days: dayOfMonth || 1 },
          { grp: "Average per day", key: "julA", label: monthName(julEnd), note: "", from: julStart, to: julEnd, days: julDays },
          { grp: "Total", key: "augT", label: monthName(latest), note: "so far", from: augStart, to: latest, days: 1 },
          { grp: "Total", key: "julT", label: monthName(julEnd), note: "", from: julStart, to: julEnd, days: 1 },
        ]
      : []
  // Stacked measures for one area cell; share only ever on Sales in a Total column.
  const areaCell = (a: ReturnType<typeof aggregateWindow>, w: AreaWin, allAgg: ReturnType<typeof aggregateWindow>) => {
    if (a == null) return <span style={{ color: "var(--mut2)" }}>—</span>
    const isTotal = w.grp === "Total"
    const lines = areaMeasures.map((m, i) => {
      let value: string
      let sub: string | undefined
      if (m === "sales") {
        value = inr(a.sales)
        if (isTotal && allAgg?.totalSales) sub = `${((a.totalSales / allAgg.totalSales) * 100).toFixed(0)}% share`
      } else if (m === "bills") {
        value = num(Math.round(a.bills))
      } else {
        value = a.avgBill == null ? "—" : `₹${Math.round(a.avgBill).toLocaleString("en-IN")}`
      }
      const shortLabel = m === "bills" ? "bills" : m === "basket" ? "basket" : null
      return { key: m, label: areaMeasures.length > 1 ? shortLabel : null, value, sub, primary: i === 0 }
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
            {/* The share sits on its own line: "₹9.2L · 63% share" inline made
                the two Total columns the widest on the board, and with a
                Shopify brand's longer category names the table ran past its
                card at 1440 px (2-Oct-2026). */}
            {l.sub && (
              <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                {l.sub}
              </div>
            )}
          </div>
        ))}
      </div>
    )
  }

  // ── Categories (same window set as areas; channel-filterable) ──────────────
  const allCatRows = categories.data?.rows ?? []
  const catRows = catChannel === "all" ? allCatRows : allCatRows.filter((r) => r.channel === catChannel)
  const catNames = [...new Set(catRows.map((r) => r.category))]
  const cats = catNames
    .map((name) => ({ name, rows: catRows.filter((r) => r.category === name) }))
    .sort((a, b) => {
      const ya = latest ? sumWindow(a.rows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 }, (r) => r.netSales) ?? 0 : 0
      const yb = latest ? sumWindow(b.rows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 }, (r) => r.netSales) ?? 0 : 0
      return yb - ya
    })
  // One category cell over a window: Sales / Units / Avg price, share on totals.
  const catCell = (rows: typeof catRows, w: AreaWin) => {
    const net = sumWindow(rows, w, (r) => r.netSales)
    if (net == null) return <span style={{ color: "var(--mut2)" }}>—</span>
    const units = sumWindow(rows, w, (r) => r.units) ?? 0
    const allNet = sumWindow(catRows, w, (r) => r.netSales) ?? 0
    const isTotal = w.grp === "Total"
    const lines = catMeasures.map((m, i) => {
      let value: string
      let sub: string | undefined
      let label: string | null = null
      if (m === "sales") {
        value = inr(net)
        if (isTotal && allNet) sub = `${((net / allNet) * 100).toFixed(0)}% share`
      } else if (m === "units") {
        value = num(Math.round(units))
        label = "units"
      } else {
        value = units ? `₹${Math.round(net / units).toLocaleString("en-IN")}` : "—"
        label = "avg price"
      }
      return { key: m, value, sub, label: catMeasures.length > 1 ? label : null, primary: i === 0 }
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
            {/* The share sits on its own line: "₹9.2L · 63% share" inline made
                the two Total columns the widest on the board, and with a
                Shopify brand's longer category names the table ran past its
                card at 1440 px (2-Oct-2026). */}
            {l.sub && (
              <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                {l.sub}
              </div>
            )}
          </div>
        ))}
      </div>
    )
  }

  // ── Best & worst products (movers): same window columns, three lists ───────
  const moverDaily = movers.data?.daily ?? []
  const prodChannelRows = prodChannel === "all" ? netRows : prodChannel === "stores" ? storesChanRows : webRows
  const prodCell = (rows: V3ProdMoverDaily[], w: AreaWin) => {
    const net = sumWindow(rows, w, (r) => r.netSales)
    if (net == null) return <span style={{ color: "var(--mut2)" }}>—</span>
    const units = sumWindow(rows, w, (r) => r.units) ?? 0
    const chanNet = sumWindow(prodChannelRows, w, (r) => r.netSales) ?? 0
    const isTotal = w.grp === "Total"
    const lines = prodMeasures.map((m, i) => {
      let value: string
      let sub: string | undefined
      let label: string | null = null
      if (m === "sales") {
        value = inr(net)
        if (isTotal && chanNet) sub = `${((net / chanNet) * 100).toFixed(1)}% share`
      } else if (m === "units") {
        value = num(Math.round(units))
        label = "units"
      } else {
        value = units ? `₹${Math.round(net / units).toLocaleString("en-IN")}` : "—"
        label = "avg price"
      }
      return { key: m, value, sub, label: prodMeasures.length > 1 ? label : null, primary: i === 0 }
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
            {/* The share sits on its own line: "₹9.2L · 63% share" inline made
                the two Total columns the widest on the board, and with a
                Shopify brand's longer category names the table ran past its
                card at 1440 px (2-Oct-2026). */}
            {l.sub && (
              <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                {l.sub}
              </div>
            )}
          </div>
        ))}
      </div>
    )
  }
  // Window columns per tile: a window none of the tile's rows reach is not
  // drawn ("Today" for data synced through yesterday) — hidden, never a
  // column of dashes (lib/window-columns.ts).
  const zoneWins = windowsWithData(areaWins, storeRows)
  const zoneGroups = windowGroups(zoneWins)
  const catWins = windowsWithData(areaWins, catRows)
  const catGroups = windowGroups(catWins)
  const prodWins = windowsWithData(areaWins, moverDaily)
  // The window the lists are ranked against, as its own column: a faller
  // shows what it fell from (older payloads carry no `prior`: no column).
  const priorWin = movers.data?.prior ? priorWindowHeader(prodRank, movers.data.prior) : null
  const prodGroups = [...windowGroups(prodWins), ...(priorWin ? [{ label: "Before", span: 1 }] : [])]
  const prodCols = prodWins.length + (priorWin ? 1 : 0)
  // Copy that names only what this brand can see: no margin without unit
  // costs, no channel switch for one channel, no drops without a calendar.
  const copyInputs = {
    margin: metricAvailable("v4_trading_day.gross_margin_pct"),
    channelSwitch: channelOptions.length > 1,
    drops: metricAvailable("drops.days_into_cycle"),
  }
  const catCopy = categoriesCopy(copyInputs)
  const prodCopy = productsCopy(copyInputs)
  const rankLabel = prodRank === 1 ? "yesterday" : prodRank === 7 ? "last 7 days" : "last 30 days"
  const moverLists: { key: string; label: string; items: V3ProdMoverItem[] }[] = [
    { key: "sellers", label: `Biggest sellers · ${rankLabel}`, items: movers.data?.sellers ?? [] },
    { key: "fallers", label: `Biggest fallers · ${rankLabel} vs the window before`, items: movers.data?.fallers ?? [] },
  ]

  return (
    <div className="px-6 md:px-8 py-6 pb-16 max-w-[1280px] mx-auto w-full animate-rise" data-print-page>
      <BoardHeader
        section="trading"
        slug={SLUG}
        title="Sales"
        subtitle={
          "What we sold, where it came from, and how that compares with what we expected — for the daily check and the weekly sales review." +
          (latest ? ` ${dateLabel(latest)}.` : "")
        }
        askRef={SLUG}
        askLabel="Sales"
        freshness={<SnapshotFreshness board={SLUG} />}
      />

      <BoardLoadingStrip visible={boardLoading} />

      <div className="mt-6" data-tour="stat-band">
        {net.isError ? (
          <div className="rounded-[14px] border" style={{ background: "var(--surface)", borderColor: "var(--rule)" }}>
            <TileError error={net.error} />
          </div>
        ) : net.isLoading ? (
          // Was previously an empty KpiBand (kpis=[] until `latest` resolves) —
          // a blank card exactly where the founder saw the board sit blank.
          <div className="rounded-[14px] border" style={{ background: "var(--surface)", borderColor: "var(--rule)" }}>
            <TileLoading rows={4} />
          </div>
        ) : (
          <KpiBand kpis={kpis} />
        )}
      </div>

      {/* ── What needs you today — Munim's read of the whole board ─────────── */}
      {show(`${SLUG}:needs-you`) && (
      <div className="mt-3.5">
        <TileCard
          title="What needs you today"
          subtitle="Munim's read of the whole board, ranked by the size of the gap. An empty panel means nothing is outside its normal range."
          tileRef={`${SLUG}:needs-you`}
          tourTarget="needs-you-tile"
          askGlyphTourTarget="needs-you-ask-glyph"
        >
          <ActionsTodayTile scope={[SLUG]} tourFirstItem />
        </TileCard>
      </div>
      )}

      {show(`${SLUG}:snapshot`) && (
        <>
          <SectionBand>Sales snapshot</SectionBand>

          {/* ── Snapshot — the full row grammar ────────────────────────────── */}
          <div className="mt-3.5">
            <SalesSnapshotTile
              model={snapshotModel}
              isLoading={net.isLoading}
              error={net.isError ? (net.error as Error) : null}
              tileRef={`${SLUG}:snapshot`}
            />
          </div>
        </>
      )}

      {/* Sales by channel is folded into the snapshot above (Network / Retail /
          Website columns) — no separate channel tile. */}

      {(show(`${SLUG}:store-pace`) || show(`${SLUG}:store-day-grid`) || show(`${SLUG}:profit-per-store`)) && (
        <SectionBand>Store by store</SectionBand>
      )}

      {/* ── Month pace per store ───────────────────────────────────────────── */}
      {show(`${SLUG}:store-pace`) && (
      <div className="mt-3.5">
        <TileCard
          title={latest ? `${monthName(latest)} pace, store by store` : "Month pace, store by store"}
          subtitle="Worst first. Pace is measured against the share of the month the forecast expects to have landed by now — the month is not sold evenly, and nobody plans it that way."
          tileRef={`${SLUG}:store-pace`}
          legend={
            <span>
              <b>Yesterday</b> and <b>Last 7 days · avg</b> are the store&rsquo;s recent run rate, each with its own
              average ticket underneath. <b>vs target run rate</b> = month-so-far against the pace the forecast expects
              by now (target × the share of the month already gone). <b>Needs/day</b> is what closes the remaining gap
              in the days left; the note under it compares that with the store&rsquo;s own last-7-day run rate.
            </span>
          }
          action="A store more than 8% behind its target run rate needs a daily number agreed this week, not a month-end surprise."
        >
          {stores.isLoading || targets.isLoading ? (
            <TileLoading rows={11} />
          ) : stores.isError ? (
            <TileError error={stores.error} />
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <Th>Store</Th>
                  <Th align="right">Yesterday</Th>
                  <Th align="right">Last 7 days · avg</Th>
                  <Th align="right">{latest ? `${monthName(latest)} so far` : "So far"}</Th>
                  <Th align="right">Target</Th>
                  <Th align="right">vs target run rate</Th>
                  <Th align="right">Needs/day</Th>
                </tr>
              </thead>
              <tbody>
                {paceRows.map((r) => (
                  <Tr key={r.storeId}>
                    <Td>{r.name}</Td>
                    <Td align="right">
                      <MetricCell
                        main={r.yAgg ? inr(r.yAgg.sales) : "—"}
                        sub={r.yAgg?.avgBill == null ? null : `₹${Math.round(r.yAgg.avgBill).toLocaleString("en-IN")} avg ticket`}
                      />
                    </Td>
                    <Td align="right">
                      <MetricCell
                        main={r.w7Agg ? inr(r.w7Agg.sales) : "—"}
                        sub={r.w7Agg?.avgBill == null ? null : `₹${Math.round(r.w7Agg.avgBill).toLocaleString("en-IN")} avg ticket`}
                      />
                    </Td>
                    <Td align="right" mono>
                      {inr(r.mtd)}
                    </Td>
                    <Td align="right" mono>
                      {inr(r.target)}
                    </Td>
                    <Td align="right">
                      <span className="num" style={{ color: deltaToneColor(r.vsPace) }}>
                        {pct(r.vsPace)}
                      </span>
                    </Td>
                    <Td align="right">
                      <MetricCell
                        main={r.needPerDay <= 0 ? "on target" : inr(r.needPerDay)}
                        sub={
                          r.needPerDay <= 0 || r.stretch == null
                            ? null
                            : `${pct(r.stretch)} vs its 7-day run rate`
                        }
                        subColor={r.stretch != null && r.stretch > 25 ? "var(--warn)" : undefined}
                      />
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {/* ── Store by day grid ──────────────────────────────────────────────── */}
      {show(`${SLUG}:store-day-grid`) && (
      <div className="mt-3.5">
        <TileCard
          title="Store by store, day by day"
          subtitle="The last 14 days. Colour is against each store-day's own demand forecast — the one card where dates earn their place as columns."
          tileRef={`${SLUG}:store-day-grid`}
          legend={
            <span>
              The figure under each day&rsquo;s sales is that store-day vs its own demand forecast. Ink = within ±3%
              of expected · amber to −8% · red beyond · green ≥ +5%. Stores ordered by yesterday&rsquo;s sales.
            </span>
          }
          action="Read down a column for a bad day, along a row for a bad store. A red cell in a green column is the store's problem, not the day's."
        >
          {stores.isLoading || meta.isLoading ? (
            <TileLoading rows={12} />
          ) : stores.isError ? (
            <TileError error={stores.error} />
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <Th>Store</Th>
                  {gridDates.map((d) => (
                    <Th key={d} align="right">
                      {dayLabel(d).slice(0, 6)}
                    </Th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {gridStores.map((s) => (
                  <Tr key={s.id}>
                    <Td>{s.name}</Td>
                    {gridDates.map((d) => {
                      const r = byStoreDate.get(`${s.id}|${d}`)
                      const vs = r?.forecastNetSales ? (r.netSales / r.forecastNetSales - 1) * 100 : null
                      return (
                        <Td key={d} align="right">
                          <div className="text-right">
                            <div className="num text-[14.5px] leading-tight" style={{ color: deltaTone(vs) ? deltaToneColor(vs) : undefined }}>
                              {r ? inr(r.netSales) : "—"}
                            </div>
                            {vs != null && (
                              <div className="num text-[11px] leading-tight" style={{ color: deltaTone(vs) ? deltaToneColor(vs) : "var(--mut2)" }}>
                                {pct(vs)} exp
                              </div>
                            )}
                          </div>
                        </Td>
                      )
                    })}
                  </Tr>
                ))}
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {/* ── Profit per store ───────────────────────────────────────────────── */}
      {show(`${SLUG}:profit-per-store`) && (
      <div className="mt-3.5">
        <TileCard
          title="Profit per store"
          subtitle="Gross profit yesterday, ranked highest first, each vs the store's own weekday-matched profit baseline."
          tileRef={`${SLUG}:profit-per-store`}
          legend={
            <span>
              <b>Gross profit</b> = net sales − cost of goods, from the same daily aggregate the board's other tiles
              read. <b>vs weekday baseline</b> compares yesterday against the median of the store's last 4{" "}
              {latest ? dayLabel(latest).split(",")[0] : "same-weekday"}s — never a blended all-days average.{" "}
              <b>Margin</b> is gross profit ÷ net sales for the same day. <b>7-day trend</b> is the store's own
              trailing daily gross profit, smallest-to-largest bar scaled to its own range.
            </span>
          }
          action="A store below its weekday baseline on profit — even with flat sales — has a margin problem, not a traffic problem: check discounting and mix before staffing."
        >
          {stores.isLoading || meta.isLoading ? (
            <TileLoading rows={11} />
          ) : stores.isError ? (
            <TileError error={stores.error} />
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <Th size="lg">Store</Th>
                  <Th align="right" size="lg">Gross profit yesterday</Th>
                  <Th align="right" size="lg">vs weekday baseline</Th>
                  <Th align="right" size="lg">Margin</Th>
                  <Th align="right" size="lg">7-day trend</Th>
                </tr>
              </thead>
              <tbody>
                {profitRows.map((r) => {
                  const maxTrend = Math.max(1, ...r.trend7)
                  return (
                    <Tr key={r.id}>
                      <Td size="lg">{r.name}</Td>
                      <Td align="right" mono size="lg">
                        {r.grossProfit != null ? inr(r.grossProfit) : "—"}
                      </Td>
                      <Td align="right" size="lg">
                        {r.vsBaseline == null ? (
                          <span className="text-[13px]" style={{ color: "var(--mut2)" }}>
                            no baseline yet
                          </span>
                        ) : (
                          <span className="num text-[13px]" style={{ color: deltaToneColor(r.vsBaseline) }}>
                            {pct(r.vsBaseline)}
                          </span>
                        )}
                      </Td>
                      <Td align="right" mono size="lg">
                        {r.marginPct != null ? `${r.marginPct.toFixed(1)}%` : "—"}
                      </Td>
                      <Td align="right" size="lg">
                        <div className="flex items-end justify-end gap-[2px]" style={{ height: 20 }} title={r.trend7.map((v) => inr(v)).join(" · ")}>
                          {r.trend7.map((v, i) => (
                            <div
                              key={i}
                              style={{
                                width: 4,
                                height: Math.max(2, Math.round((v / maxTrend) * 18)),
                                background: i === r.trend7.length - 1 ? "var(--acc)" : "var(--rule)",
                                borderRadius: 1,
                              }}
                            />
                          ))}
                        </div>
                      </Td>
                    </Tr>
                  )
                })}
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {/* The hour-by-hour table is dropped — the "How the day built" chart in
          "What moved it" below is the same shape drawn, not listed. */}

      {(show(`${SLUG}:areas`) || show(`${SLUG}:categories`) || show(`${SLUG}:top-products`)) && (
        <SectionBand>Where it came from</SectionBand>
      )}

      {/* ── Areas ──────────────────────────────────────────────────────────── */}
      {show(`${SLUG}:areas`) && (
      <div className="mt-3.5">
        <TileCard
          title="Sales by area of the city"
          subtitle="Website first, then the store zones by size. The website is an area in its own right rather than something spread across the others."
          tileRef={`${SLUG}:areas`}
          legend={
            <span>
              Columns are windows. <b>Today</b> and <b>Yesterday</b> are single days; <b>Last 7</b>, <b>Last 30</b> and
              the two month columns under <b>Average per day</b> are averages per day; the two <b>Total</b> columns are
              the month added up. The share under sales appears only in the <b>Total</b> columns — a share of an average
              would not add up.
            </span>
          }
          action="If one area's last-7 average sits below its last-30 two weeks running it's a catchment or stock question, not a demand one — compare its stores individually before acting."
        >
          <MeasurePicker value={areaMeasures} onChange={setAreaMeasures} options={["sales", "bills", "basket"]} />
          {stores.isLoading || meta.isLoading ? (
            <TileLoading rows={5} />
          ) : stores.isError ? (
            <TileError error={stores.error} />
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <th
                    rowSpan={2}
                    className="text-[12.5px] font-bold whitespace-nowrap px-2 pb-1 pl-2.5 align-bottom"
                    style={{ color: "var(--mut2)", textAlign: "left" }}
                  >
                    Area
                  </th>
                  {zoneGroups.map((g, i) => (
                    <th
                      key={g.label}
                      colSpan={g.span}
                      className={`text-[12.5px] font-bold whitespace-nowrap px-2 pb-[3px] text-center${i === zoneGroups.length - 1 ? " pr-3" : ""}`}
                      style={{ color: "var(--mut)", borderLeft: "1px solid var(--rule)" }}
                    >
                      {g.label}
                    </th>
                  ))}
                </tr>
                <tr>
                  {zoneWins.map((w) => (
                    <Th key={w.key} align="right">
                      {w.label}
                      {w.note ? <span className="font-normal" style={{ color: "var(--mut2)" }}> {w.note}</span> : null}
                    </Th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {zones.map(({ zone, rows }) => (
                  <Tr key={zone}>
                    <Td>{zone}</Td>
                    {zoneWins.map((w) => (
                      <Td key={w.key} align="right">
                        {areaCell(aggregateWindow(rows, w), w, aggregateWindow(storeRows, w))}
                      </Td>
                    ))}
                  </Tr>
                ))}
                <Tr emphasis>
                  <Td emphasis>All areas</Td>
                  {zoneWins.map((w) => (
                    <Td key={w.key} align="right">
                      {areaCell(aggregateWindow(storeRows, w), w, aggregateWindow(storeRows, w))}
                    </Td>
                  ))}
                </Tr>
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {/* ── Categories ─────────────────────────────────────────────────────── */}
      {show(`${SLUG}:categories`) && (
      <div className="mt-3.5">
        <TileCard
          title="Sales by category"
          subtitle={catCopy.subtitle}
          tileRef={`${SLUG}:categories`}
          legend={
            <span>
              Columns are windows, exactly as <b>Sales by area</b>. <b>Avg price</b> is sales ÷ units, a ratio — never
              averaged or totalled. The share under sales appears only in the <b>Total</b> columns.
            </span>
          }
          action={catCopy.action}
        >
          <MeasurePicker value={catMeasures} onChange={setCatMeasures} options={["sales", "units", "avgprice"]} />
          {channelOptions.length > 1 && (
            <ChannelSegmentPicker
              value={catChannel}
              onChange={setCatChannel}
              options={channelOptions}
            />
          )}
          <OverallNote model={channelModel} />
          {categories.isLoading ? (
            <TileLoading rows={8} />
          ) : categories.isError ? (
            <TileError error={categories.error} />
          ) : (
            <DataTable pageKey={catChannel}>
              <thead>
                <tr>
                  <th
                    rowSpan={2}
                    className="text-[12.5px] font-bold whitespace-nowrap px-2 pb-1 pl-2.5 align-bottom"
                    style={{ color: "var(--mut2)", textAlign: "left" }}
                  >
                    Category
                  </th>
                  {catGroups.map((g, i) => (
                    <th
                      key={g.label}
                      colSpan={g.span}
                      className={`text-[12.5px] font-bold whitespace-nowrap px-2 pb-[3px] text-center${i === catGroups.length - 1 ? " pr-3" : ""}`}
                      style={{ color: "var(--mut)", borderLeft: "1px solid var(--rule)" }}
                    >
                      {g.label}
                    </th>
                  ))}
                </tr>
                <tr>
                  {catWins.map((w) => (
                    <Th key={w.key} align="right">
                      {w.label}
                      {w.note ? <span className="font-normal" style={{ color: "var(--mut2)" }}> {w.note}</span> : null}
                    </Th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {cats.map(({ name, rows }) => (
                  <Tr key={name}>
                    <Td className="whitespace-normal" style={{ minWidth: 110, maxWidth: 180 }}>{name}</Td>
                    {catWins.map((w) => (
                      <Td key={w.key} align="right">
                        {catCell(rows, w)}
                      </Td>
                    ))}
                  </Tr>
                ))}
                <Tr emphasis>
                  <Td emphasis>All categories</Td>
                  {catWins.map((w) => (
                    <Td key={w.key} align="right">
                      {catCell(catRows, w)}
                    </Td>
                  ))}
                </Tr>
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {/* ── Best and worst products ────────────────────────────────────────── */}
      {show(`${SLUG}:top-products`) && (
      <div className="mt-3.5">
        <TileCard
          title="Best and worst products"
          subtitle={prodCopy.subtitle}
          tileRef={`${SLUG}:top-products`}
          legend={
            <span>
              Columns are the same windows as every other card. The <b>ranked-on</b> switch changes which products
              appear, not their column order. The share under sales appears only in the <b>Total</b> columns and is
              a share of the selected channel&rsquo;s sales that window.
              {priorWin ? <> <b>{priorWin.label}</b> is the window the lists are ranked against, added up — what a faller fell from.</> : null}
            </span>
          }
          action={prodCopy.action}
        >
          <div className="flex items-center gap-x-4 gap-y-1.5 flex-wrap px-4 md:px-5 pt-1 pb-1.5 text-[12px]" data-no-print>
            <MeasurePicker value={prodMeasures} onChange={setProdMeasures} options={["sales", "units", "avgprice"]} dense />
            {channelOptions.length > 1 && (
              <ChannelSegmentPicker
                value={prodChannel}
                onChange={setProdChannel}
                dense
                options={channelOptions}
              />
            )}
            {/* Notes are desktop-only on this card: the legend says the same,
                and on a phone they doubled the filter block (20-Nov-2026). */}
            {channelModel.overallNote && <span className="gg-phone-hide" style={{ color: "var(--mut2)" }}>{channelModel.overallNote}</span>}
          </div>
          <div className="gg-chips flex items-center gap-1.5 flex-wrap px-4 md:px-5 pb-2.5 text-[12px]" data-no-print>
            <span className="uppercase text-[10px] font-semibold mr-1" style={{ color: "var(--mut2)", letterSpacing: ".06em" }}>
              Ranked on
            </span>
            {[
              { d: 1, label: "Yesterday" },
              { d: 7, label: "Last 7 days" },
              { d: 30, label: "Last 30 days" },
            ].map((o) => (
              <button
                key={o.d}
                onClick={() => setProdRank(o.d)}
                aria-pressed={prodRank === o.d}
                className="rounded-full px-2.5 py-[3px] text-[12px] font-medium border transition-colors"
                style={{
                  background: prodRank === o.d ? "var(--acc)" : "transparent",
                  color: prodRank === o.d ? "#fff" : "var(--mut)",
                  borderColor: prodRank === o.d ? "var(--acc)" : "var(--rule)",
                }}
              >
                {o.label}
              </button>
            ))}
            <span className="gg-phone-hide text-[11px]" style={{ color: "var(--mut2)" }}>changes which products appear, not their order</span>
          </div>
          {movers.isLoading ? (
            <TileLoading rows={10} />
          ) : movers.isError ? (
            <TileError error={movers.error} />
          ) : (
            <DataTable>
              <thead>
                <tr>
                  <th
                    rowSpan={2}
                    className="text-[12.5px] font-bold whitespace-nowrap px-2 pb-1 pl-2.5 align-bottom"
                    style={{ color: "var(--mut2)", textAlign: "left" }}
                  >
                    Product
                  </th>
                  {prodGroups.map((g, i) => (
                    <th
                      key={g.label}
                      colSpan={g.span}
                      className={`text-[12.5px] font-bold whitespace-nowrap px-2 pb-[3px] text-center${i === prodGroups.length - 1 ? " pr-3" : ""}`}
                      style={{ color: "var(--mut)", borderLeft: "1px solid var(--rule)" }}
                    >
                      {g.label}
                    </th>
                  ))}
                </tr>
                <tr>
                  {prodWins.map((w) => (
                    <Th key={w.key} align="right">
                      {w.label}
                      {w.note ? <span className="font-normal" style={{ color: "var(--mut2)" }}> {w.note}</span> : null}
                    </Th>
                  ))}
                  {priorWin && (
                    <Th align="right">
                      {priorWin.label}
                      <span className="font-normal" style={{ color: "var(--mut2)" }}> {priorWin.note}</span>
                    </Th>
                  )}
                </tr>
              </thead>
              <tbody>
                {moverLists.map((list) => {
                  const isClosed = prodClosed[list.key] ?? false
                  const shown = isClosed ? [] : list.items
                  return [
                    <tr key={list.key} style={{ background: "var(--hov)" }}>
                      <td colSpan={prodCols + 1} className="px-5 py-1.5">
                        <button
                          onClick={() => setProdClosed((c) => ({ ...c, [list.key]: !(c[list.key] ?? false) }))}
                          aria-expanded={!isClosed}
                          className="flex items-center gap-2 text-[12px] font-semibold"
                        >
                          <span
                            className="num flex items-center justify-center w-[15px] h-[15px] rounded-[3px] border text-[11px] leading-none"
                            style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                          >
                            {isClosed ? "+" : "−"}
                          </span>
                          {list.label}
                        </button>
                      </td>
                    </tr>,
                    ...(shown.length === 0 && !isClosed
                      ? [
                          <Tr key={`${list.key}-empty`}>
                            <Td>
                              <span style={{ color: "var(--mut2)" }}>Nothing material this window.</span>
                            </Td>
                            {prodWins.map((w) => (
                              <Td key={w.key} align="right">
                                <span style={{ color: "var(--mut2)" }}>—</span>
                              </Td>
                            ))}
                            {priorWin && (
                              <Td align="right">
                                <span style={{ color: "var(--mut2)" }}>—</span>
                              </Td>
                            )}
                          </Tr>,
                        ]
                      : shown.map((it) => {
                          const rows = moverDaily.filter((r) => r.skuId === it.skuId)
                          return (
                            <Tr key={`${list.key}-${it.skuId}`}>
                              <Td>
                                <SkuCell
                                  name={it.name}
                                  image={it.image}
                                  subtitle={
                                    <>
                                      {it.category}
                                      {it.dropPct != null ? ` · ${pct(it.dropPct)} vs prior` : ""}
                                    </>
                                  }
                                />
                              </Td>
                              {prodWins.map((w) => (
                                <Td key={w.key} align="right">
                                  {prodCell(rows, w)}
                                </Td>
                              ))}
                              {priorWin && (
                                <Td align="right" mono>
                                  {inr(it.priorSales ?? 0)}
                                </Td>
                              )}
                            </Tr>
                          )
                        })),
                  ]
                })}
              </tbody>
            </DataTable>
          )}
        </TileCard>
      </div>
      )}

      {(show(`${SLUG}:customer-types`) || show(`${SLUG}:hours-chart`) || show(`${SLUG}:weekday-chart`) || show(`${SLUG}:forward-chart`) || show(`${SLUG}:forecast-months`) || show(`${SLUG}:forecast-accuracy`)) && (
        <SectionBand>What moved it</SectionBand>
      )}

      <div className="mt-3.5 flex flex-col gap-3.5">
        {show(`${SLUG}:customer-types`) && <CustomerTypesCard slug={SLUG} windows={compact} />}
        {show(`${SLUG}:hours-chart`) && <HoursSmallMultiples slug={SLUG} stores={meta.data?.stores ?? []} />}
        {show(`${SLUG}:weekday-chart`) && <WeekdayDumbbell slug={SLUG} netRows={netRows} latest={latest} />}
        {show(`${SLUG}:forward-chart`) && (
          <ForwardStacked
            slug={SLUG}
            forecastRows={monthFc.data?.rows ?? []}
            networkRows={fwdNet.data?.rows}
            stores={meta.data?.stores ?? []}
            storeRows={storeRows}
            latest={latest}
          />
        )}
        {show(`${SLUG}:forecast-months`) && <ForecastMonthsCard slug={SLUG} />}
        {show(`${SLUG}:forecast-accuracy`) && <ForecastAccuracyCard slug={SLUG} />}
      </div>
    </div>
  )
}

// Local ISO day arithmetic (windows.ts keeps its helpers private on purpose —
// pages reason in windows, not dates; this is the one exception, month framing)
function addDaysISO(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number)
  const x = new Date(y, m - 1, day + n)
  const p = (v: number) => String(v).padStart(2, "0")
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}
