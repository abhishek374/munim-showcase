/**
 * Link (or unlink) a number d2c verified: the decision logic behind
 * POST /api/whatsapp-cloud/link, with every database and WhatsApp call injected
 * so link.test.ts needs neither.
 *
 * WHICH MUNIM USER A NUMBER MAPS TO (decided 7-Oct-2026):
 *   - The admin chose an organisation member for the number (d2c sends the
 *     member's email, which d2c has verified): that person's Munim user, found or
 *     created by email exactly as "Open your board" does, and bound to the brand
 *     the same way (users.brand_id). An email already bound to ANOTHER brand is
 *     refused ("other_brand"), as sign-in refuses it.
 *   - No member: a WhatsApp-only Munim user for (brand, number), email
 *     wa-<hash>@whatsapp.munim.invalid, no usable password, bound to the brand.
 *     Nobody can sign in as it (no password; d2c never signs an .invalid email),
 *     its Ask history and memory are that one number's, and it reads the brand
 *     only.
 *   - A number already linked (enabled) to a user of this brand, and no member
 *     chosen: unchanged. It keeps its user; only a named member re-points it.
 * Either way the number's brand is the user's brand, the one the DM handler
 * already answers as (brand-routing.ts). A number never sees another brand:
 *   - a number with an ENABLED identity whose user belongs to another brand is
 *     refused ("number_taken"); the other organisation must remove it first;
 *   - unlink disables only an identity whose user is this brand's.
 * Unlink disables (enabled=false), never deletes, so history survives a re-add.
 */
import { createHash } from "node:crypto";
import type { WaLinkPayload } from "./link-token.js";
import { normalisePhone } from "./phone.js";

export interface LinkStore {
  consumeNonce(nonce: string, expiresAt: Date): Promise<boolean>;
  upsertUserByEmail(email: string): Promise<string>;
  /** True when the user now belongs to brandId (newly or already); false when to another brand. */
  assignBrand(userId: string, brandId: string): Promise<boolean>;
  /** The identity row for a number (enabled or not), with its user's stored brand. */
  identityByPhone(phone: string): Promise<{ id: string; userId: string; enabled: boolean; userBrand: string | null } | null>;
  /** Create, or re-point and enable, the number's identity (unique on phone). */
  upsertIdentity(input: { userId: string; phone: string; label: string | null; createdBy: string }): Promise<void>;
  disableIdentity(id: string): Promise<void>;
}

export type LinkOutcome =
  | { ok: true; action: "link"; changed: boolean; userId: string }
  | { ok: true; action: "unlink"; changed: boolean }
  | { ok: false; status: 401 | 409; code: "reused" | "other_brand" | "number_taken" };

/** The WhatsApp-only user's email for a (brand, number): stable, and not a phone number in clear. */
export function whatsappOnlyEmail(brandId: string, phone: string): string {
  const h = createHash("sha256").update(`${brandId}:${phone}`).digest("hex").slice(0, 24);
  return `wa-${h}@whatsapp.munim.invalid`;
}

export async function applyLink(p: WaLinkPayload, store: LinkStore, expiresAt: Date): Promise<LinkOutcome> {
  if (!(await store.consumeNonce(p.nonce, expiresAt))) return { ok: false, status: 401, code: "reused" };
  const phone = normalisePhone(p.phone)!;
  const existing = await store.identityByPhone(phone);

  if (p.action === "unlink") {
    if (!existing) return { ok: true, action: "unlink", changed: false };
    if (existing.userBrand !== p.brand_id) return { ok: false, status: 409, code: "number_taken" };
    if (!existing.enabled) return { ok: true, action: "unlink", changed: false };
    await store.disableIdentity(existing.id);
    return { ok: true, action: "unlink", changed: true };
  }

  // Another brand's live number is never re-pointed from here.
  if (existing?.enabled && existing.userBrand !== p.brand_id) return { ok: false, status: 409, code: "number_taken" };

  // A live number of THIS brand with no member chosen keeps the user it has:
  // a d2c row with no member never moves someone's DM history and memory onto
  // a WhatsApp-only user (8-Oct-2026: the founder's number was moved that way).
  // Only an explicitly named member re-points it.
  if (existing?.enabled && existing.userBrand === p.brand_id && !p.member) {
    return { ok: true, action: "link", changed: false, userId: existing.userId };
  }

  const email = p.member ? p.member.email.trim().toLowerCase() : whatsappOnlyEmail(p.brand_id, phone);
  const userId = await store.upsertUserByEmail(email);
  if (!(await store.assignBrand(userId, p.brand_id))) return { ok: false, status: 409, code: "other_brand" };

  if (existing?.enabled && existing.userId === userId) return { ok: true, action: "link", changed: false, userId };
  await store.upsertIdentity({ userId, phone, label: p.label?.slice(0, 120) ?? null, createdBy: `d2c:${p.org_id}`.slice(0, 120) });
  return { ok: true, action: "link", changed: true, userId };
}
