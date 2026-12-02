/**
 * Forecast accuracy — how far the forecast was from what actually sold.
 *
 * Every figure comes from GET /api/v3/forecast/accuracy, which calls the same
 * functions as Ask's registry metrics (data-service metrics/forecast_accuracy.py:
 * forecast_wape, forecast_mape, forecast_bias, forecast_band_coverage,
 * naive_forecast_wape, forecast_sku_wape_p25/median/p75/p90, and since
 * 4-Oct-2026 the orders forecast's forecast_orders_* in orders). Nothing is
 * computed here but labels and the verdict colour. Revenue rows are scored in
 * net sales (error AND band), orders rows in orders, SKU rows in units.
 *
 * Colour is a verdict, never a series default: the error goes red only when
 * the forecast does WORSE than the naive benchmark (same weekday last week),
 * the bias amber past ±5% and red past ±10%.
 */
import { useState } from "react"
import { TileCard, TileLoading, TileError, DataTable, Th, Td, Tr, MetricCell } from "@/features/boards/components/BoardChrome"
import { Segmented, TileControls } from "@/features/boards/components/TableGrammar"
import { useBrandCopyConditions } from "@/features/boards/capabilities"
import {
  useV3ForecastAccuracy,
  type V3ForecastAccuracy,
  type V3ForecastByDaysAhead,
  type V3ForecastHorizonRow,
  type V3ForecastScores,
} from "../api-v3"

const GROUP_LABEL: Record<string, string> = {
  top10: "Top 10 SKUs",
  bottom10: "Bottom 10 SKUs",
  rest: "Every other SKU",
}
const SKU_WINDOWS = [
  [30, "30 days"],
  [7, "7 days"],
] as const

const p1 = (v: number | null | undefined) => (v == null ? "–" : `${v.toFixed(1)}%`)
const p0 = (v: number | null | undefined) => (v == null ? "–" : `${Math.round(v)}%`)

function dm(d: string): string {
  const [, m, day] = d.split("-").map(Number)
  return `${String(day).padStart(2, "0")} ${new Date(2000, m - 1, 1).toLocaleDateString("en-IN", { month: "short" })}`
}

function biasText(b: number | null): string {
  if (b == null) return "–"
  if (Math.abs(b) < 0.05) return "0.0%"
  return `${b > 0 ? "+" : "−"}${Math.abs(b).toFixed(1)}% ${b > 0 ? "high" : "low"}`
}

function biasColor(b: number | null): string | undefined {
  if (b == null) return undefined
  const a = Math.abs(b)
  return a > 10 ? "var(--neg)" : a > 5 ? "var(--warn)" : undefined
}

/** The worse-than-benchmark verdict: the one case the error cell is coloured. */
function beatsNaive(w: V3ForecastScores): boolean | null {
  if (w.wape == null || w.naiveWape == null) return null
  return w.wape <= w.naiveWape
}

/** p25–p75 box, median tick, whisker to p90 — one shared scale per table. */
function RangeBar({ p25, median, p75, p90, max }: { p25: number | null; median: number | null; p75: number | null; p90: number | null; max: number }) {
  if (p25 == null || median == null || p75 == null || p90 == null || max <= 0) return null
  const W = 132
  const x = (v: number) => Math.min(Math.max(v / max, 0), 1) * (W - 2) + 1
  return (
    <svg width={W} height={14} role="img" aria-label={`middle half ${p0(p25)} to ${p0(p75)}, median ${p0(median)}, worst tenth ${p0(p90)}`}>
      <line x1={1} x2={W - 1} y1={7} y2={7} stroke="var(--rule)" strokeWidth={1} />
      <line x1={x(p75)} x2={x(p90)} y1={7} y2={7} stroke="var(--mut2)" strokeWidth={1.5} />
      <line x1={x(p90)} x2={x(p90)} y1={3.5} y2={10.5} stroke="var(--mut2)" strokeWidth={1.5} />
      <rect x={x(p25)} y={3} width={Math.max(x(p75) - x(p25), 1.5)} height={8} rx={2} fill="var(--s1)" opacity={0.35} />
      <line x1={x(median)} x2={x(median)} y1={1.5} y2={12.5} stroke="var(--ink)" strokeWidth={2} />
    </svg>
  )
}

/** `noStores`: an online brand plans its sales and stock, not "the network" and staff. */
export function actionLine(d: V3ForecastAccuracy, noStores = false): string {
  const whole = noStores ? "total sales" : "the network"
  const w30 = d.windows.find((w) => w.days === 30) ?? d.windows[d.windows.length - 1]
  if (!w30) return "Check back once a week of sales has been scored."
  const n = w30.network
  const top = w30.sku.groups.find((g) => g.group === "top10")
  if (beatsNaive(n) === false) {
    return `Over 30 days the forecast missed by ${p1(n.wape)} — worse than repeating last week (${p1(n.naiveWape)}). Plan from last week's same day until it beats that.`
  }
  if (n.bias != null && Math.abs(n.bias) > 5) {
    return `The forecast runs ${Math.abs(n.bias).toFixed(1)}% ${n.bias < 0 ? "below" : "above"} actual sales over 30 days — ${n.bias < 0 ? "add that back" : "take that off"} when you plan ${noStores ? "stock and ad spend" : "stock and staff"}.`
  }
  if (top?.median != null && top.median > 30) {
    return `Plan ${whole} on the forecast, but not single products: even top-10 SKUs miss by a median ${p0(top.median)}.`
  }
  return `Plan ${whole} and the top sellers on the forecast; treat a single slow SKU's number as a rough guide.`
}

/** Error bar for one lead time: the forecast's WAPE as a bar, the benchmark as a tick, one shared scale. */
function LeadBar({ wape, naive, max }: { wape: number | null; naive: number | null; max: number }) {
  if (wape == null || max <= 0) return null
  const W = 120
  const x = (v: number) => Math.min(Math.max(v / max, 0), 1) * (W - 2) + 1
  const worse = naive != null && wape > naive
  return (
    <svg width={W} height={12} role="img" aria-label={`error ${p1(wape)}${naive != null ? `, benchmark ${p1(naive)}` : ""}`}>
      <line x1={1} x2={W - 1} y1={6} y2={6} stroke="var(--rule)" strokeWidth={1} />
      <rect x={1} y={2.5} width={Math.max(x(wape) - 1, 1.5)} height={7} rx={2} fill={worse ? "var(--neg)" : "var(--s1)"} opacity={0.55} />
      {naive != null && <line x1={x(naive)} x2={x(naive)} y1={0.5} y2={11.5} stroke="var(--ink)" strokeWidth={1.5} />}
    </svg>
  )
}

/** The measure a row scores: revenue in net sales, orders in orders. */
function Measure({ orders }: { orders: boolean }) {
  return (
    <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
      {orders ? "orders" : "net sales"}
    </div>
  )
}

/** One lead-time row: the replayed error with its benchmark, bias, band, bar, and the published forecasts' error. */
function LeadRow({ r, l, max, orders }: { r: V3ForecastHorizonRow; l?: V3ForecastHorizonRow; max: number; orders: boolean }) {
  const worse = r.wape != null && r.naiveWape != null && r.wape > r.naiveWape
  return (
    <Tr>
      <Td>
        <div className="leading-tight">
          {r.daysAhead} day{r.daysAhead === 1 ? "" : "s"} ahead
        </div>
        <Measure orders={orders} />
      </Td>
      <Td align="right">
        <MetricCell
          main={p1(r.wape)}
          sub={r.naiveWape != null ? `benchmark ${p1(r.naiveWape)}` : null}
          subColor={worse ? "var(--neg)" : undefined}
        />
      </Td>
      <Td align="right">
        <div className="text-right num text-[14px] leading-tight" style={{ color: biasColor(r.bias) }}>
          {biasText(r.bias)}
        </div>
      </Td>
      <Td align="right">
        <MetricCell main={p0(r.band)} sub={`of ${r.days} days`} />
      </Td>
      <Td>
        <LeadBar wape={r.wape} naive={r.naiveWape} max={max} />
      </Td>
      <Td align="right">
        {l && l.days > 0 ? (
          <MetricCell main={p1(l.wape)} sub={`${l.days} day${l.days === 1 ? "" : "s"} scored`} />
        ) : (
          <span className="text-[11.5px]" style={{ color: "var(--mut2)" }}>
            not yet
          </span>
        )}
      </Td>
    </Tr>
  )
}

/** How the error grows with the lead time: the replayed backtest, and the published forecasts as their days arrive. */
function ByDaysAhead({ b }: { b: V3ForecastByDaysAhead }) {
  const live = new Map(b.live.map((r) => [r.daysAhead, r]))
  const ordersLive = new Map((b.ordersLive ?? []).map((r) => [r.daysAhead, r]))
  const ordersRows = b.ordersBacktest ?? []
  const max = Math.max(...b.backtest.flatMap((r) => [r.wape ?? 0, r.naiveWape ?? 0]), 1)
  const maxOrders = Math.max(...ordersRows.flatMap((r) => [r.wape ?? 0, r.naiveWape ?? 0]), 1)
  const scored = b.live.reduce((a, r) => a + r.days, 0)
  return (
    <>
      <div className="flex items-baseline justify-between gap-3 px-4 md:px-5 pt-3 pb-1 flex-wrap">
        <div className="text-[12.5px] font-semibold" style={{ color: "var(--ink)" }}>
          By days ahead · how the error grows the further out the forecast is made
        </div>
        <div className="text-[11px]" style={{ color: "var(--mut2)" }}>
          {dm(b.start)} – {dm(b.end)}
        </div>
      </div>
      <DataTable sortable={false}>
        <thead>
          <tr>
            <Th>Made</Th>
            <Th align="right">Error (WAPE)</Th>
            <Th align="right">Bias</Th>
            <Th align="right">Inside band</Th>
            <Th>Error vs benchmark (tick)</Th>
            <Th align="right">Published forecasts</Th>
          </tr>
        </thead>
        <tbody>
          {b.backtest.map((r) => (
            <LeadRow key={`n${r.daysAhead}`} r={r} l={live.get(r.daysAhead)} max={max} orders={false} />
          ))}
          {ordersRows.map((r) => (
            <LeadRow key={`o${r.daysAhead}`} r={r} l={ordersLive.get(r.daysAhead)} max={maxOrders} orders />
          ))}
        </tbody>
      </DataTable>
      <div className="px-4 md:px-5 pt-2 text-[11px]" style={{ color: "var(--mut2)" }}>
        Error, bias and band: the forecast as it would have been made that many days before each day, from the days
        before it only. Published forecasts: the ones actually issued, kept unchanged
        {b.vintages > 0 && b.firstOrigin ? ` (${b.vintages} since ${dm(b.firstOrigin)})` : ""} and scored as their days
        arrive{scored === 0 ? " — none has reached its day yet" : ""}.
      </div>
    </>
  )
}

export function ForecastAccuracyCard({ slug }: { slug: string }) {
  const q = useV3ForecastAccuracy()
  const { noStores } = useBrandCopyConditions()
  const [skuWin, setSkuWin] = useState<number>(30)
  const d = q.data
  const skuW = d?.windows.find((w) => w.days === skuWin) ?? d?.windows[d.windows.length - 1]
  const scaleMax = skuW ? Math.max(...skuW.sku.groups.map((g) => g.p90 ?? 0), 1) : 1

  return (
    <TileCard
      title="Forecast accuracy"
      subtitle="Each day's forecast, made before the day, against what actually sold. Lower error is better; the benchmark is simply repeating the same weekday last week."
      tileRef={`${slug}:forecast-accuracy`}
      legend={
        <>
          <span>
            {d?.methodLabel ? `${d.methodLabel}. ` : ""}
            {d?.horizonNote ?? ""}
          </span>
          <details>
            <summary className="cursor-pointer" style={{ color: "var(--mut)" }}>
              How this is measured
            </summary>
            <div className="flex flex-col gap-1 mt-1">
              <span><b>Error (WAPE)</b>: the total of every day&rsquo;s miss, up or down, as a share of total sales — big days count for more. Net sales rows in rupees, orders rows in orders.</span>
              <span><b>Benchmark</b>: the same error for &ldquo;same weekday last week&rdquo;. Red means the forecast did worse than that.</span>
              <span><b>Average daily miss (MAPE)</b>: each day&rsquo;s miss as a % of that day, averaged. Days with no sales cannot be scored and are left out (counted under the figure).</span>
              <span><b>Bias</b>: total forecast minus total sales, as a % of sales. Negative = the forecast ran low. Amber past ±5%, red past ±10%.</span>
              <span><b>Inside band</b>: days whose net sales (orders, on the orders rows) landed between the forecast&rsquo;s low and high marks. The band is an 80% range calibrated on the forecast&rsquo;s own past misses, so over a few months about 8 days in 10 land inside; a single week can read 100% or 60%.</span>
              <span><b>Orders</b>: the forecast of the number of orders, scored the same way against the orders actually placed. The revenue forecast is made on net sales directly; it beat orders × average order value in the backtest.</span>
              <span><b>By days ahead</b>: the same error for the forecast made 1, 7, 14 or 30 days before each day, over the last 90 days. The benchmark there is the same weekday in the last week known when the forecast was made. Further out, every forecast misses more; what matters is whether it still beats the benchmark.</span>
              <span><b>SKU error</b>: each SKU&rsquo;s WAPE in units over the window, then the median, middle half (25th–75th percentile) and worst tenth (90th) across the SKUs in the group. Top 10 and bottom 10 are by net sales; bottom 10 only counts SKUs that sold on {skuW?.sku.minSaleDaysBottom ?? 3}+ days. A slow seller missing by over 100% is normal.</span>
            </div>
          </details>
        </>
      }
      action={d ? actionLine(d, noStores) : undefined}
    >
      {q.isLoading ? (
        <TileLoading rows={5} />
      ) : q.error ? (
        <TileError error={q.error} />
      ) : !d || d.windows.length === 0 ? (
        <div className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
          Waiting on forecast history: no day has both a forecast and its sales yet.
        </div>
      ) : (
        <div className="pb-2">
          <DataTable sortable={false}>
            <thead>
              <tr>
                <Th>Window</Th>
                <Th align="right">Error (WAPE)</Th>
                <Th align="right">Average daily miss</Th>
                <Th align="right">Bias</Th>
                <Th align="right">Inside band</Th>
              </tr>
            </thead>
            <tbody>
              {[
                ...d.windows.map((w) => ({ w, n: w.network, orders: false })),
                ...d.windows.flatMap((w) => (w.orders ? [{ w, n: w.orders, orders: true }] : [])),
              ].map(({ w, n, orders }) => {
                const beats = beatsNaive(n)
                return (
                  <Tr key={`${orders ? "o" : "n"}${w.days}`}>
                    <Td>
                      <div className="leading-tight">Last {w.days} days</div>
                      <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                        {orders ? "orders" : "net sales"} · {dm(w.start)} – {dm(w.end)}
                      </div>
                    </Td>
                    <Td align="right">
                      <MetricCell
                        main={p1(n.wape)}
                        sub={n.naiveWape != null ? `benchmark ${p1(n.naiveWape)}` : null}
                        subColor={beats === false ? "var(--neg)" : undefined}
                      />
                    </Td>
                    <Td align="right">
                      <MetricCell
                        main={p1(n.mape)}
                        sub={n.zeroDaysExcluded > 0 ? `${n.zeroDaysExcluded} no-sale day${n.zeroDaysExcluded === 1 ? "" : "s"} left out` : `median ${p1(n.mdape)}`}
                      />
                    </Td>
                    <Td align="right">
                      <div className="text-right num text-[15px] leading-tight" style={{ color: biasColor(n.bias) }}>
                        {biasText(n.bias)}
                      </div>
                    </Td>
                    <Td align="right">
                      <MetricCell main={p0(n.band)} sub={`of ${n.days} days`} />
                    </Td>
                  </Tr>
                )
              })}
            </tbody>
          </DataTable>

          {d.byDaysAhead && <ByDaysAhead b={d.byDaysAhead} />}

          <div className="flex items-center justify-between gap-3 px-4 md:px-5 pt-3 pb-1 flex-wrap">
            <div className="text-[12.5px] font-semibold" style={{ color: "var(--ink)" }}>
              By product · each SKU&rsquo;s error, in units
            </div>
            <TileControls label="Window" inline>
              <Segmented value={skuWin} options={SKU_WINDOWS} onPick={setSkuWin} />
            </TileControls>
          </div>
          {skuW && (
            <>
              <DataTable sortable={false}>
                <thead>
                  <tr>
                    <Th>SKUs</Th>
                    <Th align="right">Median error</Th>
                    <Th align="right">Middle half</Th>
                    <Th align="right">Worst tenth</Th>
                    <Th>Spread (0 – {p0(scaleMax)})</Th>
                  </tr>
                </thead>
                <tbody>
                  {skuW.sku.groups.map((g) => (
                    <Tr key={g.group}>
                      <Td>
                        <div className="leading-tight">{GROUP_LABEL[g.group] ?? g.group}</div>
                        <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                          {g.skus} SKU{g.skus === 1 ? "" : "s"}
                          {g.salesShare != null ? ` · ${p0(g.salesShare)} of sales` : ""}
                        </div>
                      </Td>
                      <Td align="right">
                        <MetricCell main={p0(g.median)} />
                      </Td>
                      <Td align="right" mono>
                        {g.p25 != null && g.p75 != null ? `${p0(g.p25)} – ${p0(g.p75)}` : "–"}
                      </Td>
                      <Td align="right" mono>
                        {p0(g.p90)}
                      </Td>
                      <Td>
                        <RangeBar p25={g.p25} median={g.median} p75={g.p75} p90={g.p90} max={scaleMax} />
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </DataTable>
              <div className="px-4 md:px-5 pt-2 text-[11px]" style={{ color: "var(--mut2)" }}>
                {skuW.sku.skusSold} SKUs sold in {dm(skuW.start)} – {dm(skuW.end)}.
                {skuW.sku.phantomSkus > 0
                  ? ` ${skuW.sku.phantomSkus} more were forecast to sell (${Math.round(skuW.sku.phantomUnits ?? 0)} units in all) and sold nothing.`
                  : ""}
              </div>
            </>
          )}
        </div>
      )}
    </TileCard>
  )
}
