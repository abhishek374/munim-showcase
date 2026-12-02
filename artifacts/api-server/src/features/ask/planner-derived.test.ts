/**
 * The planner × derived queries (ASK_DERIVED_QUERIES, on unless "off"): with
 * the flag off the static planner prompt is byte-identical to the prompt
 * before the rule existed; on (the default) exactly one rule is spliced in,
 * at the end of the metricCalls rules' ranking/dependent-steps group. The
 * flag is read at module load, so each variant is imported fresh.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

async function promptWith(flag: string | undefined): Promise<{ prompt: string; rule: string }> {
  vi.resetModules();
  if (flag === undefined) delete process.env.ASK_DERIVED_QUERIES;
  else process.env.ASK_DERIVED_QUERIES = flag;
  const { buildPlannerPrompt, DERIVED_RULE } = await import("./planner.js");
  return { prompt: buildPlannerPrompt("none", "Koramangala = s2"), rule: DERIVED_RULE };
}

describe("buildPlannerPrompt × DERIVED queries", () => {
  it("on by default: the rule is spliced in once, before the MULTIPLE-entities rule; off gives back the prompt without it byte for byte", async () => {
    const on = await promptWith(undefined);
    const off = await promptWith("off");
    expect(on.prompt).toContain(on.rule);
    expect(on.prompt.split("A CUSTOM FORMULA OR FREE-FORM JOIN").length).toBe(2);
    expect(on.prompt.indexOf(on.rule)).toBeGreaterThan(on.prompt.indexOf("- RANKING BY CHANGE"));
    expect(on.prompt.indexOf(on.rule)).toBeLessThan(on.prompt.indexOf("- When the question names or implies MULTIPLE entities"));
    expect(off.prompt).not.toContain('"derived"');
    expect(on.prompt.replace(`\n${on.rule}`, "")).toBe(off.prompt);
    delete process.env.ASK_DERIVED_QUERIES;
  });
});
