/**
 * WhatsApp feature — credential management.
 *
 * Baileys auth state is persisted in object storage (see auth-store.ts), one
 * prefix per user, so a paired session survives restarts and redeploys. The
 * legacy local AUTH_DIR is kept only as a migration source for the founder's
 * original (pre-object-storage) session; these helpers delegate to the
 * persistent store while still clearing any stale local files.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { logger } from "../../lib/logger.js";
import { AUTH_DIR, type WhatsAppInstance } from "./state.js";
import { hasPersistedCredentials, clearPersistedCredentials, LEGACY_AUTH_PREFIX } from "./auth-store.js";

export async function ensureAuthDir() {
  await fs.mkdir(AUTH_DIR, { recursive: true });
}

/**
 * Delete all stored credentials for this user (called before a fresh pairing
 * after a real logout). Clears object storage first — the source of truth —
 * then any legacy local files so a later migration cannot resurrect the dead
 * session.
 */
export async function clearAuthFiles(inst: WhatsAppInstance): Promise<void> {
  try {
    await clearPersistedCredentials(inst.userId, inst.authPrefix);
  } catch (err) {
    logger.warn({ err, userId: inst.userId }, "Could not clear persisted credentials from object storage");
  }
  try {
    const files = await fs.readdir(AUTH_DIR);
    await Promise.all(
      files.map((f) => fs.rm(path.join(AUTH_DIR, f), { recursive: true, force: true })),
    );
    if (files.length > 0) {
      logger.info({ count: files.length }, "Stale local auth files cleared");
    }
  } catch (err) {
    logger.warn({ err }, "Could not fully clear local auth directory");
  }
}

/**
 * Check whether stored credentials exist for this user. Object storage is
 * authoritative, but legacy local files also count for the founder's
 * migration path — connect() migrates them on startup.
 */
export async function hasStoredCredentials(inst: WhatsAppInstance): Promise<boolean> {
  try {
    if (await hasPersistedCredentials(inst.authPrefix)) return true;
  } catch (err) {
    // Storage unreachable: fail loudly rather than silently pretending
    // there is no session (which would drop into QR mode and lose it).
    logger.error({ err, userId: inst.userId }, "Cannot reach object storage to check WhatsApp credentials");
    throw err;
  }
  // The shared local fallback dir only ever pertained to the founder's
  // original pre-object-storage session — never consult it for any other
  // user's (fresh, per-user) auth prefix, or a stray leftover local file
  // could make a brand-new user look already-credentialed.
  if (inst.authPrefix !== LEGACY_AUTH_PREFIX) return false;
  try {
    const files = await fs.readdir(AUTH_DIR);
    return files.some((f) => f.endsWith(".json"));
  } catch {
    return false;
  }
}
