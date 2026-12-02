import { describe, expect, it } from "vitest";
import { cardForRef } from "./tile-cards.js";
import { PULSES, cardSpecFor, findCardByTileKey, isRendererKey } from "./pulse-registry.js";

/** The renderer id on a spec, or null. */
function rendererOf(spec: unknown): string | null {
  const s = spec as { renderer?: string } | null;
  return typeof s?.renderer === "string" ? s.renderer : null;
}
import { ADAPTERS } from "./card-models.js";

describe("tile → pulse card", () => {
  /**
   * The load-bearing one. Clicking a tile in the UI and seeding the pulse from
   * the registry are two entry points to ONE card. If they diverge, the same
   * tile yields two different pulses and nobody can say which is correct.
   */
  it("gives a UI-created card the same spec a seeded card gets", () => {
    for (const pulse of PULSES) {
      for (const card of pulse.cards) {
        if (!card.sourceTileKey) continue;
        // First declaration wins, so only assert on the tile's own card.
        if (findCardByTileKey(card.sourceTileKey)?.card.id !== card.id) continue;

        const viaUi = cardForRef(card.sourceTileKey, "tile");
        // A tile that renders ITSELF answers before the registry — clicking it
        // is a request for that table, not for the card designed off its data.
        if (rendererOf(viaUi.cardSpec)?.startsWith("tile:")) continue;

        expect(viaUi.cardSpec).toEqual(cardSpecFor(pulse, card));
        expect(viaUi.cardTitle).toBe(card.title);
        // A registry-backed card renders from its spec, never from a report.
        expect(viaUi.reportType).toBeNull();
      }
    }
  });

  /**
   * The regression this whole thread started from: clicking "Sales snapshot"
   * used to yield a Morning Brief. It must now yield the tile, and the spec has
   * to be complete enough for something else entirely to redraw it.
   */
  it("gives the snapshot tile its own renderer, not a designed card", () => {
    const r = cardForRef("network-pulse:snapshot", "tile", { collapsed: ["Each day"] });
    const spec = r.cardSpec as {
      renderer: string;
      source: { endpoint: string; params?: Record<string, string> }[];
      presentation: { collapsed: string[] } | null;
      sourceTileKey: string;
    };

    expect(spec.renderer).toBe("tile:sales-snapshot");
    expect(r.reportType).toBeNull();
    expect(spec.sourceTileKey).toBe("network-pulse:snapshot");
    // Both grains, as URLs — a cron with no session can fetch these.
    expect(spec.source.map((s) => `${s.endpoint}?grain=${s.params?.grain}`)).toEqual([
      "trading/day?grain=network",
      "trading/day?grain=channel",
    ]);
    // What the reader had on screen travels with the card.
    expect(spec.presentation?.collapsed).toEqual(["Each day"]);
  });

  it("never hands back a spec that nothing can render or build", () => {
    for (const pulse of PULSES) {
      for (const card of pulse.cards) {
        expect(isRendererKey(card.renderer)).toBe(true);
        expect(ADAPTERS[card.renderer], `no adapter for ${card.renderer}`).toBeDefined();
        expect(card.source.length, `${card.renderer} declares no sources`).toBeGreaterThan(0);
      }
    }
  });

  it("still falls back for a tile the registry does not cover", () => {
    const r = cardForRef("network-pulse:areas", "tile");
    expect(r.cardSpec).toBeNull();
    expect(r.reportType).toBeNull(); // mapped to null deliberately — no card beats a wrong one
  });

  it("names an unknown ref readably instead of echoing the raw key", () => {
    const r = cardForRef("mystery-board:some-tile", "tile");
    expect(r.pulseName).not.toContain(":");
    expect(r.cardSpec).toBeNull();
  });
});
