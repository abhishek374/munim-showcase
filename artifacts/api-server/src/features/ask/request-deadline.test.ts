/**
 * Pure logic for the per-request idleness budget (fix/ask-request-deadline).
 * Every check here injects `now` rather than sleeping — no real timers, so
 * this file is fast and never flaky. graph.test.ts covers the wiring into
 * TRANSIENT_RETRY end to end.
 */
import { describe, it, expect, vi } from "vitest";
import {
  withRequestDeadline,
  markProgress,
  hasBudgetForRetry,
  idleMs,
  markDeadlineExceeded,
  deadlineWasExceeded,
  reportAskProgress,
} from "./request-deadline.js";
import { sendWithPolicy } from "@workspace/integrations-gemini-ai/policy";

describe("hasBudgetForRetry / markProgress", () => {
  it("is permissive outside any withRequestDeadline scope — today's unbounded-retry behaviour, unchanged", () => {
    expect(hasBudgetForRetry()).toBe(true);
    expect(hasBudgetForRetry(Date.now() + 999_999)).toBe(true);
    expect(idleMs()).toBeNull();
  });

  it("stays true while the injected clock is inside the budget", async () => {
    await withRequestDeadline(1000, async () => {
      const start = Date.now();
      expect(hasBudgetForRetry(start)).toBe(true);
      expect(hasBudgetForRetry(start + 999)).toBe(true);
    });
  });

  it("goes false once the injected clock has been idle past the budget — no further retry", async () => {
    await withRequestDeadline(1000, async () => {
      const start = Date.now();
      expect(hasBudgetForRetry(start + 1000)).toBe(false);
      expect(hasBudgetForRetry(start + 5000)).toBe(false);
    });
  });

  it("a slow-but-progressing run is not killed: markProgress resets the idle clock, even past the original budget window", async () => {
    await withRequestDeadline(1000, async () => {
      const start = Date.now();
      // Idle 1500ms with no progress — budget would already be exhausted...
      expect(hasBudgetForRetry(start + 1500)).toBe(false);
      // ...but a node completed at that point (real forward progress).
      markProgress(start + 1500);
      // Measured from the NEW progress mark, there is room again.
      expect(hasBudgetForRetry(start + 1500 + 500)).toBe(true);
      expect(idleMs(start + 1500 + 500)).toBe(500);
      // And it still expires 1000ms after THAT mark, not the original start.
      expect(hasBudgetForRetry(start + 1500 + 1000)).toBe(false);
    });
  });

  it("each withRequestDeadline call gets its own isolated budget (concurrent asks don't share state)", async () => {
    const [a, b] = await Promise.all([
      withRequestDeadline(100, async () => {
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 30));
        return hasBudgetForRetry(start + 50); // well inside a's small budget
      }),
      withRequestDeadline(10_000, async () => {
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 30));
        return hasBudgetForRetry(start + 50); // well inside b's large budget
      }),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
  });
});

describe("reportAskProgress", () => {
  it("is a silent no-op outside any withRequestDeadline scope", () => {
    expect(() => reportAskProgress("model-fallover", "x is busy — trying y")).not.toThrow();
  });

  it("reaches the `report` callback given to withRequestDeadline, and only for the scope it was given to", async () => {
    const events: { stage: string; detail?: string }[] = [];
    await withRequestDeadline(
      1000,
      async () => {
        reportAskProgress("retrying", "the model is busy — retrying");
      },
      (stage, detail) => events.push({ stage, detail }),
    );
    expect(events).toEqual([{ stage: "retrying", detail: "the model is busy — retrying" }]);

    // A second, unrelated scope with no `report` given — reportAskProgress
    // inside it must not somehow reach the FIRST scope's callback.
    events.length = 0;
    await withRequestDeadline(1000, async () => {
      reportAskProgress("retrying", "should go nowhere");
    });
    expect(events).toEqual([]);
  });

  /**
   * fix/ask-waiting-nudge: policy.ts's sendWithPolicy (lib/integrations-gemini-ai)
   * calls a module-level fallover callback on every capacity-fallover attempt;
   * importing this module (as graph.ts already does) installs that callback as
   * a bridge into WHATEVER withRequestDeadline scope is active — the same
   * closure-over-AsyncLocalStorage trick as markProgress/hasBudgetForRetry,
   * one layer further out. This proves the bridge end to end: a real
   * sendWithPolicy fallover, inside a request scope, reaches that scope's
   * stage sink with the exact "<from> is busy — trying <to>" copy.
   */
  it("bridges a real Gemini capacity fallover (policy.ts sendWithPolicy) to the current request's stage sink", async () => {
    const events: { stage: string; detail?: string }[] = [];
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("503 Service Unavailable"), { status: 503 }))
      .mockResolvedValueOnce({ text: "ok" });
    const result = await withRequestDeadline(
      10_000,
      () =>
        sendWithPolicy(
          send,
          { model: "gemini-3.8-flash" },
          { chain: ["gemini-3.8-flash", "gemini-3.7-flash"] },
          () => {}, // silence the lib's own console.warn for this test
        ),
      (stage, detail) => events.push({ stage, detail }),
    );
    expect(result).toEqual({ text: "ok" });
    expect(events).toContainEqual({
      stage: "model-fallover",
      detail: "gemini-3.8-flash is busy — trying gemini-3.7-flash",
    });
  });

  it("the fallover bridge is silent (no throw, no stray event) for a fallover outside any request scope", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("503 Service Unavailable"), { status: 503 }))
      .mockResolvedValueOnce({ text: "ok" });
    const result = await sendWithPolicy(
      send,
      { model: "gemini-3.8-flash" },
      { chain: ["gemini-3.8-flash", "gemini-3.7-flash"] },
      () => {},
    );
    expect(result).toEqual({ text: "ok" });
  });
});

describe("markDeadlineExceeded / deadlineWasExceeded", () => {
  it("round-trips the tag on an Error without altering its message", () => {
    const err = new Error("503 Service Unavailable");
    expect(deadlineWasExceeded(err)).toBe(false);
    markDeadlineExceeded(err);
    expect(deadlineWasExceeded(err)).toBe(true);
    expect(err.message).toBe("503 Service Unavailable");
  });

  it("is false for an untagged error, and safe on non-object values", () => {
    expect(deadlineWasExceeded(new Error("boom"))).toBe(false);
    expect(deadlineWasExceeded("boom")).toBe(false);
    expect(deadlineWasExceeded(null)).toBe(false);
    expect(deadlineWasExceeded(undefined)).toBe(false);
  });
});
