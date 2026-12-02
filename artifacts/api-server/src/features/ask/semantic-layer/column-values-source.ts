/**
 * The observed column values the CURRENT brand serves. Legacy (the demo): the
 * generated file read from data/v3 (the same objects). With a brand folder:
 * the brand's semantic_overlay.json `column_values` INSTEAD — the generated
 * values are the legacy universe's data and say nothing about another brand's.
 * A brand whose overlay carries none has no observed values (declared enums
 * still apply).
 *
 * Multi-brand: both exports are per brand (lib/brand-context.ts) — a brand's
 * store names or categories never reach another brand's prompts.
 */
import { getBrand } from "../../../lib/brand-profile.js";
import { brandProxy, brandScoped } from "../../../lib/brand-context.js";
import {
  COLUMN_VALUES as GENERATED,
  COLUMN_VALUES_AS_OF as GENERATED_AS_OF,
} from "./column-values.generated.js";

export const COLUMN_VALUES: Record<string, string[]> = brandProxy(() => {
  const brand = getBrand();
  return brand ? (brand.overlay?.column_values ?? {}) : GENERATED;
});

/** ISO date the values were read: the overlay file's date for a brand. */
export const columnValuesAsOf: () => string = brandScoped(() => {
  const brand = getBrand();
  return brand ? brand.overlayAsOf : GENERATED_AS_OF;
});
