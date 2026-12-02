/**
 * Targets visibility (5-Oct-2026): a brand with no targets data (PilotStore on
 * Shopify, `has_targets: false`) must not see the Config · Targets page or any
 * tile, pulse card or Ask capability that reads a target. The demo (legacy, no
 * capabilities.json) keeps all of it.
 *
 * One mechanism: the `has_targets` flag through TILE_FLAG_REQUIREMENTS and
 * CONFIG_PAGE_FLAGS (@workspace/board-grammar), the target metrics through
 * their own `no` status.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasTargetsIn, isConfigPageVisibleIn, isMetricAvailableIn } from "@workspace/board-grammar";
import { _setCapabilitiesForTest, parseCapabilities, type BrandCapabilities } from "../../lib/capabilities.js";
import { hiddenTileKeys, isKnownTileVisible } from "./board-capabilities.js";
import { visiblePulses } from "../pulse/pulse-visibility.js";
import { describeCapabilities } from "../ask/capability-honesty.js";

const FIXTURE_PATH = resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");
const PILOTSTORE: BrandCapabilities = parseCapabilities(JSON.parse(readFileSync(FIXTURE_PATH, "utf8")));

/** Every metric available, physical stores on — so only `has_targets` can hide a tile. */
function storeBrand(hasTargets: boolean): BrandCapabilities {
  const metrics = Object.fromEntries(Object.keys(PILOTSTORE.metrics).map((k) => [k, { status: "yes" as const }]));
  for (const k of [
    "v4_input_metrics.footfall",
    "v4_input_metrics.conversion_rate",
    "v4_input_metrics.avg_bill_value",
    "v4_input_metrics.items_per_bill",
    "v4_input_metrics.in_stock_rate",
    "v4_input_metrics.new_sku_share",
    "v4_input_metrics.repeat_customer_share",
  ]) metrics[k] = { status: "yes" };
  return {
    ...PILOTSTORE,
    flags: { ...PILOTSTORE.flags, has_physical_stores: true, stock_reliable: true, has_sessions: true, has_targets: hasTargets },
    metrics,
  };
}

const TARGET_TILES = ["network-pulse:store-pace", "wip:inputs-vs-target"];

afterEach(() => _setCapabilitiesForTest(undefined));

describe("targets gating", () => {
  it("legacy (the demo) keeps the Targets page and every target tile", () => {
    expect(hasTargetsIn(null)).toBe(true);
    expect(isConfigPageVisibleIn(null, "/targets")).toBe(true);
    _setCapabilitiesForTest(null);
    for (const t of TARGET_TILES) expect(isKnownTileVisible(t), t).toBe(true);
  });

  it("PilotStore (has_targets false) hides the Targets page, the target metrics and the target tiles", () => {
    expect(PILOTSTORE.flags.has_targets).toBe(false);
    expect(hasTargetsIn(PILOTSTORE)).toBe(false);
    expect(isConfigPageVisibleIn(PILOTSTORE, "/targets")).toBe(false);
    // Other Config pages are untouched.
    for (const href of ["/pulse", "/config/delivery-log", "/metrics", "/channels"]) {
      expect(isConfigPageVisibleIn(PILOTSTORE, href), href).toBe(true);
    }
    for (const m of ["targets.target", "targets.vs_target", "v4_trading_day.mtd_pace"]) {
      expect(isMetricAvailableIn(PILOTSTORE, m), m).toBe(false);
    }
    _setCapabilitiesForTest(PILOTSTORE);
    for (const t of TARGET_TILES) expect(isKnownTileVisible(t), t).toBe(false);
  });

  it("a store brand with every metric but no targets still loses the target tiles — the flag alone hides them", () => {
    _setCapabilitiesForTest(storeBrand(false));
    for (const t of TARGET_TILES) expect(isKnownTileVisible(t), t).toBe(false);
    expect(hiddenTileKeys()).toEqual(expect.arrayContaining(TARGET_TILES));
    // A store tile that reads no target stays.
    expect(isKnownTileVisible("network-pulse:stores")).toBe(true);

    _setCapabilitiesForTest(storeBrand(true));
    for (const t of TARGET_TILES) expect(isKnownTileVisible(t), t).toBe(true);
    expect(isConfigPageVisibleIn(storeBrand(true), "/targets")).toBe(true);
  });

  it("the pulse card built from the store-pace tile follows it", () => {
    const cardIds = (caps: BrandCapabilities) =>
      visiblePulses(caps).flatMap((p) => p.cards.filter((c) => c.sourceTileKey === "network-pulse:store-pace").map((c) => c.id));
    expect(cardIds(storeBrand(true)).length).toBeGreaterThan(0);
    expect(cardIds(storeBrand(false))).toEqual([]);
  });

  it("Ask says targets are not something it can answer for the brand", () => {
    const lines = describeCapabilities(PILOTSTORE)!;
    expect(lines.cannot).toContain("sales targets");
    expect(lines.can).not.toContain("sales targets");
  });
});
