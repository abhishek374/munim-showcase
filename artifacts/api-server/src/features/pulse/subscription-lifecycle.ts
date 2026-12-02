/**
 * Pulse ↔ subscription lifecycle.
 *
 * Deactivating a pulse sets its subscriptions inactive but PRESERVES them;
 * reactivating restores the previous audience and send time. A pulse with
 * zero subscriptions never sends (the scheduler only dispatches enabled,
 * channel-linked rows).
 */
import { eq, and, isNotNull } from "drizzle-orm";
import { db, pulseSubscription } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { reloadSubscription } from "./scheduler.js";

// Single source of truth for the registry id ↔ reportType code mapping lives
// in report-meta.ts; re-exported here for existing callers.
export { reportTypeForRegistryId } from "./report-meta.js";

/**
 * Mark every subscription of a pulse inactive (rows preserved).
 * Returns the number of subscriptions deactivated.
 */
export async function deactivatePulseSubscriptions(reportType: string): Promise<number> {
  const rows = await db
    .update(pulseSubscription)
    .set({ enabled: false, updatedAt: new Date() })
    .where(
      and(
        eq(pulseSubscription.reportType, reportType),
        eq(pulseSubscription.enabled, true),
      ),
    )
    .returning({ id: pulseSubscription.id });

  for (const r of rows) {
    reloadSubscription(r.id).catch((err) => {
      logger.error({ err, id: r.id }, "Scheduler reload failed after pulse deactivate");
    });
  }
  logger.info({ reportType, count: rows.length }, "Pulse subscriptions deactivated (preserved)");
  return rows.length;
}

/**
 * Restore a pulse's previous audience: re-enable all channel-linked
 * subscriptions of the reportType. Legacy rows (no channel) stay off.
 * Returns the number of subscriptions restored.
 */
export async function reactivatePulseSubscriptions(reportType: string): Promise<number> {
  const rows = await db
    .update(pulseSubscription)
    .set({ enabled: true, pausedUntil: null, updatedAt: new Date() })
    .where(
      and(
        eq(pulseSubscription.reportType, reportType),
        eq(pulseSubscription.enabled, false),
        isNotNull(pulseSubscription.channelId),
      ),
    )
    .returning({ id: pulseSubscription.id });

  for (const r of rows) {
    reloadSubscription(r.id).catch((err) => {
      logger.error({ err, id: r.id }, "Scheduler reload failed after pulse reactivate");
    });
  }
  logger.info({ reportType, count: rows.length }, "Pulse subscriptions restored");
  return rows.length;
}
