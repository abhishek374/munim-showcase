// Scheduled sync: per-stream cadence from the data service, slots in shop time spread per
// store, one batched job per store, retry spacing, re-auth stores left alone, no store
// synced twice at once, a concurrency cap across stores; live stores (MUNIM_LIVE) hourly.
// In-memory PGlite and a stub data service — never a shared database, never Shopify.
import { randomUUID } from "node:crypto";
import { connections, connectorState, createDb, jobRuns, migrate, syncRuns, tenants, type DbHandle } from "@workspace/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Deps } from "../../deps.js";
import { credentialBox } from "../../lib/credentials.js";
import type { DataService } from "../../lib/data-service.js";
import { createApp } from "../../app.js";
import { covers, lastDailySlot, lastSlot, problemsOf, spreadOffsetMinutes, STALE_HOURS, syncScheduler } from "./scheduler.js";
import { parseMunimLive } from "../munim/index.js";

const box = credentialBox("a".repeat(64));
let handle: DbHandle;
let pulls: { tenantId: string; stream: string; cursor: string | null; live?: boolean }[] = [];
let failStream: string | null = null;
let gate: Promise<void> | null = null;
let running = 0;
let maxRunning = 0;
let refreshes: string[] = [];
let lives: string[] = [];
let prefills: string[] = [];
// Munim's build result as the data service reports it (null: no build reported).
let munimBuild: string | null = null;

// The cadence comes from the data service, as in production: fast streams every 6 hours.
const STREAMS = [
  { name: "orders", everyHours: 6 },
  { name: "products", everyHours: 24 },
  { name: "inventory_levels", everyHours: 24 },
  { name: "sessions", everyHours: 6 },
];

const stub: DataService = {
  async post(path: string, body: any): Promise<any> {
    if (path === "/connectors/shopify/streams") return { status: 200, body: { streams: STREAMS } };
    if (path === "/connectors/shopify/pull") {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      try {
        if (gate) await gate;
        pulls.push({ tenantId: body.tenantId, stream: body.stream, cursor: body.cursor, ...(body.live ? { live: true } : {}) });
        if (body.stream === failStream) return { status: 422, body: { error: "Shopify refused" } };
        return { status: 200, body: { runId: `r-${body.stream}`, newCursor: `2026-10-01T00:00:00Z#${body.stream}`, recordsPulled: 5 } };
      } finally {
        running -= 1;
      }
    }
    if (path === "/internal/munim/live") {
      lives.push(body.tenantId);
      return { status: 200, body: { mode: "live", live: { through: "2026-10-01T10:00:00+00:00" }, delivered: { kind: "none" } } };
    }
    if (path === "/internal/munim/refresh") {
      refreshes.push(body.tenantId);
      const delivered = munimBuild ? { kind: "s3", reload: { build: { status: munimBuild, stage: "fetch", error: "IndexError: 1" } } } : { kind: "none" };
      return { status: 200, body: { mode: "incremental", changed: ["sales_sku_day"], delivered } };
    }
    if (path === "/internal/context/prefill") {
      prefills.push(body.tenantId);
      return { status: 202, body: { queued: true, builder: true, mode: "data" } };
    }
    return { status: 404, body: {} };
  },
};

const deps = (): Deps => ({ db: handle.db, box, data: stub, sessionSecret: "s", allowDevLogin: false, secureCookies: false });
const at = (iso: string) => new Date(iso);
const HOUR = 60 * 60 * 1000;
const quiet = { log: () => {} };

async function connect(tenantId: string, timezone: string, status = "active") {
  await handle.db.insert(tenants).values({ id: tenantId, name: tenantId });
  await handle.db.insert(connections).values({
    id: randomUUID(), tenantId, source: "shopify", accountRef: `${tenantId}.myshopify.com`,
    secretCiphertext: box.seal("shpat_test", tenantId, "shopify"), status, timezone,
  });
}

/** Make a store look synced: every stream succeeded at `when`, in one run started then. */
async function syncedAt(tenantId: string, when: Date, streams = STREAMS.map((s) => s.name)) {
  for (const stream of streams) {
    await handle.db
      .insert(connectorState)
      .values({ tenantId, source: "shopify", stream, cursor: "c", lastRunId: "r", lastSuccessAt: when })
      .onConflictDoUpdate({ target: [connectorState.tenantId, connectorState.source, connectorState.stream], set: { lastSuccessAt: when } });
  }
  await handle.db.insert(syncRuns).values({
    id: randomUUID(), tenantId, source: "shopify", stream: "all", status: "succeeded", startedAt: when, finishedAt: when,
  });
}

beforeAll(async () => {
  handle = createDb();
  await migrate(handle.db);
  await connect("t_ist", "Asia/Kolkata");
  await connect("t_utc", "UTC");
  await connect("t_reauth", "Asia/Kolkata", "needs_reauth");
});

afterAll(async () => {
  await handle.close();
});

beforeEach(() => {
  pulls = [];
  failStream = null;
  gate = null;
  running = 0;
  maxRunning = 0;
  refreshes = [];
  lives = [];
  prefills = [];
  munimBuild = null;
});

describe("slots", () => {
  it("the daily slot is 02:00 in the shop's timezone, today or yesterday", () => {
    // 2026-10-01 01:00 IST is before the slot: yesterday's 02:00 IST (= 20:30Z on 29-Sep)
    expect(lastDailySlot(at("2026-09-30T19:30:00Z"), "Asia/Kolkata", 2).toISOString()).toBe("2026-09-29T20:30:00.000Z");
    expect(lastDailySlot(at("2026-09-30T21:00:00Z"), "Asia/Kolkata", 2).toISOString()).toBe("2026-09-30T20:30:00.000Z");
    expect(lastDailySlot(at("2026-10-01T05:00:00Z"), "UTC", 2).toISOString()).toBe("2026-10-01T02:00:00.000Z");
    expect(lastDailySlot(at("2026-10-01T05:00:00Z"), "Not/AZone", 2).toISOString()).toBe("2026-10-01T02:00:00.000Z");
  });

  it("a 6-hourly stream has slots at 02, 08, 14 and 20 shop time plus the store's offset", () => {
    const six = (iso: string, offsetMinutes = 0) =>
      lastSlot(at(iso), "Asia/Kolkata", { hour: 2, everyHours: 6, offsetMinutes }).toISOString();
    // 15:00 IST -> 14:00 IST (08:30Z); 01:00 IST -> yesterday's 20:00 IST (14:30Z)
    expect(six("2026-10-01T09:30:00Z")).toBe("2026-10-01T08:30:00.000Z");
    expect(six("2026-09-30T19:30:00Z")).toBe("2026-09-30T14:30:00.000Z");
    // a 37-minute offset moves every slot, and 14:20 IST is still before 14:37
    expect(six("2026-10-01T08:50:00Z", 37)).toBe("2026-10-01T03:07:00.000Z");
    expect(lastSlot(at("2026-10-01T09:30:00Z"), "UTC", { hour: 2, everyHours: 24 }).toISOString()).toBe("2026-10-01T02:00:00.000Z");
  });

  it("spreads stores over the window, stably", () => {
    const offsets = Array.from({ length: 1000 }, (_, i) => spreadOffsetMinutes(`t_${i}/shopify`, 120));
    expect(offsets.every((o) => o >= 0 && o < 120)).toBe(true);
    expect(new Set(offsets).size).toBeGreaterThan(100);
    // no ten-minute bucket gets more than twice its share
    const buckets = new Array(12).fill(0);
    for (const o of offsets) buckets[Math.floor(o / 10)] += 1;
    expect(Math.max(...buckets)).toBeLessThan(2 * (1000 / 12));
    expect(spreadOffsetMinutes("t_x/shopify", 120)).toBe(spreadOffsetMinutes("t_x/shopify", 120));
    expect(spreadOffsetMinutes("t_x/shopify", 0)).toBe(0);
  });
});

describe("due", () => {
  it("each stream on its own cadence, batched into one job per store", async () => {
    await connect("t_cad", "UTC");
    await syncedAt("t_cad", at("2026-10-01T03:00:00Z"));
    const s = syncScheduler(deps(), { ...quiet, spreadMinutes: 0 });
    const job = async (iso: string) => (await s.due(at(iso))).find((j) => j.tenantId === "t_cad");
    expect(await job("2026-10-01T07:00:00Z")).toBeUndefined(); // nothing new since 03:00
    expect((await job("2026-10-01T09:00:00Z"))?.streams).toEqual(["orders", "sessions"]); // the 08:00 slot
    expect((await job("2026-10-02T02:30:00Z"))?.streams).toEqual(["orders", "products", "inventory_levels", "sessions"]);
  });

  it("a failing stream retries after min(retry gap, half its cadence), others are not held back", async () => {
    await connect("t_retry", "UTC");
    await syncedAt("t_retry", at("2026-10-01T03:00:00Z"));
    // the 08:00 job ran at 08:05 and sessions failed: orders has its success, sessions only the attempt
    await syncedAt("t_retry", at("2026-10-01T08:05:00Z"), ["orders"]);
    await handle.db.insert(syncRuns).values({
      id: randomUUID(), tenantId: "t_retry", source: "shopify", stream: "orders,sessions", status: "succeeded",
      startedAt: at("2026-10-01T08:05:00Z"), error: "Not refreshed: sessions: Shopify refused",
    });
    const s = syncScheduler(deps(), { ...quiet, spreadMinutes: 0, retryAfterMs: 3 * HOUR });
    const job = async (iso: string) => (await s.due(at(iso))).find((j) => j.tenantId === "t_retry");
    expect(await job("2026-10-01T09:00:00Z")).toBeUndefined();
    expect((await job("2026-10-01T11:10:00Z"))?.streams).toEqual(["sessions"]);
  });

  it("re-auth stores wait for the merchant", async () => {
    const s = syncScheduler(deps(), { ...quiet, spreadMinutes: 0 });
    expect((await s.due(new Date())).some((j) => j.tenantId === "t_reauth")).toBe(false);
  });

  it("most overdue store first", async () => {
    await connect("t_old", "UTC");
    await connect("t_new", "UTC");
    await syncedAt("t_old", at("2026-09-28T03:00:00Z"));
    await syncedAt("t_new", at("2026-10-01T03:00:00Z"));
    const s = syncScheduler(deps(), { ...quiet, spreadMinutes: 0 });
    const order = (await s.due(at("2026-10-01T09:00:00Z"))).map((j) => j.tenantId).filter((t) => t === "t_old" || t === "t_new");
    expect(order).toEqual(["t_old", "t_new"]);
  });
});

describe("tick", () => {
  it("syncs every due store once, only the due streams, then nothing until the next slot", async () => {
    const s = syncScheduler(deps(), quiet);
    const first = await s.tick(new Date());
    expect(first.synced).toEqual(expect.arrayContaining(["t_ist/shopify", "t_utc/shopify"]));
    expect(pulls.filter((p) => p.tenantId === "t_ist").map((p) => p.stream)).toEqual(STREAMS.map((x) => x.name));
    expect(pulls.some((p) => p.tenantId === "t_reauth")).toBe(false);
    const runs = (await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === "t_ist");
    expect(runs.map((r) => r.stream)).toEqual(["all"]);
    pulls = [];
    expect((await s.tick(new Date())).synced.filter((k) => k === "t_ist/shopify" || k === "t_utc/shopify")).toEqual([]);
  });

  it("a failing later stream does not fail the run or move its cursor; the core stream failing does", async () => {
    await connect("t_part", "UTC");
    failStream = "products";
    const s = syncScheduler(deps(), quiet);
    await s.tick(new Date());
    const runs = (await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === "t_part");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "succeeded", stream: "all", recordsPulled: 15 });
    expect(runs[0]!.error).toContain("products: Shopify refused");
    const states = (await handle.db.select().from(connectorState)).filter((x) => x.tenantId === "t_part");
    expect(states.map((x) => x.stream).sort()).toEqual(["inventory_levels", "orders", "sessions"]);

    await connect("t_core", "UTC");
    failStream = "orders";
    await s.tick(new Date());
    const core = (await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === "t_core");
    expect(core[0]).toMatchObject({ status: "failed" });
  });

  it("never starts a store that is already syncing, and caps stores at once", async () => {
    await connect("t_slow1", "UTC");
    await connect("t_slow2", "UTC");
    await connect("t_slow3", "UTC");
    let release!: () => void;
    gate = new Promise((r) => (release = r));
    const s = syncScheduler(deps(), { ...quiet, concurrency: 2 });
    const a = s.tick(new Date());
    await new Promise((r) => setTimeout(r, 50));
    const b = await s.tick(new Date()); // both workers are busy: nothing new starts, nothing twice
    expect(b.synced).toEqual([]);
    release();
    const done = await a;
    await s.idle();
    expect(maxRunning).toBe(2);
    expect(new Set(done.synced).size).toBe(done.synced.length);
    for (const t of ["t_slow1", "t_slow2", "t_slow3"]) {
      expect((await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === t)).toHaveLength(1);
    }
  });
});

describe("external clock (/api/internal/sync)", () => {
  it("one pass at a time, a status to poll until it is done", async () => {
    await connect("t_clock1", "UTC");
    await connect("t_clock2", "UTC");
    let release!: () => void;
    gate = new Promise((r) => (release = r));
    const s = syncScheduler(deps(), quiet);
    let before = 0;
    expect(s.trigger(new Date(), async () => void (before += 1)).running).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    const again = s.trigger(new Date(), async () => void (before += 1)); // starts nothing new
    expect(again).toMatchObject({ running: true, syncing: 1 });
    release();
    while (s.status().running) await new Promise((r) => setTimeout(r, 10));
    expect(before).toBe(1);
    const last = s.status().last!;
    expect(last.finishedAt).toBeTruthy();
    expect(last.synced).toBeGreaterThanOrEqual(2);
    for (const t of ["t_clock1", "t_clock2"]) {
      expect((await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === t)).toHaveLength(1);
    }
  });

  it("404 without a token configured, 401 with the wrong one, and counts (never tenant ids) with the right one", async () => {
    const call = async (d: Deps, method: string, auth?: string) => {
      const server = createApp(d).listen(0);
      const port = (server.address() as { port: number }).port;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/internal/sync`, { method, headers: auth ? { authorization: auth } : {} });
        return { status: res.status, body: await res.json() };
      } finally {
        server.close();
      }
    };
    expect((await call(deps(), "POST", "Bearer x")).status).toBe(404);
    const scheduler = syncScheduler(deps(), quiet);
    const d = { ...deps(), syncTrigger: { token: "tok", scheduler } };
    expect((await call(d, "POST")).status).toBe(401);
    expect((await call(d, "GET", "Bearer nope")).status).toBe(401);
    const started = await call(d, "POST", "Bearer tok");
    expect(started.status).toBe(202);
    expect(JSON.stringify(started.body)).not.toContain("t_");
    while (scheduler.status().running) await new Promise((r) => setTimeout(r, 10));
    const done = await call(d, "GET", "Bearer tok");
    expect(done).toMatchObject({ status: 200, body: { running: false, syncing: 0 } });
  });
});

describe("Munim board refresh after a sync", () => {
  it("a store with a board (MUNIM_BOARDS) is re-exported inside the pass; one without is not", async () => {
    await connect("t_board", "UTC");
    await connect("t_noboard", "UTC");
    const withBoards: Deps = { ...deps(), munim: { boards: { t_board: "https://munim.example" } } };
    const s = syncScheduler(withBoards, quiet);
    const out = await s.tick(new Date());
    expect(out.synced).toEqual(expect.arrayContaining(["t_board/shopify", "t_noboard/shopify"]));
    // awaited by the job, so it has happened when the tick resolves
    expect(refreshes).toEqual(["t_board"]);
  });

  it("a failed sync refreshes nothing", async () => {
    await connect("t_board_fail", "UTC");
    failStream = "orders"; // the core stream: the run fails
    const s = syncScheduler({ ...deps(), munim: { boards: { t_board_fail: "https://munim.example" } } }, quiet);
    await s.tick(new Date());
    expect(refreshes).toEqual([]);
  });
});

describe("Business profile prefill after a sync", () => {
  it("asks for each store's own draft after its sync succeeds, never for another store, never after a failure", async () => {
    await connect("t_pf_ok", "UTC");
    // one pass: t_pf_ok succeeds; the rest of the due stores too, each asking for itself only
    const s = syncScheduler(deps(), quiet);
    const out = await s.tick(new Date());
    expect(out.synced).toContain("t_pf_ok/shopify");
    expect(prefills).toContain("t_pf_ok");
    expect(prefills.every((t) => out.synced.includes(`${t}/shopify`))).toBe(true);
    expect(new Set(prefills).size).toBe(prefills.length);
    expect(prefills).not.toContain("t_reauth");

    // a store whose first sync fails: no draft is asked for (the others are not due again)
    prefills = [];
    await connect("t_pf_fail", "UTC");
    failStream = "orders";
    await syncScheduler(deps(), quiet).tick(new Date());
    expect(prefills).toEqual([]);
  });

  it("a data service that is down never fails the sync", async () => {
    await connect("t_pf_down", "UTC");
    const down: DataService = {
      async post(path: string, body: any) {
        if (path === "/internal/context/prefill") throw new Error("connect ECONNREFUSED");
        return stub.post(path, body);
      },
    };
    const out = await syncScheduler({ ...deps(), data: down }, quiet).tick(new Date());
    expect(out.synced).toContain("t_pf_down/shopify");
  });
});

describe("live (MUNIM_LIVE): hourly light pull + today's part day", () => {
  const liveDeps = (tenant: string): Deps => ({
    ...deps(),
    munim: { boards: { [tenant]: "https://munim.example" }, live: [tenant] },
  });

  it("a live run is never an attempt of the regular streams", async () => {
    expect(covers("live:orders,sessions", "sessions")).toBe(false);
    expect(covers("orders,sessions", "sessions")).toBe(true);
    expect(covers("all", "orders")).toBe(true);
    await connect("t_lv_due", "UTC");
    await syncedAt("t_lv_due", at("2026-10-01T03:00:00Z"));
    await handle.db.insert(syncRuns).values({
      id: randomUUID(), tenantId: "t_lv_due", source: "shopify", stream: "live:orders,sessions", status: "succeeded",
      startedAt: at("2026-10-01T09:05:00Z"), finishedAt: at("2026-10-01T09:06:00Z"),
    });
    const s = syncScheduler(deps(), { ...quiet, spreadMinutes: 0 });
    const job = (await s.due(at("2026-10-01T09:10:00Z"))).find((j) => j.tenantId === "t_lv_due");
    expect(job?.streams).toEqual(["orders", "sessions"]); // the 08:00 slot is still due
  });

  it("once per shop-local hour from HH:05: a light pull that moves no cursor, then the board", async () => {
    await connect("t_lv", "UTC");
    await syncedAt("t_lv", at("2026-10-01T03:00:00Z"));
    const s = syncScheduler(liveDeps("t_lv"), quiet);
    expect(await s.liveDue(at("2026-10-01T10:04:00Z"))).toEqual([{ tenantId: "t_lv", slot: at("2026-10-01T09:05:00Z").getTime() }]);
    const out = await s.liveTick(at("2026-10-01T10:06:00Z"));
    expect(out.live).toEqual(["t_lv"]);
    expect(pulls.filter((p) => p.tenantId === "t_lv")).toEqual([
      { tenantId: "t_lv", stream: "orders", cursor: "c", live: true },
      { tenantId: "t_lv", stream: "sessions", cursor: "c", live: true },
    ]);
    expect(lives).toEqual(["t_lv"]);
    const states = (await handle.db.select().from(connectorState)).filter((x) => x.tenantId === "t_lv");
    expect(states.every((x) => x.cursor === "c" && x.lastSuccessAt?.toISOString() === "2026-10-01T03:00:00.000Z")).toBe(true);
    const runs = (await handle.db.select().from(syncRuns)).filter((r) => r.tenantId === "t_lv" && r.stream.startsWith("live:"));
    expect(runs.map((r) => [r.stream, r.status])).toEqual([["live:orders,sessions", "succeeded"]]);
    // the same hour again: nothing; the next hour's slot: again
    pulls = [];
    lives = [];
    expect((await s.liveTick(at("2026-10-01T10:50:00Z"))).live).toEqual([]);
    expect((await s.liveTick(at("2026-10-01T11:05:00Z"))).live).toEqual(["t_lv"]);
    expect(pulls.filter((p) => p.tenantId === "t_lv")).toHaveLength(2);
  });

  it("a regular orders pull in this hour already brought it: only the board is refreshed", async () => {
    await connect("t_lv_reg", "UTC");
    await syncedAt("t_lv_reg", at("2026-10-01T10:20:00Z"));
    const s = syncScheduler(liveDeps("t_lv_reg"), quiet);
    expect((await s.liveTick(at("2026-10-01T10:30:00Z"))).live).toEqual(["t_lv_reg"]);
    expect(pulls.filter((p) => p.tenantId === "t_lv_reg")).toEqual([]);
    expect(lives).toEqual(["t_lv_reg"]);
  });

  it("a failed light pull publishes nothing and is retried; a store not in MUNIM_LIVE is left alone", async () => {
    await connect("t_lv_fail", "UTC");
    await syncedAt("t_lv_fail", at("2026-10-01T03:00:00Z"));
    failStream = "orders";
    const s = syncScheduler(liveDeps("t_lv_fail"), quiet);
    expect((await s.liveTick(at("2026-10-01T10:10:00Z"))).live).toEqual([]);
    expect(lives).toEqual([]);
    failStream = null;
    expect((await s.liveTick(at("2026-10-01T10:30:00Z"))).live).toEqual(["t_lv_fail"]);
    const none = syncScheduler({ ...deps(), munim: { boards: { t_lv_fail: "https://munim.example" } } }, quiet);
    expect(await none.liveDue(at("2026-10-01T12:10:00Z"))).toEqual([]);
  });

  it("the external clock's pass runs the regular stores, then the live ones", async () => {
    await connect("t_lv_pass", "UTC");
    const s = syncScheduler(liveDeps("t_lv_pass"), quiet);
    s.trigger(new Date());
    while (s.status().running) await new Promise((r) => setTimeout(r, 10));
    // a store never synced: its regular (full) run first; the live step then needs no pull
    const mine = pulls.filter((p) => p.tenantId === "t_lv_pass");
    expect(mine.every((p) => !p.live)).toBe(true);
    expect(lives).toEqual(["t_lv_pass"]);
    expect(s.status().last).toMatchObject({ live: 1 });
  });

  it("MUNIM_LIVE: '*' is every board, a list must name boards", () => {
    const boards = { t_a: "https://a", t_b: "https://b" };
    expect(parseMunimLive(undefined, boards)).toEqual([]);
    expect(parseMunimLive("*", boards)).toEqual(["t_a", "t_b"]);
    expect(parseMunimLive(" t_b , t_b", boards)).toEqual(["t_b"]);
    expect(() => parseMunimLive("t_c", boards)).toThrow(/no board/);
  });
});

describe("the pass's verdict (what the sync-prod workflow alerts on)", () => {
  const wait = async (s: ReturnType<typeof syncScheduler>) => {
    while (s.status().running) await new Promise((r) => setTimeout(r, 10));
    return s.status().last!;
  };

  it("problemsOf: failed sync, partial sync, failed or unknown Munim build, lapsed access, stale or never-synced orders", () => {
    const p = problemsOf(
      [
        { store: "a.myshopify.com", sync: "succeeded", munim: "refreshed" },
        { store: "b.myshopify.com", sync: "failed", syncError: "orders: Shopify refused" },
        { store: "c.myshopify.com", sync: "succeeded", syncError: "Not refreshed: sessions: throttled" },
        { store: "d.myshopify.com", sync: "succeeded", munim: "failed", munimError: "Munim build failed: IndexError: 1" },
        { store: "e.myshopify.com", sync: "succeeded", munim: "unknown" },
      ],
      [
        { store: "a.myshopify.com", status: "active", ordersSyncedAt: "x", ageHours: 0.1 },
        { store: "f.myshopify.com", status: "needs_reauth", ordersSyncedAt: "x", ageHours: 30 },
        { store: "g.myshopify.com", status: "active", ordersSyncedAt: "x", ageHours: STALE_HOURS + 0.5 },
        { store: "h.myshopify.com", status: "active", ordersSyncedAt: null, ageHours: null },
      ],
    );
    expect(p).toEqual([
      "b.myshopify.com: sync failed (orders: Shopify refused)",
      "c.myshopify.com: synced, but Not refreshed: sessions: throttled",
      "d.myshopify.com: Munim build failed: IndexError: 1",
      "e.myshopify.com: Munim refresh unknown",
      "f.myshopify.com: Shopify access lapsed; the merchant must reconnect",
      `g.myshopify.com: orders last synced ${STALE_HOURS + 0.5} h ago (over ${STALE_HOURS} h)`,
      "h.myshopify.com: orders never synced",
    ]);
    expect(problemsOf([{ store: "a", sync: "succeeded", munim: "refreshed" }], [{ store: "a", status: "active", ordersSyncedAt: "x", ageHours: 1 }])).toEqual([]);
  });

  it("a Munim build that fails after a good sync is a problem, named by store, never by tenant id", async () => {
    await connect("t_mbfail", "UTC");
    munimBuild = "failed";
    const s = syncScheduler({ ...deps(), munim: { boards: { t_mbfail: "https://munim.example" } } }, quiet);
    s.trigger(new Date());
    const last = await wait(s);
    expect(last.stores).toContainEqual({ store: "t_mbfail.myshopify.com", sync: "succeeded", munim: "failed", munimError: "Munim build failed: IndexError: 1" });
    expect(last.problems).toContain("t_mbfail.myshopify.com: Munim build failed: IndexError: 1");
    // freshly synced: its orders are not stale
    const f = last.freshness!.find((x) => x.store === "t_mbfail.myshopify.com")!;
    expect(f.ageHours).toBeLessThan(1);
    expect(last.problems!.some((x) => x.startsWith("t_mbfail.myshopify.com: orders"))).toBe(false);
  });

  it("a sync that could not refresh a later stream is a problem too (the visits outage)", async () => {
    await connect("t_partial", "UTC");
    failStream = "products";
    const s = syncScheduler(deps(), quiet);
    s.trigger(new Date());
    const last = await wait(s);
    const o = last.stores!.find((x) => x.store === "t_partial.myshopify.com")!;
    expect(o.sync).toBe("succeeded");
    expect(o.syncError).toContain("products");
    expect(last.problems!.some((x) => x.startsWith("t_partial.myshopify.com: synced, but"))).toBe(true);
  });
});


describe("job runs and catch-up on wake (25-Nov)", () => {
  const wait = async (s: ReturnType<typeof syncScheduler>) => {
    while (s.status().running) await new Promise((r) => setTimeout(r, 10));
    return s.status().last!;
  };
  it("records a clock pass with its trigger, stores and status", async () => {
    await handle.db.delete(jobRuns);
    await connect("t_job1", "UTC");
    const s = syncScheduler(deps(), quiet);
    s.trigger(new Date(), undefined, "clock");
    await wait(s);
    const rows = await handle.db.select().from(jobRuns);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "sync_pass", trigger: "clock" });
    expect(["ok", "problems"]).toContain(rows[0]!.status);
    expect(rows[0]!.finishedAt).toBeTruthy();
    expect(JSON.stringify(rows[0]!.detail)).toContain("t_job1.myshopify.com");
  });

  it("a wake catch-up runs at most once per window, and leaves no row when nothing was due", async () => {
    await handle.db.delete(jobRuns);
    const s = syncScheduler(deps(), quiet);
    const now = new Date();
    expect(s.onActivity(now)).toBe(true);
    await wait(s);
    expect(s.onActivity(new Date(now.getTime() + 60_000))).toBe(false); // inside the 15 min window
    // Everything was just synced by the earlier passes: the second wake finds nothing due.
    expect(s.onActivity(new Date(now.getTime() + 16 * 60_000))).toBe(true);
    await wait(s);
    const wakes = (await handle.db.select().from(jobRuns)).filter((r) => r.trigger === "wake");
    expect(wakes.every((r) => (r.synced ?? 0) > 0 || (r.live ?? 0) > 0 || r.error)).toBe(true);
  });

  it("keeps the machine awake while a pass runs, and stops after", async () => {
    await connect("t_awake", "UTC");
    let pokes = 0;
    let release!: () => void;
    gate = new Promise((r) => (release = r));
    const s = syncScheduler(deps(), { ...quiet, keepAwake: async () => void (pokes += 1), keepAwakeMs: 10 });
    s.trigger(new Date(), undefined, "clock");
    while (running === 0) await new Promise((r) => setTimeout(r, 10)); // the pull is waiting on the gate
    await new Promise((r) => setTimeout(r, 80));
    expect(pokes).toBeGreaterThan(1);
    release();
    await wait(s);
    const after = pokes;
    await new Promise((r) => setTimeout(r, 40));
    expect(pokes).toBe(after);
  });
});
