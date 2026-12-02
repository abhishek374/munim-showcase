/**
 * The router is the one call whose short timeout is its design (8 s, a hung
 * label must not hold the join), so under GEMINI_SERVICE_TIER=flex it pins
 * STANDARD — and the shared client's policy must leave that pin alone. Any
 * other tier, or none, leaves the router's request exactly as before.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { sendWithPolicy } from "@workspace/integrations-gemini-ai/policy";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

async function routerRequestUnder(tier: string | undefined) {
  vi.resetModules();
  if (tier === undefined) vi.stubEnv("GEMINI_SERVICE_TIER", "off");
  else vi.stubEnv("GEMINI_SERVICE_TIER", tier);
  const { ai } = await import("@workspace/integrations-gemini-ai");
  const gen = vi.mocked(ai.models.generateContent);
  gen.mockReset();
  gen.mockResolvedValue({ text: JSON.stringify({ label: "lookup", why: "a number" }) } as never);
  const { classifyRoute } = await import("./router.js");
  const out = await classifyRoute("Net sales yesterday");
  expect(out.decision.label).toBe("lookup");
  return gen.mock.calls[0]![0] as unknown as { model: string; config: Record<string, unknown> };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("router tier pin", () => {
  it("under flex the router asks for STANDARD, and the flex policy keeps it", async () => {
    const req = await routerRequestUnder("flex");
    expect(req.config["serviceTier"]).toBe("standard");
    // Through the shared client's policy (tier flex): the caller's tier wins.
    const send = vi.fn(async (r: typeof req) => r);
    const sent = await sendWithPolicy(send, req, { tier: "flex" as never, chain: [] }, () => {});
    expect(sent.config["serviceTier"]).toBe("standard");
  });

  it("no tier set: the router's request carries no serviceTier (today's request)", async () => {
    const req = await routerRequestUnder(undefined);
    expect(req.config).not.toHaveProperty("serviceTier");
  });

  it("a non-flex tier is not pinned (priority stays priority, from the policy)", async () => {
    const req = await routerRequestUnder("priority");
    expect(req.config).not.toHaveProperty("serviceTier");
  });
});
