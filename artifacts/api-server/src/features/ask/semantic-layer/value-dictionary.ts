/**
 * The value dictionary this process serves (Ask v2, workstream B;
 * docs/features/entity-graph.md): row counts per stored value and the
 * spelling groups generated from the data (case, plural, typo; curated
 * synonyms), keyed "<real table>.<column>" like column-values.generated.ts.
 *
 * Legacy: value-dictionary.generated.ts (pnpm gen:value-dictionary, read from
 * data/v3). Brand: the overlay's column_value_counts and value_aliases,
 * written at export by the d2c exporter (munim_context/value_dictionary.py)
 * or refreshed with `python scripts/build_value_dictionary.py --brand <dir>`.
 */
import { getBrand } from "../../../lib/brand-profile.js";
import { VALUE_COUNTS, VALUE_GROUPS } from "./value-dictionary.generated.js";

/** "<table>.<column>" -> stored value -> rows. */
export function columnValueCounts(): Record<string, Record<string, number>> {
  const brand = getBrand();
  return brand ? (brand.overlay?.column_value_counts ?? {}) : VALUE_COUNTS;
}

/** "<table>.<column>" -> canonical spelling -> every stored spelling of it (the canonical included when stored). */
export function spellingGroups(): Record<string, Record<string, string[]>> {
  const brand = getBrand();
  return brand ? (brand.overlay?.value_aliases ?? {}) : VALUE_GROUPS;
}
