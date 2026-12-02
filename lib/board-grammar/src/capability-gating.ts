/**
 * Capability gating — the pure rules both the API server and the web app
 * apply when a brand's data cannot feed part of the product.
 *
 * Contract: d2c's `.agents/specs/munim-brand-contract.md` §1. A brand folder
 * may carry a `capabilities.json` saying, per `table.metric`, whether the
 * brand's data feeds it (`yes`, `partial`, `no`). The rules:
 *
 *   - A metric missing from `metrics` counts as `no` once the file exists.
 *   - A tile is visible iff every metric it needs is `yes` or `partial`
 *     (and every brand flag it needs is true — store-grain tiles need
 *     physical stores, which no metric names).
 *   - A board is visible iff at least one of its tiles is visible.
 *   - Pulse cards, action scans, Ask's metric list and the Metric Dictionary
 *     follow the same rule. Hidden, never zero.
 *
 * NO capabilities (null) means legacy: everything is visible, exactly as it
 * was before this file existed. Every function here returns "visible" for
 * null, so a deployment without a brand folder cannot change behaviour.
 *
 * Dependency-free on purpose (see index.ts): the server loads the file, the
 * browser receives a view of it from GET /api/capabilities, and both decide
 * with these functions — one rule, two callers.
 */

export type MetricStatus = "yes" | "partial" | "no"

export interface CapabilityFlags {
  stock_reliable?: boolean
  has_physical_stores?: boolean
  has_sessions?: boolean
  has_customer_ids?: boolean
  has_forecast?: boolean
  has_targets?: boolean
  [flag: string]: boolean | undefined
}

export type CapabilityFlagName = keyof CapabilityFlags & string

export interface MetricCapability {
  status: MetricStatus
  /** What would make it available — shown in Ask's "needs X" answer. */
  unblocker?: string
  /** Why it is unavailable (d2c capabilities.REASON_RULES, 6-Oct-2026): data_missing | cost_missing |
   *  data_quality | history_short | not_listed. Absent on older contracts. */
  reason?: string
  /** The exporter's caveat on a metric it can compute ("Includes 71 orders GoKwik refunded …"). */
  note?: string
  /** The first day the note holds (ISO date): GoKwik refunds counted from the tagged orders since then. */
  since?: string
}

/** `capabilities.json` as the brand contract (§1) defines it. */
export interface BrandCapabilities {
  version: number
  brand_id: string
  generated_at?: string
  flags: CapabilityFlags
  cost_coverage?: number
  history_days?: number
  tables?: Record<string, boolean>
  metrics: Record<string, MetricCapability>
}

/** `null` = legacy (no capabilities.json): every check below passes. */
export type MaybeCapabilities = BrandCapabilities | null | undefined

export function metricStatusIn(caps: MaybeCapabilities, key: string): MetricStatus {
  if (!caps) return "yes"
  return caps.metrics?.[key]?.status ?? "no"
}

export function isMetricAvailableIn(caps: MaybeCapabilities, key: string): boolean {
  const s = metricStatusIn(caps, key)
  return s === "yes" || s === "partial"
}

/** The unblocker for an unavailable metric, or null when it is available / none was given. */
export function metricUnblockerIn(caps: MaybeCapabilities, key: string): string | null {
  if (isMetricAvailableIn(caps, key)) return null
  return caps?.metrics?.[key]?.unblocker ?? null
}

/** A flag is met when capabilities are absent (legacy) or the flag is true. */
export function isFlagSetIn(caps: MaybeCapabilities, flag: CapabilityFlagName): boolean {
  if (!caps) return true
  return caps.flags?.[flag] === true
}

/**
 * Tiles that need a brand FLAG on top of their metrics. Store-grain tiles are
 * the case: net sales by store is computable for a web-only brand (one store,
 * `web`), but a "store by store" table with one row is not the tile. Keyed by
 * tileRef ("boardSlug:tile"), the same key BOARD_SPECS and
 * LEGACY_TILE_METRICS use.
 */
export const TILE_FLAG_REQUIREMENTS: Readonly<Record<string, readonly CapabilityFlagName[]>> = {
  // Sales Deep Dive (bespoke page) — the store-grain tiles.
  // Store pace is month-to-date against each store's target: no targets, no tile.
  "network-pulse:store-pace": ["has_physical_stores", "has_targets"],
  "network-pulse:store-day-grid": ["has_physical_stores"],
  "network-pulse:profit-per-store": ["has_physical_stores"],
  "network-pulse:areas": ["has_physical_stores"],
  "network-pulse:stores": ["has_physical_stores"],
  "network-pulse:top-areas": ["has_physical_stores"],
  // Spec boards.
  "sales-hourly:stores-now": ["has_physical_stores"],
  "wip:input-scorecard": ["has_physical_stores"],
  // Target-dependent tiles: a "vs target" column with no targets behind it is
  // a blank dressed as a verdict. Hidden while the brand has no targets data.
  "wip:inputs-vs-target": ["has_targets"],
}

/**
 * Does the brand have targets data? The `has_targets` flag: the d2c exporter
 * writes false for a brand with no target files. False hides the Config ·
 * Targets page (CONFIG_PAGE_FLAGS) and every target-dependent tile
 * (TILE_FLAG_REQUIREMENTS) — and, through the tiles, the pulse cards made from
 * them. The target METRICS (`targets.*`, `v4_trading_day.mtd_pace`) are gated
 * by their own `no` status, which keeps them out of Ask and the Sales Deep
 * Dive's pace KPI. Legacy (no capabilities: the demo) keeps everything.
 */
export function hasTargetsIn(caps: MaybeCapabilities): boolean {
  return isFlagSetIn(caps, "has_targets")
}

/** Config sub-pages that need brand data, by href → the flag they need. Unlisted pages always show. */
export const CONFIG_PAGE_FLAGS: Readonly<Record<string, CapabilityFlagName>> = {
  "/targets": "has_targets",
}

/** Is this Config page shown for the brand? Always true in legacy mode. */
export function isConfigPageVisibleIn(caps: MaybeCapabilities, href: string): boolean {
  const flag = CONFIG_PAGE_FLAGS[href]
  return flag ? isFlagSetIn(caps, flag) : true
}

/** Why a tile is hidden — empty when it is visible. */
export interface TileGap {
  metrics: string[]
  flags: CapabilityFlagName[]
}

export function tileGapIn(caps: MaybeCapabilities, tileKey: string, metrics: readonly string[] | undefined): TileGap {
  if (!caps) return { metrics: [], flags: [] }
  return {
    metrics: (metrics ?? []).filter((m) => !isMetricAvailableIn(caps, m)),
    flags: (TILE_FLAG_REQUIREMENTS[tileKey] ?? []).filter((f) => !isFlagSetIn(caps, f)),
  }
}

/** The tile rule: every metric yes/partial and every required flag set. Tiles with no metrics pass. */
export function isTileVisibleIn(caps: MaybeCapabilities, tileKey: string, metrics: readonly string[] | undefined): boolean {
  const gap = tileGapIn(caps, tileKey, metrics)
  return gap.metrics.length === 0 && gap.flags.length === 0
}

// ── Action scan items ─────────────────────────────────────────────────────────

/**
 * What one "what needs you today" item needs, by board and item-id prefix.
 *
 * An item is a claim about a tile's numbers, so it inherits that tile's
 * requirement (`tiles`); where no single tile carries the rule, the metrics
 * the rule reads are named directly (`metrics`). Ids are the ones the server
 * scans and the client providers already share (actions/scan/*.ts).
 */
interface ItemRule {
  prefix: string
  tiles?: string[]
  metrics?: string[]
}

const SCAN_ITEM_RULES: Readonly<Record<string, readonly ItemRule[]>> = {
  "network-pulse": [
    // Worst store against yesterday's expectation — the forecast is the yardstick.
    { prefix: "store-vs-expected:", metrics: ["v4_trading_day.net_sales", "v4_trading_day.forecast_net_sales"] },
    // Worst store against its month target's pace.
    { prefix: "store-vs-pace:", metrics: ["v4_trading_day.net_sales", "v4_trading_day.mtd_pace"] },
    // The forward 28-day note is the forecast.
    { prefix: "forward-28", tiles: ["network-pulse:forward-chart"] },
  ],
  "inventory-aging": [
    { prefix: "stockout:", tiles: ["inventory-aging:stockouts"] },
    { prefix: "transfer:", tiles: ["inventory-aging:transfers"] },
    { prefix: "dead-stock:", tiles: ["inventory-aging:dead-stock"] },
    { prefix: "return-exposure:", tiles: ["inventory-aging:return-exposure"] },
  ],
  "product-catalogue": [
    { prefix: "declining:", tiles: ["product-catalogue:winners-losers"] },
    { prefix: "cohort:", tiles: ["product-catalogue:sku-maturity"] },
    { prefix: "occasion:", tiles: ["product-catalogue:calendar-ahead"] },
  ],
}

export interface ScanItemRef {
  boardSlug: string
  itemId: string
  /** The tile the item clicks through to — Web Flow's items name their detail tile here. */
  sourceTileKey?: string | null
}

export interface ScanItemRequirement {
  tiles: string[]
  metrics: string[]
}

export function scanItemRequirement(item: ScanItemRef): ScanItemRequirement {
  const rule = (SCAN_ITEM_RULES[item.boardSlug] ?? []).find((r) => item.itemId.startsWith(r.prefix))
  const tiles = [...(rule?.tiles ?? [])]
  // The item's own tile counts too: Web Flow's payment / mobile / product
  // items point at the detail tile that holds them.
  if (item.sourceTileKey && !tiles.includes(item.sourceTileKey)) tiles.push(item.sourceTileKey)
  return { tiles, metrics: [...(rule?.metrics ?? [])] }
}

/**
 * The item rule, given the caller's view of which tiles are hidden and which
 * metrics are available. `null` caps = legacy = always visible.
 */
export function isScanItemVisibleIn(
  caps: MaybeCapabilities,
  hiddenTiles: ReadonlySet<string> | readonly string[],
  item: ScanItemRef,
): boolean {
  if (!caps) return true
  const hidden = hiddenTiles instanceof Set ? hiddenTiles : new Set(hiddenTiles as readonly string[])
  const req = scanItemRequirement(item)
  return req.tiles.every((t) => !hidden.has(t)) && req.metrics.every((m) => isMetricAvailableIn(caps, m))
}

// ── The view the browser receives ─────────────────────────────────────────────

/**
 * GET /api/capabilities. Null in legacy mode. The server computes the hidden
 * board and tile lists (it owns the tile → metric declarations); the browser
 * only reads them.
 */
export interface CapabilityView {
  brandId: string
  flags: CapabilityFlags
  metrics: Record<string, MetricCapability>
  hiddenBoards: string[]
  hiddenTiles: string[]
}

/** Rebuild the decision input from a view, so the browser can call the same functions. */
export function capabilitiesFromView(view: CapabilityView | null | undefined): BrandCapabilities | null {
  if (!view) return null
  return { version: 1, brand_id: view.brandId, flags: view.flags, metrics: view.metrics }
}
