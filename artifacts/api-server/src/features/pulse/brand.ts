/**
 * The name and address printed on every pulse card's footer. PilotStore (the first tenant) by
 * default; the public demo renders its sample card with MUNIM_CARD_BRAND="GG Gifts".
 * One place, so a card can never carry a different brand from its neighbours. With a brand
 * folder the defaults are the brand's display name and shop domain.
 *
 * Multi-brand: functions, read per card — the brand is the one the card is rendered as (the
 * request's, or the pulse's when the scheduler sends it), never the process's. The
 * MUNIM_CARD_* overrides apply to the demo only: a real brand's card always carries its own name.
 */
import { getBrand } from "../../lib/brand-profile.js";

export function cardBrand(): string {
  const brand = getBrand()?.brand;
  return brand?.display_name ?? (process.env["MUNIM_CARD_BRAND"] || "PilotStore");
}

export function cardDomain(): string {
  const brand = getBrand()?.brand;
  return brand ? (brand.shop_domain ?? "") : (process.env["MUNIM_CARD_DOMAIN"] ?? "pilotstore.app");
}

/**
 * The name WhatsApp messages sign with ("<name> Pulse connected"): the brand's short name inside
 * a brand, and "Munim" otherwise — a message sent outside any brand (a group the bot was just
 * added to, an operator alert) names no brand at all.
 */
export function pulseSenderName(): string {
  return getBrand()?.brand.short_name ?? "Munim";
}
