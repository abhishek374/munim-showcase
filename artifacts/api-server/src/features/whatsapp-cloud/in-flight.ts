/**
 * WhatsApp quick replies — which senders have an answer running right now
 * (WA_QUICK_REPLIES, docs/features/whatsapp-quick-replies.md).
 *
 * Per identity, in process memory: the question being answered, when it
 * started, the holding messages sent for it, at most ONE queued question,
 * whether the user cancelled, the run's AbortController (a real abort of the
 * Ask run) and, after a correction, the redo to run in its place. Nothing here
 * sends a message; dm-handler.ts asks and acts.
 *
 * In memory on purpose: a run lives 30–120 s, and a process restart loses the
 * run itself too. A run older than STALE_MS is treated as gone, so a crash
 * that skipped `finish` cannot wedge a sender into "still working" forever.
 */
import type { HoldingKind } from "./quick-replies-library.js";

/** At most one holding message per this gap (per run); messages inside it get silence. */
export const HOLDING_MIN_GAP_MS = Math.max(0, Number(process.env.WA_QUICK_HOLDING_GAP_MS) || 45_000);
/** At most this many holding messages per run; after that, silence until the answer. */
export const HOLDING_MAX_PER_RUN = Math.max(1, Number(process.env.WA_QUICK_HOLDING_MAX) || 3);
/** A run older than this is treated as finished (a crash that skipped `finish`). */
export const STALE_MS = 10 * 60_000;

export interface QueuedQuestion<M = unknown> {
  question: string;
  message: M;
  ackKind: string;
}

export interface InFlightRun<M = unknown> {
  identityId: string;
  /** The text Ask is answering (for a redo: the combined question). */
  question: string;
  /**
   * The user's own question this run started from, and the corrections
   * applied to it so far (a redo's combined text is rebuilt from these, so a
   * second correction never nests "Original question: Original question: …").
   */
  original: string;
  corrections: string[];
  startedAt: number;
  holdingSent: number;
  lastHoldingAt: number | null;
  /** Per holding kind: how many variants of it were shown (rotation index). */
  shown: Partial<Record<HoldingKind, number>>;
  queued: QueuedQuestion<M> | null;
  cancelled: boolean;
  /**
   * The real abort (8-Oct-2026): passed to askQuestion as `signal`. Fired by
   * "cancel" and by a correction; Ask then sends no new LLM call and stops at
   * the next node boundary (features/ask/ask-abort.ts).
   */
  abort: AbortController;
  /** Set by a correction: the run to start once this one is aborted (it goes before `queued`). */
  redo: RedoQuestion<M> | null;
  /** The thread this run's question was written to, once known (a redo continues it). */
  threadId?: string;
}

export interface RedoQuestion<M = unknown> {
  original: string;
  corrections: string[];
  message: M;
}

const runs = new Map<string, InFlightRun>();

/** The running answer for this identity, or null (stale runs are dropped). */
export function inFlight<M = unknown>(identityId: string, now: number = Date.now()): InFlightRun<M> | null {
  const r = runs.get(identityId);
  if (!r) return null;
  if (now - r.startedAt > STALE_MS) {
    runs.delete(identityId);
    return null;
  }
  return r as InFlightRun<M>;
}

/** Register a run. Returns null when one is already running (the caller queues instead). */
export function startRun<M = unknown>(
  identityId: string,
  question: string,
  now: number = Date.now(),
  /** A redo: the original question and its corrections (`question` is then their combined text). */
  base?: { original: string; corrections: string[] },
): InFlightRun<M> | null {
  if (inFlight(identityId, now)) return null;
  const run: InFlightRun<M> = {
    identityId,
    question,
    original: base?.original ?? question,
    corrections: base?.corrections ?? [],
    startedAt: now,
    holdingSent: 0,
    lastHoldingAt: null,
    shown: {},
    queued: null,
    cancelled: false,
    abort: new AbortController(),
    redo: null,
  };
  runs.set(identityId, run as InFlightRun);
  return run;
}

/** End a run; returns its queued question (null when none, or it was cancelled). */
export function finishRun<M = unknown>(run: InFlightRun<M>): QueuedQuestion<M> | null {
  if (runs.get(run.identityId) === (run as InFlightRun)) runs.delete(run.identityId);
  return run.cancelled ? null : run.queued;
}

/** "cancel": the answer is never sent, the queued question is dropped, and Ask is aborted for real. */
export function cancelRun(run: InFlightRun): void {
  run.cancelled = true;
  run.redo = null;
  run.abort.abort();
}

/**
 * A correction of the running question: abort this run and redo it ONCE with
 * the original question and every correction so far. A second correction
 * before the redo starts is added to the same redo (still one rerun). The
 * queued question, if any, is kept and runs after the redo.
 */
export function correctRun<M = unknown>(run: InFlightRun<M>, correction: string, message: M): RedoQuestion<M> {
  const corrections = [...(run.redo?.corrections ?? run.corrections), correction];
  run.redo = { original: run.original, corrections, message };
  run.abort.abort();
  return run.redo;
}

/**
 * The redo's question for Ask: a deterministic template, never an LLM rewrite
 * (docs/features/whatsapp-quick-replies.md, "Corrections"). The planner reads
 * the original question and the correction(s) together in one turn.
 */
export function combineCorrection(original: string, corrections: string[]): string {
  return [`Original question: ${original.trim()}`, ...corrections.map((c) => `Correction: ${c.trim()}`), "Answer the original question with the correction applied."].join("\n");
}

/**
 * May a holding message go out now? Applies the rate rule: the first follow-up
 * gets one at once, then at most one per HOLDING_MIN_GAP_MS, at most
 * HOLDING_MAX_PER_RUN per run. Records the send when it says yes.
 */
export function takeHoldingSlot(run: InFlightRun, now: number = Date.now()): boolean {
  if (run.holdingSent >= HOLDING_MAX_PER_RUN) return false;
  if (run.lastHoldingAt !== null && now - run.lastHoldingAt < HOLDING_MIN_GAP_MS) return false;
  run.holdingSent++;
  run.lastHoldingAt = now;
  return true;
}

/** The rotation index for the next variant of `kind`, advanced. */
export function nextVariantIndex(run: InFlightRun, kind: HoldingKind): number {
  const n = run.shown[kind] ?? 0;
  run.shown[kind] = n + 1;
  return n;
}

/** Per identity and entry: how many times a static / ack reply was shown, so the next one differs. */
const shownStatic = new Map<string, number>();
const SHOWN_MAX_KEYS = 5000;

export function staticVariantIndex(identityId: string, entry: string): number {
  const key = `${identityId}\u0000${entry}`;
  const n = shownStatic.get(key) ?? 0;
  if (shownStatic.size >= SHOWN_MAX_KEYS && !shownStatic.has(key)) shownStatic.clear();
  shownStatic.set(key, n + 1);
  return n;
}

/** Test seam. */
export function __resetInFlight(): void {
  runs.clear();
  shownStatic.clear();
}
