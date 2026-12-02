/**
 * Materializations feature — public surface.
 *
 * Provides durable versioned snapshot materialization for v3 board API responses.
 *
 * Consumers:
 *   - app.ts: imports ensureMaterializationSchema + startMaterializationWorker
 *   - routes/index.ts: replaces v3Router with the read-through caching proxy
 *   - Pulse/Digest: use registerHandler to attach their own compute kinds
 *
 * Architecture:
 *   Postgres (snapshot registry + job queue) + Object Storage (payload bytes).
 *   Read-through: exact-version hit → serve; stale hit → serve + enqueue refresh;
 *   cold miss → coalesced fetch → publish → serve.
 */

// ── Schema ─────────────────────────────────────────────────────────────────────
export { ensureMaterializationSchema } from "./schema.js";

// ── Worker lifecycle ───────────────────────────────────────────────────────────
export {
  startMaterializationWorker,
  stopMaterializationWorker,
  registerHandler,
  runJobForKey,
} from "./worker.js";

// ── Read-through API ───────────────────────────────────────────────────────────
export { readThrough, readDataServiceJson } from "./read-through.js";

// ── Data version ───────────────────────────────────────────────────────────────
export {
  fetchDataVersion,
  clearDataVersionCache,
  type DataVersionInfo,
} from "./data-version.js";
export {
  getPinnedDataVersion,
  withPinnedDataVersion,
  withCurrentDataVersion,
} from "./version-context.js";

// ── Snapshot registry (for Pulse/Digest integration) ──────────────────────────
export {
  getSnapshot,
  getSnapshots,
  getActiveJobPairs,
  getLatestSnapshot,
  publishSnapshot,
  publishSnapshotForLease,
  enqueueJob,
  enqueueJobIfSnapshotMissing,
  getFailedCooldown,
  hasActiveJob,
  getSnapshotStatus,
  claimNextJob,
  claimJobByKey,
  succeedJob,
  failJob,
  recoverExpiredLeases,
  type SnapshotProjector,
  type MaterializationTransaction,
  type FailedCooldownInfo,
} from "./store.js";

// ── Object Store ───────────────────────────────────────────────────────────────
export { InMemoryPayloadStore, sha256Hex } from "./object-store.js";
export type { PayloadStore } from "./object-store.js";

// ── Board catalog / warming ────────────────────────────────────────────────────
export {
  BOARD_CATALOG,
  buildCanonicalKey,
  getBoardWarmEndpoints,
  getBoardWarmEndpointsForDataVersion,
  enqueueWarmingJobs,
} from "./board-catalog.js";

// ── Scheduled-consumer catalog (boards + pulses on one scheduler) ─────────────
export {
  allConsumers,
  consumerBySlug,
  pulseConsumerSlug,
  buildSortedQuery,
  PULSE_SLUG_PREFIX,
  type ScheduledConsumer,
  type ConsumerKind,
  type ConsumerCadence,
} from "./consumer-catalog.js";

// ── Routes ─────────────────────────────────────────────────────────────────────
export { v3Router, scheduleTickRouter, timingSafeTokenEquals } from "./routes.js";

// ── Priority lanes ───────────────────────────────────────────────────────────
export { PRIORITY } from "./priorities.js";

// ── Board generations (for status surfaces / future consumers) ────────────────
export {
  beginGeneration,
  getGeneration,
  getLatestCompleteGeneration,
  getBuildingGeneration,
  getBuildingGenerationForWindow,
  getLastFailedGeneration,
  tryCompleteGeneration,
  failGeneration,
  findBuildingGenerationsContainingKey,
  onSnapshotPublished,
  getBoardReadiness,
  type GenerationRow,
  type BoardReadiness,
} from "./generations.js";

// ── Refresh scheduler (DB-claimed schedule authority) ──────────────────────────
export {
  cadenceFor,
  windowKeyFor,
  nextDueAt,
  claimWindow,
  satisfyWindow,
  releaseWindow,
  getRefreshWindow,
  getLatestRefreshWindow,
  runDueWindows,
  startBoardRefreshScheduler,
  stopBoardRefreshScheduler,
  backgroundTimersEnabled,
  type Cadence,
  type Trigger,
  type WindowOutcome,
  type RefreshWindowRow,
  type BoardWindowResult,
} from "./scheduler.js";

// ── IST calendar helpers ────────────────────────────────────────────────────
export { istDateKey, istHourWindowKey, istHour, currentIstHour } from "./ist-time.js";
