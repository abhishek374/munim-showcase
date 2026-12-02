/**
 * The database side of d2c sign-in (sso.ts): single-use nonces and the user upsert.
 *
 * Nonces live in a table (sso_nonce), not process memory: the API autoscales to several
 * machines (lib/ensure-schema.ts), and an in-memory set would let the same link work once
 * per machine, and again after a restart. Rows are kept only until the token's expiry
 * (at most ~2.5 minutes) and pruned on every sign-in, so the table stays tiny.
 */
import { randomBytes } from "node:crypto";
import bcrypt from "bcrypt";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { criticalDb as db, ssoNonce, users } from "@workspace/db";
import { ensureSsoSchema } from "../../lib/ensure-schema.js";
import type { SsoStore } from "./sso.js";

export function dbSsoStore(): SsoStore {
  // The startup schema creates the table, but its version gate can be skipped by a
  // marker another branch moved; making sure once here keeps sign-in working regardless.
  let ready: Promise<void> | undefined;
  const ensure = () => (ready ??= ensureSsoSchema().catch((err) => {
    ready = undefined;
    throw err;
  }));

  return {
    async consumeNonce(nonce, expiresAt) {
      await ensure();
      await db.delete(ssoNonce).where(lt(ssoNonce.expiresAt, new Date()));
      const rows = await db
        .insert(ssoNonce)
        .values({ nonce, expiresAt })
        .onConflictDoNothing({ target: ssoNonce.nonce })
        .returning({ nonce: ssoNonce.nonce });
      return rows.length === 1;
    },

    async upsertUserByEmail(email) {
      const find = async () =>
        (await db.select({ id: users.id }).from(users).where(eq(sql`lower(${users.email})`, email)).limit(1))[0]?.id;
      const existing = await find();
      if (existing) return existing;
      // No usable password: the account is reached through d2c. A password can be set later
      // by an admin (POST /api/auth/admin/create-user is for new emails only).
      const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
      const [created] = await db
        .insert(users)
        .values({ email, passwordHash })
        .onConflictDoNothing({ target: users.email })
        .returning({ id: users.id });
      return created?.id ?? (await find())!;
    },

    async assignBrand(userId, brandId) {
      await ensure();
      // Exactly one brand per user: set it when unset, keep it when it is this
      // brand, refuse (no row) when it is another.
      const rows = await db
        .update(users)
        .set({ brandId })
        .where(and(eq(users.id, userId), or(isNull(users.brandId), eq(users.brandId, brandId))))
        .returning({ id: users.id });
      return rows.length === 1;
    },
    async setBrandRole(userId, role) {
      await ensure();
      // The role d2c sent this sign-in — it can be raised or lowered there, so
      // it is overwritten every time (two-tier admin, lib/admin.ts).
      await db.update(users).set({ brandRole: role }).where(eq(users.id, userId));
    },
  };
}
