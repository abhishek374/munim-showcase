/**
 * Brand overlay on the base semantic layer (munim-brand-contract.md §1,
 * `semantic_overlay.json`).
 *
 * The base layer in schema.ts is meant to be brand-neutral. Statements that
 * are only true of the legacy PilotStore POS universe — its store names, its
 * synthetic data's edge date, its row counts and data quirks — are wrapped in
 * `legacyOnly(...)` / `legacyOr(...)` where they stand, so legacy mode keeps
 * the exact text and order it always had (the LEGACY OVERLAY), and a loaded
 * brand never sees them. A brand's own facts arrive through its
 * semantic_overlay.json instead:
 *
 *   gotchas / sample_questions  brand-wide, rendered by brandSemanticBlock()
 *   metric_overrides            "<table>.<metric>" → prose fields; override wins,
 *                               and an override never ADDS a metric
 *   column_values               replaces column-values.generated.ts (see column-values-source.ts)
 *
 * Evaluated per brand, not per process: every helper here reads getBrand(),
 * which is the REQUEST's brand (lib/brand-context.ts, AsyncLocalStorage), and
 * schema.ts builds SEMANTIC_LAYER once per brand (brandScoped + brandProxy,
 * applyBrandOverlay applied) — so the demo and each brand get their own layer
 * in one process, rebuilt when that brand's state is reset.
 */
import { getBrand, type LoadedBrand, type MetricOverride } from "../../../lib/brand-profile.js";
import type { SemanticLayer } from "./schema.js";

/** Items true only of the legacy PilotStore POS universe: kept in legacy mode, dropped for a brand. */
export function legacyOnly(...items: string[]): string[] {
  return getBrand() ? [] : items;
}

/**
 * Items true only of a loaded brand's export (columns the d2c exporter writes,
 * e.g. dim_sku.category_std / sku_family): dropped in legacy mode, so the
 * legacy layer and its prompts stay byte-identical.
 */
export function brandOnly<T>(...items: T[]): T[] {
  return getBrand() ? items : [];
}

/** The legacy text in legacy mode, a brand-neutral version for a loaded brand. */
export function legacyOr(legacy: string, neutral: string): string {
  return getBrand() ? neutral : legacy;
}

const OVERRIDABLE: ReadonlyArray<keyof MetricOverride> = ["displayName", "formulaDescription", "baselineRule", "gotchas"];

/**
 * The base layer with a brand overlay's metric_overrides applied. Legacy (no
 * brand, or a brand with no overlay) returns `base` itself, untouched.
 * An override naming a table or metric the base does not have is ignored
 * (and reported): the overlay never adds a metric.
 */
export function applyBrandOverlay(base: SemanticLayer, brand: LoadedBrand | null): SemanticLayer {
  const overrides = brand?.overlay?.metric_overrides;
  if (!overrides || !Object.keys(overrides).length) return base;
  const layer: SemanticLayer = { ...base, tables: { ...base.tables } };
  for (const [key, ov] of Object.entries(overrides)) {
    const dot = key.indexOf(".");
    const tableName = key.slice(0, dot);
    const metricName = key.slice(dot + 1);
    const table = dot > 0 ? layer.tables[tableName] : undefined;
    const idx = table ? table.metrics.findIndex((m) => m.name === metricName) : -1;
    if (!table || idx < 0) {
      console.warn(`[brand] semantic_overlay.json metric_overrides: ${key} is not a base metric — ignored (an overlay never adds a metric)`);
      continue;
    }
    const metric = { ...table.metrics[idx]! };
    const fields: MetricOverride = { ...ov };
    if (fields.description !== undefined && fields.formulaDescription === undefined) fields.formulaDescription = fields.description;
    for (const f of OVERRIDABLE) {
      const v = fields[f];
      if (v === undefined) continue;
      (metric as Record<string, unknown>)[f] = v;
    }
    const metrics = [...table.metrics];
    metrics[idx] = metric;
    layer.tables[tableName] = { ...table, metrics };
  }
  return layer;
}

/**
 * The brand-wide gotchas and sample questions as a prompt block, or "" in
 * legacy mode / when the overlay carries none (so legacy prompts are
 * byte-identical).
 */
export function brandSemanticBlock(brand: LoadedBrand | null = getBrand()): string {
  const o = brand?.overlay;
  if (!o) return "";
  const parts: string[] = [];
  if (o.gotchas?.length) {
    parts.push(`  BRAND GOTCHAS (true of ${brand!.brand.display_name}'s data — read before planning):\n${o.gotchas.map((g) => `    - ${g}`).join("\n")}`);
  }
  if (o.sample_questions?.length) {
    parts.push(`  ${brand!.brand.display_name.toUpperCase()} ASKS LIKE: ${o.sample_questions.map((q) => `"${q}"`).join(" · ")}`);
  }
  return parts.join("\n");
}
