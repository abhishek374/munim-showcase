/**
 * Capability gating for boards and tiles (d2c brand contract §1).
 *
 * Two worlds:
 *   - LEGACY (no capabilities.json): every board, tile and spec is exactly
 *     today's — the same objects, nothing hidden. Live Munim runs here.
 *   - PILOTSTORE ON SHOPIFY (fixture): no reliable stock, no physical stores, no
 *     sessions, customer ids yes, forecast yes, no targets. Inventory & Cash
 *     and Web Flow disappear, store-grain tiles disappear, and every tile left
 *     has all of its metrics available.
 *
 * DB-free: board visibility is decided from the declarations alone; the
 * board list's filter is one call to isBoardVisible (board-store.ts).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isMetricAvailableIn, TILE_FLAG_REQUIREMENTS, tileGapIn } from "@workspace/board-grammar";
import {
  _setCapabilitiesForTest,
  getCapabilities,
  isMetricAvailable,
  loadCapabilitiesFromDisk,
  parseCapabilities,
  type BrandCapabilities,
} from "../../lib/capabilities.js";
import { BOARD_SPECS, LEGACY_TILE_METRICS, getBoardSpec } from "./board-specs.js";
import {
  capabilityView,
  declaredTileKeys,
  hiddenBoardSlugs,
  hiddenTileKeys,
  isBoardVisible,
  isKnownTileVisible,
} from "./board-capabilities.js";

const FIXTURE_PATH = resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");
const PILOTSTORE: BrandCapabilities = parseCapabilities(JSON.parse(readFileSync(FIXTURE_PATH, "utf8")));

/** Every declared tile with the metrics it needs. */
function declaredTiles(): { key: string; metrics: string[] }[] {
  return [
    ...Object.values(BOARD_SPECS).flatMap((s) => s.tiles.map((t) => ({ key: t.key, metrics: t.metrics ?? [] }))),
    ...Object.entries(LEGACY_TILE_METRICS).map(([key, t]) => ({ key, metrics: t.metrics })),
  ];
}

afterEach(() => _setCapabilitiesForTest(undefined));

describe("loading capabilities.json", () => {
  it("is legacy (null) when MUNIM_BRAND_DIR is unset", () => {
    expect(loadCapabilitiesFromDisk({})).toBeNull();
  });

  it("is legacy (null) when the brand folder has no capabilities.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "munim-brand-"));
    expect(loadCapabilitiesFromDisk({ MUNIM_BRAND_DIR: dir })).toBeNull();
  });

  it("reads $MUNIM_BRAND_DIR/capabilities.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "munim-brand-"));
    writeFileSync(join(dir, "capabilities.json"), readFileSync(FIXTURE_PATH, "utf8"));
    const caps = loadCapabilitiesFromDisk({ MUNIM_BRAND_DIR: dir });
    expect(caps?.brand_id).toBe("t_pilot");
    expect(caps?.flags.has_physical_stores).toBe(false);
    expect(caps?.metrics["v4_trading_day.net_sales"]).toEqual({ status: "yes" });
  });

  it("treats an unreadable file as legacy, never as 'everything hidden'", () => {
    const dir = mkdtempSync(join(tmpdir(), "munim-brand-"));
    writeFileSync(join(dir, "capabilities.json"), "{ not json");
    expect(loadCapabilitiesFromDisk({ MUNIM_BRAND_DIR: dir })).toBeNull();
  });

  it("counts a metric missing from the file as unavailable", () => {
    expect(isMetricAvailableIn(PILOTSTORE, "v4_trading_day.net_sales")).toBe(true);
    expect(isMetricAvailableIn(PILOTSTORE, "no_such_table.no_such_metric")).toBe(false);
    expect(isMetricAvailableIn(null, "no_such_table.no_such_metric")).toBe(true);
  });
});

describe("legacy mode — exactly today's boards", () => {
  it("has no capabilities in this test process", () => {
    expect(getCapabilities()).toBeNull();
    expect(isMetricAvailable("v4_inventory_snapshot.days_of_cover")).toBe(true);
  });

  it("returns every spec unchanged — the same object", () => {
    for (const slug of Object.keys(BOARD_SPECS)) {
      expect(getBoardSpec(slug)).toBe(BOARD_SPECS[slug]);
    }
  });

  it("hides no board and no tile", () => {
    expect(hiddenBoardSlugs()).toEqual([]);
    expect(hiddenTileKeys()).toEqual([]);
    for (const slug of ["network-pulse", ...Object.keys(BOARD_SPECS)]) expect(isBoardVisible(slug)).toBe(true);
    for (const key of declaredTileKeys()) expect(isKnownTileVisible(key)).toBe(true);
    expect(capabilityView()).toBeNull();
  });

  it("keeps the visible tile list identical to the declared one", () => {
    const visible = Object.keys(BOARD_SPECS).flatMap((s) => getBoardSpec(s)!.tiles.map((t) => t.key));
    const declared = Object.values(BOARD_SPECS).flatMap((s) => s.tiles.map((t) => t.key));
    expect(visible).toEqual(declared);
  });
});

describe("PilotStore on Shopify — hidden, never zero", () => {
  it("hides Inventory & Cash and Web Flow, keeps the sales and product boards", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    expect(isBoardVisible("inventory-aging")).toBe(false);
    expect(isBoardVisible("web-flow")).toBe(false);
    expect(isBoardVisible("network-pulse")).toBe(true);
    expect(isBoardVisible("sales-hourly")).toBe(true);
    expect(isBoardVisible("product-catalogue")).toBe(true);
    // The scratch board stays: every "Add to a board" flow lands there.
    expect(isBoardVisible("wip")).toBe(true);
    // A user/Ask board declares no tiles and is never hidden.
    expect(isBoardVisible("my-own-board")).toBe(true);
    expect(hiddenBoardSlugs().sort()).toEqual(["inventory-aging", "web-flow"]);
  });

  it("hides the store-grain tiles", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    for (const key of Object.keys(TILE_FLAG_REQUIREMENTS)) expect(isKnownTileVisible(key), key).toBe(false);
    expect(isKnownTileVisible("sales-hourly:stores-now")).toBe(false);
    expect(isKnownTileVisible("network-pulse:store-pace")).toBe(false);
    expect(isKnownTileVisible("network-pulse:store-day-grid")).toBe(false);
    expect(isKnownTileVisible("network-pulse:profit-per-store")).toBe(false);
    expect(isKnownTileVisible("network-pulse:areas")).toBe(false);
  });

  it("gives every visible tile all of its metrics", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    for (const t of declaredTiles()) {
      if (!isKnownTileVisible(t.key)) continue;
      const missing = t.metrics.filter((m) => !isMetricAvailableIn(PILOTSTORE, m));
      expect(missing, `${t.key} is visible but cannot feed ${missing.join(", ")}`).toEqual([]);
    }
  });

  it("hides a tile only for a reason: an unavailable metric, or a store-grain tile with no stores", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    for (const t of declaredTiles()) {
      if (isKnownTileVisible(t.key)) continue;
      const gap = tileGapIn(PILOTSTORE, t.key, t.metrics);
      const boardHidden = !isBoardVisible(t.key.slice(0, t.key.indexOf(":")));
      expect(
        gap.metrics.length > 0 || gap.flags.length > 0 || boardHidden,
        `${t.key} is hidden with every metric available and no flag missing`,
      ).toBe(true);
    }
  });

  it("hides every tile that is not store-grain only when one of its metrics is unavailable", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    for (const t of declaredTiles()) {
      if (isKnownTileVisible(t.key) || TILE_FLAG_REQUIREMENTS[t.key] || t.metrics.length === 0) continue;
      const missing = t.metrics.filter((m) => !isMetricAvailableIn(PILOTSTORE, m));
      expect(missing.length, `${t.key} is hidden but every metric is available`).toBeGreaterThan(0);
    }
  });

  it("drops a board's 'what needs you today' tile with the board", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    expect(getBoardSpec("inventory-aging")!.tiles).toEqual([]);
    expect(getBoardSpec("web-flow")!.tiles).toEqual([]);
    const product = getBoardSpec("product-catalogue")!.tiles.map((t) => t.key);
    expect(product).toContain("product-catalogue:exceptions");
    // The festival calendar reads occasions and SKU sales, not the drop
    // calendar: a brand without drops still sees it (4-Oct-2026).
    expect(product).toContain("product-catalogue:calendar-ahead");
    expect(product).toContain("product-catalogue:calendar-behind");
    // The full declaration is untouched.
    expect(BOARD_SPECS["inventory-aging"]!.tiles.length).toBeGreaterThan(0);
  });

  it("serves the browser the brand's flags and the hidden lists", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const view = capabilityView()!;
    expect(view.brandId).toBe("t_pilot");
    expect(view.flags.has_physical_stores).toBe(false);
    expect(view.hiddenBoards.sort()).toEqual(["inventory-aging", "web-flow"]);
    expect(view.hiddenTiles).toContain("network-pulse:store-day-grid");
    expect(view.hiddenTiles).not.toContain("network-pulse:snapshot");
    expect(view.hiddenTiles).not.toContain("network-pulse:needs-you");
  });

  it("keeps the Sales snapshot for a brand with no unit costs (it draws no profit)", () => {
    // The real PilotStore export (4-Oct-2026): cost coverage 0, so every profit /
    // margin metric is "no". The snapshot shows sales, bills, average bill and
    // vs expected only — it must stay; Profit per store must not.
    const noCosts: BrandCapabilities = {
      ...PILOTSTORE,
      metrics: {
        ...PILOTSTORE.metrics,
        "v4_trading_day.gross_profit": { status: "no" },
        "v4_trading_day.baseline_profit": { status: "no" },
        "v4_trading_day.gross_margin_pct": { status: "no" },
      },
    };
    _setCapabilitiesForTest(noCosts);
    expect(isKnownTileVisible("network-pulse:snapshot")).toBe(true);
    expect(isKnownTileVisible("network-pulse:profit-per-store")).toBe(false);
  });

  it("keeps 'What attributes are working?' without reliable stock (its shares stand; only the stock index goes)", () => {
    // The tile also anchors the Category performance pulse card; the web drops
    // its Index column and the spec's noInventory copy drops the index wording.
    _setCapabilitiesForTest(PILOTSTORE);
    expect(isKnownTileVisible("product-catalogue:attributes")).toBe(true);
    const tile = getBoardSpec("product-catalogue")!.tiles.find((t) => t.key === "product-catalogue:attributes")!;
    expect(tile.subtitle).not.toMatch(/stock/i);
    expect(`${tile.action} ${tile.legend.join(" ")}`).not.toMatch(/index|stock[- ]value/i);
  });

  it("drops the chain's catalogue targets from the catalog pulse legend for a brand (no verdict colour)", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const tile = getBoardSpec("product-catalogue")!.tiles.find((t) => t.key === "product-catalogue:catalog-pulse")!;
    const legend = tile.legend.join(" ");
    expect(legend).not.toMatch(/≥30%|meets target|Green/);
    expect(legend).toContain("No catalogue targets are set");
    _setCapabilitiesForTest(undefined);
    expect(getBoardSpec("product-catalogue")!.tiles.find((t) => t.key === "product-catalogue:catalog-pulse")!.legend[0]).toContain("Green meets target");
  });

  it("matches the reviewed visible / hidden list", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const visible = declaredTileKeys().filter((k) => isKnownTileVisible(k));
    expect({ visible, hidden: hiddenTileKeys() }).toMatchInlineSnapshot(`
      {
        "hidden": [
          "sales-hourly:stores-now",
          "sales-hourly:product-status",
          "inventory-aging:stat-band",
          "inventory-aging:summary",
          "inventory-aging:scorecard",
          "inventory-aging:stockouts",
          "inventory-aging:transfers",
          "inventory-aging:cover",
          "inventory-aging:dead-stock",
          "inventory-aging:return-exposure",
          "inventory-aging:index",
          "inventory-aging:ageing-gmroi",
          "web-flow:stat-band",
          "web-flow:summary",
          "web-flow:rca",
          "web-flow:mobile-experience",
          "web-flow:site-health",
          "web-flow:search",
          "web-flow:payment-funnel",
          "web-flow:product-opportunities",
          "web-flow:journeys",
          "wip:input-scorecard",
          "wip:inputs-vs-target",
          "network-pulse:store-pace",
          "network-pulse:stores",
          "network-pulse:store-day-grid",
          "network-pulse:profit-per-store",
          "network-pulse:areas",
          "network-pulse:top-areas",
        ],
        "visible": [
          "sales-hourly:now-band",
          "sales-hourly:summary",
          "sales-hourly:today-fill",
          "sales-hourly:week-month",
          "product-catalogue:stat-band",
          "product-catalogue:exceptions",
          "product-catalogue:catalog-pulse",
          "product-catalogue:sku-maturity",
          "product-catalogue:top-sellers",
          "product-catalogue:winners-losers",
          "product-catalogue:attributes",
          "product-catalogue:calendar-ahead",
          "product-catalogue:calendar-behind",
          "network-pulse:needs-you",
          "network-pulse:snapshot",
          "network-pulse:last-7-days",
          "network-pulse:weekday-chart",
          "network-pulse:forward-chart",
          "network-pulse:forecast-accuracy",
          "network-pulse:forecast-months",
          "network-pulse:hours-chart",
          "network-pulse:hourly",
          "network-pulse:customer-types",
          "network-pulse:top-products",
          "network-pulse:top-categories",
          "network-pulse:categories",
        ],
      }
    `);
  });
});
