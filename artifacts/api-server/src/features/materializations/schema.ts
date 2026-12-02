/**
 * Idempotent DDL for materialization tables.
 *
 * Mirrors lib/db/src/schema/index.ts — keep in sync. Production deploys have
 * no drizzle-kit push step, so every statement is IF NOT EXISTS / ADD COLUMN
 * IF NOT EXISTS. Re-running on a live database is a safe no-op.
 */
import { pool } from "@workspace/db";
import { logger } from "../../lib/logger.js";

const STATEMENTS: string[] = [
  // ── materialization_snapshot ────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS "materialization_snapshot" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "canonical_key" text NOT NULL,
    "data_version" text NOT NULL,
    "business_date" date,
    "schema_version" integer NOT NULL DEFAULT 1,
    "content_type" text NOT NULL,
    "object_path" text NOT NULL,
    "content_hash" text NOT NULL,
    "byte_size" bigint NOT NULL,
    "computed_at" timestamp with time zone NOT NULL,
    "published_at" timestamp with time zone NOT NULL DEFAULT now(),
    "freshness_class" text NOT NULL DEFAULT 'live'
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "mat_snapshot_key_version_unique"
    ON "materialization_snapshot" ("canonical_key", "data_version")`,

  `CREATE INDEX IF NOT EXISTS "mat_snapshot_key_idx"
    ON "materialization_snapshot" ("canonical_key")`,

  `CREATE INDEX IF NOT EXISTS "mat_snapshot_version_idx"
    ON "materialization_snapshot" ("data_version")`,

  // ── materialization_job ─────────────────────────────────────────────────
  `CREATE TABLE IF NOT EXISTS "materialization_job" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "kind" text NOT NULL,
    "canonical_key" text NOT NULL,
    "data_version" text NOT NULL,
    "descriptor" jsonb NOT NULL,
    "priority" integer NOT NULL DEFAULT 5,
    "status" text NOT NULL DEFAULT 'queued',
    "attempts" integer NOT NULL DEFAULT 0,
    "available_at" timestamp with time zone NOT NULL DEFAULT now(),
    "lease_owner" text,
    "lease_expires_at" timestamp with time zone,
    "last_error" text,
    "queued_at" timestamp with time zone NOT NULL DEFAULT now(),
    "started_at" timestamp with time zone,
    "finished_at" timestamp with time zone
  )`,

  // Only one active job per canonical key + data version (partial unique)
  `CREATE UNIQUE INDEX IF NOT EXISTS "mat_job_key_version_active_unique"
    ON "materialization_job" ("canonical_key", "data_version")
    WHERE status IN ('queued', 'running')`,

  `CREATE INDEX IF NOT EXISTS "mat_job_status_available_idx"
    ON "materialization_job" ("status", "available_at")`,

  `CREATE INDEX IF NOT EXISTS "mat_job_key_idx"
    ON "materialization_job" ("canonical_key")`,

  // ── board_generation ────────────────────────────────────────────────────
  // One row per (board, dataVersion, windowKey) refresh attempt. A generation
  // is "complete" only once every one of its requiredKeys has a published
  // snapshot at dataVersion — see generations.ts tryCompleteGeneration.
  `CREATE TABLE IF NOT EXISTS "board_generation" (
    "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    "board_slug" text NOT NULL,
    "data_version" text NOT NULL,
    "window_key" text NOT NULL,
    "cadence" text NOT NULL,
    "required_keys" jsonb NOT NULL,
    "status" text NOT NULL DEFAULT 'building',
    "started_at" timestamp with time zone NOT NULL DEFAULT now(),
    "completed_at" timestamp with time zone,
    "last_error" text,
    "created_at" timestamp with time zone NOT NULL DEFAULT now()
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "board_generation_slug_version_window_unique"
    ON "board_generation" ("board_slug", "data_version", "window_key")`,

  `CREATE INDEX IF NOT EXISTS "board_generation_slug_status_completed_idx"
    ON "board_generation" ("board_slug", "status", "completed_at" DESC)`,

  // ── refresh_window ──────────────────────────────────────────────────────
  // The DB-claimed schedule authority. One row per (board, cadence, windowKey)
  // — created only once, by whichever process/replica wins the INSERT ...
  // ON CONFLICT DO NOTHING race. That claim is what makes the schedule safe
  // across Autoscale's zero-to-N replica churn and node-cron's per-process
  // nature: node-cron alone cannot coordinate across replicas or survive a
  // scale-to-zero restart, but a claimed row can.
  `CREATE TABLE IF NOT EXISTS "refresh_window" (
    "board_slug" text NOT NULL,
    "cadence" text NOT NULL,
    "window_key" text NOT NULL,
    "claimed_by" text NOT NULL,
    "claimed_at" timestamp with time zone NOT NULL DEFAULT now(),
    "satisfied_at" timestamp with time zone,
    "outcome" text,
    PRIMARY KEY ("board_slug", "cadence", "window_key")
  )`,
];

/**
 * Apply the materialization schema delta idempotently.
 * Throws on failure — the caller must not proceed without this.
 */
export async function ensureMaterializationSchema(): Promise<void> {
  for (const sql of STATEMENTS) {
    await pool.query(sql);
  }
  logger.info(
    "Materialization schema verified (snapshot, job, generation, refresh_window tables + indexes)",
  );
}
