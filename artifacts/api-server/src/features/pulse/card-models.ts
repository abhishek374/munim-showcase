/**
 * One model per card, built once, server-side, from the card's declared URLs.
 *
 * This is the seam that keeps the two renditions honest. WhatsApp draws a PNG,
 * the in-app digest mounts a React component, and both are keyed by the same
 * `card_spec.renderer` string — so both MUST consume the output of the same
 * `adapt(raw) -> model`. If either surface re-derives a number from the raw
 * endpoints, the two derivations will drift, and a digest that disagrees with
 * the image a manager already forwarded destroys trust in both.
 *
 * The model is presentation-neutral: numbers, labels, comparisons. No pixel
 * sizes, no column widths, no canvas geometry. The test is simple — if the
 * React side could not render from it, layout has leaked in. (Bar fractions
 * used to live here and were moved into the renderers for exactly that reason:
 * a 0..1 share of the tallest bar is canvas arithmetic, not a fact about the
 * business.)
 */

import { logger } from "../../lib/logger.js";
import { readThrough, buildSortedQuery, buildCanonicalKey } from "../materializations/index.js";
import { isRendererKey, type CardSource, type RendererKey } from "./pulse-registry.js";
import { adaptProductCategory } from "./adapters/product-category.js";
import { adaptInventoryMisses } from "./adapters/inventory-misses.js";
import { adaptLiveNetworkNow } from "./adapters/live-network-now.js";
import { adaptMorningBriefOverall, adaptMorningBriefScorecard } from "./adapters/morning-brief.js";
import { adaptLiveEveryStore } from "./adapters/live-every-store.js";
import { adaptInventoryHealth } from "./adapters/inventory-health.js";
import { adaptTileSalesSnapshot } from "./adapters/tile-sales-snapshot.js";
import {
  adaptProductHealth, adaptProductMaturity, adaptProductContributors,
  adaptProductGainers, adaptProductDecliners,
} from "./adapters/product.js";
import { adaptWebLiveWatch, adaptWebsiteClose } from "./adapters/web-flow.js";
import { adaptActionsAcrossBoards } from "./adapters/actions.js";

/** A resolved source: the request that was made, and what came back. */
export interface ResolvedSource {
  endpoint: string;
  params: Record<string, string | number>;
  /** The canonical key this request keys into materialization_snapshot. */
  canonicalKey: string;
  data: unknown;
}

function canonicalKeyFor(endpoint: string, params: Record<string, string | number>): string {
  return buildCanonicalKey(endpoint, buildSortedQuery(params));
}

/**
 * Fetch every source a card declares — through the materialization snapshot
 * store, not a direct data-service call.
 *
 * readThrough is the same path the boards use: an exact-version snapshot is
 * served as-is, a last-good snapshot is served immediately while a background
 * refresh is enqueued, and only a true cold miss (no snapshot ever) waits on
 * one coalesced compute. Since the refresh scheduler warms every registry
 * pulse's keys as a "pulse:<id>" consumer, the interactive digest normally
 * finds every key already materialized — a page load costs reads, not
 * recomputes, and the data service being asleep no longer holds the page.
 */
export const LEDGER_SOURCE = "ledger:actions";

export async function resolveSources(sources: CardSource[]): Promise<ResolvedSource[]> {
  return Promise.all(
    sources.map(async (s) => {
      const params = s.params ?? {};
      // The insight ledger is a database read, not a v3 endpoint: the actions
      // card declares it as a source so its adapter stays synchronous (one
      // model, three surfaces) while the rows it needs — lifecycle, signature,
      // what was last sent — arrive resolved like any other source.
      if (s.endpoint === LEDGER_SOURCE) {
        const boards = String(params["boards"] ?? "").split(",").map((b) => b.trim()).filter(Boolean);
        const { listInsightsForBoards } = await import("../actions/insight-ledger.js");
        const rows = await listInsightsForBoards(boards);
        return { endpoint: s.endpoint, params, canonicalKey: `${LEDGER_SOURCE}?${buildSortedQuery(params)}`, data: { rows } };
      }
      const query = buildSortedQuery(params);
      const { payload } = await readThrough(s.endpoint, query);
      return {
        endpoint: s.endpoint,
        params,
        canonicalKey: canonicalKeyFor(s.endpoint, params),
        data: JSON.parse(payload.toString("utf8")) as unknown,
      };
    }),
  );
}

/**
 * `adapt(raw) -> model`, one per renderer.
 *
 * A renderer with no adapter is NOT given a fallback. It throws, loudly, naming
 * itself — substituting a different card's numbers is the exact failure this
 * whole seam exists to prevent, and a card that quietly becomes a different
 * card is indistinguishable afterwards from one that was always meant to be.
 */
export type Adapter = (sources: ResolvedSource[]) => unknown;

export const ADAPTERS: Partial<Record<RendererKey, Adapter>> = {
  "live:network-now": adaptLiveNetworkNow,
  "live:every-store": adaptLiveEveryStore,
  "brief:overall": adaptMorningBriefOverall,
  "brief:scorecard": adaptMorningBriefScorecard,
  "product:health": adaptProductHealth,
  "product:maturity": adaptProductMaturity,
  "product:contributors": adaptProductContributors,
  "product:gainers": adaptProductGainers,
  "product:decliners": adaptProductDecliners,
  "product:category": adaptProductCategory,
  "inventory:health": adaptInventoryHealth,
  "inventory:misses": adaptInventoryMisses,
  "tile:sales-snapshot": adaptTileSalesSnapshot,
  "web-flow:live-watch": adaptWebLiveWatch,
  "web-flow:close": adaptWebsiteClose,
  "actions:across-boards": adaptActionsAcrossBoards,
};

/**
 * Can this renderer's model be built at all?
 *
 * Asks ADAPTERS rather than RENDERERS on purpose. A renderer can draw a model
 * it has no way to produce — that is exactly the gap that shipped once, where
 * a card was registered in RENDERERS and not ADAPTERS and threw "No adapter"
 * only when something tried to run it. Callers deciding whether to schedule a
 * card need the question answered before the job exists, not inside it.
 */
export function hasAdapter(renderer: string): boolean {
  return isRendererKey(renderer) && ADAPTERS[renderer] !== undefined;
}

/**
 * Can this card's stored spec be rendered end-to-end from its own declaration —
 * a known renderer with an adapter, and the sources to feed it? This is the
 * dispatchability test for registry cards (reportType null, renderer key on
 * card_spec), shared by the WhatsApp scheduler and the test-send gate so the
 * button and the send can never disagree.
 */
export function registryCardSendable(cardSpec: unknown): boolean {
  const s = cardSpec as { renderer?: string; source?: unknown } | null | undefined;
  return (
    typeof s?.renderer === "string" &&
    hasAdapter(s.renderer) &&
    Array.isArray(s.source) &&
    s.source.length > 0
  );
}

export function buildCardModel(renderer: string, sources: ResolvedSource[]): unknown {
  if (!isRendererKey(renderer)) {
    throw new Error(`Unknown pulse renderer "${renderer}"`);
  }
  const adapt = ADAPTERS[renderer];
  if (!adapt) {
    throw new Error(
      `No adapter for renderer "${renderer}". The card declares its sources but ` +
        `nothing yet turns them into its model, and a card must never borrow another's.`,
    );
  }
  try {
    return adapt(sources);
  } catch (error) {
    logger.error({ err: error, renderer }, "pulse card model failed to build");
    throw error;
  }
}

/** Find a resolved source by endpoint, for adapters that take several. */
export function pick(sources: ResolvedSource[], endpoint: string): unknown {
  const matches = sources.filter((s) => s.endpoint === endpoint);
  if (matches.length === 0) {
    throw new Error(`Expected source "${endpoint}" but the card declared: ${sources.map((s) => s.endpoint).join(", ")}`);
  }
  // A card may legitimately call one endpoint twice at different grains — the
  // snapshot table asks trading/day for both network and channel. Returning the
  // first silently hands the adapter the wrong grain and every number below it
  // is quietly wrong, so make the caller disambiguate instead.
  if (matches.length > 1) {
    throw new Error(
      `Source "${endpoint}" is declared ${matches.length} times (${matches
        .map((m) => m.canonicalKey)
        .join(", ")}). Use pickWhere() with the params that identify the one you mean.`,
    );
  }
  return matches[0]!.data;
}

/**
 * Pick one source when a card calls the same endpoint more than once.
 *
 * Matches on the given params being a subset of the request's — so
 * pickWhere(s, "trading/day", { grain: "channel" }) selects that call and not
 * the network one beside it.
 */
export function pickWhere(
  sources: ResolvedSource[],
  endpoint: string,
  params: Record<string, string | number>,
): unknown {
  const found = sources.find(
    (s) =>
      s.endpoint === endpoint &&
      Object.entries(params).every(([k, v]) => String(s.params[k]) === String(v)),
  );
  if (!found) {
    const shown = Object.entries(params).map(([k, v]) => `${k}=${v}`).join("&");
    throw new Error(
      `Expected source "${endpoint}?${shown}" but the card declared: ${sources
        .map((s) => s.canonicalKey)
        .join(", ")}`,
    );
  }
  return found.data;
}
