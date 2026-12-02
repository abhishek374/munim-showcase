/**
 * Single-owner guard for each user's WhatsApp connection (Task #157, option A
 * — now per-user).
 *
 * The API runs on Cloud Run with no maxScale, so more than one instance can be
 * live at once — most reliably for a few seconds during a deploy rollover.
 * `init()` runs on every instance and auto-reconnects a user's credentialed
 * session, and Baileys auth state is MUTABLE (saveCreds writes the signal keys
 * back). Two API instances restoring the SAME user's session therefore open
 * two sockets for one number: WhatsApp allows one active session per number,
 * so they kick each other off, and — worse — both write the same auth blobs,
 * corrupting the session and forcing a QR re-scan.
 *
 * This makes exactly one API instance the owner PER USER. Mechanism: a
 * SESSION-LEVEL Postgres advisory lock, keyed on (a fixed string, this user's
 * id), held on ONE dedicated connection kept open for the instance's
 * lifetime. A session can hold any number of distinct advisory locks
 * simultaneously, so one shared connection safely owns many users' locks at
 * once — no per-user connection needed. When the owning instance dies, its
 * connection drops and Postgres releases every lock it held automatically —
 * so takeover needs no expiry timer, no heartbeat, and no crash-recovery
 * logic, for any user.
 *
 * Deliberately NOT the row-lease pattern materialization uses: a session lock
 * that auto-releases on disconnect is simpler and has no stale-lease window.
 *
 * Scope: this gates the automatic boot reconnect in init() for a given user.
 * The operator-driven QR / pairing flows (flows.ts) are not gated — they
 * establish a NEW session when none exists (so no owner is holding the lock)
 * and are single-shot manual actions, not the autoscale-overlap path this
 * protects. That is a pre-existing limitation, unchanged by the move to
 * per-user connections: two browser tabs of the SAME user hitting two
 * DIFFERENT API instances could still race a manual QR/pairing flow. Two tabs
 * of the same user hitting the SAME instance cannot race — they share the one
 * in-memory WhatsAppInstance and its own initPromise/socket-retirement guards
 * (see state.ts, connection.ts).
 */
import { createStandaloneClient } from "@workspace/db";
import { logger } from "../../lib/logger.js";

type OwnershipClient = ReturnType<typeof createStandaloneClient>;

// hashtext('...') matches the keying already used for the startup-schema lock
// (lib/ensure-schema.ts). The two-argument form of pg_try_advisory_lock takes
// two int4 keys — (a fixed namespace, this user's id) — so every user gets an
// independent lock without needing a second int64 key space of our own.
const ACQUIRE_SQL =
  "SELECT pg_try_advisory_lock(hashtext('munim:whatsapp:owner'), hashtext($1)) AS ok";
const RELEASE_SQL = "SELECT pg_advisory_unlock(hashtext('munim:whatsapp:owner'), hashtext($1))";

let client: OwnershipClient | null = null;
const owned = new Set<string>();

async function getClient(): Promise<OwnershipClient> {
  if (client) return client;
  // A dedicated connection, NOT from the shared pool: every advisory lock it
  // holds lives for as long as THIS connection does, so it must not be
  // recycled back into the pool. One extra connection per instance (shared
  // across every user's lock) is negligible.
  const c = createStandaloneClient();
  c.on("error", (err: unknown) => {
    // The owning connection dropped, so Postgres has already released every
    // lock it held: this instance is no longer the owner of ANY user's
    // connection. Discard the client so the next attempt reconnects and
    // re-contends for ownership.
    logger.warn({ err }, "WhatsApp ownership connection error — ownership released for all users");
    owned.clear();
    if (client === c) client = null;
    c.end().catch(() => {});
  });
  await c.connect();
  client = c;
  return c;
}

/**
 * Try to become the single owner of this user's WhatsApp connection.
 * Non-blocking: returns immediately whether or not the lock was free.
 *
 * Fails CLOSED: if Postgres cannot be reached to check, this returns false
 * rather than assuming ownership — two owners is worse than none, and init()'s
 * standby poll will try again shortly.
 */
export async function tryAcquireWhatsAppOwnership(userId: string): Promise<boolean> {
  if (owned.has(userId)) return true; // advisory locks are re-entrant; don't stack acquisitions
  try {
    const c = await getClient();
    const res = await c.query<{ ok: boolean }>(ACQUIRE_SQL, [userId]);
    const ok = res.rows[0]?.ok === true;
    if (ok) {
      owned.add(userId);
      logger.info({ userId }, "Acquired WhatsApp ownership lock — this instance owns the connection");
    }
    return ok;
  } catch (err) {
    logger.warn({ err, userId }, "Could not acquire WhatsApp ownership lock — treating this instance as NOT owner");
    owned.delete(userId);
    if (client) {
      const dead = client;
      client = null;
      dead.end().catch(() => {});
    }
    return false;
  }
}

/** Whether this instance currently owns this user's WhatsApp connection. */
export function isWhatsAppOwner(userId: string): boolean {
  return owned.has(userId);
}

/**
 * Release ownership of this user's connection. Postgres auto-releases the
 * session lock when the process exits, so this is only for a graceful,
 * explicit handoff (e.g. a future shutdown hook); it is never required for
 * correctness.
 */
export async function releaseWhatsAppOwnership(userId: string): Promise<void> {
  if (!client || !owned.has(userId)) {
    owned.delete(userId);
    return;
  }
  try {
    await client.query(RELEASE_SQL, [userId]);
    logger.info({ userId }, "Released WhatsApp ownership lock");
  } catch (err) {
    logger.warn({ err, userId }, "WhatsApp ownership release failed — will auto-release on exit");
  }
  owned.delete(userId);
}

/** Test-only: drop module state and close the dedicated connection. */
export async function _resetForTest(): Promise<void> {
  const dead = client;
  client = null;
  owned.clear();
  if (dead) await dead.end().catch(() => {});
}
