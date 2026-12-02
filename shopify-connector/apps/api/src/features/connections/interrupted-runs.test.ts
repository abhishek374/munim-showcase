// A deploy restarts the machine mid-sync (18-Nov-2026): the sync_runs row stays "running", and
// Sync now answered "A sync is already running" for an hour. At startup the API closes such rows
// (closeInterruptedRuns, called from index.ts), so the next Sync now starts at once.
// In-memory PGlite and a stub data service: never a shared database, never Shopify.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { connections, createDb, eq, migrate, syncRuns, tenants, type DbHandle } from "@workspace/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { credentialBox } from "../../lib/credentials.js";
import type { DataService } from "../../lib/data-service.js";
import { signSession } from "../auth/index.js";
import { closeInterruptedRuns, INTERRUPTED_ERROR } from "./service.js";

const SECRET = "s".repeat(32);
const box = credentialBox("a".repeat(64));
let handle: DbHandle;
let server: Server;
let base: string;

const stub: DataService = {
  async post(path: string): Promise<any> {
    if (path === "/connectors/shopify/streams") return { status: 200, body: { streams: [{ name: "orders", everyHours: 6 }] } };
    if (path === "/connectors/shopify/pull") return { status: 200, body: { runId: "r", newCursor: "c", recordsPulled: 1 } };
    if (path === "/internal/context/prefill") return { status: 202, body: {} };
    return { status: 404, body: {} };
  },
};

beforeAll(async () => {
  handle = createDb();
  await migrate(handle.db);
  for (const t of ["t_cut", "t_done"]) {
    await handle.db.insert(tenants).values({ id: t, name: t });
    await handle.db.insert(connections).values({
      id: randomUUID(), tenantId: t, source: "shopify", accountRef: `${t.replace("_", "-")}.myshopify.com`,
      secretCiphertext: box.seal("shpat_x", t, "shopify"), status: "active", timezone: "UTC",
    });
  }
  const app = createApp({ db: handle.db, box, data: stub, sessionSecret: SECRET, allowDevLogin: false, secureCookies: false });
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

afterAll(async () => {
  server?.close();
  await handle.close();
});

const syncNow = async (tenantId: string) => {
  const res = await fetch(`${base}/connections/shopify/sync`, {
    method: "POST",
    headers: { cookie: `sid=${encodeURIComponent(signSession(tenantId, SECRET))}` },
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe("sync runs cut off by a restart", () => {
  it("block Sync now until startup closes them, and then it runs", async () => {
    const cut = randomUUID();
    const done = randomUUID();
    const finishedAt = new Date(Date.now() - 60_000);
    await handle.db.insert(syncRuns).values([
      { id: cut, tenantId: "t_cut", source: "shopify", stream: "all", status: "running", startedAt: new Date(Date.now() - 3 * 60_000) },
      { id: done, tenantId: "t_done", source: "shopify", stream: "all", status: "succeeded", finishedAt, recordsPulled: 5 },
    ]);

    expect((await syncNow("t_cut")).body.code).toBe("busy"); // the restart left it open

    expect(await closeInterruptedRuns(handle.db)).toBe(1);
    const [row] = await handle.db.select().from(syncRuns).where(eq(syncRuns.id, cut));
    expect(row!.status).toBe("failed");
    expect(row!.error).toBe(INTERRUPTED_ERROR);
    expect(row!.finishedAt).not.toBeNull();
    const [other] = await handle.db.select().from(syncRuns).where(eq(syncRuns.id, done));
    expect(other!.status).toBe("succeeded"); // finished runs are left alone
    expect(other!.finishedAt!.getTime()).toBe(finishedAt.getTime());

    const r = await syncNow("t_cut");
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("succeeded");
    expect(await closeInterruptedRuns(handle.db)).toBe(0); // nothing left open
  });
});
