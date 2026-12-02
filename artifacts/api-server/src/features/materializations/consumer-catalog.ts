/**
 * Scheduled-consumer catalog — the one list the refresh scheduler iterates.
 *
 * A scheduled consumer is anything that needs a set of v3 endpoints
 * materialized on a cadence: a board, a pulse, and eventually an alert scan.
 * Each entry is nothing more than { slug, kind, cadence, priority, endpoints } —
 * the claim/generation machinery underneath (refresh_window, board_generation)
 * keys on the slug as opaque text, so adding a consumer KIND is adding a
 * mapper function here, not a table or a scheduler change.
 *
 * Slug namespaces:
 *   boards   keep their bare BOARD_CATALOG slug ("sales-hourly") — these were
 *            already in refresh_window/board_generation rows before this file
 *            existed, and renaming them would orphan that history.
 *   pulses   are "pulse:<registry id>" ("pulse:live"), derived from the pulse
 *            registry's PULSES declarations: a pulse's endpoints are the
 *            deduplicated union of its cards' `source` lists, which the
 *            registry already declares as v3 endpoint + params. Both surfaces
 *            therefore share one snapshot namespace ("v3:…") and one cache —
 *            a key the Morning Brief needs that the Sales board already
 *            materialized is simply found, not recomputed.
 *
 * The serialization contract: `buildSortedQuery` here and card-models'
 * `canonicalKeyFor` MUST produce identical strings for the same params, or the
 * scheduler would warm keys the digest never reads. card-models imports this
 * helper rather than keeping its own copy; the consumer-catalog test asserts
 * the equality anyway.
 */
import { BOARD_CATALOG, type BoardEndpoint } from "./board-catalog.js";
import { PRIORITY } from "./priorities.js";
import { visiblePulses } from "../pulse/pulse-visibility.js";
import { isBoardVisible, isEndpointFedByBrand } from "../boards/board-capabilities.js";

export type ConsumerKind = "board" | "pulse";
export type ConsumerCadence = "daily" | "hourly";

export interface ScheduledConsumer {
  /** Opaque key into refresh_window / board_generation rows. */
  slug: string;
  kind: ConsumerKind;
  cadence: ConsumerCadence;
  /** Job priority for the consumer's required keys. */
  priority: number;
  /** The v3 endpoints whose snapshots this consumer's generation requires. */
  endpoints: BoardEndpoint[];
}

export const PULSE_SLUG_PREFIX = "pulse:";

/** The refresh_window/board_generation slug for a pulse registry id. */
export function pulseConsumerSlug(registryId: string): string {
  return `${PULSE_SLUG_PREFIX}${registryId}`;
}

/**
 * Serialize card params exactly the way canonical keys expect: keys sorted,
 * `k=v` joined with `&`, no URL-encoding (params are simple identifiers and
 * numbers by construction — the registry declares them, users never do).
 */
export function buildSortedQuery(params: Record<string, string | number> = {}): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
}

/**
 * Brand capability gating: a board this brand's data cannot feed is not
 * warmed, and an endpoint only hidden tiles read is not requested (several
 * fail outright on such a brand's tables — web events, site probe, stock).
 * Every board and endpoint in legacy mode.
 */
function boardConsumers(): ScheduledConsumer[] {
  return Object.entries(BOARD_CATALOG)
    .filter(([slug]) => isBoardVisible(slug))
    .map(([slug, endpoints]) => ({
      slug,
      kind: "board" as const,
      cadence: slug === "sales-hourly" ? ("hourly" as const) : ("daily" as const),
      priority: slug === "sales-hourly" ? PRIORITY.LIVE_HOURLY : PRIORITY.DAILY_BATCH,
      endpoints: endpoints.filter((ep) => isEndpointFedByBrand(ep.path)),
    }));
}

function pulseConsumers(): ScheduledConsumer[] {
  // The registry as this brand sees it (exactly PULSES in legacy mode).
  return visiblePulses().map((def) => {
    // Dedup across the pulse's cards — two cards asking the same question
    // must count as ONE required key, exactly as they share one snapshot.
    const seen = new Map<string, BoardEndpoint>();
    for (const card of def.cards) {
      for (const source of card.source) {
        // "ledger:*" sources are database reads the card resolves itself — not
        // v3 endpoints, nothing to materialize.
        if (source.endpoint.startsWith("ledger:")) continue;
        if (!isEndpointFedByBrand(source.endpoint)) continue;
        const query = buildSortedQuery(source.params ?? {});
        const key = `${source.endpoint}?${query}`;
        if (!seen.has(key)) seen.set(key, { path: source.endpoint, query });
      }
    }
    return {
      slug: pulseConsumerSlug(def.id),
      kind: "pulse" as const,
      // A weekly pulse reads the daily snapshots — its own day is one of them.
      cadence: def.cadence === "hourly" ? ("hourly" as const) : ("daily" as const),
      priority: def.cadence === "hourly" ? PRIORITY.LIVE_HOURLY : PRIORITY.DAILY_BATCH,
      endpoints: [...seen.values()],
    };
  });
}

/**
 * Every consumer the scheduler owns a window for. Recomputed per call — both
 * catalogs are static module data, so this is cheap, and it keeps test-time
 * registry stubs visible without a cache-bust hook.
 */
export function allConsumers(): ScheduledConsumer[] {
  return [...boardConsumers(), ...pulseConsumers()];
}

export function consumerBySlug(slug: string): ScheduledConsumer | undefined {
  return allConsumers().find((c) => c.slug === slug);
}
