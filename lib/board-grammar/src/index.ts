/**
 * The row grammar — comparison windows, and the arithmetic over them.
 *
 * Shared because it is ARITHMETIC, not layout. The Sales board computes its
 * ten-day table with these functions in the browser; a pulse card's adapter has
 * to produce the same numbers server-side so the digest and the WhatsApp image
 * render one model rather than two derivations that agree today and drift next
 * month. Duplicating it was the alternative, and duplication is exactly the
 * failure the one-model rule exists to prevent.
 *
 * Deliberately dependency-free: no React, no fetch, no DOM. That is what lets
 * the api-server import it. Keep it that way — anything needing a hook or a
 * request belongs in the caller, not here.
 *
 * Moved verbatim from artifacts/web/src/features/boards/lib/windows.ts,
 * which is now a re-export shim so no board import site had to change.
 */
/**
 * The row grammar — comparison windows defined ONCE, shared by every card.
 *
 * Direct port of scripts/lab_windows.py (the accepted Sales-board mockup's
 * grammar). A row called "Last 30 days" means the same thing on every tile of
 * a board, and a reader who has learned one card has learned the others.
 * Tiles pick windows FROM this module; a tile that needs a window the grammar
 * lacks adds it HERE so every card gets it. Two lists that are meant to be
 * identical will always drift; one list cannot.
 *
 *   Each day          the last ten, latest first (so the previous Saturday,
 *                     Friday and Thursday all sit next to yesterday's)
 *   Average per day   window sales divided by the days in it
 *   Total             the window added up — SAME window list as the averages,
 *                     so the two blocks read as one thing seen two ways
 *
 * Also home to the board formatters, including the colour-threshold delta:
 * colour is the exception, not the default. A number only earns a colour when
 * it is far enough from normal to be worth acting on; everything in between
 * stays ink, which is the majority of any healthy board.
 */

// ── Date helpers (date-only, no timezones) ────────────────────────────────────

function parse(d: string): Date {
  const [y, m, day] = d.split("-").map(Number)
  return new Date(y, m - 1, day)
}

function iso(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function addDays(d: string, n: number): string {
  const x = parse(d)
  x.setDate(x.getDate() + n)
  return iso(x)
}

function monthStart(d: string): string {
  const x = parse(d)
  return iso(new Date(x.getFullYear(), x.getMonth(), 1))
}

function nDays(a: string, b: string): number {
  return Math.round((parse(b).getTime() - parse(a).getTime()) / 86_400_000) + 1
}

export function monthName(d: string): string {
  return parse(d).toLocaleDateString("en-IN", { month: "long" })
}

/** The full month before `d`'s ("2026-10-01" → "September") — computed, never
 *  a fixed name (Catalogue health once hardcoded "July"). */
export function previousMonthName(d: string): string {
  const x = parse(d)
  return monthName(iso(new Date(x.getFullYear(), x.getMonth(), 0)))
}

export function daysInMonth(d: string): number {
  const x = parse(d)
  return new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate()
}

/** "Sat 8 Aug" — weekday + no-pad day, the row label for a single date. */
export function dayLabel(d: string): string {
  const x = parse(d)
  return `${x.toLocaleDateString("en-IN", { weekday: "short" })} ${x.getDate()} ${x.toLocaleDateString("en-IN", { month: "short" })}`
}

/** "8 Aug 2026" — the board's dateline. */
export function dateLabel(d: string): string {
  const x = parse(d)
  return `${x.getDate()} ${x.toLocaleDateString("en-IN", { month: "short" })} ${x.getFullYear()}`
}

// ── The grammar ───────────────────────────────────────────────────────────────

export interface WindowDef {
  key: string
  label: string
  note: string
  /** ISO inclusive range. */
  from: string
  to: string
  /** Divisor for the per-day view; 1 for totals and single days. */
  days: number
}

export interface GrammarSection {
  label: string
  windows: WindowDef[]
  note: string
}

/**
 * The full section list for a card whose rows are dates.
 * `latest` is the last day WITH data ("D" in the mockup build).
 */
export function buildSections(latest: string): GrammarSection[] {
  const m0 = monthStart(latest)
  const m1 = monthStart(addDays(m0, -1))
  const m1end = addDays(m0, -1)
  const m2 = monthStart(addDays(m1, -1))
  const m2end = addDays(m1, -1)

  const eachDay: WindowDef[] = Array.from({ length: 10 }, (_, i) => {
    const d = addDays(latest, -i)
    const note = i === 0 ? "yesterday" : i === 7 ? "same weekday, a week before" : ""
    return { key: `d${i}`, label: dayLabel(d), note, from: d, to: d, days: 1 }
  })

  // The windows that appear as BOTH an average and a total. No combined
  // multi-month row: as an average it hides which month moved, and as a total
  // it is a figure with no target, no forecast and no next step attached.
  const wins: Array<[string, string, string, string]> = [
    ["w7", "Last 7 days", addDays(latest, -6), latest],
    ["w30", "Last 30 days", addDays(latest, -29), latest],
    ["m0", `${monthName(m0)} so far`, m0, latest],
    ["m1", monthName(m1), m1, m1end],
    ["m2", monthName(m2), m2, m2end],
  ]
  const winNote = (k: string, a: string, b: string) =>
    k === "m0"
      ? `${nDays(a, b)} of ${daysInMonth(m0)} days`
      : k === "m1" || k === "m2"
        ? "full month"
        : `${dayLabel(a).slice(4)} – ${dayLabel(b).slice(4)}`

  return [
    {
      label: "Each day",
      windows: eachDay,
      note: "The last ten, latest first — ten rather than seven so the previous Saturday, Friday and Thursday all sit next to yesterday's.",
    },
    {
      label: "Average per day",
      windows: wins.map(([k, l, a, b]) => ({
        key: `${k}_a`, label: l, note: winNote(k, a, b), from: a, to: b, days: nDays(a, b),
      })),
      note: "Window sales divided by the days in it.",
    },
    {
      label: "Total",
      windows: wins.map(([k, l, a, b]) => ({
        key: `${k}_t`, label: l, note: winNote(k, a, b), from: a, to: b, days: 1,
      })),
      note: "Window added up. Same windows as the block above.",
    },
  ]
}

/**
 * The short window set for cards whose ROWS are a dimension (channels,
 * categories, stores) — dates become columns, so the list must stay short.
 * A running month is only ever compared with finished ones as a RATE.
 */
export function buildCompact(latest: string): WindowDef[] {
  const m0 = monthStart(latest)
  const m1 = monthStart(addDays(m0, -1))
  const m1end = addDays(m0, -1)
  const gone = nDays(m0, latest)
  return [
    { key: "yday", label: "Yesterday", note: dayLabel(latest), from: latest, to: latest, days: 1 },
    { key: "a7", label: "Last 7 days", note: "per day", from: addDays(latest, -6), to: latest, days: 7 },
    { key: "a30", label: "Last 30 days", note: "per day", from: addDays(latest, -29), to: latest, days: 30 },
    { key: "m0a", label: monthName(m0), note: `${gone} of ${daysInMonth(m0)} days, per day`, from: m0, to: latest, days: gone },
    { key: "m1a", label: monthName(m1), note: "per day", from: m1, to: m1end, days: nDays(m1, m1end) },
  ]
}

// ── Window aggregation ────────────────────────────────────────────────────────

/** One /api/v3/trading/day row — the fields the aggregator reads. */
export interface TradingRow {
  date: string
  storeId: string
  netSales: number
  grossSales: number
  discount: number
  cogs: number
  units: number
  bills: number
  forecastNetSales: number | null
  baseline: number | null
  /** Gross profit = netSales − cogs, precomputed once in agg_trading_day. */
  grossProfit: number
  /** Weekday-matched gross-profit baseline (same rolling-median-of-4
   *  convention as `baseline` above, applied to grossProfit). */
  baselineProfit: number | null
}

export interface WindowAgg {
  /** Per-`days` figures (per-day when the window is an average). */
  sales: number
  bills: number
  /** Ratios — computed on the window totals, never averaged or totalled. */
  avgBill: number | null
  marginOnCostPct: number | null
  marginAfterDiscountPct: number | null
  discountPct: number | null
  /** vs the demand forecast over the same window, % — null when no forecast. */
  vsExpectedPct: number | null
  /** Raw window totals, for callers composing shares. */
  totalSales: number
  totalBills: number
  rowCount: number
}

/** Aggregate one window over trading rows (pre-filtered to one entity). */
export function aggregateWindow(rows: TradingRow[], w: WindowDef): WindowAgg | null {
  const inWin = rows.filter((r) => r.date >= w.from && r.date <= w.to)
  if (!inWin.length) return null
  const sum = (f: (r: TradingRow) => number | null) =>
    inWin.reduce((acc, r) => acc + (f(r) ?? 0), 0)
  const sales = sum((r) => r.netSales)
  const gross = sum((r) => r.grossSales)
  const cogs = sum((r) => r.cogs)
  const discount = sum((r) => r.discount)
  const bills = sum((r) => r.bills)
  const forecast = sum((r) => r.forecastNetSales)
  if (!bills) return null
  return {
    sales: sales / w.days,
    bills: bills / w.days,
    avgBill: bills ? sales / bills : null,
    marginOnCostPct: gross ? (1 - cogs / gross) * 100 : null,
    marginAfterDiscountPct: sales ? (1 - cogs / sales) * 100 : null,
    discountPct: gross ? (discount / gross) * 100 : null,
    vsExpectedPct: forecast ? (sales / forecast - 1) * 100 : null,
    totalSales: sales,
    totalBills: bills,
    rowCount: inWin.length,
  }
}

/**
 * The demand forecast over the 28 days after `latest` — never the whole
 * forward horizon. A brand folder's forecast runs to month end (30 rows from
 * 1 Oct), and summing all of it printed "Next 28 days: ₹17.8L, +28.8%" for
 * what was ₹16.6L and +20.5% over 28 days (PilotStore, 4-Oct-2026). Rows
 * without a date (older payloads) are taken in order, at most 28. The Sales
 * Deep Dive's forward note and the server's actions scan both read this.
 */
export function forwardForecast28(rows: readonly { forecastNetSales: number; date?: string }[], latest: string): number {
  const end = addDays(latest, 28)
  return rows
    .filter((r) => !r.date || (r.date > latest && r.date <= end))
    .slice(0, 28)
    .reduce((a, r) => a + r.forecastNetSales, 0)
}

/**
 * Sum one numeric field over a window (÷ the window's days when it's an
 * average). For dated rows that aren't full trading rows — categories, zones.
 */
export function sumWindow<T extends { date: string }>(
  rows: T[],
  w: WindowDef,
  pick: (r: T) => number | null | undefined,
): number | null {
  const inWin = rows.filter((r) => r.date >= w.from && r.date <= w.to)
  if (!inWin.length) return null
  return inWin.reduce((a, r) => a + (pick(r) ?? 0), 0) / w.days
}

// ── Colour thresholds ─────────────────────────────────────────────────────────

/**
 * Colour is the exception, not the default — the mockup's dcls() thresholds.
 * A board where most things are fine comes out mostly ink; a number earns a
 * colour only when it is far enough from normal to act on.
 */
export function deltaTone(
  v: number | null | undefined,
  { warn = -3, bad = -8, good = 5 } = {},
): "neg" | "warn" | "pos" | null {
  if (v == null || Number.isNaN(v)) return null
  if (v <= bad) return "neg"
  if (v <= warn) return "warn"
  if (v >= good) return "pos"
  return null
}

export function deltaToneColor(v: number | null | undefined, opts?: { warn?: number; bad?: number; good?: number }): string {
  const tone = deltaTone(v, opts)
  return tone === "neg" ? "var(--neg)" : tone === "warn" ? "var(--warn)" : tone === "pos" ? "var(--pos)" : "var(--mut)"
}

// ── Sales snapshot model ─────────────────────────────────────────────────────
// The aggregated grid the Sales snapshot tile draws: windows x channels.
//
// It lives here, not in the board and not in the card, because THREE callers
// need it and they must not each build their own: the board (browser), the
// pulse adapter (server, feeding the WhatsApp PNG), and the digest (which reads
// the adapter's output). One function, one answer — a second implementation is
// how the digest ends up showing a different number than the image beside it.

/** One comparison window at all three channel grains. */
export interface SnapshotWindow {
  key: string
  label: string
  note: string
  network: WindowAgg | null
  retail: WindowAgg | null
  web: WindowAgg | null
}

export interface SnapshotSection {
  label: string
  note: string
  windows: SnapshotWindow[]
}

export interface SnapshotModel {
  /** The data's latest day — never the clock. */
  latest: string
  sections: SnapshotSection[]
}

/**
 * Build the snapshot grid.
 *
 * Windows with no network figure are dropped rather than drawn empty, which is
 * what the tile has always done — the card has to drop the same ones or the two
 * surfaces stop matching row for row.
 */
export function buildSnapshotModel(
  latest: string,
  netRows: TradingRow[],
  retailRows: TradingRow[],
  webRows: TradingRow[],
): SnapshotModel {
  const sections: SnapshotSection[] = buildSections(latest).map((section) => ({
    label: section.label,
    note: section.note,
    windows: section.windows
      .map((w) => ({
        key: w.key,
        label: w.label,
        note: w.note,
        network: aggregateWindow(netRows, w),
        retail: aggregateWindow(retailRows, w),
        web: aggregateWindow(webRows, w),
      }))
      .filter((w) => w.network !== null),
  }))
  return { latest, sections }
}

// ── Per-store month pace ─────────────────────────────────────────────────────
// The same arithmetic the Sales board's tile and the api-server's flagging
// scan both rank stores by (store-pace.ts). Last, because that module reads
// aggregateWindow / daysInMonth from this one.
export * from "./store-pace"
export * from "./web-flow-actions"
export * from "./card-rules-constants"
// Capability gating — which tiles, boards, scans and metrics a brand's data
// can feed (brand contract §1). Pure; null capabilities = legacy, all visible.
export * from "./capability-gating"
// The channel model — Overall alone for a one-channel brand, Overall + each
// channel otherwise; legacy unchanged (docs/features/boards.md, "Channels").
export * from "./sales-channels"
// Sales words — Bills / Avg bill / Network for the chain (legacy), Orders /
// AOV / All channels for a brand with no physical stores.
export * from "./sales-vocabulary"
// Plain words for a change ("7% less than", "half") — the action-card voice
// (docs/ACTIONS-RENDERING-GUIDELINES.md §0), shared so client and server
// titles match byte for byte.
export * from "./plain-words"
