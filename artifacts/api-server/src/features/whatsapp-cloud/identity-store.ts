/**
 * The phone -> Munim-user allowlist (whatsapp_identity), and the DM's own
 * conversation-thread pointer.
 *
 * Everything database-touching for identity lives here so the decision logic
 * in dm-handler.ts stays injectable and its tests need no database (worktree
 * rule: pure tests must not import the DB stores).
 */
import { and, asc, eq } from "drizzle-orm";
import { db, users, whatsappIdentity, type WhatsAppIdentity } from "@workspace/db";
import { normalisePhone } from "./phone.js";

/** What the handler needs to act as a sender. */
export interface ResolvedIdentity {
  identityId: string;
  userId: string;
  phone: string;
  activeThreadId: string | null;
  lastMessageAt: Date | null;
}

/**
 * Resolve an inbound sender to a Munim user, or null.
 *
 * Null covers every reason equally — unparseable number, no row, row disabled
 * — on purpose. The caller's response to all three is identical (log, do not
 * reply), and distinguishing them at this boundary would invite a future
 * caller to treat one of them as "nearly allowed".
 */
export async function resolveIdentity(rawPhone: string): Promise<ResolvedIdentity | null> {
  const phone = normalisePhone(rawPhone);
  if (!phone) return null;

  const [row] = await db
    .select({
      id: whatsappIdentity.id,
      userId: whatsappIdentity.userId,
      phone: whatsappIdentity.phone,
      activeThreadId: whatsappIdentity.activeThreadId,
      lastMessageAt: whatsappIdentity.lastMessageAt,
    })
    .from(whatsappIdentity)
    .where(and(eq(whatsappIdentity.phone, phone), eq(whatsappIdentity.enabled, true)))
    .limit(1);

  if (!row) return null;
  return {
    identityId: row.id,
    userId: row.userId,
    phone: row.phone,
    activeThreadId: row.activeThreadId,
    lastMessageAt: row.lastMessageAt,
  };
}

/**
 * Point an identity at the thread its next message should continue, and stamp
 * the activity time the idle-timeout rule reads.
 *
 * Best-effort by contract: the caller has already answered the user by the
 * time this runs, and failing to move a pointer must not turn a delivered
 * answer into an error. A lost update costs one extra new thread, nothing more.
 */
export async function setActiveThread(identityId: string, threadId: string): Promise<void> {
  await db
    .update(whatsappIdentity)
    .set({ activeThreadId: threadId, lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(whatsappIdentity.id, identityId));
}

/**
 * Drop the pointer so the next message opens a fresh thread ("new").
 *
 * The old thread is left intact rather than deleted — the user asked to start
 * over, not to erase what they already asked, and the rows are the only record
 * of a DM conversation now that the web rail hides them (plan Q7).
 */
export async function clearActiveThread(identityId: string): Promise<void> {
  await db
    .update(whatsappIdentity)
    .set({ activeThreadId: null, lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(whatsappIdentity.id, identityId));
}

// ── Admin management (backend-only allowlist, plan Q1/Q5) ────────────────────

export interface AllowlistEntry {
  id: string;
  userId: string;
  userEmail: string | null;
  phone: string;
  label: string | null;
  enabled: boolean;
  lastMessageAt: string | null;
  createdBy: string;
  createdAt: string;
}

export async function listAllowlist(): Promise<AllowlistEntry[]> {
  const rows = await db
    .select({
      id: whatsappIdentity.id,
      userId: whatsappIdentity.userId,
      userEmail: users.email,
      phone: whatsappIdentity.phone,
      label: whatsappIdentity.label,
      enabled: whatsappIdentity.enabled,
      lastMessageAt: whatsappIdentity.lastMessageAt,
      createdBy: whatsappIdentity.createdBy,
      createdAt: whatsappIdentity.createdAt,
    })
    .from(whatsappIdentity)
    .leftJoin(users, eq(users.id, whatsappIdentity.userId))
    .orderBy(asc(whatsappIdentity.createdAt));

  return rows.map((r) => ({
    id: r.id,
    userId: r.userId,
    userEmail: r.userEmail,
    phone: r.phone,
    label: r.label,
    enabled: r.enabled,
    lastMessageAt: r.lastMessageAt ? r.lastMessageAt.toISOString() : null,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  }));
}

export type UpsertResult =
  | { ok: true; entry: WhatsAppIdentity }
  | { ok: false; reason: "bad-phone" | "unknown-user" };

/**
 * Add or update an allowlist entry.
 *
 * Upsert on `phone`, not insert: re-adding a number that already exists is the
 * natural way an admin re-points it at a different user or re-enables it, and
 * a raw unique-violation 500 for that would read as a bug.
 */
export async function upsertAllowlistEntry(input: {
  userId: string;
  phone: string;
  label?: string | null;
  enabled?: boolean;
  createdBy: string;
}): Promise<UpsertResult> {
  const phone = normalisePhone(input.phone);
  if (!phone) return { ok: false, reason: "bad-phone" };

  // Verified before the write rather than left to the FK: a foreign-key
  // violation surfaces as an opaque 500, and "that user id does not exist" is
  // exactly the mistake an admin typing this in is most likely to make.
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).limit(1);
  if (!user) return { ok: false, reason: "unknown-user" };

  const [row] = await db
    .insert(whatsappIdentity)
    .values({
      userId: input.userId,
      phone,
      label: input.label ?? null,
      enabled: input.enabled ?? true,
      createdBy: input.createdBy,
    })
    .onConflictDoUpdate({
      target: whatsappIdentity.phone,
      set: {
        userId: input.userId,
        label: input.label ?? null,
        enabled: input.enabled ?? true,
        updatedAt: new Date(),
      },
    })
    .returning();

  if (!row) throw new Error("Failed to upsert whatsapp_identity row");
  return { ok: true, entry: row };
}

/**
 * Remove an entry. Returns false when there was nothing to remove, so the
 * route can 404 rather than reporting a delete that never happened.
 */
export async function deleteAllowlistEntry(id: string): Promise<boolean> {
  const rows = await db
    .delete(whatsappIdentity)
    .where(eq(whatsappIdentity.id, id))
    .returning({ id: whatsappIdentity.id });
  return rows.length > 0;
}
