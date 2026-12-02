// Connections + page routes: tenant isolation, credentials at rest, cursor discipline.
// In-memory PGlite and a stub data service — never a shared database, never Shopify.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connections, connectorState, createDb, migrate, tenants, type DbHandle } from "@workspace/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { credentialBox } from "../../lib/credentials.js";
import type { DataService } from "../../lib/data-service.js";
import { signSession } from "../auth/index.js";
import type { Deps } from "../../deps.js";
import { connectionsService } from "./service.js";

const SECRET = "test-session-secret";
const TOKEN = "shpat_test_token_1234567890";

let handle: DbHandle;
let server: Server;
let base: string;
const calls: { path: string; body: any }[] = [];
let pullStatus = 200;

const stub: DataService = {
  async post(path: string, body: any): Promise<any> {
    calls.push({ path, body });
    if (path === "/connectors/shopify/test") {
      const cc = body.secret.startsWith("{") ? JSON.parse(body.secret) : null;
      if (body.secret !== TOKEN && cc?.clientSecret !== "cs_live_secret_987") return { status: 401, body: { error: "rejected", code: "needs_reauth" } };
      return {
        status: 200,
        body: { ok: true, accountName: "Store", accountRef: body.accountRef, timezone: "Asia/Kolkata", currency: "INR", scopes: ["read_orders"], missingScopes: [] },
      };
    }
    if (path === "/connectors/shopify/pull") {
      if (pullStatus !== 200) return { status: pullStatus, body: { error: "boom" } };
      return { status: 200, body: { runId: "run1", newCursor: "2026-09-20T10:00:00Z", recordsPulled: 42 } };
    }
    if (path === "/data/metric") return { status: 200, body: { metric: "net_sales", status: "ok", tenantEcho: body.tenantId } };
    return { status: 404, body: {} };
  },
};

const as = (tenant: string) => ({ cookie: `sid=${encodeURIComponent(signSession(tenant, SECRET))}`, "content-type": "application/json" });
const req = (method: string, path: string, tenant?: string, body?: unknown) =>
  fetch(`${base}/api${path}`, { method, headers: tenant ? as(tenant) : { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

beforeAll(async () => {
  handle = createDb();
  await migrate(handle.db);
  await handle.db.insert(tenants).values([
    { id: "t_a", name: "A" },
    { id: "t_b", name: "B" },
  ]);
  const app = createApp({ db: handle.db, box: credentialBox("k".repeat(64).replace(/k/g, "a")), data: stub, sessionSecret: SECRET, allowDevLogin: false, secureCookies: false });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.close();
  await handle.close();
});

beforeEach(() => {
  calls.length = 0;
  pullStatus = 200;
});

describe("connections", () => {
  it("rejects unauthenticated and forged sessions", async () => {
    expect((await req("GET", "/connections")).status).toBe(401);
    const forged = await fetch(`${base}/api/connections`, { headers: { cookie: "sid=t_a.forged" } });
    expect(forged.status).toBe(401);
  });

  it("stores the token encrypted and never returns it", async () => {
    const res = await req("POST", "/connections/shopify", "t_a", { shopDomain: "a-store.myshopify.com", accessToken: TOKEN });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("secret");
    const [row] = await handle.db.select().from(connections);
    expect(row!.secretCiphertext).not.toContain(TOKEN);
    // bound to its tenant: the same ciphertext does not open as another tenant's
    const box = credentialBox("a".repeat(64));
    expect(box.open(row!.secretCiphertext, "t_a", "shopify")).toBe(TOKEN);
    expect(() => box.open(row!.secretCiphertext, "t_b", "shopify")).toThrow();
  });

  it("maps a rejected token to 422 and saves nothing new", async () => {
    const res = await req("POST", "/connections/shopify", "t_b", { shopDomain: "b.myshopify.com", accessToken: "wrong" });
    expect(res.status).toBe(422);
    expect((await req("GET", "/connections", "t_b").then((r) => r.json())) as unknown[]).toEqual([]);
  });

  it("isolates tenants: B cannot see or sync A's connection, and the tenant never comes from the request", async () => {
    expect(await req("GET", "/connections", "t_b").then((r) => r.json())).toEqual([]);
    expect((await req("POST", "/connections/shopify/sync", "t_b")).status).toBe(404);
    expect(calls.find((c) => c.path.endsWith("/pull"))).toBeUndefined();
    await req("GET", "/page/net-sales?days=7&tenantId=t_a", "t_b");
    expect(calls.at(-1)!.body.tenantId).toBe("t_b");
  });

  it("advances the cursor only after a successful pull", async () => {
    pullStatus = 500;
    const failed = await req("POST", "/connections/shopify/sync", "t_a").then((r) => r.json());
    expect(failed.status).toBe("failed");
    expect(await handle.db.select().from(connectorState)).toEqual([]);

    pullStatus = 200;
    const ok = await req("POST", "/connections/shopify/sync", "t_a").then((r) => r.json());
    expect(ok).toMatchObject({ status: "succeeded", recordsPulled: 42 });
    const pull = calls.find((c) => c.path.endsWith("/pull"))!;
    expect(pull.body).toMatchObject({ tenantId: "t_a", cursor: null, secret: TOKEN });
    const [state] = await handle.db.select().from(connectorState);
    expect(state).toMatchObject({ tenantId: "t_a", cursor: "2026-09-20T10:00:00Z" });
  });

  it("marks the connection needs_reauth when Shopify rejects the stored token", async () => {
    pullStatus = 401;
    const run = await req("POST", "/connections/shopify/sync", "t_a").then((r) => r.json());
    expect(run.status).toBe("failed");
    const [conn] = (await req("GET", "/connections", "t_a").then((r) => r.json())) as any[];
    expect(conn.status).toBe("needs_reauth");
    expect(conn.cursor).toBe("2026-09-20T10:00:00Z"); // untouched by the failed run
  });

  it("accepts a Dev Dashboard Client ID + secret and keeps the secret encrypted", async () => {
    await handle.db.insert(tenants).values({ id: "t_c", name: "C" });
    const res = await req("POST", "/connections/shopify", "t_c", { shopDomain: "c.myshopify.com", clientId: "cid_1", clientSecret: "cs_live_secret_987" });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("cs_live_secret_987");
    const sent = JSON.parse(calls.find((c) => c.path.endsWith("/test"))!.body.secret);
    expect(sent).toEqual({ kind: "client_credentials", clientId: "cid_1", clientSecret: "cs_live_secret_987" });
    const rows = await handle.db.select().from(connections);
    expect(rows.find((r) => r.tenantId === "t_c")!.secretCiphertext).not.toContain("cs_live_secret_987");
    expect((await req("POST", "/connections/shopify", "t_c", { shopDomain: "c.myshopify.com", clientId: "only-id" })).status).toBe(400);
  });

  it("refuses a second, different store for the same tenant", async () => {
    const res = await req("POST", "/connections/shopify", "t_a", { shopDomain: "other.myshopify.com", accessToken: TOKEN });
    expect(res.status).toBe(409);
  });
});

describe("a brand onboarding", () => {
  it("starts a sync pass when a store connects for the first time, not on a reconnect", async () => {
    await handle.db.insert(tenants).values({ id: "t_kick", name: "Kick" });
    let kicks = 0;
    const svc = connectionsService({ db: handle.db, box: credentialBox("a".repeat(64)), data: stub, kickSync: () => void kicks++ } as unknown as Deps);
    await svc.connectShopify("t_kick", "kick.myshopify.com", TOKEN);
    expect(kicks).toBe(1);
    await svc.connectShopify("t_kick", "kick.myshopify.com", TOKEN); // a token refresh or reinstall
    expect(kicks).toBe(1);
  });
});
