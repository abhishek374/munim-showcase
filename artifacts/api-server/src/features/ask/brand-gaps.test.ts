/**
 * Gaps the Shopify brand evaluation found (d2c `Claude outputs/munim-brand-eval/report.md`),
 * fixed in brand mode only:
 *
 *   - Website sessions and conversion: with a brand folder, the SAME metric
 *     names (fact_web_event.sessions, cart_sessions, checkout_sessions,
 *     website_conversion_rate, cart_to_purchase_rate) read Shopify's own
 *     session counts through the data service's `shopify_*` functions. Legacy
 *     keeps the Pixel definitions, the same objects.
 *   - A window clamped to the days the sessions cover is stated on the label.
 *   - A gated metric's reason names the brand's display name, never the
 *     tenant id.
 *
 * The brand is read once at import (P1), so brand-mode cases re-import.
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// lib/db refuses to import without a URL; nothing here queries it. A closed
// local port, never the shared database.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");
const CAPS_FIXTURE = path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");
const SESSION_METRICS = {
  sessions: "shopify_sessions",
  cart_sessions: "shopify_cart_sessions",
  checkout_sessions: "shopify_checkout_sessions",
  website_conversion_rate: "shopify_website_conversion_rate",
  cart_to_purchase_rate: "shopify_cart_to_purchase_rate",
  session_to_cart_rate: "shopify_session_to_cart_rate",
} as const;

/** A copy of the fixture brand with a capabilities.json; `sessions` turns the five session metrics on. */
function brandDir(sessions: boolean): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "brand-gaps-"));
  for (const f of ["brand.json", "business_context.md", "semantic_overlay.json"]) copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  const caps = JSON.parse(readFileSync(CAPS_FIXTURE, "utf8"));
  if (sessions) {
    caps.flags.has_sessions = true;
    for (const m of Object.keys(SESSION_METRICS)) caps.metrics[`fact_web_event.${m}`] = { status: "partial" };
  }
  writeFileSync(path.join(dir, "capabilities.json"), JSON.stringify(caps));
  return dir;
}

async function load(dir: string | null) {
  vi.resetModules();
  if (dir) process.env["MUNIM_BRAND_DIR"] = dir;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  const schema = await import("./semantic-layer/schema.js");
  const tool = await import("./metric-tool.js");
  const planner = await import("./planner.js");
  return { schema, tool, planner };
}

const metricOf = (layer: { tables: Record<string, { metrics: { name: string }[] }> }, table: string, name: string) =>
  layer.tables[table]!.metrics.find((m) => m.name === name) as unknown as {
    spec: { kind: string; fn?: string; reason?: string; unblockedBy?: string };
    drivers?: unknown;
    anomalyProfile?: unknown;
    displayName: string;
    extraDimensions?: string[];
  };

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
  vi.unstubAllGlobals();
});

describe("website sessions: legacy keeps the Pixel definitions", () => {
  it("applyShopifySessions returns the base layer itself without a brand", async () => {
    const { schema } = await load(null);
    const { applyShopifySessions } = await import("./semantic-layer/shopify-sessions.js");
    expect(applyShopifySessions(schema.SEMANTIC_LAYER, null)).toBe(schema.SEMANTIC_LAYER);
    for (const name of Object.keys(SESSION_METRICS)) {
      const m = metricOf(schema.SEMANTIC_LAYER, "fact_web_event", name);
      expect(m.spec.kind, name).not.toBe("registry");
    }
    expect(metricOf(schema.SEMANTIC_LAYER, "fact_web_event", "website_conversion_rate").drivers).toBeDefined();
  });
});

describe("website sessions: a brand folder reads Shopify's session counts", () => {
  it("the same five metric names run the shopify_* functions; nothing else on the table changes", async () => {
    const { schema, tool } = await load(brandDir(true));
    for (const [name, fn] of Object.entries(SESSION_METRICS)) {
      const m = metricOf(schema.SEMANTIC_LAYER, "fact_web_event", name);
      expect(m.spec, name).toEqual({ kind: "registry", fn });
      expect(m.drivers, name).toBeUndefined();
      expect(m.anomalyProfile, name).toBeUndefined();
      // day / week / month for every one; Shopify's session segments only for a session-only metric
      // (orders carry no Shopify referrer), 6-Oct-2026
      const time = ["event_date", "week", "month"];
      const ordersBased = name === "website_conversion_rate" || name === "cart_to_purchase_rate";
      expect(m.extraDimensions, name).toEqual(ordersBased ? time : [...time, "referrer_source", "device_type", "landing_page_path"]);
      const spec = tool.resolveSpec({ table: "fact_web_event", metric: name } as never);
      expect("kind" in spec && spec.kind, name).toBe("registry");
    }
    // Names and display names are the universal list's.
    expect(metricOf(schema.SEMANTIC_LAYER, "fact_web_event", "website_conversion_rate").displayName).toBe("Website Conversion Rate (%)");
    // A Pixel-only metric on the same table is still gated, with its own unblocker.
    const view = metricOf(schema.SEMANTIC_LAYER, "fact_web_event", "view_to_cart_rate");
    expect(view.spec.kind).toBe("not_computable");
  });

  it("the planner offers the session metrics and describes Shopify sessions, not the Pixel", async () => {
    const { planner } = await load(brandDir(true));
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    expect(prompt).not.toMatch(/fact_web_event\.website_conversion_rate — [^\n]*\[NOT COMPUTABLE/);
    // Brand mode tags a gated metric with its unblocker ("[NOT COMPUTABLE — needs: …]").
    expect(prompt).toMatch(/fact_web_event\.view_to_cart_rate — [^\n]*\[NOT COMPUTABLE — needs: /);
    expect(prompt).toContain("hourly rows only for about the last 35 days");
  });

  it("a brand without sessions sees them NOT COMPUTABLE, as before", async () => {
    const { schema } = await load(brandDir(false));
    const m = metricOf(schema.SEMANTIC_LAYER, "fact_web_event", "sessions");
    expect(m.spec.kind).toBe("not_computable");
    expect(m.spec.unblockedBy).toMatch(/session data/);
  });
});

describe("the gated reason names the brand", () => {
  it("uses brand.json's display name, never the tenant id", async () => {
    const { schema } = await load(brandDir(false));
    const cover = metricOf(schema.SEMANTIC_LAYER, "v4_inventory_snapshot", "days_of_cover");
    expect(cover.spec.reason).toContain("not available for Acme Gifts");
    expect(cover.spec.reason).not.toContain("t_pilot");
    expect(cover.spec.reason).not.toContain("t_acme");
  });

  it("falls back to 'this brand' with no display name", async () => {
    const { schema } = await load(null);
    const { applyCapabilityGate } = await import("./capability-gate.js");
    const { parseCapabilities } = await import("../../lib/capabilities.js");
    const layer = structuredClone(schema.semanticLayerNow());
    applyCapabilityGate(layer, parseCapabilities(JSON.parse(readFileSync(CAPS_FIXTURE, "utf8"))), null);
    const cover = metricOf(layer, "v4_inventory_snapshot", "days_of_cover");
    expect(cover.spec.reason).toContain("not available for this brand");
    expect(cover.spec.reason).not.toContain("t_pilot");
  });
});

describe("a window clamped to the session coverage", () => {
  it("is stated on the label, with the days actually covered", async () => {
    const { tool } = await load(brandDir(true));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          value: 0.97,
          meta: {
            dimension: [],
            dateRange: { lastNDays: 60 },
            window: {
              start: "2026-08-28",
              end: "2026-09-20",
              clampedToCoverage: true,
              requestedStart: "2026-07-23",
              requestedEnd: "2026-09-20",
              coverageFrom: "2026-08-28",
              coverageTo: "2026-09-20",
            },
          },
        }),
      })),
    );
    const [r] = await tool.executeMetricCalls([
      { table: "fact_web_event", metric: "website_conversion_rate", dateRange: { lastNDays: 60 } },
    ]);
    expect(r!.status).toBe("ok");
    expect(r!.window).toMatchObject({ clampedToCoverage: true, coverageFrom: "2026-08-28" });
    expect(r!.label).toContain(
      "PARTIAL: the session data covers only 2026-08-28 to 2026-09-20, so these figures are for 2026-08-28 to 2026-09-20, not the full window asked for (2026-07-23 to 2026-09-20)",
    );
  });

  it("a call with no window names the covered days", async () => {
    const { tool } = await load(brandDir(true));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          value: 81133,
          meta: { dimension: [], dateRange: null, window: { start: "2026-08-28", end: "2026-09-20", coverageFrom: "2026-08-28", coverageTo: "2026-09-20" } },
        }),
      })),
    );
    const [r] = await tool.executeMetricCalls([{ table: "fact_web_event", metric: "sessions" }]);
    expect(r!.label).toContain("(every day the session data covers: 2026-08-28 to 2026-09-20)");
  });
});
