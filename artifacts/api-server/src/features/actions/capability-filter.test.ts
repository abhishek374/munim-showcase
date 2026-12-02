/**
 * "What needs you today" under capability gating (brand contract §1): scans
 * of hidden boards are skipped, and an item whose tile or metrics the brand
 * cannot feed never reaches the ledger. Legacy mode passes everything.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { _setCapabilitiesForTest, parseCapabilities } from "../../lib/capabilities.js";
import { filterVisibleItems, isActionBoardVisible } from "./capability-filter.js";
import { SCANNABLE_BOARDS } from "./background-pass.js";
import { lookbackPolicies } from "./scan/registry.js";

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

const item = (boardSlug: string, itemId: string, sourceTileKey: string) => ({ boardSlug, itemId, sourceTileKey });

const ITEMS = [
  item("network-pulse", "store-vs-expected:web", "network-pulse:needs-you"),
  item("network-pulse", "store-vs-pace:web", "network-pulse:needs-you"),
  item("network-pulse", "forward-28", "network-pulse:needs-you"),
  item("product-catalogue", "declining:Mug", "product-catalogue:exceptions"),
  item("product-catalogue", "cohort:d5:Aug launches", "product-catalogue:exceptions"),
  item("product-catalogue", "occasion:Diwali", "product-catalogue:exceptions"),
  item("inventory-aging", "stockout:Mug at Web", "inventory-aging:summary"),
  item("inventory-aging", "return-exposure:Mug", "inventory-aging:summary"),
  item("web-flow", "payment:upi", "web-flow:payment-funnel"),
];

afterEach(() => _setCapabilitiesForTest(undefined));

describe("legacy mode", () => {
  it("passes every item and every board", () => {
    expect(filterVisibleItems(ITEMS)).toBe(ITEMS);
    for (const b of SCANNABLE_BOARDS) expect(isActionBoardVisible(b.slug)).toBe(true);
  });

  it("keeps every look-back policy the registry declares", () => {
    const policies = lookbackPolicies().map((p) => `${p.table}.${p.metric.name}:${p.policy.windowDays}`);
    expect(policies.length).toBe(6);
  });
});

describe("PilotStore on Shopify", () => {
  it("does not scan Inventory & Cash or Web Flow", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    expect(SCANNABLE_BOARDS.filter((b) => isActionBoardVisible(b.slug)).map((b) => b.slug).sort()).toEqual([
      "network-pulse",
      "product-catalogue",
    ]);
  });

  it("keeps only the items its data can stand behind", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    expect(filterVisibleItems(ITEMS).map((i) => i.itemId)).toEqual([
      "store-vs-expected:web", // net sales vs the forecast: both available
      "forward-28", // the forecast
      "declining:Mug",
      "cohort:d5:Aug launches",
      "occasion:Diwali", // the demand calendar needs occasions + SKU sales, not drops (7bcf269d)
      // store-vs-pace needs targets; stock-out, return exposure and payment sit on hidden boards.
    ]);
  });

  it("scans only the look-backs on visible boards whose metrics are available", () => {
    _setCapabilitiesForTest(PILOTSTORE);
    const policies = lookbackPolicies();
    expect(policies.length).toBeGreaterThan(0);
    for (const p of policies) {
      expect(p.policy.lookback.board).toBe("network-pulse");
      expect(`${p.table}.${p.metric.name}`).toBe("v4_trading_day.net_sales");
    }
  });
});
