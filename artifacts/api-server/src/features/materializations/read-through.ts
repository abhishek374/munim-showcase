/**
 * Read-through cache for v3 endpoints.
 *
 * On a cold miss: waits for one durable/coalesced computation rather than
 * issuing duplicate Data Service requests. Concurrent identical cold reads
 * share a single in-flight Promise per (canonicalKey, dataVersion).
 *
 * On a stale hit: serves the last good snapshot immediately and enqueues a
 * refresh job in the background (non-blocking).
 */
import { logger } from "../../lib/logger.js";
import {
  getSnapshot,
  getSnapshots,
  getActiveJobPairs,
  getRecentSnapshots,
  enqueueJobIfSnapshotMissing,
  getFailedCooldown,
  type SnapshotRow,
  type FailedCooldownInfo,
} from "./store.js";
import { defaultPayloadStore, InMemoryPayloadStore, isObjectStorageConfigured, sha256Hex, type PayloadStore } from "./object-store.js";
import { DATA_SVC } from "../ask/config.js";
import { fetchDataVersion, type DataVersionInfo } from "./data-version.js";
import { getPinnedDataVersion } from "./version-context.js";
import { buildCanonicalKey, snapshotKeyPrefix } from "./board-catalog.js";
import { PRIORITY } from "./priorities.js";

// ── In-flight coalescing ───────────────────────────────────────────────────────

// Map from "canonicalKey|dataVersion" → pending Promise
const _inflight = new Map<string, Promise<SnapshotRow>>();

let _payloadStore: PayloadStore = defaultPayloadStore;

/** Inject a custom payload store (for tests). */
export function setReadThroughPayloadStore(store: PayloadStore): void {
  _payloadStore = store;
}

// ── Public API ─────────────────────────────────────────────────────────────────

export interface ReadThroughResult {
  snapshot: SnapshotRow;
  isStale: boolean;
  payload: Buffer;
}

interface MaterializedRequest {
  kind: "v3-endpoint" | "data-service-json";
  canonicalKey: string;
  descriptor: Record<string, unknown>;
  priority?: number;
  allowStale?: boolean;
  version?: DataVersionInfo;
}

/**
 * Thrown on a cold miss whose key is inside a T5 failure cool-down and has
 * no last-good snapshot to fall back to. Distinguishable from a generic
 * failure so the route can respond with the remaining cool-down as
 * Retry-After instead of the fixed 5s used for other materialization errors.
 */
export class MaterializationCooldownError extends Error {
  readonly canonicalKey: string;
  readonly dataVersion: string;
  readonly lastError: string | null;
  readonly lastFailedAt: Date;
  /** Seconds a client should wait before retrying, capped at 300. */
  readonly retryAfterSeconds: number;

  constructor(canonicalKey: string, dataVersion: string, cooldown: FailedCooldownInfo) {
    super(
      `Materialization for ${canonicalKey}@${dataVersion} is cooling down after repeated failures`,
    );
    this.name = "MaterializationCooldownError";
    this.canonicalKey = canonicalKey;
    this.dataVersion = dataVersion;
    this.lastError = cooldown.lastError;
    this.lastFailedAt = cooldown.lastFailedAt;
    this.retryAfterSeconds = Math.min(300, Math.max(1, Math.ceil(cooldown.cooldownRemainingMs / 1000)));
  }
}

/**
 * Local dev shares production's Neon, so every current-version snapshot ROW
 * was published by production into ITS object storage; this process's
 * in-memory store has never held those bytes. Before 5-Sep every board read
 * then 503'd ("Versioned snapshot unavailable") until a local worker happened
 * to re-materialize the key. With no object storage configured, re-fetch the
 * payload from the data service once and park it in the in-memory store
 * under the row's own path, so the next read is a hit. Never runs when object
 * storage IS configured — a missing object there is a real fault to surface.
 */
async function refetchLostPayload(snapshot: SnapshotRow, request: MaterializedRequest): Promise<Buffer> {
  const d = request.descriptor;
  const path = typeof d["path"] === "string" ? d["path"] : null;
  const query = typeof d["query"] === "string" ? d["query"] : "";
  const sourcePath = typeof d["sourcePath"] === "string" ? d["sourcePath"] : null;
  const url = path !== null ? `${DATA_SVC}/data/v3/${path}${query ? `?${query}` : ""}` : sourcePath ? `${DATA_SVC}${sourcePath}` : null;
  if (!url) throw new Error(`Snapshot payload for ${snapshot.canonicalKey} is not in this process and its descriptor names no source`);
  logger.info({ canonicalKey: snapshot.canonicalKey, dataVersion: snapshot.dataVersion }, "Snapshot bytes not in this process (no object storage) — re-reading the data service");
  const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`Data service ${r.status} for ${url}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (_payloadStore instanceof InMemoryPayloadStore) _payloadStore.putAt(snapshot.objectPath, bytes);
  return bytes;
}

/**
 * A snapshot ROW exists but its bytes cannot be read from THIS environment's
 * payload store. Happens whenever the row was published by the other
 * environment sharing the same Neon (local dev's in-memory store vs Fly's
 * Tigris bucket — the object_path root says which), or the object is
 * corrupt (hash mismatch). Distinguishable so readMaterialized can skip to
 * an older readable snapshot instead of failing the whole read. A data
 * service failure during the local-dev re-fetch is NOT this class: retrying
 * an older row would just hit the same busy data service again.
 */
export class SnapshotPayloadUnreadableError extends Error {
  readonly snapshot: SnapshotRow;
  constructor(snapshot: SnapshotRow, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Snapshot ${snapshot.canonicalKey}@${snapshot.dataVersion} is not readable from this environment (${snapshot.objectPath}): ${reason}`,
    );
    this.name = "SnapshotPayloadUnreadableError";
    this.snapshot = snapshot;
  }
}

/**
 * Read a snapshot's bytes from THIS environment's payload store, verifying
 * the row's hash. Throws SnapshotPayloadUnreadableError (and nothing else)
 * when the object is missing or corrupt here; never talks to the data
 * service — readMaterialized decides whether a re-read is warranted after
 * every candidate row has been checked.
 */
async function loadFromStore(snapshot: SnapshotRow): Promise<Buffer> {
  let payload: Buffer;
  try {
    payload = await _payloadStore.get(snapshot.objectPath);
  } catch (err) {
    throw new SnapshotPayloadUnreadableError(snapshot, err);
  }
  const actualHash = sha256Hex(payload);
  if (actualHash !== snapshot.contentHash) {
    throw new SnapshotPayloadUnreadableError(
      snapshot,
      new Error(`payload hash mismatch (expected ${snapshot.contentHash}, got ${actualHash})`),
    );
  }
  return payload;
}

/** loadFromStore, but a miss/corruption is logged and returned as null. */
async function tryLoadFromStore(snapshot: SnapshotRow, why: string): Promise<Buffer | null> {
  try {
    return await loadFromStore(snapshot);
  } catch (err) {
    if (!(err instanceof SnapshotPayloadUnreadableError)) throw err;
    logger.warn(
      { canonicalKey: snapshot.canonicalKey, dataVersion: snapshot.dataVersion, objectPath: snapshot.objectPath },
      why,
    );
    return null;
  }
}

/**
 * How many published versions back a stale read will look for a readable
 * snapshot. Local dev and Fly alternate publishing into the shared Neon, so
 * the readable row is typically 1–3 versions back; the rows are tiny.
 */
const STALE_FALLBACK_DEPTH = 8;

// ── Shared publication waiter ────────────────────────────────────────────────
//
// A cold miss must never compute inline in the request path — that lets N
// concurrently cold tiles turn into N parallel Pandas computations, bypassing
// the worker's MATERIALIZATION_CONCURRENCY bound entirely. Instead the cold
// reader enqueues a top-priority durable job and waits for the worker pool to
// publish it. Waiting used to poll Postgres every 250ms PER REQUEST; under a
// warming storm that alone could starve the shared pool. Instead every
// waiting request registers with one process-level waiter registry, and a
// single shared timer polls all pending (canonicalKey, dataVersion) pairs in
// ONE batched query, with exponential backoff while nothing resolves.

const WAIT_POLL_MIN_MS = 1_000;
const WAIT_POLL_MAX_MS = 3_000;
const WAIT_POLL_BACKOFF_STEP_MS = 500;

const DEFAULT_WAIT_TIMEOUT_MS = parseInt(
  process.env.MATERIALIZATION_WAIT_TIMEOUT_MS ?? "45000",
  10,
);

interface PublicationWaiter {
  canonicalKey: string;
  dataVersion: string;
  resolve: (snapshot: SnapshotRow) => void;
  reject: (err: Error) => void;
  deadline: number;
}

const _waiters = new Set<PublicationWaiter>();
let _waitPollTimer: ReturnType<typeof setTimeout> | null = null;
let _waitPollBackoffMs = WAIT_POLL_MIN_MS;

function scheduleWaitPoll(delayMs: number): void {
  if (_waitPollTimer) clearTimeout(_waitPollTimer);
  _waitPollTimer = setTimeout(() => {
    _waitPollTimer = null;
    void pollWaiters();
  }, delayMs);
}

async function pollWaiters(): Promise<void> {
  if (_waiters.size === 0) return;

  const now = Date.now();
  for (const waiter of _waiters) {
    if (now >= waiter.deadline) {
      _waiters.delete(waiter);
      waiter.reject(
        new Error(`Timed out waiting for ${waiter.canonicalKey}@${waiter.dataVersion}`),
      );
    }
  }
  if (_waiters.size === 0) return;

  const pairs = new Map<string, { canonicalKey: string; dataVersion: string }>();
  for (const waiter of _waiters) {
    pairs.set(`${waiter.canonicalKey}|${waiter.dataVersion}`, {
      canonicalKey: waiter.canonicalKey,
      dataVersion: waiter.dataVersion,
    });
  }

  try {
    const found = await getSnapshots([...pairs.values()]);
    const byKey = new Map(found.map((s) => [`${s.canonicalKey}|${s.dataVersion}`, s]));
    for (const waiter of _waiters) {
      const snapshot = byKey.get(`${waiter.canonicalKey}|${waiter.dataVersion}`);
      if (snapshot) {
        _waiters.delete(waiter);
        waiter.resolve(snapshot);
      }
    }
  } catch (err) {
    logger.warn({ err }, "Batched materialization-wait poll failed — will retry");
  }

  // Fail fast when the job is gone: a waiter with no snapshot AND no active
  // (queued/running) job for its pair can never resolve on its own — the job
  // terminally failed, or was never created (e.g. T5 cool-down skipped the
  // enqueue). Reject it now instead of spinning until the full wait timeout.
  // One more batched query, so this stays at most 2 queries per poll tick
  // regardless of waiter count.
  if (_waiters.size > 0) {
    const stillPending = new Map<string, { canonicalKey: string; dataVersion: string }>();
    for (const waiter of _waiters) {
      stillPending.set(`${waiter.canonicalKey}|${waiter.dataVersion}`, {
        canonicalKey: waiter.canonicalKey,
        dataVersion: waiter.dataVersion,
      });
    }
    try {
      const active = await getActiveJobPairs([...stillPending.values()]);
      const activeSet = new Set(active.map((p) => `${p.canonicalKey}|${p.dataVersion}`));
      for (const waiter of [..._waiters]) {
        if (!activeSet.has(`${waiter.canonicalKey}|${waiter.dataVersion}`)) {
          _waiters.delete(waiter);
          waiter.reject(
            new Error(
              `Materialization failed before publishing ${waiter.canonicalKey}@${waiter.dataVersion}`,
            ),
          );
        }
      }
    } catch (err) {
      logger.warn({ err }, "Batched active-job check failed — will retry");
    }
  }

  if (_waiters.size > 0) {
    _waitPollBackoffMs = Math.min(WAIT_POLL_MAX_MS, _waitPollBackoffMs + WAIT_POLL_BACKOFF_STEP_MS);
    scheduleWaitPoll(_waitPollBackoffMs);
  }
}

function waitForPublishedSnapshot(
  canonicalKey: string,
  dataVersion: string,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<SnapshotRow> {
  return new Promise<SnapshotRow>((resolve, reject) => {
    _waiters.add({
      canonicalKey,
      dataVersion,
      resolve,
      reject,
      deadline: Date.now() + timeoutMs,
    });
    // A new waiter resets the backoff and checks right away — the common
    // case is a job that was just enqueued and is about to be claimed.
    _waitPollBackoffMs = WAIT_POLL_MIN_MS;
    scheduleWaitPoll(0);
  });
}

async function materializeCurrent(
  request: MaterializedRequest,
  dataVersion: string,
  businessDate: string | null,
): Promise<SnapshotRow> {
  await enqueueJobIfSnapshotMissing({
    kind: request.kind,
    canonicalKey: request.canonicalKey,
    dataVersion,
    descriptor: { ...request.descriptor, businessDate },
    // Top priority: a live request is blocked on this exact job, unlike
    // warming (VARIANTS) or background stale refresh (DAILY_BATCH) below.
    priority: request.priority ?? PRIORITY.INTERACTIVE,
  });

  return waitForPublishedSnapshot(request.canonicalKey, dataVersion);
}

async function readMaterialized(request: MaterializedRequest): Promise<ReadThroughResult> {
  const { dataVersion, businessDate } =
    request.version ?? getPinnedDataVersion() ?? (await fetchDataVersion());

  const current = await getSnapshot(request.canonicalKey, dataVersion);
  let currentRefetchError: Error | null = null;
  if (current) {
    const payload = await tryLoadFromStore(
      current,
      "Current snapshot row's bytes are not in this environment's payload store (published elsewhere?)",
    );
    if (payload) return { snapshot: current, isStale: false, payload };
    // Local dev: the row was published by another process — re-read the
    // data service for CURRENT data before settling for anything older
    // (ac23fc3). Only if that fails does an older in-memory row do.
    if (!isObjectStorageConfigured()) {
      try {
        return { snapshot: current, isStale: false, payload: await refetchLostPayload(current, request) };
      } catch (err) {
        logger.warn(
          { err, canonicalKey: request.canonicalKey, dataVersion },
          "Data service re-read of the current snapshot failed — trying an older snapshot held in this process",
        );
        currentRefetchError = err instanceof Error ? err : new Error(String(err));
      }
    }
  }
  // A current row exists but was published by the OTHER environment sharing
  // this Neon, so its bytes are not in our store. Fall through to the stale
  // chain below rather than 503. Remembered so a total miss reports the real
  // cause instead of re-materializing a key whose row already exists (the
  // enqueue's NOT EXISTS would skip it and the waiter would hand back the
  // same unreadable row).
  const currentUnreadable = current
    ? new SnapshotPayloadUnreadableError(current, new Error("not in this environment's payload store"))
    : null;

  const enqueueBackgroundRefresh = (): void => {
    void enqueueJobIfSnapshotMissing({
      kind: request.kind,
      canonicalKey: request.canonicalKey,
      dataVersion,
      descriptor: { ...request.descriptor, businessDate },
      priority: request.priority ?? PRIORITY.DAILY_BATCH,
    }).catch((err) =>
      logger.warn(
        { err, canonicalKey: request.canonicalKey },
        "Failed to enqueue snapshot refresh",
      ),
    );
  };

  // Stale chain: newest-first, but the newest row is not necessarily readable
  // HERE (see getRecentSnapshots) — serve the first one whose bytes this
  // environment actually holds. Before 6-Sep this took only the single newest
  // row, so a Fly reader 503'd every Web Flow tile whenever local dev had
  // published that row into its own in-memory store — while the header said
  // "showing previous data" (munim-webflow-stale-503).
  const previous =
    request.allowStale !== false
      ? (await getRecentSnapshots(request.canonicalKey, STALE_FALLBACK_DEPTH)).filter(
          (s) => s.id !== current?.id,
        )
      : [];
  for (const candidate of previous) {
    const payload = await tryLoadFromStore(
      candidate,
      "Stale snapshot row is not readable from this environment — skipping to an older one",
    );
    if (!payload) continue;
    if (!current) enqueueBackgroundRefresh();
    return { snapshot: candidate, isStale: true, payload };
  }

  // Local dev only (no object storage), no current row: nothing this process
  // holds is usable, so make ONE data-service round trip for the newest
  // stale row — after every candidate's bytes have been checked, never
  // before, so a busy data service is not consulted when an older row was
  // already in memory. (With a current row the re-read already happened
  // above; a second one would hit the same busy data service again.)
  const newestStale = previous[0] ?? null;
  if (!current && newestStale && !isObjectStorageConfigured()) {
    // Another process's bytes: hash-checking a fresh read against the row's
    // hash would only fail on a non-deterministic payload (timestamps), so
    // the re-read is served as-is — it IS the data service's current answer.
    const payload = await refetchLostPayload(newestStale, request);
    enqueueBackgroundRefresh();
    return { snapshot: newestStale, isStale: true, payload };
  }

  if (currentRefetchError) throw currentRefetchError;
  if (currentUnreadable) throw currentUnreadable;

  // Cold miss (T5): if this exact key+version most recently failed and is
  // still inside its cool-down, enqueuing here would just recreate the
  // self-sustaining failure loop (enqueue -> fail -> re-enqueue on the next
  // board open). Fail fast with a distinguishable, bounded error instead of
  // waiting the full timeout for a job that will never be created.
  //
  // Cool-down never relaxes allowStale. By the time control reaches this
  // point, the stale chain above has ALREADY returned for any caller with
  // allowStale !== false that has a READABLE last-good snapshot — so reaching
  // here with published rows for the key means either allowStale === false
  // (readDataServiceJson's default, used by Pulse/Digest) or none of the
  // recent rows are readable from this environment. Scheduled consumers must
  // never be served an old data version (.agents/memory/snapshot-consistency.md,
  // pulse-single-source.md), so this always throws rather than serving a
  // last-good row, even when one exists. Board reads (allowStale !== false)
  // already got their last-good snapshot above; their background refresh
  // enqueue is correctly suppressed by T5's cool-down NOT EXISTS clause.
  const cooldown = await getFailedCooldown(request.canonicalKey, dataVersion);
  if (cooldown) {
    throw new MaterializationCooldownError(request.canonicalKey, dataVersion, cooldown);
  }

  const inflightKey = `${request.canonicalKey}|${dataVersion}`;
  let pending = _inflight.get(inflightKey);
  if (!pending) {
    pending = materializeCurrent(request, dataVersion, businessDate).finally(() => {
      _inflight.delete(inflightKey);
    });
    _inflight.set(inflightKey, pending);
  }
  const snapshot = await pending;
  // Just published — by this process's worker (bytes in our store) or, with
  // the shared Neon, by the other environment's worker (local dev re-reads
  // the data service once; Fly surfaces the missing object as a real fault).
  const published = await tryLoadFromStore(
    snapshot,
    "Freshly published snapshot is not readable from this environment",
  );
  if (published) return { snapshot, isStale: false, payload: published };
  if (!isObjectStorageConfigured()) {
    return { snapshot, isStale: false, payload: await refetchLostPayload(snapshot, request) };
  }
  throw new SnapshotPayloadUnreadableError(snapshot, new Error("not in this environment's payload store"));
}

/**
 * Read-through: return (payload, snapshot metadata) for a v3 endpoint.
 *
 * - If the current-version snapshot exists → serve it (fresh).
 * - If a stale snapshot exists → serve it, enqueue background refresh.
 * - If no snapshot at all → wait on a single coalesced fetch, then serve.
 */
export async function readThrough(path: string, query: string): Promise<ReadThroughResult> {
  const canonicalKey = buildCanonicalKey(path, query);
  return readMaterialized({
    kind: "v3-endpoint",
    canonicalKey,
    descriptor: { path, query },
    allowStale: true,
  });
}

function normalizeSourcePath(sourcePath: string): string {
  const url = new URL(sourcePath, "http://data-service");
  const sorted = [...url.searchParams.entries()].sort(([ak, av], [bk, bv]) => {
    const byKey = ak.localeCompare(bk);
    return byKey || av.localeCompare(bv);
  });
  const query = new URLSearchParams(sorted).toString();
  return `${url.pathname}${query ? `?${query}` : ""}`;
}

/**
 * Shared Data Service JSON boundary for Pulse, Digest, and future scheduled
 * work. Scheduled consumers default to requiring the current data version;
 * callers may explicitly allow last-good stale data for non-critical previews.
 */
export async function readDataServiceJson<T>(
  sourcePath: string,
  options: {
    allowStale?: boolean;
    priority?: number;
    version?: DataVersionInfo;
  } = {},
): Promise<{ data: T; snapshot: SnapshotRow; isStale: boolean }> {
  const normalizedPath = normalizeSourcePath(sourcePath);
  if (!normalizedPath.startsWith("/data/")) {
    throw new Error(`Only /data/* paths can be materialized: ${sourcePath}`);
  }
  const result = await readMaterialized({
    kind: "data-service-json",
    canonicalKey: `${snapshotKeyPrefix()}data-service:${normalizedPath}`,
    descriptor: { sourcePath: normalizedPath },
    allowStale: options.allowStale ?? false,
    priority: options.priority ?? 1,
    version: options.version,
  });
  return {
    data: JSON.parse(result.payload.toString("utf8")) as T,
    snapshot: result.snapshot,
    isStale: result.isStale,
  };
}
