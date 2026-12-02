/**
 * Multi-brand tenant isolation (P0) — one API process, the demo plus two brand
 * folders, every brand-dependent read chosen per request (lib/brand-context.ts).
 *
 * Two brands with deliberately different overlays, business contexts and
 * capabilities. Proves, inside ONE process and with interleaved async work:
 *   - getBrand(), capabilities, the semantic layer (overlay + gate), column
 *     values, the business context and per-brand caches each answer with the
 *     current brand's own value — never the other brand's;
 *   - every call to the data service names the current brand in its header,
 *     overwriting any header a caller (or a browser) put there;
 *   - the request's brand comes from the signed-in USER (requireAuth), never
 *     from the request; a user whose brand is not held gets 403;
 *   - snapshot keys, schedule slugs and job brands are namespaced, and a job
 *     whose key and descriptor disagree runs as no brand at all;
 *   - resetting one brand's state leaves the other's untouched.
 * No database: the user→brand lookup is stubbed.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import {
  brandClientId,
  brandForClientId,
  brandScoped,
  currentBrandId,
  DEMO_BRAND_ID,
  installDataServiceBrandHeader,
  knownBrandIds,
  resetBrandState,
  runWithBrand,
} from "./brand-context.js";
import { getBrand, resetBrandCache } from "./brand-profile.js";
import { getCapabilities, isMetricAvailable } from "./capabilities.js";

const ROOT = mkdtempSync(path.join(tmpdir(), "munim-brands-"));

function brandFolder(id: string, name: string, opts: { overlayGotcha: string; context: string; caps: Record<string, "yes" | "no">; category: string }): void {
  const dir = path.join(ROOT, id);
  mkdirSync(path.join(dir, "v3"), { recursive: true });
  writeFileSync(path.join(dir, "brand.json"), JSON.stringify({ version: 1, brand_id: id, display_name: name, short_name: name, source: "shopify", stores: [{ id: "web", name: "Online store", type: "online" }] }));
  writeFileSync(
    path.join(dir, "semantic_overlay.json"),
    JSON.stringify({
      version: 1,
      gotchas: [opts.overlayGotcha],
      metric_overrides: { "v4_trading_day.net_sales": { description: `${name.toUpperCase()}-DEFINITION` } },
      column_values: { "dim_sku.category": [opts.category] },
    }),
  );
  writeFileSync(path.join(dir, "business_context.md"), `# ${name}\n\n- ${opts.context}\n`);
  writeFileSync(
    path.join(dir, "capabilities.json"),
    JSON.stringify({ version: 1, brand_id: id, flags: {}, tables: {}, metrics: Object.fromEntries(Object.entries(opts.caps).map(([k, v]) => [k, { status: v }])) }),
  );
}

brandFolder("t_alpha", "Alpha", { overlayGotcha: "ALPHA-GOTCHA", context: "ALPHA sells candles online.", caps: { "v4_trading_day.net_sales": "yes", "v4_trading_day.bills": "no" }, category: "AlphaCandles" });
brandFolder("t_beta", "Beta", { overlayGotcha: "BETA-GOTCHA", context: "BETA sells shoes online.", caps: { "v4_trading_day.net_sales": "yes", "v4_trading_day.bills": "yes" }, category: "BetaShoes" });

const saved = { ...process.env };
beforeAll(() => {
  process.env["MUNIM_BRANDS_ROOT"] = ROOT;
  delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
});
afterAll(() => {
  process.env = saved;
  resetBrandCache();
});
beforeEach(() => resetBrandCache());

const tick = () => new Promise((r) => setTimeout(r, Math.random() * 5));

describe("brand selection", () => {
  it("knows the demo and every valid folder", () => {
    expect(knownBrandIds().sort()).toEqual(["demo", "t_alpha", "t_beta"]);
  });

  it("outside any request is the demo, never a brand", () => {
    expect(currentBrandId()).toBe(DEMO_BRAND_ID);
    expect(getBrand()).toBeNull();
    expect(getCapabilities()).toBeNull();
  });

  it("each brand reads its own folder, capabilities and semantic layer — interleaved", async () => {
    const { SEMANTIC_LAYER } = await import("../features/ask/semantic-layer/schema.js");
    const { COLUMN_VALUES } = await import("../features/ask/semantic-layer/column-values-source.js");
    const { businessContextBlock, brandPlanningBlock } = await import("../features/ask/business-context.js");
    const read = (id: string) =>
      runWithBrand(id, async () => {
        const out: string[] = [];
        for (let i = 0; i < 3; i++) {
          await tick(); // other brands' work runs in between
          const def = SEMANTIC_LAYER.tables["v4_trading_day"]!.metrics.find((m) => m.name === "net_sales")!.formulaDescription;
          const bills = SEMANTIC_LAYER.tables["v4_trading_day"]!.metrics.find((m) => m.name === "bills")!;
          out.push(
            [
              getBrand()?.brand.display_name ?? "demo",
              getCapabilities()?.brand_id ?? "none",
              String(isMetricAvailable("v4_trading_day.bills")),
              def.includes("ALPHA-DEFINITION") ? "A-def" : def.includes("BETA-DEFINITION") ? "B-def" : "base-def",
              bills.spec.kind,
              (COLUMN_VALUES["dim_sku.category"] ?? []).join("|").slice(0, 20),
              businessContextBlock().includes("ALPHA sells") ? "A-ctx" : businessContextBlock().includes("BETA sells") ? "B-ctx" : "demo-ctx",
              brandPlanningBlock().includes("ALPHA-GOTCHA") ? "A-got" : brandPlanningBlock().includes("BETA-GOTCHA") ? "B-got" : "no-got",
            ].join(","),
          );
        }
        return out;
      });
    const [a, b, d] = await Promise.all([read("t_alpha"), read("t_beta"), read(DEMO_BRAND_ID)]);
    for (const row of a) expect(row).toBe("Alpha,t_alpha,false,A-def,not_computable,AlphaCandles,A-ctx,A-got");
    for (const row of b) expect(row.split(",").slice(0, 4).join(",") + "," + row.split(",").slice(5).join(",")).toBe("Beta,t_beta,true,B-def,BetaShoes,B-ctx,B-got");
    for (const row of d) {
      expect(row.startsWith("demo,none,true,base-def")).toBe(true);
      expect(row).not.toMatch(/Alpha|Beta|A-|B-/);
    }
  });

  it("a brand-scoped cache never answers another brand, and resetting one brand keeps the other", () => {
    let built = 0;
    const scoped = brandScoped((id) => ({ id, n: ++built }));
    const a1 = runWithBrand("t_alpha", () => scoped());
    const b1 = runWithBrand("t_beta", () => scoped());
    expect(a1.id).toBe("t_alpha");
    expect(b1.id).toBe("t_beta");
    expect(runWithBrand("t_alpha", () => scoped())).toBe(a1);
    resetBrandState("t_alpha");
    expect(runWithBrand("t_alpha", () => scoped())).not.toBe(a1);
    expect(runWithBrand("t_beta", () => scoped())).toBe(b1);
  });
});

describe("the data service is always told the brand", () => {
  it("adds the current brand's header to data-service calls only, overwriting a caller's", async () => {
    const seen: { url: string; brand: string | null }[] = [];
    const statuses: number[] = [];
    const g = globalThis as typeof globalThis & { [k: symbol]: unknown };
    const original = g.fetch;
    delete g[Symbol.for("munim.dataServiceBrandFetch")];
    g.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const brand = new Headers(init?.headers).get("x-munim-brand");
      seen.push({ url, brand });
      // An "old" data service at /legacy ignores the header and echoes nothing.
      return new Response("{}", { headers: brand && !url.includes("/legacy") ? { "x-munim-brand": brand } : {} });
    }) as typeof fetch;
    try {
      process.env["DATA_SERVICE_URL"] = "http://data.internal:8099";
      installDataServiceBrandHeader();
      await runWithBrand("t_alpha", () => fetch("http://data.internal:8099/data/version", { headers: { "x-munim-brand": "t_beta" } }));
      await runWithBrand("t_beta", () => fetch("http://data.internal:8099/data/metric", { method: "POST" }));
      await fetch("http://data.internal:8099/data/version");
      await runWithBrand("t_alpha", () => fetch("https://generativelanguage.googleapis.com/x"));
      statuses.push((await runWithBrand("t_beta", () => fetch("http://data.internal:8099/data/version"))).status);
      statuses.push((await runWithBrand("t_beta", () => fetch("http://data.internal:8099/legacy/version"))).status);
    } finally {
      g.fetch = original;
      delete g[Symbol.for("munim.dataServiceBrandFetch")];
    }
    expect(seen.map((s) => s.brand)).toEqual(["t_alpha", "t_beta", "demo", null, "t_beta", "t_beta"]);
    // A response that does not echo the brand is refused, never passed on.
    expect(statuses).toEqual([200, 502]);
  });
});

describe("the brand comes from the signed-in user, never the request", () => {
  async function appFor(userId: string | undefined) {
    const { requireAuth } = await import("../features/auth/middleware.js");
    const { _setUserBrandLookupForTest } = await import("../features/auth/user-brand.js");
    _setUserBrandLookupForTest(async (u) => ({ anurag: "t_alpha", beta_owner: "t_beta", stale: "t_gone" } as Record<string, string>)[u] ?? null);
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { session: { userId?: string } }).session = { userId };
      next();
    });
    app.get("/whoami", requireAuth, (_req, res) => {
      res.json({ brand: currentBrandId(), name: getBrand()?.brand.display_name ?? null });
    });
    return app;
  }

  it("a PilotStore-style user reads only their brand, whatever the request says", async () => {
    const res = await request(await appFor("anurag")).get("/whoami?brandId=t_beta").set("x-munim-brand", "t_beta");
    expect(res.body).toEqual({ brand: "t_alpha", name: "Alpha" });
  });

  it("a user with no brand is the demo's", async () => {
    const res = await request(await appFor("someone")).get("/whoami");
    expect(res.body).toEqual({ brand: "demo", name: null });
  });

  it("a user whose brand this deployment does not hold is refused, not given another brand", async () => {
    const res = await request(await appFor("stale")).get("/whoami");
    expect(res.status).toBe(403);
  });

  it("no session is 401", async () => {
    const res = await request(await appFor(undefined)).get("/whoami");
    expect(res.status).toBe(401);
  });
});

describe("keys, rows and jobs are namespaced by brand", () => {
  it("snapshot keys, schedule slugs and client ids differ per brand; the demo's are unchanged", async () => {
    const { buildCanonicalKey, nsSlug, unNsSlug } = await import("../features/materializations/board-catalog.js");
    expect(buildCanonicalKey("trading/day", "grain=network")).toBe("v3:trading/day?grain=network");
    expect(runWithBrand("t_alpha", () => buildCanonicalKey("trading/day", "grain=network"))).toBe("brand:t_alpha:v3:trading/day?grain=network");
    expect(runWithBrand("t_beta", () => nsSlug("network-pulse"))).toBe("brand:t_beta:network-pulse");
    expect(unNsSlug("brand:t_beta:network-pulse")).toBe("network-pulse");
    expect(nsSlug("network-pulse")).toBe("network-pulse");
    expect(brandClientId()).toBe("default");
    expect(runWithBrand("t_alpha", () => brandClientId())).toBe("t_alpha");
    expect(brandForClientId("default")).toBe("demo");
    expect(brandForClientId("t_beta")).toBe("t_beta");
    expect(brandForClientId("t_gone")).toBeNull();
  });

  it("a job runs as the brand of its key; a key/descriptor mismatch runs as no brand", async () => {
    const { jobBrandId } = await import("../features/materializations/worker.js");
    expect(jobBrandId({ canonicalKey: "brand:t_alpha:v3:meta", descriptor: { brandId: "t_alpha" } })).toBe("t_alpha");
    expect(jobBrandId({ canonicalKey: "brand:t_alpha:v3:meta", descriptor: { brandId: "t_beta" } })).toBeNull();
    expect(jobBrandId({ canonicalKey: "v3:meta", descriptor: {} })).toBe("demo");
    expect(jobBrandId({ canonicalKey: "v3:meta", descriptor: { brandId: "t_beta" } })).toBeNull();
    // An un-namespaced key is the demo's: a brand stamp on one is refused, never trusted.
    expect(jobBrandId({ canonicalKey: "digest-card:c1:x:slot", descriptor: { brandId: "t_beta" } })).toBeNull();
    expect(jobBrandId({ canonicalKey: "digest-card:c1:x:slot", descriptor: {} })).toBe("demo");
    expect(jobBrandId({ canonicalKey: "brand:t_beta:digest-card:c1:x:slot", descriptor: { brandId: "t_beta" } })).toBe("t_beta");
    expect(jobBrandId({ canonicalKey: "brand:t_gone:v3:meta", descriptor: {} })).toBeNull();
  });
});
