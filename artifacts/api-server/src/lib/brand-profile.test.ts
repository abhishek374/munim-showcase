import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as brandProfile from "./brand-profile.js";
import { LEGACY_NOW_HOUR, boardNowHour, getBrand, isUsableBrandId, publicBrand, resetBrandCache } from "./brand-profile.js";
import { RESERVED_BRAND_IDS, brandClientId, runWithBrand } from "./brand-context.js";

const FIXTURE = path.resolve(import.meta.dirname, "../../test-fixtures/brand-shopify");

function useBrand(dir: string | null) {
  if (dir) process.env["MUNIM_BRAND_DIR"] = dir;
  else delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
}

afterEach(() => useBrand(null));

describe("getBrand", () => {
  it("is null in legacy mode, with the fixed 16:00 board clock", () => {
    useBrand(null);
    expect(getBrand()).toBeNull();
    expect(publicBrand()).toBeNull();
    expect(boardNowHour(new Date("2026-10-02T03:00:00Z"))).toBe(LEGACY_NOW_HOUR);
  });

  it("loads brand.json, the overlay and business_context.md from MUNIM_BRAND_DIR", () => {
    useBrand(FIXTURE);
    const b = getBrand()!;
    expect(b.brand.brand_id).toBe("t_acme");
    expect(b.brand.stores).toEqual([{ id: "web", name: "Online store", type: "online" }]);
    expect(b.overlay?.gotchas?.[0]).toContain("ACME-GOTCHA");
    expect(b.businessContext).toContain("ACME-CONTEXT");
    expect(b.targets).toBeNull();
    expect(b.capabilitiesPath).toBe(path.join(FIXTURE, "capabilities.json"));
    expect(publicBrand()).toEqual({
      brandId: "t_acme",
      displayName: "Acme Gifts",
      shortName: "Acme",
      description: "an online gifting brand selling through Shopify",
      logoUrl: "https://cdn.example.com/acme-logo.png",
      storeCount: 1,
      source: "shopify",
    });
  });

  it("board clock is the wall-clock hour in the brand's timezone, clamped to trading hours", () => {
    useBrand(FIXTURE);
    expect(boardNowHour(new Date("2026-10-02T08:30:00Z"))).toBe(14); // 14:00 IST
    // The real hour, not the retail 10–21 clamp (a web brand trades all night).
    expect(boardNowHour(new Date("2026-10-02T17:30:00Z"))).toBe(23); // 23:00 IST
    expect(boardNowHour(new Date("2026-10-02T00:30:00Z"))).toBe(6); // 06:00 IST
  });

  it("fails loudly when the folder has no brand.json", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "munim-brand-"));
    useBrand(empty);
    expect(() => getBrand()).toThrow(/brand\.json/);
  });
});

describe("one home for the brand-id rules (parity gap 8, 6-Oct-2026)", () => {
  it("brand-profile no longer carries its own brandClientId / keyNamespaceSql / reserved ids", () => {
    expect("brandClientId" in brandProfile).toBe(false);
    expect("keyNamespaceSql" in brandProfile).toBe(false);
    expect("RESERVED_BRAND_IDS" in brandProfile).toBe(false);
  });

  it("isUsableBrandId follows brand-context's rules: the demo's ids are never a brand's", () => {
    for (const id of RESERVED_BRAND_IDS) expect(isUsableBrandId(id), id).toBe(false);
    expect(isUsableBrandId("t_pilot")).toBe(true);
    expect(isUsableBrandId("-bad")).toBe(false);
    expect(isUsableBrandId("has space")).toBe(false);
    expect(isUsableBrandId(42)).toBe(false);
  });

  it("the one brandClientId: 'default' for the demo, the brand's own id for a brand", () => {
    expect(brandClientId()).toBe("default");
    expect(runWithBrand("t_pilot", () => brandClientId())).toBe("t_pilot");
  });
});
