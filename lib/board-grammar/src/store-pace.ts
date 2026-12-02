/**
 * Per-store month pace — ONE formula, computed wherever it is needed.
 *
 * Calendar-weighted, never linear: the month is not sold evenly (festival
 * calendar), so "should be by now" is target × the share of the month the
 * FORECAST expects to have landed by the latest day.
 *
 * Moved here from artifacts/web/src/features/analytics/lib/store-pace.ts
 * (now a re-export shim) so the api-server's server-side flagging scan for
 * the Sales Deep Dive board (features/actions/scan/network-pulse.ts) ranks
 * the same store, on the same numbers, as the board's own tile does in the
 * browser. Two copies of this arithmetic would agree today and drift next
 * month — the failure the one-model rule exists to prevent.
 *
 * Dependency-free on purpose, like the rest of this package: no React, no
 * fetch, no DOM. The forecast/target row shapes are structural so neither
 * side has to import the other's API types.
 */
import { aggregateWindow, daysInMonth, type TradingRow, type WindowAgg } from "./index"

/** `addDaysISO("2026-08-25", -7)` → `"2026-08-18"`. Local-time, calendar-safe. */
export function addDaysISO(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number)
  const x = new Date(y, m - 1, day + n)
  const p = (v: number) => String(v).padStart(2, "0")
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}

/** The fields of a /forecast/stores row the pace needs. */
export interface PaceForecastRow {
  date: string
  forecastNetSales: number
  storeId?: string
}

/** The fields of a /targets row the pace needs. */
export interface PaceTargetRow {
  storeId: string
  month: string
  target: number
}

export interface PaceRow {
  storeId: string
  name: string
  /** Month to date, actual. */
  mtd: number
  target: number
  /** Where the month should stand today on the forecast's own calendar shape. */
  shouldBe: number
  /** % above/below that shape. Null when there is no shape to compare against. */
  vsPace: number | null
  /** Rupees a day still needed to land the month's target. */
  needPerDay: number
  /** % that daily number sits above the store's 7-day run rate. */
  stretch: number | null
  /** Yesterday alone, and the last-7-day daily average — the lead columns. */
  yAgg: WindowAgg | null
  w7Agg: WindowAgg | null
}

export interface PaceInput {
  storeRows: TradingRow[]
  storeNames: Map<string, string>
  /** All target rows; filtered to the latest day's month here. */
  targets: PaceTargetRow[]
  /** All store forecast rows; filtered to the latest day's month here. */
  forecastStoreRows: PaceForecastRow[]
  /** The data's latest day — never the clock. */
  latest: string | undefined
}

/** Worst pace first, so `[0]` is the store furthest behind. */
export function buildPaceRows({
  storeRows,
  storeNames,
  targets,
  forecastStoreRows,
  latest,
}: PaceInput): PaceRow[] {
  if (!latest) return []

  const m0 = `${latest.slice(0, 7)}-01`
  const monthKey = latest.slice(0, 7)
  const dayOfMonth = Number(latest.slice(8, 10))
  const totalDays = daysInMonth(latest)
  const daysLeft = Math.max(totalDays - dayOfMonth, 1)

  const monthTargets = targets.filter((t) => t.month === monthKey)
  const fcRows = forecastStoreRows.filter((r) => r.date >= m0 && r.date.slice(0, 7) === monthKey)

  // Share of the month's forecast that has already landed, per store. Clamped
  // so a store with a lopsided forecast cannot divide by ~0 and report an
  // absurd pace on day one.
  const calShare = new Map<string, number>()
  if (fcRows.length) {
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

  return monthTargets
    .map((t): PaceRow => {
      const rows = storeRows.filter((r) => r.storeId === t.storeId)
      const mtd = rows
        .filter((r) => r.date >= m0 && r.date <= latest)
        .reduce((a, r) => a + r.netSales, 0)
      const run7 =
        rows
          .filter((r) => r.date > addDaysISO(latest, -7) && r.date <= latest)
          .reduce((a, r) => a + r.netSales, 0) / 7
      const share = calShare.get(t.storeId) ?? linShare
      const shouldBe = t.target * share
      const vsPace = shouldBe ? (mtd / shouldBe - 1) * 100 : null
      const needPerDay = (t.target - mtd) / daysLeft
      const stretch = run7 > 0 ? (needPerDay / run7 - 1) * 100 : null
      return {
        storeId: t.storeId,
        name: storeNames.get(t.storeId) ?? t.storeId,
        mtd,
        target: t.target,
        shouldBe,
        vsPace,
        needPerDay,
        stretch,
        yAgg: aggregateWindow(rows, { key: "y", label: "", note: "", from: latest, to: latest, days: 1 }),
        w7Agg: aggregateWindow(rows, {
          key: "w7",
          label: "",
          note: "",
          from: addDaysISO(latest, -6),
          to: latest,
          days: 7,
        }),
      }
    })
    .sort((a, b) => (a.vsPace ?? 0) - (b.vsPace ?? 0))
}

/** Month framing shared by the pace tile and the stat band. */
export function monthFraming(latest: string | undefined) {
  if (!latest) return { m0: null, monthKey: undefined, dayOfMonth: 0, totalDays: 0, daysLeft: 1 }
  const totalDays = daysInMonth(latest)
  const dayOfMonth = Number(latest.slice(8, 10))
  return {
    m0: `${latest.slice(0, 7)}-01`,
    monthKey: latest.slice(0, 7),
    dayOfMonth,
    totalDays,
    daysLeft: Math.max(totalDays - dayOfMonth, 1),
  }
}
