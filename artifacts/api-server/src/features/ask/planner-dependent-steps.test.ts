/**
 * The planner × dependent plan steps (T7, ASK_PLAN_DEPENDENT_STEPS): with the
 * flag OFF the static planner prompt is byte-identical to the prompt before
 * the rule existed (the plan cache keys on it, and every environment runs
 * off today); with the flag ON exactly one rule is spliced in, right after
 * the RANKING BY CHANGE rule it builds on and before the MULTIPLE-entities
 * rule, and nothing else moves. The flag is read at module load, so each
 * variant is imported fresh.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

async function promptWith(flag: string | undefined): Promise<{ prompt: string; rule: string }> {
  vi.resetModules();
  if (flag === undefined) delete process.env.ASK_PLAN_DEPENDENT_STEPS;
  else process.env.ASK_PLAN_DEPENDENT_STEPS = flag;
  const { buildPlannerPrompt, DEPENDENT_STEPS_RULE } = await import("./planner.js");
  return { prompt: buildPlannerPrompt("none", "Koramangala = s2"), rule: DEPENDENT_STEPS_RULE };
}

describe("buildPlannerPrompt × DEPENDENT STEPS", () => {
  it("with the flag off (or any value but 'on') the rule is absent — the prompt is the one everyone runs today", async () => {
    const off = await promptWith(undefined);
    expect(off.prompt).not.toContain("DEPENDENT STEPS");
    expect(off.prompt).not.toContain('"valueFrom": {"call"');
    const notOn = await promptWith("true");
    expect(notOn.prompt).toBe(off.prompt);
  });

  it("with the flag on the rule is spliced in ONCE, after the RANKING BY CHANGE rule and before the MULTIPLE-entities rule, and removing it gives back the off prompt byte for byte", async () => {
    const off = await promptWith(undefined);
    const on = await promptWith("on");
    expect(on.prompt).toContain(on.rule);
    expect(on.prompt.split("DEPENDENT STEPS").length).toBe(2);
    const at = on.prompt.indexOf(on.rule);
    expect(at).toBeGreaterThan(on.prompt.indexOf("- RANKING BY CHANGE"));
    expect(at).toBeGreaterThan(on.prompt.indexOf('use a plain dimensioned call plus its "offsetDays" twin instead.'));
    expect(at).toBeLessThan(on.prompt.indexOf("- When the question names or implies MULTIPLE entities"));
    // Not near the ATTACHED TABLES rule, and still inside the metricCalls rules block.
    expect(at).toBeLessThan(on.prompt.indexOf("- ATTACHED TABLES"));
    expect(at).toBeLessThan(on.prompt.indexOf('ALSO RETURN "contract"'));
    // The only difference between the two prompts is the rule and its leading newline.
    expect(on.prompt.replace(`\n${on.rule}`, "")).toBe(off.prompt);
    expect(on.prompt.length - off.prompt.length).toBe(on.rule.length + 1);
  });

  it("the rule teaches the two-call shape with the executor doing the substitution, and carries the worked example", async () => {
    const { rule } = await promptWith("on");
    expect(rule).toContain('"valueFrom": {"call": 0, "column": "<the same column>"}');
    expect(rule).toContain("IN THE EXECUTOR — never by ids you copy");
    expect(rule).toContain("Step 0 is the ranking call and must bound its own rows");
    expect(rule).toContain("days of cover of the 5 SKUs whose net sales grew the most in the last 30 days");
    expect(rule).toContain('{"table": "v4_inventory_snapshot", "metric": "days_of_cover", "dimension": ["sku_id"], "filters": [{"column": "sku_id", "op": "in", "valueFrom": {"call": 0, "column": "sku_id"}}]}');
    // One rule, one example — the planner prompt is the most expensive call.
    expect(rule.split("Worked example").length).toBe(2);
  });
});
