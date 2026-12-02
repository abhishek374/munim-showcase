// A required scope added to the app after a store installed it: opening the app from Shopify
// admin sends the store through its own grant again (same tenant, new token), never loops when
// the grant still comes back without it, and leaves optional scopes alone (Shopify-managed
// install never grants them through this grant). No real Shopify calls: every grant is stubbed.
import { createHmac } from "node:crypto";
import { connections, eq, tenants } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataService } from "../../lib/data-service.js";
import { box, get, kit, sidOf, stubData, type Kit } from "../../test-kit.js";
import type { ShopifyStaffUser } from "./index.js";
import { requiredScopes, SCOPE_REASK_MS, ungrantedScopes } from "./shopify-scopes.js";

const APP_SECRET = "app-secret";
const SHOP = "scopes.myshopify.com";
const TENANT = "t_scopes";
const APP_SCOPES = "read_orders,read_customers,read_legal_policies";
const person: ShopifyStaffUser = { id: "1", email: "owner@scopes.in", emailVerified: true, firstName: "Asha", lastName: null, accountOwner: true, collaborator: false };

let k: Kit;
let base: string;
// What the next offline grant returns, and what each token can do as Shopify reports it.
let nextToken = "tok1";
const grantedBy: Record<string, string[]> = { tok1: ["read_orders", "read_customers"] };
const grants: string[] = [];

const data: DataService = {
  async post(path: string, body: any): Promise<any> {
    if (path === "/connectors/shopify/test" && grantedBy[body.secret]) {
      return { status: 200, body: { ok: true, accountName: "Store", accountRef: body.accountRef, timezone: "Asia/Kolkata", currency: "INR", scopes: grantedBy[body.secret], missingScopes: [] } };
    }
    return stubData.post(path, body);
  },
};

function signed(params: Record<string, string>) {
  const msg = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join("&");
  return { ...params, hmac: createHmac("sha256", APP_SECRET).update(msg).digest("hex") };
}

/** Open the app from Shopify admin and approve every authorize page at once, as the browser would. */
async function openFromShopify(cookie?: string) {
  const hops: URL[] = [];
  let res = await get(`${base}/api/shopify/app?${new URLSearchParams(signed({ shop: SHOP, timestamp: "1" }))}`, cookie);
  for (let i = 0; i < 4; i++) {
    const loc = res.headers.get("location") ?? "";
    if (!loc.startsWith(`https://${SHOP}/admin/oauth/authorize`)) break;
    const url = new URL(loc);
    hops.push(url);
    const stateCookie = res.headers.getSetCookie().filter((c) => c.startsWith("shopify_oauth_state=") && !c.startsWith("shopify_oauth_state=;")).at(-1)!.split(";")[0]!;
    const q = signed({ code: `code${i}`, shop: SHOP, state: url.searchParams.get("state")!, timestamp: "1" });
    res = await get(`${base}/api/shopify/callback?${new URLSearchParams(q)}`, [stateCookie, cookie].filter(Boolean).join("; "));
  }
  return { hops, location: res.headers.get("location") ?? "", sid: sidOf(res) };
}

const perUser = (u: URL) => u.searchParams.getAll("grant_options[]").includes("per-user");
const conn = async () => (await k.handle.db.select().from(connections).where(eq(connections.accountRef, SHOP)))[0]!;
const setConn = (v: Partial<typeof connections.$inferInsert>) => k.handle.db.update(connections).set(v).where(eq(connections.accountRef, SHOP));
const storeOf = async (sid: string) => ((await (await get(`${base}/api/me`, sid)).json()) as any).stores[0];

let sid: string;

beforeAll(async () => {
  k = await kit();
  base = k.start({
    data,
    shopifyApp: { apiKey: "key", apiSecret: APP_SECRET, scopes: APP_SCOPES, optionalScopes: "read_legal_policies" },
    exchangeShopifyCode: async (shop) => {
      grants.push(`offline:${shop}`);
      return { access_token: nextToken, scope: grantedBy[nextToken]!.join(","), expires_in: 3600, refresh_token: `rt_${nextToken}`, refresh_token_expires_in: 7776000 };
    },
    exchangeShopifyUserCode: async (shop) => {
      grants.push(`online:${shop}`);
      return { access_token: "shpua_online", scope: "read_orders", expires_in: 86400, associated_user: person };
    },
    subscribeShopifyWebhooks: async () => undefined,
  });
  // Installed from Shopify admin: the store's grant, then who opened it.
  const first = await openFromShopify();
  expect(first.hops.map(perUser)).toEqual([false, true]);
  sid = first.sid!;
  grants.splice(0);
});
afterAll(() => k.close());

describe("scopes the app added since a store installed it", () => {
  it("required against optional: write covers read, optional scopes are never required", () => {
    expect(requiredScopes({ scopes: APP_SCOPES, optionalScopes: "read_legal_policies" })).toEqual(["read_orders", "read_customers"]);
    expect(ungrantedScopes(["write_orders"], ["read_orders", "read_customers"])).toEqual(["read_customers"]);
  });

  it("every required scope granted: a signed-in member lands straight in, even with an optional scope missing", async () => {
    const { hops, location } = await openFromShopify(sid);
    expect(hops).toEqual([]);
    expect(grants).toEqual([]);
    expect(location).toBe("/app?from=shopify");
    // The Connectors page: nothing to update; the optional one is shown as not requestable.
    expect(await storeOf(sid)).toMatchObject({ newScopes: [], optionalScopes: ["read_legal_policies"] });
  });

  it("a required scope missing: the store's own grant with the full scope list, then the new token on the same tenant, and in", async () => {
    await setConn({ scopes: ["read_orders"] }); // the app version added read_customers since
    expect(await storeOf(sid)).toMatchObject({ newScopes: ["read_customers"] });
    const tenantsBefore = (await k.handle.db.select().from(tenants)).length;
    const createdAt = (await conn()).createdAt;

    nextToken = "tok2";
    grantedBy.tok2 = ["read_orders", "read_customers"];
    const { hops, location } = await openFromShopify(sid);
    expect(hops.map(perUser)).toEqual([false]); // the store's offline grant only: they are signed in
    expect(hops[0]!.searchParams.get("scope")).toBe(APP_SCOPES);
    expect(grants.splice(0)).toEqual([`offline:${SHOP}`]);
    expect(location).toBe("/app?from=shopify");

    const c = await conn();
    expect(c).toMatchObject({ tenantId: TENANT, status: "active", scopes: ["read_orders", "read_customers"], scopesDeclinedAt: null });
    expect(c.createdAt).toEqual(createdAt); // the same row, updated in place
    expect(JSON.parse(box.open(c.secretCiphertext, TENANT, "shopify"))).toMatchObject({ kind: "shopify_oauth", accessToken: "tok2", refreshToken: "rt_tok2" });
    expect((await k.handle.db.select().from(tenants)).length).toBe(tenantsBefore);
    expect(await storeOf(sid)).toMatchObject({ newScopes: [] });
  });

  it("not signed in: the store's grant, then Shopify is asked who this is", async () => {
    await setConn({ scopes: ["read_orders"] });
    const { hops, location } = await openFromShopify();
    expect(hops.map(perUser)).toEqual([false, true]);
    expect(grants.splice(0)).toEqual([`offline:${SHOP}`, `online:${SHOP}`]);
    expect(location).toBe("/app?from=shopify");
    expect((await conn()).tenantId).toBe(TENANT);
  });

  it("the grant comes back still without it: noted, and not asked again on every open; asked again after a week", async () => {
    await setConn({ scopes: ["read_orders"] });
    nextToken = "tok3";
    grantedBy.tok3 = ["read_orders"];
    expect((await openFromShopify(sid)).hops.map(perUser)).toEqual([false]);
    grants.splice(0);
    const declinedAt = (await conn()).scopesDeclinedAt;
    expect(declinedAt).toBeInstanceOf(Date);

    const again = await openFromShopify(sid);
    expect(again.hops).toEqual([]);
    expect(grants).toEqual([]);
    expect(again.location).toBe("/app?from=shopify");

    // An admin can still ask at once from the Connectors page ("Update").
    const update = await get(`${base}/api/shopify/install?shop=${SHOP}`, sid);
    expect(new URL(update.headers.get("location")!).searchParams.get("scope")).toBe(APP_SCOPES);

    await setConn({ scopesDeclinedAt: new Date(Date.now() - SCOPE_REASK_MS - 1000) });
    expect((await openFromShopify(sid)).hops.map(perUser)).toEqual([false]);
  });
});
