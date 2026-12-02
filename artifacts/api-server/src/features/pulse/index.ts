/**
 * Pulse feature module — report builder, renderer, scheduler, and routes.
 *
 * Ownership:
 *   - Report data aggregation: features/pulse/report-builder.ts
 *   - PNG card rendering: features/pulse/report-renderer.ts
 *   - Cron scheduler: features/pulse/scheduler.ts
 *   - HTTP routes: features/pulse/routes/pulse-config.ts,
 *     features/pulse/routes/pulse-agent.ts, features/pulse/routes/subscriptions.ts
 *
 * Public API:
 *   - getNetworkSummaryData(), getStorePulseData() — from report-builder (async,
 *     backed by the Data Service via data-service-adapter.ts — the single
 *     source of truth)
 *   - renderReportCard(), buildCaption() — from report-renderer (async)
 *   - start(), reloadSubscription(), dispatchSubscription(), sendNow() — from scheduler
 */

export {
  getNetworkSummaryData,
  getStorePulseData,
  buildFounderMessage,
  buildManagerMessage,
} from "./report-builder.js";

export {
  type NetworkSummaryViewModel,
  type StorePulseViewModel,
  type PulseDataErrorKind,
  type Result,
} from "./data-service-adapter.js";

export {
  renderReportCard,
  buildCaption,
  renderAnswerCard,
} from "./report-renderer.js";

// Board tiles reuse the SAME answer-card resolve+render pair a pulse
// kind:"answer" card uses (see scheduler.ts's dispatch loop) — a board tile's
// cardSpec is structurally the same {..., answer: <ask result>} shape, so no
// second renderer is needed for "send this tile to WhatsApp" (board feature).
export { resolveAnswerTable, answerCardBuildable } from "./answer-card.js";

export {
  start as startScheduler,
  reloadSubscription,
  reloadPulse,
  dispatchSubscription,
  dispatchPulse,
  sendNow,
  isPulseKeyedDispatchEnabled,
} from "./scheduler.js";

export { default as pulseConfigRouter } from "./routes/pulse-config.js";
export { default as pulseAgentRouter } from "./routes/pulse-agent.js";
export { default as subscriptionsRouter } from "./routes/subscriptions.js";
export { default as channelsRouter } from "./routes/channels.js";
export { default as pulsesRouter } from "./routes/pulses.js";
export { default as pulseModelsRouter } from "./routes/pulse-models.js";
export { default as digestSubscriptionsRouter } from "./routes/digest-subscriptions.js";

export { seedFounderChannel } from "./channels.js";
export { migrateSubscriptionsToPulses } from "./pulse-store.js";
export { seedExamplePulses } from "./seed-example-pulses.js";
export { seedPulses } from "./seed-pulses.js";
