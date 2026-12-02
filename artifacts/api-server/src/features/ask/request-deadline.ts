/**
 * Per-request idleness budget for the Ask graph's node retries
 * (fix/ask-request-deadline, 16-Sep-2026 — see graph.ts TRANSIENT_RETRY).
 *
 * The bug this exists for: prod ran 391 s on one question because every
 * Gemini model in the fallback chain (lib/integrations-gemini-ai/src/policy.ts
 * sendWithPolicy) was 503ing, and LangGraph's per-node RetryPolicy re-fired
 * the WHOLE node — which re-walks the WHOLE chain — three times, with no
 * wall-clock ceiling over the request. The fix is not "kill the request after
 * 3 minutes" (that would cut off a legitimately slow-but-working answer, e.g.
 * a long RCA investigation making steady progress) — it is "stop RETRYING
 * once nothing has visibly moved forward for 3 minutes." An in-flight call,
 * however slow, is never touched; this module only ever gates the DECISION to
 * start another attempt.
 *
 * "Progress" = a graph node actually completing (graph.ts's drain(), on every
 * "updates" chunk — which LangGraph only emits for a node that RESOLVED, never
 * for one that's mid-retry). Deliberately NOT hooked to the per-node stage
 * events (emit()/config.writer): several nodes (plan, in particular) emit a
 * "planning"/"retry N" stage at the very top of the node function, before any
 * work happens — on the SAME node retrying after a capacity failure, using
 * that as a progress signal would reset the idle clock on every doomed retry
 * attempt and the budget would never fire, defeating the point.
 *
 * Scoped per request via AsyncLocalStorage rather than threaded through
 * LangGraph's RetryPolicy.retryOn — that callback's signature is `(err) =>
 * boolean`, no state or config parameter, and it is installed once on the
 * shared, module-level TRANSIENT_RETRY policy object reused by every
 * concurrent ask. ALS propagates correctly here because everything between
 * `withRequestDeadline`'s callback and a `retryOn` call is plain
 * awaited promises and `setTimeout` (LangGraph's own retry backoff) — no
 * worker threads, no detached callbacks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { setCallTimeoutResolver, setFalloverReporter, setRequestAbortCheck, setResponseObserver, setTierEscalationGuard, type EscalationRequest } from "@workspace/integrations-gemini-ai/policy";
import { askAborted } from "./ask-abort.js";
import { ASK_LLM_CALL_TIMEOUT_MS, ASK_FLEX_STANDARD_RETRY, ASK_QUESTION_BUDGET_CENTS, ASK_STANDARD_ESCALATIONS_MAX } from "./config.js";
import { estimateStandardCents, summarizeUsage, usageFromResponse, type LlmUsage } from "./llm-usage.js";

interface DeadlineState {
  budgetMs: number;
  lastProgressAt: number;
  /** When the request began (the issue check's "near the deadline" skip reads it). */
  startedAt?: number;
  /** Optional per-request stage sink — see `reportAskProgress` below. */
  report?: (stage: string, detail?: string) => void;
  /** The question's LLM spend so far, US cents (every response the policy saw in this request). */
  spentCents?: number;
  /** Flex → standard escalations this question has used. */
  escalations?: number;
  /**
   * Every Gemini response's usage the policy saw in this request (node
   * "failed-attempt" until a caller names it). Round 6: a failed attempt's
   * AskResult carries no usage.calls, so the ledger wrote 0¢ for attempts
   * that had made calls; the caller passes this array in and reads it back.
   */
  observed?: ObservedUsage;
}

/** The responses' usage a request observed, and how many of them came before the last node finished. */
export interface ObservedUsage {
  rows: LlmUsage[];
  /** rows.length when a node last finished: rows past it belong to the node in flight. */
  atProgress: number;
}

const als = new AsyncLocalStorage<DeadlineState>();

/**
 * Run `fn` with a fresh idleness budget in scope for its whole async
 * lifetime. `report`, when given, is the SAME `onEvent` the caller already
 * passes to the graph (routes/ask.ts's SSE writer) — reusing this one scope
 * for both the deadline clock and the progress sink (rather than a second,
 * parallel AsyncLocalStorage) means one wrapper covers both, and anything
 * running anywhere in this request's async call graph — including code in a
 * dependency lib that has no `config`/`emit` of its own, see
 * `reportAskProgress` — can reach the same sink.
 */
export function withRequestDeadline<T>(
  budgetMs: number,
  fn: () => Promise<T>,
  report?: (stage: string, detail?: string) => void,
  /** Filled with every response's usage the policy observes in this request (see DeadlineState.observed). */
  observed?: ObservedUsage,
): Promise<T> {
  const now = Date.now();
  return als.run({ budgetMs, lastProgressAt: now, startedAt: now, report, ...(observed ? { observed } : {}) }, fn);
}

/**
 * Emit an informational stage for the CURRENT request, when one is in scope —
 * a no-op otherwise (a non-Ask Gemini caller, e.g. actions/holistic-scan.ts,
 * runs outside any `withRequestDeadline` scope, so its calls never reach a
 * client stream). Deliberately does NOT call `markProgress`: a "the model is
 * busy — retrying" stage is emitted at the exact moment a node-retry is about
 * to re-walk an already-exhausted fallback chain, i.e. NOT forward progress —
 * treating it as progress would reset the idle clock on every doomed retry
 * and the deadline would never fire (the same reasoning the module doc above
 * already gives for not hooking `markProgress` to stage events in general).
 */
export function reportAskProgress(stage: string, detail?: string): void {
  als.getStore()?.report?.(stage, detail);
}

/**
 * Wire the Gemini client's capacity-fallover callback (policy.ts,
 * lib/integrations-gemini-ai — installed once, at import time, on the ONE
 * shared client) to THIS module's per-request scope. `setFalloverReporter`
 * takes one process-wide callback; it stays correct per concurrent request
 * because the callback itself does nothing but read whatever
 * `withRequestDeadline` scope is active when the lib calls it — the same
 * closure-over-ALS trick as `markProgress`/`hasBudgetForRetry` above, one
 * layer further out. The lib never imports this module or any app type: the
 * event it hands back is the plain `{ from, to, code }` policy.ts already
 * declares.
 */
// WhatsApp cancel / correction (ask-abort.ts): an aborted run sends no new Gemini call.
setRequestAbortCheck(askAborted);

// The per-call ceiling (config.ts ASK_LLM_CALL_TIMEOUT_MS): inside an Ask
// request only. A background job has no scope here and keeps no ceiling.
setCallTimeoutResolver(() => (als.getStore() && ASK_LLM_CALL_TIMEOUT_MS > 0 ? ASK_LLM_CALL_TIMEOUT_MS : undefined));

setFalloverReporter(({ from, to }) => reportAskProgress("model-fallover", `${from} is busy — trying ${to}`));

/**
 * Flex → standard, once per call, within the question's budget (batch-1 a07;
 * lib policy.ts sendWithPolicy). Pure, so the budget arithmetic is testable:
 * allowed when the switch is on, the question has escalations left, and its
 * spend so far plus this call's standard-tier estimate fits the budget.
 */
export function escalationAllowed(
  req: EscalationRequest,
  state: Pick<DeadlineState, "spentCents" | "escalations"> | undefined,
  cfg: { on: boolean; budgetCents: number; max: number } = { on: ASK_FLEX_STANDARD_RETRY, budgetCents: ASK_QUESTION_BUDGET_CENTS, max: ASK_STANDARD_ESCALATIONS_MAX },
): boolean {
  if (!cfg.on || !state) return false;
  if ((state.escalations ?? 0) >= cfg.max) return false;
  return (state.spentCents ?? 0) + estimateStandardCents(req.model, req.promptChars) <= cfg.budgetCents;
}

// Wired once, like the fallover reporter: the guard and the observer read
// whichever request's scope is active when the lib calls them. Outside an Ask
// request (a background job) there is no scope, so nothing escalates.
setTierEscalationGuard((req) => {
  const s = als.getStore();
  if (!escalationAllowed(req, s)) return false;
  s!.escalations = (s!.escalations ?? 0) + 1;
  reportAskProgress("model-fallover", `Flex is busy on every model — retrying ${req.model} once on the standard tier`);
  return true;
});
setResponseObserver((response) => {
  const s = als.getStore();
  if (!s) return;
  const u = usageFromResponse("spend", "unknown", response as Parameters<typeof usageFromResponse>[2]);
  if (u) s.spentCents = (s.spentCents ?? 0) + summarizeUsage([u]).estimatedCostCents;
  if (u && s.observed) s.observed.rows.push({ ...u, node: "failed-attempt" });
});

/** Call when the run visibly moves forward — see module doc for what counts. No-op outside a tracked run. */
export function markProgress(now: number = Date.now()): void {
  const s = als.getStore();
  if (s) s.lastProgressAt = now;
  if (s?.observed) s.observed.atProgress = s.observed.rows.length;
}

/**
 * True when another node-retry attempt is still worth starting. Outside a
 * `withRequestDeadline` scope (a direct node call in a test, or any future
 * caller that never wrapped one) this is permissive — LangGraph's own
 * `maxAttempts` is the only bound, i.e. today's behaviour is unchanged.
 * `now` is injectable so callers (and tests) never need a real sleep.
 */
export function hasBudgetForRetry(now: number = Date.now()): boolean {
  const s = als.getStore();
  if (!s) return true;
  return now - s.lastProgressAt < s.budgetMs;
}

/**
 * Wall time since the request began, and the question's LLM spend so far
 * (every Gemini response the policy observed). null outside a tracked run.
 * Read by the issue check (issue-check.ts) to skip itself near the deadline
 * or past the question's budget.
 */
export function requestClock(now: number = Date.now()): { elapsedMs: number; idleMs: number; budgetMs: number; spentCents: number } | null {
  const s = als.getStore();
  if (!s) return null;
  // idleMs is what budgetMs measures (no node finished for that long); elapsedMs is the whole request
  return { elapsedMs: now - (s.startedAt ?? s.lastProgressAt), idleMs: now - s.lastProgressAt, budgetMs: s.budgetMs, spentCents: s.spentCents ?? 0 };
}

/** Diagnostics for the "no further retry" log line. null outside a tracked run. */
export function idleMs(now: number = Date.now()): number | null {
  const s = als.getStore();
  return s ? now - s.lastProgressAt : null;
}

/**
 * Tag an error as "the reason no further retry fired was the idleness
 * budget, not an immediate non-transient failure" — read by runAskGraph /
 * resumeAskGraph's catch block so they can leave the run's checkpoint in
 * place instead of releasing it (graph.ts). Best-effort: a frozen or
 * non-object error is returned untouched.
 */
const DEADLINE_EXCEEDED = Symbol("askRequestDeadlineExceeded");
export function markDeadlineExceeded<E>(err: E): E {
  if (err && typeof err === "object") {
    try {
      Object.defineProperty(err, DEADLINE_EXCEEDED, { value: true, enumerable: false, configurable: true });
    } catch {
      // frozen error object: the caller only ever reads this as best-effort
    }
  }
  return err;
}

export function deadlineWasExceeded(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as Record<symbol, unknown>)[DEADLINE_EXCEEDED]);
}
