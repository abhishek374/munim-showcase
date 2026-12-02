/**
 * Board- and tile-level capability gating — which built-in boards and tiles a
 * brand sees (d2c `.agents/specs/munim-brand-contract.md` §1).
 *
 *   - A tile is visible iff every metric it declares is yes/partial and any
 *     brand flag it needs is set (tile-gate.ts, @workspace/board-grammar).
 *   - A board is visible iff at least one of its tiles is visible. Its
 *     "what needs you today" tile does not count — it summarises the others.
 *
 * Tile declarations come from two places: BOARD_SPECS (spec boards) and
 * LEGACY_TILE_METRICS (the bespoke Sales Deep Dive, `network-pulse`). Boards
 * that declare neither — user boards, Ask-generated boards — are never hidden:
 * their cards carry their own plans.
 *
 * The WIP board is the exception that stays: it is the permanent landing spot
 * every "Add to a board" / "Move to another board" flow needs (board-store.ts),
 * so its spec tiles are gated like any other but the board itself is kept.
 *
 * Every function is a no-op in legacy mode (no capabilities.json).
 */
import { isMetricAvailableIn, isTileVisibleIn, type CapabilityView, type MaybeCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { BOARD_SPECS, LEGACY_TILE_METRICS } from "./board-specs.js";
import { gateBoardSpec, isActionsTile } from "./tile-gate.js";

/** The Sales Deep Dive's slug — the bespoke page whose tiles are LEGACY_TILE_METRICS. */
export const LEGACY_BOARD_SLUG = "network-pulse";
/** Its "what needs you today" tile — an actions tile, like a spec board's `actions-today`. */
export const LEGACY_ACTIONS_TILE = "network-pulse:needs-you";
/** Boards kept even when every spec tile on them is hidden. */
const ALWAYS_VISIBLE_BOARDS = new Set(["wip"]);

function boardOf(tileKey: string): string {
  const i = tileKey.indexOf(":");
  return i > 0 ? tileKey.slice(0, i) : tileKey;
}

function legacyContentVisible(caps: MaybeCapabilities): boolean {
  return Object.entries(LEGACY_TILE_METRICS).some(([key, t]) => isTileVisibleIn(caps, key, t.metrics));
}

/** True when the brand's data feeds at least one tile of this board (always true for undeclared boards). */
export function isBoardVisible(slug: string, caps: MaybeCapabilities = getCapabilities()): boolean {
  if (!caps || ALWAYS_VISIBLE_BOARDS.has(slug)) return true;
  if (slug === LEGACY_BOARD_SLUG) return legacyContentVisible(caps);
  const spec = BOARD_SPECS[slug];
  if (!spec) return true;
  return gateBoardSpec(spec, caps).tiles.some((t) => !isActionsTile(t));
}

/**
 * Is this tileRef visible? Spec tiles and legacy Sales Deep Dive tiles by
 * their declaration; a board's actions tile with its board; an undeclared
 * tile of a declared board follows its board, and anything else is visible.
 */
export function isKnownTileVisible(tileKey: string, caps: MaybeCapabilities = getCapabilities()): boolean {
  if (!caps) return true;
  const slug = boardOf(tileKey);
  if (!isBoardVisible(slug, caps)) return false;
  const spec = BOARD_SPECS[slug];
  const specTile = spec?.tiles.find((t) => t.key === tileKey);
  if (specTile) return gateBoardSpec(spec!, caps).tiles.some((t) => t.key === tileKey);
  const legacy = LEGACY_TILE_METRICS[tileKey];
  if (legacy) return isTileVisibleIn(caps, tileKey, legacy.metrics);
  return true;
}

/** Built-in boards this brand does not see (empty in legacy mode). */
export function hiddenBoardSlugs(caps: MaybeCapabilities = getCapabilities()): string[] {
  if (!caps) return [];
  const slugs = [LEGACY_BOARD_SLUG, ...Object.keys(BOARD_SPECS)];
  return slugs.filter((s) => !isBoardVisible(s, caps));
}

/** Every declared tileRef — spec tiles, the Sales Deep Dive's tiles and its actions tile. */
export function declaredTileKeys(): string[] {
  return [
    ...Object.values(BOARD_SPECS).flatMap((s) => s.tiles.map((t) => t.key)),
    LEGACY_ACTIONS_TILE,
    ...Object.keys(LEGACY_TILE_METRICS),
  ];
}

/** Declared tiles this brand does not see (empty in legacy mode). */
export function hiddenTileKeys(caps: MaybeCapabilities = getCapabilities()): string[] {
  if (!caps) return [];
  return declaredTileKeys().filter((k) => !isKnownTileVisible(k, caps));
}

/** What GET /api/capabilities returns: null in legacy mode. */
export function capabilityView(caps: MaybeCapabilities = getCapabilities()): CapabilityView | null {
  if (!caps) return null;
  return {
    brandId: caps.brand_id,
    flags: caps.flags,
    metrics: caps.metrics,
    hiddenBoards: hiddenBoardSlugs(caps),
    hiddenTiles: hiddenTileKeys(caps),
  };
}

// ── v3 endpoints ──────────────────────────────────────────────────────────────

/**
 * Which tiles (or boards) each v3 endpoint feeds, for the endpoints that fail
 * or mean nothing on a brand whose data lacks them — web events, the site
 * probe, the stock snapshot, campaign sends. An endpoint listed here is READ
 * only while something it feeds is visible: the materialization warm-up, the
 * pulse sources and the action scans skip it otherwise, so a brand never
 * calls an endpoint its tables cannot answer. Endpoints not listed (trading,
 * forecast, targets, products, sales…) are the core every brand has and are
 * always read.
 *
 * Matched by exact path or by "prefix/" — paths are v3 sub-paths without
 * /api/v3 or /data/v3 (the BOARD_CATALOG / pulse `source.endpoint` form).
 */
type EndpointNeed = { boards?: string[]; tiles?: string[]; metrics?: string[] };
const ENDPOINT_NEEDS: ReadonlyArray<[string, EndpointNeed]> = [
  // A brand with Shopify sessions sees the Web Flow stat band and "Why net sales
  // moved" (both read from its session counts and orders); every other Web Flow
  // endpoint reads the Pixel. First match wins, so the exact paths come first.
  ["web-flow/stat-band", { tiles: ["web-flow:stat-band"] }],
  ["web-flow/rca", { tiles: ["web-flow:rca"] }],
  ["web-flow/", { tiles: ["web-flow:summary", "web-flow:mobile-experience", "web-flow:site-health", "web-flow:search", "web-flow:payment-funnel", "web-flow:product-opportunities", "web-flow:journeys"] }],
  ["inventory/", { boards: ["inventory-aging"] }],
  ["pulse/inventory", { boards: ["inventory-aging"] }],
  ["products/status", { tiles: ["sales-hourly:product-status"] }],
  ["inputs/scorecard", { tiles: ["wip:input-scorecard", "wip:inputs-vs-target"] }],
  ["customers/segments", { tiles: ["network-pulse:customer-types"] }],
  ["product/demand-calendar", { tiles: ["product-catalogue:calendar-ahead", "product-catalogue:calendar-behind"] }],
  ["campaigns", { metrics: ["campaigns.incremental_revenue"] }],
];

function needFor(path: string): EndpointNeed | null {
  const p = path.replace(/^\/+/, "").replace(/^(api|data)\/v3\//, "");
  for (const [key, need] of ENDPOINT_NEEDS) {
    if (key.endsWith("/") ? p.startsWith(key) : p === key || p.startsWith(`${key}/`) || p.startsWith(`${key}?`)) return need;
  }
  return null;
}

/**
 * Should this v3 endpoint be read for this brand? True for every endpoint in
 * legacy mode and for the core endpoints always; for a gated endpoint, true
 * while at least one board / tile it feeds is visible (or its metric is
 * available).
 */
export function isEndpointFedByBrand(path: string, caps: MaybeCapabilities = getCapabilities()): boolean {
  if (!caps) return true;
  const need = needFor(path);
  if (!need) return true;
  if (need.boards?.some((b) => isBoardVisible(b, caps))) return true;
  if (need.tiles?.some((t) => isKnownTileVisible(t, caps))) return true;
  if (need.metrics?.some((m) => isMetricAvailableIn(caps, m))) return true;
  return false;
}
