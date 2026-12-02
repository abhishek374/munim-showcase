/**
 * Which conversation a message routes to. Pure policy, no store access —
 * extracted so the contract is testable without a database.
 *
 * The client's threadId ALWAYS wins over an attached context. The board
 * dock sends its board context with EVERY message (context scopes the
 * answer), and when "has a context" implied "start a new segment", each
 * dock message silently opened a fresh thread — every follow-up ("sure",
 * "show that again?") arrived with zero history and the model answered
 * from nothing (Abhishek, 1-Sep). A context starts a new thread only when
 * there is no conversation to continue.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ThreadRoute =
  | { kind: "client-thread"; threadId: string }
  | { kind: "new-segment" }
  | { kind: "active-thread" };

export function threadRoute(clientThreadId: unknown, hasContext: boolean): ThreadRoute {
  if (typeof clientThreadId === "string" && UUID_RE.test(clientThreadId)) {
    return { kind: "client-thread", threadId: clientThreadId };
  }
  return hasContext ? { kind: "new-segment" } : { kind: "active-thread" };
}
