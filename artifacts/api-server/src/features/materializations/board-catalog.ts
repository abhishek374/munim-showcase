/**
 * Board source catalog — canonical request paths for all built-in v3 boards.
 *
 * Each entry maps a board slug to the set of /data/v3/* endpoints it needs,
 * using the EXACT default request paths and query values the frontend hooks use.
 * Worker startup and dataVersion-change events use this to enqueue low-priority
 * warming jobs so boards are ready before anyone opens them.
 *
 * Do not alter board specs or business metrics here — this is only a catalog
 * of which endpoints back which board.
 */
import { logger } from "../../lib/logger.js";
import { enqueueJobIfSnapshotMissing } from "./store.js";
import { PRIORITY } from "./priorities.js";
import { isEndpointFedByBrand } from "../boards/board-capabilities.js";
import { brandKeyPrefix } from "../../lib/brand-profile.js";

/**
 * Snapshot-key namespace: "" in legacy mode (keys unchanged byte for byte),
 * "brand:<brand_id>:" with a brand folder. Dev and prod share one Neon and one
 * bucket credential, and the read-through stale chain serves the newest
 * READABLE row for a key regardless of data version — so without this a
 * brand-mode deployment's payloads could surface as "previous data" on a
 * legacy one (and the reverse). Every snapshot key goes through here.
 */
export function snapshotKeyPrefix(): string {
  return brandKeyPrefix();
}

/**
 * The same namespace for the schedule tables (refresh_window, board_generation):
 * their board_slug column carries `brand:<id>:<slug>` for a brand, so two
 * brands' daily windows and generations of the same board never share a claim
 * (multi-brand). The demo's slugs are unchanged. Applied at the SQL boundary
 * (scheduler.ts, generations.ts); rows read back are stripped again.
 */
export function nsSlug(slug: string): string {
  return slug.startsWith("brand:") ? slug : snapshotKeyPrefix() + slug;
}
export function unNsSlug(slug: string): string {
  const m = /^brand:[^:]+:(.*)$/.exec(slug);
  return m ? m[1]! : slug;
}

export { brandOfKey } from "../../lib/brand-context.js";

export interface BoardEndpoint {
  /** Sub-path after /data/v3/ (must match ALLOWED set in routes/v3.ts) */
  path: string;
  /** Sorted query params (empty string if none) */
  query: string;
}

interface V3StoreDescriptor {
  storeId: string;
  storeType: string;
}

interface V3BoardMetadata {
  latest: string | null;
  stores: V3StoreDescriptor[];
}

const boardMetadataByVersion = new Map<string, V3BoardMetadata>();

export interface WarmingResult {
  queued: number;
  total: number;
}

// NOTE (P1 / G5): "sales-hourly"'s hourly/today and products/status entries
// below still warm nowHour=16 rather than a live currentIstHour(). That 16
// is not a leftover default — it is board-specs.ts's NOW_HOUR constant,
// baked directly into this board's tile params AND its prose copy ("the
// board stands at 16:00 — hours before it have happened"). The frontend
// (SpecBoard.tsx) has no independent nowHour of its own; it only forwards
// whatever the served spec supplies, so the real request the board issues
// is always nowHour=16 today, board-specs.ts is explicitly out of scope for
// P1 ("do not change board specs, metrics"), and warming at a live hour here
// would desynchronize the warmed key from the key the board actually
// requests — a regression, not a fix. ist-time.ts's currentIstHour()
// (clamped to [10, 21], matching the data-service's nowHour bounds) is
// ready to wire in here once board-specs.ts's fixed cutoff is intentionally
// made dynamic; until then this stays pinned at 16 to match the spec.
export const BOARD_CATALOG: Record<string, BoardEndpoint[]> = {
  "network-pulse": [
    { path: "meta", query: "" },
    { path: "trading/day", query: "grain=network" },
    { path: "trading/day", query: "grain=channel" },
    { path: "trading/day", query: "grain=store" },
    { path: "forecast/network", query: "horizon=forward" },
    { path: "forecast/stores", query: "horizon=all" },
    { path: "targets", query: "" },
    { path: "sales/categories", query: "days=65" },
    { path: "products/movers", query: "channel=all&rankDays=30&limit=8" },
    { path: "trading/hour", query: "" },
  ],
  "sales-hourly": [
    { path: "meta", query: "" },
    { path: "trading/day", query: "grain=network" },
    { path: "trading/day", query: "grain=channel" },
    { path: "hourly/today", query: "nowHour=16" },
    { path: "products/status", query: "nowHour=16" },
    { path: "forecast/stores", query: "horizon=all" },
  ],
  "inventory-aging": [
    { path: "meta", query: "" },
    { path: "inventory/stat-band", query: "" },
    { path: "inventory/summary", query: "limit=20" },
    { path: "inventory/scorecard", query: "" },
    { path: "inventory/stockouts", query: "section=all" },
    { path: "inventory/transfers", query: "page=1&page_size=200" },
    { path: "inventory/cover", query: "" },
    { path: "inventory/dead-stock", query: "" },
    { path: "inventory/index", query: "salesWindow=7" },
    { path: "inventory/ageing-gmroi", query: "" },
  ],
  "product-catalogue": [
    { path: "product/catalog", query: "" },
    { path: "product/top-sellers", query: "" },
    { path: "product/winners-losers", query: "" },
    { path: "product/sku-maturity", query: "" },
    { path: "product/attributes", query: "" },
    { path: "product/demand-calendar", query: "" },
    { path: "product/exceptions", query: "" },
  ],
  "web-flow": [
    { path: "web-flow/stat-band", query: "" },
    { path: "web-flow/summary", query: "" },
    { path: "web-flow/rca", query: "" },
    { path: "web-flow/mobile-experience", query: "" },
    { path: "web-flow/site-health", query: "" },
    { path: "web-flow/search", query: "" },
    { path: "web-flow/payment-funnel", query: "" },
    { path: "web-flow/product-opportunities", query: "" },
    { path: "web-flow/journeys", query: "" },
  ],
  wip: [{ path: "inputs/scorecard", query: "days=7" }],
};

const STATIC_SINGLE_FILTER_VARIANTS: Record<string, BoardEndpoint[]> = {
  "network-pulse": [],
  "sales-hourly": [],
  "inventory-aging": [
    { path: "inventory/stockouts", query: "section=out" },
    { path: "inventory/stockouts", query: "section=thin" },
    { path: "inventory/index", query: "salesWindow=15" },
    { path: "inventory/index", query: "salesWindow=30" },
  ],
  // Product-board controls switch panes already included in these endpoint
  // payloads, so one snapshot covers every current one-level filter value.
  "product-catalogue": [],
  // web-flow/product-opportunities' Yesterday/7D/30D control is a real
  // date_range.lastNDays change server-side (product_opportunity_score
  // recomputes the whole ranking per period, not just which rows are shown
  // — see web_flow_routes.py), so each period is its own snapshot; 30 is
  // already covered by the default (query="") entry above.
  "web-flow": [
    { path: "web-flow/product-opportunities", query: "days=1" },
    { path: "web-flow/product-opportunities", query: "days=7" },
    // web-flow/journeys' 7D/14D/28D window is likewise a real server-side
    // recompute (the whole session set changes); 7 is the default entry
    // above. The event dropdown is one-of-nine and re-cuts everything, so
    // it is left to the live path rather than 27 snapshots.
    { path: "web-flow/journeys", query: "days=14" },
    { path: "web-flow/journeys", query: "days=28" },
  ],
};

function endpoint(path: string, params: Record<string, string | number>): BoardEndpoint {
  const query = new URLSearchParams(
    Object.entries(params).map(([key, value]) => [key, String(value)]),
  );
  query.sort();
  return { path, query: query.toString() };
}

export function getBoardWarmEndpoints(
  boardSlug: string,
  stores: V3StoreDescriptor[] = [],
  latest: string | null = null,
): BoardEndpoint[] {
  const defaults = BOARD_CATALOG[boardSlug] ?? [];
  const staticVariants = STATIC_SINGLE_FILTER_VARIANTS[boardSlug] ?? [];
  const dynamicVariants: BoardEndpoint[] = [];

  if (boardSlug === "network-pulse" && latest) {
    for (const { from, to } of compactWindows(latest)) {
      dynamicVariants.push(endpoint("customers/segments", { from, to }));
    }
  }
  if (boardSlug === "sales-hourly") {
    for (const store of stores) {
      dynamicVariants.push(
        endpoint("products/status", { nowHour: 16, store_id: store.storeId }),
      );
    }
  }
  if (boardSlug === "inventory-aging") {
    for (const store of stores.filter((candidate) => candidate.storeType === "physical")) {
      dynamicVariants.push(endpoint("inventory/cover", { store_id: store.storeId }));
      dynamicVariants.push(endpoint("inventory/dead-stock", { store_id: store.storeId }));
    }
  }

  const unique = new Map<string, BoardEndpoint>();
  for (const candidate of [...defaults, ...staticVariants, ...dynamicVariants]) {
    // Brand capability gating: never warm an endpoint only hidden tiles read
    // (all endpoints pass in legacy mode).
    if (!isEndpointFedByBrand(candidate.path)) continue;
    unique.set(buildCanonicalKey(candidate.path, candidate.query), candidate);
  }
  return [...unique.values()];
}

function addDays(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function compactWindows(latest: string): Array<{ from: string; to: string }> {
  const monthStart = `${latest.slice(0, 7)}-01`;
  const previousMonthEnd = addDays(monthStart, -1);
  const previousMonthStart = `${previousMonthEnd.slice(0, 7)}-01`;
  return [
    { from: latest, to: latest },
    { from: addDays(latest, -6), to: latest },
    { from: addDays(latest, -29), to: latest },
    { from: monthStart, to: latest },
    { from: previousMonthStart, to: previousMonthEnd },
  ];
}

async function fetchBoardMetadata(dataVersion: string): Promise<V3BoardMetadata> {
  const metaKey = snapshotKeyPrefix() + dataVersion;
  const cached = boardMetadataByVersion.get(metaKey);
  if (cached) return cached;

  const base = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";
  const response = await fetch(`${base}/data/v3/meta`, {
    headers: { "X-Data-Version": dataVersion },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Data Service meta returned HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    latest?: string;
    stores?: V3StoreDescriptor[];
  };
  const metadata = {
    latest: payload.latest ?? null,
    stores: payload.stores ?? [],
  };
  boardMetadataByVersion.set(metaKey, metadata);
  return metadata;
}

export async function getBoardWarmEndpointsForDataVersion(
  boardSlug: string,
  dataVersion: string,
): Promise<BoardEndpoint[]> {
  const needsMetadata =
    boardSlug === "network-pulse" ||
    boardSlug === "sales-hourly" ||
    boardSlug === "inventory-aging";
  const metadata = needsMetadata
    ? await fetchBoardMetadata(dataVersion)
    : { latest: null, stores: [] };
  return getBoardWarmEndpoints(boardSlug, metadata.stores, metadata.latest);
}

/** Build the canonical key for a v3 endpoint (path + sorted query). */
export function buildCanonicalKey(path: string, query: string): string {
  return snapshotKeyPrefix() + (query ? `v3:${path}?${query}` : `v3:${path}`);
}

/**
 * Enqueue low-priority warming jobs for all board catalog endpoints at the
 * given dataVersion. Idempotent — the job table's partial unique index ensures
 * at most one active job per (canonicalKey, dataVersion).
 */
export async function enqueueWarmingJobs(
  dataVersion: string,
  businessDate: string | null = null,
  options: {
    boardSlugs?: string[];
    priority?: number;
    includeSingleFilterVariants?: boolean;
    failOnDiscoveryError?: boolean;
  } = {},
): Promise<WarmingResult> {
  const boardSlugs = options.boardSlugs ?? Object.keys(BOARD_CATALOG);
  const includeSingleFilterVariants = options.includeSingleFilterVariants ?? true;
  let metadata: V3BoardMetadata = { latest: null, stores: [] };
  if (
    includeSingleFilterVariants &&
    boardSlugs.some(
      (slug) =>
        slug === "network-pulse" ||
        slug === "sales-hourly" ||
        slug === "inventory-aging",
    )
  ) {
    try {
      metadata = await fetchBoardMetadata(dataVersion);
    } catch (err) {
      if (options.failOnDiscoveryError) throw err;
      logger.warn({ err, dataVersion }, "Store-level cache discovery failed");
    }
  }

  let count = 0;
  const plan: Array<{
    slug: string;
    endpoint: BoardEndpoint;
    isDefault: boolean;
  }> = [];
  for (const slug of boardSlugs) {
    // Both paths apply the brand's capability gate: the defaults-only path
    // (MATERIALIZATION_STARTUP_WARM=defaults, the startup warm) used to read
    // BOARD_CATALOG raw, so a brand with no stock or web events queued the
    // hidden Inventory & Cash and Web Flow endpoints at every boot and 11 of
    // those jobs failed (2-Oct-2026). Every endpoint passes in legacy mode.
    const endpoints = includeSingleFilterVariants
      ? getBoardWarmEndpoints(slug, metadata.stores, metadata.latest)
      : (BOARD_CATALOG[slug] ?? []).filter((ep) => isEndpointFedByBrand(ep.path));
    for (const ep of endpoints) {
      const canonicalKey = buildCanonicalKey(ep.path, ep.query);
      const isDefault = (BOARD_CATALOG[slug] ?? []).some(
        (candidate) => buildCanonicalKey(candidate.path, candidate.query) === canonicalKey,
      );
      plan.push({ slug, endpoint: ep, isDefault });
    }
  }
  // All visible card defaults are queued before filter variants so a fresh demo
  // becomes usable quickly even when dozens of store-level views are warming.
  plan.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

  for (const { slug, endpoint: ep, isDefault } of plan) {
    const canonicalKey = buildCanonicalKey(ep.path, ep.query);
    try {
      const jobId = await enqueueJobIfSnapshotMissing({
        kind: "v3-endpoint",
        canonicalKey,
        dataVersion,
        descriptor: { path: ep.path, query: ep.query, boardSlug: slug, businessDate },
        priority: (options.priority ?? PRIORITY.VARIANTS) + (isDefault ? 0 : 5),
      });
      if (jobId) count++;
    } catch (err) {
      // Non-fatal: log and continue
      logger.warn({ err, canonicalKey, dataVersion }, "Failed to enqueue warming job");
    }
  }
  logger.info(
    { count, total: plan.length, dataVersion, boardSlugs },
    "Board warming jobs enqueued",
  );
  return { queued: count, total: plan.length };
}
