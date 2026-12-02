/**
 * The planner's own fallover (plannerFallbackFor) and the client's model
 * chain (GEMINI_MODEL_FALLBACKS, lib policy.ts) must not double up: when the
 * chain already sent this request to the planner's fallback model and saw it
 * fail, the planner rethrows at once and leaves the retry to the node's
 * RetryPolicy. An error the chain never touched keeps today's fallover.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { tagModelsTried } from "@workspace/integrations-gemini-ai/errors";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

async function loadPlanner() {
  vi.resetModules();
  // Planner on pro, answers on 3.8-flash: plannerFallbackFor("gemini-pro-latest") = "gemini-3.8-flash".
  vi.stubEnv("PLANNER_MODEL", "gemini-pro-latest");
  vi.stubEnv("GEMINI_MODEL", "gemini-3.8-flash");
  vi.stubEnv("ASK_PLAN_CACHE_TTL_MIN", "0");
  const { ai } = await import("@workspace/integrations-gemini-ai");
  const generate = vi.mocked(ai.models.generateContent);
  generate.mockReset();
  const { planQuestion, plannerFallbackFor } = await import("./planner.js");
  expect(plannerFallbackFor("gemini-pro-latest")).toBe("gemini-3.8-flash");
  return { generate, planQuestion };
}

function highDemand(): Error {
  return Object.assign(new Error("got status: 503. This model is currently experiencing high demand."), { status: 503 });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("planner fallover × model chain", () => {
  it("an error the chain did not touch: the planner still falls over once", async () => {
    const { generate, planQuestion } = await loadPlanner();
    generate.mockImplementation(async () => {
      throw highDemand();
    });
    await expect(planQuestion("What were net sales yesterday?", [], "none", "Koramangala")).rejects.toThrow(/503/);
    expect(generate.mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual(["gemini-pro-latest", "gemini-3.8-flash"]);
  });

  it("the chain already tried the fallback model: no second fallover, the error goes to the node retry", async () => {
    const { generate, planQuestion } = await loadPlanner();
    generate.mockImplementation(async () => {
      const err = highDemand();
      // What policy.ts does after walking a chain that contained the fallback.
      tagModelsTried(err, ["gemini-pro-latest", "gemini-3.8-flash", "gemini-3.6-flash"]);
      throw err;
    });
    await expect(planQuestion("What were net sales yesterday?", [], "none", "Koramangala")).rejects.toThrow(/503/);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
