/**
 * v3 universe API client — the Sales Board's data source.
 *
 * Every number on the Sales Board comes through these hooks and nowhere else:
 * the v3 dataset does NOT reconcile with the flat-CSV universe behind
 * /api/network etc. (see .agents/specs/sales-board-data.md), so mixing hooks
 * from ./api.ts into a v3 surface produces comparisons that mean nothing.
 */
import { DEMO_NOW_HOUR, demoPath, isDemoMode } from "@/lib/demo-mode"
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import type { TradingRow, WindowDef } from "@/features/boards/lib/windows"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/**
 * A non-2xx from /api/v3. `message` is what a tile renders verbatim
 * (BoardChrome TileError), so it is plain language whenever the server sent
 * a `detail` — the materialization proxy's 503 "Versioned data snapshot is
 * temporarily unavailable" carries one — and the raw `<status> <path> — <body>`
 * line otherwise (TileError keys its data-service-down copy off a leading
 * "502", so that shape is preserved).
 */
export class V3RequestError extends Error {
  readonly status: number
  readonly path: string
  /** The server's plain-language explanation, when it sent one. */
  readonly detail: string | null

  constructor(status: number, path: string, body: string) {
    const detail = V3RequestError.detailFrom(body)
    super(detail ?? `${status} ${path}${body ? ` — ${body.slice(0, 160)}` : ""}`)
    this.name = "V3RequestError"
    this.status = status
    this.path = path
    this.detail = detail
  }

  private static detailFrom(body: string): string | null {
    if (!body) return null
    try {
      const parsed = JSON.parse(body) as { detail?: unknown }
      return typeof parsed.detail === "string" && parsed.detail.trim() ? parsed.detail : null
    } catch {
      return null
    }
  }
}

async function getJson<T>(path: string): Promise<T> {
  // The public demo reads frozen fixtures instead of the live read-through (lib/demo-mode.ts).
  const r = await fetch(`${BASE}${demoPath(path)}`, { credentials: "include" })
  if (!r.ok) {
    const body = await r.text().catch(() => "")
    throw new V3RequestError(r.status, path, body)
  }
  return r.json() as Promise<T>
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  if (isDemoMode()) throw new V3RequestError(405, path, JSON.stringify({ detail: "The demo is read-only." }))
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!r.ok) {
    const responseBody = await r.text().catch(() => "")
    throw new V3RequestError(r.status, path, responseBody)
  }
  return r.json() as Promise<T>
}

export interface V3Store {
  storeId: string
  storeName: string
  zone: string
  storeFormat: string
  sqft: number
  storeType: string
}

export interface V3Meta {
  latest: string
  dateRange: { from: string; to: string }
  forwardWindow: { from: string; to: string }
  stores: V3Store[]
}

/**
 * How far a brand's data reaches (d2c brand contract §1 "freshness"): the
 * sales are complete up to `dataThrough`; anything after it is not synced yet.
 * Null / absent in legacy mode — nothing changes there.
 */
export interface V3Freshness {
  dataThrough: string
  lastDay: string | null
  lastSyncAt: string | null
  timezone: string
  /** Set when the clock has passed dataThrough: there IS time the board cannot show yet. */
  notSyncedFrom: string | null
  /** d2c live slice: today's part day is on the board up to (not incl.) this whole hour. */
  liveThrough?: string | null
}

export interface V3SnapshotStatus {
  board: string
  currentDataVersion: string
  currentBusinessDate: string | null
  lastRefreshedAt: string | null
  endpoints: Array<{
    canonicalKey: string
    dataVersion: string | null
    businessDate: string | null
    computedAt: string | null
    freshnessClass: string | null
    isStale: boolean
    isComputing: boolean
  }>
  summary: {
    total: number
    current: number
    stale: number
    missing: number
    computing: number
  }
  /** Business date the served data is as of (P1, additive). */
  dataAsOf: string | null
  /** Brand freshness (additive, d2c contract §1); null/absent in legacy mode. */
  freshness?: V3Freshness | null
  /**
   * Board-generation completeness status (P1, additive).
   * Optional while a web deployment can temporarily be ahead of its API
   * deployment; older snapshot-status responses legitimately omit it.
   */
  generation?: {
    latestComplete: { dataVersion: string; windowKey: string; completedAt: string | null } | null
    building: { windowKey: string; startedAt: string; missing: number; total: number } | null
    lastFailure: { windowKey: string; error: string | null; at: string | null } | null
  }
  /**
   * Refresh-schedule status (P1, additive).
   * Optional for the same rolling-deployment compatibility window as
   * generation above.
   */
  schedule?: {
    cadence: "daily" | "hourly"
    nextDueAt: string
    lastWindow: { windowKey: string; outcome: string | null; satisfiedAt: string | null } | null
    /** Most recent data-arrival-triggered refresh, independent of the calendar cadence (F3, additive). */
    lastVersionRefresh: { dataVersion: string; outcome: string | null; satisfiedAt: string | null } | null
  }
}

export function useV3SnapshotStatus(board: string) {
  return useQuery<V3SnapshotStatus>({
    queryKey: ["v3", "snapshot-status", board],
    queryFn: () => getJson(`/api/v3/snapshot-status?board=${encodeURIComponent(board)}`),
    refetchInterval: (query) => {
      const summary = query.state.data?.summary
      return summary && (summary.computing > 0 || summary.missing > 0) ? 3_000 : 30_000
    },
  })
}

export interface V3SnapshotRefresh {
  board: string
  currentDataVersion: string
  currentBusinessDate: string | null
  queued: number
  totalViews: number
  alreadyCurrent: boolean
}

export function useRefreshV3Snapshots(board: string) {
  const queryClient = useQueryClient()
  return useMutation<V3SnapshotRefresh, Error>({
    mutationFn: () => postJson("/api/v3/snapshot-refresh", { board }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["v3"] })
    },
  })
}

export interface V3TradingResponse {
  latest: string
  grain: "network" | "channel" | "store"
  rows: (TradingRow & {
    grain: string
    atv: number | null
    upt: number | null
    grossMarginPct: number | null
    baselineIndex: number | null
    salesIndex: number | null
  })[]
}

export interface V3ForecastRow {
  date: string
  horizon: "backtest" | "forward"
  forecastUnits: number
  forecastNetSales: number
  lower80Units: number
  upper80Units: number
  /** The 80% band in net sales (engine 3.1.0, 4-Oct-2026); absent on older folders. */
  lower80NetSales?: number | null
  upper80NetSales?: number | null
  /** Orders with their own 80% band, and the AOV forecast (network) — 4-Oct-2026; absent without order data. */
  forecastOrders?: number | null
  lower80Orders?: number | null
  upper80Orders?: number | null
  forecastAov?: number | null
  storeId?: string
}

export interface V3TargetRow {
  storeId: string
  month: string
  target: number
}

export function useV3Meta() {
  return useQuery<V3Meta>(v3MetaQueryOptions())
}

/** The meta query's options — for a hook that must also run outside a
 *  QueryClientProvider (a pulse card rendered on its own). */
export function v3MetaQueryOptions() {
  return { queryKey: ["v3", "meta"], queryFn: () => getJson<V3Meta>("/api/v3/meta") }
}

export function useV3TradingDay(grain: "network" | "channel" | "store", days?: number, enabled = true) {
  const qs = days ? `?grain=${grain}&days=${days}` : `?grain=${grain}`
  return useQuery<V3TradingResponse>({
    queryKey: ["v3", "trading-day", grain, days ?? "all"],
    queryFn: () => getJson(`/api/v3/trading/day${qs}`),
    enabled,
  })
}

export function useV3ForecastNetwork(horizon: "forward" | "backtest" | "all" = "forward") {
  return useQuery<{ horizon: string; rows: V3ForecastRow[] }>({
    queryKey: ["v3", "forecast-network", horizon],
    queryFn: () => getJson(`/api/v3/forecast/network?horizon=${horizon}`),
  })
}

export function useV3ForecastStores(horizon: "forward" | "backtest" | "all" = "forward") {
  return useQuery<{ horizon: string; rows: V3ForecastRow[] }>({
    queryKey: ["v3", "forecast-stores", horizon],
    queryFn: () => getJson(`/api/v3/forecast/stores?horizon=${horizon}`),
  })
}

/** Scores of one forecast over a window (metrics/forecast_accuracy.py `scores`). */
export interface V3ForecastScores {
  days: number
  actual: number | null
  forecast: number | null
  wape: number | null
  mape: number | null
  mdape: number | null
  zeroDaysExcluded: number
  bias: number | null
  /** Days inside the 80% band, in the same measure as the error (net sales; orders for `orders`). */
  band: number | null
  naiveWape: number | null
}

/** One window of /forecast/accuracy — network scores (net sales), orders (in orders) and SKU groups (units). */
export interface V3ForecastAccuracyWindow {
  days: number
  start: string
  end: string
  network: V3ForecastScores
  /** The orders forecast scored in orders (4-Oct-2026); null/absent without an orders forecast. */
  orders?: V3ForecastScores | null
  sku: {
    skusSold: number
    phantomSkus: number
    phantomUnits: number | null
    minSaleDaysBottom: number
    groups: Array<{
      group: "top10" | "bottom10" | "rest"
      skus: number
      mean: number | null
      p25: number | null
      median: number | null
      p75: number | null
      p90: number | null
      pooledWape: number | null
      bias: number | null
      salesShare: number | null
    }>
  }
}

/** Network accuracy of the forecast made N days before each day (metrics/forecast_accuracy.py). */
export interface V3ForecastHorizonRow {
  daysAhead: number
  /** Days scored (target days in the window with a forecast made N days before). */
  days: number
  wape: number | null
  bias: number | null
  band: number | null
  naiveWape: number | null
}

export interface V3ForecastByDaysAhead {
  start: string
  end: string
  /** The forecast replayed at every lead time from the days before each origin. */
  backtest: V3ForecastHorizonRow[]
  /** The forecasts actually published (stored vintages), scored as their days arrive. */
  live: V3ForecastHorizonRow[]
  /** The orders forecast, in orders, at the same lead times (absent without an orders forecast). */
  ordersBacktest?: V3ForecastHorizonRow[]
  ordersLive?: V3ForecastHorizonRow[]
  vintages: number
  firstOrigin: string | null
  lastOrigin: string | null
}

export interface V3ForecastAccuracy {
  method: string | null
  methodLabel: string | null
  horizonNote: string | null
  anchor: string | null
  backtestFrom: string | null
  windows: V3ForecastAccuracyWindow[]
  /** Null on a folder built before 4-Oct-2026 (no forecast_network_horizon). */
  byDaysAhead?: V3ForecastByDaysAhead | null
}

/** How accurate the forecast has been — last 7 and 30 days (metrics/forecast_accuracy.py). */
export function useV3ForecastAccuracy(enabled = true) {
  return useQuery<V3ForecastAccuracy>({
    queryKey: ["v3", "forecast-accuracy"],
    queryFn: () => getJson(`/api/v3/forecast/accuracy`),
    enabled,
  })
}

/** One month of the monthly forecast (metrics/forecast_month.py). */
export interface V3ForecastMonthRow {
  month: string
  kind: "actual" | "partial" | "forecast"
  monthsAhead: number
  daysInMonth: number
  daysActual: number
  actual: number | null
  forecast: number | null
  /** Actual to date + forecast for the rest. */
  expected: number | null
  lower: number | null
  upper: number | null
  lastYear: number | null
  /** Days of last year's month the data covers, and whether that is less than the month. */
  lastYearDays?: number
  lastYearPartial?: boolean
  /** False when the published occasion calendar stops before the month ends. */
  calendarCovered: boolean
  /** Expected orders (actual + forecast) and their 80% range; null without an orders forecast. */
  expectedOrders?: number | null
  lowerOrders?: number | null
  upperOrders?: number | null
}

export interface V3ForecastMonthTotal {
  expected: number | null
  actual: number | null
  forecast: number | null
  lower: number | null
  upper: number | null
  months: number
}

export interface V3ForecastMonthly {
  origin: string
  method: string
  year: string | null
  /** Under a year of material sales: no month-of-year effects, wide floor bands. */
  shortHistory: boolean | null
  /** First month whose forecast runs past the published occasion calendar. */
  calendarFrom: string | null
  series: Array<{
    series: "network" | "stores" | "web"
    rows: V3ForecastMonthRow[]
    year: V3ForecastMonthTotal
    next12: V3ForecastMonthTotal
    materialMonths: number
  }>
  backtest: Array<{
    monthsAhead: number
    origins: number
    wape: number | null
    bias: number | null
    runRateWape: number | null
    band: number | null
  }>
}

/** The current year by month and the next 12 months (GET /forecast/monthly). */
export function useV3ForecastMonthly(enabled = true) {
  return useQuery<V3ForecastMonthly>({
    queryKey: ["v3", "forecast-monthly"],
    queryFn: () => getJson(`/api/v3/forecast/monthly`),
    enabled,
  })
}

export interface V3CategoryRow {
  date: string
  category: string
  /** "stores" (retail) or "web" (website) — the v3.1 channel split. */
  channel: "stores" | "web"
  netSales: number
  grossSales: number
  discount: number
  cogs: number
  units: number
}

export interface V3TopProductRow {
  skuId: string
  name: string
  category: string
  netSales: number
  units: number
  sharePct: number
}

export interface V3HourRow {
  date?: string
  hour: number
  storeId: string
  netSales: number
  bills: number
  units: number
}

export interface V3SegmentRow {
  seg: "First-time" | "Regular" | "Returning"
  sales: number
  customers: number
  spendEach: number | null
  salesMixPct: number | null
  customerMixPct: number | null
}

export interface V3SegmentsResponse {
  from: string
  to: string
  segments: V3SegmentRow[]
  all: { sales: number; customers: number; spendEach: number | null }
}

export function useV3Categories(days?: number) {
  const qs = days ? `?days=${days}` : ""
  return useQuery<{ latest: string; rows: V3CategoryRow[] }>({
    queryKey: ["v3", "categories", days ?? "all"],
    queryFn: () => getJson(`/api/v3/sales/categories${qs}`),
  })
}

export interface V3ProdMoverDaily {
  date: string
  skuId: string
  netSales: number
  units: number
}
export interface V3ProdMoverItem {
  skuId: string
  name: string
  category: string
  image?: string | null
  dropPct?: number
  /** Net sales in the window before the ranking window (`prior`) — what a faller fell from. */
  priorSales?: number
}
export interface V3ProdMovers {
  latest: string
  rankDays: number
  channel: "all" | "stores" | "web"
  /** The window the lists are ranked against (absent on older payloads). */
  prior?: { from: string; to: string }
  sellers: V3ProdMoverItem[]
  fallers: V3ProdMoverItem[]
  daily: V3ProdMoverDaily[]
}
export function useV3ProductMovers(channel: "all" | "stores" | "web", rankDays: number, limit = 8) {
  return useQuery<V3ProdMovers>({
    queryKey: ["v3", "product-movers", channel, rankDays, limit],
    queryFn: () => getJson(`/api/v3/products/movers?channel=${channel}&rankDays=${rankDays}&limit=${limit}`),
  })
}

export function useV3TopProducts(days = 7, limit = 10) {
  return useQuery<{ latest: string; windowDays: number; from: string; to: string; rows: V3TopProductRow[] }>({
    queryKey: ["v3", "top-products", days, limit],
    queryFn: () => getJson(`/api/v3/products/top?days=${days}&limit=${limit}`),
  })
}

export function useV3TradingHour(params?: { date?: string; days?: number; grain?: "network" | "channel" | "store" }) {
  const qs = new URLSearchParams()
  if (params?.date) qs.set("date", params.date)
  if (params?.days) qs.set("days", String(params.days))
  if (params?.grain) qs.set("grain", params.grain)
  const s = qs.toString()
  return useQuery<{ date: string; grain: string; rows: V3HourRow[] }>({
    queryKey: ["v3", "trading-hour", s || "latest"],
    queryFn: () => getJson(`/api/v3/trading/hour${s ? `?${s}` : ""}`),
  })
}

/**
 * One segments query per grammar window. Distinct-customer windows can never
 * be assembled client-side from daily rows, so each window is its own
 * server-side computation.
 */
export function useV3CustomerWindows(windows: WindowDef[]) {
  return useQueries({
    queries: windows.map((w) => ({
      queryKey: ["v3", "customer-segments", w.from, w.to],
      queryFn: () => getJson<V3SegmentsResponse>(`/api/v3/customers/segments?from=${w.from}&to=${w.to}`),
    })),
  })
}

export interface V3HourPoint {
  hour: number
  /** null for hours that haven't happened yet (>= nowHour), or are not synced yet. */
  actual: number | null
  /** Brand freshness only: the hour has happened but is after the data's dataThrough. */
  unsynced?: boolean
  expected: number
  lo: number
  hi: number
  avg7: number
}

export interface V3ChannelToday {
  plan: number
  hours: V3HourPoint[]
  soldSoFar: number
  expectedByNow: number
  /** Same hours yesterday, cut at the same clock — the live band's baseline. */
  yesterdaySoFar: number
  index: number | null
  projectedClose: number | null
}

export interface V3StoreNow {
  storeId: string
  storeName: string
  storeType: string
  soldSoFar: number
  expectedByNow: number
  index: number | null
  plan: number
  projectedClose: number | null
  gapAtClose: number | null
}

export interface V3HourlyToday {
  date: string
  /** The hour comparisons are struck at; 24 when `date` is a whole synced day (brand freshness). */
  nowHour: number
  /** Brand freshness only (absent in legacy mode). */
  asOf?: { dataThrough: string; lastDay: string | null; lastSyncAt: string | null; timezone: string }
  dayComplete?: boolean
  requestedHour?: number
  notSyncedFrom?: string | null
  /** d2c live slice: `date` is today's part day, provisional, synced up to `through`. */
  live?: { day: string; through: string }
  hours: number[]
  /** `all` always; `stores` / `web` only when they have member stores (an
   *  online-only brand has no `stores`); a brand with several online stores
   *  also carries one channel per online store, keyed by its store id. */
  channels: { all: V3ChannelToday } & Partial<Record<string, V3ChannelToday>>
  stores: V3StoreNow[]
}

export function useV3HourlyToday(nowHour = 16) {
  // The demo's clock is pinned to 16:00 so every visitor reads the same recorded afternoon.
  if (isDemoMode()) nowHour = DEMO_NOW_HOUR
  return useQuery<V3HourlyToday>({
    queryKey: ["v3", "hourly-today", nowHour],
    queryFn: () => getJson(`/api/v3/hourly/today?nowHour=${nowHour}`),
  })
}

export interface V3ProductStatus {
  date: string
  nowHour: number
  daySharePct: number
  missedNowTotal: number
  missedDayTotal: number
  linesAtZero: number
  storeSkuPairs: number
  outs: { skuId: string; name: string; category: string; image?: string | null; missedNow: number; missedDay: number; stores: number }[]
  movers: { skuId: string; name: string; category: string; image?: string | null; sales: number; units: number }[]
}

export function useV3ProductStatus(storeId?: string, nowHour = 16) {
  if (isDemoMode()) nowHour = DEMO_NOW_HOUR
  const qs = new URLSearchParams({ nowHour: String(nowHour) })
  if (storeId) qs.set("store_id", storeId)
  return useQuery<V3ProductStatus>({
    queryKey: ["v3", "product-status", storeId ?? "network", nowHour],
    queryFn: () => getJson(`/api/v3/products/status?${qs}`),
  })
}

export function useV3Targets(month?: string) {
  return useQuery<{ rows: V3TargetRow[] }>({
    queryKey: ["v3", "targets", month ?? "all"],
    queryFn: () => getJson(`/api/v3/targets${month ? `?month=${month}` : ""}`),
  })
}

// ── Inventory & Cash ─────────────────────────────────────────────────────────
// Same universe, same THE TWO-UNIVERSE RULE. All nine cards read only these.

export interface V3InventoryStatBand {
  date: string
  capitalInStock: { value: number; daysCover: number | null; targetBand: [number, number] }
  frozenCapital: { value: number; perishable: number; evergreen: number; pctOfStock: number | null; target: number }
  stockAge: {
    avgDays: number | null; evergreenAvgDays: number | null; perishableAvgDays: number | null
    evergreenTargetDays: number; perishableTargetDays: number
  }
  stockoutsOnSellers: { count: number; riskPerDay: number }
  freeableByTransfer: { value: number; moves: number }
}

export function useV3InventoryStatBand() {
  return useQuery<V3InventoryStatBand>({
    queryKey: ["v3", "inventory", "stat-band"],
    queryFn: () => getJson("/api/v3/inventory/stat-band"),
  })
}

export interface V3InventorySummaryItem {
  kind: "stockout" | "transfer" | "dead-stock" | "return-exposure"
  headline: string
  line: string
  action: string
  impactInr: number
}

/** `enabled: false` = never called — a brand whose data cannot feed Inventory & Cash (capability gating). */
export function useV3InventorySummary(limit = 6, enabled = true) {
  return useQuery<{ date: string; items: V3InventorySummaryItem[]; empty: boolean; gaps: string[] }>({
    queryKey: ["v3", "inventory", "summary", limit],
    queryFn: () => getJson(`/api/v3/inventory/summary?limit=${limit}`),
    enabled,
  })
}

export interface V3InventoryScorecardRow {
  label: string
  from: string
  to: string
  stockoutRatePct: number | null
  frozenCapitalPct: number | null
  agedPct: number | null
  daysCover: number | null
  gmroi: number | null
  turns: number | null
  avgStockAgeDays: number | null
}

export function useV3InventoryScorecard() {
  return useQuery<{
    date: string
    weeks: V3InventoryScorecardRow[]
    months: V3InventoryScorecardRow[]
    targets: {
      stockoutRatePct: number; frozenCapitalPct: number; agedPct: number
      daysCover: [number, number]; gmroi: number; avgStockAgeDays: number
    }
    gaps: string[]
  }>({
    queryKey: ["v3", "inventory", "scorecard"],
    queryFn: () => getJson("/api/v3/inventory/scorecard"),
  })
}

export interface V3InventoryStockoutRow {
  skuId: string
  name: string
  category: string
  image?: string | null
  storeId: string
  storeName: string
  onHand: number
  vel7: number
  vel15: number
  cover15: number | null
  riskPerDayInr: number
  move: "Transfer" | "Refill"
  supplierLeadDays: number | null
}

export function useV3InventoryStockouts(section: "out" | "thin" | "all" = "all") {
  return useQuery<{
    date: string
    out?: V3InventoryStockoutRow[]
    thin?: V3InventoryStockoutRow[]
    outTotalRiskPerDayInr: number
    outCount: number
    thinCount: number
  }>({
    queryKey: ["v3", "inventory", "stockouts", section],
    queryFn: () => getJson(`/api/v3/inventory/stockouts?section=${section}`),
  })
}

export interface V3TransferRow {
  skuId: string
  name: string
  category: string
  image?: string | null
  fromStoreId: string
  fromStoreName: string
  toStoreId: string
  toStoreName: string
  units: number
  srcCoverBefore: number | null
  srcCoverAfter: number | null
  dstCoverBefore: number | null
  dstCoverAfter: number | null
  dstVel15: number
  valueReleasedInr: number
}

export function useV3InventoryTransfers(page = 1, pageSize = 50) {
  return useQuery<{ date: string; page: number; pageSize: number; total: number; totalValueReleasedInr: number; rows: V3TransferRow[] }>({
    queryKey: ["v3", "inventory", "transfers", page, pageSize],
    queryFn: () => getJson(`/api/v3/inventory/transfers?page=${page}&page_size=${pageSize}`),
  })
}

export interface V3CoverRow {
  skuId: string
  name: string
  category: string
  image?: string | null
  onHand: number
  invValue: number
  vel7: number
  vel30: number
  cover: number | null
  target: number
  gap: number
  band: "short" | "healthy" | "surplus" | "aged"
  recommendation: "buy" | "reduce" | "clear" | "hold"
}

export function useV3InventoryCover(storeId?: string) {
  const qs = storeId ? `?store_id=${storeId}` : ""
  return useQuery<{
    date: string
    bandCounts: Record<string, number>
    rows: V3CoverRow[]
    storeDrill?: { storeId: string; storeName: string; rows: (V3CoverRow & { storeId: string })[] }
  }>({
    queryKey: ["v3", "inventory", "cover", storeId ?? "network"],
    queryFn: () => getJson(`/api/v3/inventory/cover${qs}`),
  })
}

export interface V3DeadStockRow {
  skuId: string
  name: string
  category: string
  image?: string | null
  storeId: string
  storeName: string
  daysOnShelf: number
  onHand: number
  invValue: number
  storeVel30: number
  networkVel30: number
  isPerishable: boolean
}

export function useV3InventoryDeadStock(storeId?: string) {
  const qs = storeId ? `?store_id=${storeId}` : ""
  return useQuery<{
    date: string
    storeDead: { rows: V3DeadStockRow[]; value: number }
    networkDead: { rows: V3DeadStockRow[]; value: number }
  }>({
    queryKey: ["v3", "inventory", "dead-stock", storeId ?? "network"],
    queryFn: () => getJson(`/api/v3/inventory/dead-stock${qs}`),
  })
}

export interface V3ReturnExposureRow {
  skuId: string
  name: string
  category: string
  image?: string | null
  isPerishable: boolean
  returnedQty: number
  returnEvents: number
  returnRatePct: number | null
  refundValueInr: number
  restockQty: number
  restockRatePct: number
  restockValueInr: number
  onHandQty: number
  onHandValueInr: number
  exposureInr: number
  stuck: boolean
}

export function useV3InventoryReturnExposure() {
  return useQuery<{
    windowDays: number
    rows: V3ReturnExposureRow[]
    total: number
    totalExposureInr: number
    gaps: string[]
  }>({
    queryKey: ["v3", "inventory", "return-exposure"],
    queryFn: () => getJson("/api/v3/inventory/return-exposure"),
  })
}

export interface V3IndexRow {
  category: string
  invSharePct: number
  salesSharePct: number
  index: number | null
  verdict: "over-stocked" | "under-stocked" | "in line"
  daysCover: number | null
}

export function useV3InventoryIndex(salesWindow: 7 | 15 | 30 = 7) {
  return useQuery<{ date: string; salesWindowDays: number; bandPct: number; rows: V3IndexRow[] }>({
    queryKey: ["v3", "inventory", "index", salesWindow],
    queryFn: () => getJson(`/api/v3/inventory/index?salesWindow=${salesWindow}`),
  })
}

export interface V3AgeingGmroiMonth {
  month: string
  running: boolean
  inventoryInr: number
  daysCover: number | null
  agedPct: number | null
  agedValueInr: number
  agedStillSellingInr: number
  turns: number | null
  gmroi: number | null
}

export interface V3AgeingCategoryRow {
  category: string
  inventoryInr: number
  turns: number | null
  gmroi: number | null
  daysCover: number | null
  agedPct: number | null
}

export function useV3InventoryAgeingGmroi(category?: string) {
  const qs = category ? `?category=${encodeURIComponent(category)}` : ""
  return useQuery<{
    date: string
    category: string | null
    months: V3AgeingGmroiMonth[]
    categoriesByMonth: Record<string, V3AgeingCategoryRow[]>
    targets: { daysCover: [number, number]; agedPct: number; gmroi: number; turns: number }
  }>({
    queryKey: ["v3", "inventory", "ageing-gmroi", category ?? "all"],
    queryFn: () => getJson(`/api/v3/inventory/ageing-gmroi${qs}`),
  })
}

// ── Product Catalogue board ────────────────────────────────────────────────────

export interface V3PulseRow {
  label: string
  note: string
  perDay: boolean
  /** A single-day window — the only kind a per-day target can judge. */
  isDay: boolean
  isWeekend: boolean
  sales: number
  days: number
  active: number
  ranged: number
  pctSold: number | null
  n80: number
  newSkuShare: number
  expected: number
  vs: number | null
}

/** Board targets for the catalogue metrics — the same numbers the Catalogue-health
 * pulse card judges against, shipped with the data so no renderer hardcodes one. */
export interface V3CatalogTargets {
  pctSoldWeekday: number
  pctSoldWeekend: number
  skusTo80: number
  newSkuShare: [number, number]
}

export interface V3ProductCatalog {
  latest: string
  isWeekend: boolean
  /** Null for a brand: it has no catalogue targets of its own, and no verdict colour is drawn. */
  targets: V3CatalogTargets | null
  statBand: {
    sales: { value: number; vs: number | null; retail: number; web: number }
    pctSold: { value: number | null; active: number; ranged: number }
    skusTo80: { value: number }
    newSkuShare: { value: number; newestAgeDays: number }
  }
  pulse: Record<"all" | "physical" | "online", { daily: V3PulseRow[]; aggregates: V3PulseRow[] }>
}

export function useV3ProductCatalog() {
  return useQuery<V3ProductCatalog>({
    queryKey: ["v3", "product", "catalog"],
    queryFn: () => getJson("/api/v3/product/catalog"),
  })
}

export interface V3TopSellerRow {
  rank: number
  name: string
  cat: string
  /** The SKU's picture (dim_sku.image_path); null when there is none. */
  image?: string | null
  unitsYest: number
  pctUnits: number
  u7: number
  u30: number
  webShare: number | null
  price: number | null
}
export interface V3TopSellersPane {
  rows: V3TopSellerRow[]
  average: { unitsYest: number; pctUnits: number; u7: number; u30: number; webShare: number; price: number }
  nSelling: number
}
export interface V3ProductTopSellers {
  latest: string
  totalSkus: number
  panes: Record<string, V3TopSellersPane>
}

export function useV3ProductTopSellers() {
  return useQuery<V3ProductTopSellers>({
    queryKey: ["v3", "product", "top-sellers"],
    queryFn: () => getJson("/api/v3/product/top-sellers"),
  })
}

export type V3Quad = "Winner" | "Emerging" | "Protect" | "Exit?" | "Steady" | "Dormant"
export interface V3WinnerRow {
  sku: string
  name: string
  cat: string
  image?: string | null
  quad: V3Quad
  s30: number
  gmContrib: number
  contrib: number
  split: string
  price: number | null
  vel: { yday: number | null; d7: number | null; d30: number | null }
}
export interface V3WinnersLosers {
  latest: string
  rows: V3WinnerRow[]
  velLabels: Record<"yday" | "d7" | "d30", string>
}

export function useV3ProductWinnersLosers() {
  return useQuery<V3WinnersLosers>({
    queryKey: ["v3", "product", "winners-losers"],
    queryFn: () => getJson("/api/v3/product/winners-losers"),
  })
}

export interface V3CohortRow {
  label: string
  note: string
  n: number
  nMeas: number
  d0: number | null
  d5: number | null
  d15: number | null
  d30: number | null
  till: number | null
  web: number | null
  price: number | null
  read?: string
}
export interface V3AgeRow {
  win: string
  note: string
  buckets: Record<string, number | null>
  /** Web's share of THIS window's units — one column, not one per age bucket. */
  webShare: number | null
}
export interface V3MaturityPane {
  whole: V3CohortRow
  cohorts: V3CohortRow[]
  ageRows: V3AgeRow[]
}
export interface V3SkuMaturity {
  latest: string
  dataStart: string
  nSku: number
  nPreWindow: number
  nHidden: number
  panes: Record<"all" | "physical" | "online", V3MaturityPane>
  worstCohort: { label: string; note: string; n: number; key: string; val: number; gap: number } | null
}

export function useV3ProductSkuMaturity() {
  return useQuery<V3SkuMaturity>({
    queryKey: ["v3", "product", "sku-maturity"],
    queryFn: () => getJson("/api/v3/product/sku-maturity"),
  })
}

export interface V3AttrTopSku { name: string; sharePct: number; sales: number }
export interface V3AttrRow {
  value: string
  unitsYest: number
  shareYest: number
  share7: number
  share15: number
  share30: number
  units30: number
  sales30: number
  index: number | null
  topSkus: V3AttrTopSku[]
}
export interface V3AttrTable {
  code: string
  label: string
  nValues: number
  unitsTot: number
  salesTot: number
  rows: V3AttrRow[]
}
export interface V3Attributes {
  latest: string
  nDims: number
  dims: Record<"count" | "value", V3AttrTable[]>
}

export function useV3ProductAttributes() {
  return useQuery<V3Attributes>({
    queryKey: ["v3", "product", "attributes"],
    queryFn: () => getJson("/api/v3/product/attributes"),
  })
}

export interface V3RampBar { t: string; v: number; h: number }
export interface V3OccDrill {
  cats?: { name: string; uplift: number }[]
  topSkus?: { name: string; units: number }[]
  rampBars?: V3RampBar[]
  prepare?: { leadCat: string | null; leadUplift: number | null }
  cohort?: { skus: number; planned: number; sold: number }
}
export interface V3CalAheadRow {
  daysOut: number
  name: string
  peak: string
  rampStarts: string
  lastComparable: string
  whatWorked: string
  signal: string
  signalTone: "neg" | "warn" | "mut"
  drill: V3OccDrill | null
}
export interface V3CalBehindRow {
  kind: "occasion" | "drop"
  labelWhen: string
  name: string
  type: string
  window: string
  headline: string
  status: string
  statusTone: "warn" | "mut"
  drill: V3OccDrill
}
export interface V3DemandCalendar {
  latest: string
  ahead: V3CalAheadRow[]
  behind: V3CalBehindRow[]
  nearestSignal: { name: string; daysOut: number; windowDays: number; fwdTotal: number; vsRecent: number | null; up: number | null; worked: string; signal: string } | null
}

export function useV3ProductDemandCalendar() {
  return useQuery<V3DemandCalendar>({
    queryKey: ["v3", "product", "demand-calendar"],
    queryFn: () => getJson("/api/v3/product/demand-calendar"),
  })
}

export type V3ExcItem =
  | {
      tone: "neg"; type: "decliningSku"; name: string; outside: boolean; s30: number; contrib: number; vel: number | null; velKey: "d30" | "d7" | "yday" | null
      /** ADDITIVE (24-Nov-2026): the short name a person says ("Batman #4380"), the 30 days before in ₹, and the same product's other listings. */
      shortName?: string; s30Prior?: number
      family?: { name: string; listings: number; s30: number; s30Prior: number; top: { name: string; shortName: string; s30: number; s30Prior: number } }
    }
  | { tone: "warn"; type: "behindCohort"; label: string; note: string; n: number; key: string; val: number; base: number; gap: number }
  | { tone: "pos"; type: "opportunity"; name: string; daysOut: number; windowDays: number; fwdTotal: number; /** Days of the window the forecast covers (absent on older payloads = all). */ fwdDays?: number; vsRecent: number | null; up: number | null; worked: string }
export interface V3ProductExceptions {
  latest: string
  items: V3ExcItem[]
}

/** `enabled: false` = never called — a brand whose data cannot feed the Product Catalogue (capability gating). */
export function useV3ProductExceptions(enabled = true) {
  return useQuery<V3ProductExceptions>({
    queryKey: ["v3", "product", "exceptions"],
    queryFn: () => getJson("/api/v3/product/exceptions"),
    enabled,
  })
}

// ── Web Flow board ────────────────────────────────────────────────────────────
// Same universe rule as everything above (fact_web_event/fact_order_line/
// fact_site_probe_minute — the Web Flow universe, NOT the old Sales Board
// star schema even though both live under data/v3 on disk). Every number
// here is a metric_registry.run() call on the data service, the same
// functions Ask Munim's /data/metric executor calls.

export interface V3WebFlowKpi {
  actual: number | null
  baseline: number | null
  /** Present only when the metric couldn't be computed (e.g. net_sales
   * before the data service that added it has restarted) — the tile shows
   * this instead of fabricating a number. */
  error?: string
}

export interface V3WebFlowSiteHealth {
  allUp: boolean | null
  downProbes: string[]
  latestObservedAt: string | null
  latestResponseMs: number | null
}

export interface V3WebFlowStatBand {
  hour: number
  date: string
  weekday: string
  metrics: {
    sessions: V3WebFlowKpi
    net_sales: V3WebFlowKpi
    orders: V3WebFlowKpi
    website_conversion_rate: V3WebFlowKpi
    online_aov: V3WebFlowKpi
  }
  siteHealth: V3WebFlowSiteHealth | null
  /** "shopify_sessions" on a brand folder: read from Shopify's session counts, no site probe. */
  source?: string
  /** The days those sessions cover (brand folder only). */
  coverage?: { from: string; to: string; days: number; baselineDays: string[] }
}

export function useV3WebFlowStatBand() {
  return useQuery<V3WebFlowStatBand>({
    queryKey: ["v3", "web-flow", "stat-band"],
    queryFn: () => getJson("/api/v3/web-flow/stat-band"),
  })
}

export interface V3WebFlowPaymentItem {
  kind: "payment"
  totalExposureInr: number | null
  paymentExposureInr: number | null
  gateways: Record<string, number>
}
export interface V3WebFlowMobileItem {
  kind: "mobile"
  conversionLossPp: { yesterday: number | null; last7dAvg: number | null; last30dAvg: number | null }
  errorSessionRatePct: { yesterday: number | null; last30dAvg: number | null }
  pageLoadP75Ms7d: number | null
  interactionLatencyMedianMs7d: number | null
}
export interface V3WebFlowProductItem {
  kind: "product"
  sku: string
  views30d: number | null
  viewToCartPct: number | null
  categoryViewToCartPct: number | null
  cartToPurchasePct: number | null
  cartToPurchaseGapPp: number | null
  opportunityInr: number | null
  searchQuery: string
  searchRevenueExposureInr: number | null
  searchToCartPct: number | null
  searchSuggestionCtrPct: number | null
}
export type V3WebFlowSummaryItem = V3WebFlowPaymentItem | V3WebFlowMobileItem | V3WebFlowProductItem

/** `enabled: false` = never called — a brand with no web event data (capability gating). */
export function useV3WebFlowSummary(enabled = true) {
  return useQuery<{ items: V3WebFlowSummaryItem[] }>({
    queryKey: ["v3", "web-flow", "summary"],
    queryFn: () => getJson("/api/v3/web-flow/summary"),
    enabled,
  })
}

export interface V3WebFlowIdentityRow {
  term: "sessions" | "website_conversion_rate" | "orders_per_purchasing_session" | "online_aov"
  actual: number
  baseline: number
  contributionInr: number
}
export interface V3WebFlowFunnelRow {
  stage: "session_to_view" | "view_to_cart" | "cart_to_checkout" | "checkout_to_purchase"
  actualRatePct: number
  baselineRatePct: number
  impactInr: number
}
export interface V3WebFlowRcaWindow {
  /** Brand mode: three rows (no orders_per_purchasing_session) and the window it read. */
  identity: {
    totalActual: number
    totalBaseline: number
    gap: number
    rows: V3WebFlowIdentityRow[]
    window?: { start: string; end: string; baselineStart: string; baselineEnd: string; baselineDays: number }
  }
  /** null for a brand folder: the funnel-stage table is the Pixel's. */
  funnel: { rows: V3WebFlowFunnelRow[] } | null
}

export function useV3WebFlowRca() {
  return useQuery<{ yesterday: V3WebFlowRcaWindow; last7: V3WebFlowRcaWindow }>({
    queryKey: ["v3", "web-flow", "rca"],
    queryFn: () => getJson("/api/v3/web-flow/rca"),
  })
}

// ── Mobile experience ────────────────────────────────────────────────────────

export interface V3WebFlowMobilePeriodRow {
  period: "yesterday" | "last_7d_avg" | "last_30d_avg" | "last_month_avg" | "current_month_avg"
  label: string
  errorSessionRatePct: number | null
  pageLoadP75Ms: number | null
  interactionLatencyMedianMs: number | null
  conversionLossPp: number | null
}

export function useV3WebFlowMobileExperience() {
  return useQuery<{ rows: V3WebFlowMobilePeriodRow[] }>({
    queryKey: ["v3", "web-flow", "mobile-experience"],
    queryFn: () => getJson("/api/v3/web-flow/mobile-experience"),
  })
}

// ── Site health ───────────────────────────────────────────────────────────────

export type V3WebFlowSiteHealthWindowKey = "toDate" | "last7" | "mtd" | "priorMonth"

export interface V3WebFlowSiteHealthResponse {
  windows: { key: V3WebFlowSiteHealthWindowKey; label: string }[]
  siteUptimePct: Record<V3WebFlowSiteHealthWindowKey, number | null>
  checkoutUptimePct: Record<V3WebFlowSiteHealthWindowKey, number | null>
  /** One rounded ms number per window — the worst (max) of the 4 probe
   * types, not a min–max range; see web_flow_routes.py's p75_representative
   * for why (the spread is 1-2ms display jitter, not a readable signal). */
  responseP75Ms: Record<V3WebFlowSiteHealthWindowKey, number | null>
  targetUptimePct: number | null
}

export function useV3WebFlowSiteHealth() {
  return useQuery<V3WebFlowSiteHealthResponse>({
    queryKey: ["v3", "web-flow", "site-health"],
    queryFn: () => getJson("/api/v3/web-flow/site-health"),
  })
}

// ── Search opportunities ─────────────────────────────────────────────────────

export type V3WebFlowSearchDiagnosis =
  | "assortment_relevance_gap"
  | "suggestions_relevance_problem"
  | "product_pricing_proposition_problem"
  | "checkout_payment_problem"
  | "performing_well"

export interface V3WebFlowSearchRow {
  searchQuery: string
  yesterdaySessions: number | null
  sessions7d: number | null
  sessions30d: number | null
  suggestionCtrPct: number | null
  searchToCartRatePct: number | null
  searchToPurchaseRatePct: number | null
  diagnosis: V3WebFlowSearchDiagnosis | null
  opportunityInr: number
}

export function useV3WebFlowSearch() {
  return useQuery<{ rows: V3WebFlowSearchRow[] }>({
    queryKey: ["v3", "web-flow", "search"],
    queryFn: () => getJson("/api/v3/web-flow/search"),
  })
}

// ── Payments funnel ───────────────────────────────────────────────────────────

export type V3PaymentFunnelStage =
  | "checkout_started"
  | "payment_attempted"
  | "first_attempt_succeeded"
  | "first_attempt_failed_technical"
  | "first_attempt_failed_card_auth"
  | "recovered_via_retry"
  | "purchase_completed"

export interface V3PaymentFunnelRow {
  stage: V3PaymentFunnelStage
  label: string
  yesterdaySessions: number | null
  yesterdayRatePct: number | null
  sessions: number | null
  ratePct: number | null
  baselineRatePct: number | null
  gapPp: number | null
}

export interface V3PaymentFunnelGateway {
  gateway: string
  failureRatePct: number | null
}

export function useV3WebFlowPaymentFunnel() {
  return useQuery<{
    rows: V3PaymentFunnelRow[]
    /** Stage with the most negative gap, or null when every stage is at/above its own baseline this week. */
    worstStage: V3PaymentFunnelStage | null
    gatewayFailureRates: V3PaymentFunnelGateway[]
  }>({
    queryKey: ["v3", "web-flow", "payment-funnel"],
    queryFn: () => getJson("/api/v3/web-flow/payment-funnel"),
  })
}

// ── Product opportunities ────────────────────────────────────────────────────

export type V3OpportunityLabel =
  | "replenish"
  | "recover"
  | "investigate_checkout_friction"
  | "improve_page_price_offer"
  | "promote"

export type V3OpportunitySignalKey =
  | "views_trend"
  | "view_to_cart_level"
  | "cart_to_purchase_level"
  | "cart_to_purchase_trend"
  | "signals_bad_count"

export interface V3ProductOpportunityRow {
  skuId: string
  name: string
  image?: string | null
  category: string
  opportunity: V3OpportunityLabel
  opportunityInr: number
  /** Per-signal index vs its own benchmark (1.0 = at benchmark); signals_bad_count is a plain 0-4 count. */
  signals: Partial<Record<V3OpportunitySignalKey, number>>
}

export function useV3WebFlowProductOpportunities(days: 1 | 7 | 30 = 30) {
  return useQuery<{
    days: number
    rows: V3ProductOpportunityRow[]
    totalFlagged: number
    labelCounts: Partial<Record<V3OpportunityLabel, number>>
  }>({
    queryKey: ["v3", "web-flow", "product-opportunities", days],
    queryFn: () => getJson(`/api/v3/web-flow/product-opportunities?days=${days}`),
  })
}

// ── web-flow:journeys ─────────────────────────────────────────────────────────
// Shape owned by web_flow_routes.py's /journeys (metrics/web_flow.py's
// journeys_payload) — mirrored verbatim, camelCase, nothing mapped here.

export type V3JourneyStage = "land" | "search" | "product" | "cart" | "checkout" | "purchase"
export type V3JourneyWindow = 7 | 14 | 28

export interface V3JourneyNode {
  stage: V3JourneyStage
  sessions: number
  sharePct: number | null
}

export interface V3JourneyLink {
  from: V3JourneyStage
  to: V3JourneyStage | "exit"
  sessions: number
}

export interface V3JourneyPath {
  /** Stage names in order, ending in "exit" unless the session purchased. */
  path: string[]
  sessions: number
  sharePct: number | null
}

export interface V3JourneyHotSku {
  skuId: string
  name: string
  image: string | null
  cartSessions: number
  sharePct: number | null
}

export interface V3JourneyOutcome {
  sessions: number
  purchaseSessions: number
  purchaseRatePct: number | null
  netSalesInr: number
  netSalesPerSessionInr: number | null
}

/** One set of sessions' funnel — the whole window, the segment, or the rest. */
export interface V3JourneyFunnelBlock {
  label: string
  sessions: number
  shareOfAllPct: number | null
  nodes: V3JourneyNode[]
  links: V3JourneyLink[]
  topPaths: V3JourneyPath[]
  hotSkus: V3JourneyHotSku[]
  outcome: V3JourneyOutcome
}

export interface V3JourneyNeighbour {
  /** An event_name, or "(session start)" / "(left the site)" at the edges. */
  event: string
  stage: V3JourneyStage | null
  sessions: number
}

export interface V3JourneyAround {
  event: string
  stage: V3JourneyStage | null
  sessions: number
  sharePct: number | null
  before: V3JourneyNeighbour[]
  after: V3JourneyNeighbour[]
  purchaseRateWithPct: number | null
  purchaseRateWithoutPct: number | null
}

export interface V3JourneyStep {
  step: string
  label: string
  kind: "stage" | "event"
  sessions: number
  stepPct: number | null
  ofOpenPct: number | null
}

export interface V3JourneyEventStats {
  events: string[]
  sessions: number
  reachPct: number | null
  openToEventPct: number | null
  eventToPurchasePct: number | null
  conversionWithPct: number | null
  conversionWithoutPct: number | null
  liftRatio: number | null
  netSalesPerSessionWithInr: number | null
  netSalesPerSessionWithoutInr: number | null
  medianMinutesToPurchase: number | null
  timeToPurchaseNote: string | null
  stepFunnel: V3JourneyStep[]
  around: V3JourneyAround[]
}

export type V3JourneyBreakdown = "device_type" | "utm_source"

export interface V3JourneyBreakdownRow {
  value: string
  sessions: number
  purchaseRatePct: number | null
  netSalesPerSessionInr: number | null
  stageSharePct: Record<V3JourneyStage, number | null>
}

export interface V3JourneyAvailableEvent {
  event: string
  stage: V3JourneyStage | null
  sessions: number
  /** True for a column-derived segment (e.g. search_suggestion_click); `definition` says how. */
  derived: boolean
  definition: string | null
}

export interface V3WebFlowJourneys {
  days: number
  events: string[]
  compare: boolean
  windowStart: string | null
  latestDate: string | null
  stages: V3JourneyStage[]
  all: V3JourneyFunnelBlock
  segment: V3JourneyFunnelBlock | null
  rest: V3JourneyFunnelBlock | null
  eventStats: V3JourneyEventStats | null
  breakdown: { property: V3JourneyBreakdown; rows: V3JourneyBreakdownRow[] } | null
  availableEvents: V3JourneyAvailableEvent[]
}

export interface V3JourneysQuery {
  days: V3JourneyWindow
  /** The segment: sessions containing ALL of these (≤3). Empty = everyone. */
  events: string[]
  compare: boolean
  breakdown: V3JourneyBreakdown | null
}

export function useV3WebFlowJourneys(q: V3JourneysQuery) {
  const p = new URLSearchParams({ days: String(q.days) })
  if (q.events.length) p.set("events", q.events.join(","))
  if (q.compare && q.events.length) p.set("compare", "1")
  if (q.breakdown) p.set("breakdown", q.breakdown)
  const qs = p.toString()
  return useQuery<V3WebFlowJourneys>({
    queryKey: ["v3", "web-flow", "journeys", qs],
    queryFn: () => getJson(`/api/v3/web-flow/journeys?${qs}`),
  })
}

// ── Input metrics (WIP board) ───────────────────────────────────────────────
// The founder's daily-question scorecard — one computation
// (data-service metrics/input_metrics.py) shared with Ask Munim's registry
// metrics, see .claude/skills/munim-add-metric.

export type V3InputMetricKey =
  | "footfall"
  | "conversion_rate"
  | "avg_bill"
  | "items_per_bill"
  | "in_stock_rate"
  | "new_sku_share"
  | "repeat_customer_share"

export type V3InputStatus = "within" | "watch" | "attention" | null

export interface V3InputMetricCell {
  label: string
  current: number | null
  baseline: number | null
  target: number | null
  ownBest: number | null
  statusVsBaseline: V3InputStatus
  statusVsTarget: V3InputStatus
  gapInr: number | null
}

export interface V3InputScorecardRow {
  storeId: string
  storeName: string
  isNetwork: boolean
  inputs: Record<V3InputMetricKey, V3InputMetricCell>
}

export interface V3InputScorecard {
  start: string
  end: string
  days: number
  metrics: { key: V3InputMetricKey; label: string }[]
  rows: V3InputScorecardRow[]
  gaps: string[]
}

export function useV3InputsScorecard(days = 7) {
  return useQuery<V3InputScorecard>({
    queryKey: ["v3", "inputs", "scorecard", days],
    queryFn: () => getJson(`/api/v3/inputs/scorecard?days=${days}`),
  })
}
