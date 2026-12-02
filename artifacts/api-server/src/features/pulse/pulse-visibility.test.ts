/**
 * The pulse registry under capability gating (brand contract §1): legacy mode
 * publishes exactly PULSES; PilotStore on Shopify (fixture) publishes only the
 * cards whose source tile its data can feed.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { _setCapabilitiesForTest, parseCapabilities } from "../../lib/capabilities.js";
import { PULSES } from "./pulse-registry.js";
import { isRegistryCardVisible, visiblePulses } from "./pulse-visibility.js";
import { cardForRef } from "./tile-cards.js";
import { adaptActionsAcrossBoards } from "./adapters/actions.js";
import type { ResolvedSource } from "./card-models.js";

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

const cardIds = (pulses: typeof PULSES) => pulses.flatMap((p) => p.cards.map((c) => `${p.id}/${c.id}`));

afterEach(() => _setCapabilitiesForTest(undefined));

describe("legacy mode", () => {
  it("is exactly the registry — the same array", () => {
    expect(visiblePulses()).toBe(PULSES);
    expect(cardIds(visiblePulses())).toHaveLength(16);
  });

  it("still maps a store tile to its store scorecard", () => {
    expect(cardForRef("network-pulse:store-pace", "tile").cardSpec).not.toBeNull();
  });
});

describe("PilotStore on Shopify", () => {
  it("publishes only the cards whose tile the brand's data feeds", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    expect(cardIds(visiblePulses())).toMatchInlineSnapshot(`
      [
        "live/ln",
        "brief/bn",
        "product/ph",
        "product/pm",
        "product/pc",
        "product/pg",
        "product/pd",
        "product/pk",
        "actions-across-boards/aab",
        "actions-across-boards-weekly/aab-week",
      ]
    `);
  });

  it("drops Inventory & Cash and both Web Flow pulses entirely", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const ids = visiblePulses().map((p) => p.id);
    expect(ids).not.toContain("inv");
    expect(ids).not.toContain("web-flow-live");
    expect(ids).not.toContain("web-flow-close");
    expect(isRegistryCardVisible("brief", "bs")).toBe(false);
    expect(isRegistryCardVisible("brief", "bn")).toBe(true);
  });

  it("reads the actions ledger for visible boards only", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const aab = visiblePulses().find((p) => p.id === "actions-across-boards")!;
    const ledger = aab.cards[0]!.source.find((s) => s.endpoint === "ledger:actions")!;
    expect(ledger.params?.["boards"]).toBe("network-pulse,product-catalogue");
    // The hidden boards' summaries are not requested at all — they fail on such a brand's tables.
    const endpoints = aab.cards[0]!.source.map((s) => s.endpoint);
    expect(endpoints).not.toContain("web-flow/summary");
    expect(endpoints).not.toContain("inventory/summary");
    expect(endpoints).toContain("product/exceptions");
    // The registry declaration itself is untouched.
    const original = PULSES.find((p) => p.id === "actions-across-boards")!.cards[0]!.source.find((s) => s.endpoint === "ledger:actions")!;
    expect(original.params?.["boards"]).toBe("network-pulse,product-catalogue,inventory-aging,web-flow");
  });

  it("offers no card for a hidden tile", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const card = cardForRef("network-pulse:store-pace", "tile");
    expect(card.cardSpec).toBeNull();
    expect(card.reportType).toBeNull();
    expect(cardForRef("inventory-aging", "board").reportType).toBeNull();
    expect(cardForRef("network-pulse:snapshot", "tile").cardSpec).not.toBeNull();
  });
});

describe("the cross-board actions card for PilotStore on Shopify", () => {
  const src = (endpoint: string, params: Record<string, string | number>, data: unknown): ResolvedSource => ({ endpoint, params, canonicalKey: `v3:${endpoint}`, data });
  const LATEST = "2026-09-30";
  const day = (d: string, storeId: string, netSales: number, forecastNetSales: number) => ({ date: d, storeId, netSales, grossSales: 0, discount: 0, cogs: 0, units: 0, bills: 0, forecastNetSales, baseline: null });
  // What pulse-visibility leaves the card: no inventory or web-flow summary.
  const SOURCES: ResolvedSource[] = [
    src("meta", {}, { latest: LATEST, stores: [{ storeId: "web", storeName: "Website" }] }),
    src("trading/day", { grain: "store" }, { latest: LATEST, rows: [day(LATEST, "web", 80_000, 100_000)] }),
    src("trading/day", { grain: "network" }, { latest: LATEST, rows: [day(LATEST, "network", 80_000, 100_000)] }),
    src("forecast/network", { horizon: "forward" }, { rows: [] }),
    src("forecast/stores", { horizon: "all" }, { rows: [] }),
    src("targets", {}, { rows: [] }),
    src("product/exceptions", {}, { items: [] }),
  ];

  it("renders from the visible boards' sources and names only those boards", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const m = adaptActionsAcrossBoards(SOURCES);
    expect(m.boards.map((b) => b.slug)).toEqual(["network-pulse", "product-catalogue"]);
    // The website's −20 % against the forecast is still flagged — net sales and forecast are both fed.
    expect(m.rows.map((r) => r.itemId)).toContain("store-vs-expected:web");
  });

  it("still treats a missing source as a contract error in legacy mode", () => {
    expect(() => adaptActionsAcrossBoards(SOURCES)).toThrow(/inventory\/summary/);
  });
});
