/**
 * Tests for the DB-claimed refresh scheduler (G3) and its worker/route
 * wiring (G2's board_generation completion hook, the shared-secret schedule
 * tick endpoint).
 *
 * Uses the same real-Postgres + InMemoryPayloadStore setup as
 * materializations.test.ts. runDueWindows iterates the REAL BOARD_CATALOG
 * (not a test-only catalog), so every test that drives it uses a synthetic
 * far-future `now` and a unique dataVersion — that keeps each test's
 * refresh_window/board_generation rows on their own (board, cadence,
 * window_key) / (board, dataVersion, window_key) keys, so it cannot collide
 * with a real scheduler tick (present or past) touching the same board on
 * the shared dev database.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "@workspace/db";
import {
  claimWindow,
  satisfyWindow,
  getRefreshWindow,
  runDueWindows,
  cadenceFor,
  windowKeyFor,
  nextDueAt,
  beginGeneration,
  getGeneration,
  getLatestCompleteGeneration,
  publishSnapshot,
  sha256Hex,
  BOARD_CATALOG,
  buildCanonicalKey,
  InMemoryPayloadStore,
  scheduleTickRouter,
  istDateKey,
  istHourWindowKey,
  currentIstHour,
  allConsumers,
} from "./index.js";
import { setPayloadStore, runJobForKey } from "./worker.js";
import { setReadThroughPayloadStore } from "./read-through.js";
import { clearDataVersionCache } from "./data-version.js";
import { digestScheduleTickRouter } from "../digest/index.js";

const TEST_PREFIX = `test-sched-${Date.now()}`;

async function cleanup() {
  await pool.query(`DELETE FROM refresh_window WHERE claimed_by LIKE $1`, [`%${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM refresh_window WHERE board_slug = $1`, [`${TEST_PREFIX}:idem`]);
  await pool.query(`DELETE FROM refresh_window WHERE window_key LIKE '2099-%'`);
  // F3's 'version' windows are keyed by dataVersion (not a date), so they
  // need their own pattern.
  await pool.query(`DELETE FROM refresh_window WHERE window_key LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM board_generation WHERE data_version LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM materialization_job WHERE data_version LIKE $1`, [`${TEST_PREFIX}%`]);
  await pool.query(`DELETE FROM materialization_snapshot WHERE data_version LIKE $1`, [`${TEST_PREFIX}%`]);
}

beforeAll(async () => {
  const { ensureMaterializationSchema } = await import("./schema.js");
  await ensureMaterializationSchema();
});

afterEach(async () => {
  await cleanup();
  clearDataVersionCache();
  delete process.env.SCHEDULE_TICK_TOKEN;
});

afterAll(async () => {
  await cleanup();
});

// ── 1. claimWindow idempotency ────────────────────────────────────────────────

describe("claimWindow", () => {
  it("exactly one of two concurrent claims for the same window wins", async () => {
    const boardSlug = `${TEST_PREFIX}:idem`;
    const [a, b] = await Promise.all([
      claimWindow(boardSlug, "daily", "2099-06-01", `${TEST_PREFIX}-a`),
      claimWindow(boardSlug, "daily", "2099-06-01", `${TEST_PREFIX}-b`),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);

    // A third claim on the same window also loses — the row already exists.
    const c = await claimWindow(boardSlug, "daily", "2099-06-01", `${TEST_PREFIX}-c`);
    expect(c).toBe(false);
  });

  it("satisfyWindow only satisfies once", async () => {
    const boardSlug = `${TEST_PREFIX}:idem-satisfy`;
    expect(await claimWindow(boardSlug, "daily", "2099-06-02", TEST_PREFIX)).toBe(true);
    expect(await satisfyWindow(boardSlug, "daily", "2099-06-02", "unchanged")).toBe(true);
    // Second satisfy is a no-op — the outcome from the first winner stands.
    expect(await satisfyWindow(boardSlug, "daily", "2099-06-02", "failed")).toBe(false);
    const row = await getRefreshWindow(boardSlug, "daily", "2099-06-02");
    expect(row?.outcome).toBe("unchanged");
  });
});

// ── 2. runDueWindows: dataVersion unchanged → 'unchanged', zero compute ──────

describe("runDueWindows — unchanged dataVersion", () => {
  it("satisfies the window without enqueueing any jobs when a complete generation already exists at this dataVersion", async () => {
    const dataVersion = `${TEST_PREFIX}-unchanged-v1`;
    const now = new Date("2099-01-01T10:00:00+05:30"); // IST, well past the 06:00 daily gate

    // Seed an already-complete generation for this board at this exact
    // dataVersion (a different window than the one this test will claim —
    // getLatestCompleteGeneration matches on board+status, not window_key).
    await pool.query(
      `INSERT INTO board_generation (board_slug, data_version, window_key, cadence, required_keys, status, completed_at)
       VALUES ('product-catalogue', $1, 'seed-window', 'daily', '[]'::jsonb, 'complete', NOW())`,
      [dataVersion],
    );
    // Pulse consumers share keys with boards (pulse:product requires
    // product/top-sellers, one of product-catalogue's own default keys) —
    // seed them complete too, or their 'building' path would enqueue jobs
    // the zero-jobs assertion below counts.
    for (const consumer of allConsumers().filter((c) => c.kind === "pulse")) {
      await pool.query(
        `INSERT INTO board_generation (board_slug, data_version, window_key, cadence, required_keys, status, completed_at)
         VALUES ($1, $2, 'seed-window', $3, '[]'::jsonb, 'complete', NOW())`,
        [consumer.slug, dataVersion, consumer.cadence],
      );
    }

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("unchanged path must not fetch board content");
    }) as typeof fetch;

    try {
      const results = await runDueWindows({ now, trigger: "manual" });
      const mine = results.find((r) => r.boardSlug === "product-catalogue");
      expect(mine).toMatchObject({ due: true, claimed: true, outcome: "unchanged" });

      const windowKey = windowKeyFor("daily", now);
      const win = await getRefreshWindow("product-catalogue", "daily", windowKey);
      expect(win?.outcome).toBe("unchanged");
      expect(win?.satisfiedAt).not.toBeNull();

      // runDueWindows evaluates every BOARD_CATALOG board in one call, and
      // this stub hands every board the same dataVersion — so scope the
      // "zero jobs enqueued" check to product-catalogue's own canonical
      // keys, not the whole dataVersion (the other boards, which have no
      // pre-seeded complete generation, legitimately do enqueue their own).
      const productCatalogueKeys = (BOARD_CATALOG["product-catalogue"] ?? []).map((ep) =>
        buildCanonicalKey(ep.path, ep.query),
      );
      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM materialization_job
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [dataVersion, productCatalogueKeys],
      );
      expect(Number(rows[0]!.count)).toBe(0);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── 3. runDueWindows: no generation → building → complete → window refreshed ─

describe("runDueWindows — begins and completes a generation", () => {
  it("begins a 'building' generation with the board's default keys, and completes it (and the window) once every key publishes", async () => {
    const dataVersion = `${TEST_PREFIX}-building-v1`;
    const now = new Date("2099-02-01T10:00:00+05:30");
    const store = new InMemoryPayloadStore();
    setPayloadStore(store);
    setReadThroughPayloadStore(store);

    const defaultEndpoints = BOARD_CATALOG["product-catalogue"] ?? [];
    const requiredKeys = defaultEndpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));
    expect(requiredKeys.length).toBeGreaterThan(0);

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/data/v3/product/")) {
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const results = await runDueWindows({ now, trigger: "manual" });
      const mine = results.find((r) => r.boardSlug === "product-catalogue");
      expect(mine).toMatchObject({ due: true, claimed: true, outcome: "building" });

      const windowKey = windowKeyFor("daily", now);
      const generation = await getGeneration("product-catalogue", dataVersion, windowKey);
      expect(generation).not.toBeNull();
      expect(generation!.status).toBe("building");
      expect(generation!.requiredKeys.sort()).toEqual(requiredKeys.sort());

      // Every required key was enqueued at DAILY_BATCH priority (5).
      const { rows: jobRows } = await pool.query<{ priority: number }>(
        `SELECT priority FROM materialization_job
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [dataVersion, requiredKeys],
      );
      expect(jobRows).toHaveLength(requiredKeys.length);
      for (const row of jobRows) expect(row.priority).toBe(5);

      // Drive every required key's job to completion, exactly as a real
      // worker would. Each publish runs worker.ts's onSnapshotPublished hook;
      // the generation should flip to 'complete' (and the window to
      // 'refreshed') as soon as the LAST one lands.
      for (const key of requiredKeys) {
        const ran = await runJobForKey(key, dataVersion);
        expect(ran).toBe(true);
      }

      const completedGeneration = await getGeneration("product-catalogue", dataVersion, windowKey);
      expect(completedGeneration?.status).toBe("complete");
      expect(completedGeneration?.completedAt).not.toBeNull();

      const win = await getRefreshWindow("product-catalogue", "daily", windowKey);
      expect(win?.outcome).toBe("refreshed");
      expect(win?.satisfiedAt).not.toBeNull();

      const latest = await getLatestCompleteGeneration("product-catalogue");
      expect(latest?.dataVersion).toBe(dataVersion);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── 4. Terminal failure on a required key fails the generation + window ─────

describe("runDueWindows — terminal job failure fails the generation", () => {
  it("marks the generation 'failed' and the window 'failed' when a required key's job exhausts its retries", async () => {
    const dataVersion = `${TEST_PREFIX}-failure-v1`;
    const now = new Date("2099-03-01T10:00:00+05:30");
    const store = new InMemoryPayloadStore();
    setPayloadStore(store);
    setReadThroughPayloadStore(store);

    const failingCanonicalKey = buildCanonicalKey("product/exceptions", "");

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/data/v3/product/exceptions")) {
        return new Response("boom", { status: 500 });
      }
      if (url.includes("/data/v3/product/")) {
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const results = await runDueWindows({ now, trigger: "manual" });
      const mine = results.find((r) => r.boardSlug === "product-catalogue");
      expect(mine).toMatchObject({ due: true, claimed: true, outcome: "building" });
      const windowKey = windowKeyFor("daily", now);

      // Force this ONE key's job to its last-attempt boundary so the next
      // real failure (a genuine 500 from the stub above, run through the
      // real worker code path) is terminal — without waiting out four real
      // exponential-backoff cycles (30s/60s/120s/240s) in a unit test.
      await pool.query(
        `UPDATE materialization_job SET attempts = 4 WHERE canonical_key = $1 AND data_version = $2`,
        [failingCanonicalKey, dataVersion],
      );

      const ran = await runJobForKey(failingCanonicalKey, dataVersion);
      expect(ran).toBe(true);

      const { rows: jobRows } = await pool.query<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM materialization_job WHERE canonical_key = $1 AND data_version = $2`,
        [failingCanonicalKey, dataVersion],
      );
      expect(jobRows[0]).toMatchObject({ status: "failed", attempts: 5 });

      const generation = await getGeneration("product-catalogue", dataVersion, windowKey);
      expect(generation?.status).toBe("failed");
      expect(generation?.lastError).toBeTruthy();

      const win = await getRefreshWindow("product-catalogue", "daily", windowKey);
      expect(win?.outcome).toBe("failed");
      expect(win?.satisfiedAt).not.toBeNull();
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── F1. A claimed window whose refresh throws is released for retry ────────

describe("runDueWindows — F1 releases a claim when refresh throws", () => {
  it("releases a freshly claimed window when refreshBoardWindow throws, so a later tick can reclaim and succeed", async () => {
    const boardSlug = "product-catalogue";
    const cadence = "daily";
    const now = new Date("2099-07-01T10:00:00+05:30");
    const windowKey = windowKeyFor("daily", now);

    // Every fetchDataVersion call fails in this phase — including any
    // upstream lookup and product-catalogue's own forced
    // fetchDataVersion(true) inside refreshBoardWindow, which is what we
    // are exercising. Nothing must succeed first: fetchDataVersion falls
    // back to a stale cached value on failure when one exists, which would
    // silently defeat this test.
    clearDataVersionCache();
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const firstResults = await runDueWindows({ now, trigger: "manual" });
      const firstMine = firstResults.find((r) => r.boardSlug === boardSlug && r.cadence === "daily");
      expect(firstMine).toMatchObject({ claimed: true, outcome: null });

      // Released, not just left unsatisfied: the row must be GONE so a
      // later claimWindow can win it again — that is the whole point of F1.
      expect(await getRefreshWindow(boardSlug, cadence, windowKey)).toBeNull();
    } finally {
      global.fetch = originalFetch;
    }

    // Second tick, same moment: everything succeeds now — reclaim and
    // proceed normally instead of staying stuck for the rest of the day.
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion: `${TEST_PREFIX}-f1-recovered`,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const secondResults = await runDueWindows({ now, trigger: "manual" });
      const secondMine = secondResults.find((r) => r.boardSlug === boardSlug && r.cadence === "daily");
      expect(secondMine?.claimed).toBe(true);
      expect(secondMine?.outcome).not.toBeNull();

      const win = await getRefreshWindow(boardSlug, cadence, windowKey);
      expect(win).not.toBeNull();
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── F2. Reconciling a stuck 'building' generation ───────────────────────────

describe("runDueWindows — F2 reconciles a stuck 'building' generation", () => {
  it("completes a generation begun by someone else's claim once its snapshots exist, and satisfies the window 'refreshed'", async () => {
    const boardSlug = "product-catalogue";
    const cadence = "daily";
    const windowKey = "2099-08-01";
    const dataVersion = `${TEST_PREFIX}-f2-pc`;
    const otherDataVersion = `${TEST_PREFIX}-f2-other`;

    const defaultEndpoints = BOARD_CATALOG[boardSlug] ?? [];
    const requiredKeys = defaultEndpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));

    // Simulate: another process claimed this window and began a generation,
    // then died (or its completion hook never ran) before publishing
    // anything or completing the generation.
    expect(await claimWindow(boardSlug, cadence, windowKey, "other-process")).toBe(true);
    const generation = await beginGeneration({ boardSlug, dataVersion, windowKey, cadence, requiredKeys });
    expect(generation.status).toBe("building");

    // Publish every required key's snapshot directly — WITHOUT the worker's
    // onSnapshotPublished hook — so nothing has told the generation it is done.
    for (const key of requiredKeys) {
      const payload = Buffer.from(`{"key":"${key}"}`);
      await publishSnapshot({
        canonicalKey: key,
        dataVersion,
        businessDate: "2026-08-08",
        contentType: "application/json",
        objectPath: `/test/${TEST_PREFIX}/${encodeURIComponent(key)}.json`,
        contentHash: sha256Hex(payload),
        byteSize: payload.length,
        computedAt: new Date(),
      });
    }

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion: otherDataVersion,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const now = new Date("2099-08-01T10:00:00+05:30");
      const results = await runDueWindows({ now, trigger: "manual" });
      const mine = results.find((r) => r.boardSlug === boardSlug && r.cadence === "daily");
      expect(mine).toMatchObject({ claimed: false, outcome: "refreshed" });

      const completed = await getGeneration(boardSlug, dataVersion, windowKey);
      expect(completed?.status).toBe("complete");
      expect(completed?.completedAt).not.toBeNull();

      const win = await getRefreshWindow(boardSlug, cadence, windowKey);
      expect(win?.outcome).toBe("refreshed");
      expect(win?.satisfiedAt).not.toBeNull();
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── F3. Data-arrival trigger opens a 'version' window early ────────────────

describe("runDueWindows — F3 data-arrival trigger", () => {
  it("opens a 'version' window and begins a generation before the calendar due-gate, and does not duplicate on a second tick", async () => {
    const boardSlug = "product-catalogue";
    const dataVersion = `${TEST_PREFIX}-f3-v1`;
    const now = new Date("2099-09-01T03:00:00+05:30"); // before the 06:00 IST daily gate

    const defaultEndpoints = BOARD_CATALOG[boardSlug] ?? [];
    const requiredKeys = defaultEndpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const firstResults = await runDueWindows({ now, trigger: "manual" });

      // The calendar cadence did NOT fire — it is 03:00 IST, before the
      // 06:00 due gate — but the version lane did.
      const calendarMine = firstResults.find((r) => r.boardSlug === boardSlug && r.cadence === "daily");
      expect(calendarMine?.due).toBe(false);

      const versionMine = firstResults.find((r) => r.boardSlug === boardSlug && r.cadence === "version");
      expect(versionMine).toMatchObject({ claimed: true, outcome: "building", windowKey: dataVersion });

      const generation = await getGeneration(boardSlug, dataVersion, dataVersion);
      expect(generation?.status).toBe("building");
      expect(generation?.requiredKeys.sort()).toEqual(requiredKeys.sort());

      const { rows: jobRows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM materialization_job
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [dataVersion, requiredKeys],
      );
      expect(Number(jobRows[0]!.count)).toBe(requiredKeys.length);

      // Second tick, same moment: must not duplicate. checkVersionArrival
      // short-circuits because a building generation already exists at this
      // exact dataVersion — no second 'version' entry for this board.
      const secondResults = await runDueWindows({ now, trigger: "manual" });
      const secondVersionMine = secondResults.find((r) => r.boardSlug === boardSlug && r.cadence === "version");
      expect(secondVersionMine).toBeUndefined();

      const { rows: jobRowsAfter } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM materialization_job
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [dataVersion, requiredKeys],
      );
      expect(Number(jobRowsAfter[0]!.count)).toBe(requiredKeys.length); // unchanged — no duplicate enqueue
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── 5. POST /api/v3/schedule/tick auth ───────────────────────────────────────

describe("scheduleTickRouter", () => {
  function makeApp() {
    const app = express();
    app.use(express.json());
    app.use("/", scheduleTickRouter);
    return app;
  }

  it("rejects without a token", async () => {
    delete process.env.SCHEDULE_TICK_TOKEN;
    const res = await request(makeApp()).post("/").set("X-Schedule-Token", "anything");
    expect(res.status).toBe(401);
  });

  it("rejects a mismatched token", async () => {
    process.env.SCHEDULE_TICK_TOKEN = "correct-token";
    const res = await request(makeApp()).post("/").set("X-Schedule-Token", "wrong-token");
    expect(res.status).toBe(401);
  });

  it("accepts the correct token", async () => {
    process.env.SCHEDULE_TICK_TOKEN = "correct-token";
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion: `${TEST_PREFIX}-tick`,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const res = await request(makeApp()).post("/").set("X-Schedule-Token", "correct-token");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.boards)).toBe(true);
      expect(res.body.boards.some((b: { boardSlug: string }) => b.boardSlug === "product-catalogue")).toBe(true);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ── 5b. POST /api/v3/schedule/tick/digest auth ────────────────────────────────
//
// Auth-shape only, deliberately. Unlike the board tick above (idempotent,
// unique synthetic window keys), a valid-token call to this route enumerates
// and enqueues a fresh refresh for EVERY real pulse card in whatever database
// this suite runs against — see [[munim-tests-hit-live-db]]. The 200 path is
// meant to be exercised manually/deliberately (a single curl against a real
// deployment), not as a routine assertion in an automated sweep.

describe("digestScheduleTickRouter", () => {
  function makeApp() {
    const app = express();
    app.use(express.json());
    app.use("/", digestScheduleTickRouter);
    return app;
  }

  it("rejects without a token", async () => {
    delete process.env.SCHEDULE_TICK_TOKEN;
    const res = await request(makeApp()).post("/").set("X-Schedule-Token", "anything");
    expect(res.status).toBe(401);
  });

  it("rejects a mismatched token", async () => {
    process.env.SCHEDULE_TICK_TOKEN = "correct-token";
    const res = await request(makeApp()).post("/").set("X-Schedule-Token", "wrong-token");
    expect(res.status).toBe(401);
  });
});

// ── 6. IST calendar math ──────────────────────────────────────────────────────

describe("IST window key computation", () => {
  it("daily window key is the IST calendar date, independent of the UTC date on either side of midnight", () => {
    // 2026-08-23T20:00:00Z is 2026-08-24T01:30 IST — already the next day.
    expect(istDateKey(new Date("2026-08-23T20:00:00Z"))).toBe("2026-08-24");
    // 2026-08-23T17:00:00Z is 2026-08-23T22:30 IST — still the same day.
    expect(istDateKey(new Date("2026-08-23T17:00:00Z"))).toBe("2026-08-23");
  });

  it("hourly window key rolls at the IST hour boundary", () => {
    expect(istHourWindowKey(new Date("2026-08-23T14:29:59+05:30"))).toBe("2026-08-23T14");
    expect(istHourWindowKey(new Date("2026-08-23T14:30:00+05:30"))).toBe("2026-08-23T14");
    expect(istHourWindowKey(new Date("2026-08-23T15:00:00+05:30"))).toBe("2026-08-23T15");
  });

  it("daily cadence is due at/after 06:00 IST and not due before it", async () => {
    // Synthetic future date (like the rest of this file's runDueWindows
    // tests) — this actually claims a refresh_window row, so it must not
    // land on a real calendar date a genuine scheduler tick could also use.
    const before = new Date("2099-05-01T05:59:00+05:30");
    const atGate = new Date("2099-05-01T06:00:00+05:30");
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion: `${TEST_PREFIX}-gate`,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const beforeResults = await runDueWindows({ now: before, trigger: "manual" });
      const atResults = await runDueWindows({ now: atGate, trigger: "manual" });
      const beforeMine = beforeResults.find((r) => r.boardSlug === "product-catalogue");
      const atMine = atResults.find((r) => r.boardSlug === "product-catalogue");
      expect(beforeMine?.due).toBe(false);
      expect(beforeMine?.claimed).toBe(false);
      expect(atMine?.due).toBe(true);
      expect(atMine?.claimed).toBe(true);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("nextDueAt for daily cadence is the next 06:00 IST boundary", () => {
    const before = new Date("2026-08-23T05:00:00+05:30");
    expect(nextDueAt("daily", before).toISOString()).toBe(
      new Date("2026-08-23T06:00:00+05:30").toISOString(),
    );
    const after = new Date("2026-08-23T07:00:00+05:30");
    expect(nextDueAt("daily", after).toISOString()).toBe(
      new Date("2026-08-24T06:00:00+05:30").toISOString(),
    );
  });

  it("nextDueAt for hourly cadence is the next IST hour boundary", () => {
    expect(nextDueAt("hourly", new Date("2026-08-23T14:15:00+05:30")).toISOString()).toBe(
      new Date("2026-08-23T15:00:00+05:30").toISOString(),
    );
  });

  it("currentIstHour clamps to [10, 21]", () => {
    expect(currentIstHour(new Date("2026-08-23T03:00:00+05:30"))).toBe(10);
    expect(currentIstHour(new Date("2026-08-23T23:00:00+05:30"))).toBe(21);
    expect(currentIstHour(new Date("2026-08-23T14:00:00+05:30"))).toBe(14);
  });

  it("the hourly board's compute range is clamped to 10:00-21:00 IST — outside it, the window is satisfied 'unchanged' with zero compute", async () => {
    // 2 AM IST — outside the compute range. This branch runs before
    // fetchDataVersion is ever called, so it needs no fetch stub.
    const now = new Date("2099-04-01T02:00:00+05:30");
    const results = await runDueWindows({ now, trigger: "manual" });
    const hourly = results.find((r) => r.boardSlug === "sales-hourly");
    expect(hourly).toMatchObject({ due: true, claimed: true, outcome: "unchanged" });
    const windowKey = windowKeyFor("hourly", now);
    const win = await getRefreshWindow("sales-hourly", "hourly", windowKey);
    expect(win?.outcome).toBe("unchanged");
  });
});

describe("cadenceFor", () => {
  it("sales-hourly is hourly; every other catalog board is daily", () => {
    expect(cadenceFor("sales-hourly")).toBe("hourly");
    for (const slug of Object.keys(BOARD_CATALOG)) {
      if (slug === "sales-hourly") continue;
      expect(cadenceFor(slug)).toBe("daily");
    }
  });
});
