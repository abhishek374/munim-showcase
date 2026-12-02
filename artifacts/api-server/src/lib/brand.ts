/**
 * The business Munim is talking about, as it is named in text the LLM reads (business context,
 * table and board notes). PilotStore, the first tenant, by default, so the production prompt is
 * unchanged. The public demo's answers are captured with MUNIM_BUSINESS_NAME="GG Gifts" so a
 * saved answer never names a real customer. With a brand folder the default is the brand's
 * display name.
 *
 * Multi-brand: a function, not a constant — the request's brand decides (lib/brand-context.ts).
 * MUNIM_BUSINESS_NAME names the DEMO only; a real brand is always its own display name.
 */
import { getBrand } from "./brand-profile.js";

export function businessName(): string {
  const b = getBrand();
  if (b) return b.brand.display_name;
  return process.env["MUNIM_BUSINESS_NAME"] || "PilotStore";
}

/** The demo's business name (legacy prose that is only ever shown for the demo). */
export const DEMO_BUSINESS_NAME = process.env["MUNIM_BUSINESS_NAME"] || "PilotStore";
