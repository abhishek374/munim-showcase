/**
 * In-memory "did anything material change since the last send that actually
 * went out" state, for pulses that declare `materialChangeGate: true` on
 * their PulseDef (pulse-registry.ts) — today, only "web-flow-live" (see
 * cards/web-flow-live-watch.ts's `hasMaterialChange` for the comparator this
 * state feeds).
 *
 * Deliberately in-memory, not a DB column: this scheduler already has a
 * fail-open precedent for exactly this kind of gate (scheduler.ts's
 * isGenerationFresh — "errors fail open... this gate must not add a new way
 * for sends to die silently"). A process restart here just means the next
 * fire has no "last sent" to compare against and sends once more than
 * strictly necessary — cheap, and far safer than a schema migration on the
 * shared production database for one hourly pulse's own suppression state.
 */

const lastSentModel = new Map<string, unknown>();

/** The model from the last dispatch that actually reached WhatsApp for this
 *  pulse, in THIS process — null on a cold start or if nothing has sent yet. */
export function getLastSentModel(pulseId: string): unknown {
  return lastSentModel.get(pulseId) ?? null;
}

/** Call after a confirmed "sent" outcome — never on a skip/failure, so a
 *  suppressed hour never overwrites the comparison baseline. */
export function recordSentModel(pulseId: string, model: unknown): void {
  lastSentModel.set(pulseId, model);
}

/** Test-only: clear all recorded state between test cases. */
export function _resetForTests(): void {
  lastSentModel.clear();
}
