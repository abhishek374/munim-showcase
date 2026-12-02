/**
 * Board refresh scheduler — the DB-claimed schedule authority.
 *
 * Written for an autoscaled deployment: 0-3 replicas, scaling to zero when
 * idle. node-cron alone cannot coordinate a schedule across that — there is
 * no guarantee any particular process is even running when a window opens,
 * and if several replicas ARE running they'd all fire the same cron tick.
 * refresh_window (schema.ts) is the actual authority: claiming a window is
 * one `INSERT ... ON CONFLICT DO NOTHING RETURNING`, so across any number of
 * replicas, restarts, or redundant callers exactly one claim wins. Everything
 * else in this module — the in-process ticker, the startup catch-up, the
 * external POST /api/v3/schedule/tick — is just a way to CALL runDueWindows;
 * none of them are themselves the authority.
 *
 * Consumers: the loop iterates the consumer catalog (consumer-catalog.ts) —
 * boards from BOARD_CATALOG plus every registry pulse as "pulse:<id>" — so a
 * pulse's endpoint set is materialized on the same claimed windows, into the
 * same v3 snapshot namespace, as the boards'. Adding a consumer kind (alerts)
 * is a catalog mapper, not a scheduler change.
 *
 * Cadence:
 *   - 'hourly' consumers ("sales-hourly", "pulse:live"): window key is the IST
 *     hour ("2026-08-24T14"), and only produces a real refresh between IST
 *     10:00-21:00 inclusive (matching the data-service's nowHour bounds) —
 *     outside that range the window is satisfied 'unchanged' with zero compute.
 *   - every other consumer is 'daily': window key is the IST
 *     calendar date, due once IST time reaches 06:00.
 *   - 'version' is an additional lane, independent of the calendar due-gate:
 *     every tick also checks (via one cheap cached fetchDataVersion) whether
 *     the current dataVersion already has a complete generation; if not, it
 *     claims a window keyed by the dataVersion itself (so the claim is
 *     idempotent across replicas without needing a clock) and opens a
 *     generation right away instead of waiting for the next calendar
 *     boundary. This is the "a version change earlier also opens the
 *     window" case from the P1 brief — 06:00 IST is a latest-by, not an
 *     earliest-by.
 *
 * Data today is static demo data, so most ticks find a COMPLETE generation
 * already at the current dataVersion and satisfy the window 'unchanged' —
 * a couple of cheap SELECTs, no compute, by design (see the P1 brief).
 *
 * Robustness (F1-F3, added after initial review):
 *   - F1: if refreshBoardWindow throws after a fresh claim (e.g. the data
 *     service is down at 06:00 IST), the claim is released so the next tick
 *     can retry instead of the window being stuck claimed-but-unsatisfied
 *     for the rest of the day/hour.
 *   - F2: when a tick finds a window already claimed by someone else AND
 *     still unsatisfied, it reconciles: re-enqueues any of that generation's
 *     still-missing required keys (idempotent), tries to complete it, and
 *     fails it (+ the window) if every missing key is stuck in a failure
 *     cool-down. This recovers a generation whose original claimant died
 *     between beginGeneration and enqueueing, or whose completion hook
 *     never ran.
 *   - F3: the 'version' lane described above.
 */
import { knownBrandIds, runWithBrand } from "../../lib/brand-context.js";
import { pool } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { buildCanonicalKey, enqueueWarmingJobs, nsSlug, unNsSlug } from "./board-catalog.js";
import { allConsumers, consumerBySlug } from "./consumer-catalog.js";
import { enqueueJobIfSnapshotMissing } from "./store.js";
import { fetchDataVersion } from "./data-version.js";
import {
  beginGeneration,
  getLatestCompleteGeneration,
  getBuildingGeneration,
  getBuildingGenerationForWindow,
  tryCompleteGeneration,
  failGeneration,
  getBoardReadiness,
} from "./generations.js";
import { PRIORITY } from "./priorities.js";
import { getIstParts, istDateKey, istHourWindowKey, istHour, istWallClockToUtc } from "./ist-time.js";

export type Cadence = "daily" | "hourly" | "version";
export type Trigger = "tick" | "startup" | "manual";
export type WindowOutcome = "unchanged" | "refreshed" | "failed";

const DAILY_DUE_HOUR_IST = 6;
const HOURLY_COMPUTE_MIN_HOUR = 10;
const HOURLY_COMPUTE_MAX_HOUR = 21;

/**
 * Cadence for a consumer slug. Defined by the consumer catalog; the bare-slug
 * special case is kept so existing callers (and rows written before the
 * catalog existed) resolve identically.
 */
export function cadenceFor(slug: string): "daily" | "hourly" {
  return consumerBySlug(slug)?.cadence ?? (slug === "sales-hourly" ? "hourly" : "daily");
}

/**
 * Job priority for a consumer's default (required) keys — from the catalog,
 * DAILY_BATCH for an unknown slug. Keyed off the consumer (not the cadence
 * label) so it stays correct for the 'version' lane too.
 */
function requiredPriorityFor(slug: string): number {
  return consumerBySlug(slug)?.priority ?? PRIORITY.DAILY_BATCH;
}

export function windowKeyFor(cadence: "daily" | "hourly", now: Date = new Date()): string {
  return cadence === "hourly" ? istHourWindowKey(now) : istDateKey(now);
}

function inHourlyComputeRange(now: Date): boolean {
  const hour = istHour(now);
  return hour >= HOURLY_COMPUTE_MIN_HOUR && hour <= HOURLY_COMPUTE_MAX_HOUR;
}

function isDue(cadence: "daily" | "hourly", now: Date): boolean {
  if (cadence === "daily") return istHour(now) >= DAILY_DUE_HOUR_IST;
  // Hourly: always "due" to attempt — claimWindow's per-window uniqueness is
  // what makes repeated ticks within the same hour idempotent, not this gate.
  return true;
}

/** The next scheduled boundary for a calendar cadence, as a UTC Date. */
export function nextDueAt(cadence: "daily" | "hourly", now: Date = new Date()): Date {
  const { year, month, day, hour } = getIstParts(now);
  if (cadence === "hourly") {
    return istWallClockToUtc(year, month, day, hour + 1, 0);
  }
  if (hour < DAILY_DUE_HOUR_IST) {
    return istWallClockToUtc(year, month, day, DAILY_DUE_HOUR_IST, 0);
  }
  return istWallClockToUtc(year, month, day + 1, DAILY_DUE_HOUR_IST, 0);
}

// ── refresh_window claim/satisfy ──────────────────────────────────────────────

export interface RefreshWindowRow {
  boardSlug: string;
  cadence: string;
  windowKey: string;
  claimedBy: string;
  claimedAt: Date;
  satisfiedAt: Date | null;
  outcome: string | null;
}

const WINDOW_COLUMNS = `
  board_slug AS "boardSlug", cadence, window_key AS "windowKey",
  claimed_by AS "claimedBy", claimed_at AS "claimedAt",
  satisfied_at AS "satisfiedAt", outcome
`;

/**
 * Claim a window. Returns true only for the caller that wins the INSERT —
 * every other concurrent caller (any replica, any trigger) gets false and
 * must not redo the work.
 */
export async function claimWindow(
  boardSlug: string,
  cadence: Cadence,
  windowKey: string,
  claimedBy: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `INSERT INTO refresh_window (board_slug, cadence, window_key, claimed_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (board_slug, cadence, window_key) DO NOTHING
     RETURNING board_slug`,
    [nsSlug(boardSlug), cadence, windowKey, claimedBy],
  );
  return rows.length > 0;
}

/** Mark a claimed window satisfied. No-op (returns false) once already satisfied. */
export async function satisfyWindow(
  boardSlug: string,
  cadence: string,
  windowKey: string,
  outcome: WindowOutcome,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE refresh_window
     SET satisfied_at = NOW(), outcome = $4
     WHERE board_slug = $1 AND cadence = $2 AND window_key = $3 AND satisfied_at IS NULL`,
    [nsSlug(boardSlug), cadence, windowKey, outcome],
  );
  return (rowCount ?? 0) === 1;
}

/**
 * (F1) Release a claim so the next tick can retry it — used when
 * refreshBoardWindow throws after a fresh claim (e.g. the data service is
 * down). Only the exact claimant may release, and only while still
 * unsatisfied: a claim that raced to satisfied between the throw and this
 * call must not be deleted out from under its outcome.
 */
export async function releaseWindow(
  boardSlug: string,
  cadence: string,
  windowKey: string,
  claimedBy: string,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM refresh_window
     WHERE board_slug = $1 AND cadence = $2 AND window_key = $3
       AND claimed_by = $4 AND satisfied_at IS NULL`,
    [nsSlug(boardSlug), cadence, windowKey, claimedBy],
  );
  return (rowCount ?? 0) === 1;
}

export async function getRefreshWindow(
  boardSlug: string,
  cadence: string,
  windowKey: string,
): Promise<RefreshWindowRow | null> {
  const { rows } = await pool.query<RefreshWindowRow>(
    `SELECT ${WINDOW_COLUMNS} FROM refresh_window
     WHERE board_slug = $1 AND cadence = $2 AND window_key = $3`,
    [nsSlug(boardSlug), cadence, windowKey],
  );
  return rows[0] ? { ...rows[0], boardSlug: unNsSlug(rows[0].boardSlug) } : null;
}

export async function getLatestRefreshWindow(
  boardSlug: string,
  cadence: string,
): Promise<RefreshWindowRow | null> {
  const { rows } = await pool.query<RefreshWindowRow>(
    `SELECT ${WINDOW_COLUMNS} FROM refresh_window
     WHERE board_slug = $1 AND cadence = $2
     ORDER BY claimed_at DESC
     LIMIT 1`,
    [nsSlug(boardSlug), cadence],
  );
  return rows[0] ? { ...rows[0], boardSlug: unNsSlug(rows[0].boardSlug) } : null;
}

// ── Orchestrator ───────────────────────────────────────────────────────────────

export interface RunDueWindowsOptions {
  now?: Date;
  trigger: Trigger;
}

export interface BoardWindowResult {
  boardSlug: string;
  cadence: Cadence;
  windowKey: string;
  due: boolean;
  claimed: boolean;
  outcome: WindowOutcome | "building" | null;
}

/**
 * Evaluate every catalog consumer's due window (boards and pulses alike) and,
 * for whichever ones this call wins the claim on, either satisfy it
 * immediately (data unchanged, or outside the hourly compute range) or begin
 * a generation and enqueue its required jobs. Safe to call from any trigger,
 * any process, any number of concurrent replicas — claimWindow is the only
 * thing that decides who acts.
 */
export async function runDueWindows(options: RunDueWindowsOptions): Promise<BoardWindowResult[]> {
  // Multi-brand: every brand this deployment holds, one after another, each
  // inside its own brand context — its own data version, its own snapshot
  // keys and its own (namespaced) windows. Legacy / single: one brand, as before.
  const results: BoardWindowResult[] = [];
  for (const id of knownBrandIds()) {
    try {
      results.push(...(await runWithBrand(id, () => runDueWindowsForBrand(options))));
    } catch (err) {
      logger.warn({ err, brandId: id }, "runDueWindows: brand pass failed — other brands continue");
    }
  }
  return results;
}

async function runDueWindowsForBrand(options: RunDueWindowsOptions): Promise<BoardWindowResult[]> {
  const now = options.now ?? new Date();
  const claimedBy = `${options.trigger}:${process.pid}`;
  const results: BoardWindowResult[] = [];

  // F3: one cheap CACHED (non-forced) fetch, shared by every board's
  // version-arrival check below — this is the whole point of the lane being
  // cheap: it must not cost a forced upstream round-trip per board per tick.
  let currentDataVersion: string | null = null;
  try {
    const info = await fetchDataVersion();
    currentDataVersion = info.dataVersion;
  } catch (err) {
    logger.warn({ err }, "runDueWindows: cached fetchDataVersion failed — skipping version-arrival check this tick");
  }

  for (const consumer of allConsumers()) {
    const boardSlug = consumer.slug;
    const cadence = consumer.cadence;
    const windowKey = windowKeyFor(cadence, now);
    const due = isDue(cadence, now);

    if (!due) {
      results.push({ boardSlug, cadence, windowKey, due: false, claimed: false, outcome: null });
    } else {
      const claimed = await claimWindow(boardSlug, cadence, windowKey, claimedBy);
      if (!claimed) {
        // F2: someone else holds this window (an earlier tick, another
        // replica, or a version-lane claim from below on a prior tick).
        // Reconcile only if it is still unsatisfied — a satisfied window
        // needs nothing further and this stays a single cheap query.
        const outcome = await reconcileClaimedWindow(boardSlug, cadence, windowKey);
        results.push({ boardSlug, cadence, windowKey, due: true, claimed: false, outcome });
      } else if (cadence === "hourly" && !inHourlyComputeRange(now)) {
        // Outside the Sales Live compute window (before 10:00 / after 21:00
        // IST): satisfy the hour immediately, zero compute, matching the
        // data-service's own nowHour bounds.
        await satisfyWindow(boardSlug, cadence, windowKey, "unchanged");
        results.push({ boardSlug, cadence, windowKey, due: true, claimed: true, outcome: "unchanged" });
      } else {
        try {
          const outcome = await refreshBoardWindow(boardSlug, cadence, windowKey);
          results.push({ boardSlug, cadence, windowKey, due: true, claimed: true, outcome });
        } catch (err) {
          // F1: never leave a fresh claim stuck unsatisfied — release it so
          // the next tick (60s later) can retry. One cheap failed call
          // (e.g. the data service being down) is fine to repeat.
          logger.warn(
            { err, boardSlug, cadence, windowKey },
            "runDueWindows: failed to refresh board window — releasing claim for retry",
          );
          await releaseWindow(boardSlug, cadence, windowKey, claimedBy).catch((releaseErr) =>
            logger.warn(
              { err: releaseErr, boardSlug, cadence, windowKey },
              "Failed to release claim after refresh error",
            ),
          );
          results.push({ boardSlug, cadence, windowKey, due: true, claimed: true, outcome: null });
        }
      }
    }

    // F3: data-arrival trigger, independent of the calendar due-gate above.
    if (currentDataVersion) {
      const versionResult = await checkVersionArrival(boardSlug, currentDataVersion, claimedBy);
      if (versionResult) results.push(versionResult);
    }
  }

  // Actions-across-boards Phase 2/3 (HANDOFF §17): the budget-capped RCA
  // pass claims through this same refresh_window mechanism, under its own
  // opaque slug, on a daily lane and a data-version lane — one pass per
  // window across every replica, no second scheduler. Dynamic import: the
  // actions feature reads snapshots through read-through.ts, which sits
  // below this module in the import graph; a static import would be a cycle.
  void import("../actions/schedule-hook.js")
    .then((m) => m.runActionsWindowsIfDue(now, claimedBy, currentDataVersion))
    .catch((err) => logger.warn({ err }, "runDueWindows: actions investigation lane failed"));

  return results;
}

/**
 * (F3) If the board has no complete (and no in-flight) generation at the
 * current dataVersion, claim a 'version' window keyed by the dataVersion
 * itself (idempotent across replicas via the same PK-conflict mechanism as
 * the calendar cadence — no clock needed) and begin/refresh it. Returns null
 * when there is nothing to do (already current, or already building) so the
 * common case costs exactly the two cheap lookups below.
 */
async function checkVersionArrival(
  boardSlug: string,
  currentDataVersion: string,
  claimedBy: string,
): Promise<BoardWindowResult | null> {
  const latestComplete = await getLatestCompleteGeneration(boardSlug);
  if (latestComplete?.dataVersion === currentDataVersion) return null;

  const building = await getBuildingGeneration(boardSlug);
  if (building?.dataVersion === currentDataVersion) return null;

  const windowKey = currentDataVersion;
  const cadence: Cadence = "version";
  const claimed = await claimWindow(boardSlug, cadence, windowKey, claimedBy);
  if (!claimed) {
    const outcome = await reconcileClaimedWindow(boardSlug, cadence, windowKey);
    return { boardSlug, cadence, windowKey, due: true, claimed: false, outcome };
  }

  try {
    // refreshBoardWindow re-derives the current dataVersion (and
    // businessDate) itself via its own forced fetchDataVersion(true) —
    // deliberately not threading currentDataVersion through, so this always
    // acts on the freshest value even in the narrow race where data changes
    // again between the cached fetch above and this call.
    const outcome = await refreshBoardWindow(boardSlug, cadence, windowKey);
    return { boardSlug, cadence, windowKey, due: true, claimed: true, outcome };
  } catch (err) {
    logger.warn(
      { err, boardSlug, windowKey },
      "runDueWindows: version-arrival refresh failed — releasing claim for retry",
    );
    await releaseWindow(boardSlug, cadence, windowKey, claimedBy).catch((releaseErr) =>
      logger.warn({ err: releaseErr, boardSlug, windowKey }, "Failed to release version claim after refresh error"),
    );
    return { boardSlug, cadence, windowKey, due: true, claimed: true, outcome: null };
  }
}

/**
 * (F2) A window is claimed by someone (any trigger, any process, any prior
 * tick) but still unsatisfied. If that claimant never got as far as
 * beginning a generation, there is nothing to reconcile yet — leave it for
 * a later tick. If a 'building' generation exists for this exact window,
 * nudge it forward: re-enqueue any still-missing required key (idempotent —
 * enqueueJobIfSnapshotMissing already short-circuits on an existing
 * snapshot, an active job, or a cool-down), try to complete it, and fail it
 * (+ satisfy the window 'failed') if every missing key is stuck in a
 * failure cool-down and can therefore never complete on its own.
 */
async function reconcileClaimedWindow(
  boardSlug: string,
  cadence: Cadence,
  windowKey: string,
): Promise<WindowOutcome | "building" | null> {
  const win = await getRefreshWindow(boardSlug, cadence, windowKey);
  if (!win || win.satisfiedAt) return null;

  const generation = await getBuildingGenerationForWindow(boardSlug, windowKey);
  if (!generation) return null;

  const defaultEndpoints = consumerBySlug(boardSlug)?.endpoints ?? [];
  const requiredPriority = requiredPriorityFor(boardSlug);
  for (const key of generation.requiredKeys) {
    const ep = defaultEndpoints.find((candidate) => buildCanonicalKey(candidate.path, candidate.query) === key);
    await enqueueJobIfSnapshotMissing({
      kind: "v3-endpoint",
      canonicalKey: key,
      dataVersion: generation.dataVersion,
      descriptor: { path: ep?.path ?? "", query: ep?.query ?? "", boardSlug, businessDate: null },
      priority: requiredPriority,
    }).catch((err) => logger.warn({ err, boardSlug, key }, "Reconcile: re-enqueue of a missing key failed"));
  }

  if (await tryCompleteGeneration(generation.id)) {
    await satisfyWindow(boardSlug, cadence, windowKey, "refreshed");
    return "refreshed";
  }

  // Bounded: at most requiredKeys.length getFailedCooldown lookups, via the
  // same getBoardReadiness helper the status surfaces use.
  const readiness = await getBoardReadiness(boardSlug, generation.requiredKeys, generation.dataVersion);
  if (readiness.missing.length > 0 && readiness.missing.length === readiness.inCooldown.length) {
    const lastError = readiness.inCooldown[0]?.cooldown.lastError ?? "Required keys are in failure cool-down";
    if (await failGeneration(generation.id, lastError)) {
      await satisfyWindow(boardSlug, cadence, windowKey, "failed");
      return "failed";
    }
  }

  return "building";
}

async function refreshBoardWindow(
  boardSlug: string,
  cadence: Cadence,
  windowKey: string,
): Promise<WindowOutcome | "building"> {
  const { dataVersion, businessDate } = await fetchDataVersion(true);

  // Cheap path: the content-hashed dataVersion has not moved since the last
  // complete generation — mark the window satisfied and do no compute at
  // all. This is the common case with today's static demo data.
  const latestComplete = await getLatestCompleteGeneration(boardSlug);
  if (latestComplete && latestComplete.dataVersion === dataVersion) {
    await satisfyWindow(boardSlug, cadence, windowKey, "unchanged");
    return "unchanged";
  }

  const consumer = consumerBySlug(boardSlug);
  const defaultEndpoints = consumer?.endpoints ?? [];
  const requiredKeys = defaultEndpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));

  const generation = await beginGeneration({ boardSlug, dataVersion, windowKey, cadence, requiredKeys });

  // beginGeneration can return an ALREADY-terminal row if a concurrent path
  // (e.g. a manual snapshot-refresh, or this exact generation completing
  // between our check above and this insert) got there first — reflect that
  // instead of re-enqueueing finished work. satisfyWindow is idempotent
  // (only the first caller to mark a window satisfied wins), so this is safe
  // even if the completion hook already did it.
  if (generation.status === "complete") {
    await satisfyWindow(boardSlug, cadence, windowKey, "refreshed");
    return "refreshed";
  }
  if (generation.status === "failed") {
    await satisfyWindow(boardSlug, cadence, windowKey, "failed");
    return "failed";
  }

  const requiredPriority = requiredPriorityFor(boardSlug);
  for (const ep of defaultEndpoints) {
    await enqueueJobIfSnapshotMissing({
      kind: "v3-endpoint",
      canonicalKey: buildCanonicalKey(ep.path, ep.query),
      dataVersion,
      descriptor: { path: ep.path, query: ep.query, boardSlug, businessDate },
      priority: requiredPriority,
    });
  }

  // Filter/store variants are warmed too, but at background priority and
  // never counted in requiredKeys — a variant failing or lagging must never
  // block the board's default view from completing. Variants are a board
  // concept (per-store filters of a board's tiles); pulse consumers declare
  // exact keys and have nothing to variant-warm.
  if (consumer?.kind === "board") {
    void enqueueWarmingJobs(dataVersion, businessDate, {
      boardSlugs: [boardSlug],
      priority: PRIORITY.VARIANTS,
      includeSingleFilterVariants: true,
    }).catch((err) => logger.warn({ err, boardSlug }, "Scheduler: variant warming enqueue failed"));
  }

  return "building";
}

// ── In-process ticker + startup catch-up ────────────────────────────────────

const TICK_INTERVAL_MS = 60_000;
const STARTUP_CATCHUP_DELAY_MS = 5_000;

/**
 * DB_BACKGROUND_TIMERS=off is the soft-off for every timer that touches
 * Postgres while nobody is using the app: this ticker, the worker's 2s poll
 * and its lease recovery, and the session-store prune. Neon suspends after
 * 5 idle minutes; any of those timers alone keeps it awake (and billed) 24/7.
 * Jobs still run — the worker drains the queue whenever one is enqueued.
 */
export function backgroundTimersEnabled(): boolean {
  return (process.env.DB_BACKGROUND_TIMERS ?? "on").trim().toLowerCase() !== "off";
}

function schedulerEnabled(): boolean {
  if (!backgroundTimersEnabled()) return false;
  return (process.env.MATERIALIZATION_SCHEDULER ?? "on").trim().toLowerCase() !== "off";
}

let _tickTimer: ReturnType<typeof setInterval> | null = null;
let _startupTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Start the in-process scheduler: a short delay before one 'startup'
 * catch-up run (so login/metadata are not competing with it right at boot),
 * then a 60s ticker. Both are just convenience callers of runDueWindows —
 * refresh_window's claim is what actually prevents duplicate work, so this
 * is safe to call from every replica. MATERIALIZATION_SCHEDULER=off disables
 * both; the external POST /api/v3/schedule/tick endpoint still works either
 * way (e.g. driven by an external scheduled job instead).
 */
export function startBoardRefreshScheduler(): void {
  if (!schedulerEnabled()) {
    logger.info("Board refresh scheduler disabled (MATERIALIZATION_SCHEDULER=off or DB_BACKGROUND_TIMERS=off)");
    return;
  }
  if (_tickTimer || _startupTimer) {
    logger.warn("Board refresh scheduler already running — skipping duplicate start");
    return;
  }
  _startupTimer = setTimeout(() => {
    _startupTimer = null;
    runDueWindows({ trigger: "startup" }).catch((err) =>
      logger.warn({ err }, "Startup schedule catch-up failed"),
    );
  }, STARTUP_CATCHUP_DELAY_MS);
  _tickTimer = setInterval(() => {
    runDueWindows({ trigger: "tick" }).catch((err) => logger.warn({ err }, "Scheduler tick failed"));
  }, TICK_INTERVAL_MS);
  logger.info(
    { tickIntervalMs: TICK_INTERVAL_MS, startupDelayMs: STARTUP_CATCHUP_DELAY_MS },
    "Board refresh scheduler started",
  );
}

/** Stop the ticker/startup timer (tests / graceful shutdown). */
export function stopBoardRefreshScheduler(): void {
  if (_tickTimer) clearInterval(_tickTimer);
  if (_startupTimer) clearTimeout(_startupTimer);
  _tickTimer = null;
  _startupTimer = null;
}
