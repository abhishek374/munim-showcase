// R5.9: an admin pastes their own Shopify app's Client ID and secret on "Add a Shopify
// store". The store joins the organisation (or is refused as another organisation's),
// the secret is stored encrypted and never returned, and a viewer cannot do it.
import { connections, eq, memberships, tenants } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { box, get, kit, post, register, sidOf, type Kit } from "../../test-kit.js";

let k: Kit;
beforeAll(async () => {
  k = await kit();
});
afterAll(() => k.close());

const SECRET_VALUE = "cs_ok";

describe("connecting with your own app's Client ID", () => {
  it("adds the store to the admin's organisation, keeps the secret encrypted, and looks at the store", async () => {
    const base = k.start();
    const a = await register(base, "Own App Org", "admin@ownapp.in");
    expect(a.me.activeStoreId).toBeNull(); // no store yet: the route must not need one
    const res = await post(`${base}/api/connections/shopify`, { shopDomain: "own-app-store", clientId: "cid_123", clientSecret: SECRET_VALUE }, a.sid);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET_VALUE);
    expect(JSON.parse(text)).toMatchObject({ source: "shopify", accountRef: "own-app-store.myshopify.com", status: "active" });
    const sid = sidOf(res)!;
    const me = await (await get(`${base}/api/me`, sid)).json();
    expect(me.stores).toMatchObject([{ shopDomain: "own-app-store.myshopify.com", status: "connected" }]);
    expect(me.activeStoreId).toBe(me.stores[0].id);
    const [t] = await k.handle.db.select().from(tenants).where(eq(tenants.id, me.stores[0].id));
    expect(t!.organisationId).toBe(a.me.organisation.id);
    const [c] = await k.handle.db.select().from(connections).where(eq(connections.tenantId, t!.id));
    expect(c!.secretCiphertext).not.toContain(SECRET_VALUE);
    expect(JSON.parse(box.open(c!.secretCiphertext, t!.id, "shopify"))).toEqual({ kind: "client_credentials", clientId: "cid_123", clientSecret: SECRET_VALUE });
    expect(await (await get(`${base}/api/connections`, sid)).text()).not.toContain(SECRET_VALUE);
  });

  it("rejected credentials: a plain error, nothing connected", async () => {
    const base = k.start();
    const a = await register(base, "Bad Creds", "admin@badcreds.in");
    const res = await post(`${base}/api/connections/shopify`, { shopDomain: "bad-creds-store", clientId: "cid", clientSecret: "nope" }, a.sid);
    expect(res.status).toBe(422);
    expect((await (await get(`${base}/api/me`, a.sid)).json()).stores.every((s: any) => s.status !== "connected")).toBe(true);
  });

  it("another organisation's store is refused with the same message, and nothing changes", async () => {
    const base = k.start();
    const a = await register(base, "First Owner", "admin@first-owner.in");
    await post(`${base}/api/connections/shopify`, { shopDomain: "contested", clientId: "cid", clientSecret: SECRET_VALUE }, a.sid);
    const b = await register(base, "Second Comer", "admin@second-comer.in");
    const res = await post(`${base}/api/connections/shopify`, { shopDomain: "contested.myshopify.com", clientId: "cid2", clientSecret: SECRET_VALUE }, b.sid);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This store is already part of another organisation, so it cannot be added here.", code: "other_org" });
    expect((await (await get(`${base}/api/me`, b.sid)).json()).stores).toEqual([]);
    const rows = await k.handle.db.select().from(connections).where(eq(connections.accountRef, "contested.myshopify.com"));
    expect(rows).toHaveLength(1);
  });

  it("a viewer cannot connect a store, nor sync one", async () => {
    const base = k.start();
    const a = await register(base, "Viewer Connect", "v@viewer-connect.in");
    await post(`${base}/api/connections/shopify`, { shopDomain: "vc-store", clientId: "cid", clientSecret: SECRET_VALUE }, a.sid);
    await k.handle.db.update(memberships).set({ role: "viewer" }).where(eq(memberships.userId, a.me.user.id));
    const signin = await post(`${base}/api/auth/signin`, { email: "v@viewer-connect.in", password: "correct horse battery" });
    const sid = sidOf(signin)!;
    expect((await post(`${base}/api/connections/shopify`, { shopDomain: "vc-other", clientId: "cid", clientSecret: SECRET_VALUE }, sid)).status).toBe(403);
    expect((await post(`${base}/api/connections/shopify/sync`, {}, sid)).status).toBe(403);
    expect((await get(`${base}/api/connections`, sid)).status).toBe(200); // looking is fine
  });

  it("not signed in: 401", async () => {
    const base = k.start();
    expect((await post(`${base}/api/connections/shopify`, { shopDomain: "x", clientId: "cid", clientSecret: SECRET_VALUE })).status).toBe(401);
  });
});
