/**
 * Which brand an inbound WhatsApp message is answered as (multi-brand,
 * lib/brand-context.ts). The message itself never chooses: the brand comes
 * from Munim's own records.
 *
 *   Cloud API DM   number → whatsapp_identity → user → users.brand_id
 *                  (features/whatsapp-cloud/dm-handler.ts)
 *   Baileys group  the group's registered channel → channel.client_id; a group
 *                  that is not a registered channel → the brand of the user
 *                  whose WhatsApp connection received it (they added the bot).
 *
 * Null = this deployment holds no brand for the sender: the caller answers
 * with NOT_LINKED_REPLY (which names no brand) and computes nothing.
 *
 * Legacy / single-brand: every message is the deployment's one brand, as
 * before — no lookup.
 */
import { eq } from "drizzle-orm";
import { brandForClientId, brandMode, defaultBrandId } from "../../lib/brand-context.js";
import { resolveUserBrand } from "../auth/user-brand.js";

/** The reply to a sender this deployment holds no brand for. Names no brand, carries no data. */
export const NOT_LINKED_REPLY =
  "This number isn't linked to a Munim account yet, so I can't share any figures here. Ask your Munim admin to link it.";

export type ChannelClientLookup = (waJid: string) => Promise<string | null | undefined>;

/** channel.client_id of a registered group, or undefined when the group is not a registered channel. */
const dbChannelClient: ChannelClientLookup = async (waJid) => {
  const { db, channel } = await import("@workspace/db");
  const [row] = await db.select({ clientId: channel.clientId }).from(channel).where(eq(channel.waJid, waJid)).limit(1);
  return row ? row.clientId : undefined;
};

/** The brand a Baileys group message is answered as, or null (not linked). */
export async function brandForGroup(
  groupJid: string,
  connectionOwnerUserId: string | undefined,
  lookup: ChannelClientLookup = dbChannelClient,
): Promise<string | null> {
  if (brandMode() !== "multi") return defaultBrandId();
  const clientId = await lookup(groupJid);
  if (clientId !== undefined) return brandForClientId(clientId);
  return connectionOwnerUserId ? resolveUserBrand(connectionOwnerUserId) : null;
}

/** The brand a Cloud API DM sender (a resolved Munim user) is answered as, or null (not linked). */
export async function brandForDmUser(userId: string): Promise<string | null> {
  return resolveUserBrand(userId);
}

// ── One "not linked" reply per number per day ─────────────────────────────────
// An automated reply to a stranger must not become a loop with another bot or
// a stream of messages to someone who keeps writing: once per number per 24 h.
const NOT_LINKED_EVERY_MS = 24 * 60 * 60 * 1000;
const lastNotLinked = new Map<string, number>();

/** True when this number may get the not-linked reply now (and records that it did). */
export function shouldSendNotLinked(key: string, now = Date.now()): boolean {
  const last = lastNotLinked.get(key);
  if (last !== undefined && now - last < NOT_LINKED_EVERY_MS) return false;
  lastNotLinked.set(key, now);
  if (lastNotLinked.size > 10_000) {
    for (const [k, t] of lastNotLinked) if (now - t >= NOT_LINKED_EVERY_MS) lastNotLinked.delete(k);
  }
  return true;
}

/** Tests. */
export function _resetNotLinkedForTest(): void {
  lastNotLinked.clear();
}
