/**
 * The context-loss regression (1-Sep): the dock sends a board context with
 * EVERY message, and "has context" used to mean "new thread" — so every
 * dock follow-up ("sure", "show that again?") silently lost the whole
 * conversation. The one contract that matters: a threadId + a context
 * CONTINUES the thread.
 */
import { describe, expect, it } from "vitest";
import { threadRoute } from "./thread-route.js";

const TID = "836adca7-ce16-40b1-bf25-e144cd6d875f";

describe("threadRoute", () => {
  it("threadId + context continues the client's thread — never a new segment", () => {
    expect(threadRoute(TID, true)).toEqual({ kind: "client-thread", threadId: TID });
  });

  it("threadId without context also continues the client's thread", () => {
    expect(threadRoute(TID, false)).toEqual({ kind: "client-thread", threadId: TID });
  });

  it("context without a threadId starts a new segment (first dock message)", () => {
    expect(threadRoute(null, true)).toEqual({ kind: "new-segment" });
    expect(threadRoute(undefined, true)).toEqual({ kind: "new-segment" });
  });

  it("no threadId, no context falls back to the active thread", () => {
    expect(threadRoute(null, false)).toEqual({ kind: "active-thread" });
  });

  it("a malformed threadId is ignored, not routed", () => {
    expect(threadRoute("not-a-uuid", true)).toEqual({ kind: "new-segment" });
    expect(threadRoute(42, false)).toEqual({ kind: "active-thread" });
  });
});
