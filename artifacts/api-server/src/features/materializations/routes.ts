/**
 * Materialization routes for the /api/v3/* proxy.
 *
 * Replaces the thin pass-through in features/analytics/routes/v3.ts with a
 * read-through cache that:
 *   - Serves exact current-version snapshots with explicit response headers.
 *   - Enqueues refresh on miss and serves the last good snapshot while it runs.
 *   - On a true cold miss, waits on one coalesced computation.
 *   - Preserves Data Service non-2xx status and existing response body contract.
 *
 * Added routes (before the wildcard):
 *   GET  /api/v3/snapshot-status?board=<slug> — aggregate status for a board
 *   POST /api/v3/snapshot-refresh             — check source and warm missing views
 *   GET  /api/v3/schedule/status              — per-board refresh schedule status
 *
 * POST /api/v3/schedule/tick (scheduleTickRouter, exported separately) is an
 * external trigger for the DB-claimed refresh schedule — a scheduled
 * job has no browser session, so it is shared-secret protected
 * instead of session-gated, and MUST be mounted before the session-gated
 * /v3 router in routes/index.ts.
 *
 * Existing route URL paths and response shapes are unchanged; snapshot-status
 * gains additive fields only (generation, schedule, dataAsOf).
 */
import { brandProxy } from "../../lib/brand-context.js";
import crypto from "crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import { logger } from "../../lib/logger.js";
import { readThrough, MaterializationCooldownError, SnapshotPayloadUnreadableError } from "./read-through.js";
import { fetchDataVersion } from "./data-version.js";
import { getSnapshotStatus } from "./store.js";
import {
  BOARD_CATALOG,
  buildCanonicalKey,
  enqueueWarmingJobs,
  getBoardWarmEndpointsForDataVersion,
} from "./board-catalog.js";
import {
  getLatestCompleteGeneration,
  getBuildingGeneration,
  getLastFailedGeneration,
} from "./generations.js";
import {
  cadenceFor,
  windowKeyFor,
  nextDueAt,
  getRefreshWindow,
  getLatestRefreshWindow,
  runDueWindows,
} from "./scheduler.js";

export const v3Router = Router();

// ── Allowed endpoint set (unchanged from original) ────────────────────────────

const ALLOWED = new Set([
  "meta",
  "trading/day",
  "trading/hour",
  "forecast/network",
  "forecast/stores",
  // Sales Deep Dive's Forecast accuracy tile (3-Oct-2026)
  "forecast/accuracy",
  // Sales Deep Dive's Next 12 months view (4-Oct-2026)
  "forecast/monthly",
  "sales/categories",
  "products/top",
  "products/movers",
  "customers/segments",
  "hourly/today",
  "products/status",
  "targets",
  "inventory/stat-band",
  "inventory/scorecard",
  "inventory/summary",
  "inventory/stockouts",
  "inventory/transfers",
  "inventory/cover",
  "inventory/dead-stock",
  // 8-Sep-2026: was only ever listed in analytics/routes/v3.ts, whose router is
  // not the one mounted at /api/v3 (this one is) - the Returns tile 404'd since
  // it shipped. Keep THIS list as the single allowlist.
  "inventory/return-exposure",
  "inventory/index",
  "inventory/ageing-gmroi",
  "product/catalog",
  "product/top-sellers",
  "product/winners-losers",
  "product/sku-maturity",
  "product/attributes",
  "product/demand-calendar",
  "product/exceptions",
  // Web Flow board
  "web-flow/stat-band",
  "web-flow/summary",
  "web-flow/rca",
  "web-flow/mobile-experience",
  "web-flow/site-health",
  "web-flow/search",
  "web-flow/payment-funnel",
  "web-flow/product-opportunities",
  "web-flow/journeys",
  // Input metrics — the founder's daily-question scorecard (WIP board)
  "inputs/scorecard",
]);

// ── Helper: normalise and sort query string ───────────────────────────────────

function sortedQuery(rawSearch: string): string {
  const params = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  return new URLSearchParams(entries).toString();
}

// ── /api/v3/snapshot-status?board=<slug> ─────────────────────────────────────

// Every open tab of a board polls this every 30 s (3 s while computing). Five
// tabs — one user with five windows, or five users — used to mean five
// identical fan-outs of ~8 DB queries plus a data-service call each, and any
// hiccup became a 502 that the board rendered as "unavailable". Now identical
// polls within STATUS_TTL_MS share one computation, and a failure after a
// previous success returns that answer marked stale instead of 502.
const STATUS_TTL_MS = 3_000;
type StatusCache = Map<string, { at: number; body: unknown }>;
const _statusCache: StatusCache = brandProxy((): StatusCache => new Map(), new Map() as StatusCache); // per brand (multi-brand)
const _statusInflight = brandProxy(() => new Map<string, Promise<unknown>>(), new Map<string, Promise<unknown>>()); // per brand (multi-brand)

function computeSnapshotStatus(board: string): Promise<unknown> {
  const cached = _statusCache.get(board);
  if (cached && Date.now() - cached.at < STATUS_TTL_MS) return Promise.resolve(cached.body);
  const running = _statusInflight.get(board);
  if (running) return running;
  const p = buildSnapshotStatus(board)
    .then((body) => {
      _statusCache.set(board, { at: Date.now(), body });
      return body;
    })
    .finally(() => _statusInflight.delete(board));
  _statusInflight.set(board, p);
  return p;
}

v3Router.get("/snapshot-status", async (req: Request, res: Response) => {
  const board = typeof req.query["board"] === "string" ? req.query["board"] : null;
  if (!board) {
    res.status(400).json({ error: "board query parameter is required" });
    return;
  }
  if (!BOARD_CATALOG[board]) {
    res.status(404).json({ error: `Unknown board slug: ${board}` });
    return;
  }
  try {
    res.json(await computeSnapshotStatus(board));
  } catch (err) {
    const last = _statusCache.get(board);
    if (last) {
      logger.warn({ err, board }, "snapshot-status failed — serving the last good answer as stale");
      res.json({ ...(last.body as Record<string, unknown>), stale: true, staleSince: new Date(last.at).toISOString() });
      return;
    }
    logger.error({ err }, "snapshot-status failed");
    res.status(502).json({ error: "Failed to fetch snapshot status" });
  }
});

async function buildSnapshotStatus(board: string): Promise<unknown> {
  {
    const { dataVersion, businessDate, freshness } = await fetchDataVersion();
    const endpoints = await getBoardWarmEndpointsForDataVersion(board, dataVersion);
    const canonicalKeys = endpoints.map((ep) => buildCanonicalKey(ep.path, ep.query));
    const statuses = await getSnapshotStatus(canonicalKeys, dataVersion);
    const refreshedTimes = statuses
      .map((status) => status.computedAt?.getTime() ?? 0)
      .filter((value) => value > 0);

    // Additive: generation/schedule status alongside the existing per-endpoint
    // summary (P1). Read-only — never gates the response above.
    const cadence = cadenceFor(board);
    const now = new Date();
    const windowKey = windowKeyFor(cadence, now);
    const [latestComplete, building, lastFailed, refreshWin, lastVersionWin] = await Promise.all([
      getLatestCompleteGeneration(board),
      getBuildingGeneration(board),
      getLastFailedGeneration(board),
      getRefreshWindow(board, cadence, windowKey),
      getLatestRefreshWindow(board, "version"),
    ]);
    const currentByKey = new Map(statuses.map((s) => [s.canonicalKey, s]));
    const missingCount = building
      ? building.requiredKeys.filter((key) => {
          const status = currentByKey.get(key);
          return !status || status.isStale || status.computedAt == null;
        }).length
      : 0;

    return {
      board,
      currentDataVersion: dataVersion,
      currentBusinessDate: businessDate,
      lastRefreshedAt:
        refreshedTimes.length > 0
          ? new Date(Math.max(...refreshedTimes)).toISOString()
          : null,
      endpoints: statuses,
      summary: {
        total: statuses.length,
        current: statuses.filter((s) => !s.isStale && s.computedAt != null).length,
        stale: statuses.filter((s) => s.isStale).length,
        missing: statuses.filter((s) => s.computedAt == null).length,
        computing: statuses.filter((s) => s.isComputing).length,
      },
      dataAsOf: businessDate,
      // Additive (d2c contract §1 "freshness"): how far a brand's data reaches
      // and when it was synced. Null in legacy mode; the board header stamps
      // "Data as of" from it and notes time after it as not synced yet.
      freshness: freshness ?? null,
      generation: {
        latestComplete: latestComplete
          ? {
              dataVersion: latestComplete.dataVersion,
              windowKey: latestComplete.windowKey,
              completedAt: latestComplete.completedAt ? latestComplete.completedAt.toISOString() : null,
            }
          : null,
        building: building
          ? {
              windowKey: building.windowKey,
              startedAt: building.startedAt.toISOString(),
              missing: missingCount,
              total: building.requiredKeys.length,
            }
          : null,
        lastFailure: lastFailed
          ? {
              windowKey: lastFailed.windowKey,
              error: lastFailed.lastError,
              at: lastFailed.completedAt ? lastFailed.completedAt.toISOString() : null,
            }
          : null,
      },
      schedule: {
        cadence,
        nextDueAt: nextDueAt(cadence, now).toISOString(),
        lastWindow: refreshWin
          ? {
              windowKey: refreshWin.windowKey,
              outcome: refreshWin.outcome,
              satisfiedAt: refreshWin.satisfiedAt ? refreshWin.satisfiedAt.toISOString() : null,
            }
          : null,
        // Additive (F3): the most recent data-arrival-triggered refresh,
        // independent of the calendar cadence above — windowKey here is the
        // dataVersion that opened it, not a date/hour.
        lastVersionRefresh: lastVersionWin
          ? {
              dataVersion: lastVersionWin.windowKey,
              outcome: lastVersionWin.outcome,
              satisfiedAt: lastVersionWin.satisfiedAt ? lastVersionWin.satisfiedAt.toISOString() : null,
            }
          : null,
      },
    };
  }
}

// ── POST /api/v3/snapshot-refresh ──────────────────────────────────────────────

v3Router.post("/snapshot-refresh", async (req: Request, res: Response) => {
  const board =
    typeof req.body?.board === "string"
      ? req.body.board
      : null;
  if (!board) {
    res.status(400).json({ error: "board is required" });
    return;
  }
  if (!BOARD_CATALOG[board]) {
    res.status(404).json({ error: `Unknown board slug: ${board}` });
    return;
  }

  try {
    // A force refresh means "check authoritative source metadata now". Existing
    // snapshots remain immutable; unchanged source data is already up to date.
    const { dataVersion, businessDate } = await fetchDataVersion(true);
    const result = await enqueueWarmingJobs(dataVersion, businessDate, {
      boardSlugs: [board],
      priority: 1,
      includeSingleFilterVariants: true,
      failOnDiscoveryError: true,
    });
    res.status(result.queued > 0 ? 202 : 200).json({
      board,
      currentDataVersion: dataVersion,
      currentBusinessDate: businessDate,
      queued: result.queued,
      totalViews: result.total,
      alreadyCurrent: result.queued === 0,
    });
  } catch (err) {
    logger.error({ err, board }, "snapshot-refresh failed");
    res.status(502).json({ error: "Failed to refresh board snapshots" });
  }
});

// ── GET /api/v3/schedule/status ──────────────────────────────────────────────
// Same auth as every other /api/v3 route — the session gate applied where
// v3Router is mounted in routes/index.ts.

v3Router.get("/schedule/status", async (_req: Request, res: Response) => {
  try {
    const { dataVersion } = await fetchDataVersion();
    const now = new Date();
    const boards = await Promise.all(
      Object.keys(BOARD_CATALOG).map(async (board) => {
        const cadence = cadenceFor(board);
        const windowKey = windowKeyFor(cadence, now);
        const [refreshWin, latestComplete, building, lastVersionWin] = await Promise.all([
          getRefreshWindow(board, cadence, windowKey),
          getLatestCompleteGeneration(board),
          getBuildingGeneration(board),
          getLatestRefreshWindow(board, "version"),
        ]);
        return {
          board,
          cadence,
          currentWindowKey: windowKey,
          window: refreshWin
            ? {
                claimedBy: refreshWin.claimedBy,
                claimedAt: refreshWin.claimedAt.toISOString(),
                satisfiedAt: refreshWin.satisfiedAt ? refreshWin.satisfiedAt.toISOString() : null,
                outcome: refreshWin.outcome,
              }
            : null,
          nextDueAt: nextDueAt(cadence, now).toISOString(),
          latestComplete: latestComplete
            ? {
                dataVersion: latestComplete.dataVersion,
                windowKey: latestComplete.windowKey,
                completedAt: latestComplete.completedAt ? latestComplete.completedAt.toISOString() : null,
              }
            : null,
          building: building
            ? { windowKey: building.windowKey, startedAt: building.startedAt.toISOString() }
            : null,
          // Additive (F3): the most recent data-arrival-triggered refresh,
          // independent of the calendar cadence above.
          lastVersionRefresh: lastVersionWin
            ? {
                dataVersion: lastVersionWin.windowKey,
                outcome: lastVersionWin.outcome,
                satisfiedAt: lastVersionWin.satisfiedAt ? lastVersionWin.satisfiedAt.toISOString() : null,
              }
            : null,
        };
      }),
    );
    res.json({ currentDataVersion: dataVersion, generatedAt: now.toISOString(), boards });
  } catch (err) {
    logger.error({ err }, "schedule-status failed");
    res.status(502).json({ error: "Failed to fetch schedule status" });
  }
});

// ── POST /api/v3/schedule/tick (mounted separately — see scheduleTickRouter) ──
//
// An external caller (a scheduled job) has no browser session, so
// this cannot go behind the session-gated /v3 mount. routes/index.ts mounts
// scheduleTickRouter at "/v3/schedule/tick" BEFORE the requireAuth-wrapped
// "/v3" mount so it is reachable without a session. Auth here is a shared
// secret instead: 401 whenever SCHEDULE_TICK_TOKEN is unset OR the caller's
// X-Schedule-Token header does not match it — never open by default.
export const scheduleTickRouter = Router();

// Exported so other shared-secret-protected schedule endpoints (e.g. the
// digest feature's own tick route) reuse the identical timing-safe check
// instead of a second copy — see digest/schedule-tick-router.ts.
export function timingSafeTokenEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

scheduleTickRouter.post("/", async (req: Request, res: Response) => {
  const expected = process.env.SCHEDULE_TICK_TOKEN;
  const provided = req.header("X-Schedule-Token");
  if (!expected || !provided || !timingSafeTokenEquals(expected, provided)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  try {
    const results = await runDueWindows({ trigger: "manual" });
    res.json({ triggeredAt: new Date().toISOString(), boards: results });
  } catch (err) {
    logger.error({ err }, "schedule-tick failed");
    res.status(502).json({ error: "Failed to run schedule tick" });
  }
});

// ── /api/v3/* wildcard proxy with read-through cache ─────────────────────────

v3Router.get("/*splat", async (req: Request, res: Response) => {
  const sub = req.path.replace(/^\/+/, "");
  if (!ALLOWED.has(sub)) {
    res.status(404).json({ error: `Unknown v3 endpoint: ${sub}` });
    return;
  }

  const rawSearch = new URL(req.url, "http://x").search;
  const query = sortedQuery(rawSearch);

  try {
    const { snapshot, isStale, payload } = await readThrough(sub, query);

    // Set response headers with version metadata
    res.setHeader("X-Data-Version", snapshot.dataVersion);
    if (snapshot.businessDate) res.setHeader("X-Data-As-Of", snapshot.businessDate);
    res.setHeader("X-Snapshot-Computed-At", snapshot.computedAt.toISOString());
    res.setHeader("X-Snapshot-Stale", isStale ? "true" : "false");
    res.setHeader("Content-Type", "application/json; charset=utf-8");

    // Send raw payload bytes (already JSON — avoids double-parse)
    res.status(200).send(payload);
  } catch (err) {
    // Do not silently bypass the durable queue: a direct fallback here would
    // recreate the exact thundering-herd computation this feature prevents.
    if (err instanceof MaterializationCooldownError) {
      // T5: this key just exhausted its retries — tell the client exactly
      // how long until it may be re-enqueued instead of the generic 5s.
      logger.warn(
        { sub, canonicalKey: err.canonicalKey, dataVersion: err.dataVersion, lastError: err.lastError },
        "Versioned snapshot unavailable — key is in a failure cool-down",
      );
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
      res.status(503).json({
        error: "Versioned data snapshot is temporarily unavailable",
        // Plain language for the tile — the `error` string above is the
        // machine contract and stays unchanged; `detail` is what a person
        // should read instead of the JSON (web api-v3 getJson lifts it).
        detail: `The latest data refresh for this view failed and no previous version is available on this server. It will be retried automatically in about ${Math.max(1, Math.ceil(err.retryAfterSeconds / 60))} min.`,
      });
      return;
    }
    if (err instanceof SnapshotPayloadUnreadableError) {
      // Every recent published row for this key names an object this
      // environment's payload store does not hold (published by the other
      // environment sharing this Neon, or corrupt). Not a transient fault
      // of the data service — say so, and do not point the client at a 5s
      // retry that cannot change the answer.
      logger.error({ err, sub, objectPath: err.snapshot.objectPath }, "Versioned snapshot unavailable — no readable snapshot in this environment");
      res.setHeader("Retry-After", "60");
      res.status(503).json({
        error: "Versioned data snapshot is temporarily unavailable",
        detail: "A previous version of this view exists but is not readable on this server yet. It will be rebuilt on the next refresh.",
      });
      return;
    }
    logger.error({ err, sub }, "Versioned snapshot unavailable");
    res.setHeader("Retry-After", "5");
    res.status(503).json({
      error: "Versioned data snapshot is temporarily unavailable",
      detail: "This view is being rebuilt and no previous version is available on this server yet. Try again in a moment.",
    });
  }
});
