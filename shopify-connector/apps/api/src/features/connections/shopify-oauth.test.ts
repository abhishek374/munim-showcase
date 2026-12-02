// Merchant install: signature and state checks, and the code → token → stored path.
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connections, createDb, eq, migrate, tenants, type DbHandle } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { credentialBox } from "../../lib/credentials.js";
import type { DataService } from "../../lib/data-service.js";
import { signSession } from "../auth/index.js";
import { callbackUrl, normaliseShop, verifyShopifyHmac } from "./shopify-oauth.js";
import { ShopifyTokenError } from "./shopify-token.js";

const SECRET = "sess";
const APP_SECRET = "app-secret";
const TOKEN = "shpat_from_oauth_exchange";
let handle: DbHandle;
let server: Server;
let base: string;
const REFRESHED = "shpat_refreshed";
const box = credentialBox("b".repeat(64));
const exchanged: string[] = [];
const refreshed: string[] = [];
const pulledWith: string[] = [];
const migratedFrom: string[] = [];
const LEGACY = "shpat_legacy_non_expiring";
const PASTED = "shpat_merchants_own_app";
const MIGRATED = "shpat_migrated_expiring";

const stub: DataService = {
  async post(path: string, body: any): Promise<any> {
    if (path === "/connectors/shopify/test") {
      return body.secret === TOKEN
        ? { status: 200, body: { ok: true, accountName: "Store", accountRef: body.accountRef, timezone: "Asia/Kolkata", currency: "INR", scopes: ["read_orders"], missingScopes: [] } }
        : { status: 401, body: { error: "rejected" } };
    }
    if (path === "/connectors/shopify/pull") pulledWith.push(body.secret);
    return { status: 404, body: {} };
  },
};

function signed(params: Record<string, string>) {
  const msg = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
  return { ...params, hmac: createHmac("sha256", APP_SECRET).update(msg).digest("hex") };
}

beforeAll(async () => {
  handle = createDb();
  await migrate(handle.db);
  await handle.db.insert(tenants).values({ id: "t_a", name: "A" });
  const app = createApp({
    db: handle.db,
    box,
    data: stub,
    sessionSecret: SECRET,
    allowDevLogin: false,
    secureCookies: false,
    shopifyApp: { apiKey: "key", apiSecret: APP_SECRET, scopes: "read_orders" },
    // Shopify issues expiring offline tokens: 1 hour, with a 90-day refresh token.
    exchangeShopifyCode: async (shop, code) => {
      exchanged.push(`${shop}:${code}`);
      return { access_token: TOKEN, scope: "read_orders", expires_in: 3600, refresh_token: "shprt_1", refresh_token_expires_in: 7776000 };
    },
    refreshShopifyToken: async (shop, refreshToken) => {
      refreshed.push(`${shop}:${refreshToken}`);
      return { access_token: REFRESHED, scope: "read_orders", expires_in: 3600, refresh_token: "shprt_2", refresh_token_expires_in: 7776000 };
    },
    // Token exchange: Shopify migrates only tokens our app issued.
    migrateShopifyToken: async (shop, token) => {
      migratedFrom.push(`${shop}:${token}`);
      if (token !== LEGACY) throw new ShopifyTokenError("Shopify did not issue a token: invalid_subject_token", "invalid_subject_token");
      return { access_token: MIGRATED, scope: "read_orders", expires_in: 3600, refresh_token: "shprt_m", refresh_token_expires_in: 7776000 };
    },
  });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.close();
  await handle.close();
});

describe("shopify oauth", () => {
  it("normalises shop domains and rejects junk", () => {
    expect(normaliseShop(" My-Store ")).toBe("my-store.myshopify.com");
    expect(normaliseShop("https://sample-store-1.myshopify.com/admin")).toBe("sample-store-1.myshopify.com");
    expect(normaliseShop("evil.com")).toBeUndefined();
    expect(normaliseShop("a.myshopify.com.evil.com")).toBeUndefined();
  });

  it("verifies Shopify's HMAC over the sorted params", () => {
    const q = signed({ code: "c", shop: "s.myshopify.com", state: "x", timestamp: "1" });
    expect(verifyShopifyHmac(q, APP_SECRET)).toBe(true);
    expect(verifyShopifyHmac({ ...q, code: "tampered" }, APP_SECRET)).toBe(false);
    expect(verifyShopifyHmac({ ...q, hmac: "00" }, APP_SECRET)).toBe(false);
  });

  it("install redirects to the store's authorize URL and sets a state cookie", async () => {
    const res = await fetch(`${base}/api/shopify/install?shop=sample-store-1`, { redirect: "manual", headers: { cookie: `sid=${signSession("t_a", SECRET)}` } });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe("https://sample-store-1.myshopify.com");
    expect(loc.pathname).toBe("/admin/oauth/authorize");
    expect(loc.searchParams.get("client_id")).toBe("key");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${base}/api/shopify/callback`);
    expect(res.headers.get("set-cookie")).toMatch(/shopify_oauth_state=/);
    expect((await fetch(`${base}/api/shopify/install?shop=sample-store-1`, { redirect: "manual" })).status).toBe(401);
  });

  it("builds the callback from the public origin, not the proxied Host", () => {
    const req = (headers: Record<string, string>) => ({ headers, protocol: "http", get: (h: string) => headers[h] }) as any;
    // Behind the dev proxy the API sees its own address as Host.
    expect(callbackUrl(req({ host: "127.0.0.1:8089" }), "http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/api/shopify/callback");
    expect(callbackUrl(req({ host: "127.0.0.1:8089", "x-forwarded-host": "app.example.com", "x-forwarded-proto": "https" }))).toBe("https://app.example.com/api/shopify/callback");
    expect(callbackUrl(req({ host: "127.0.0.1:8089" }))).toBe("http://127.0.0.1:8089/api/shopify/callback");
  });

  it("callback rejects a bad signature or state, then exchanges and stores the token", async () => {
    const start = await fetch(`${base}/api/shopify/install?shop=sample-store-1`, { redirect: "manual", headers: { cookie: `sid=${signSession("t_a", SECRET)}` } });
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = decodeURIComponent(stateCookie.split("=")[1]!).split(".")[0]!;
    const good = signed({ code: "abc", shop: "sample-store-1.myshopify.com", state, timestamp: "1" });
    const url = (p: Record<string, string>) => `${base}/api/shopify/callback?${new URLSearchParams(p)}`;

    expect((await fetch(url({ ...good, hmac: "bad" }), { headers: { cookie: stateCookie } })).status).toBe(400);
    expect((await fetch(url(signed({ ...good, state: "other" })), { headers: { cookie: stateCookie } })).status).toBe(400);
    expect(exchanged).toEqual([]);

    const ok = await fetch(url(good), { redirect: "manual", headers: { cookie: `${stateCookie}; sid=${signSession("t_a", SECRET)}` } });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/?connected=shopify");
    expect(ok.headers.get("set-cookie") ?? "").not.toMatch(/sid=/); // already signed in: session untouched
    expect(exchanged).toEqual(["sample-store-1.myshopify.com:abc"]);
    const [row] = await handle.db.select().from(connections);
    expect(row).toMatchObject({ tenantId: "t_a", accountRef: "sample-store-1.myshopify.com", status: "active" });
    expect(row!.secretCiphertext).not.toContain(TOKEN);
    // Stored: the access token with its refresh token, never the bare token alone.
    expect(JSON.parse(box.open(row!.secretCiphertext, "t_a", "shopify"))).toMatchObject({ kind: "shopify_oauth", accessToken: TOKEN, refreshToken: "shprt_1" });
  });

  it("a sync uses the access token while it is fresh, and renews it (storing the new pair) when it is about to lapse", async () => {
    const sid = `sid=${signSession("t_a", SECRET)}`;
    const sync = () => fetch(`${base}/api/connections/shopify/sync`, { method: "POST", headers: { cookie: sid } });
    await sync();
    expect(pulledWith.at(-1)).toBe(TOKEN);
    expect(refreshed).toEqual([]);

    const [row] = await handle.db.select().from(connections);
    const stale = { ...JSON.parse(box.open(row!.secretCiphertext, "t_a", "shopify")), expiresAt: Date.now() + 60_000 };
    await handle.db.update(connections).set({ secretCiphertext: box.seal(JSON.stringify(stale), "t_a", "shopify") }).where(eq(connections.tenantId, "t_a"));
    await sync();
    expect(refreshed).toEqual(["sample-store-1.myshopify.com:shprt_1"]);
    expect(pulledWith.at(-1)).toBe(REFRESHED);
    const [after] = await handle.db.select().from(connections);
    expect(JSON.parse(box.open(after!.secretCiphertext, "t_a", "shopify"))).toMatchObject({ accessToken: REFRESHED, refreshToken: "shprt_2" });
  });

  it("the App URL needs Shopify's signature, and the tenant is never taken from the state cookie", async () => {
    const appUrl = (p: Record<string, string>) => `${base}/api/shopify/app?${new URLSearchParams(p)}`;
    const unsigned = await fetch(appUrl({ shop: "new-store.myshopify.com", hmac: "bad", timestamp: "1" }), { redirect: "manual" });
    expect(unsigned.headers.get("location")).toBe("/");
    expect(unsigned.headers.get("set-cookie")).toBeNull();

    const start = await fetch(appUrl(signed({ shop: "new-store.myshopify.com", timestamp: "1" })), { redirect: "manual" });
    expect(new URL(start.headers.get("location")!).origin).toBe("https://new-store.myshopify.com");
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const state = decodeURIComponent(stateCookie.split("=")[1]!);

    // A forged ".t_a" suffix on the state cookie names no tenant: the state simply does not match.
    const forged = await fetch(`${base}/api/shopify/callback?${new URLSearchParams(signed({ code: "x", shop: "new-store.myshopify.com", state, timestamp: "1" }))}`, {
      redirect: "manual",
      headers: { cookie: `${stateCookie}.t_a` },
    });
    expect(forged.status).toBe(400);
  });

  // Who then signs in is accounts/shopify-open.test.ts; here only the store's side.
  it("opened from Shopify before the store is connected: the store's own tenant gets the offline token, then Shopify is asked who this is", async () => {
    const appUrl = `${base}/api/shopify/app?${new URLSearchParams(signed({ shop: "new-store.myshopify.com", timestamp: "1" }))}`;
    const start = await fetch(appUrl, { redirect: "manual" });
    const first = new URL(start.headers.get("location")!);
    expect(first.searchParams.getAll("grant_options[]")).toEqual([]); // the store's grant, offline
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const q = signed({ code: "abc", shop: "new-store.myshopify.com", state: first.searchParams.get("state")!, timestamp: "1" });
    const cb = await fetch(`${base}/api/shopify/callback?${new URLSearchParams(q)}`, { redirect: "manual", headers: { cookie: stateCookie } });
    expect(cb.status).toBe(302);
    const next = new URL(cb.headers.get("location")!);
    expect(next.origin).toBe("https://new-store.myshopify.com");
    expect(next.searchParams.getAll("grant_options[]")).toEqual(["per-user"]);
    // No session yet: that waits for Shopify to name the person.
    expect(cb.headers.getSetCookie().some((c) => c.startsWith("sid="))).toBe(false);
    const rows = await handle.db.select().from(connections);
    expect(rows.map((r) => `${r.tenantId}:${r.accountRef}`).sort()).toEqual(["t_a:sample-store-1.myshopify.com", "t_new-store:new-store.myshopify.com"]);

    // Opened again, now connected: only the per-user grant; the store's token is not asked for.
    const again = new URL((await fetch(appUrl, { redirect: "manual" })).headers.get("location")!);
    expect(again.searchParams.getAll("grant_options[]")).toEqual(["per-user"]);
  });

  it("a store still on a non-expiring token is moved to an expiring pair on its next sync; a pasted token is left alone", async () => {
    const seed = async (tenantId: string, shop: string, token: string) => {
      await handle.db.insert(tenants).values({ id: tenantId, name: tenantId });
      await handle.db.insert(connections).values({ id: `c_${tenantId}`, tenantId, source: "shopify", accountRef: shop, secretCiphertext: box.seal(token, tenantId, "shopify"), status: "active" });
    };
    const stored = async (tenantId: string) => {
      const [row] = await handle.db.select().from(connections).where(eq(connections.tenantId, tenantId));
      return box.open(row!.secretCiphertext, tenantId, "shopify");
    };
    const sync = (tenantId: string) => fetch(`${base}/api/connections/shopify/sync`, { method: "POST", headers: { cookie: `sid=${signSession(tenantId, SECRET)}` } });
    await seed("t_legacy", "legacy.myshopify.com", LEGACY);
    await seed("t_pasted", "pasted.myshopify.com", PASTED);
    await seed("t_demo", "munim-demo.myshopify.com", "shpat_fixture_demo_store");

    await sync("t_legacy");
    expect(migratedFrom).toEqual([`legacy.myshopify.com:${LEGACY}`]);
    expect(pulledWith.at(-1)).toBe(MIGRATED);
    expect(JSON.parse(await stored("t_legacy"))).toMatchObject({ kind: "shopify_oauth", accessToken: MIGRATED, refreshToken: "shprt_m" });
    await sync("t_legacy"); // migrated once only
    expect(migratedFrom).toHaveLength(1);

    await sync("t_pasted");
    expect(pulledWith.at(-1)).toBe(PASTED);
    expect(JSON.parse(await stored("t_pasted"))).toEqual({ kind: "shopify_static", accessToken: PASTED });
    await sync("t_pasted"); // Shopify is not asked again
    expect(migratedFrom).toHaveLength(2);
    expect(pulledWith.at(-1)).toBe(PASTED);

    await sync("t_demo"); // the synthetic demo store never reaches Shopify
    expect(migratedFrom).toHaveLength(2);
    expect(await stored("t_demo")).toBe("shpat_fixture_demo_store");
  });
});
