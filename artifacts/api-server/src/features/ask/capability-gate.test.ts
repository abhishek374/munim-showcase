/**
 * Ask's capability gate (brand contract §1): a metric the brand cannot feed
 * reaches the planner as NOT COMPUTABLE with the contract's unblocker — the
 * existing "needs X" path — never as an offer, and a raw-column read of a
 * table the brand has no data for is refused the same way. Legacy mode leaves
 * the semantic layer exactly as it is.
 *
 * Runs on deep copies of SEMANTIC_LAYER: the real one is gated once, at import,
 * from the process's own capabilities (none in tests — legacy).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCapabilities } from "../../lib/capabilities.js";
import { _resetCapabilityGateForTest, applyCapabilityGate, capabilityGatedSpec, gatedColumnNames } from "./capability-gate.js";
import { semanticLayerNow, SEMANTIC_LAYER, isComputable, type SemanticLayer } from "./semantic-layer/schema.js";
import { resolveSpec } from "./metric-tool.js";

const PILOTSTORE = parseCapabilities(
  JSON.parse(readFileSync(resolve(__dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

const copy = (): SemanticLayer => structuredClone(semanticLayerNow());
const metric = (layer: SemanticLayer, ref: string) => {
  const [table, name] = ref.split(".");
  return layer.tables[table!]!.metrics.find((m) => m.name === name)!;
};

afterEach(() => _resetCapabilityGateForTest());

describe("legacy mode", () => {
  it("leaves the semantic layer untouched", () => {
    const layer = copy();
    applyCapabilityGate(layer, null);
    expect(layer).toEqual(SEMANTIC_LAYER);
    expect(capabilityGatedSpec(["v4_inventory_snapshot"])).toBeNull();
  });

  it("the live layer offers stock metrics (no capabilities.json in tests)", () => {
    expect(isComputable(metric(SEMANTIC_LAYER, "v4_inventory_snapshot.days_of_cover"))).toBe(true);
  });
});

describe("PilotStore on Shopify", () => {
  it("turns unavailable metrics into not_computable with the contract's unblocker", () => {
    const layer = copy();
    applyCapabilityGate(layer, PILOTSTORE);
    const cover = metric(layer, "v4_inventory_snapshot.days_of_cover");
    expect(cover.spec.kind).toBe("not_computable");
    expect(cover.spec.kind === "not_computable" && cover.spec.unblockedBy).toMatch(/Stock counts/);
    expect(cover.alertPolicies).toBeUndefined();
    const sessions = metric(layer, "fact_web_event.sessions");
    expect(sessions.spec.kind === "not_computable" && sessions.spec.unblockedBy).toMatch(/session data/);
  });

  it("keeps every available metric's spec exactly as it was", () => {
    const layer = copy();
    applyCapabilityGate(layer, PILOTSTORE);
    for (const ref of ["v4_trading_day.net_sales", "v4_trading_day.gross_profit", "fact_returns.return_rate", "sales_sku_day.sku_units"]) {
      expect(metric(layer, ref).spec, ref).toEqual(metric(SEMANTIC_LAYER, ref).spec);
    }
    // net_sales keeps its look-back policies (its forecast is available).
    expect(metric(layer, "v4_trading_day.net_sales").alertPolicies?.length).toBeGreaterThan(0);
  });

  it("offers the planner only available metrics as computable", () => {
    const layer = copy();
    applyCapabilityGate(layer, PILOTSTORE);
    for (const t of Object.values(layer.tables)) {
      for (const m of t.metrics) {
        const key = `${t.name}.${m.name}`;
        // A base metric added after the subset sheet follows the brand's flag
        // (capability-gate.ts FLAG_DERIVED) until the exporter lists it.
        const flagDerived = key === "customer_facts.repeat_rate" && !PILOTSTORE.metrics[key];
        const status = flagDerived ? ((PILOTSTORE.flags as Record<string, boolean>)["has_customer_ids"] ? "yes" : "no") : (PILOTSTORE.metrics[key]?.status ?? "no");
        if (status === "no") expect(isComputable(m), key).toBe(false);
      }
    }
  });

  it("refuses raw-column reads of a table the brand has no data for", () => {
    applyCapabilityGate(copy(), PILOTSTORE);
    const spec = capabilityGatedSpec(["v4_inventory_snapshot"]);
    expect(spec?.kind).toBe("not_computable");
    // By the real file name too, as a rawSpec names it.
    expect(capabilityGatedSpec(["data/v3/inventory_snapshot.parquet"])?.kind).toBe("not_computable");
    expect(capabilityGatedSpec(["v4_trading_day"])).toBeNull();
    const resolved = resolveSpec({
      table: "v4_inventory_snapshot",
      metric: "raw",
      rawSpec: { table: "inventory_snapshot", aggregation: "sum", column: "on_hand_qty" },
    } as never);
    expect("kind" in resolved && resolved.kind).toBe("not_computable");
  });

  it("blocks a refused metric's columns for a DATA reason, never for one nobody assessed (6-Oct-2026)", () => {
    // not in the contract at all: refused as a metric, but its column stays readable
    const unlisted = structuredClone(PILOTSTORE);
    delete (unlisted.metrics as Record<string, unknown>)["product_facts.launch_hit_rate"];
    delete (unlisted.metrics as Record<string, unknown>)["product_facts.launch_dud_rate"];
    delete (unlisted.metrics as Record<string, unknown>)["product_facts.launches_scored"];
    const layer = copy();
    applyCapabilityGate(layer, unlisted);
    expect(isComputable(metric(layer, "product_facts.launch_hit_rate"))).toBe(false);
    expect(gatedColumnNames()).not.toContain("product_facts.is_launch_hit");
    _resetCapabilityGateForTest();
    // the same metric refused for a data reason: its columns are blocked too
    const missing = structuredClone(unlisted);
    for (const m of ["launch_hit_rate", "launch_dud_rate", "launches_scored"]) {
      (missing.metrics as Record<string, unknown>)[`product_facts.${m}`] =
        { status: "no", unblocker: "The export has no product_facts", reason: "data_missing" };
    }
    applyCapabilityGate(copy(), missing);
    expect(gatedColumnNames()).toContain("product_facts.is_launch_hit");
  });
});
