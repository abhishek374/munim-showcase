/**
 * The planner must SURFACE a transient upstream failure (429 / 5xx / timeout)
 * so the graph's per-node RetryPolicy can retry it — and must still swallow a
 * non-transient one (an unparseable plan) and let the answer proceed
 * unplanned.
 *
 * Why: in the 10-Sep-2026 layers-8 run two of eight answers went out with
 * zero metric calls, answered from snapshot context, because a failed planner
 * call was caught and "continued without a plan" — the node succeeded, so no
 * retry ever fired, and the ledger recorded the run as ok.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ai } = await import("@workspace/integrations-gemini-ai");
const { planQuestion } = await import("./planner.js");
const { isTransient } = await import("./transient.js");

const generate = ai.models.generateContent as unknown as ReturnType<typeof vi.fn>;

describe("planner and transient upstream failures", () => {
  beforeEach(() => {
    generate.mockReset();
    process.env.ASK_PLAN_CACHE_TTL_MIN = "0";
  });
  afterEach(() => {
    delete process.env.ASK_PLAN_CACHE_TTL_MIN;
  });

  it("classifies the failures the ledger keeps seeing as transient", () => {
    expect(isTransient(new Error("503 Service Unavailable: the model is overloaded"))).toBe(true);
    expect(isTransient(new Error("The operation was aborted due to timeout"))).toBe(true);
    expect(isTransient(new Error("429 RESOURCE_EXHAUSTED"))).toBe(true);
    expect(isTransient(new Error("400 INVALID_ARGUMENT: thinkingBudget"))).toBe(false);
  });

  it("throws a transient failure through to the caller's retry instead of answering unplanned", async () => {
    generate.mockRejectedValue(new Error("503 UNAVAILABLE: high demand"));
    await expect(planQuestion("What were net sales yesterday?", [], "none", "Koramangala")).rejects.toThrow(/503/);
    // Primary model, then (when a different fallback model is configured) one
    // more try on it — never a silent empty plan.
    expect(generate.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(generate.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("still swallows a non-transient failure and returns an empty plan", async () => {
    generate.mockRejectedValue(new Error("400 INVALID_ARGUMENT: bad request"));
    const planned = await planQuestion("What were net sales yesterday?", [], "none", "Koramangala");
    expect(planned.metricCalls).toEqual([]);
    expect(planned.matchReason).toBe("planner call failed");
  });
});
