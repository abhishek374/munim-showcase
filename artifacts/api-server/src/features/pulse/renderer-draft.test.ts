/**
 * draftFromRendererModel — the flattening that lets wa-adapt handle registry
 * cards (the product-catalogue pulse failed "adapt to WhatsApp" because no
 * draft path existed for renderer-keyed cards). Pure function, no DB.
 */
import { describe, it, expect } from "vitest";
import { draftFromRendererModel } from "./renderer-draft.js";
import { ADAPTERS, registryCardSendable } from "./card-models.js";

const productModel = {
  latest: "2026-08-08",
  window7: ["2026-08-01", "2026-08-07"] as [string, string],
  health: [
    { label: "Overall", sales: 11_700_000, vsForecast: 9.4, vsLastMonthDay: null, pctCatalogueSold: 98.2, skusTo80: 63, newSkuYestPct: 0, newSku7dPct: 0 },
    { label: "Retail", sales: 10_300_000, vsForecast: 9.3, vsLastMonthDay: null, pctCatalogueSold: 98.2, skusTo80: 63, newSkuYestPct: 0, newSku7dPct: 0 },
  ],
  maturity: [
    { bucket: "07 Jun 2026", note: "1 SKU", d0: 100, d5: 100, d15: 100, d30: 100, till: 100, webPct: 7, isWhole: false },
    { bucket: "Whole catalogue", note: "", d0: 100, d5: 100, d15: 100, d30: 100, till: 96.7, webPct: 12.8, isWhole: true },
  ],
  topContrib: [
    { sku: "SKU1", name: "Snoopy Brass Lantern", yest: 430_000, sharePct: 3.6, shr7Pct: 3.5, delta7Pct: 21.2, deltaRupees: 75_000, webYestPct: 10.7, stores: "" },
  ],
  gainers: [],
  decliners: [],
  categories: [],
};

describe("draftFromRendererModel", () => {
  it("flattens product:health to an Overall hero with channel drivers", () => {
    const d = draftFromRendererModel("product:health", productModel, "Catalogue health");
    expect(d).not.toBeNull();
    // ₹1.17Cr, not "₹117.0L" — formatCurrency (report-builder.ts) gained a
    // crore tier 2-Sep-2026 (was missing it entirely; a value this size used
    // to grow L digits forever instead of switching to Cr).
    expect(d!.value).toBe("₹1.17Cr");
    expect(d!.deltaPrior).toBe("+9.4% vs forecast");
    expect(d!.deltaPriorDirection).toBe(1);
    expect(d!.drivers.map((x) => x.label)).toEqual(["Overall", "Retail"]);
  });

  it("flattens product:maturity around the whole-catalogue row", () => {
    const d = draftFromRendererModel("product:maturity", productModel, "SKU maturity");
    expect(d!.value).toBe("96.7% sold to date");
    expect(d!.drivers[0].label).toBe("07 Jun 2026");
  });

  it("flattens contributor slices and returns null when the slice is empty", () => {
    const top = draftFromRendererModel("product:contributors", productModel, "Top contributors");
    expect(top!.drivers[0].label).toBe("Snoopy Brass Lantern");
    expect(top!.deltaPrior).toBe("+21.2% vs 7-day");
    expect(draftFromRendererModel("product:gainers", productModel, "Gainers")).toBeNull();
  });

  it("covers every registered adapter's renderer key", () => {
    // A renderer wa-adapt can build a model for must also flatten to a draft —
    // otherwise its pulse silently loses "adapt to WhatsApp" again.
    const row = { sku: "S", name: "N", yest: 1, sharePct: 1, shr7Pct: 1, delta7Pct: 1, deltaRupees: 1, webYestPct: 1, stores: "" };
    const minimal: Record<string, unknown> = {
      "live:network-now": { latest: "d", cutoffHour: 9, channels: [{ label: "Overall", sold: 1, vsFcst: 1, eodProj: 1 }] },
      "live:every-store": { latest: "d", cutoffHour: 9, rows: [{ name: "Store", sold: 1, vsFcst: 1, eodProj: 1 }] },
      "brief:overall": { latest: "d", channels: [{ label: "Overall", sales: 1, vsForecast: 1, mtd: 1 }] },
      "brief:scorecard": { latest: "d", rows: [{ name: "Store", yest: 1, vsPrevDay: 1, vsTargetPct: 1 }] },
      "product:health": productModel,
      "product:maturity": productModel,
      "product:contributors": productModel,
      "product:gainers": { ...productModel, gainers: [row] },
      "product:decliners": { ...productModel, decliners: [row] },
      "product:category": { ...productModel, categories: [row] },
      "inventory:health": { prevDay: "d", hero: { rate: 1, deltaPp: 1 }, metrics: [{ metric: "M", yest: 1, targetLabel: "t" }] },
      "inventory:misses": { latest: "d", misses: [{ sku: "S", store: "St", exposure: 1, status: "out" }] },
      "tile:sales-snapshot": { latest: "d", sections: [{ windows: [{ label: "Yesterday", network: { sales: 1, vsExpectedPct: 1 } }] }] },
    };
    // WhatsApp-TEXT-first cards (83458da3 Web Flow live-watch / close,
    // b5989da1 Actions across boards) are phone-fit by construction: their
    // deliverable is the caption text (pulse-registry CAPTION_BUILDERS) and
    // their PNG is already the phone-card renderWaVariant. They have no draft
    // on purpose, so wa-adapt refuses them honestly instead of re-fitting.
    // Every OTHER adapter must still flatten.
    const textFirst = new Set(["web-flow:live-watch", "web-flow:close", "actions:across-boards"]);
    for (const key of Object.keys(ADAPTERS)) {
      if (textFirst.has(key)) {
        expect(draftFromRendererModel(key, {}, "t"), `text-first renderer "${key}" must not fabricate a draft`).toBeNull();
        continue;
      }
      expect(minimal[key], `no minimal model fixture for renderer "${key}" — add one`).toBeDefined();
      expect(draftFromRendererModel(key, minimal[key], "t"), `renderer "${key}" has no draft flattening`).not.toBeNull();
    }
    for (const key of textFirst) expect(ADAPTERS, `text-first renderer "${key}" is no longer registered`).toHaveProperty([key]);
  });

  it("registryCardSendable admits renderer+sources specs and nothing else", () => {
    // The gate the WhatsApp scheduler, the test-send route, and the Send-test
    // button all share — a registry card is sendable as-is.
    expect(registryCardSendable({ renderer: "product:health", source: [{ endpoint: "product/catalog" }] })).toBe(true);
    expect(registryCardSendable({ renderer: "product:health", source: [] })).toBe(false);
    expect(registryCardSendable({ renderer: "not:a-card", source: [{ endpoint: "x" }] })).toBe(false);
    expect(registryCardSendable(null)).toBe(false);
    expect(registryCardSendable({})).toBe(false);
  });

  it("returns null for unknown renderers and never throws on junk", () => {
    expect(draftFromRendererModel("not:a-card", productModel, "t")).toBeNull();
    expect(draftFromRendererModel("product:health", null, "t")).toBeNull();
    expect(draftFromRendererModel("product:health", { health: "junk" }, "t")).toBeNull();
  });
});
