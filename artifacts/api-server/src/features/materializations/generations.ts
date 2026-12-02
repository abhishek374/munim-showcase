/**
 * Board generation store — tracks completeness of a board's default endpoint
 * set at one data version, so a board can always be served from the last
 * COMPLETE generation instead of a partial mix of fresh and stale tiles.
 *
 * A generation is "complete" only once every one of its requiredKeys has a
 * published materialization_snapshot row at its data_version — see
 * tryCompleteGeneration. Completion is driven from two places:
 *   - worker.ts calls onSnapshotPublished after every successful publish, so
 *     completion is checked incrementally as each required key lands.
 *   - scheduler.ts's runDueWindows also begins/inspects generations when a
 *     refresh window is claimed.
 */
import { nsSlug, unNsSlug } from "./board-catalog.js";
import { pool } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { connectGuarded } from "../../lib/db-guard.js";
import {
  getSnapshots,
  getActiveJobPairs,
  getFailedCooldown,
  type FailedCooldownInfo,
} from "./store.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface GenerationRow {
  id: string;
  boardSlug: string;
  dataVersion: string;
  windowKey: string;
  cadence: string;
  requiredKeys: string[];
  status: string; // 'building' | 'complete' | 'failed'
  startedAt: Date;
  completedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

/** A row as callers see it: board_slug without its brand namespace (board-catalog.ts nsSlug). */
function fixRow(row: GenerationRow | undefined): GenerationRow | null {
  return row ? { ...row, boardSlug: unNsSlug(row.boardSlug) } : null;
}

const SELECT_COLUMNS = `
  id, board_slug AS "boardSlug", data_version AS "dataVersion",
  window_key AS "windowKey", cadence, required_keys AS "requiredKeys",
  status, started_at AS "startedAt", completed_at AS "completedAt",
  last_error AS "lastError", created_at AS "createdAt"
`;

// ── Lifecycle ────────────────────────────────────────────────────────────────

export interface BeginGenerationInput {
  boardSlug: string;
  dataVersion: string;
  windowKey: string;
  cadence: string;
  requiredKeys: string[];
}

/**
 * Start a generation, or return the existing row if one already exists for
 * this exact (boardSlug, dataVersion, windowKey) — the unique index makes
 * this idempotent under concurrent callers.
 */
export async function beginGeneration(input: BeginGenerationInput): Promise<GenerationRow> {
  const { rows } = await pool.query<GenerationRow>(
    `INSERT INTO board_generation
       (board_slug, data_version, window_key, cadence, required_keys)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (board_slug, data_version, window_key) DO NOTHING
     RETURNING ${SELECT_COLUMNS}`,
    [
      nsSlug(input.boardSlug),
      input.dataVersion,
      input.windowKey,
      input.cadence,
      JSON.stringify(input.requiredKeys),
    ],
  );
  if (rows[0]) return fixRow(rows[0])!;
  const existing = await getGeneration(input.boardSlug, input.dataVersion, input.windowKey);
  if (!existing) {
    // Should not happen — the INSERT only no-ops on a conflicting row.
    throw new Error(
      `beginGeneration: insert conflicted but no row found for ${input.boardSlug}@${input.dataVersion}/${input.windowKey}`,
    );
  }
  return existing;
}

export async function getGeneration(
  boardSlug: string,
  dataVersion: string,
  windowKey: string,
): Promise<GenerationRow | null> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE board_slug = $1 AND data_version = $2 AND window_key = $3
     LIMIT 1`,
    [nsSlug(boardSlug), dataVersion, windowKey],
  );
  return fixRow(rows[0]);
}

/** Most recently completed generation for a board, regardless of window. */
export async function getLatestCompleteGeneration(boardSlug: string): Promise<GenerationRow | null> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE board_slug = $1 AND status = 'complete'
     ORDER BY completed_at DESC NULLS LAST
     LIMIT 1`,
    [nsSlug(boardSlug)],
  );
  return fixRow(rows[0]);
}

/** The in-progress generation for a board, if any (most recently started). */
export async function getBuildingGeneration(boardSlug: string): Promise<GenerationRow | null> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE board_slug = $1 AND status = 'building'
     ORDER BY started_at DESC
     LIMIT 1`,
    [nsSlug(boardSlug)],
  );
  return fixRow(rows[0]);
}

/**
 * The 'building' generation for an EXACT (boardSlug, windowKey) pair,
 * regardless of data_version — used by the scheduler's stuck-window
 * reconciler (F2), which only knows the window it holds a claim on, not
 * which data_version the original claimant began a generation for.
 */
export async function getBuildingGenerationForWindow(
  boardSlug: string,
  windowKey: string,
): Promise<GenerationRow | null> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE board_slug = $1 AND window_key = $2 AND status = 'building'
     ORDER BY started_at DESC
     LIMIT 1`,
    [nsSlug(boardSlug), windowKey],
  );
  return fixRow(rows[0]);
}

/** Most recent terminal failure for a board, if any. */
export async function getLastFailedGeneration(boardSlug: string): Promise<GenerationRow | null> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE board_slug = $1 AND status = 'failed'
     ORDER BY completed_at DESC NULLS LAST
     LIMIT 1`,
    [nsSlug(boardSlug)],
  );
  return fixRow(rows[0]);
}

/**
 * Row-lock the generation, check every required key for a published
 * snapshot at its data_version, and flip it to 'complete' if all are
 * present. One transaction so a concurrent completer never double-completes
 * or races a fail. Returns whether THIS call completed it (false if it was
 * already complete/failed, or still missing required keys).
 */
export async function tryCompleteGeneration(id: string): Promise<boolean> {
  const client = await connectGuarded(pool, "materializations/generations");
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<GenerationRow>(
      `SELECT ${SELECT_COLUMNS} FROM board_generation WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const generation = rows[0];
    if (!generation || generation.status !== "building") {
      await client.query("ROLLBACK");
      return false;
    }

    const requiredKeys = generation.requiredKeys ?? [];
    if (requiredKeys.length > 0) {
      const { rows: countRows } = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM materialization_snapshot
         WHERE data_version = $1 AND canonical_key = ANY($2::text[])`,
        [generation.dataVersion, requiredKeys],
      );
      const present = Number(countRows[0]?.count ?? 0);
      if (present < requiredKeys.length) {
        await client.query("ROLLBACK");
        return false;
      }
    }

    await client.query(
      `UPDATE board_generation SET status = 'complete', completed_at = NOW() WHERE id = $1`,
      [id],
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

/** Mark a building generation terminally failed. No-op if not 'building'. */
export async function failGeneration(id: string, error: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE board_generation
     SET status = 'failed', last_error = $2, completed_at = NOW()
     WHERE id = $1 AND status = 'building'`,
    [id, error],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * Building generations, at a given data_version, whose required_keys include
 * canonicalKey. Used by worker.ts after every publish (to check completion)
 * and after every terminal job failure (to check whether a generation just
 * became unrecoverable). Bounded: only rows with status='building' at this
 * exact data_version match.
 */
export async function findBuildingGenerationsContainingKey(
  dataVersion: string,
  canonicalKey: string,
): Promise<GenerationRow[]> {
  const { rows } = await pool.query<GenerationRow>(
    `SELECT ${SELECT_COLUMNS} FROM board_generation
     WHERE data_version = $1 AND status = 'building'
       AND required_keys @> to_jsonb($2::text)`,
    [dataVersion, canonicalKey],
  );
  return rows.map((r) => fixRow(r)!);
}

/**
 * Called by worker.ts after every successful snapshot publish. Finds every
 * 'building' generation at this data_version that needed canonicalKey and
 * tries to complete each one. Returns the generations THIS call completed
 * (empty most of the time — a single publish only completes a generation
 * once every OTHER required key already landed too).
 */
export async function onSnapshotPublished(
  canonicalKey: string,
  dataVersion: string,
): Promise<GenerationRow[]> {
  let candidates: GenerationRow[];
  try {
    candidates = await findBuildingGenerationsContainingKey(dataVersion, canonicalKey);
  } catch (err) {
    logger.warn({ err, canonicalKey, dataVersion }, "onSnapshotPublished: candidate lookup failed");
    return [];
  }
  const completed: GenerationRow[] = [];
  for (const generation of candidates) {
    try {
      if (await tryCompleteGeneration(generation.id)) {
        completed.push(generation);
      }
    } catch (err) {
      logger.warn(
        { err, generationId: generation.id, canonicalKey, dataVersion },
        "onSnapshotPublished: tryCompleteGeneration failed",
      );
    }
  }
  return completed;
}

// ── Board readiness ─────────────────────────────────────────────────────────

export interface BoardReadiness {
  requiredKeys: string[];
  present: string[];
  missing: string[];
  inCooldown: Array<{ canonicalKey: string; cooldown: FailedCooldownInfo }>;
  computing: string[];
}

/**
 * Snapshot of how close a board is to a complete generation at dataVersion,
 * without requiring a board_generation row to exist yet. Read-only helper for
 * status surfaces (routes.ts) and future callers.
 */
export async function getBoardReadiness(
  boardSlug: string,
  requiredKeys: string[],
  dataVersion: string,
): Promise<BoardReadiness> {
  if (requiredKeys.length === 0) {
    return { requiredKeys, present: [], missing: [], inCooldown: [], computing: [] };
  }
  const pairs = requiredKeys.map((canonicalKey) => ({ canonicalKey, dataVersion }));
  const [present, computingKeys] = await Promise.all([
    getSnapshots(pairs).then((rows) => new Set(rows.map((row) => row.canonicalKey))),
    getActiveJobPairs(pairs).then((rows) => new Set(rows.map((row) => row.canonicalKey))),
  ]);
  const missing = requiredKeys.filter((key) => !present.has(key));
  const inCooldown: Array<{ canonicalKey: string; cooldown: FailedCooldownInfo }> = [];
  for (const canonicalKey of missing) {
    const cooldown = await getFailedCooldown(canonicalKey, dataVersion);
    if (cooldown) inCooldown.push({ canonicalKey, cooldown });
  }
  return {
    requiredKeys,
    present: [...present],
    missing,
    inCooldown,
    computing: [...computingKeys],
  };
}
