/**
 * The database side of POST /api/whatsapp-cloud/link (link-service.ts): the
 * sign-in store's nonce, user and brand writes (features/auth/sso-store.ts, the
 * same rows "Open your board" writes) plus the whatsapp_identity reads and
 * writes. No schema change: whatsapp_identity and users already hold all of it.
 */
import { eq } from "drizzle-orm";
import { criticalDb as db, users, whatsappIdentity } from "@workspace/db";
import { dbSsoStore } from "../auth/sso-store.js";
import type { LinkStore } from "./link-service.js";

export function dbLinkStore(): LinkStore {
  const sso = dbSsoStore();
  return {
    consumeNonce: (nonce, expiresAt) => sso.consumeNonce(nonce, expiresAt),
    upsertUserByEmail: (email) => sso.upsertUserByEmail(email),
    assignBrand: (userId, brandId) => sso.assignBrand(userId, brandId),

    async identityByPhone(phone) {
      const [row] = await db
        .select({
          id: whatsappIdentity.id,
          userId: whatsappIdentity.userId,
          enabled: whatsappIdentity.enabled,
          brandId: users.brandId,
          defaultBrandId: users.defaultBrandId,
        })
        .from(whatsappIdentity)
        .leftJoin(users, eq(users.id, whatsappIdentity.userId))
        .where(eq(whatsappIdentity.phone, phone))
        .limit(1);
      if (!row) return null;
      return { id: row.id, userId: row.userId, enabled: row.enabled, userBrand: row.brandId ?? row.defaultBrandId ?? null };
    },

    async upsertIdentity({ userId, phone, label, createdBy }) {
      await db
        .insert(whatsappIdentity)
        .values({ userId, phone, label, enabled: true, createdBy })
        .onConflictDoUpdate({
          target: whatsappIdentity.phone,
          // A re-pointed number starts a fresh DM thread: the old pointer was
          // another user's conversation.
          set: { userId, label, enabled: true, activeThreadId: null, updatedAt: new Date() },
        });
    },

    async disableIdentity(id) {
      await db.update(whatsappIdentity).set({ enabled: false, updatedAt: new Date() }).where(eq(whatsappIdentity.id, id));
    },
  };
}
