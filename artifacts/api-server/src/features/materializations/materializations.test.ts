/**
 * Focused tests for the materialization foundation.
 *
 * Uses InMemoryPayloadStore for object-storage isolation.
 * Uses a real Postgres connection (pool from @workspace/db).
 *
 * Test coverage:
 *   1. Canonical key stability — same path+query always produces same key.
 *   2. One compute under concurrent identical cold reads (coalescing).
 *   3. Last-good stale behavior: failed new-version compute does NOT replace snapshot.
 *   4. Atomic publication: publishSnapshot is idempotent under concurrent calls.
 *   5. Expired-lease recovery: recoverExpiredLeases resets running jobs.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { pool } from "@workspace/db";
import {
  buildCanonicalKey,
  getBoardWarmEndpoints,
  getSnapshot,
  getLatestSnapshot,
  publishSnapshot,
  publishSnapshotForLease,
  enqueueJob,
  enqueueJobIfSnapshotMissing,
  getFailedCooldown,
  hasActiveJob,
  claimJobByKey,
  succeedJob,
  failJob,
  recoverExpiredLeases,
  getSnapshotStatus,
  BOARD_CATALOG,
} from "./index.js";
import { InMemoryPayloadStore, sha256Hex } from "./index.js";
import { setReadThroughPayloadStore } from "./read-through.js";
import { readThrough, readDataServiceJson, MaterializationCooldownError } from "./read-through.js";
import { clearDataVersionCache } from "./data-version.js";
import { setPayloadStore, runJobForKey } from "./worker.js";

// ── Test DB setup ─────────────────────────────────────────────────────────────

const TEST_PREFIX = `test-mat-${Date.now()}`;

async function cleanup() {
  await pool.query(
    `DELETE FROM materialization_snapshot WHERE canonical_key LIKE $1`,
    [`%${TEST_PREFIX}%`],
  );
  await pool.query(
    `DELETE FROM materialization_job WHERE canonical_key LIKE $1`,
    [`%${TEST_PREFIX}%`],
  );
}

beforeAll(async () => {
  // Ensure tables exist (idempotent)
  const { ensureMaterializationSchema } = await import("./schema.js");
  await ensureMaterializationSchema();
});

afterEach(async () => {
  await cleanup();
  clearDataVersionCache();
});

afterAll(async () => {
  await cleanup();
});

// ── 1. Canonical key stability ────────────────────────────────────────────────

describe("buildCanonicalKey", () => {
  it("produces the same key for identical path + query", () => {
    const k1 = buildCanonicalKey("trading/day", "grain=network");
    const k2 = buildCanonicalKey("trading/day", "grain=network");
    expect(k1).toBe(k2);
    expect(k1).toBe("v3:trading/day?grain=network");
  });

  it("produces a no-query key when query is empty", () => {
    expect(buildCanonicalKey("meta", "")).toBe("v3:meta");
  });

  it("different paths produce different keys", () => {
    const k1 = buildCanonicalKey("trading/day", "grain=network");
    const k2 = buildCanonicalKey("trading/hour", "grain=network");
    expect(k1).not.toBe(k2);
  });

  it("different queries produce different keys", () => {
    const k1 = buildCanonicalKey("trading/day", "grain=network");
    const k2 = buildCanonicalKey("trading/day", "grain=store");
    expect(k1).not.toBe(k2);
  });
});

describe("single-filter startup warming", () => {
  const stores = [
    { storeId: "S01", storeType: "physical" },
    { storeId: "WEB", storeType: "online" },
  ];

  it("warms every store value for the sales product-status filter", () => {
    const keys = getBoardWarmEndpoints("sales-hourly", stores).map((endpoint) =>
      buildCanonicalKey(endpoint.path, endpoint.query),
    );
    expect(keys).toContain("v3:products/status?nowHour=16&store_id=S01");
    expect(keys).toContain("v3:products/status?nowHour=16&store_id=WEB");
  });

  it("warms every Sales Deep Dive request, including date-window customer segments", () => {
    const keys = getBoardWarmEndpoints("network-pulse", stores, "2026-08-08").map(
      (endpoint) => buildCanonicalKey(endpoint.path, endpoint.query),
    );
    expect(keys).toEqual(
      expect.arrayContaining([
        "v3:trading/day?grain=store",
        "v3:forecast/network?horizon=forward",
        "v3:sales/categories?days=65",
        // Best & worst products tile: products/top was swapped for the movers
        // default combo in 17b52a8d.
        "v3:products/movers?channel=all&rankDays=30&limit=8",
        "v3:customers/segments?from=2026-08-08&to=2026-08-08",
        "v3:customers/segments?from=2026-08-02&to=2026-08-08",
        "v3:customers/segments?from=2026-07-10&to=2026-08-08",
        "v3:customers/segments?from=2026-08-01&to=2026-08-08",
        "v3:customers/segments?from=2026-07-01&to=2026-07-31",
      ]),
    );
  });

  it("warms physical-store and window values for inventory filters", () => {
    const keys = getBoardWarmEndpoints("inventory-aging", stores).map((endpoint) =>
      buildCanonicalKey(endpoint.path, endpoint.query),
    );
    expect(keys).toContain("v3:inventory/cover?store_id=S01");
    expect(keys).toContain("v3:inventory/dead-stock?store_id=S01");
    expect(keys).not.toContain("v3:inventory/cover?store_id=WEB");
    expect(keys).toContain("v3:inventory/index?salesWindow=15");
    expect(keys).toContain("v3:inventory/index?salesWindow=30");
    expect(keys).toContain("v3:inventory/stockouts?section=out");
    expect(keys).toContain("v3:inventory/stockouts?section=thin");
  });

  it("does not duplicate product filter panes already embedded in one payload", () => {
    expect(getBoardWarmEndpoints("product-catalogue", stores)).toEqual(
      expect.arrayContaining([
        { path: "product/catalog", query: "" },
        { path: "product/top-sellers", query: "" },
        { path: "product/attributes", query: "" },
      ]),
    );
    expect(getBoardWarmEndpoints("product-catalogue", stores)).toHaveLength(
      BOARD_CATALOG["product-catalogue"]!.length,
    );
  });
});

// ── 2. Atomic publication (publishSnapshot idempotency) ───────────────────────

describe("publishSnapshot", () => {
  it("returns the row on first publish and null on duplicate", async () => {
    const canonicalKey = `${TEST_PREFIX}:pub-test`;
    const dataVersion = "v-abc";

    const result1 = await publishSnapshot({
      canonicalKey,
      dataVersion,
      businessDate: "2026-08-01",
      contentType: "application/json",
      objectPath: "/bucket/test/payload.json",
      contentHash: sha256Hex(Buffer.from("{}")),
      byteSize: 2,
      computedAt: new Date(),
    });
    expect(result1).not.toBeNull();
    expect(result1!.canonicalKey).toBe(canonicalKey);
    expect(result1!.dataVersion).toBe(dataVersion);

    // Second publish with same key+version must return null (DO NOTHING)
    const result2 = await publishSnapshot({
      canonicalKey,
      dataVersion,
      businessDate: null,
      contentType: "application/json",
      objectPath: "/bucket/test/payload2.json",
      contentHash: sha256Hex(Buffer.from('{"x":1}')),
      byteSize: 7,
      computedAt: new Date(),
    });
    expect(result2).toBeNull();

    // The original snapshot is unchanged
    const snap = await getSnapshot(canonicalKey, dataVersion);
    expect(snap).not.toBeNull();
    expect(Number(snap!.byteSize)).toBe(2); // still the first (pg returns bigint as string)
  });
});

// ── 3. Stale behavior: failed new-version compute doesn't replace last good ───

describe("stale snapshot behavior", () => {
  it("last-good snapshot survives a failed new-version compute", async () => {
    const canonicalKey = `${TEST_PREFIX}:stale-test`;
    const goodVersion = "v-good";
    const badVersion = "v-bad";

    // Publish a good snapshot
    await publishSnapshot({
      canonicalKey,
      dataVersion: goodVersion,
      businessDate: "2026-08-01",
      contentType: "application/json",
      objectPath: "/bucket/test/good.json",
      contentHash: sha256Hex(Buffer.from('{"ok":true}')),
      byteSize: 10,
      computedAt: new Date(),
    });

    // Enqueue a job for the new version, claim it, and fail it
    const jobId = await enqueueJob({
      kind: "v3-endpoint",
      canonicalKey,
      dataVersion: badVersion,
      descriptor: { path: "trading/day", query: "grain=network" },
    });
    const job = await claimJobByKey(canonicalKey, badVersion, {
      workerId: "test-worker",
    });
    expect(job).not.toBeNull();
    await failJob(job!, "Simulated compute failure");

    // The good snapshot is still there
    const good = await getSnapshot(canonicalKey, goodVersion);
    expect(good).not.toBeNull();
    expect(Number(good!.byteSize)).toBe(10); // pg returns bigint as string

    // No snapshot for the bad version was published
    const bad = await getSnapshot(canonicalKey, badVersion);
    expect(bad).toBeNull();

    // Latest snapshot is still the good one
    const latest = await getLatestSnapshot(canonicalKey);
    expect(latest).not.toBeNull();
    expect(latest!.dataVersion).toBe(goodVersion);
  });
});

// ── 4. Expired-lease recovery ─────────────────────────────────────────────────

describe("recoverExpiredLeases", () => {
  it("resets running jobs with expired leases to queued", async () => {
    const canonicalKey = `${TEST_PREFIX}:lease-test`;
    const dataVersion = "v-lease";

    // Insert a running job with an expired lease directly
    await pool.query(
      `INSERT INTO materialization_job
         (kind, canonical_key, data_version, descriptor, status, attempts,
          lease_owner, lease_expires_at, started_at)
       VALUES ('v3-endpoint', $1, $2, '{}', 'running', 1,
               'dead-worker', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 hours')`,
      [canonicalKey, dataVersion],
    );

    const recovered = await recoverExpiredLeases();
    expect(recovered).toBeGreaterThanOrEqual(1);

    // The job should now be queued and claimable
    const active = await hasActiveJob(canonicalKey, dataVersion);
    expect(active).toBe(true);

    const job = await claimJobByKey(canonicalKey, dataVersion, {
      workerId: "test-worker-recovery",
    });
    expect(job).not.toBeNull();
    expect(job!.canonicalKey).toBe(canonicalKey);
    await succeedJob(job!);
  });

  it("fences a late worker after a newer lease generation reclaims the job", async () => {
    const canonicalKey = `${TEST_PREFIX}:lease-fence`;
    const dataVersion = "v-lease-fence";
    await enqueueJob({
      kind: "v3-endpoint",
      canonicalKey,
      dataVersion,
      descriptor: {},
    });
    const oldClaim = await claimJobByKey(canonicalKey, dataVersion, {
      workerId: "old-worker",
    });
    expect(oldClaim).not.toBeNull();

    await pool.query(
      `UPDATE materialization_job
       SET lease_expires_at = NOW() - INTERVAL '1 second'
       WHERE id = $1`,
      [oldClaim!.id],
    );
    const { rows: generations } = await pool.query<{ attempts: number }>(
      `UPDATE materialization_job
       SET lease_owner = 'new-worker',
           lease_expires_at = NOW() + INTERVAL '10 minutes',
           attempts = attempts + 1
       WHERE id = $1
       RETURNING attempts`,
      [oldClaim!.id],
    );
    const newClaim = {
      ...oldClaim!,
      leaseOwner: "new-worker",
      leaseExpiresAt: new Date(Date.now() + 600_000),
      attempts: generations[0]!.attempts,
    };
    expect(newClaim.attempts).toBe(oldClaim!.attempts + 1);

    const payload = Buffer.from('{"late":true}');
    let projected = false;
    expect(
      await publishSnapshotForLease(
        {
          canonicalKey,
          dataVersion,
          businessDate: "2026-08-08",
          contentType: "application/json",
          objectPath: "/test/late-worker.json",
          contentHash: sha256Hex(payload),
          byteSize: payload.length,
          computedAt: new Date(),
        },
        oldClaim!,
        async () => {
          projected = true;
        },
      ),
    ).toBe(false);
    expect(projected).toBe(false);
    expect(await getSnapshot(canonicalKey, dataVersion)).toBeNull();
    expect(await succeedJob(oldClaim!)).toBe(false);
    expect(await failJob(oldClaim!, "late failure")).toBe(false);
    const { rows } = await pool.query<{ status: string; leaseOwner: string }>(
      `SELECT status, lease_owner AS "leaseOwner"
       FROM materialization_job WHERE id = $1`,
      [oldClaim!.id],
    );
    expect(rows[0]).toEqual({ status: "running", leaseOwner: "new-worker" });
    expect(
      await publishSnapshotForLease(
        {
          canonicalKey,
          dataVersion,
          businessDate: "2026-08-08",
          contentType: "application/json",
          objectPath: "/test/current-worker.json",
          contentHash: sha256Hex(payload),
          byteSize: payload.length,
          computedAt: new Date(),
        },
        newClaim!,
        async () => {
          projected = true;
        },
      ),
    ).toBe(true);
    expect(projected).toBe(true);
    expect(await getSnapshot(canonicalKey, dataVersion)).not.toBeNull();
  });

  it("rolls back snapshot publication when its transactional projection fails", async () => {
    const canonicalKey = `${TEST_PREFIX}:projection-rollback`;
    const dataVersion = "v-projection-rollback";
    await enqueueJob({
      kind: "digest-card",
      canonicalKey,
      dataVersion,
      descriptor: {},
    });
    const claim = await claimJobByKey(canonicalKey, dataVersion, {
      workerId: "projection-worker",
    });
    expect(claim).not.toBeNull();
    const payload = Buffer.from('{"card":"draft"}');

    await expect(
      publishSnapshotForLease(
        {
          canonicalKey,
          dataVersion,
          businessDate: "2026-08-08",
          contentType: "application/json",
          objectPath: "/test/projection-rollback.json",
          contentHash: sha256Hex(payload),
          byteSize: payload.length,
          computedAt: new Date(),
        },
        claim!,
        async () => {
          throw new Error("projection failed");
        },
      ),
    ).rejects.toThrow("projection failed");

    expect(await getSnapshot(canonicalKey, dataVersion)).toBeNull();
    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM materialization_job WHERE id = $1`,
      [claim!.id],
    );
    expect(rows[0]?.status).toBe("running");
    expect(await failJob(claim!, "projection failed", 0)).toBe(true);
  });
});

// ── 5. One compute under concurrent identical cold reads ─────────────────────

describe("readThrough coalescing", () => {
  it("issues only one upstream fetch for concurrent identical cold reads", async () => {
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const path = `${TEST_PREFIX}-cold`;
    const dataVersion = `${TEST_PREFIX}-version`;
    let upstreamCalls = 0;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`/data/v3/${path}`)) {
        upstreamCalls++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response('{"coalesced":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      // Cold reads no longer compute inline (T2): materializeCurrent only
      // enqueues a durable job and waits for it to be published. Nothing
      // runs startMaterializationWorker's poll loop in this test, so drive
      // the exact enqueued job explicitly — same mechanism a real worker
      // process uses to claim and execute it. Retry until the enqueue (which
      // happens inside the very first of the 20 concurrent readThrough
      // calls, after it wins the in-process coalescing) has landed.
      const canonicalKey = buildCanonicalKey(path, "");
      const resultsPromise = Promise.all(
        Array.from({ length: 20 }, () => readThrough(path, "")),
      );
      let ran = false;
      while (!ran) {
        ran = await runJobForKey(canonicalKey, dataVersion);
        if (!ran) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const results = await resultsPromise;

      expect(upstreamCalls).toBe(1);
      expect(results.every((result) => result.payload.toString() === '{"coalesced":true}')).toBe(
        true,
      );

      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM materialization_snapshot
         WHERE canonical_key = $1 AND data_version = $2`,
        [canonicalKey, dataVersion],
      );
      expect(Number(rows[0]!.count)).toBe(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("enqueues a top-priority job on cold miss and does not compute inline", async () => {
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const path = `${TEST_PREFIX}-noinline`;
    const dataVersion = `${TEST_PREFIX}-noinline-version`;
    const canonicalKey = buildCanonicalKey(path, "");
    let dataServiceCalls = 0;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`/data/v3/${path}`)) {
        dataServiceCalls++;
        return new Response('{"ok":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      // Kick off the cold read, then race to drive its durable job to
      // completion (as a real worker process would) with no artificial
      // delay in between: the shared test database may have another
      // materialization worker polling the same job queue, and top
      // priority (0) makes this the first thing it would claim too, so any
      // gap here (e.g. a separate diagnostic query loop before driving it)
      // measurably raises the odds of losing that race.
      const pending = readThrough(path, "");
      expect(dataServiceCalls).toBe(0); // nothing computes inline

      let ran = false;
      for (let i = 0; i < 300 && !ran; i++) {
        ran = await runJobForKey(canonicalKey, dataVersion);
        if (!ran) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(ran).toBe(true);

      const result = await pending;
      expect(result.payload.toString()).toBe('{"ok":true}');
      expect(dataServiceCalls).toBe(1);

      // Priority is fixed at insert time and never changes afterward, so
      // checking it post-hoc is safe regardless of which worker claimed it.
      const { rows } = await pool.query<{ priority: number }>(
        `SELECT priority FROM materialization_job WHERE canonical_key = $1 AND data_version = $2`,
        [canonicalKey, dataVersion],
      );
      expect(rows[0]?.priority).toBe(0);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("rejects a waiter quickly when its job terminally fails, instead of waiting the full timeout", async () => {
    // The shared batched waiter (T2) only looked for published snapshots,
    // so a job that terminally fails (or was never created, e.g. skipped by
    // T5 cool-down) used to leave every waiter hanging until the full
    // MATERIALIZATION_WAIT_TIMEOUT_MS deadline. It must now reject on the
    // next poll once neither a snapshot nor an active job exists.
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const path = `${TEST_PREFIX}-dead-job`;
    const canonicalKey = buildCanonicalKey(path, "");
    const dataVersion = `${TEST_PREFIX}-dead-job-version`;

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("must not fetch — the job fails before ever publishing");
    }) as typeof fetch;

    try {
      const pending = readThrough(path, "");

      // Force the enqueued job straight to a terminal 'failed' state without
      // publishing anything — simulating exhausted retries. Set unconditionally
      // (not gated on current status/lease) so this is robust even if some
      // other worker sharing this database claimed the row first.
      let forced = false;
      for (let i = 0; i < 200 && !forced; i++) {
        const { rowCount } = await pool.query(
          `UPDATE materialization_job
           SET status = 'failed', finished_at = NOW(), lease_owner = NULL, lease_expires_at = NULL,
               last_error = 'simulated terminal failure'
           WHERE canonical_key = $1 AND data_version = $2`,
          [canonicalKey, dataVersion],
        );
        forced = (rowCount ?? 0) > 0;
        if (!forced) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(forced).toBe(true);

      const start = Date.now();
      await expect(pending).rejects.toThrow(/Materialization failed before publishing/);
      const elapsedMs = Date.now() - start;
      // Well under the 45s default wait timeout — proves this rejected on
      // the next poll tick, not at the deadline.
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      global.fetch = originalFetch;
    }
  }, 20_000);

  it("selects last-good data as stale while the new version is queued", async () => {
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const path = `${TEST_PREFIX}-stale-read`;
    const canonicalKey = buildCanonicalKey(path, "");
    const oldPayload = Buffer.from('{"version":"old"}');
    const objectPath = await store.put(canonicalKey, "old-version", oldPayload, "application/json");
    await publishSnapshot({
      canonicalKey,
      dataVersion: "old-version",
      businessDate: "2026-08-07",
      contentType: "application/json",
      objectPath,
      contentHash: sha256Hex(oldPayload),
      byteSize: oldPayload.length,
      computedAt: new Date(),
    });

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/data/version")) {
        return new Response(
          JSON.stringify({
            dataVersion: `${TEST_PREFIX}-new-version`,
            businessDate: "2026-08-08",
            computedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("stale reads must not block on upstream compute");
    }) as typeof fetch;

    try {
      const result = await readThrough(path, "");
      expect(result.isStale).toBe(true);
      expect(result.snapshot.dataVersion).toBe("old-version");
      expect(result.payload.toString()).toBe('{"version":"old"}');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("getSnapshotStatus", () => {
  it("returns current and computing state for a key list", async () => {
    const canonicalKey = `${TEST_PREFIX}:status`;
    await publishSnapshot({
      canonicalKey,
      dataVersion: "status-old",
      businessDate: "2026-08-07",
      contentType: "application/json",
      objectPath: "/bucket/test/status.json",
      contentHash: sha256Hex(Buffer.from("{}")),
      byteSize: 2,
      computedAt: new Date(),
    });
    await enqueueJob({
      kind: "v3-endpoint",
      canonicalKey,
      dataVersion: "status-current",
      descriptor: { path: "meta", query: "" },
    });

    const statuses = await getSnapshotStatus([canonicalKey], "status-current");
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ isStale: true, isComputing: true });
  });
});

// ── 6. Job enqueue idempotency ────────────────────────────────────────────────

describe("enqueueJob", () => {
  it("returns same job id for concurrent enqueues of same key+version", async () => {
    const canonicalKey = `${TEST_PREFIX}:enqueue-idem`;
    const dataVersion = "v-idem";

    const [id1, id2, id3] = await Promise.all([
      enqueueJob({ kind: "v3-endpoint", canonicalKey, dataVersion, descriptor: { path: "meta", query: "" } }),
      enqueueJob({ kind: "v3-endpoint", canonicalKey, dataVersion, descriptor: { path: "meta", query: "" } }),
      enqueueJob({ kind: "v3-endpoint", canonicalKey, dataVersion, descriptor: { path: "meta", query: "" } }),
    ]);

    // All three should be the same job (or at most one created)
    expect(id1).toBe(id2);
    expect(id2).toBe(id3);
  });

  it("enqueues a new job for a different dataVersion", async () => {
    const canonicalKey = `${TEST_PREFIX}:enqueue-diff`;

    const id1 = await enqueueJob({
      kind: "v3-endpoint", canonicalKey, dataVersion: "v1",
      descriptor: { path: "meta", query: "" },
    });
    const id2 = await enqueueJob({
      kind: "v3-endpoint", canonicalKey, dataVersion: "v2",
      descriptor: { path: "meta", query: "" },
    });
    expect(id2).not.toBe(id1);
  });
});

// ── 7. Failure cool-down (T5) ─────────────────────────────────────────────────

async function insertTerminalFailure(
  canonicalKey: string,
  dataVersion: string,
  finishedAgo: string,
  lastError = "simulated failure",
): Promise<void> {
  await pool.query(
    `INSERT INTO materialization_job
       (kind, canonical_key, data_version, descriptor, status, attempts, last_error, finished_at)
     VALUES ('v3-endpoint', $1, $2, '{}', 'failed', 5, $3, NOW() - $4::interval)`,
    [canonicalKey, dataVersion, lastError, finishedAgo],
  );
}

describe("materialization failure cool-down (T5)", () => {
  it("enqueueJobIfSnapshotMissing skips the insert while the key is cooling down", async () => {
    const canonicalKey = `${TEST_PREFIX}:cooldown-block`;
    const dataVersion = "v-cooldown";
    await insertTerminalFailure(canonicalKey, dataVersion, "0 seconds");

    const jobId = await enqueueJobIfSnapshotMissing({
      kind: "v3-endpoint",
      canonicalKey,
      dataVersion,
      descriptor: { path: "meta", query: "" },
    });
    expect(jobId).toBeNull();
    expect(await hasActiveJob(canonicalKey, dataVersion)).toBe(false);
  });

  it("enqueueJobIfSnapshotMissing enqueues again once the cool-down has elapsed", async () => {
    const canonicalKey = `${TEST_PREFIX}:cooldown-expired`;
    const dataVersion = "v-cooldown-expired";
    // Default cool-down is 30 minutes — a failure from 31 minutes ago is stale.
    await insertTerminalFailure(canonicalKey, dataVersion, "31 minutes");

    const jobId = await enqueueJobIfSnapshotMissing({
      kind: "v3-endpoint",
      canonicalKey,
      dataVersion,
      descriptor: { path: "meta", query: "" },
    });
    expect(jobId).not.toBeNull();
    expect(await hasActiveJob(canonicalKey, dataVersion)).toBe(true);
  });

  it("getFailedCooldown reports the last error and remaining cool-down", async () => {
    const canonicalKey = `${TEST_PREFIX}:cooldown-info`;
    const dataVersion = "v-cooldown-info";
    await insertTerminalFailure(canonicalKey, dataVersion, "0 seconds", "boom");

    const cooldown = await getFailedCooldown(canonicalKey, dataVersion);
    expect(cooldown).not.toBeNull();
    expect(cooldown!.lastError).toBe("boom");
    expect(cooldown!.cooldownRemainingMs).toBeGreaterThan(0);
    // Allow a few seconds of slack: NOW() is the Postgres server's clock,
    // cooldownRemainingMs is computed against Date.now() on this process.
    expect(cooldown!.cooldownRemainingMs).toBeLessThanOrEqual(30 * 60 * 1000 + 5_000);
  });

  it("getFailedCooldown returns null once the cool-down has elapsed", async () => {
    const canonicalKey = `${TEST_PREFIX}:cooldown-info-expired`;
    const dataVersion = "v-cooldown-info-expired";
    await insertTerminalFailure(canonicalKey, dataVersion, "31 minutes");

    expect(await getFailedCooldown(canonicalKey, dataVersion)).toBeNull();
  });

  it("readThrough (allowStale=true) serves a last-good snapshot instead of enqueuing while cooling down", async () => {
    // readThrough always passes allowStale: true, so this is served by the
    // earlier stale-hit branch in readMaterialized -- NOT the cool-down
    // block (that block now always throws; see the strict-caller test
    // below). The cool-down still does its job here: it suppresses the
    // stale-hit branch's background refresh enqueue via T5's NOT EXISTS
    // clause on enqueueJobIfSnapshotMissing.
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const path = `${TEST_PREFIX}-cooldown-stale`;
    const canonicalKey = buildCanonicalKey(path, "");
    const dataVersion = `${TEST_PREFIX}-cooldown-current`;

    const oldPayload = Buffer.from('{"version":"old"}');
    const objectPath = await store.put(canonicalKey, "cooldown-old-version", oldPayload, "application/json");
    await publishSnapshot({
      canonicalKey,
      dataVersion: "cooldown-old-version",
      businessDate: "2026-08-07",
      contentType: "application/json",
      objectPath,
      contentHash: sha256Hex(oldPayload),
      byteSize: oldPayload.length,
      computedAt: new Date(),
    });
    // The CURRENT version's job just failed and is inside its cool-down.
    await insertTerminalFailure(canonicalKey, dataVersion, "0 seconds");

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("cool-down must not enqueue new compute");
    }) as typeof fetch;

    try {
      const result = await readThrough(path, "");
      expect(result.isStale).toBe(true);
      expect(result.snapshot.dataVersion).toBe("cooldown-old-version");
      // No new job for the currently-failing version should have been enqueued.
      expect(await hasActiveJob(canonicalKey, dataVersion)).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("readDataServiceJson (allowStale=false) throws the cool-down error even with a last-good snapshot", async () => {
    // Cool-down never relaxes allowStale: readDataServiceJson defaults to
    // allowStale: false (Pulse/Digest -- scheduled consumers that must never
    // be served an old data version). Unlike the readThrough test above,
    // this caller reaches the cool-down block WITH a lastGood snapshot
    // available, and must still get MaterializationCooldownError, not stale
    // data.
    const store = new InMemoryPayloadStore();
    setReadThroughPayloadStore(store);
    setPayloadStore(store);
    const sourcePath = `/data/${TEST_PREFIX}-cooldown-strict`;
    const canonicalKey = `data-service:${sourcePath}`;
    const dataVersion = `${TEST_PREFIX}-cooldown-strict-current`;

    const oldPayload = Buffer.from('{"version":"old"}');
    const objectPath = await store.put(canonicalKey, "cooldown-strict-old", oldPayload, "application/json");
    await publishSnapshot({
      canonicalKey,
      dataVersion: "cooldown-strict-old",
      businessDate: "2026-08-07",
      contentType: "application/json",
      objectPath,
      contentHash: sha256Hex(oldPayload),
      byteSize: oldPayload.length,
      computedAt: new Date(),
    });
    // The CURRENT version's job just failed and is inside its cool-down.
    await insertTerminalFailure(canonicalKey, dataVersion, "0 seconds");

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => {
      throw new Error("cool-down must not enqueue new compute");
    }) as typeof fetch;

    try {
      await expect(
        readDataServiceJson(sourcePath, {
          version: { dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() },
        }),
      ).rejects.toThrow(MaterializationCooldownError);
      expect(await hasActiveJob(canonicalKey, dataVersion)).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("readThrough throws a distinguishable cool-down error with no last-good snapshot", async () => {
    const path = `${TEST_PREFIX}-cooldown-nofallback`;
    const canonicalKey = buildCanonicalKey(path, "");
    const dataVersion = `${TEST_PREFIX}-cooldown-nofallback-version`;
    await insertTerminalFailure(canonicalKey, dataVersion, "0 seconds", "boom");

    const originalFetch = global.fetch;
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/data/version")) {
        return new Response(
          JSON.stringify({ dataVersion, businessDate: "2026-08-08", computedAt: new Date().toISOString() }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("cool-down must not enqueue new compute");
    }) as typeof fetch;

    try {
      await expect(readThrough(path, "")).rejects.toThrow(MaterializationCooldownError);
      expect(await hasActiveJob(canonicalKey, dataVersion)).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
