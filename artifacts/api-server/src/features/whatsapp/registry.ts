/**
 * WhatsApp feature — the `whatsapp_connection` table <-> in-memory instance
 * bridge.
 *
 * state.ts holds the in-memory Map of per-user instances but has no idea
 * where a user's auth blobs live in object storage — that mapping is durable,
 * in Postgres, in the `whatsapp_connection` table. This module is the only
 * place that reads/writes that table, and is the one place a userId turns
 * into a live WhatsAppInstance.
 */
import { eq } from "drizzle-orm";
import { db, whatsappConnection } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { getInstance, getExistingInstance, type WhatsAppInstance } from "./state.js";

const ENV_AUTH_ROOT =
  process.env["NODE_ENV"] === "production" ? "whatsapp-auth/production" : "whatsapp-auth/development";

/** Fresh per-user prefix for a user who has never linked WhatsApp before. */
function freshAuthPrefixFor(userId: string): string {
  return `${ENV_AUTH_ROOT}/users/${userId}`;
}

/**
 * Resolve the object-storage auth prefix for a user, creating the
 * whatsapp_connection row on first use. The founder's row is pre-seeded by
 * the startup-schema backfill (see ensure-schema.ts) pointing at the LEGACY
 * fixed prefix, so his existing session is picked up unchanged; every other
 * user gets a fresh, isolated prefix the first time they touch WhatsApp.
 */
export async function resolveAuthPrefix(userId: string): Promise<string> {
  const [existing] = await db
    .select({ authStatePath: whatsappConnection.authStatePath })
    .from(whatsappConnection)
    .where(eq(whatsappConnection.userId, userId))
    .limit(1);
  if (existing) return existing.authStatePath;

  const authStatePath = freshAuthPrefixFor(userId);
  await db
    .insert(whatsappConnection)
    .values({ userId, authStatePath })
    .onConflictDoNothing();

  // Re-read rather than trust the just-inserted value: a concurrent request
  // for the same user (two browser tabs both starting a flow for the first
  // time) may have won the insert race with a different generated path.
  const [row] = await db
    .select({ authStatePath: whatsappConnection.authStatePath })
    .from(whatsappConnection)
    .where(eq(whatsappConnection.userId, userId))
    .limit(1);
  return row?.authStatePath ?? authStatePath;
}

/** Get (creating if necessary, both in-memory and in the DB) a user's connection instance. */
export async function getOrCreateInstance(userId: string): Promise<WhatsAppInstance> {
  const existing = getExistingInstance(userId);
  if (existing) return existing;
  const authPrefix = await resolveAuthPrefix(userId);
  return getInstance(userId, authPrefix);
}

/** Every userId that has ever linked (or attempted to link) WhatsApp. */
export async function allConnectedUserIds(): Promise<string[]> {
  const rows = await db.select({ userId: whatsappConnection.userId }).from(whatsappConnection);
  return rows.map((r) => r.userId);
}

/**
 * Best-effort mirror of the in-memory status into Postgres, for admin
 * visibility across restarts (e.g. "who is linked" without every instance
 * having to be live in this process). Never throws — the in-memory state
 * remains authoritative while the process is alive; a failed write here must
 * not break the connection it's describing.
 */
export async function persistConnectionSnapshot(inst: WhatsAppInstance): Promise<void> {
  try {
    await db
      .update(whatsappConnection)
      .set({
        status: inst.state.status,
        waOwnNumber: inst.state.connectedNumber ?? null,
        ...(inst.state.status === "connected" ? { linkedAt: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(eq(whatsappConnection.userId, inst.userId));
  } catch (err) {
    logger.warn({ err, userId: inst.userId }, "Failed to persist WhatsApp connection snapshot");
  }
}
