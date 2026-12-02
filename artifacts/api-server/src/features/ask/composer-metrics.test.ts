/**
 * B9 (7-Oct-2026): the measures Ask's composer kept hand-writing as custom formulas are
 * registered metrics in brand mode (semantic-layer/composer-metrics.ts), the order channel
 * is a dimension on order_facts, legacy (the demo) is untouched, and a brand contract that
 * predates them gives each one its sibling's status (capability-gate.ts SIBLING_DERIVED).
 * The numbers are pinned by the data service's tests/test_composer_metrics.py (DuckDB over a
 * copy of the PilotStore brand folder). No model call, no database.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";
process.env["MUNIM_BRAND_DIR"] = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");

const { resetBrandCache } = await import("../../lib/brand-profile.js");
resetBrandCache?.();
const { parseCapabilities } = await import("../../lib/capabilities.js");
const { _resetCapabilityGateForTest, applyCapabilityGate } = await import("./capability-gate.js");
const { semanticLayerNow, isComputable } = await import("./semantic-layer/schema.js");
const { applyComposerMetrics, COMPOSER_METRICS } = await import("./semantic-layer/composer-metrics.js");
const { resolveSpec } = await import("./metric-tool.js");

type SemanticLayer = import("./semantic-layer/schema.js").SemanticLayer;

const NEW = {
  "customer_facts.spend_per_customer_60d": "spend_per_customer_60d",
  "customer_facts.repeat_rate_by_first_product": "repeat_rate_by_first_product",
  "customer_facts.repeat_order_unit_share": "repeat_order_unit_share",
  "product_facts.days_to_n_units": "days_to_n_units",
  "order_lines.aov_basket_mix": "aov_basket_mix",
  "v4_trading_day.peak_week": "peak_week",
} as const;

const metric = (layer: SemanticLayer, ref: string) => {
  const [table, name] = ref.split(".");
  return layer.tables[table!]?.metrics.find((m) => m.name === name);
};

afterEach(() => _resetCapabilityGateForTest());

describe("B9 — the composer's hand-written measures are registered metrics in brand mode", () => {
  it("each is a registry metric on its table", () => {
    const layer = semanticLayerNow();
    for (const [ref, fn] of Object.entries(NEW)) {
      expect(metric(layer, ref)?.spec, ref).toEqual({ kind: "registry", fn });
    }
    expect(Object.values(COMPOSER_METRICS).flat()).toHaveLength(Object.keys(NEW).length);
  });

  it("customer_facts no longer tells the planner to hand-write the first-product repeat rate", () => {
    const gotchas = semanticLayerNow().tables.customer_facts!.gotchas ?? [];
    expect(gotchas.some((g) => g.includes("is a custom query over the order lines"))).toBe(false);
    expect(gotchas.some((g) => g.includes("repeat_rate_by_first_product"))).toBe(true);
  });

  it("s2: order_facts carries the Shopify sales channel as a dimension, with the web-channel reading", () => {
    const of = semanticLayerNow().tables.order_facts!;
    expect(of.dimensions).toContain("sales_channel");
    expect(of.columns.map((c) => c.name)).toContain("sales_channel");
    expect((of.gotchas ?? []).join(" ")).toMatch(/Online Store.*GoKwik checkout/);
    const spec = resolveSpec({ table: "order_facts", metric: "avg_order_value", dimension: ["sales_channel"] } as never);
    expect("error" in spec).toBe(false);
  });

  it("product-grain dimensions resolve on customer_facts for the product metrics only", () => {
    const ok = resolveSpec({ table: "customer_facts", metric: "repeat_rate_by_first_product", dimension: ["product_title"] } as never);
    expect("error" in ok).toBe(false);
    const bad = resolveSpec({ table: "customer_facts", metric: "repeat_rate", dimension: ["product_title"] } as never);
    expect("error" in bad && bad.error).toMatch(/not valid/);
  });

  it("legacy (no brand) is the base layer itself: the demo's prompt cannot move", () => {
    const base = structuredClone(semanticLayerNow());
    expect(applyComposerMetrics(base, null)).toBe(base);
  });
});

describe("B9 — a contract that predates the metrics gives each its sibling's status", () => {
  const raw = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8"));
  const withSiblings = (status: "yes" | "no") => {
    const caps = structuredClone(raw);
    for (const k of ["customer_facts.repeat_rate_60d", "product_facts.launch_units_30d", "order_lines.aov_with_category", "v4_trading_day.net_sales"]) {
      caps.metrics[k] = status === "yes" ? { status: "yes" } : { status: "no", unblocker: "no data", reason: "data_missing" };
    }
    return caps;
  };

  it("available with available siblings (PilotStore before its next export)", () => {
    const layer = structuredClone(semanticLayerNow());
    applyCapabilityGate(layer, parseCapabilities(withSiblings("yes")));
    for (const ref of Object.keys(NEW)) expect(isComputable(metric(layer, ref)!), ref).toBe(true);
  });

  it("refused with refused siblings, naming the sibling's unblocker", () => {
    const layer = structuredClone(semanticLayerNow());
    applyCapabilityGate(layer, parseCapabilities(withSiblings("no")));
    for (const ref of Object.keys(NEW)) {
      const spec = metric(layer, ref)!.spec;
      expect(spec.kind, ref).toBe("not_computable");
      expect(spec.kind === "not_computable" && spec.unblockedBy, ref).toBe("no data");
    }
  });

  it("an explicit contract entry wins over the sibling", () => {
    const caps = withSiblings("yes");
    caps.metrics["v4_trading_day.peak_week"] = { status: "no", unblocker: "assessed: not enough history", reason: "history_short" };
    const layer = structuredClone(semanticLayerNow());
    applyCapabilityGate(layer, parseCapabilities(caps));
    expect(isComputable(metric(layer, "v4_trading_day.peak_week")!)).toBe(false);
    expect(isComputable(metric(layer, "order_lines.aov_basket_mix")!)).toBe(true);
  });
});
