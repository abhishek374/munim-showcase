/**
 * The DATES line (date-context.ts) rides in the per-question part of every
 * Ask prompt that plans or writes an answer — planner, composer, agent and
 * answer — and never in the cached static prefix (system instruction /
 * the answer prompt's rules above the "specific to THIS question" marker).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("./named-day.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./named-day.js")>();
  return { ...real, latestDataDay: vi.fn() };
});
vi.mock("../../lib/brand-profile.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/brand-profile.js")>();
  return { ...real, getBrand: vi.fn() };
});
vi.mock("./undeclared-tables.js", () => ({ undeclaredTablesLine: vi.fn(() => ""), warmUndeclaredTables: vi.fn() }));
vi.mock("./rca-engine.js", () => ({ computeAnomalyCheck: vi.fn(), runRcaInvestigation: vi.fn() }));
vi.mock("./rca-graph.js", () => ({ invokeRcaGraph: vi.fn() }));
vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));

const { ai } = await import("@workspace/integrations-gemini-ai");
const { latestDataDay } = await import("./named-day.js");
const { getBrand } = await import("../../lib/brand-profile.js");
const { buildPlannerPrompt, planQuestion } = await import("./planner.js");
const { composerSystemPrompt, runComposer } = await import("./composer.js");
const { agentSystemPrompt, agentTurn, resetPrefixCache } = await import("./agent-engine.js");
const { buildSystemPrompt, writeAnswerStep } = await import("./pipeline-steps.js");
type PlannerResult = import("./planner.js").PlannerResult;
type AgentTurnInput = import("./agent-engine.js").AgentTurnInput;

const mGen = vi.mocked(ai.models.generateContent);
const DATA_DAY = "2026-10-01";
const BRAND = { brand: { brand_id: "web", display_name: "PilotStore", short_name: "PilotStore", stores: [], timezone: "Asia/Kolkata" } } as unknown as ReturnType<typeof getBrand>;
const LINE = /DATES: today is \w{3} \d{1,2} \w{3} \d{4} \(IST\)\. The latest complete data day is Thu 1 Oct 2026\./;

type Call = { contents: { role: string; parts: { text?: string }[] }[]; config: { systemInstruction?: string } };
const lastCall = (): Call => mGen.mock.calls.at(-1)![0] as unknown as Call;
const userText = (c: Call) => c.contents.filter((x) => x.role === "user").flatMap((x) => x.parts.map((p) => p.text ?? "")).join("\n");

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(latestDataDay).mockResolvedValue(DATA_DAY);
  vi.mocked(getBrand).mockReturnValue(BRAND);
  mGen.mockRejectedValue(new Error("400 bad request (test stub)"));
});

describe("the DATES line in each prompt, never in the cached prefix", () => {
  it("planner: in the question turn; the system instruction is byte-identical to buildPlannerPrompt", async () => {
    mGen.mockResolvedValue({ text: JSON.stringify({ intent: "question", tables: [], metrics: [], metricCalls: [], contract: [] }), candidates: [{ finishReason: "STOP" }] } as never);
    await planQuestion("daily net sales during our peak week in August", [], "none", "  Web (store_id: web)");
    const c = lastCall();
    expect(userText(c)).toMatch(LINE);
    expect(c.config.systemInstruction).toBe(buildPlannerPrompt("none", "  Web (store_id: web)"));
    expect(c.config.systemInstruction).not.toContain("DATES:");
  });

  it("composer: in the first user turn; not in the system prompt", async () => {
    await runComposer({ question: "daily net sales during our peak week in August", model: "m", emit: vi.fn() });
    const c = mGen.mock.calls[0]![0] as unknown as Call;
    expect(userText(c)).toMatch(LINE);
    expect(c.config.systemInstruction).toBe(composerSystemPrompt());
    expect(c.config.systemInstruction).not.toContain("DATES:");
  });

  it("agent: in the first user turn; not in the static prefix", async () => {
    resetPrefixCache();
    const input: AgentTurnInput = {
      question: "daily net sales during our peak week in August",
      options: {},
      storeList: "  Web (store_id: web)",
      contents: undefined,
      turns: 0,
      toolCalls: 0,
      nudged: false,
      ledger: [],
      investigation: undefined,
      contract: undefined,
      emit: vi.fn(),
    };
    await agentTurn(input).catch(() => undefined);
    const c = mGen.mock.calls[0]![0] as unknown as Call;
    expect(userText(c)).toMatch(LINE);
    const prefix = c.config.systemInstruction ?? agentSystemPrompt({ storeList: input.storeList });
    expect(prefix).not.toContain("DATES:");
  });

  it("answer: below the per-question marker; the rules above it are byte-identical", async () => {
    const plan = { intent: "question", tables: ["v4_trading_day"], metrics: [], metricCalls: [], invalidRefs: [], closestMetrics: [], subQuestions: [], matchedRegistryId: null, matchReason: "", contract: [] } as unknown as PlannerResult;
    await writeAnswerStep({
      question: "daily net sales during our peak week in August",
      opts: {},
      plan,
      gathered: [],
      investigation: null,
      contents: [{ role: "user", parts: [{ text: "daily net sales during our peak week in August" }] }] as never,
      storeList: "  Web (store_id: web)",
      dataSnapshot: "SNAPSHOT",
    }).catch(() => undefined);
    const sys = lastCall().config.systemInstruction!;
    const marker = "Everything below this line is specific to THIS question";
    expect(sys).toMatch(LINE);
    expect(sys.indexOf("DATES:")).toBeGreaterThan(sys.indexOf(marker));
    const without = buildSystemPrompt("  Web (store_id: web)", "SNAPSHOT", undefined, undefined, undefined, undefined, ["v4_trading_day"]);
    expect(sys.slice(0, sys.indexOf(marker))).toBe(without.slice(0, without.indexOf(marker)));
  });

  it("the demo: the line names its fixed data day as today", async () => {
    vi.mocked(getBrand).mockReturnValue(null);
    vi.mocked(latestDataDay).mockResolvedValue("2026-08-08");
    await runComposer({ question: "sales in July", model: "m", emit: vi.fn() });
    const c = mGen.mock.calls[0]![0] as unknown as Call;
    expect(userText(c)).toContain("DATES: today is Sat 8 Aug 2026 (this sample workspace's clock is fixed at its latest data day). The latest complete data day is Sat 8 Aug 2026.");
  });
});
