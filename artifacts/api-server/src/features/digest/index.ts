/**
 * Pulse Digest feature module.
 *
 * Ownership:
 *   - Report-card generation (real data + Gemini narration only): digest-service.ts
 *   - DB reads/writes, counting rules: digest-store.ts
 *   - HTTP routes: routes/digest.ts
 *
 * Digest subscriptions (who reads a pulse) live under the pulse feature's
 * routes (features/pulse/routes/digest-subscriptions.ts), mounted at
 * /api/pulses/subscriptions — a different question from delivery
 * subscriptions, but the same base path per the README's API surface.
 */
export { default as digestRouter } from "./routes/digest.js";
export { digestScheduleTickRouter } from "./schedule-tick-router.js";
export {
  getArchive,
  setDisposition,
  resolveCard,
  getSubscribedPulseIds,
  subscribe,
  unsubscribe,
  unsubscribeAll,
  hasAnySubscription,
  businessDateNow,
  upsertDigestCard,
  pruneOldCards,
} from "./digest-store.js";
export type { DigestCardDraft } from "./digest-service.js";
export {
  startDigestScheduler,
  reloadDigestJob,
  refreshDigestCard,
  triggerDigestNow,
  refreshAllDigestCardsNow,
} from "./digest-scheduler.js";
