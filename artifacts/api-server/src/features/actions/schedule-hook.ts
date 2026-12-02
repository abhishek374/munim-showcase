/**
 * Scheduling for the background pass — rides on the refresh scheduler's
 * claim mechanism (materializations/scheduler.ts), not a new job-runner.
 *
 * refresh_window's PK is (board_slug, cadence, window_key) with the slug as
 * opaque text, so "actions:investigate" claims exactly like a board does:
 * across any number of replicas, restarts or ticks, one claim per IST day
 * wins and runs the pass. A second lane keyed by the dataVersion opens a
 * pass as soon as new data lands (and on a fresh database, right away — the
 * ledger starts empty) — the same "a version change earlier also opens the
 * window" rule the boards use.
 *
 * The pass is fire-and-forget from the tick (it can take a minute); the
 * window is satisfied when it finishes and released if it throws, so the
 * next tick can retry. ACTIONS_INVESTIGATION=off disables both lanes.
 */
import { logger } from "../../lib/logger.js";
import { claimWindow, releaseWindow, satisfyWindow } from "../materializations/scheduler.js";
import { istDateKey, istHour } from "../materializations/ist-time.js";
import { latestLedgerDataVersion } from "./insight-ledger.js";
import { runActionsInvestigationPass } from "./background-pass.js";

export const ACTIONS_WINDOW_SLUG = "actions:investigate";
const DAILY_DUE_HOUR_IST = 6;

function enabled(): boolean {
  const flag = (process.env.ACTIONS_INVESTIGATION ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  // Inert under vitest unless asked for by name: the scheduler suites are
  // DB-backed and must not start an RCA pass as a side effect of a tick.
  if (process.env.NODE_ENV === "test" && flag !== "on") return false;
  return true;
}

async function runClaimed(cadence: "daily" | "version", windowKey: string, claimedBy: string): Promise<void> {
  try {
    const report = await runActionsInvestigationPass();
    await satisfyWindow(ACTIONS_WINDOW_SLUG, cadence, windowKey, report.boards.some((b) => b.error) ? "failed" : "refreshed");
  } catch (err) {
    logger.warn({ err, cadence, windowKey }, "actions-pass: failed — releasing claim for retry");
    await releaseWindow(ACTIONS_WINDOW_SLUG, cadence, windowKey, claimedBy).catch(() => undefined);
  }
}

export async function runActionsWindowsIfDue(now: Date, claimedBy: string, currentDataVersion: string | null): Promise<void> {
  if (!enabled()) return;

  if (istHour(now) >= DAILY_DUE_HOUR_IST) {
    const key = istDateKey(now);
    if (await claimWindow(ACTIONS_WINDOW_SLUG, "daily", key, claimedBy)) {
      logger.info({ key }, "actions-pass: daily window claimed");
      void runClaimed("daily", key, claimedBy);
      return;
    }
  }

  if (currentDataVersion) await runVersionLane(currentDataVersion, claimedBy);
}

/**
 * The data-version lane: one pass per data version, across every replica
 * (the claim) and within this process (runActionsInvestigationPass shares an
 * in-flight pass). Fire-and-forget once claimed. True when this call claimed.
 */
async function runVersionLane(currentDataVersion: string, claimedBy: string): Promise<boolean> {
  const seen = await latestLedgerDataVersion();
  if (seen === currentDataVersion) return false;
  if (!(await claimWindow(ACTIONS_WINDOW_SLUG, "version", currentDataVersion, claimedBy))) return false;
  logger.info({ dataVersion: currentDataVersion, seen }, "actions-pass: version window claimed");
  void runClaimed("version", currentDataVersion, claimedBy);
  return true;
}

/**
 * POST /api/brand/refresh just installed new data (brand-refresh.ts). Open the
 * version lane now instead of waiting for a scheduler tick — munim-dev runs
 * with MATERIALIZATION_SCHEDULER=off and DB_BACKGROUND_TIMERS=off, so no tick
 * ever comes and the ledger (investigations, look-backs, holistic patterns)
 * stayed on the old data until someone ran the pass by hand. A no-op with
 * ACTIONS_INVESTIGATION=off or without a data version; never throws.
 */
export async function runActionsAfterBrandRefresh(dataVersion: string | null, claimedBy = `brand-refresh:${process.pid}`): Promise<boolean> {
  if (!enabled() || !dataVersion) return false;
  try {
    return await runVersionLane(dataVersion, claimedBy);
  } catch (err) {
    logger.warn({ err, dataVersion }, "actions-pass: could not open the version lane after a brand refresh");
    return false;
  }
}
