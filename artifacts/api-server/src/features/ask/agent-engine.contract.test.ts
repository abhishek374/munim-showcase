/**
 * set_contract's two 27-Sep changes (tds-reading plan T2b + §2.10):
 *
 *  - the abstention: `items: []` together with `noContractReason` is an
 *    accepted contract for a message with nothing to measure (a greeting, a
 *    policy question, a pure command); finish then passes the guard with
 *    empty coverage and the answer is prose with no evidence. An empty list
 *    WITHOUT a reason is rejected exactly as before, and a non-empty contract
 *    is checked exactly as before (the tracing guard, the finish guard).
 *  - the progress line: an ACCEPTED contract streams its items as one
 *    "Checking: …" event; an accepted empty contract streams "No figures
 *    needed — answering directly"; a rejected (untraced) contract streams
 *    neither.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./table-profile-tool.js", () => ({ fetchTableProfile: vi.fn() }));
vi.mock("./value-search-tool.js", () => ({ searchValues: vi.fn() }));
vi.mock("./undeclared-tables.js", () => ({ undeclaredTablesLine: vi.fn(() => ""), warmUndeclaredTables: vi.fn() }));
vi.mock("./rca-engine.js", () => ({ computeAnomalyCheck: vi.fn(), runRcaInvestigation: vi.fn() }));
vi.mock("./rca-graph.js", () => ({ invokeRcaGraph: vi.fn() }));
const flags = vi.hoisted(() => ({ verify: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    ASK_GATE_V2: false,
    ASK_RCA_STEER: false,
    get ASK_AGENT_VERIFY() {
      return flags.verify;
    },
  };
});
vi.mock("./anomaly-gate.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./anomaly-gate.js")>();
  return { ...real, evaluateGate: vi.fn() };
});
vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));
vi.mock("./dimension-resolver.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./dimension-resolver.js")>();
  return { ...real, resolveDimensionFilter: vi.fn() };
});
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("./named-day.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./named-day.js")>();
  return { ...real, latestDataDay: vi.fn() };
});

import { ai } from "@workspace/integrations-gemini-ai";
import type { MetricResult } from "./metric-tool.js";
import {
  AGENT_TOOLS,
  CONTRACT_PROGRESS_MAX,
  NO_CONTRACT_PROGRESS,
  agentSystemPrompt,
  agentTurn,
  checkFinishCoverage,
  contractProgressLine,
  planFromLedger,
  resetPrefixCache,
  runTool,
  runToolCalls,
  type AgentContract,
  type AgentTurnInput,
} from "./agent-engine.js";

const mGen = vi.mocked(ai.models.generateContent);
const emit = vi.fn();

const QUESTION = "How did Koramangala trade last week?";
/** Items that trace to QUESTION (contract-trace.ts: shared entity or words). */
const TRACED = ["net sales for Koramangala over last week", "net sales for Koramangala over the week before", "the change between them"];
/** Names a store the question never mentions — the tracing guard rejects it. */
const UNTRACED = "net sales for Whitefield over last week";

const ok = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } },
  status: "ok",
  value: 12345678,
  label: "Net Sales (₹) (last 7d)",
  ...over,
});

function modelCalls(calls: { name: string; args?: Record<string, unknown> }[]) {
  const parts = [{ thoughtSignature: "sig", thought: true, text: "thinking" }, ...calls.map((c) => ({ functionCall: { name: c.name, args: c.args ?? {} } }))];
  return {
    functionCalls: calls.map((c) => ({ name: c.name, args: c.args ?? {} })),
    candidates: [{ content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, thoughtsTokenCount: 200, totalTokenCount: 5240 },
    text: undefined,
  } as never;
}

function input(over: Partial<AgentTurnInput> = {}): AgentTurnInput {
  return {
    question: QUESTION,
    options: {},
    storeList: "  Koramangala (store_id: s2)",
    contents: undefined,
    turns: 0,
    toolCalls: 0,
    nudged: false,
    ledger: [],
    investigation: undefined,
    contract: undefined,
    emit,
    ...over,
  };
}

const EMPTY_ACCEPTED: AgentContract = { items: [], outputShape: "prose", causal: false, noContractReason: "a greeting, nothing to measure" };
const ctx = () => ({ question: QUESTION, ledger: [] as MetricResult[], emit });
const emitted = () => emit.mock.calls.filter(([stage]) => stage === "agent").map(([, detail]) => String(detail));

beforeEach(() => {
  vi.resetAllMocks();
  resetPrefixCache();
  flags.verify = false;
});

describe("the declaration", () => {
  it("adds noContractReason AFTER the existing fields, and the required list is unchanged (no reorder)", () => {
    const decl = AGENT_TOOLS.find((t) => t.name === "set_contract")!;
    const schema = decl.parametersJsonSchema as { required: string[]; properties: Record<string, { description?: string }> };
    expect(Object.keys(schema.properties)).toEqual(["items", "outputShape", "causal", "noContractReason"]);
    expect(schema.required).toEqual(["items", "outputShape", "causal"]);
    expect(schema.properties["noContractReason"]!.description).toMatch(/ONLY with items: \[\]/);
    expect(schema.properties["items"]!.description).toMatch(/^3 to 8 short items/);
    expect(agentSystemPrompt({ storeList: "s1" })).toContain("items: [] and noContractReason");
  });
});

describe("runTool set_contract — the abstention (T2b)", () => {
  it("items: [] with noContractReason is accepted as a prose, non-causal contract and says so as progress", async () => {
    const out = await runTool("set_contract", { items: [], outputShape: "number", causal: true, noContractReason: "a greeting — nothing to measure" }, ctx());
    expect(out.ok).toBe(true);
    expect(out.contract).toEqual({ items: [], outputShape: "prose", causal: false, noContractReason: "a greeting — nothing to measure" });
    expect(out.response).toMatchObject({ recorded: 0, items: [], noContractReason: "a greeting — nothing to measure" });
    expect(String(out.response["hint"])).toMatch(/finish now with empty coverage/);
    expect(emitted()).toEqual([NO_CONTRACT_PROGRESS]);
    expect(NO_CONTRACT_PROGRESS).toBe("No figures needed — answering directly");
  });

  it("items: [] WITHOUT a reason is still rejected, with no progress line and no contract recorded", async () => {
    for (const args of [{ items: [], outputShape: "prose", causal: false }, { items: [], outputShape: "prose", causal: false, noContractReason: "   " }, { outputShape: "prose", causal: false }]) {
      const out = await runTool("set_contract", args, ctx());
      expect(out.ok).toBe(false);
      expect(out.contract).toBeUndefined();
      expect(String(out.response["error"])).toMatch(/items must be a non-empty list/);
      expect(String(out.response["error"])).toMatch(/noContractReason/);
    }
    expect(emit).not.toHaveBeenCalled();
  });

  it("a non-empty contract is untouched: traced items are recorded as before (1 item included — the code never enforced the prompt's 3), and a reason beside them is ignored", async () => {
    const one = await runTool("set_contract", { items: [TRACED[0]], outputShape: "number", causal: false }, ctx());
    expect(one.ok).toBe(true);
    expect(one.contract).toEqual({ items: [TRACED[0]], outputShape: "number", causal: false });
    const withReason = await runTool("set_contract", { items: TRACED, outputShape: "number", causal: false, noContractReason: "ignored" }, ctx());
    expect(withReason.ok).toBe(true);
    expect(withReason.contract).toEqual({ items: TRACED, outputShape: "number", causal: false });
    expect(withReason.contract).not.toHaveProperty("noContractReason");
  });

  it("a non-empty contract with an untraced item is rejected exactly as before — a reason does not buy it in", async () => {
    const out = await runTool("set_contract", { items: [TRACED[0], UNTRACED], outputShape: "number", causal: false, noContractReason: "please accept" }, ctx());
    expect(out.ok).toBe(false);
    expect(out.response["untraced"]).toEqual([expect.stringContaining('"net sales for Whitefield over last week" names the store "Whitefield"')]);
    expect(out.contract).toEqual({ items: [TRACED[0]], outputShape: "number", causal: false });
  });
});

describe("the progress line (§2.10)", () => {
  it("an accepted contract emits ONE 'Checking: …' line with the items", async () => {
    const out = await runTool("set_contract", { items: TRACED, outputShape: "number", causal: false }, ctx());
    expect(out.ok).toBe(true);
    expect(emitted()).toEqual([`Checking: ${TRACED.join("; ")}`]);
  });

  it("a rejected (untraced) contract emits the restatement line and NOT 'Checking:'", async () => {
    const out = await runTool("set_contract", { items: [TRACED[0], UNTRACED], outputShape: "number", causal: false }, ctx());
    expect(out.ok).toBe(false);
    expect(emitted()).toEqual(["contract: 1 item(s) do not trace to the question — asking for a restatement"]);
    expect(emitted().some((d) => d.startsWith("Checking:"))).toBe(false);
  });

  it("through runToolCalls: the accepted contract is recorded on the step AND streamed; the untraced one is neither", async () => {
    const accepted = await runToolCalls([{ name: "set_contract", args: { items: TRACED, outputShape: "number", causal: false } }], [], { ...ctx(), stepBase: 0 });
    expect(accepted.contract).toEqual({ items: TRACED, outputShape: "number", causal: false });
    expect(emitted()).toContain(`Checking: ${TRACED.join("; ")}`);
    emit.mockClear();
    const rejected = await runToolCalls([{ name: "set_contract", args: { items: [UNTRACED], outputShape: "number", causal: false } }], [], { ...ctx(), stepBase: 0 });
    expect(rejected.contract).toBeUndefined();
    expect(emitted().some((d) => d.startsWith("Checking:"))).toBe(false);
    // The trace row still says the call failed (the existing "→ error" line) — not a Checking line.
    expect(emitted().some((d) => d.startsWith("set_contract(") && d.includes("→ error"))).toBe(true);
  });

  it("caps the line at CONTRACT_PROGRESS_MAX characters and ends it with an ellipsis", () => {
    const short = contractProgressLine(["net sales, HSR, last 7 days", "the prior 7 days"]);
    expect(short).toBe("Checking: net sales, HSR, last 7 days; the prior 7 days");
    const long = contractProgressLine(Array.from({ length: 8 }, (_, i) => `contract item number ${i + 1} with a long window description over several words`));
    expect(long.length).toBeLessThanOrEqual(CONTRACT_PROGRESS_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(long.startsWith("Checking: contract item number 1")).toBe(true);
    // Whitespace inside an item is normalised so the line stays one line.
    expect(contractProgressLine(["net\n  sales"])).toBe("Checking: net sales");
  });
});

describe("the finish guard with an empty contract", () => {
  it("an ACCEPTED empty contract passes with empty coverage — no causal rule, no type rule, even on a question the type rule would call a ranking", () => {
    for (const question of ["hello there", "should I close HSR on Mondays?", "Which store should I close?"]) {
      const check = checkFinishCoverage(EMPTY_ACCEPTED, { intent: "question", coverage: [] }, [], undefined, { question });
      expect(check).toEqual({ ok: true, failing: [], noInvestigation: false });
    }
    // Coverage absent altogether is the same empty coverage.
    expect(checkFinishCoverage(EMPTY_ACCEPTED, { intent: "question" }, [], undefined, { question: "thanks!" }).ok).toBe(true);
  });

  it("nothing is loosened for a contract that is not the abstention: items: [] without the reason still takes the type rule, and a non-empty contract is checked as before", () => {
    // Not produced by runTool (it rejects that shape), but the guard's contract with it is unchanged: the type rule runs on the ranking question.
    const bare: AgentContract = { items: [], outputShape: "prose", causal: false };
    const ranking = checkFinishCoverage(bare, { intent: "question", coverage: [] }, [], undefined, { question: "Which store should I close?" });
    expect(ranking.ok).toBe(false);
    expect(ranking.typeCheck?.type).toBe("ranking");
    // A real contract item missing from coverage still fails.
    const real: AgentContract = { items: [TRACED[0]], outputShape: "number", causal: false };
    const missing = checkFinishCoverage(real, { intent: "question", coverage: [] }, [ok()], undefined, { question: QUESTION });
    expect(missing.ok).toBe(false);
    expect(missing.failing).toEqual([{ item: TRACED[0], why: "missing from finish's coverage" }]);
  });

  it("agentTurn: with the guard on, finish after an accepted empty contract is accepted first time — prose plan, no calls, no open items", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: { intent: "question", coverage: [] } }]));
    const out = await agentTurn(input({ question: "hello there", contract: EMPTY_ACCEPTED, turns: 1, toolCalls: 1 }));
    if (out.kind !== "finish") throw new Error(`expected finish, got ${out.kind}`);
    expect(out.stop).toBe("finished");
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.contract).toEqual([]);
    expect(out.plan.metricCalls).toEqual([]);
    expect(out.plan.subQuestions).toEqual([]);
    expect(out.coverage).toEqual([]);
    expect(out.causal).toBe(false);
    expect(emitted().some((d) => d.startsWith("finish rejected"))).toBe(false);
  });

  it("planFromLedger on an accepted empty contract: an empty contract, empty coverage, and no checklist even on a budget stop", () => {
    const finished = planFromLedger({ question: "hello there", options: {}, ledger: [], investigation: undefined, contract: EMPTY_ACCEPTED }, { intent: "question", coverage: [] }, "finished");
    expect(finished.plan.contract).toEqual([]);
    expect(finished.plan.subQuestions).toEqual([]);
    expect(finished.coverage).toEqual([]);
    const budget = planFromLedger({ question: "hello there", options: {}, ledger: [], investigation: undefined, contract: EMPTY_ACCEPTED }, undefined, "budget");
    expect(budget.plan.subQuestions).toEqual([]);
  });
});
describe("finish coverage cites a read board", () => {
  const contract = { items: ["how the business is doing this week"], outputShape: "prose" as const, causal: false };
  const finish = { intent: "question", coverage: [{ item: "how the business is doing this week", status: "covered", evidence: "board sales-hourly" }] };

  it("covered by a board read this turn", () => {
    expect(checkFinishCoverage(contract, finish, [], null, { boardsRead: ["sales-hourly"] }).ok).toBe(true);
  });

  it("a board that was not read covers nothing", () => {
    expect(checkFinishCoverage(contract, finish, [], null, { boardsRead: ["product-catalogue"] }).ok).toBe(false);
    expect(checkFinishCoverage(contract, finish, [], null).ok).toBe(false);
  });
});
