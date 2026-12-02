// Which organisation a Shopify store belongs to. A store is a tenant; a tenant belongs
// to at most one organisation. A store connected before organisations existed has none,
// and the first organisation to prove access to it (Shopify's approval, or the session
// that connected it) claims it, data and all.
import { randomBytes } from "node:crypto";
import { and, connections, eq, isNull, tenants, type Db } from "@workspace/db";
import { HttpError } from "./errors.js";

export const OTHER_ORG_MESSAGE = "This store is already part of another organisation, so it cannot be added here.";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** "my--store-" → "my-store": a tenant id the setup link can carry. */
function slugOf(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "store";
}

export type ShopStatus = "available" | "this_org" | "other_org";

export function storeOwnership(db: Db) {
  /** The tenant that has this store connected, and its organisation. */
  async function holderOf(shop: string) {
    const [h] = await db
      .select({ tenantId: tenants.id, orgId: tenants.organisationId, name: connections.accountName })
      .from(connections)
      .innerJoin(tenants, eq(tenants.id, connections.tenantId))
      .where(and(eq(connections.source, "shopify"), eq(connections.accountRef, shop)));
    return h;
  }

  async function freeTenantId(shop: string): Promise<string> {
    const base = `t_${slugOf(shop.replace(/\.myshopify\.com$/, ""))}`;
    for (let i = 0; i < 5; i++) {
      const id = i === 0 ? base : `${base}-${randomBytes(3).toString("hex")}`;
      const [taken] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, id));
      if (!taken && SLUG.test(id.slice(2))) return id;
    }
    throw new Error("could not pick a tenant id");
  }

  /** This organisation's store for `shop` that is not connected yet, made if missing. */
  async function pendingTenant(orgId: string, shop: string, name?: string): Promise<string> {
    const [mine] = await db
      .select({ id: tenants.id })
      .from(tenants)
      .leftJoin(connections, and(eq(connections.tenantId, tenants.id), eq(connections.source, "shopify")))
      .where(and(eq(tenants.organisationId, orgId), eq(tenants.shopDomain, shop), isNull(connections.id)));
    if (mine) return mine.id;
    const id = await freeTenantId(shop);
    await db.insert(tenants).values({ id, name: name || shop.replace(/\.myshopify\.com$/, ""), organisationId: orgId, shopDomain: shop });
    return id;
  }

  return {
    holderOf,
    pendingTenant,

    async check(orgId: string, shop: string): Promise<{ status: ShopStatus; storeName: string | null }> {
      const h = await holderOf(shop);
      if (!h || h.orgId === null) return { status: "available", storeName: h?.name ?? null };
      if (h.orgId === orgId) return { status: "this_org", storeName: h.name };
      return { status: "other_org", storeName: null }; // never another organisation's store name
    },

    /** The tenant a signed-in person's Shopify approval lands in. Throws for another organisation's store. */
    async tenantForOrgShop(orgId: string, shop: string): Promise<string> {
      const h = await holderOf(shop);
      if (h) {
        if (h.orgId === orgId) return h.tenantId;
        if (h.orgId !== null) throw new HttpError(409, OTHER_ORG_MESSAGE, "other_org");
        await db.update(tenants).set({ organisationId: orgId }).where(and(eq(tenants.id, h.tenantId), isNull(tenants.organisationId)));
        const [t] = await db.select({ org: tenants.organisationId }).from(tenants).where(eq(tenants.id, h.tenantId));
        if (t?.org !== orgId) throw new HttpError(409, OTHER_ORG_MESSAGE, "other_org"); // claimed by another at the same moment
        return h.tenantId;
      }
      return pendingTenant(orgId, shop);
    },

    /** Attach a store that has no organisation yet. False if it already has one. */
    async claim(tenantId: string, orgId: string): Promise<boolean> {
      await db.update(tenants).set({ organisationId: orgId }).where(and(eq(tenants.id, tenantId), isNull(tenants.organisationId)));
      const [t] = await db.select({ org: tenants.organisationId }).from(tenants).where(eq(tenants.id, tenantId));
      return t?.org === orgId;
    },
  };
}
