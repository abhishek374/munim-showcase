/**
 * The business targets this process serves. Legacy: business-targets.generated.ts
 * (from data/v3/business_targets.parquet), the same object. With a brand folder
 * that ships `business_targets.json` (keyed by target_key, same fields as
 * BusinessTarget), the brand's rows win key by key; keys it does not set keep
 * the base default, because schema.ts prose and the actions scan need every key
 * to exist. A brand row must name the same metric as the base row.
 */
import { getBrand } from "../../../lib/brand-profile.js";
import { brandProxy } from "../../../lib/brand-context.js";
import { BUSINESS_TARGETS as GENERATED, type BusinessTarget } from "./business-targets.generated.js";

export type { BusinessTarget };

function brandTargets(): Record<string, BusinessTarget> {
  const brand = getBrand();
  if (!brand?.targets) return GENERATED;
  const merged: Record<string, BusinessTarget> = { ...GENERATED };
  for (const [key, row] of Object.entries(brand.targets)) {
    const base = GENERATED[key];
    if (!base) {
      console.warn(`[brand] business_targets.json: ${key} is not a base target — ignored`);
      continue;
    }
    merged[key] = { ...base, ...(row as Partial<BusinessTarget>), target_key: key, metric_table: base.metric_table, metric_name: base.metric_name };
  }
  return merged;
}

/** Per brand (multi-brand): built for the request's brand on first use. */
export const BUSINESS_TARGETS: Record<string, BusinessTarget> = brandProxy(() => brandTargets());
