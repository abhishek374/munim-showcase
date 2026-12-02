/**
 * Web Flow on a Shopify brand folder (brand mode only).
 *
 * A brand with Shopify sessions sees the Web Flow board with the stat band and
 * "Why net sales moved" (the net-sales identity: sessions × conversion × AOV),
 * both read from its session counts and orders (data service
 * metrics/shopify_sessions.py). Every Pixel tile stays hidden, and so does the
 * "what needs you today" tile, whose items are the Pixel's exposures. Only the
 * stat-band and rca endpoints are read. An export that does not yet mark the
 * identity fed shows the stat band alone. A brand without sessions still
 * loses the board. Legacy declarations are unchanged.
 *
 * Board specs are built at import from getBrand(), so brand cases re-import.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCapabilities, type BrandCapabilities } from "../../lib/capabilities.js";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");
const CAPS = path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");

function caps(sessions: boolean, identity = true): BrandCapabilities {
  const raw = JSON.parse(readFileSync(CAPS, "utf8"));
  if (sessions) {
    raw.flags.has_sessions = true;
    for (const m of ["sessions", "cart_sessions", "checkout_sessions", "website_conversion_rate", "cart_to_purchase_rate"]) {
      raw.metrics[`fact_web_event.${m}`] = { status: "partial" };
    }
    // d2c capabilities.py marks the identity fed from Shopify sessions + orders
    if (identity) raw.metrics["fact_order_line.net_sales_identity"] = { status: "partial" };
  }
  return parseCapabilities(raw);
}

async function load(brand: boolean) {
  vi.resetModules();
  if (brand) process.env["MUNIM_BRAND_DIR"] = FIXTURE;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  const specs = await import("./board-specs.js");
  const caps = await import("./board-capabilities.js");
  const gate = await import("./tile-gate.js");
  return { ...specs, ...caps, ...gate };
}

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
});

describe("legacy declarations", () => {
  it("the stat band still declares its Pixel and probe metrics; the summary declares none", async () => {
    const { BOARD_SPECS } = await load(false);
    const tiles = BOARD_SPECS["web-flow"]!.tiles;
    const band = tiles.find((t) => t.key === "web-flow:stat-band")!;
    expect(band.metrics).toContain("fact_order_line.web_conversion_window");
    expect(band.metrics).toContain("fact_site_probe_minute.site_health_now");
    expect(band.question).toContain("past Saturdays");
    expect(tiles.find((t) => t.key === "web-flow:summary")!.metrics).toBeUndefined();
    const rca = tiles.find((t) => t.key === "web-flow:rca")!;
    expect(rca.metrics).toContain("fact_web_event.funnel_stage_table");
    expect(rca.question).toContain("funnel stage");
  });
});

describe("a Shopify brand with sessions", () => {
  it("shows the stat band and Why net sales moved, nothing from the Pixel", async () => {
    const m = await load(true);
    const c = caps(true);
    expect(m.isBoardVisible("web-flow", c)).toBe(true);
    const visible = m.gateBoardSpec(m.BOARD_SPECS["web-flow"]!, c).tiles.map((t) => t.key);
    expect(visible).toEqual(["web-flow:stat-band", "web-flow:rca"]);
    expect(m.isKnownTileVisible("web-flow:rca", c)).toBe(true);
    for (const k of ["web-flow:summary", "web-flow:mobile-experience", "web-flow:payment-funnel", "web-flow:journeys"]) {
      expect(m.isKnownTileVisible(k, c), k).toBe(false);
    }
  });

  it("declares the identity without the Pixel funnel table, with three-driver copy", async () => {
    const m = await load(true);
    const c = caps(true);
    const raw = m.BOARD_SPECS["web-flow"]!.tiles.find((t) => t.key === "web-flow:rca")!;
    expect(raw.metrics).toEqual(["fact_order_line.net_sales_identity", "fact_web_event.website_conversion_rate"]);
    expect(raw.question).not.toContain("funnel stage");
    const rca = m.withBrandCopy(m.gateBoardSpec(m.BOARD_SPECS["web-flow"]!, c), c).tiles.find((t) => t.key === "web-flow:rca")!;
    expect(rca.legend.join(" ")).not.toMatch(/purchasing-session|funnel stage|L1/);
    expect(rca.subtitle).toContain("sessions, conversion and order value");
  });

  it("reads the stat-band and rca endpoints only", async () => {
    const m = await load(true);
    const c = caps(true);
    expect(m.isEndpointFedByBrand("web-flow/stat-band", c)).toBe(true);
    expect(m.isEndpointFedByBrand("web-flow/rca", c)).toBe(true);
    for (const p of ["web-flow/summary", "web-flow/search", "web-flow/payment-funnel", "web-flow/mobile-experience", "web-flow/journeys"]) {
      expect(m.isEndpointFedByBrand(p, c), p).toBe(false);
    }
  });

  it("an export that does not mark the identity fed keeps the stat band alone", async () => {
    const m = await load(true);
    const c = caps(true, false);
    const visible = m.gateBoardSpec(m.BOARD_SPECS["web-flow"]!, c).tiles.map((t) => t.key);
    expect(visible).toEqual(["web-flow:stat-band"]);
    expect(m.isEndpointFedByBrand("web-flow/rca", c)).toBe(false);
  });
});

describe("a Shopify brand without sessions", () => {
  it("still hides the whole Web Flow board and reads none of it", async () => {
    const m = await load(true);
    const c = caps(false);
    expect(m.isBoardVisible("web-flow", c)).toBe(false);
    expect(m.isEndpointFedByBrand("web-flow/stat-band", c)).toBe(false);
    expect(m.isEndpointFedByBrand("web-flow/summary", c)).toBe(false);
  });
});
