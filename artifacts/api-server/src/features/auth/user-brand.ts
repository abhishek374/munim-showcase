/**
 * Which brand a signed-in user's requests run as (multi-brand Munim,
 * lib/brand-context.ts).
 *
 * The brand comes from the user row, never from the request: no body field,
 * query parameter or header can choose it. A user maps to exactly one brand:
 *   users.brand_id          their organisation's brand (d2c sign-in, from the
 *                           signed SSO payload) — wins when set;
 *   users.default_brand_id  their own stored default (an admin sets and
 *                           switches it: POST /api/auth/admin/user-brand);
 *   neither                 the demo — never a brand.
 * A deployment admits only users of a brand it holds: every mode reads the
 * row (dev and prod share the users table).
 *
 * Cached per user for a minute so requireAuth costs no query on the hot path;
 * d2c sign-in writes the cache directly (`rememberUserBrand`).
 */
import { brandForUser } from "../../lib/brand-context.js";

const TTL_MS = 60_000;
const cache = new Map<string, { brandId: string | null; at: number }>();

/** The user's stored brand: their organisation's brand, else their own default, else null. */
export type UserBrandLookup = (userId: string) => Promise<string | null>;

/** users.brand_id ?? users.default_brand_id (loaded on first use: @workspace/db throws at import without DATABASE_URL). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dbLookup: UserBrandLookup = async (userId) => {
  // A session id that is not a user row id (tests, legacy stand-ins) has no brand.
  if (!UUID_RE.test(userId)) return null;
  const [{ criticalDb: db, users }, { eq }] = await Promise.all([import("@workspace/db"), import("drizzle-orm")]);
  const rows = await db
    .select({ brandId: users.brandId, defaultBrandId: users.defaultBrandId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.brandId ?? rows[0]?.defaultBrandId ?? null;
};

let lookup: UserBrandLookup = dbLookup;

/** Tests: replace the database lookup (pass undefined to restore it). */
export function _setUserBrandLookupForTest(fn: UserBrandLookup | undefined): void {
  lookup = fn ?? dbLookup;
  cache.clear();
}

/** Record a user's brand (d2c sign-in just wrote it). */
export function rememberUserBrand(userId: string, brandId: string | null): void {
  cache.set(userId, { brandId, at: Date.now() });
}

/** Forget a user's cached brand (an admin just changed their default). */
export function forgetUserBrand(userId: string): void {
  cache.delete(userId);
}

/**
 * The brand id this user's requests run as, or null when the user's brand is
 * not held by this deployment (the caller refuses the request).
 */
export async function resolveUserBrand(userId: string): Promise<string | null> {
  // Every mode: dev and prod share the users table, so even a single-brand or
  // demo deployment admits only its own brand's users.
  const hit = cache.get(userId);
  let stored: string | null;
  if (hit && Date.now() - hit.at < TTL_MS) {
    stored = hit.brandId;
  } else {
    stored = await lookup(userId);
    cache.set(userId, { brandId: stored, at: Date.now() });
    if (cache.size > 10_000) for (const [k, v] of cache) if (Date.now() - v.at >= TTL_MS) cache.delete(k);
  }
  return brandForUser(stored);
}
