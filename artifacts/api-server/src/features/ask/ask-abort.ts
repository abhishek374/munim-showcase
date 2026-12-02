/**
 * A caller's abort for one Ask run (WhatsApp cancel / correction, 8-Oct-2026,
 * docs/features/whatsapp-quick-replies.md).
 *
 * `askQuestion(question, { signal })` scopes the signal over the whole run
 * with AsyncLocalStorage, the same trick request-deadline.ts uses, so code
 * that has no handle on the options (the Gemini policy in the lib, the Jev
 * client) can still ask "was this run aborted?". Once the signal fires:
 *
 *  - no new Gemini call is sent (policy.ts setRequestAbortCheck, installed in
 *    request-deadline.ts) and no new Jev call (jev-client.ts);
 *  - the graph stops at the next node boundary (graph.ts drain);
 *  - a call already in flight is NOT cut: it finishes, its usage is observed,
 *    and the run is recorded in the ledger with status "cancelled".
 *
 * Pure (node:async_hooks only), so the Jev client can import it without
 * pulling in the Gemini client.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` with `signal` in scope (no signal = run as is). */
export function withAskAbort<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return signal ? als.run(signal, fn) : fn();
}

/** True when the Ask run in scope was aborted by its caller. False outside a run. */
export function askAborted(): boolean {
  return als.getStore()?.aborted === true;
}

/** The failure reason (and ledger status) of an aborted run. */
export const ASK_CANCELLED = "cancelled";

export class AskAbortedError extends Error {
  constructor() {
    super("ask: run aborted by the caller");
    this.name = "AskAbortedError";
  }
}

export function throwIfAskAborted(signal?: AbortSignal): void {
  if (signal ? signal.aborted : askAborted()) throw new AskAbortedError();
}
