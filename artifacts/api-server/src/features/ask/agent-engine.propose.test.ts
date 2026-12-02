/**
 * propose_card inside the agent loop (agent-engine.ts): the declaration and
 * the prompt text, runTool's branch (verdict as the reply, one retry, then the
 * attempt ends), runToolCalls' evidence ids after a tile's seeded plan, and
 * planFromLedger carrying the proposal onto the plan. The model and the
 * executor are mocked; the proposal logic (propose-card.ts) runs for real.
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
vi.mock("./rca-engine.js", () => ({ computeAnomalyCheck: vi.fn(), runRcaInvestigation: vi.fn() }));
vi.mock("./rca-graph.js", () => ({ invokeRcaGraph: vi.fn() }));
vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));
vi.mock("./dimension-resolver.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./dimension-resolver.js")>();
  return { ...real, resolveDimensionFilter: vi.fn() };
});
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import {
  AGENT_TOOLS,
  agentSystemPrompt,
  planFromLedger,
  questionPreamble,
  runTool,
  runToolCalls,
  seededTileOf,
  type AgentTurnInput,
  type FunctionCall,
} from "./agent-engine.js";
import type { CardProposalsDeps } from "./card-proposals.js";
import type { BoardToolProposal } from "./propose-card.js";

const mExec = vi.mocked(executeMetricCalls);
const emit = vi.fn();

const byStore = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
  status: "ok",
  label: "Net Sales (₹) by store_id (last 7d)",
  series: [
    { store_id: "s1", net_sales: 4412000 },
    { store_id: "s2", net_sales: 4390000 },
  ],
  ...over,
});

const tilePlan = {
  sourceQuestion: "Net sales by store, last 7 days",
  title: "Net sales by store · 7 days",
  metricCalls: [byStore().call],
  answer: {
    answerType: "table",
    tableData: [
      { Store: "Indiranagar", "Net Sales": "₹44.1L" },
      { Store: "Whitefield", "Net Sales": "₹43.9L" },
    ],
    metrics: [{ table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" }],
  },
};

const addArgs = (evidence = ["e0"]) => ({ action: "add", reason: "Pin the store ranking", spec: { title: "Net sales by store · 7 days", evidence, baseline: "average of rows" } });

beforeEach(() => {
  vi.resetAllMocks();
});

describe("the declaration and the prompt", () => {
  it("propose_card is declared with the spec's grammar: action + reason required, the card spec, the move direction", () => {
    const decl = AGENT_TOOLS.find((t) => t.name === "propose_card")!;
    const schema = decl.parametersJsonSchema as { required: string[]; properties: Record<string, { enum?: string[]; properties?: Record<string, unknown> }> };
    expect(schema.required).toEqual(["action", "reason"]);
    expect(schema.properties["action"]!.enum).toEqual(["add", "replace", "remove", "move"]);
    expect(Object.keys(schema.properties["spec"]!.properties!)).toEqual(["title", "answerType", "chartType", "evidence", "columns", "baseline", "component"]);
    expect(schema.properties["direction"]!.enum).toEqual(["up", "down", "top", "bottom"]);
  });

  it("the static prompt says how an edit turn ends and renders the card rules once, from card-rules.ts", () => {
    const p = agentSystemPrompt({ storeList: "s1 Indiranagar" });
    expect(p).toContain("ends with ONE propose_card call, then finish");
    expect(p).toContain("CARD RULES (what propose_card is held to");
    expect(p).toContain("The card TITLE is a NAME");
    expect(p.match(/CARD RULES/g)).toHaveLength(1);
  });

  it("a tile turn's first-turn preamble lists its stored plan as e0… and says new ids start after it", () => {
    const with_ = questionPreamble({ destination: "pulse", question: "Make it a bar chart", tilePlan });
    expect(with_).toContain('THE TILE IN CONTEXT ("Net sales by store · 7 days")');
    expect(with_).toMatch(/- e0: v4_trading_day\.net_sales by store_id/);
    expect(with_).toContain("start at e1");
    expect(questionPreamble({ destination: "none", question: "Net sales by store" })).not.toContain("THE TILE IN CONTEXT");
    expect(seededTileOf(undefined)).toBeUndefined();
    expect(seededTileOf(tilePlan)).toMatchObject({ calls: tilePlan.metricCalls, title: tilePlan.title });
  });
});

describe("runTool propose_card", () => {
  it("an attachable card on a plain ask: the proposal names no board, and the reply says the app shows it for approval", async () => {
    const out = await runTool("propose_card", addArgs(), { question: "Show net sales by store for the last 7 days", ledger: [byStore()], emit });
    expect(out.ok).toBe(true);
    expect(out.proposal).toMatchObject({ kind: "board", tool: "propose_card", action: "add", attachable: true, final: false });
    expect((out.proposal as BoardToolProposal).boardProposal).toMatchObject({ action: "add", boardSlug: null });
    expect(out.response).toMatchObject({ attachable: true, note: expect.stringContaining("never perform it") });
    expect(mExec).not.toHaveBeenCalled();
  });

  it("the first failure goes back to the model with the errors; the second is final; a third call is refused", async () => {
    const ctx = { question: "Show net sales by store", ledger: [byStore()], emit };
    const first = await runTool("propose_card", addArgs(["e5"]), ctx);
    expect(first.ok).toBe(false);
    expect(first.proposal).toMatchObject({ attachable: false, final: false });
    expect(first.response["hint"]).toMatch(/call propose_card once more/);

    const second = await runTool("propose_card", addArgs(["e5"]), { ...ctx, proposalFailures: 1 });
    expect(second.proposal).toMatchObject({ attachable: false, final: true });
    expect(second.response["hint"]).toMatch(/Do not call propose_card again/);

    const third = await runTool("propose_card", addArgs(), { ...ctx, proposalFailures: 2 });
    expect(third.proposal).toBeUndefined();
    expect(third.response["error"]).toMatch(/already failed twice/);
  });

  it("a board-context replace resolves the named tile through the injected board lookup", async () => {
    const deps = {
      getBoardDetail: async () => ({ slug: "b1", title: "b1", cards: [{ id: "r1", cardId: "c1", title: "Store sales ranking" }] }),
      getPulse: async () => null,
    } as unknown as CardProposalsDeps;
    const out = await runTool(
      "propose_card",
      { action: "replace", target: { title: "store sales ranking" }, reason: "Weekly", spec: { title: "Store sales · 7 days", evidence: ["e0"] } },
      { question: "Make the store ranking weekly", ledger: [byStore()], emit, editTarget: { kind: "board", ref: "b1" }, destination: "board", proposalDeps: deps },
    );
    expect((out.proposal as BoardToolProposal).boardProposal).toMatchObject({ action: "replace", boardSlug: "b1", targetCardId: "c1" });
  });
});

describe("runToolCalls on a tile turn", () => {
  it("numbers the loop's own results after the seeded ids, and folds the step's proposal and failures", async () => {
    const lastWeek = byStore({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } }, label: "Net Sales (₹) by store_id (7 days earlier)" });
    mExec.mockResolvedValue([lastWeek]);
    const seeded = seededTileOf(tilePlan)!;
    const runCall: FunctionCall = { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } } };
    const step1 = await runToolCalls([runCall], [], { question: "Swap to the week before", ledger: [], emit, stepBase: 0, seeded });
    const reply = (step1.contents.at(-1)!.parts![0] as { functionResponse: { response: Record<string, unknown> } }).functionResponse.response;
    expect(reply["evidenceId"]).toBe("e1");
    expect(step1.trace[0]!.evidence).toBe("e1");

    const presentation: FunctionCall = { name: "propose_card", args: { action: "replace", reason: "As a bar chart", spec: { title: "Net sales by store · 7 days", answerType: "chart", chartType: "bar", evidence: ["e0"] } } };
    const broken: FunctionCall = { name: "propose_card", args: { action: "replace", reason: "x", spec: { title: "Store sales", evidence: ["e9"] } } };
    const deps = {
      getBoardDetail: async () => ({ slug: "b1", title: "b1", cards: [{ id: "r1", cardId: "c1", title: "Net sales by store · 7 days" }] }),
      getPulse: async () => null,
    } as unknown as CardProposalsDeps;
    const step2 = await runToolCalls([broken, presentation], step1.contents, {
      question: "Make it a bar chart",
      ledger: step1.gathered,
      emit,
      stepBase: 1,
      seeded,
      editTarget: { kind: "tile", ref: "b1:c1" },
      destination: "board",
      proposalDeps: deps,
    });
    expect((step2.proposal as BoardToolProposal).boardProposal).toMatchObject({ action: "replace", boardSlug: "b1", targetCardId: "c1" });
    expect(step2.proposal).toMatchObject({ presentationOnly: true, attachable: true, action: "replace" });
    expect(step2.proposalFailures).toBe(1);
  });
});

describe("planFromLedger carries the proposal", () => {
  const base = (over: Partial<AgentTurnInput> = {}) =>
    ({ question: "Show net sales by store", options: {}, ledger: [byStore()], investigation: undefined, contract: undefined, ...over }) as AgentTurnInput;

  it("onto the plan, and a turn that proposed a card is a board turn", async () => {
    const { proposal } = await runTool("propose_card", addArgs(), { question: "Show net sales by store", ledger: [byStore()], emit });
    const { plan } = planFromLedger(base({ proposal }), { intent: "question", coverage: [] }, "finished");
    expect(plan.proposal).toBe(proposal);
    expect(plan.intent).toBe("board");
  });

  it("no proposal → no field and the intent finish named", () => {
    const { plan } = planFromLedger(base(), { intent: "question", coverage: [] }, "finished");
    expect(plan).not.toHaveProperty("proposal");
    expect(plan.intent).toBe("question");
  });
});
