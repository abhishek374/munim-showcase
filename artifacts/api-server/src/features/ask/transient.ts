/**
 * One predicate for "is this upstream failure worth retrying?" — shared by
 * the graph's per-node RetryPolicy (graph.ts) and the planner (planner.ts),
 * which must surface a transient failure instead of swallowing it so that
 * retry can fire at all (10-Sep layers-8 run: two answers went out with zero
 * metric calls because a failed planner call was "continued without a plan").
 *
 * Lives on its own because pipeline-steps.ts imports planner.ts — putting
 * it in either would make a cycle.
 */

/** 429 and 5xx are worth retrying; a bad key or a malformed request is not. */
export function isTransient(err: unknown): boolean {
  const s = String((err as { message?: string })?.message ?? err);
  if (/\b(429|500|502|503|504)\b/.test(s)) return true;
  return /overload|unavailable|timeout|ETIMEDOUT|ECONNRESET|fetch failed|rate.?limit/i.test(s);
}

/**
 * User-facing copy for an "upstream-unavailable" failure — every model in
 * the Gemini fallback chain came back unavailable, whether on the very first
 * attempt or after the request's idleness budget (config.ts
 * ASK_REQUEST_DEADLINE_MS, request-deadline.ts) stopped further retries.
 * Shared because this reaches the user three ways: pipeline-steps.ts's
 * failedResult() puts it on AskResult.answer, which WhatsApp sends verbatim
 * (features/whatsapp/inbound.ts reads result.answer directly); routes/ask.ts
 * puts the same copy on the HTTP 503's `error` field for both /ask and
 * /ask/resume (both go through deliverAnswer).
 *
 * "it will pick up where it stopped" is a real claim, not a hope: a
 * checkpointed run keeps its checkpoint on any failure (graph.ts
 * runAskGraph/resumeAskGraph — release() only ever evicts the write-behind
 * saver's in-memory copy, Postgres keeps the durable one) and carries its
 * runId on the failed result; the web client's Retry reads that runId
 * (web/src/features/ask/pages/Ask.tsx's onRetry → send(...,
 * { resumeRunId }) → POST /api/ask/resume, api.ts's resumeStream) before
 * ever falling back to asking again from scratch.
 */
export const UPSTREAM_UNAVAILABLE_MESSAGE =
  "Munim couldn't reach the model — every fallback was busy. Try again in a few minutes and it will pick up where it stopped.";
