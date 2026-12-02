/**
 * Tile → pulse card mapping.
 *
 * "Create a pulse from this" on a board tile used to drop the user on an empty
 * pulse named `network-pulse:last-7-days digest`, with no cards and a machine
 * ref for a title. The tile they clicked already says what they want delivered,
 * so the pulse should arrive carrying it.
 *
 * Lives server-side because the mapping is about which R-report renders a given
 * tile, which is renderer knowledge the client has no business holding.
 *
 * Deliberately partial: a tile with no sensible report card yields no card
 * rather than a wrong one, and the composer then asks for one. Sending the
 * wrong report is worse than sending none.
 */

import { cardSpecFor, findCardByTileKey, type CardSource } from "./pulse-registry.js";
import { isBoardVisible, isKnownTileVisible } from "../boards/board-capabilities.js";

/**
 * Tiles that deliver THEMSELVES rather than a designed card.
 *
 * Checked before the registry. The registry's cards are the published set —
 * designed, named, and seeded — and they remain right for what they cover. But
 * clicking a tile is a different request: "I am looking at this table and I
 * want this table", not "give me the card someone designed off this data". So
 * a tile with a `tile:*` renderer wins here, and everything else still falls
 * through to the registry and then to the built-in reports.
 */
const TILE_RENDERERS: Record<string, { renderer: string; source: CardSource[] }> = {
  "network-pulse:snapshot": {
    renderer: "tile:sales-snapshot",
    source: [
      { endpoint: "trading/day", params: { grain: "network" } },
      { endpoint: "trading/day", params: { grain: "channel" } },
    ],
  },
};

interface TileCard {
  /** Human title for the pulse itself. */
  pulseName: string;
  /** The report to deliver, or null when no built-in renders this tile. */
  reportType: string | null;
  cardTitle: string;
  /** The registry card's spec when this tile has one — renderer, sources and
   *  schedule. Null for tiles the registry does not cover. */
  cardSpec: Record<string, unknown> | null;
}

const REPORT_TITLES: Record<string, string> = {
  R1_MORNING: "Morning Brief",
  R2_TRADING_ALERT: "Trading Alert",
  R3_CLOSE_OF_DAY: "Close of Day",
  R4_WEEKLY: "Weekly Review",
  R5_STOCK_CASH: "Stock & Cash",
  R6_DROP_PERFORMANCE: "Drop Performance",
  R7_CAMPAIGN_RESULT: "Campaign Result",
  R8_STORE_SCORECARD: "Store Scorecard",
  R9_PROFIT_PER_STORE: "Profit per store",
};

/** Exact tile refs, as passed by TileCard's `tileRef` on each board page.
 *  Every mapping must render what the tile actually shows — a store
 *  comparison tile gets the per-store scorecard, never a generic brief the
 *  user will read as a random image.
 *
 *  The first block mirrors the LIVE Sales Deep Dive board
 *  (analytics/pages/SalesBoard.tsx + analytics/components/SalesCharts.tsx —
 *  grep `tileRef=` there when tiles change); the second block keeps the
 *  legacy refs so pulses created before the board redesign still dedupe. */
const TILE_MAP: Record<string, { name: string; reportType: string | null }> = {
  // Live Sales Deep Dive tiles.
  "network-pulse:needs-you": { name: "What needs you today", reportType: "R1_MORNING" },
  "network-pulse:snapshot": { name: "Sales snapshot", reportType: "R1_MORNING" },
  "network-pulse:store-pace": { name: "Month pace by store", reportType: "R8_STORE_SCORECARD" },
  "network-pulse:store-day-grid": { name: "Store by store, day by day", reportType: "R8_STORE_SCORECARD" },
  "network-pulse:profit-per-store": { name: "Profit per store", reportType: "R9_PROFIT_PER_STORE" },
  // Weekly Review carries the category-share bars — the closest render of a
  // category mix tile.
  "network-pulse:categories": { name: "Sales by category", reportType: "R4_WEEKLY" },
  "network-pulse:hours-chart": { name: "Sales through the day", reportType: "R3_CLOSE_OF_DAY" },
  // No built-in renders these breakdowns (areas, product ranks, cohorts,
  // weekday mix, forecast) — an empty pulse (composer asks for a card) beats
  // delivering an unrelated report.
  "network-pulse:areas": { name: "Sales by area", reportType: null },
  "network-pulse:top-products": { name: "Best and worst products", reportType: null },
  "network-pulse:customer-types": { name: "Customer types", reportType: null },
  "network-pulse:weekday-chart": { name: "Weekday sales mix", reportType: null },
  "network-pulse:forward-chart": { name: "What is coming", reportType: null },
  "network-pulse:forecast-accuracy": { name: "Forecast accuracy", reportType: null },
  "network-pulse:forecast-months": { name: "Next 12 months", reportType: null },

  // Legacy refs from the pre-redesign board — kept so old pulses dedupe.
  "network-pulse:last-7-days": { name: "Last 7 days", reportType: "R4_WEEKLY" },
  "network-pulse:stores": { name: "Stores vs baseline", reportType: "R8_STORE_SCORECARD" },
  "network-pulse:hourly": { name: "Revenue by hour", reportType: "R3_CLOSE_OF_DAY" },
  "network-pulse:top-categories": { name: "Top categories", reportType: "R4_WEEKLY" },
  "network-pulse:top-areas": { name: "Top areas", reportType: null },
  "store-intelligence:comparison": { name: "Store comparison", reportType: "R8_STORE_SCORECARD" },
  "inventory-aging:by-store": { name: "Inventory aging by store", reportType: "R5_STOCK_CASH" },
  "inventory-aging:by-category": {
    name: "Inventory aging by category",
    reportType: "R5_STOCK_CASH",
  },
};

/** Board-level fallback, used when the exact tile is unknown. */
const BOARD_MAP: Record<string, { name: string; reportType: string | null }> = {
  "network-pulse": { name: "Network Pulse", reportType: "R1_MORNING" },
  "store-intelligence": { name: "Store Intelligence", reportType: "R8_STORE_SCORECARD" },
  "inventory-aging": { name: "Inventory Aging", reportType: "R5_STOCK_CASH" },
  "product-drops": { name: "Product Drops", reportType: "R6_DROP_PERFORMANCE" },
  campaigns: { name: "Campaign Readout", reportType: "R7_CAMPAIGN_RESULT" },
};

function titleCase(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * What a pulse created from this ref should start life as.
 *
 * `ref` is either a tile ref ("board-slug:tile-key") or a board slug.
 */
export function cardForRef(
  ref: string | null | undefined,
  kind: string,
  /** What the reader had on screen — collapsed sections today. */
  presentation?: Record<string, unknown> | null,
): TileCard {
  if (!ref) {
    return { pulseName: "New pulse", reportType: null, cardTitle: "", cardSpec: null };
  }

  // Brand gating (brand contract §1): a tile or board this brand's data cannot
  // feed gets no card — not a report about numbers it does not have. The
  // composer then asks for one, the same as a tile with no mapping. Never
  // taken in legacy mode.
  const refBoard = ref.includes(":") ? ref.split(":")[0]! : ref;
  if (ref.includes(":") ? !isKnownTileVisible(ref) : !isBoardVisible(refBoard)) {
    const name = TILE_MAP[ref]?.name ?? titleCase(ref.includes(":") ? ref.split(":").slice(1).join(":") : ref);
    return { pulseName: name, reportType: null, cardTitle: name, cardSpec: null };
  }

  // A tile that renders itself answers first — see TILE_RENDERERS.
  const own = ref ? TILE_RENDERERS[ref] : undefined;
  if (own) {
    const name = TILE_MAP[ref!]?.name ?? titleCase(ref!.split(":").slice(1).join(":"));
    return {
      pulseName: name,
      reportType: null,
      cardTitle: name,
      cardSpec: {
        renderer: own.renderer,
        source: own.source,
        sourceTileKey: ref,
        boardSlug: ref!.split(":")[0],
        presentation: presentation ?? null,
      },
    };
  }

  // The registry is the source of truth wherever it covers the tile. Going
  // through it means a pulse created by clicking a tile carries exactly the
  // spec a seeded pulse carries — same renderer, same sources, same schedule —
  // instead of a second, parallel answer to the same question.
  const registry = findCardByTileKey(ref);
  if (registry) {
    return {
      pulseName: registry.pulse.name,
      reportType: null,
      cardTitle: registry.card.title,
      cardSpec: cardSpecFor(registry.pulse, registry.card) as Record<string, unknown>,
    };
  }

  const exact = TILE_MAP[ref];
  if (exact) {
    return {
      pulseName: exact.name,
      reportType: exact.reportType,
      cardTitle: exact.reportType ? REPORT_TITLES[exact.reportType]! : exact.name,
      cardSpec: null,
    };
  }

  // Fall back to the board the tile belongs to, then to a readable name built
  // from the ref — never the raw ref, which is what produced titles like
  // "network-pulse:last-7-days digest".
  const boardSlug = ref.includes(":") ? ref.split(":")[0]! : ref;
  const board = BOARD_MAP[boardSlug];
  const tileKey = ref.includes(":") ? ref.split(":").slice(1).join(":") : "";

  const name = board
    ? kind === "tile" && tileKey
      ? `${titleCase(tileKey)} · ${board.name}`
      : board.name
    : titleCase(boardSlug);

  const reportType = board?.reportType ?? null;
  return {
    pulseName: name,
    reportType,
    cardTitle: reportType ? REPORT_TITLES[reportType]! : name,
    cardSpec: null,
  };
}
