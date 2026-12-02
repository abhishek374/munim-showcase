/**
 * The planner's ANSWER CONTRACT (15-Sep) — the 3-8 checkable items a complete
 * answer must contain, parsed off the planner's existing JSON at no extra LLM
 * call (PlannerResult.contract).
 *
 * What is pinned here is the PARSING, not the prompt: a contract the model
 * omits, over-fills or fills with junk must degrade to a shape the rest of the
 * pipeline treats as "no contract" rather than to a half-valid checklist the
 * validator would then hold the answer to. Prompt quality is the eval bank's job.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Before the imports, deliberately: plan-cache.ts reads its TTL once at module
// load, so setting this in a beforeEach would be too late and every case after
// the first would be served the FIRST case's plan (the same question is asked
// throughout, which is exactly what the cache keys on).
process.env.ASK_PLAN_CACHE_TTL_MIN = "0";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ai } = await import("@workspace/integrations-gemini-ai");
const { MAX_CONTRACT_ITEMS, buildPlannerPrompt, plannerContextBlock, planQuestion, tileEditPlan } = await import("./planner.js");

const generate = ai.models.generateContent as unknown as ReturnType<typeof vi.fn>;

/** A planner response carrying whatever `contract` the case is about. */
const planResponse = (over: Record<string, unknown>) => ({
  text: JSON.stringify({
    intent: "question",
    tables: ["orders"],
    metrics: [{ table: "orders", metricName: "daily_sales" }],
    metricCalls: [{ table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } }],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: "",
    ...over,
  }),
  candidates: [{ finishReason: "STOP" }],
});

const ask = () => planQuestion("What were net sales at Koramangala last week?", [], "none", "Koramangala = s2");

describe("planner: the answer contract", () => {
  beforeEach(() => {
    generate.mockReset();
  });

  it("parses the contract the planner wrote", async () => {
    generate.mockResolvedValue(
      planResponse({
        contract: [
          "net sales, Koramangala, last 7 days",
          "same 7 days the week before",
          "the change between them",
        ],
      }),
    );
    const planned = await ask();
    expect(planned.contract).toEqual([
      "net sales, Koramangala, last 7 days",
      "same 7 days the week before",
      "the change between them",
    ]);
  });

  it("degrades a MISSING contract to [] — the plan still plans, the mechanism is inert", async () => {
    generate.mockResolvedValue(planResponse({}));
    const planned = await ask();
    expect(planned.contract).toEqual([]);
    expect(planned.metricCalls).toHaveLength(1);
  });

  it("degrades a contract that is not an array to []", async () => {
    for (const contract of ["net sales, last 7 days", 3, null, { items: ["a"] }]) {
      generate.mockResolvedValue(planResponse({ contract }));
      expect((await ask()).contract, JSON.stringify(contract)).toEqual([]);
    }
  });

  it("caps an over-long contract at 8 items, keeping the first ones", async () => {
    generate.mockResolvedValue(planResponse({ contract: Array.from({ length: 20 }, (_, i) => `item ${i}`) }));
    const planned = await ask();
    expect(MAX_CONTRACT_ITEMS).toBe(8);
    expect(planned.contract).toHaveLength(8);
    expect(planned.contract[0]).toBe("item 0");
    expect(planned.contract[7]).toBe("item 7");
  });

  it("drops non-string and blank entries, and trims the rest", async () => {
    generate.mockResolvedValue(
      planResponse({ contract: ["  net sales, last 7 days  ", 42, null, "", "   ", { item: "x" }, ["nested"], "the change"] }),
    );
    expect((await ask()).contract).toEqual(["net sales, last 7 days", "the change"]);
  });

  it("a planner call that fails outright carries no contract", async () => {
    generate.mockRejectedValue(new Error("400 INVALID_ARGUMENT: bad request"));
    const planned = await ask();
    expect(planned.contract).toEqual([]);
    expect(planned.matchReason).toBe("planner call failed");
  });

  it("a tile edit re-executes its stored plan with no contract at all", () => {
    expect(tileEditPlan([{ table: "orders", metric: "daily_sales" }], "the source question").contract).toEqual([]);
  });
});

describe("the contract in the prompts", () => {
  it("the planner prompt asks for it at the END of the static block, so the cached prefix is unchanged in front of it", () => {
    const prompt = buildPlannerPrompt("none", "Koramangala = s2");
    const at = prompt.indexOf('ALSO RETURN "contract"');
    expect(at).toBeGreaterThan(-1);
    // Nothing static follows it: the only thing after this point is the
    // memory/retry tail, which is where the dynamic blocks already live.
    expect(prompt.slice(at).trim().split("\n").length).toBeLessThan(15);
    // And it sits after every metricCalls rule, not spliced into the middle.
    expect(at).toBeGreaterThan(prompt.indexOf("metricCalls rules:"));
    expect(at).toBeGreaterThan(prompt.indexOf("One definition per comparison"));
  });

  it("the answer's PLANNER block carries the items, and carries nothing new without them", () => {
    const base = {
      intent: "question" as const,
      tables: ["orders"],
      metrics: [],
      metricCalls: [],
      invalidRefs: [],
      closestMetrics: [],
      subQuestions: [],
      matchedRegistryId: null,
      matchReason: "",
    };
    const withItems = plannerContextBlock({ ...base, contract: ["net sales, last 7 days", "the week before"] });
    expect(withItems).toContain("CONTRACT");
    expect(withItems).toContain("1. net sales, last 7 days");
    expect(withItems).toContain("2. the week before");
    expect(plannerContextBlock({ ...base, contract: [] })).not.toContain("CONTRACT");
  });
});
