/**
 * Board-action provider — Sales Deep Dive (`network-pulse`).
 *
 * This is the board's own "What needs you today" computation, lifted out of
 * SalesBoard's render body so the board tile and the cross-board Actions pane
 * read the same items from one place. The exception rules are unchanged: worst
 * store against expectation, worst store against month pace, and the 28-day
 * forward view.
 *
 * The expanded drivers are a decomposition of numbers the board already holds
 * (bills, average bill, discount, margin — yesterday against the store's own
 * 7-day daily average). No new metric is introduced: §6 of the handoff rules
 * that out, and it would put a number on this surface that the board cannot
 * corroborate.
 */
import { inr, pct } from "@/features/boards/components/BoardChrome"
import {
  aggregateWindow,
  daysInMonth,
  forwardForecast28,
  monthName,
  type TradingRow,
  type WindowAgg,
} from "@/features/boards/lib/windows"
import {
  useV3Meta,
  useV3TradingDay,
  useV3ForecastNetwork,
  useV3ForecastStores,
  useV3Targets,
} from "@/features/analytics/api-v3"
import { addDaysISO } from "@/features/analytics/lib/dates"
import { aboveOrBelow, moreOrLess, wholePct } from "@workspace/board-grammar"
import { buildPaceRows } from "@/features/analytics/lib/store-pace"
import { useBrandCopyConditions, useMetricAvailable } from "@/features/boards/capabilities"
import { useActionInsights } from "../ledger-api"
import type { BoardActionItem, ActionDriver } from "../types"
import { applyInsights } from "./with-insights"

const SLUG = "network-pulse"
const TITLE = "Sales Deep Dive"
const TILE = `${SLUG}:needs-you`

/** Signed % with one decimal, or "—". */
function signedPct(v: number | null | undefined): string {
  return v == null ? "—" : pct(v)
}

/**
 * Yesterday against the store's own 7-day daily average, decomposed. Answers
 * "fewer customers, or smaller baskets?" — which is the first question anyone
 * asks of a store that missed, and the reason this panel exists.
 */
export function storeDrivers(
  yAgg: WindowAgg | null,
  w7Agg: WindowAgg | null,
  brand: { noStores: boolean; hasCosts: boolean } = { noStores: false, hasCosts: true },
): ActionDriver[] {
  if (!yAgg || !w7Agg) return []
  const delta = (now: number | null, base: number | null): string =>
    now == null || base == null || !base ? "vs its 7-day average —" : `${pct((now / base - 1) * 100)} vs its 7-day average`
  const pp = (now: number | null, base: number | null): string =>
    now == null || base == null ? "vs its 7-day average —" : `${pct(now - base).replace("%", " points")} vs its 7-day average`

  const rows: ActionDriver[] = [
    {
      label: brand.noStores ? "Orders" : "Bills",
      value: Math.round(yAgg.bills).toLocaleString("en-IN"),
      unit: delta(yAgg.bills, w7Agg.bills),
    },
    {
      label: brand.noStores ? "Average order" : "Average bill",
      value: yAgg.avgBill == null ? "—" : inr(yAgg.avgBill),
      unit: delta(yAgg.avgBill, w7Agg.avgBill),
    },
    {
      label: "Discount",
      value: yAgg.discountPct == null ? "—" : `${yAgg.discountPct.toFixed(1)}%`,
      unit: pp(yAgg.discountPct, w7Agg.discountPct),
    },
  ]
  // Margin needs unit costs: without them cogs is 0 and the margin reads 100%.
  if (brand.hasCosts) {
    rows.push({
      label: "Margin after discount",
      value: yAgg.marginAfterDiscountPct == null ? "—" : `${yAgg.marginAfterDiscountPct.toFixed(1)}%`,
      unit: pp(yAgg.marginAfterDiscountPct, w7Agg.marginAfterDiscountPct),
    })
  }
  return rows
}

export function useNetworkPulseActions(): { items: BoardActionItem[]; isLoading: boolean; isError: boolean; error?: unknown } {
  const meta = useV3Meta()
  const net = useV3TradingDay("network")
  const stores = useV3TradingDay("store")
  const fwdNet = useV3ForecastNetwork("forward")
  const monthFc = useV3ForecastStores("all")
  const targets = useV3Targets()
  // The insight ledger (HANDOFF §17, wired for this board in §20): the
  // server's scan/network-pulse.ts flags the same three items by the same
  // ids, so the background pass investigates the store and this hook shows
  // the RCA-fed why/drivers where the ledger has them. Not part of
  // isLoading — the ledger enhances the list, it never gates it.
  const insights = useActionInsights(SLUG)
  // No "store allocation" for a brand with no stores (capability gating).
  const { noStores } = useBrandCopyConditions()
  // No margin row when the brand has no unit costs (cogs 0 reads as 100%).
  const hasCosts = useMetricAvailable()("v4_trading_day.gross_margin_pct")

  const isLoading = net.isLoading || stores.isLoading
  // Only the two queries every item needs; the forecast/target/meta queries
  // degrade an item, they don't blank the board.
  const isError = net.isError || stores.isError
  const error = net.error ?? stores.error ?? undefined
  const latest = net.data?.latest
  const netRows: TradingRow[] = net.data?.rows ?? []
  const storeRows: TradingRow[] = stores.data?.rows ?? []
  const storeNames = new Map((meta.data?.stores ?? []).map((s) => [s.storeId, s.storeName]))

  const items: BoardActionItem[] = []
  if (!latest) return { items, isLoading, isError, error }
  const withInsights = (list: BoardActionItem[]) => applyInsights(list, insights.data?.rows, { slug: SLUG, title: TITLE })

  const dayOfMonth = Number(latest.slice(8, 10))
  const totalDays = daysInMonth(latest)

  // ── 1. The store furthest below what was expected of it yesterday ─────────
  const ydayStores = storeRows
    .filter((r) => r.date === latest && r.forecastNetSales)
    .map((r) => ({
      storeId: r.storeId,
      name: storeNames.get(r.storeId) ?? r.storeId,
      gap: (r.netSales / (r.forecastNetSales as number) - 1) * 100,
      usual:
        (r as TradingRow & { baselineIndex?: number | null }).baselineIndex != null
          ? (r as TradingRow & { baselineIndex: number }).baselineIndex - 100
          : null,
      sales: r.netSales,
      expected: r.forecastNetSales as number,
    }))
    .sort((a, b) => a.gap - b.gap)

  const worst = ydayStores[0]
  if (worst && worst.gap < -3) {
    const rows = storeRows.filter((r) => r.storeId === worst.storeId)
    const yAgg = aggregateWindow(rows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 })
    const w7Agg = aggregateWindow(rows, {
      key: "w7",
      label: "",
      note: "",
      from: addDaysISO(latest, -7),
      to: addDaysISO(latest, -1),
      days: 7,
    })
    items.push({
      id: `store-vs-expected:${worst.storeId}`,
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: TILE,
      severity: worst.gap <= -8 ? "act_today" : "needs_look",
      impactRupees: Math.max(worst.expected - worst.sales, 0),
      // Plain voice: docs/ACTIONS-RENDERING-GUIDELINES.md §0. The title is
      // mirrored in api-server scan/network-pulse.ts (the ledger join).
      title: `${worst.name} sold ${wholePct(worst.gap)} less than forecast yesterday`,
      body:
        `${inr(worst.sales)} yesterday, against ${inr(worst.expected)} forecast.` +
        (worst.usual != null ? ` That is ${aboveOrBelow(worst.usual)} a normal day of the same weekday for it.` : ""),
      action: noStores
        ? "Check what changed on the site yesterday: traffic, ads, checkout and best sellers out of stock"
        : "Ask the store lead what changed yesterday: stock, staffing or footfall",
      contextLine: `How we measured: yesterday's sales against our forecast for that weekday, not last year · ${inr(worst.expected - worst.sales)} short`,
      why:
        `We compare yesterday with what we forecast for ${worst.name} on that weekday. ` +
        `The numbers below show whether there were fewer ${noStores ? "orders" : "bills"} or smaller ${noStores ? "orders" : "bills"}. ` +
        `Each has a different fix.`,
      drivers: storeDrivers(yAgg, w7Agg, { noStores, hasCosts }),
    })
  }

  // ── 2. The store furthest behind the pace its month target needs ──────────
  const paceRows = buildPaceRows({
    storeRows,
    storeNames,
    targets: targets.data?.rows ?? [],
    forecastStoreRows: monthFc.data?.rows ?? [],
    latest,
  })
  const worstPace = paceRows[0]
  if (worstPace && (worstPace.vsPace ?? 0) < -3) {
    items.push({
      id: `store-vs-pace:${worstPace.storeId}`,
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: TILE,
      severity: (worstPace.vsPace ?? 0) <= -8 ? "act_today" : "needs_look",
      impactRupees: Math.max(worstPace.shouldBe - worstPace.mtd, 0),
      title: `${worstPace.name} is behind its ${monthName(latest)} target`,
      body:
        `${inr(worstPace.mtd)} so far against a ${inr(worstPace.target)} target, with ${dayOfMonth} of ${totalDays} days gone. ` +
        `It should be at ${inr(worstPace.shouldBe)} by now, so it needs ${inr(worstPace.needPerDay)} a day to catch up` +
        (worstPace.stretch != null && worstPace.stretch > 0 ? `: ${wholePct(worstPace.stretch)} more a day than in its last 7 days` : "") +
        ".",
      action: "Agree a daily sales number with this store lead at the weekly review",
      contextLine: `How we measured: "should be by now" follows the forecast for the month, not an even split · ${dayOfMonth} of ${totalDays} days gone`,
      why:
        `"Should be by now" is the month target times the share of the month's sales we forecast by today. ` +
        `Festivals mean a month does not sell evenly, so an even split (${dayOfMonth} of ${totalDays} days) would judge the wrong stores.`,
      drivers: [
        { label: "Month to date", value: inr(worstPace.mtd), unit: "actual" },
        { label: "Should be by now", value: inr(worstPace.shouldBe), unit: signedPct(worstPace.vsPace) },
        { label: "Needed per day", value: inr(worstPace.needPerDay), unit: "to land the target" },
        {
          label: "Its last 7 days",
          value: worstPace.w7Agg == null ? "—" : inr(worstPace.w7Agg.sales),
          unit: worstPace.stretch == null ? "a day" : `a day · needs ${pct(worstPace.stretch)} more`,
        },
      ],
    })
  }

  // ── 3. What the next 28 days look like ────────────────────────────────────
  // The 28 days after `latest`, never the whole forward horizon (a brand
  // forecast runs to month end) — the same helper the server scan reads.
  const fwd28 = forwardForecast28(fwdNet.data?.rows ?? [], latest)
  const prev28 = aggregateWindow(netRows, {
    key: "p28",
    label: "",
    note: "",
    from: addDaysISO(latest, -27),
    to: latest,
    days: 1,
  })
  if (fwd28 && prev28) {
    const vs = (fwd28 / prev28.totalSales - 1) * 100
    items.push({
      id: "forward-28",
      boardSlug: SLUG,
      boardTitle: TITLE,
      sourceTileKey: TILE,
      severity: "worth_knowing",
      impactRupees: Math.abs(fwd28 - prev28.totalSales),
      title: `Sales over the next 28 days should be about ${inr(fwd28)}`,
      body:
        `That is ${moreOrLess(vs)} the last 28 days (${inr(prev28.totalSales)}). ` +
        `The forecast follows this year's festival dates, not last year's.`,
      action: noStores
        ? "Check stock and range for the coming occasion"
        : "Check stock, range and store allocation for the coming occasion",
      contextLine: `How we measured: our sales forecast for the next 28 days, against actual sales in the last 28 days · ${noStores ? "all sales" : "all stores"}`,
      drivers: [
        { label: "Next 28 days", value: inr(fwd28), unit: "forecast" },
        { label: "Last 28 days", value: inr(prev28.totalSales), unit: "actual" },
        { label: "Difference", value: inr(fwd28 - prev28.totalSales), unit: pct(vs) },
      ],
    })
  }

  return { items: withInsights(items), isLoading, isError, error }
}
