/**
 * The pulse registry — one declaration per pulse, and the single place that
 * knows how to render any card.
 *
 * This exists so a pulse is not something a person assembles in the UI and then
 * has to re-assemble identically somewhere else. A registry entry carries
 * everything three different consumers need:
 *
 *   the digest      seeded into `pulse` / `pulse_card`, so a published pulse
 *                   appears in the Pulse Digest and the Pulses config screen
 *                   without anyone adding it by hand
 *   the scheduler   `cron` + `timezone`, so whatever triggers it — the built-in
 *                   dispatcher, or an external cron, or a one-off CLI run —
 *                   fires on the same schedule
 *   the renderer    `renderer` names an entry in RENDERERS below, so a
 *                   trigger that knows only the card's id can produce exactly
 *                   the card the digest shows. Nothing about a card lives in
 *                   the caller.
 *   the data        `source` is a list of { endpoint, params } — URLs, never a
 *                   function name, a module path or a dataset key. This is what
 *                   makes a pulse triggerable by anything: cron, batch, browser
 *                   and test all issue the same request and get the same
 *                   numbers, with no shared process and no imports. It is also
 *                   the cache key — materialization_snapshot keys on
 *                   "v3:<path>?<sorted query>", so two cards asking the same
 *                   question compute once. And it recomputes: a spec naming a
 *                   URL fetches tomorrow's data tomorrow, where a spec holding
 *                   rows is frozen at creation and goes quietly stale.
 *
 * The contract: every renderer takes its model and nothing else. No renderer
 * reads the clock, a request, or a session. Given the same model it returns the
 * same bytes, which is what lets the digest and a WhatsApp send be one picture
 * rather than two that agree.
 *
 * The self-check every card has to pass: could a cron with no browser, no
 * session and no access to this repo render this card from its cardSpec alone?
 * If the answer needs a script on someone's disk, the spec is incomplete.
 */

import { renderLiveNetworkNow, type LiveNetworkModel, type LiveNetworkPresentation } from "./cards/live-network-now.js";
import { renderEveryStoreStatus, type EveryStoreStatusModel } from "./cards/every-store-status.js";
import { renderMorningBriefOverall, type MorningBriefOverallModel } from "./cards/morning-brief-overall.js";
import {
  renderMorningBriefScorecard,
  type MorningBriefScorecardModel,
} from "./cards/morning-brief-scorecard.js";
import { renderProductHealth } from "./cards/product-health.js";
import { renderProductMaturity } from "./cards/product-maturity.js";
import { renderProductContributors } from "./cards/product-contributors.js";
import { renderProductCategory } from "./cards/product-category.js";
import {
  renderTileSalesSnapshot,
  type SnapshotPresentation,
  type TileSalesSnapshotModel,
} from "./cards/tile-sales-snapshot.js";
import { renderInventoryHealth, type InventoryModel } from "./cards/inventory-health.js";
import { renderInventoryMisses } from "./cards/inventory-misses.js";
import type { ProductModel } from "./cards/product-shared.js";
import { renderWaVariant } from "./report-renderer.js";
import {
  toWaVariant as liveWatchToWaVariant,
  webLiveWatchText,
  type WebLiveWatchModel,
} from "./cards/web-flow-live-watch.js";
import {
  toWaVariant as closeToWaVariant,
  websiteCloseText,
  type WebsiteCloseModel,
} from "./cards/web-flow-close.js";
import {
  renderActionsAcrossBoards,
  actionsAcrossBoardsText,
  type ActionsAcrossBoardsModel,
  type ActionsPresentation,
} from "./cards/actions-across-boards.js";

// ── Renderers ────────────────────────────────────────────────────────────────

/**
 * Every card this system can draw, keyed by the string stored in
 * `pulse_card.card_spec.renderer`. A card row in the database is only ever a
 * pointer into this map plus the query that builds its model.
 */
export const RENDERERS = {
  // Honors presentation.hideSections — a card copy that hid its hourly band
  // stays hidden on every PNG surface (send, test-send, wa-preview).
  "live:network-now": (m: unknown, p?: unknown) =>
    renderLiveNetworkNow(m as LiveNetworkModel, p as LiveNetworkPresentation | undefined),
  "live:every-store": (m: unknown) => renderEveryStoreStatus(m as EveryStoreStatusModel),
  "brief:overall": (m: unknown) => renderMorningBriefOverall(m as MorningBriefOverallModel),
  "brief:scorecard": (m: unknown) => renderMorningBriefScorecard(m as MorningBriefScorecardModel),
  "product:health": (m: unknown) => renderProductHealth(m as ProductModel),
  "product:maturity": (m: unknown) => renderProductMaturity(m as ProductModel),
  "product:contributors": (m: unknown) => renderProductContributors(m as ProductModel, "contributors"),
  "product:gainers": (m: unknown) => renderProductContributors(m as ProductModel, "gainers"),
  "product:decliners": (m: unknown) => renderProductContributors(m as ProductModel, "decliners"),
  "product:category": (m: unknown) => renderProductCategory(m as ProductModel),
  "inventory:health": (m: unknown) => renderInventoryHealth(m as InventoryModel),
  // The board tile itself, not a designed card. Takes presentation because a
  // reader who collapsed a section expects it collapsed in the card.
  "tile:sales-snapshot": (m: unknown, p?: unknown) =>
    renderTileSalesSnapshot(m as TileSalesSnapshotModel, p as SnapshotPresentation | undefined),
  "inventory:misses": (m: unknown) => renderInventoryMisses(m as InventoryModel),
  // Both Web Flow pulses are WhatsApp-TEXT-first (see each card's own doc
  // comment) — the PNG is an optional visual companion, built from the same
  // model via the generic phone-card renderer, never a bespoke drawing.
  "web-flow:live-watch": (m: unknown) => renderWaVariant(liveWatchToWaVariant(m as WebLiveWatchModel)),
  "web-flow:close": (m: unknown) => renderWaVariant(closeToWaVariant(m as WebsiteCloseModel)),
  // The cross-board actions list, WhatsApp-text-first (cards/actions-across-boards.ts);
  // presentation.boards scopes a copy of the pulse to one board's subscribers.
  "actions:across-boards": (m: unknown, p?: unknown) =>
    renderActionsAcrossBoards(m as ActionsAcrossBoardsModel, p as ActionsPresentation | undefined),
} as const;

export type RendererKey = keyof typeof RENDERERS;

export function isRendererKey(key: string): key is RendererKey {
  return key in RENDERERS;
}

/**
 * Per-renderer WhatsApp caption text, for the registry cards whose real
 * deliverable is the message text rather than the PNG (see
 * cards/web-flow-live-watch.ts / cards/web-flow-close.ts). A renderer with no
 * entry here keeps the existing behaviour of captioning with the card's own
 * title — this is additive, not a replacement for that fallback.
 */
const CAPTION_BUILDERS: Partial<Record<RendererKey, (m: unknown, p?: unknown) => string>> = {
  "web-flow:live-watch": (m: unknown) => webLiveWatchText(m as WebLiveWatchModel),
  "web-flow:close": (m: unknown) => websiteCloseText(m as WebsiteCloseModel),
  "actions:across-boards": (m: unknown, p?: unknown) =>
    actionsAcrossBoardsText(m as ActionsAcrossBoardsModel, p as ActionsPresentation | undefined),
};

/** The WhatsApp caption for a registry card, or null when the renderer has
 *  no dedicated caption builder (caller falls back to the card's title). */
export function captionForRegistryCard(renderer: string, model: unknown, presentation?: unknown): string | null {
  if (!isRendererKey(renderer)) return null;
  const build = CAPTION_BUILDERS[renderer];
  return build ? build(model, presentation) : null;
}

/**
 * Draw one card. The only entry point a scheduler needs.
 *
 * An unknown renderer draws NOTHING and says so. It must never fall back to a
 * built-in report: silently substituting a different card is precisely the bug
 * this registry replaces, and a card that quietly becomes the Morning Brief is
 * indistinguishable afterwards from one that was always meant to be.
 */
/**
 * `presentation` is what the reader had on screen when the card was made —
 * collapsed sections today. Passed separately from the model, never folded
 * into it: the model is the numbers, presentation is how they were being
 * looked at, and mixing them is how layout leaks into a model two different
 * surfaces share. Renderers with no use for it ignore the argument.
 */
export function renderPulseCard(
  renderer: string,
  model: unknown,
  presentation?: unknown,
): Buffer {
  if (!isRendererKey(renderer)) {
    throw new Error(
      `Unknown pulse renderer "${renderer}". Known: ${Object.keys(RENDERERS).join(", ")}`,
    );
  }
  // Widened only here. RENDERERS stays `as const` so RendererKey is a literal
  // union and a typo in a PulseCardDef fails to compile; most renderers ignore
  // the second argument, which a union of their exact signatures would reject.
  const draw = RENDERERS[renderer] as (m: unknown, p?: unknown) => Buffer;
  return draw(model, presentation);
}

// ── Declarations ─────────────────────────────────────────────────────────────

export interface PulseCardDef {
  /** Stable id within the pulse — matches the card ids in the design spec. */
  id: string;
  title: string;
  renderer: RendererKey;
  /**
   * The board tile this card was copied from, so the digest can offer a
   * drill-down and so a reader can find where a number came from. Null where no
   * shipped tile carries the card's columns.
   */
  sourceTileKey: string | null;
  /**
   * Where the numbers come from: production HTTP endpoints with query params,
   * in the order the renderer needs them. Paths are relative to /api/v3.
   *
   * Never a dataset key or a builder name. If a card needs numbers that are not
   * served yet, the fix is to add the v3 endpoint — the same work, but the
   * result is independently reachable, cached and testable.
   */
  source: CardSource[];
  /**
   * A short qualifier shown beside the run time in the card's header — how the
   * card is ordered or scoped, where that is not obvious from the title.
   * "worst-first" tells a reader the top row is the one to look at; without it
   * a ranked table reads as an arbitrary list.
   */
  subtitle?: string;
  /**
   * The card header's colour. Presentation, and deliberately declared rather
   * than derived: alternating by position would reshuffle every card's colour
   * the moment one is added, and colour is how a reader recognises a card they
   * look at every morning.
   */
  accent?: "primary" | "ink";
  /**
   * How the reader was looking at it — collapsed sections today, filters later.
   * Presentation, never numbers: it changes what is drawn, not what is true, so
   * it travels beside the model rather than inside it.
   */
  presentation?: Record<string, unknown>;
  order: number;
}

/** One request a card makes. `endpoint` is a v3 path without the /api/v3 prefix. */
export interface CardSource {
  endpoint: string;
  params?: Record<string, string | number>;
}

export interface PulseDef {
  /** Matches the design spec's set id. Stable across renames. */
  id: string;
  name: string;
  /** Human cadence, stored on `pulse.cadence`. */
  cadence: "hourly" | "daily" | "weekly";
  /**
   * Five-field cron, in `timezone`. This is the field an external scheduler
   * reads; nothing else here implies a schedule.
   */
  cron: string;
  /** Stored on `pulse.send_time`; the hour the daily ones go out. */
  sendTime: string;
  timezone: string;
  /** Board the pulse hangs off, for the digest's "Open board" action. */
  boardSlug: string;
  /** Whether WhatsApp delivery is on by default when published. */
  whatsappEnabled: boolean;
  /**
   * Where this pulse sits on the digest, top to bottom.
   *
   * Declared rather than alphabetical: the digest is read top-down in the
   * morning, so the order is an editorial decision about what to look at first,
   * and "Inventory & Cash" sorting above "Sales · Live" because I comes before
   * S is not one. Ties fall back to the name so the list can never reshuffle
   * between reads.
   */
  order: number;
  cards: PulseCardDef[];
  /**
   * Hourly-only: suppress a send when nothing material changed since the
   * last one that actually went out — see cards/web-flow-live-watch.ts's
   * `hasMaterialChange` for the comparator and scheduler.ts's dispatchPulse
   * for where this is consulted. Undeclared (the default) means "always
   * send on schedule", the behaviour every existing pulse keeps.
   */
  materialChangeGate?: boolean;
}

/**
 * The four designed pulses.
 *
 * Send times are the design's own: the two 08:00 pulses go out together after
 * the previous day has closed, Inventory runs an hour earlier so a stock action
 * can be taken before stores open, and Live runs every hour during trading.
 *
 * `0 10-20 * * *` rather than `0 * * * *` for Live: the hourly data only exists
 * for trading hours, and a pulse that fires at 03:00 to report nothing is the
 * "would you notice if it stopped arriving?" test failing on day one.
 */
export const PULSES: PulseDef[] = [
  {
    id: "live",
    order: 0,
    name: "Sales · Live",
    cadence: "hourly",
    cron: "0 10-20 * * *",
    // The first hour it sends, matching the cron above. Not the literal string
    // "hourly": this lands in pulse.send_time, a time column every reader
    // formats as one, and the cadence already says how often it repeats.
    sendTime: "10:00",
    timezone: "Asia/Kolkata",
    boardSlug: "sales-hourly",
    whatsappEnabled: true,
    cards: [
      {
        id: "ln",
        title: "Live · Network now",
        renderer: "live:network-now",
        sourceTileKey: "sales-hourly:now-band",
        source: [
          { endpoint: "hourly/today", params: { nowHour: 16 } },
          { endpoint: "targets" },
        ],
        order: 0,
      },
      {
        id: "ls",
        title: "Every store · current status",
        subtitle: "worst-first",
        accent: "ink",
        renderer: "live:every-store",
        sourceTileKey: "sales-hourly:stores-now",
        source: [
          { endpoint: "trading/hour", params: { grain: "store" } },
          // Today's per-store forecast, and the network's intraday shape that
          // each store borrows — trading/hour carries actuals only.
          { endpoint: "trading/day", params: { grain: "store", days: 2 } },
          { endpoint: "hourly/today", params: { nowHour: 16 } },
          { endpoint: "forecast/stores", params: { horizon: "all" } },
          { endpoint: "targets" },
          { endpoint: "meta" },
        ],
        order: 1,
      },
    ],
  },
  {
    id: "brief",
    order: 1,
    name: "Sales · Morning Brief",
    cadence: "daily",
    cron: "0 8 * * *",
    sendTime: "08:00",
    timezone: "Asia/Kolkata",
    boardSlug: "network-pulse",
    whatsappEnabled: true,
    cards: [
      {
        id: "bn",
        title: "Morning Brief · Overall",
        renderer: "brief:overall",
        sourceTileKey: "network-pulse:snapshot",
        source: [
          { endpoint: "trading/day", params: { grain: "store", days: 60 } },
          // horizon "all", matching the board's own useV3ForecastStores("all").
          // "forward" returns future days only and cannot give the share of the
          // month already gone.
          { endpoint: "forecast/stores", params: { horizon: "all" } },
          { endpoint: "targets" },
          // Store names — trading/day carries ids only.
          { endpoint: "meta" },
        ],
        order: 0,
      },
      {
        id: "bs",
        title: "Store scorecard",
        renderer: "brief:scorecard",
        sourceTileKey: "network-pulse:store-pace",
        source: [
          { endpoint: "trading/day", params: { grain: "store", days: 60 } },
          // horizon "all", matching the board's own useV3ForecastStores("all").
          // "forward" returns future days only and cannot give the share of the
          // month already gone.
          { endpoint: "forecast/stores", params: { horizon: "all" } },
          { endpoint: "targets" },
          // Store names — trading/day carries ids only.
          { endpoint: "meta" },
        ],
        order: 1,
      },
    ],
  },
  {
    id: "product",
    order: 2,
    name: "Product & Drops",
    cadence: "daily",
    cron: "0 8 * * *",
    sendTime: "08:00",
    timezone: "Asia/Kolkata",
    boardSlug: "product-catalogue",
    whatsappEnabled: true,
    cards: [
      {
        id: "ph",
        title: "Catalogue health",
        renderer: "product:health",
        sourceTileKey: "product-catalogue:catalog-pulse",
        source: [{ endpoint: "product/catalog" }],
        order: 0,
      },
      {
        id: "pm",
        title: "SKU maturity",
        renderer: "product:maturity",
        sourceTileKey: "product-catalogue:sku-maturity",
        source: [{ endpoint: "product/sku-maturity" }],
        order: 1,
      },
      {
        id: "pc",
        title: "Top contributors yesterday",
        renderer: "product:contributors",
        sourceTileKey: "product-catalogue:top-sellers",
        source: [{ endpoint: "product/top-sellers" }],
        order: 2,
      },
      {
        id: "pg",
        title: "Top gainers yesterday",
        renderer: "product:gainers",
        sourceTileKey: "product-catalogue:winners-losers",
        // top-sellers, not winners-losers: only it carries units AND price, so
        // only it yields the rupee delta the floor filter is defined on.
        source: [{ endpoint: "product/top-sellers" }],
        order: 3,
      },
      {
        id: "pd",
        title: "Top decliners yesterday",
        renderer: "product:decliners",
        sourceTileKey: "product-catalogue:winners-losers",
        source: [{ endpoint: "product/top-sellers" }],
        order: 4,
      },
      {
        id: "pk",
        title: "Category performance",
        renderer: "product:category",
        sourceTileKey: "product-catalogue:attributes",
        source: [{ endpoint: "sales/categories", params: { days: 30 } }],
        order: 5,
      },
    ],
  },
  {
    id: "inv",
    order: 3,
    name: "Inventory & Cash",
    cadence: "daily",
    // 07:00, an hour before the sales pulses: a stock-out found at seven can
    // still be moved between stores before they open. The same finding at nine
    // is a note for tomorrow.
    cron: "0 7 * * *",
    sendTime: "07:00",
    timezone: "Asia/Kolkata",
    boardSlug: "inventory-aging",
    whatsappEnabled: true,
    cards: [
      {
        id: "ia",
        title: "Working-capital health",
        renderer: "inventory:health",
        sourceTileKey: "inventory-aging:scorecard",
        source: [
          { endpoint: "inventory/stat-band" },
          { endpoint: "inventory/scorecard" },
        ],
        order: 0,
      },
      {
        id: "im",
        title: "Today's biggest availability misses",
        renderer: "inventory:misses",
        sourceTileKey: "inventory-aging:stockouts",
        source: [{ endpoint: "inventory/stockouts" }],
        order: 1,
      },
    ],
  },
  {
    id: "web-flow-live",
    order: 4,
    name: "Web Live Watch",
    cadence: "hourly",
    // Same trading-hours window as "live" above. Note: web-flow/stat-band's
    // NOW_HOUR is hardcoded to 16 in the data service today (matches the
    // Sales Live board's own MVP clock — see web_flow_routes.py's own
    // comment) — every fire of this cron reads "as of 4 PM" until that
    // becomes a live parameter, not a limitation this pulse invented.
    cron: "0 10-20 * * *",
    sendTime: "10:00",
    timezone: "Asia/Kolkata",
    boardSlug: "web-flow",
    whatsappEnabled: true,
    // "Is something breaking right now?" — send only when the read actually
    // moved since the last send that went out; see cards/web-flow-live-
    // watch.ts's hasMaterialChange.
    materialChangeGate: true,
    cards: [
      {
        id: "wlw",
        title: "Web Live Watch",
        renderer: "web-flow:live-watch",
        sourceTileKey: "web-flow:stat-band",
        source: [
          { endpoint: "web-flow/stat-band" },
          { endpoint: "web-flow/rca" },
          { endpoint: "web-flow/summary" },
        ],
        order: 0,
      },
    ],
  },
  {
    id: "web-flow-close",
    order: 5,
    name: "Website Performance Close",
    cadence: "daily",
    // Same slot as the other daily closes — the previous day is fully
    // settled by 08:00 Asia/Kolkata.
    cron: "0 8 * * *",
    sendTime: "08:00",
    timezone: "Asia/Kolkata",
    boardSlug: "web-flow",
    whatsappEnabled: true,
    cards: [
      {
        id: "wpc",
        title: "Website Performance Close",
        renderer: "web-flow:close",
        sourceTileKey: "web-flow:rca",
        source: [
          { endpoint: "web-flow/rca" },
          { endpoint: "web-flow/summary" },
        ],
        order: 0,
      },
    ],
  },
  {
    id: "actions-across-boards",
    order: 6,
    name: "Actions across boards",
    cadence: "daily",
    // After the boards' own 08:00 closes have gone out — this is the roll-up
    // of what they flagged, and its recipients are the people who act on it.
    cron: "30 8 * * *",
    sendTime: "08:30",
    timezone: "Asia/Kolkata",
    // The digest's "Open board" points at the board the roll-up sits under in
    // the sidebar; the message itself names every board it read.
    boardSlug: "network-pulse",
    whatsappEnabled: true,
    cards: [
      {
        id: "aab",
        title: "Actions across boards",
        renderer: "actions:across-boards",
        sourceTileKey: "network-pulse:needs-you",
        // The same endpoints the four boards' flagging scans read — nothing
        // else, so the card can never say something a board does not.
        source: [
          { endpoint: "meta" },
          { endpoint: "trading/day", params: { grain: "store" } },
          { endpoint: "trading/day", params: { grain: "network" } },
          { endpoint: "forecast/network", params: { horizon: "forward" } },
          { endpoint: "forecast/stores", params: { horizon: "all" } },
          { endpoint: "targets" },
          { endpoint: "product/exceptions" },
          { endpoint: "inventory/summary", params: { limit: 20 } },
          { endpoint: "web-flow/summary" },
          // The insight ledger: lifecycle, signature, what was last sent — so
          // the daily send lists only what is new, changed or recovered.
          { endpoint: "ledger:actions", params: { boards: "network-pulse,product-catalogue,inventory-aging,web-flow" } },
        ],
        subtitle: "new, changed and recovered since the last send",
        presentation: { mode: "delta" },
        order: 0,
      },
    ],
  },
  {
    id: "actions-across-boards-weekly",
    order: 7,
    name: "Actions across boards · weekly roll-up",
    cadence: "weekly",
    // Monday 09:00 IST (weekly + days "*" = Monday in the scheduler): the
    // whole open list once a week, for the review — the daily copy above only
    // carries what moved.
    cron: "0 9 * * 1",
    sendTime: "09:00",
    timezone: "Asia/Kolkata",
    boardSlug: "network-pulse",
    whatsappEnabled: true,
    cards: [
      {
        id: "aab-week",
        title: "Actions across boards · everything open",
        renderer: "actions:across-boards",
        sourceTileKey: "network-pulse:needs-you",
        source: [
          { endpoint: "meta" },
          { endpoint: "trading/day", params: { grain: "store" } },
          { endpoint: "trading/day", params: { grain: "network" } },
          { endpoint: "forecast/network", params: { horizon: "forward" } },
          { endpoint: "forecast/stores", params: { horizon: "all" } },
          { endpoint: "targets" },
          { endpoint: "product/exceptions" },
          { endpoint: "inventory/summary", params: { limit: 20 } },
          { endpoint: "web-flow/summary" },
          { endpoint: "ledger:actions", params: { boards: "network-pulse,product-catalogue,inventory-aging,web-flow" } },
        ],
        subtitle: "band first, rupees within the band",
        presentation: { mode: "all" },
        order: 0,
      },
    ],
  },
];

/** Look up a pulse and one of its cards by their registry ids. */
export function findCard(pulseId: string, cardId: string): { pulse: PulseDef; card: PulseCardDef } | null {
  const pulse = PULSES.find((p) => p.id === pulseId);
  const card = pulse?.cards.find((c) => c.id === cardId);
  return pulse && card ? { pulse, card } : null;
}

/**
 * What gets written to `pulse_card.card_spec`.
 *
 * Deliberately a plain object with no functions in it: the row has to survive a
 * round trip through Postgres and still tell a scheduler everything it needs.
 */
/**
 * The registry card a board tile maps to, if any.
 *
 * This is what stops "create a pulse from this tile" in the UI from producing
 * a DIFFERENT card than the seeded pulse for the same tile. One declaration,
 * both paths — otherwise a hand-made pulse and a seeded one render differently
 * from the same source and nobody can say which is right.
 *
 * First match wins. A tile feeding several cards (top-products feeds three)
 * yields the first declared, which is the one whose title names the tile.
 */
export function findCardByTileKey(
  tileKey: string,
): { pulse: PulseDef; card: PulseCardDef } | null {
  for (const pulse of PULSES) {
    for (const card of pulse.cards) {
      if (card.sourceTileKey === tileKey) return { pulse, card };
    }
  }
  return null;
}

export function cardSpecFor(pulse: PulseDef, card: PulseCardDef) {
  return {
    registryPulseId: pulse.id,
    registryCardId: card.id,
    renderer: card.renderer,
    source: card.source,
    presentation: card.presentation ?? null,
    // Header chrome travels with the spec so the digest can draw a card's
    // header without reading the registry — the row has to stand on its own,
    // the same reason `renderer` and `source` are here rather than looked up.
    subtitle: card.subtitle ?? null,
    accent: card.accent ?? "primary",
    sourceTileKey: card.sourceTileKey,
    boardSlug: pulse.boardSlug,
    // Pulse-level, stored per card because that is where the digest reads it —
    // the same reason cron and timezone are here rather than looked up.
    pulseOrder: pulse.order,
    cron: pulse.cron,
    timezone: pulse.timezone,
  };
}
