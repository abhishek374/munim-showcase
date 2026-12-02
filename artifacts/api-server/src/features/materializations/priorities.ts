/**
 * Materialization job priority lanes.
 *
 * claimNextJob orders by `priority ASC, queued_at ASC` (store.ts), so a lower
 * number is claimed first. These four lanes are the single source for every
 * priority value used across the feature — centralised so the relative
 * ordering (a user waiting always beats scheduled batch work, which always
 * beats filter-variant warming) is visible in one place instead of scattered
 * magic numbers.
 */
export const PRIORITY = {
  /** A live request is blocked on this exact job (read-through cold miss). */
  INTERACTIVE: 0,
  /** Scheduler-driven refresh for hourly-cadence boards (e.g. sales-hourly). */
  LIVE_HOURLY: 2,
  /** Scheduler-driven refresh for daily-cadence boards (everything else). */
  DAILY_BATCH: 5,
  /** Filter/store variant warming — never required for board completeness. */
  VARIANTS: 10,
} as const;

export type PriorityLane = (typeof PRIORITY)[keyof typeof PRIORITY];
