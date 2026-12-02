/**
 * Catalogue health with no catalogue targets (a brand, 4-Oct-2026): the
 * design partner's 11-store targets ("≥30% of ranged SKUs sold a day") painted
 * PilotStore's 4,078-SKU online catalogue red every day. product/catalog now
 * sends `targets: null` for a brand; the card draws no verdict and says so.
 */
import { afterEach, describe, expect, it } from "vitest";
import { _setCapabilitiesForTest } from "../../../lib/capabilities.js";
import { adaptProductHealth } from "../adapters/product.js";
import { productHealthRead, renderProductHealth } from "./product-health.js";
import type { ProductModel } from "./product-shared.js";

afterEach(() => _setCapabilitiesForTest(undefined));

const day = { label: "2026-10-01", note: "yesterday", perDay: false, isDay: true, isWeekend: false, sales: 75003, days: 1, active: 131, ranged: 2345, pctSold: 5.59, n80: 57, newSkuShare: 30.1, expected: 58518, vs: 28.2 };
const pane = { daily: [day], aggregates: [{ ...day, label: "7-day average", perDay: true, isDay: false, days: 7, newSkuShare: 29.1 }] };

function catalog(targets: unknown) {
  return [{ endpoint: "product/catalog", params: {}, canonicalKey: "k", data: { latest: "2026-10-01", isWeekend: false, targets, pulse: { all: pane, online: pane } } }];
}

describe("catalogue health targets", () => {
  it("carries no targets when the brand has none", () => {
    const m = adaptProductHealth(catalog(null));
    expect(m.healthTargets).toBeNull();
  });

  it("keeps the legacy targets when product/catalog sends them", () => {
    const m = adaptProductHealth(catalog({ pctSoldWeekday: 30, pctSoldWeekend: 35, skusTo80: 60, newSkuShare: [8, 15] }));
    expect(m.healthTargets).toMatchObject({ pctSoldMin: 30, skusTo80Min: 60, newSkuLo: 8, newSkuHi: 15 });
  });

  it("renders a card without targets, and its read does not claim nothing launched", () => {
    const model = adaptProductHealth(catalog(null)) as ProductModel;
    expect(renderProductHealth(model).length).toBeGreaterThan(1000);
    expect(productHealthRead(model)).toContain("SKUs under 30 days old made 30% of sales");
    expect(productHealthRead(model)).not.toContain("Nothing has launched");
  });
});
