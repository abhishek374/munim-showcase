/**
 * Drift guard for Tracker row 222 (promote declared baseline thresholds into
 * a targets table): schema.ts's baselineRule prose interpolates from
 * BUSINESS_TARGETS, so this only fails if someone hand-edits a baselineRule
 * back to a literal number without going through the generated const, or
 * edits the business_targets table without regenerating.
 */
import { describe, it, expect } from "vitest";
import { SEMANTIC_LAYER } from "./schema.js";
import { BUSINESS_TARGETS } from "./business-targets.generated.js";

describe("business_targets drift guard", () => {
  it("every declared target's value appears in its metric's baselineRule prose", () => {
    for (const target of Object.values(BUSINESS_TARGETS)) {
      const table = SEMANTIC_LAYER.tables[target.metric_table];
      expect(table, `metric_table ${target.metric_table} for ${target.target_key} not found in SEMANTIC_LAYER`).toBeDefined();
      const metric = table!.metrics.find((m) => m.name === target.metric_name);
      expect(metric, `metric ${target.metric_table}.${target.metric_name} for ${target.target_key} not found`).toBeDefined();

      const values = [target.value, target.value_high].filter((v): v is number => v !== null);
      for (const v of values) {
        // toFixed(1)-formatted values (e.g. 2.0, 1.0) render without the
        // trailing zero when interpolated bare — accept either form.
        const plain = String(v);
        const fixed = v.toFixed(1);
        expect(
          metric!.baselineRule.includes(plain) || metric!.baselineRule.includes(fixed),
          `${target.metric_table}.${target.metric_name} baselineRule "${metric!.baselineRule}" does not cite ${v} declared by business_targets row ${target.target_key}`,
        ).toBe(true);
      }
    }
  });

  it("business_targets semantic-layer table is registered", () => {
    expect(SEMANTIC_LAYER.tables.business_targets).toBeDefined();
    expect(SEMANTIC_LAYER.tables.business_targets!.realSource).toBe("data/v3/business_targets.parquet");
  });
});
