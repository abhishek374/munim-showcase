/**
 * Channel model helpers — registration, seeding, and function-tag constants.
 *
 * A channel is an admin-registered delivery target. This module owns the
 * function-tag vocabulary, seeding of the founder test channel, and cached
 * member-count refresh from WhatsApp group metadata.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, asc, eq, notLike } from "drizzle-orm";
import { db, channel, users, type Channel } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import * as whatsapp from "../whatsapp/index.js";

/** Valid function tags — the delivery vocabulary. */
export const FUNCTION_TAGS = [
  "ops",
  "inventory",
  "sales",
  "finance",
  "leadership",
] as const;

export type FunctionTag = (typeof FUNCTION_TAGS)[number];

export function isFunctionTag(v: unknown): v is FunctionTag {
  return typeof v === "string" && (FUNCTION_TAGS as readonly string[]).includes(v);
}

/** Founder test recipient carried over from the pre-refactor hardcoded send. */
const FOUNDER_JID = "910000000001@s.whatsapp.net";

/**
 * Seed the founder test channel if no channel with its JID exists yet.
 * Idempotent — safe to call on every boot. Backfills nothing else.
 */
export async function seedFounderChannel(): Promise<void> {
  try {
    const existing = await db
      .select({ id: channel.id })
      .from(channel)
      .where(eq(channel.waJid, FOUNDER_JID))
      .limit(1);

    if (existing.length > 0) return;

    // Earliest-created REAL user is the founder (see the same rule in
    // ensureWhatsappConnectionSchema) — attribute the seeded test channel to
    // them so it isn't an ownerless row from the moment it's created.
    //
    // "Earliest-created" alone is not enough: a synthetic seed/system account
    // (admin@munim.app, created during initial setup) or a test fixture user
    // (the ask-gemini-local-*@example.test pattern created by eval runs) can
    // easily predate the founder's own first real login by seconds. Caught
    // live 5-Sep — this channel silently attributed itself to admin@munim.app
    // instead of the founder, making it invisible in the founder's own
    // Channels UI (GET /api/channels filters on ownerUserId = the CURRENT
    // session's user) with no error anywhere. Exclude known internal/test
    // domains rather than trusting raw creation order.
    const [founder] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(notLike(users.email, "%@munim.app"), notLike(users.email, "%@example.test")))
      .orderBy(asc(users.createdAt))
      .limit(1);

    await db.insert(channel).values({
      clientId: brandClientId(),
      waJid: FOUNDER_JID,
      displayName: "Founder · test",
      functionTag: "leadership",
      owner: "admin",
      ownerUserId: founder?.id,
      active: true,
      registeredBy: "migration",
    });
    logger.info({ waJid: FOUNDER_JID, ownerUserId: founder?.id }, "Seeded founder test channel");
  } catch (err) {
    logger.error({ err }, "Failed to seed founder test channel");
  }
}

/**
 * Refresh a channel's cached member count from live group metadata.
 * Best-effort — never throws. Individual JIDs are left untouched.
 */
export async function refreshMemberCount(ch: Channel): Promise<number | null> {
  if (!ch.waJid.endsWith("@g.us")) return ch.memberCount ?? null;
  if (!ch.ownerUserId) return ch.memberCount ?? null;
  if ((await whatsapp.getStatus(ch.ownerUserId)).status !== "connected") return ch.memberCount ?? null;
  try {
    const groups = await whatsapp.getGroups(ch.ownerUserId);
    const match = groups.find((g) => g.jid === ch.waJid);
    if (match) {
      await db
        .update(channel)
        .set({ memberCount: match.participantCount })
        .where(eq(channel.id, ch.id));
      return match.participantCount;
    }
  } catch (err) {
    logger.warn({ err, channelId: ch.id }, "Could not refresh channel member count");
  }
  return ch.memberCount ?? null;
}
