/**
 * Pure tests (no Postgres, no data service) for the worker's 409 handling —
 * the 16-Sep-2026 fix/materialization-409-retry change.
 *
 * require_pinned_data_version (data-service/main.py ~2013-2034) returns 409
 * whenever the caller's pinned X-Data-Version no longer matches the
 * live-computed version. That is a correctness guard, not a lock — so it
 * needs to be told apart from a generic fetch failure:
 *   - version has moved past job.dataVersion → superseded, can never
 *     succeed (the column is immutable) → fail immediately, no backoff ladder.
 *   - version unchanged → the genuine transient require_pinned_data_version
 *     race → short fixed retry, not the 30s→300s exponential ladder.
 *   - every other error (e.g. 500) → unchanged exponential ladder.
 *
 * Follows the store.js/data-version.js mocking pattern from
 * read-through.fallback.test.ts so this file never touches the live Neon
 * (the api-server vitest suite otherwise hits the shared prod DB).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { JobRow } from "./store.js";

const state = vi.hoisted(() => ({
  job: null as JobRow | null,
  failJob: vi.fn(async (_claim: JobRow, _error: string, _backoff?: number) => true),
  dataVersion: "v-old",
  fetchDataVersionError: null as Error | null,
  timersOn: true,
  claimNextJob: vi.fn(async (): Promise<JobRow | null> => null),
  setJobEnqueuedListener: vi.fn((_listener: (() => void) | null) => {}),
}));

vi.mock("./store.js", () => ({
  claimJobByKey: vi.fn(async () => state.job),
  claimNextJob: () => state.claimNextJob(),
  setJobEnqueuedListener: (listener: (() => void) | null) => state.setJobEnqueuedListener(listener),
  succeedJob: vi.fn(async () => true),
  failJob: (...args: unknown[]) => state.failJob(...(args as [JobRow, string, number?])),
  recoverExpiredLeases: vi.fn(async () => 0),
  publishSnapshotForLease: vi.fn(async () => true),
  getSnapshot: vi.fn(async () => null),
  MATERIALIZATION_MAX_ATTEMPTS: 5,
}));
vi.mock("./data-version.js", () => ({
  fetchDataVersion: vi.fn(async () => {
    if (state.fetchDataVersionError) throw state.fetchDataVersionError;
    return { dataVersion: state.dataVersion, businessDate: null, computedAt: "" };
  }),
}));
vi.mock("./board-catalog.js", () => ({
  enqueueWarmingJobs: vi.fn(async () => {}),
}));
vi.mock("./generations.js", () => ({
  onSnapshotPublished: vi.fn(async () => []),
  findBuildingGenerationsContainingKey: vi.fn(async () => []),
  failGeneration: vi.fn(async () => false),
}));
vi.mock("./object-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./object-store.js")>()),
  assertMaterializationStorageConfigured: vi.fn(),
}));
vi.mock("./scheduler.js", () => ({
  backgroundTimersEnabled: () => state.timersOn,
  satisfyWindow: vi.fn(async () => {}),
  startBoardRefreshScheduler: vi.fn(),
  stopBoardRefreshScheduler: vi.fn(),
}));

import { runJobForKey, startMaterializationWorker, stopMaterializationWorker } from "./worker.js";

function makeJob(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: "job-1",
    kind: "v3-endpoint",
    canonicalKey: "v3:web-flow/summary",
    dataVersion: "v-old",
    descriptor: { path: "web-flow/summary", query: "" },
    priority: 5,
    status: "running",
    attempts: 1,
    availableAt: new Date(),
    leaseOwner: "worker-test",
    leaseExpiresAt: new Date(Date.now() + 600_000),
    lastError: null,
    queuedAt: new Date(),
    startedAt: new Date(),
    finishedAt: null,
    ...overrides,
  };
}

const originalFetch = global.fetch;

beforeEach(() => {
  state.job = makeJob();
  state.failJob.mockClear();
  state.dataVersion = "v-old";
  state.fetchDataVersionError = null;
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("materialization worker — 409 (data version mismatch) handling", () => {
  it("fails a superseded job (version moved) immediately with no backoff, not as a generic error", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 409 })) as unknown as typeof fetch;
    state.dataVersion = "v-new"; // the true version has moved past job.dataVersion ("v-old")

    const ran = await runJobForKey("v3:web-flow/summary", "v-old");

    expect(ran).toBe(true);
    expect(state.failJob).toHaveBeenCalledTimes(1);
    const [job, error, backoff] = state.failJob.mock.calls[0]!;
    expect((job as JobRow).dataVersion).toBe("v-old");
    expect(error).toMatch(/Data service 409/);
    expect(backoff).toBe(0); // no backoff ladder — this job can never succeed
  });

  it("retries a genuine transient race (version unchanged) on a short fixed backoff, not the exponential ladder", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 409 })) as unknown as typeof fetch;
    state.dataVersion = "v-old"; // still matches job.dataVersion — the before/after race, not a real move

    const ran = await runJobForKey("v3:web-flow/summary", "v-old");

    expect(ran).toBe(true);
    expect(state.failJob).toHaveBeenCalledTimes(1);
    const [, error, backoff] = state.failJob.mock.calls[0]!;
    expect(error).toMatch(/Data service 409/);
    expect(backoff).toBeGreaterThan(0);
    expect(backoff).toBeLessThan(30_000); // short fixed retry, well under the ladder's first rung
  });

  it("falls back to a short retry (not superseded) when the version cannot be re-derived", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 409 })) as unknown as typeof fetch;
    state.fetchDataVersionError = new Error("data service unreachable");

    const ran = await runJobForKey("v3:web-flow/summary", "v-old");

    expect(ran).toBe(true);
    const [, , backoff] = state.failJob.mock.calls[0]!;
    expect(backoff).toBeGreaterThan(0);
    expect(backoff).toBeLessThan(30_000);
  });

  it("keeps the unchanged exponential ladder for a non-409 failure (e.g. 500)", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    state.job = makeJob({ attempts: 3 }); // third attempt: 30_000 * 2^(3-1) = 120_000

    const ran = await runJobForKey("v3:web-flow/summary", "v-old");

    expect(ran).toBe(true);
    expect(state.failJob).toHaveBeenCalledTimes(1);
    const [job, error, backoff] = state.failJob.mock.calls[0]!;
    expect((job as JobRow).attempts).toBe(3);
    expect(error).toMatch(/Data service 500/);
    expect(backoff).toBe(120_000);
  });

  it("caps the exponential ladder at 300s for a non-409 failure on a later attempt", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    state.job = makeJob({ attempts: 5 }); // 30_000 * 2^4 = 480_000, capped at 300_000

    await runJobForKey("v3:web-flow/summary", "v-old");

    const [, , backoff] = state.failJob.mock.calls[0]!;
    expect(backoff).toBe(300_000);
  });
});

describe("materialization worker — DB_BACKGROUND_TIMERS=off (drain-on-enqueue)", () => {
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    state.timersOn = false;
    state.claimNextJob.mockClear();
    state.setJobEnqueuedListener.mockClear();
    process.env.MATERIALIZATION_STARTUP_WARM = "off";
  });

  afterEach(() => {
    stopMaterializationWorker();
    vi.useRealTimers();
    state.timersOn = true;
    delete process.env.MATERIALIZATION_STARTUP_WARM;
  });

  it("drains once at startup, then touches the DB only when a job is enqueued", async () => {
    await startMaterializationWorker();
    await flush();
    const afterStartup = state.claimNextJob.mock.calls.length;
    expect(afterStartup).toBeGreaterThan(0); // jobs left queued by the previous process

    // Ten idle minutes: no poll, no lease timer — Neon can suspend.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(state.claimNextJob.mock.calls.length).toBe(afterStartup);

    // An enqueue wakes it.
    const listener = state.setJobEnqueuedListener.mock.calls.at(-1)![0]!;
    listener();
    await flush();
    expect(state.claimNextJob.mock.calls.length).toBeGreaterThan(afterStartup);
  });

  it("keeps claiming until the queue is empty", async () => {
    const jobs = [makeJob({ id: "a" }), makeJob({ id: "b" })];
    state.claimNextJob.mockImplementation(async () => jobs.shift() ?? null);
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;

    await startMaterializationWorker();
    await flush();
    await vi.advanceTimersByTimeAsync(0);
    await flush();

    expect(jobs).toHaveLength(0);
    expect(state.failJob).toHaveBeenCalledTimes(2);
    state.claimNextJob.mockImplementation(async () => null);
  });

  it("unregisters the enqueue listener on stop", async () => {
    await startMaterializationWorker();
    stopMaterializationWorker();
    expect(state.setJobEnqueuedListener.mock.calls.at(-1)![0]).toBeNull();
  });
});
