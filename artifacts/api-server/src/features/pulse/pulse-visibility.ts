/**
 * The pulse registry as this brand sees it (brand contract §1).
 *
 * A registry card is kept iff the board tile it was copied from
 * (`sourceTileKey`) is visible for the brand — the card renders that tile's
 * numbers, so it follows the tile's rule. A card with no source tile follows
 * its pulse's board. A pulse left with no card is dropped. The cross-board
 * actions card keeps only the visible boards in its ledger read.
 *
 * Legacy mode (no capabilities.json) returns PULSES itself — the same array,
 * so seeding, the composer's chips and every test see exactly today's
 * registry.
 *
 * PULSES stays the full declaration; read it directly only when the ungated
 * list is what is meant (the registry's own wiring tests).
 */
import type { MaybeCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { isBoardVisible, isEndpointFedByBrand, isKnownTileVisible } from "../boards/board-capabilities.js";
import { PULSES, type CardSource, type PulseCardDef, type PulseDef } from "./pulse-registry.js";

const LEDGER_SOURCE = "ledger:actions";

function isCardVisible(pulse: PulseDef, card: PulseCardDef, caps: MaybeCapabilities): boolean {
  return card.sourceTileKey ? isKnownTileVisible(card.sourceTileKey, caps) : isBoardVisible(pulse.boardSlug, caps);
}

/** The ledger read names boards; drop the ones the brand cannot see. */
function gateSource(src: CardSource, caps: MaybeCapabilities): CardSource {
  if (src.endpoint !== LEDGER_SOURCE || typeof src.params?.["boards"] !== "string") return src;
  const boards = String(src.params["boards"])
    .split(",")
    .filter((slug) => isBoardVisible(slug.trim(), caps));
  return { ...src, params: { ...src.params, boards: boards.join(",") } };
}

/** PULSES filtered to what the brand's data can feed. Exactly PULSES (same array) in legacy mode. */
export function visiblePulses(caps: MaybeCapabilities = getCapabilities()): PulseDef[] {
  if (!caps) return PULSES;
  const out: PulseDef[] = [];
  for (const pulse of PULSES) {
    if (!isBoardVisible(pulse.boardSlug, caps)) continue;
    // A source endpoint only hidden boards / tiles read is not requested at
    // all (it fails on such a brand's tables); the cross-board actions card
    // reads the boards it is given and treats a hidden board's source as absent.
    const cards = pulse.cards
      .filter((c) => isCardVisible(pulse, c, caps))
      .map((c) => ({
        ...c,
        source: c.source.filter((s) => s.endpoint === LEDGER_SOURCE || isEndpointFedByBrand(s.endpoint, caps)).map((s) => gateSource(s, caps)),
      }));
    if (cards.length) out.push({ ...pulse, cards });
  }
  return out;
}

/** Is this registry card (by pulse id and card id) one the brand sees? Always true in legacy mode. */
export function isRegistryCardVisible(pulseId: string, cardId: string, caps: MaybeCapabilities = getCapabilities()): boolean {
  if (!caps) return true;
  return visiblePulses(caps).some((p) => p.id === pulseId && p.cards.some((c) => c.id === cardId));
}
