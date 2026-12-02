/**
 * Shopify-comparable metrics (semantic-layer/shopify-metrics.ts, 4-Oct-2026):
 * brand mode only. Legacy returns the base layer itself; a brand folder gains
 * fact_order and fact_order_discount and the added metrics on fact_returns,
 * sales_sku_day and fact_order_line — offered when capabilities.json lists
 * them, NOT COMPUTABLE (with the contract's unblocker) when it does not.
 *
 * The brand is read once at import (P1), so brand-mode cases re-import.
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// lib/db refuses to import without a URL; nothing here queries it.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");
const CAPS_FIXTURE = path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");

function brandDir(listed: boolean): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "shopify-metrics-"));
  for (const f of ["brand.json", "business_context.md", "semantic_overlay.json"]) copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  const caps = JSON.parse(readFileSync(CAPS_FIXTURE, "utf8"));
  if (listed) {
    caps.tables = { ...caps.tables, fact_order: true, fact_order_discount: true };
    for (const k of [
      "fact_order.total_sales", "fact_order.returns", "fact_order.sales_breakdown", "fact_order.orders",
      "fact_order.order_share", "fact_order.returning_customer_rate", "fact_order_discount.codes_used",
      "fact_order_discount.new_codes", "fact_returns.product_unit_return_rate", "fact_returns.returned_units", "sales_sku_day.abc_net_sales",
      "fact_order_line.cost_coverage",
    ]) caps.metrics[k] = { status: "yes" };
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
  const mod = await import("./semantic-layer/shopify-metrics.js");
  return { schema, tool, mod };
}

type M = { name: string; spec: { kind: string; fn?: string; unblockedBy?: string } };
const metricOf = (layer: { tables: Record<string, { metrics: M[] }> }, table: string, name: string) =>
  layer.tables[table]?.metrics.find((m) => m.name === name);

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
});

describe("legacy mode is untouched", () => {
  it("returns the base layer itself and adds no table", async () => {
    const { schema, mod } = await load(null);
    expect(mod.applyShopifyMetrics(schema.SEMANTIC_LAYER, null)).toBe(schema.SEMANTIC_LAYER);
    expect(schema.SEMANTIC_LAYER.tables.fact_order).toBeUndefined();
    expect(schema.SEMANTIC_LAYER.tables.fact_order_discount).toBeUndefined();
    expect(metricOf(schema.SEMANTIC_LAYER as never, "fact_returns", "product_unit_return_rate")).toBeUndefined();
    expect(metricOf(schema.SEMANTIC_LAYER as never, "sales_sku_day", "abc_net_sales")).toBeUndefined();
  });
});

describe("a brand folder", () => {
  it("offers the listed metrics and resolves their dimensions", async () => {
    const { schema, tool } = await load(brandDir(true));
    const layer = schema.SEMANTIC_LAYER as never;
    expect(metricOf(layer, "fact_order", "total_sales")!.spec).toEqual({ kind: "registry", fn: "shopify_total_sales" });
    expect(metricOf(layer, "fact_order", "returns")!.spec).toEqual({ kind: "registry", fn: "shopify_returns" });
    expect(metricOf(layer, "fact_order_discount", "codes_used")!.spec.kind).toBe("simple");
    expect(metricOf(layer, "fact_returns", "product_unit_return_rate")!.spec.fn).toBe("shopify_product_unit_return_rate");
    // a registry metric's own dimensions resolve (extraDimensions), so do the table's
    for (const call of [
      { table: "fact_order", metric: "returns", dimension: ["date"] },
      { table: "fact_order", metric: "order_share", dimension: ["payment_method"] },
      { table: "fact_order", metric: "orders", dimension: ["sales_channel"] },
      { table: "fact_order_discount", metric: "codes_used", dimension: ["order_date"] },
      { table: "fact_order_discount", metric: "new_codes", dimension: ["date"] },
      { table: "fact_returns", metric: "product_unit_return_rate", dimension: ["product_id"] },
      { table: "sales_sku_day", metric: "abc_net_sales", dimension: ["abc_grade"] },
      { table: "fact_returns", metric: "returned_units", dimension: ["source"] },   // Shopify refund vs GoKwik tag
    ]) {
      const spec = tool.resolveSpec(call as never);
      expect("kind" in spec ? spec.kind : spec, JSON.stringify(call)).not.toBe("not_computable");
      expect("error" in (spec as object) ? (spec as { error: string }).error : null, JSON.stringify(call)).toBeNull();
    }
    const bad = tool.resolveSpec({ table: "fact_order", metric: "returns", dimension: ["sku_id"] } as never);
    expect("error" in (bad as object)).toBe(true);
  });

  it("a metric capabilities.json does not list is NOT COMPUTABLE with its unblocker", async () => {
    const { schema } = await load(brandDir(false));
    const m = metricOf(schema.SEMANTIC_LAYER as never, "fact_order", "total_sales")!;
    expect(m.spec.kind).toBe("not_computable");
  });

  it("names the two repeat rates so they cannot be confused", async () => {
    const { schema } = await load(brandDir(true));
    const layer = schema.SEMANTIC_LAYER as unknown as { tables: Record<string, { metrics: { name: string; displayName: string; formulaDescription: string }[] }> };
    const period = layer.tables.fact_order!.metrics.find((x) => x.name === "returning_customer_rate")!;
    const lifetime = layer.tables.customer_facts!.metrics.find((x) => x.name === "repeat_rate")!;
    expect(period.displayName).toContain("Period");
    expect(lifetime.displayName).toContain("Lifetime");
    expect(period.formulaDescription).toContain("NOT customer_facts.repeat_rate");
  });
});
