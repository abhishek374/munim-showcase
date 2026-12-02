/**
 * The Hourly board's viz kinds — one renderer per TileSpec.vizKind.
 *
 * All copy (titles, actions, legends, named gaps) comes from the board SPEC;
 * these components render data only. Design rules carried from
 * docs/BOARD-DESIGN-GUIDELINES.md:
 * - never compare a part period with a whole one (comparisons struck at nowHour);
 * - a bar earns red/green only OUTSIDE the band (colour is a verdict);
 * - the 7-day average is context (--mut2), never the accent;
 * - retail and website are never stacked on a time axis — separate panels/lines;
 * - cumulative lines: actual solid, forecast dashed, today not plotted as actual.
 */
import { useState } from "react"
import {
  DataTable,
  Th,
  Td,
  Tr,
  TileLoading,
  TileError,
  inr,
  pct,
} from "@/features/boards/components/BoardChrome"
import { TileControls, SkuCell } from "@/features/boards/components/TableGrammar"
import { deltaToneColor } from "@/features/boards/lib/windows"
import { SectionedTable } from "@/features/boards/components/renderers/SectionedTable"
import { StatBand } from "@/features/boards/components/renderers/StatBand"
import { BandColumnsChart } from "@/features/boards/components/renderers/BandColumnsChart"
import { CumulativeLineChart, isoAddDays } from "@/features/boards/components/renderers/CumulativeLineChart"
import { DualTable, type DualTableSpec } from "@/features/boards/components/renderers/DualTable"
import { OverallNote, channelHue, useChannelModel, type SalesChannelModel } from "@/features/boards/channels"
import { onlineChannelKey } from "@workspace/board-grammar"
import {
  useV3HourlyToday,
  useV3ProductStatus,
  useV3TradingDay,
  useV3ForecastStores,
  useV3Meta,
  type V3HourlyToday,
} from "../api-v3"
import { dataAsOfShort, hourlyCutLabel } from "../freshness"

type ChannelKey = string

/** Overall, then each channel the channel model breaks it into — only those
 *  the payload carries (the data service omits a channel with no member
 *  stores, so never index blind). Legacy: Overall, Retail stores, Website. */
function presentChannels(
  m: SalesChannelModel,
  d: { channels: Partial<Record<ChannelKey, unknown>> },
): { key: ChannelKey; label: string; hue: string }[] {
  const rows = [{ key: "all", label: "Overall" }, ...(m.breakdown ? m.channels : [])]
  return rows.filter(({ key }) => d.channels[key] != null).map((c) => ({ ...c, hue: channelHue(m, c.key) }))
}

// ── now-band (sales till this hour vs same time yesterday) ──────────────────────

/**
 * The live summary strip: what the network — and each channel — has sold by the
 * current hour, measured against the SAME hours yesterday (never a part day
 * against a whole one). A bare strip, no card shell.
 */
export function HourlyNowBandTile({ nowHour }: { nowHour: number }) {
  const q = useV3HourlyToday(nowHour)
  const model = useChannelModel(q.data?.stores)
  if (q.isLoading) return <TileLoading rows={2} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  // A brand's latest synced day that is already over is shown whole, against
  // the whole day before it (data service hourly/today, d2c freshness).
  const whole = Boolean(d.dayComplete)
  const cards = presentChannels(model, d).map(({ key, label }) => {
    const c = d.channels[key]!
    const yday = c.yesterdaySoFar
    const delta = yday > 0 ? (c.soldSoFar / yday - 1) * 100 : null
    return {
      label: `${label} · ${hourlyCutLabel(d)}`,
      value: inr(c.soldSoFar),
      change:
        delta == null
          ? whole ? "no reading for the day before" : "no same-time reading yesterday"
          : `${pct(delta)} vs ${whole ? "the day before" : "same time yesterday"}`,
      changeTone: deltaToneColor(delta),
      foot: whole ? `₹${inr(yday).slice(1)} the day before` : `₹${inr(yday).slice(1)} by ${d.nowHour}:00 yesterday`,
    }
  })
  return (
    <>
      <StatBand cards={cards} />
      <OverallNote model={model} className="pt-1.5 text-[11px]" />
      <NotSyncedNote d={d} />
    </>
  )
}

/**
 * "Today is not synced yet — showing 1 Oct" when the clock has passed the
 * brand's synced data (d2c freshness). Nothing in legacy mode.
 */
function NotSyncedNote({ d, className = "pt-1 text-[11px]" }: { d: V3HourlyToday; className?: string }) {
  if (d.live) {
    // today's part day from the hourly live sync: provisional, and cut at the last whole hour
    return (
      <p className={className} style={{ color: "var(--mut2)" }}>
        Live: today to {String(d.nowHour).padStart(2, "0")}:00, synced hourly and provisional (refunds and cancellations
        still land); later hours are not synced yet, so they are not shown as ₹0.
      </p>
    )
  }
  if (!d.asOf || !d.notSyncedFrom) return null
  return (
    <p className={className} style={{ color: "var(--mut2)" }}>
      Data as of {dataAsOfShort(d.asOf)}; later hours are not synced yet, so they are not shown as ₹0.
    </p>
  )
}

// ── stores-now ─────────────────────────────────────────────────────────────────

export function StoresNowTile({ nowHour }: { nowHour: number }) {
  const q = useV3HourlyToday(nowHour)
  if (q.isLoading) return <TileLoading rows={12} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const row = (
    label: string,
    c: { soldSoFar: number; expectedByNow: number; index: number | null; plan: number; projectedClose: number | null },
    emphasis: "tot" | "sub" | null,
    key: string,
  ) => {
    const idxPct = c.index == null ? null : (c.index - 1) * 100
    const gap = c.projectedClose == null ? null : c.projectedClose - c.plan
    return (
      <Tr key={key} emphasis={emphasis === "tot"}>
        <Td emphasis={emphasis !== null}>{label}</Td>
        <Td align="right" mono>
          {inr(c.soldSoFar)}
        </Td>
        <Td align="right" mono>
          {inr(c.expectedByNow)}
        </Td>
        <Td align="right">
          <span className="num text-[12px]" style={{ color: deltaToneColor(idxPct) }}>
            {idxPct == null ? "—" : pct(idxPct)}
          </span>
        </Td>
        <Td align="right" mono>
          {c.projectedClose == null ? "—" : inr(c.projectedClose)}
        </Td>
        <Td align="right">
          <span className="num text-[12px]" style={{ color: gap == null ? "var(--mut2)" : deltaToneColor(c.plan ? (gap / c.plan) * 100 : null) }}>
            {gap == null ? "—" : `${gap >= 0 ? "+" : "−"}${inr(Math.abs(gap)).slice(1)}`}
          </span>
        </Td>
      </Tr>
    )
  }

  type StoreRow = { label: string; c: Parameters<typeof row>[1]; emphasis: "tot" | "sub" | null; key: string }
  const sub = (label: string, key: "stores" | "web"): StoreRow[] => {
    const c = d.channels[key]
    return c ? [{ label, c, emphasis: "sub", key }] : []
  }
  const rows: StoreRow[] = [
    { label: "Whole network", c: d.channels.all, emphasis: "tot", key: "all" },
    ...sub("All retail stores", "stores"),
    ...sub("Website", "web"),
    ...d.stores.filter((s) => s.storeType === "physical").map((s) => ({ label: s.storeName, c: s, emphasis: null, key: s.storeId })),
  ]

  return (
    <SectionedTable
      colSpan={6}
      head={
        <>
          <Th>Store</Th>
          <Th align="right">{d.dayComplete ? "Sold (whole day)" : `Sold by ${d.nowHour}:00`}</Th>
          <Th align="right">Expected by now</Th>
          <Th align="right">Index</Th>
          <Th align="right">Projected close</Th>
          <Th align="right">Gap at close</Th>
        </>
      }
      rows={rows}
      renderRow={(r) => row(r.label, r.c, r.emphasis, r.key)}
    />
  )
}

// ── today-fill ─────────────────────────────────────────────────────────────────

export function TodayFillTile({ nowHour }: { nowHour: number }) {
  const q = useV3HourlyToday(nowHour)
  const model = useChannelModel(q.data?.stores)
  if (q.isLoading) return <TileLoading rows={10} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!
  const channels = presentChannels(model, d).map(({ key, label }) => ({ label, ...d.channels[key]! }))
  return (
    <>
      <BandColumnsChart channels={channels} nowHour={d.nowHour} />
      <OverallNote model={model} />
      {/* Inside a tile body the note needs the tile's side padding — without
          it the text ran from the card's edge past its right side. */}
      <NotSyncedNote d={d} className="px-4 md:px-5 pt-1 pb-3 text-[11px]" />
    </>
  )
}

// ── week-month ─────────────────────────────────────────────────────────────────

export function WeekMonthTile() {
  const meta = useV3Meta()
  const model = useChannelModel(meta.data?.stores)
  // A brand with several online stores draws each one: their daily actuals
  // come from the store grain (the channel grain rolls them into `web`).
  const perStoreOnline = model.breakdown && model.channels.some((c) => c.kind === "online" && c.key !== "web")
  const chan = useV3TradingDay("channel")
  const storeDay = useV3TradingDay("store", undefined, perStoreOnline)
  const net = useV3TradingDay("network")
  const fc = useV3ForecastStores("all")
  if (meta.isLoading || chan.isLoading || net.isLoading || fc.isLoading || (perStoreOnline && storeDay.isLoading)) return <TileLoading rows={8} />
  if (chan.isError) return <TileError error={chan.error} />
  if (fc.isError) return <TileError error={fc.error} />

  const latest = net.data!.latest
  const typeOf = new Map((meta.data?.stores ?? []).map((s) => [s.storeId, s.storeType]))
  // Overall, then the channel model's breakdown (legacy: Retail stores, Website;
  // a one-channel brand: Overall alone — no flat ₹0 Retail line, no duplicate).
  const shown = [{ key: "all", label: "Overall" }, ...(model.breakdown ? model.channels : [])].map((c) => ({
    key: c.key,
    label: c.label,
    hue: channelHue(model, c.key),
  }))
  const keys = new Set(shown.map((c) => c.key))
  const bucketOf = (storeId: string): string => {
    if (typeOf.get(storeId) === "online") return keys.has(onlineChannelKey(storeId)) ? onlineChannelKey(storeId) : "web"
    return "stores"
  }
  const actual: Record<string, Map<string, number>> = Object.fromEntries(shown.map((c) => [c.key, new Map()]))
  const forecast: Record<string, Map<string, number>> = Object.fromEntries(shown.map((c) => [c.key, new Map()]))
  for (const r of net.data!.rows) actual.all!.set(r.date, r.netSales)
  for (const r of chan.data!.rows) {
    if (r.storeId === "STORES") actual.stores?.set(r.date, r.netSales)
    if (r.storeId === "web") actual.web?.set(r.date, r.netSales)
  }
  if (perStoreOnline) {
    for (const r of storeDay.data?.rows ?? []) {
      const k = r.storeId ? onlineChannelKey(r.storeId) : ""
      if (keys.has(k)) actual[k]!.set(r.date, r.netSales)
    }
  }
  for (const r of fc.data!.rows) {
    if (!r.storeId) continue
    const b = forecast[bucketOf(r.storeId)]
    b?.set(r.date, (b.get(r.date) ?? 0) + r.forecastNetSales)
    forecast.all!.set(r.date, (forecast.all!.get(r.date) ?? 0) + r.forecastNetSales)
  }

  // Week: Monday–Sunday containing the latest complete day.
  const [y, m, day] = latest.split("-").map(Number)
  const dt = new Date(y, m - 1, day)
  const weekFrom = isoAddDays(latest, -((dt.getDay() + 6) % 7))
  const weekTo = isoAddDays(weekFrom, 6)
  const monthFrom = `${latest.slice(0, 7)}-01`
  const lastDay = new Date(y, m, 0).getDate()
  const monthTo = `${latest.slice(0, 7)}-${String(lastDay).padStart(2, "0")}`

  return (
    <>
    <CumulativeLineChart
      channels={shown}
      latest={latest}
      actualByDate={actual}
      forecastByDate={forecast}
      panels={[
        { title: "Current week", note: "complete days, then forecast to Sunday", from: weekFrom, to: weekTo, tickEvery: 1 },
        { title: "Current month", note: "complete days, then forecast to month end", from: monthFrom, to: monthTo, tickEvery: 5 },
      ]}
    />
    <OverallNote model={model} />
    </>
  )
}

// ── product-status ─────────────────────────────────────────────────────────────

export function ProductStatusTile({ nowHour }: { nowHour: number }) {
  const meta = useV3Meta()
  const [scope, setScope] = useState<string | undefined>(undefined)
  const q = useV3ProductStatus(scope, nowHour)
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const stat = (label: string, value: string, foot: string, tone?: string) => (
    <div className="rounded-[10px] px-3 py-2 flex-1 min-w-[140px]" style={{ background: "var(--bg)" }}>
      <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
        {label}
      </div>
      <div className="num mt-0.5 font-semibold" style={{ fontSize: 19, letterSpacing: "-0.02em", color: tone }}>
        {value}
      </div>
      <div className="text-[9.5px]" style={{ color: "var(--mut2)" }}>
        {foot}
      </div>
    </div>
  )

  const tables: DualTableSpec[] = []
  if (d.outs.length > 0) {
    tables.push({
      head: (
        <>
          <Th>Out of stock</Th>
          <Th align="right">Missed so far today</Th>
          <Th align="right">A day at its own rate</Th>
        </>
      ),
      body: (
        <>
          {d.outs.map((o) => (
            <Tr key={o.skuId}>
              <Td>
                <SkuCell
                  name={o.name}
                  image={o.image}
                  subtitle={<>{o.category}{o.stores > 1 ? ` · out at ${o.stores} stores` : ""}</>}
                />
              </Td>
              <Td align="right" mono>{inr(o.missedNow)}</Td>
              <Td align="right" mono>{inr(o.missedDay)}</Td>
            </Tr>
          ))}
        </>
      ),
    })
  }
  tables.push({
    caption: (
      <div className="px-4 md:px-5 pt-3 pb-1 text-[11px] font-semibold uppercase" style={{ color: "var(--mut2)", letterSpacing: ".06em" }}>
        Biggest sellers today <span className="font-normal normal-case">· by rupees, whole trading day</span>
      </div>
    ),
    head: (
      <>
        <Th>Product</Th>
        <Th align="right">Sales</Th>
        <Th align="right">Units</Th>
      </>
    ),
    body: (
      <>
        {d.movers.map((mv) => (
          <Tr key={mv.skuId}>
            <Td>
              <SkuCell name={mv.name} image={mv.image} subtitle={mv.category} />
            </Td>
            <Td align="right" mono>{inr(mv.sales)}</Td>
            <Td align="right" mono>{mv.units.toLocaleString("en-IN")}</Td>
          </Tr>
        ))}
      </>
    ),
  })

  return (
    <DualTable
      control={
        <TileControls label="Where">
          <select
            value={scope ?? ""}
            onChange={(e) => setScope(e.target.value || undefined)}
            className="rounded-[8px] border px-2 py-1 text-[12px]"
            style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
          >
            <option value="">Whole network</option>
            {(meta.data?.stores ?? []).map((s) => (
              <option key={s.storeId} value={s.storeId}>{s.storeName}</option>
            ))}
          </select>
        </TileControls>
      }
      preamble={
        <div className="px-4 md:px-5 pb-3">
          <div className="text-[10.5px] italic pb-2.5" style={{ color: "var(--mut2)" }}>
            a store&rsquo;s best sellers are a different question from the network&rsquo;s, not a narrower view of it
          </div>
          <div className="flex gap-2.5 flex-wrap">
          {stat("Missed so far today", inr(d.missedNowTotal), "at these stores' own rate for these lines", "var(--neg)")}
          {stat("If they stay out all day", inr(d.missedDayTotal), "a full day at the same rate")}
          {stat("Lines at zero", String(d.linesAtZero), `products, across ${d.storeSkuPairs} store-product pairs`)}
          </div>
        </div>
      }
      tables={tables}
    />
  )
}
