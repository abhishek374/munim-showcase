/**
 * Snapshot registry and job queue — Postgres-backed, process-safe.
 *
 * All mutations go through the pool directly (no Drizzle ORM at runtime) so
 * we can use advisory-lock idioms, FOR UPDATE SKIP LOCKED, and returning clauses
 * without fighting the query builder.
 */
import { currentBrandId, heldNamespacesSql } from "../../lib/brand-context.js";
import { pool } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { connectGuarded } from "../../lib/db-guard.js";

// A terminally-failed job (5 attempts, see failJob) used to be re-enqueued on
// every board open or startup, because the partial unique index only covers
// active (queued/running) jobs — nothing stopped a fresh INSERT for a key
// that just failed. That self-sustaining loop burned worker capacity on a
// key that cannot currently succeed. enqueueJobIfSnapshotMissing now skips
// the insert while the most recent job for a key is a still-cooling-down
// failure.
const MATERIALIZATION_FAILED_COOLDOWN_MS = parseInt(
  process.env.MATERIALIZATION_FAILED_COOLDOWN_MS ?? String(30 * 60 * 1000),
  10,
);

/**
 * Attempts after which failJob marks a job terminally 'failed' instead of
 * requeuing it. Exported so callers (the scheduler's generation-failure hook)
 * can recognize the exact same terminal boundary without duplicating it.
 */
export const MATERIALIZATION_MAX_ATTEMPTS = 5;

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SnapshotRow {
  id: string;
  canonicalKey: string;
  dataVersion: string;
  businessDate: string | null;
  schemaVersion: number;
  contentType: string;
  objectPath: string;
  contentHash: string;
  // Postgres bigint is returned as string by the pg driver — compare with Number()
  byteSize: string | number;
  computedAt: Date;
  publishedAt: Date;
  freshnessClass: string;
}

export interface JobRow {
  id: string;
  kind: string;
  canonicalKey: string;
  dataVersion: string;
  descriptor: Record<string, unknown>;
  priority: number;
  status: string;
  attempts: number;
  availableAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  lastError: string | null;
  queuedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

type LeaseClaim = Pick<JobRow, "id" | "leaseOwner" | "attempts">;
export interface MaterializationTransaction {
  query: (...args: any[]) => Promise<any>;
}
export type SnapshotProjector = (client: MaterializationTransaction) => Promise<void>;

// ── Snapshot operations ────────────────────────────────────────────────────────

/** Read the current snapshot for (canonicalKey, dataVersion), or null. */
export async function getSnapshot(
  canonicalKey: string,
  dataVersion: string,
): Promise<SnapshotRow | null> {
  const { rows } = await pool.query<SnapshotRow>(
    `SELECT
       id, canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", schema_version AS "schemaVersion",
       content_type AS "contentType", object_path AS "objectPath",
       content_hash AS "contentHash", byte_size AS "byteSize",
       computed_at AS "computedAt", published_at AS "publishedAt",
       freshness_class AS "freshnessClass"
     FROM materialization_snapshot
     WHERE canonical_key = $1 AND data_version = $2
     LIMIT 1`,
    [canonicalKey, dataVersion],
  );
  return rows[0] ?? null;
}

/**
 * Return the most-recently published snapshot for canonicalKey, regardless of
 * data version. Used to serve stale content while a refresh runs.
 */
export async function getLatestSnapshot(canonicalKey: string): Promise<SnapshotRow | null> {
  const { rows } = await pool.query<SnapshotRow>(
    `SELECT
       id, canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", schema_version AS "schemaVersion",
       content_type AS "contentType", object_path AS "objectPath",
       content_hash AS "contentHash", byte_size AS "byteSize",
       computed_at AS "computedAt", published_at AS "publishedAt",
       freshness_class AS "freshnessClass"
     FROM materialization_snapshot
     WHERE canonical_key = $1
     ORDER BY published_at DESC
     LIMIT 1`,
    [canonicalKey],
  );
  return rows[0] ?? null;
}

/**
 * The N most-recently published snapshots for canonicalKey, newest first,
 * across data versions. Read-through walks this list when serving stale
 * content: the newest row is not necessarily READABLE from this process —
 * local dev and the Fly deployments share one Neon, and a row published by
 * the other environment names an object that lives only in ITS payload
 * store (local dev's in-memory store, Fly's Tigris bucket). Walking a few
 * versions back finds the last row whose bytes this environment actually
 * holds, instead of failing the read on the first unreadable one.
 */
export async function getRecentSnapshots(
  canonicalKey: string,
  limit: number,
): Promise<SnapshotRow[]> {
  const { rows } = await pool.query<SnapshotRow>(
    `SELECT
       id, canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", schema_version AS "schemaVersion",
       content_type AS "contentType", object_path AS "objectPath",
       content_hash AS "contentHash", byte_size AS "byteSize",
       computed_at AS "computedAt", published_at AS "publishedAt",
       freshness_class AS "freshnessClass"
     FROM materialization_snapshot
     WHERE canonical_key = $1
     ORDER BY published_at DESC
     LIMIT $2`,
    [canonicalKey, limit],
  );
  return rows;
}

/**
 * Batch snapshot lookup for the shared read-through wait poller: fetch every
 * currently published snapshot among the given (canonicalKey, dataVersion)
 * pairs in ONE query instead of one query per waiting request. Used by the
 * process-level publication waiter so N concurrently-waiting cold reads share
 * a single poll instead of each running its own 250ms query loop.
 */
export async function getSnapshots(
  keys: Array<{ canonicalKey: string; dataVersion: string }>,
): Promise<SnapshotRow[]> {
  if (keys.length === 0) return [];
  const canonicalKeys = keys.map((k) => k.canonicalKey);
  const dataVersions = keys.map((k) => k.dataVersion);
  const { rows } = await pool.query<SnapshotRow>(
    `SELECT
       id, canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", schema_version AS "schemaVersion",
       content_type AS "contentType", object_path AS "objectPath",
       content_hash AS "contentHash", byte_size AS "byteSize",
       computed_at AS "computedAt", published_at AS "publishedAt",
       freshness_class AS "freshnessClass"
     FROM materialization_snapshot
     WHERE (canonical_key, data_version) IN (
       SELECT * FROM UNNEST($1::text[], $2::text[])
     )`,
    [canonicalKeys, dataVersions],
  );
  return rows;
}

/**
 * Batch active-job lookup for the shared read-through wait poller: which of
 * the given (canonicalKey, dataVersion) pairs currently have a job with
 * status IN ('queued', 'running'). Used alongside getSnapshots so a waiter
 * whose job terminally failed (or was never created because the enqueue was
 * skipped, e.g. T5 cool-down) rejects on the next poll instead of hanging
 * until the full wait timeout.
 */
export async function getActiveJobPairs(
  keys: Array<{ canonicalKey: string; dataVersion: string }>,
): Promise<Array<{ canonicalKey: string; dataVersion: string }>> {
  if (keys.length === 0) return [];
  const canonicalKeys = keys.map((k) => k.canonicalKey);
  const dataVersions = keys.map((k) => k.dataVersion);
  const { rows } = await pool.query<{ canonicalKey: string; dataVersion: string }>(
    `SELECT DISTINCT canonical_key AS "canonicalKey", data_version AS "dataVersion"
     FROM materialization_job
     WHERE (canonical_key, data_version) IN (
       SELECT * FROM UNNEST($1::text[], $2::text[])
     )
     AND status IN ('queued', 'running')`,
    [canonicalKeys, dataVersions],
  );
  return rows;
}

export interface PublishSnapshotInput {
  canonicalKey: string;
  dataVersion: string;
  businessDate: string | null;
  contentType: string;
  objectPath: string;
  contentHash: string;
  byteSize: number;
  computedAt: Date;
  freshnessClass?: string;
}

/**
 * Atomically publish a snapshot row (INSERT OR IGNORE — the unique index on
 * canonical_key + data_version means a concurrent worker that finished first
 * wins; the second writer simply does nothing, preserving the first good result).
 *
 * NEVER replaces an existing row — failed/partial computation cannot overwrite
 * a published good snapshot.
 */
export async function publishSnapshot(input: PublishSnapshotInput): Promise<SnapshotRow | null> {
  const { rows } = await pool.query<SnapshotRow>(
    `INSERT INTO materialization_snapshot
       (canonical_key, data_version, business_date, content_type, object_path,
        content_hash, byte_size, computed_at, freshness_class)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (canonical_key, data_version) DO NOTHING
     RETURNING
       id, canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", schema_version AS "schemaVersion",
       content_type AS "contentType", object_path AS "objectPath",
       content_hash AS "contentHash", byte_size AS "byteSize",
       computed_at AS "computedAt", published_at AS "publishedAt",
       freshness_class AS "freshnessClass"`,
    [
      input.canonicalKey,
      input.dataVersion,
      input.businessDate ?? null,
      input.contentType,
      input.objectPath,
      input.contentHash,
      input.byteSize,
      input.computedAt.toISOString(),
      input.freshnessClass ?? "live",
    ],
  );
  return rows[0] ?? null;
}

/**
 * Publish and finish only while the exact lease generation that computed the
 * payload is still current. The job row lock fences an expired worker from
 * publishing or completing work after a later attempt has reclaimed the row.
 */
export async function publishSnapshotForLease(
  input: PublishSnapshotInput,
  claim: LeaseClaim,
  project?: SnapshotProjector,
): Promise<boolean> {
  if (!claim.leaseOwner) return false;
  const client = await connectGuarded(pool, "materializations/store");
  try {
    await client.query("BEGIN");
    const { rows: leases } = await client.query<{ current: boolean }>(
      `SELECT (
         status = 'running' AND lease_owner = $2 AND attempts = $3
         AND lease_expires_at >= NOW()
       ) AS current
       FROM materialization_job
       WHERE id = $1
       FOR UPDATE`,
      [claim.id, claim.leaseOwner, claim.attempts],
    );
    if (!leases[0]?.current) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `INSERT INTO materialization_snapshot
         (canonical_key, data_version, business_date, content_type, object_path,
          content_hash, byte_size, computed_at, freshness_class)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (canonical_key, data_version) DO NOTHING`,
      [
        input.canonicalKey,
        input.dataVersion,
        input.businessDate ?? null,
        input.contentType,
        input.objectPath,
        input.contentHash,
        input.byteSize,
        input.computedAt.toISOString(),
        input.freshnessClass ?? "live",
      ],
    );
    if (project) {
      await project(client);
    }
    await client.query(
      `UPDATE materialization_job
       SET status = 'succeeded', finished_at = NOW(),
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND status = 'running'
         AND lease_owner = $2 AND attempts = $3`,
      [claim.id, claim.leaseOwner, claim.attempts],
    );
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ── Job queue operations ───────────────────────────────────────────────────────

export interface EnqueueJobInput {
  kind: string;
  canonicalKey: string;
  dataVersion: string;
  descriptor: Record<string, unknown>;
  priority?: number;
}

/**
 * Called after every enqueue attempt. With DB_BACKGROUND_TIMERS=off the worker
 * does not poll; it registers here and drains the queue when a job arrives.
 */
let _onEnqueued: (() => void) | null = null;
export function setJobEnqueuedListener(listener: (() => void) | null): void {
  _onEnqueued = listener;
}

/**
 * Enqueue a job if no active (queued/running) job exists for this
 * canonical key + data version. Returns the existing or newly created job id.
 * Process-safe: the partial unique index on (canonical_key, data_version) WHERE
 * status IN ('queued', 'running') guarantees idempotency under concurrency.
 */
/**
 * The descriptor a job is stored with: the caller's, plus the brand it was
 * enqueued for (multi-brand) — the worker runs the job as that brand
 * (worker.ts jobBrandId). A descriptor that already names one keeps it.
 */
function withBrand(descriptor: Record<string, unknown>): Record<string, unknown> {
  return typeof descriptor["brandId"] === "string" ? descriptor : { ...descriptor, brandId: currentBrandId() };
}

export async function enqueueJob(input: EnqueueJobInput): Promise<string> {
  // Try to insert; on conflict (active job exists) return the existing id.
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO materialization_job
       (kind, canonical_key, data_version, descriptor, priority)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (canonical_key, data_version)
     WHERE status IN ('queued', 'running')
     DO UPDATE SET priority = LEAST(materialization_job.priority, EXCLUDED.priority)
     RETURNING id`,
    [
      input.kind,
      input.canonicalKey,
      input.dataVersion,
      JSON.stringify(withBrand(input.descriptor)),
      input.priority ?? 5,
    ],
  );
  _onEnqueued?.();
  return rows[0]!.id;
}

/**
 * Enqueue only when the requested immutable snapshot does not already exist.
 * The NOT EXISTS check and INSERT are one statement, closing the restart race
 * where a reader checked just before another worker published.
 *
 * Also skips the insert (returns null) while the most recent job for this
 * key+version is a terminal failure still inside MATERIALIZATION_FAILED_COOLDOWN_MS
 * (T5) — a key that just exhausted its 5 attempts cannot succeed by being
 * retried again immediately; every board open or startup re-enqueuing it
 * anyway is the self-sustaining failure loop this guards against.
 */
export async function enqueueJobIfSnapshotMissing(
  input: EnqueueJobInput,
): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO materialization_job
       (kind, canonical_key, data_version, descriptor, priority)
     SELECT $1, $2, $3, $4, $5
     WHERE NOT EXISTS (
       SELECT 1 FROM materialization_snapshot
       WHERE canonical_key = $2 AND data_version = $3
     )
     AND NOT EXISTS (
       SELECT 1 FROM materialization_job
       WHERE canonical_key = $2 AND data_version = $3
         AND status = 'failed'
         AND finished_at > NOW() - ($6 || ' milliseconds')::interval
     )
     ON CONFLICT (canonical_key, data_version)
     WHERE status IN ('queued', 'running')
     DO UPDATE SET priority = LEAST(materialization_job.priority, EXCLUDED.priority)
     RETURNING id`,
    [
      input.kind,
      input.canonicalKey,
      input.dataVersion,
      JSON.stringify(withBrand(input.descriptor)),
      input.priority ?? 5,
      MATERIALIZATION_FAILED_COOLDOWN_MS,
    ],
  );
  _onEnqueued?.();
  return rows[0]?.id ?? null;
}

export interface FailedCooldownInfo {
  lastError: string | null;
  lastFailedAt: Date;
  /** Milliseconds remaining before this key may be enqueued again. */
  cooldownRemainingMs: number;
}

/**
 * Look up whether the most recent job for (canonicalKey, dataVersion) is a
 * terminal failure still inside its cool-down window. Used by read-through
 * to fail fast with a distinguishable, bounded error instead of enqueuing
 * into the same dead end or waiting the full timeout for a job that will
 * never be created.
 */
export async function getFailedCooldown(
  canonicalKey: string,
  dataVersion: string,
): Promise<FailedCooldownInfo | null> {
  const { rows } = await pool.query<{ lastError: string | null; finishedAt: Date | null }>(
    `SELECT last_error AS "lastError", finished_at AS "finishedAt"
     FROM materialization_job
     WHERE canonical_key = $1 AND data_version = $2 AND status = 'failed'
     ORDER BY finished_at DESC NULLS LAST
     LIMIT 1`,
    [canonicalKey, dataVersion],
  );
  const row = rows[0];
  if (!row || !row.finishedAt) return null;
  const elapsedMs = Date.now() - row.finishedAt.getTime();
  const cooldownRemainingMs = MATERIALIZATION_FAILED_COOLDOWN_MS - elapsedMs;
  if (cooldownRemainingMs <= 0) return null;
  return { lastError: row.lastError, lastFailedAt: row.finishedAt, cooldownRemainingMs };
}

export interface ClaimJobInput {
  workerId: string;
  leaseDurationMs?: number;
}

/**
 * Atomically claim one ready job using FOR UPDATE SKIP LOCKED.
 * Returns null when no job is available.
 */
/**
 * Brand isolation: dev and prod share this queue. A worker claims ONLY jobs in
 * the namespaces of the brands this deployment holds (brand-context.ts
 * heldNamespacesSql) — never another deployment's.
 */
export async function claimNextJob(input: ClaimJobInput): Promise<JobRow | null> {
  const leaseDurationMs = input.leaseDurationMs ?? 120_000; // 2 minutes default
  const client = await connectGuarded(pool, "materializations/store");
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<JobRow>(
      `SELECT
         id, kind, canonical_key AS "canonicalKey", data_version AS "dataVersion",
         descriptor, priority, status, attempts, available_at AS "availableAt",
         lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
         last_error AS "lastError", queued_at AS "queuedAt",
         started_at AS "startedAt", finished_at AS "finishedAt"
       FROM materialization_job
       WHERE status = 'queued' AND available_at <= NOW()
         AND ${heldNamespacesSql("canonical_key")}
       ORDER BY priority ASC, queued_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }
    const job = rows[0]!;
    const leaseExpiry = new Date(Date.now() + leaseDurationMs).toISOString();
    const { rows: claimedRows } = await client.query<JobRow>(
      `UPDATE materialization_job
       SET status = 'running', attempts = attempts + 1,
           lease_owner = $1, lease_expires_at = $2, started_at = NOW()
       WHERE id = $3
       RETURNING
         id, kind, canonical_key AS "canonicalKey", data_version AS "dataVersion",
         descriptor, priority, status, attempts, available_at AS "availableAt",
         lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
         last_error AS "lastError", queued_at AS "queuedAt",
         started_at AS "startedAt", finished_at AS "finishedAt"`,
      [input.workerId, leaseExpiry, job.id],
    );
    await client.query("COMMIT");
    return claimedRows[0] ?? null;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Claim one specific queued job. This is used by a cold reader to help execute
 * the durable job it just enqueued instead of bypassing the queue with a direct
 * upstream fetch. Across processes, only one caller can win the row lock.
 */
export async function claimJobByKey(
  canonicalKey: string,
  dataVersion: string,
  input: ClaimJobInput,
): Promise<JobRow | null> {
  const leaseDurationMs = input.leaseDurationMs ?? 600_000;
  const client = await connectGuarded(pool, "materializations/store");
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<JobRow>(
      `SELECT
         id, kind, canonical_key AS "canonicalKey", data_version AS "dataVersion",
         descriptor, priority, status, attempts, available_at AS "availableAt",
         lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
         last_error AS "lastError", queued_at AS "queuedAt",
         started_at AS "startedAt", finished_at AS "finishedAt"
       FROM materialization_job
       WHERE canonical_key = $1 AND data_version = $2 AND ${heldNamespacesSql("canonical_key")}
         AND status = 'queued' AND available_at <= NOW()
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
      [canonicalKey, dataVersion],
    );
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return null;
    }
    const job = rows[0]!;
    const leaseExpiry = new Date(Date.now() + leaseDurationMs).toISOString();
    const { rows: claimedRows } = await client.query<JobRow>(
      `UPDATE materialization_job
       SET status = 'running', attempts = attempts + 1,
           lease_owner = $1, lease_expires_at = $2, started_at = NOW()
       WHERE id = $3
       RETURNING
         id, kind, canonical_key AS "canonicalKey", data_version AS "dataVersion",
         descriptor, priority, status, attempts, available_at AS "availableAt",
         lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
         last_error AS "lastError", queued_at AS "queuedAt",
         started_at AS "startedAt", finished_at AS "finishedAt"`,
      [input.workerId, leaseExpiry, job.id],
    );
    await client.query("COMMIT");
    return claimedRows[0] ?? null;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Mark a running job succeeded. */
export async function succeedJob(claim: LeaseClaim): Promise<boolean> {
  if (!claim.leaseOwner) return false;
  const { rowCount } = await pool.query(
    `UPDATE materialization_job
     SET status = 'succeeded', finished_at = NOW(), lease_owner = NULL, lease_expires_at = NULL
     WHERE id = $1 AND status = 'running'
       AND lease_owner = $2 AND attempts = $3 AND lease_expires_at >= NOW()`,
    [claim.id, claim.leaseOwner, claim.attempts],
  );
  return (rowCount ?? 0) === 1;
}

/** Mark a running job failed, with backoff for retry. */
export async function failJob(
  claim: LeaseClaim,
  error: string,
  retryBackoffMs = 30_000,
): Promise<boolean> {
  if (!claim.leaseOwner) return false;
  const maxAttempts = MATERIALIZATION_MAX_ATTEMPTS;
  const { rowCount } = await pool.query(
    `UPDATE materialization_job
     SET status = CASE WHEN attempts >= $1 THEN 'failed' ELSE 'queued' END,
         last_error = $2,
         available_at = CASE WHEN attempts >= $1 THEN NOW() ELSE NOW() + ($3 || ' milliseconds')::interval END,
         finished_at = CASE WHEN attempts >= $1 THEN NOW() ELSE NULL END,
         lease_owner = NULL, lease_expires_at = NULL
      WHERE id = $4 AND status = 'running'
        AND lease_owner = $5 AND attempts = $6 AND lease_expires_at >= NOW()`,
    [maxAttempts, error, retryBackoffMs, claim.id, claim.leaseOwner, claim.attempts],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * Put a claimed job back exactly as it was — queued, the attempt not counted,
 * no error recorded — for the deployment that owns it (brand isolation: a
 * worker that finds it holds another brand's job never fails or computes it).
 */
export async function releaseJob(claim: LeaseClaim): Promise<boolean> {
  if (!claim.leaseOwner) return false;
  const { rowCount } = await pool.query(
    `UPDATE materialization_job
     SET status = 'queued', attempts = GREATEST(attempts - 1, 0), started_at = NULL,
         lease_owner = NULL, lease_expires_at = NULL
      WHERE id = $1 AND status = 'running' AND lease_owner = $2 AND attempts = $3`,
    [claim.id, claim.leaseOwner, claim.attempts],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * Recover expired running leases — reset to queued so workers can reclaim.
 * Called once at worker startup and periodically.
 */
export async function recoverExpiredLeases(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE materialization_job
     SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL, started_at = NULL
     WHERE status = 'running' AND lease_expires_at < NOW()`,
  );
  const count = rowCount ?? 0;
  if (count > 0) {
    logger.info({ count }, "Recovered expired materialization job leases");
  }
  return count;
}

/** Check if an active (queued/running) job exists for this key+version. */
export async function hasActiveJob(canonicalKey: string, dataVersion: string): Promise<boolean> {
  const { rows } = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM materialization_job
       WHERE canonical_key = $1 AND data_version = $2
         AND status IN ('queued', 'running')
     ) AS exists`,
    [canonicalKey, dataVersion],
  );
  return rows[0]?.exists ?? false;
}

/** Get status summary for a board (aggregate view across its endpoints). */
export interface SnapshotStatusSummary {
  canonicalKey: string;
  dataVersion: string | null;
  businessDate: string | null;
  computedAt: Date | null;
  freshnessClass: string | null;
  isStale: boolean;
  isComputing: boolean;
  /** Most recent terminal-failure error for this key, if any (T5). Additive. */
  lastError: string | null;
  /** When that failure finished, if any (T5). Additive. */
  lastFailedAt: Date | null;
}

export async function getSnapshotStatus(
  canonicalKeys: string[],
  currentDataVersion: string,
): Promise<SnapshotStatusSummary[]> {
  if (canonicalKeys.length === 0) return [];

  // Get latest snapshot per key
  const { rows: snapRows } = await pool.query<{
    canonicalKey: string;
    dataVersion: string;
    businessDate: string | null;
    computedAt: Date;
    freshnessClass: string;
  }>(
    `SELECT DISTINCT ON (canonical_key)
       canonical_key AS "canonicalKey", data_version AS "dataVersion",
       business_date AS "businessDate", computed_at AS "computedAt",
       freshness_class AS "freshnessClass"
     FROM materialization_snapshot
      WHERE canonical_key = ANY($1::text[])
     ORDER BY canonical_key, published_at DESC`,
    [canonicalKeys],
  );

  // Get active jobs per key for currentDataVersion
  const { rows: jobRows } = await pool.query<{ canonicalKey: string }>(
    `SELECT DISTINCT canonical_key AS "canonicalKey"
     FROM materialization_job
     WHERE canonical_key = ANY($1::text[]) AND data_version = $2
       AND status IN ('queued', 'running')`,
    [canonicalKeys, currentDataVersion],
  );

  // Most recent terminal failure per key, for currentDataVersion (T5).
  const { rows: failedRows } = await pool.query<{
    canonicalKey: string;
    lastError: string | null;
    lastFailedAt: Date | null;
  }>(
    `SELECT DISTINCT ON (canonical_key)
       canonical_key AS "canonicalKey", last_error AS "lastError", finished_at AS "lastFailedAt"
     FROM materialization_job
     WHERE canonical_key = ANY($1::text[]) AND data_version = $2 AND status = 'failed'
     ORDER BY canonical_key, finished_at DESC NULLS LAST`,
    [canonicalKeys, currentDataVersion],
  );

  const snapMap = new Map(snapRows.map((r) => [r.canonicalKey, r]));
  const computingSet = new Set(jobRows.map((r) => r.canonicalKey));
  const failedMap = new Map(failedRows.map((r) => [r.canonicalKey, r]));

  return canonicalKeys.map((key) => {
    const snap = snapMap.get(key);
    const failed = failedMap.get(key);
    return {
      canonicalKey: key,
      dataVersion: snap?.dataVersion ?? null,
      businessDate: snap?.businessDate ?? null,
      computedAt: snap?.computedAt ?? null,
      freshnessClass: snap?.freshnessClass ?? null,
      isStale: snap != null && snap.dataVersion !== currentDataVersion,
      isComputing: computingSet.has(key),
      lastError: failed?.lastError ?? null,
      lastFailedAt: failed?.lastFailedAt ?? null,
    };
  });
}
