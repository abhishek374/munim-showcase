/**
 * Materialization worker — claim, compute, publish.
 *
 * - Bounded concurrency: at most MATERIALIZATION_CONCURRENCY (default 3) jobs
 *   running simultaneously per process.
 * - Handlers are registered by kind; an unknown kind is explicitly failed (not
 *   silently dropped) so it appears in monitoring.
 * - Atomic lease: FOR UPDATE SKIP LOCKED in claimNextJob prevents double-claim.
 * - Expired leases are recovered at startup and periodically.
 * - Jobs survive process restart (Postgres-backed queue).
 * - Warming: enqueueWarmingJobs is called once at startup, scope controlled by
 *   MATERIALIZATION_STARTUP_WARM ("defaults" default | "all" | "off").
 */
import { brandOfKey, DEMO_BRAND_ID, isKnownBrand, knownBrandIds, runWithBrand } from "../../lib/brand-context.js";
import crypto from "crypto";
import { logger } from "../../lib/logger.js";
import {
  claimNextJob,
  claimJobByKey,
  succeedJob,
  failJob,
  releaseJob,
  recoverExpiredLeases,
  publishSnapshotForLease,
  getSnapshot,
  setJobEnqueuedListener,
  MATERIALIZATION_MAX_ATTEMPTS,
  type JobRow,
  type SnapshotProjector,
} from "./store.js";
import {
  assertMaterializationStorageConfigured,
  defaultPayloadStore,
  sha256Hex,
  type PayloadStore,
} from "./object-store.js";
import { fetchDataVersion } from "./data-version.js";
import { enqueueWarmingJobs } from "./board-catalog.js";
import { onSnapshotPublished, findBuildingGenerationsContainingKey, failGeneration } from "./generations.js";
import {
  backgroundTimersEnabled,
  satisfyWindow,
  startBoardRefreshScheduler,
  stopBoardRefreshScheduler,
} from "./scheduler.js";

// ── Handler registry ──────────────────────────────────────────────────────────

export interface HandlerContext {
  job: JobRow;
  payloadStore: PayloadStore;
}

export type Handler = (ctx: HandlerContext) => Promise<{
  payload: Buffer;
  contentType: string;
  businessDate: string | null;
  project?: SnapshotProjector;
}>;

const _handlers = new Map<string, Handler>();

/**
 * Register a handler for a job kind. Call before startMaterializationWorker.
 * Replaces any existing handler for the same kind.
 */
export function registerHandler(kind: string, handler: Handler): void {
  _handlers.set(kind, handler);
  logger.info({ kind }, "Materialization handler registered");
}

// ── Built-in v3-endpoint handler ──────────────────────────────────────────────

const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";

/**
 * Thrown when the data service rejects a materialization read with 409
 * because the pinned X-Data-Version no longer matches its live-computed
 * version (`require_pinned_data_version`, data-service/main.py ~2013-2034).
 * That check is a correctness guard against straddling a version change —
 * not a lock and not "already computing" — so it needs different retry
 * treatment than a generic fetch failure. See the branch in
 * executeClaimedJob's catch below.
 */
export class DataVersionMismatchError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "DataVersionMismatchError";
  }
}

async function v3EndpointHandler(ctx: HandlerContext): Promise<{
  payload: Buffer;
  contentType: string;
  businessDate: string | null;
}> {
  const { path, query, businessDate = null } = ctx.job.descriptor as {
    path: string;
    query: string;
    businessDate?: string | null;
  };
  const url = `${DATA_SVC}/data/v3/${path}${query ? `?${query}` : ""}`;
  const r = await fetch(url, {
    headers: { "X-Data-Version": ctx.job.dataVersion },
    // 30s was too tight for the heaviest v3-endpoint jobs — web-flow/summary
    // alone measured 46s cold / 22s warm (it composes ~15 separate metric
    // calls across payment/mobile/product/search; see metric-frame-caching.md
    // for the cache-sharing fix that got it to 22s, still not under 30s under
    // real concurrent load). 60s gives real headroom without masking a
    // genuinely stuck job — a job that still can't finish in 60s is a bug to
    // fix, not a timeout to keep raising.
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) {
    if (r.status === 409) {
      throw new DataVersionMismatchError(`Data service 409 for ${url}`);
    }
    throw new Error(`Data service ${r.status} for ${url}`);
  }
  const body = await r.text();
  const payload = Buffer.from(body, "utf8");
  return { payload, contentType: "application/json", businessDate };
}

async function dataServiceJsonHandler(ctx: HandlerContext): Promise<{
  payload: Buffer;
  contentType: string;
  businessDate: string | null;
}> {
  const { sourcePath, businessDate = null } = ctx.job.descriptor as {
    sourcePath: string;
    businessDate?: string | null;
  };
  if (!sourcePath.startsWith("/data/")) {
    throw new Error(`Invalid materialized Data Service path: ${sourcePath}`);
  }
  const r = await fetch(`${DATA_SVC}${sourcePath}`, {
    headers: { "X-Data-Version": ctx.job.dataVersion },
    // 30s was too tight for the heaviest v3-endpoint jobs — web-flow/summary
    // alone measured 46s cold / 22s warm (it composes ~15 separate metric
    // calls across payment/mobile/product/search; see metric-frame-caching.md
    // for the cache-sharing fix that got it to 22s, still not under 30s under
    // real concurrent load). 60s gives real headroom without masking a
    // genuinely stuck job — a job that still can't finish in 60s is a bug to
    // fix, not a timeout to keep raising.
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) {
    if (r.status === 409) {
      throw new DataVersionMismatchError(`Data service 409 for ${sourcePath}`);
    }
    throw new Error(`Data service ${r.status} for ${sourcePath}`);
  }
  const payload = Buffer.from(await r.text(), "utf8");
  return { payload, contentType: "application/json", businessDate };
}

function ensureBuiltinHandlers(): void {
  if (!_handlers.has("v3-endpoint")) {
    registerHandler("v3-endpoint", v3EndpointHandler);
  }
  if (!_handlers.has("data-service-json")) {
    registerHandler("data-service-json", dataServiceJsonHandler);
  }
}

// ── Worker state ──────────────────────────────────────────────────────────────

// A 409 whose version still matches job.dataVersion is the genuine transient
// require_pinned_data_version race (before/after check straddling a version
// flip mid-request) — it settles in ~30s. Retry it on a short fixed
// interval instead of the exponential ladder shared with real failures.
const DATA_VERSION_RACE_RETRY_MS = 5_000;

const WORKER_ID = `worker-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const CONCURRENCY = Math.max(
  1,
  parseInt(process.env.MATERIALIZATION_CONCURRENCY ?? "3", 10),
);
const POLL_INTERVAL_MS = 2_000;
const LEASE_RECOVERY_INTERVAL_MS = 60_000;

let _running = false;
let _activeCount = 0;
let _pollTimer: ReturnType<typeof setTimeout> | null = null;
let _leaseTimer: ReturnType<typeof setInterval> | null = null;

// Override in tests
let _payloadStore: PayloadStore = defaultPayloadStore;

/** Inject a custom payload store (for tests). */
export function setPayloadStore(store: PayloadStore): void {
  _payloadStore = store;
}

// ── Core execution loop ───────────────────────────────────────────────────────

/**
 * The brand a job runs as (multi-brand): the namespace of its key
 * (`brand:<id>:…`, board-catalog.ts) and the brand stamped on its descriptor
 * at enqueue (store.ts) must agree. An un-namespaced key is the demo's.
 * Null (the job fails, never runs as another brand) when they disagree or the
 * brand is not on this deployment.
 */
export function jobBrandId(job: Pick<JobRow, "canonicalKey" | "descriptor">): string | null {
  const fromKey = brandOfKey(job.canonicalKey);
  const stamped = (job.descriptor as Record<string, unknown> | null)?.["brandId"];
  const fromDesc = typeof stamped === "string" ? stamped : null;
  if (fromKey && fromDesc && fromKey !== fromDesc) return null;
  // An un-namespaced key is the demo's, whatever kind of job it is; a brand's
  // job always carries its namespace. Never fall back to a default brand.
  if (!fromKey && fromDesc && fromDesc !== DEMO_BRAND_ID) return null;
  const id = fromKey ?? DEMO_BRAND_ID;
  return isKnownBrand(id) ? id : null;
}

/** Whether this deployment may run the job at all (tests; executeClaimedJob fails any other). */
export function jobBelongsHere(job: Pick<JobRow, "canonicalKey" | "descriptor">): boolean {
  return jobBrandId(job) !== null;
}

async function executeClaimedJob(job: JobRow): Promise<void> {
  const brandId = jobBrandId(job);
  if (!brandId) {
    // Not a brand this deployment holds (the claim SQL should never hand one
    // over): put it back untouched for the deployment that owns it — never
    // fail it, never compute it. A key/stamp mismatch is released the same way.
    logger.warn({ jobId: job.id, canonicalKey: job.canonicalKey }, "Job belongs to another deployment's brand — released untouched");
    await releaseJob(job);
    return;
  }
  return runWithBrand(brandId, () => executeClaimedJobAsBrand(job));
}

async function executeClaimedJobAsBrand(job: JobRow): Promise<void> {
  const log = logger.child({ jobId: job.id, kind: job.kind, canonicalKey: job.canonicalKey });
  log.info("Claimed materialization job");

  // A snapshot may have been published after this job was enqueued (for
  // example during a restart race). Immutable key+version means there is
  // nothing left to compute.
  if (await getSnapshot(job.canonicalKey, job.dataVersion)) {
    await succeedJob(job);
    log.info("Materialization already published — skipped duplicate compute");
    return;
  }

  const handler = _handlers.get(job.kind);
  if (!handler) {
    const error = `No handler registered for kind '${job.kind}'`;
    log.warn(error);
    await failJob(job, error, 0); // No backoff — config error, not transient
    return;
  }

  try {
    const { payload, contentType, businessDate, project } = await handler({
      job,
      payloadStore: _payloadStore,
    });

    const contentHash = sha256Hex(payload);
    const objectPath = await _payloadStore.put(
      job.canonicalKey,
      job.dataVersion,
      payload,
      contentType,
      contentHash,
    );

    const published = await publishSnapshotForLease({
      canonicalKey: job.canonicalKey,
      dataVersion: job.dataVersion,
      businessDate,
      contentType,
      objectPath,
      contentHash,
      byteSize: payload.length,
      computedAt: new Date(),
      freshnessClass: "live",
    }, job, project);
    if (!published) {
      log.warn("Lease expired before publish — discarded computed payload");
      return;
    }
    log.info({ byteSize: payload.length }, "Materialization job succeeded");

    // Board-generation completion is best-effort bookkeeping — it must never
    // turn a successful publish into a job failure, so it gets its own
    // try/catch instead of falling through to the outer one below.
    try {
      const completed = await onSnapshotPublished(job.canonicalKey, job.dataVersion);
      for (const generation of completed) {
        await satisfyWindow(generation.boardSlug, generation.cadence, generation.windowKey, "refreshed").catch(
          (satisfyErr) =>
            log.warn(
              { err: satisfyErr, generationId: generation.id },
              "Failed to satisfy refresh window after generation completed",
            ),
        );
      }
    } catch (err) {
      log.warn({ err }, "onSnapshotPublished failed after a successful publish — generation completion deferred");
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);

    if (err instanceof DataVersionMismatchError) {
      // require_pinned_data_version compared the caller's pinned version
      // against a freshly-computed one and found them different — it never
      // means "already computing". Find out whether the true version has
      // actually moved past job.dataVersion (superseded — this job can
      // never succeed, its dataVersion column is immutable) or whether it's
      // still the same (a genuine transient race that settles quickly).
      let currentVersion: string | null = null;
      try {
        currentVersion = (await fetchDataVersion()).dataVersion;
      } catch (versionErr) {
        log.warn(
          { err: versionErr },
          "Failed to re-derive data version after a 409 — treating as a transient race",
        );
      }

      if (currentVersion !== null && currentVersion !== job.dataVersion) {
        log.warn(
          { err, jobDataVersion: job.dataVersion, currentVersion },
          "Materialization job superseded by a newer data version — failing without the backoff ladder",
        );
        await failJob(job, error, 0); // No backoff — superseded, not transient; can never succeed
      } else {
        log.warn(
          { err, jobDataVersion: job.dataVersion },
          "Materialization job hit a transient data-version race (409, version unchanged) — short retry",
        );
        await failJob(job, error, DATA_VERSION_RACE_RETRY_MS);
      }
    } else {
      const backoff = Math.min(30_000 * Math.pow(2, job.attempts - 1), 300_000);
      log.warn({ err, backoff }, "Materialization job failed");
      await failJob(job, error, backoff);
    }

    // job.attempts already reflects THIS attempt (claimNextJob/claimJobByKey
    // increment it at claim time) — attempts reaching the max is exactly the
    // condition failJob itself uses to mark the job terminally 'failed'
    // instead of requeuing it. Propagate that terminal state to any board
    // generation waiting on this key, best-effort and bounded.
    if (job.attempts >= MATERIALIZATION_MAX_ATTEMPTS) {
      try {
        const failing = await findBuildingGenerationsContainingKey(job.dataVersion, job.canonicalKey);
        for (const generation of failing) {
          const didFail = await failGeneration(generation.id, error);
          if (didFail) {
            await satisfyWindow(generation.boardSlug, generation.cadence, generation.windowKey, "failed").catch(
              (satisfyErr) =>
                log.warn(
                  { err: satisfyErr, generationId: generation.id },
                  "Failed to satisfy refresh window after generation failure",
                ),
            );
          }
        }
      } catch (genErr) {
        log.warn({ err: genErr }, "Failed to propagate terminal job failure to board generations");
      }
    }
  }
}

async function processOneJob(): Promise<boolean> {
  const job = await claimNextJob({ workerId: WORKER_ID, leaseDurationMs: 600_000 });
  if (!job) return false;
  await executeClaimedJob(job);
  return true;
}

async function pollLoop(): Promise<void> {
  if (!_running) return;
  if (_activeCount < CONCURRENCY) {
    _activeCount++;
    processOneJob()
      .catch((err) => logger.warn({ err }, "Unexpected error in materialization poll — will retry"))
      .finally(() => {
        _activeCount--;
        // Schedule the next poll
        if (_running) {
          _pollTimer = setTimeout(() => void pollLoop(), POLL_INTERVAL_MS);
        }
      });
    // If we processed a job, poll again immediately (up to concurrency)
    if (_activeCount < CONCURRENCY) {
      void pollLoop();
    }
  } else {
    // At capacity — wait a bit
    _pollTimer = setTimeout(() => void pollLoop(), POLL_INTERVAL_MS);
  }
}

// ── Drain-on-enqueue (DB_BACKGROUND_TIMERS=off) ─────────────────────────────
//
// No poll timer and no lease timer: an enqueue in this process wakes the
// worker, which recovers expired leases, then claims jobs until the queue is
// empty and goes quiet again, so Neon can suspend. A job requeued with a
// retry delay waits for the next enqueue (the next board open) to be picked up.

let _draining: Promise<void> | null = null;
let _drainAgain = false;

async function drainQueue(): Promise<void> {
  do {
    _drainAgain = false;
    await recoverExpiredLeases().catch((err) =>
      logger.warn({ err }, "Lease recovery failed during drain — continuing"),
    );
    const lane = async (): Promise<void> => {
      while (_running) {
        const claimed = await processOneJob().catch((err) => {
          logger.warn({ err }, "Unexpected error in materialization drain — stopping this lane");
          return false;
        });
        if (!claimed) return;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  } while (_drainAgain && _running);
}

function kickDrain(): void {
  if (!_running) return;
  if (_draining) {
    // A job enqueued mid-drain may land after a lane saw an empty queue.
    _drainAgain = true;
    return;
  }
  _draining = drainQueue().finally(() => {
    _draining = null;
  });
}

// ── Startup warming mode (T7) ───────────────────────────────────────────────
//
// startMaterializationWorker used to call warmCurrentDataVersion()
// unconditionally, enqueueing every default AND single-filter/store-variant
// endpoint for every built-in board (incl. store variants) on every process
// start. That is a lot of simultaneous low-priority work competing with
// real traffic right after a deploy or restart. MATERIALIZATION_STARTUP_WARM
// controls how much of that happens:
//   "defaults" (new default) — only the board catalog's default endpoints
//     (no single-filter/store variants), so first-open boards are fast
//     without the full fan-out.
//   "all" — today's original behavior (defaults + every single-filter and
//     store variant).
//   "off" — no startup warming at all; every view computes on first request.
// Keys that already have a current snapshot, or are inside a T5 failure
// cool-down, are skipped either way — enqueueWarmingJobs always goes
// through enqueueJobIfSnapshotMissing, which already enforces both.
export type StartupWarmMode = "defaults" | "all" | "off";

function resolveStartupWarmMode(): StartupWarmMode {
  const raw = (process.env.MATERIALIZATION_STARTUP_WARM ?? "defaults").trim().toLowerCase();
  if (raw === "defaults" || raw === "all" || raw === "off") return raw;
  logger.warn(
    { value: raw },
    "Unrecognized MATERIALIZATION_STARTUP_WARM value — falling back to 'defaults'",
  );
  return "defaults";
}

/** Startup warming for every brand this deployment holds, each as itself (multi-brand). */
async function warmAllBrands(mode: "defaults" | "all"): Promise<void> {
  for (const id of knownBrandIds()) {
    await runWithBrand(id, () => warmCurrentDataVersion(mode)).catch((err) =>
      logger.error({ err, brandId: id }, "Startup board cache warming failed for a brand — its views compute on first request"),
    );
  }
}

async function warmCurrentDataVersion(mode: "defaults" | "all"): Promise<void> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { dataVersion, businessDate } = await fetchDataVersion(true);
      await enqueueWarmingJobs(dataVersion, businessDate, {
        failOnDiscoveryError: true,
        includeSingleFilterVariants: mode === "all",
      });
      return;
    } catch (err) {
      lastError = err;
      logger.warn({ err, attempt, maxAttempts }, "Startup cache warming attempt failed");
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
      }
    }
  }
  throw lastError;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Start the materialization worker. Safe to call once at app startup.
 * Registers the built-in v3-endpoint handler before polling.
 */
export async function startMaterializationWorker(): Promise<void> {
  if (_running) {
    logger.warn("Materialization worker already running — skipping duplicate start");
    return;
  }
  assertMaterializationStorageConfigured();
  ensureBuiltinHandlers();

  // Recover expired leases from previous runs (non-fatal)
  await recoverExpiredLeases().catch((err) =>
    logger.warn({ err }, "Lease recovery failed at startup — continuing"),
  );

  // Mark running and start timers unconditionally — the poll loop and lease
  // recovery must always run regardless of whether startup warming succeeds.
  // DB_BACKGROUND_TIMERS=off swaps both timers for drain-on-enqueue.
  _running = true;
  const timers = backgroundTimersEnabled();
  if (timers) {
    _pollTimer = setTimeout(() => void pollLoop(), 0);
    _leaseTimer = setInterval(() => {
      recoverExpiredLeases().catch((err) =>
        logger.warn({ err }, "Lease recovery failed — will retry next interval"),
      );
    }, LEASE_RECOVERY_INTERVAL_MS);
  } else {
    setJobEnqueuedListener(kickDrain);
    kickDrain(); // jobs left queued by the previous process
  }

  logger.info(
    { workerId: WORKER_ID, concurrency: CONCURRENCY, mode: timers ? "poll" : "drain-on-enqueue" },
    "Materialization worker started",
  );

  const warmMode = resolveStartupWarmMode();
  logger.info({ warmMode }, "Startup board cache warming mode");
  if (warmMode === "off") {
    logger.info(
      "Startup board cache warming disabled (MATERIALIZATION_STARTUP_WARM=off) — every view computes on first request",
    );
  } else {
    // Startup warming is best-effort: enqueue filter snapshots so boards are fast
    // on first open. A failure (e.g. Data Service cold-start delay in production)
    // is logged prominently but never prevents the worker or scheduler from running.
    warmAllBrands(warmMode).catch((err) => {
      logger.error(
        { err },
        "Startup board cache warming failed — filter snapshots will compute on first request",
      );
    });
  }

  // Schedule authority: a delayed 'startup' catch-up run plus a 60s ticker
  // (see scheduler.ts). Runs after the warm-mode branch above so login and
  // board-metadata requests are not competing with it right at boot.
  // MATERIALIZATION_SCHEDULER=off disables both; the schedule authority
  // itself (refresh_window claims) is unaffected either way.
  startBoardRefreshScheduler();
}

/**
 * Help execute one exact durable job after a cold read enqueues it. This never
 * bypasses Postgres: it must win the same row-level claim as a background
 * worker, so concurrent API instances still perform one computation.
 */
export async function runJobForKey(
  canonicalKey: string,
  dataVersion: string,
): Promise<boolean> {
  ensureBuiltinHandlers();
  const job = await claimJobByKey(canonicalKey, dataVersion, {
    workerId: WORKER_ID,
    leaseDurationMs: 600_000,
  });
  if (!job) return false;
  await executeClaimedJob(job);
  return true;
}

/** Stop the worker (for tests / graceful shutdown). */
export function stopMaterializationWorker(): void {
  _running = false;
  setJobEnqueuedListener(null);
  if (_pollTimer) clearTimeout(_pollTimer);
  if (_leaseTimer) clearInterval(_leaseTimer);
  _pollTimer = null;
  _leaseTimer = null;
  stopBoardRefreshScheduler();
}
