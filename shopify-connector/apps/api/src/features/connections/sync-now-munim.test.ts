// Sync now (POST /api/connections/shopify/sync) answers only after the store's Munim board is
// refreshed: on Fly the API machine suspends when no request is open, so a refresh left running
// in the background could be frozen mid-delivery. A failed refresh never fails the sync.
// In-memory PGlite and a stub data service: never a shared database, never Shopify.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connections, createDb, migrate, tenants, type DbHandle } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { credentialBox } from "../../lib/credentials.js";
import type { DataService } from "../../lib/data-service.js";
import { signSession } from "../auth/index.js";

const SECRET = "s".repeat(32);
const box = credentialBox("a".repeat(64));
let handle: DbHandle;
let server: Server;
let base: string;
const events: string[] = [];
let munimFails = false;

const stub: DataService = {
  async post(path: string, body: any): Promise<any> {
    if (path === "/connectors/shopify/streams") return { status: 200, body: { streams: [{ name: "orders", everyHours: 6 }] } };
    if (path === "/connectors/shopify/pull") return { status: 200, body: { runId: "r", newCursor: "c", recordsPulled: 1 } };
    if (path === "/internal/munim/refresh") {
      events.push("munim started");
      await new Promise((r) => setTimeout(r, 300)); // a slow delivery
      events.push("munim finished");
      if (munimFails) return { status: 200, body: { mode: "incremental", changed: [], delivered: { kind: "s3", reload: { build: { status: "failed", error: "IndexError: 1" } } } } };
      return { status: 200, body: { mode: "incremental", changed: ["fact_order"], delivered: { kind: "s3", reload: { build: { status: "ok" } } } } };
    }
    if (path === "/internal/context/prefill") return { status: 202, body: {} };
    return { status: 404, body: {} };
  },
};

beforeAll(async () => {
  handle = createDb();
  await migrate(handle.db);
  await handle.db.insert(tenants).values({ id: "t_board", name: "t_board" });
  await handle.db.insert(connections).values({
    id: randomUUID(), tenantId: "t_board", source: "shopify", accountRef: "t-board.myshopify.com",
    secretCiphertext: box.seal("shpat_x", "t_board", "shopify"), status: "active", timezone: "UTC",
  });
  const app = createApp({
    db: handle.db, box, data: stub, sessionSecret: SECRET, allowDevLogin: false, secureCookies: false,
    munim: { boards: { t_board: "https://munim.example" } },
  });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  server?.close();
  await handle.close();
});

const syncNow = async () => {
  const res = await fetch(`${base}/connections/shopify/sync`, {
    method: "POST",
    headers: { cookie: `sid=${encodeURIComponent(signSession("t_board", SECRET))}` },
  });
  events.push("reply");
  return { status: res.status, body: (await res.json()) as any };
};

describe("Sync now and the Munim board", () => {
  it("replies only after the board refresh has finished", async () => {
    events.length = 0;
    const r = await syncNow();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("succeeded");
    expect(events).toEqual(["munim started", "munim finished", "reply"]);
  });

  it("a failed Munim build does not fail the sync", async () => {
    events.length = 0;
    munimFails = true;
    const r = await syncNow();
    munimFails = false;
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("succeeded");
    expect(events).toEqual(["munim started", "munim finished", "reply"]);
  });
});
