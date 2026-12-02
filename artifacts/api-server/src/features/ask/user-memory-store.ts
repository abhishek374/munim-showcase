/**
 * Persistence for the durable user persona (user_memory) and the per-thread
 * fold marker. Deliberately thin — every decision lives in
 * persona-memory-core.ts / persona-memory.ts, and this module is the only
 * one that imports the database, so the rest stays importable from pure
 * tests (worktree rule).
 *
 * Per brand (schema 43): one persona per user PER BRAND, always the REQUEST's
 * brand (lib/brand-context.ts). What Munim learned while a user worked on one
 * brand is never read, edited or cleared from another.
 */
import { and, eq, sql } from "drizzle-orm";
import { db, conversationThread, userMemory } from "@workspace/db";
import { brandClientId } from "../../lib/brand-context.js";

/** This user's row in the request's brand. */
function mine(userId: string) {
  return and(eq(userMemory.userId, userId), eq(userMemory.clientId, brandClientId()))!;
}
import { normalizePersona, type UserPersona } from "./persona-memory-core.js";

export interface StoredUserMemory {
  persona: UserPersona;
  threadsFolded: number;
  updatedAt: string;
}

/** The user's persona in this brand, or null when nothing has been remembered yet. */
export async function getUserMemory(userId: string): Promise<StoredUserMemory | null> {
  const [row] = await db.select().from(userMemory).where(mine(userId)).limit(1);
  if (!row) return null;
  return {
    persona: normalizePersona(row.persona),
    threadsFolded: row.threadsFolded,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Write the merged persona. `countThread` bumps threads_folded (a fold from a
 * closed thread); a user's own edit passes false so the counter keeps
 * meaning "how many conversations taught it this".
 */
export async function saveUserMemory(userId: string, persona: UserPersona, countThread: boolean): Promise<void> {
  const clean = normalizePersona(persona);
  await db
    .insert(userMemory)
    .values({ userId, clientId: brandClientId(), persona: clean, threadsFolded: countThread ? 1 : 0 })
    .onConflictDoUpdate({
      target: [userMemory.userId, userMemory.clientId],
      set: {
        persona: clean,
        updatedAt: new Date(),
        ...(countThread ? { threadsFolded: sql`${userMemory.threadsFolded} + 1` } : {}),
      },
    });
}

/** "Forget me" (this brand): the row goes, and the next fold starts from an empty persona. */
export async function clearUserMemory(userId: string): Promise<void> {
  await db.delete(userMemory).where(mine(userId));
}

/** Record how many of a thread's messages have been folded into the persona. */
export async function markThreadMemoryFolded(threadId: string, messageCount: number): Promise<void> {
  await db
    .update(conversationThread)
    .set({ memoryFoldedMessageCount: messageCount })
    .where(eq(conversationThread.id, threadId));
}
