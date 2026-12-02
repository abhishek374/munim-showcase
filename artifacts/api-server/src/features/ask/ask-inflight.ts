/**
 * Where each thread's latest web ask stands, so a client whose answer stream
 * dropped can pick the answer up instead of showing a dead end
 * (fix/ask-stream-drop-and-agent-hang, 18-Nov-2026).
 *
 * Prod, 18-Nov: a phone's stream closed 46 s into an answer. The server kept
 * working, but because "client gone" also meant "user pressed Cancel", it
 * threw the answer away, and the phone showed "Munim couldn't answer that
 * right now." Now the two are told apart. Cancel is an explicit
 * POST /ask/cancel, which aborts the run (askQuestion's `signal`). A dropped
 * stream lets the run finish and save its reply. The client waits on
 * POST /ask/inflight and then reads the reply from the conversation.
 *
 * In this process's memory only, keyed by thread, 15 minutes. That is enough
 * for one machine. With several API machines a poll can land on one that has
 * no record (`none`), and the client then reads the conversation directly.
 */

export type InflightState = "running" | "answered" | "failed" | "cancelled";

interface Entry {
  userId: string;
  question: string;
  state: InflightState;
  runId?: string;
  error?: string;
  at: number;
  abort: AbortController;
}

export const INFLIGHT_TTL_MS = 15 * 60_000;

const entries = new Map<string, Entry>();

function sweep(now: number): void {
  for (const [k, e] of entries) if (now - e.at > INFLIGHT_TTL_MS) entries.delete(k);
}

/** A web ask started on `threadId`. Returns the signal POST /ask/cancel fires. */
export function startInflight(threadId: string, userId: string, question: string, now: number = Date.now()): AbortSignal {
  sweep(now);
  entries.get(threadId)?.abort.abort();
  const abort = new AbortController();
  entries.set(threadId, { userId, question, state: "running", at: now, abort });
  return abort.signal;
}

/** The ask on `threadId` for `question` ended. A newer question on the thread is left alone. */
export function settleInflight(
  threadId: string,
  question: string,
  outcome: { state: Exclude<InflightState, "running">; runId?: string; error?: string },
  now: number = Date.now(),
): void {
  const e = entries.get(threadId);
  if (!e || e.question !== question || e.state === "cancelled") return;
  e.state = outcome.state;
  e.at = now;
  if (outcome.runId) e.runId = outcome.runId;
  if (outcome.error) e.error = outcome.error;
}

/** The user pressed Cancel. True when a running ask of theirs was stopped. */
export function cancelInflight(threadId: string, userId: string, now: number = Date.now()): boolean {
  const e = entries.get(threadId);
  if (!e || e.userId !== userId || e.state !== "running") return false;
  e.state = "cancelled";
  e.at = now;
  e.abort.abort();
  return true;
}

/** True once the ask on `threadId` for `question` was cancelled. */
export function wasCancelled(threadId: string, question: string): boolean {
  const e = entries.get(threadId);
  return Boolean(e && e.question === question && e.state === "cancelled");
}

/** POST /ask/inflight: this user's ask of `question` on the thread, or `none` (never another question's state). */
export function inflightOf(
  threadId: string,
  userId: string,
  question: string,
  now: number = Date.now(),
): { state: InflightState | "none"; runId?: string; error?: string } {
  sweep(now);
  const e = entries.get(threadId);
  if (!e || e.userId !== userId || e.question !== question) return { state: "none" };
  return { state: e.state, ...(e.runId ? { runId: e.runId } : {}), ...(e.error ? { error: e.error } : {}) };
}

/** Tests only. */
export function clearInflightForTest(): void {
  entries.clear();
}
