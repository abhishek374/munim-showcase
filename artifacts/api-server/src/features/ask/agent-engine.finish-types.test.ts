/**
 * The finish guard's per-question-type rules (ASK_AGENT_VERIFY, finish-types.ts)
 * through agentTurn: for each type, a finish with the wrong evidence shape is
 * rejected ONCE with a reply naming the type and what is missing; the same
 * finish with the right evidence is accepted; and a second failing finish is
 * accepted with a sub-question telling the answer to say plainly what could
 * not be established. The flag off changes nothing. The model, the data edge
 * and every IO seam are mocked, as in agent-engine.test.ts.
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
const flags = vi.hoisted(() => ({ verify: true }));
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
import { latestDataDay } from "./named-day.js";
import { agentTurn, checkFinishCoverage, resetPrefixCache, type AgentContract, type AgentTurnInput } from "./agent-engine.js";
import { classifyFinishType, countedListAsk, rankingAsk } from "./finish-types.js";
import type { AgentProposal } from "./propose-card.js";

const mGen = vi.mocked(ai.models.generateContent);
const mEdge = vi.mocked(latestDataDay);
const EDGE = "2026-08-08";

const ok = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } },
  status: "ok",
  value: 12345678,
  label: "Net Sales (₹) (last 7d)",
  ...over,
});
const storeRows = (n: number) => Array.from({ length: n }, (_, i) => ({ store_id: `s${i + 1}`, value: 1000 - i }));

function finishCall(coverage: { item: string; status: string; evidence?: string; note?: string }[], intent = "question") {
  return {
    functionCalls: [{ name: "finish", args: { intent, coverage } }],
    candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "finish", args: { intent, coverage } } }] } }],
    usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, totalTokenCount: 5040 },
    text: undefined,
  } as never;
}

function input(over: Partial<AgentTurnInput>): AgentTurnInput {
  return {
    question: "q",
    options: {},
    storeList: "  Koramangala (store_id: s2)",
    contents: undefined,
    turns: 3,
    toolCalls: 3,
    nudged: false,
    ledger: [],
    investigation: undefined,
    contract: undefined,
    emit: vi.fn(),
    ...over,
  };
}

/** One type's three paths: rejected once, accepted with the right evidence, accepted on the second failure with the not-established line. */
async function threePaths(
  type: string,
  base: Partial<AgentTurnInput>,
  wrong: MetricResult[],
  right: MetricResult[],
  coverage: { item: string; status: string; evidence?: string }[],
  expectProblem: RegExp,
  intent = "question",
) {
  mGen.mockResolvedValue(finishCall(coverage, intent));
  const first = await agentTurn(input({ ...base, ledger: wrong }));
  expect(first.kind).toBe("rejected");
  if (first.kind !== "rejected") return;
  expect(first.check.typeCheck?.type).toBe(type);
  expect(first.check.typeCheck?.problems.join(" ")).toMatch(expectProblem);
  const reply = first.contents[first.contents.length - 1]!.parts![0]!.functionResponse!.response as { accepted: boolean; error: string; problems: string[]; hint: string };
  expect(reply.accepted).toBe(false);
  expect(reply.error).toContain(`this ${type} question's evidence is the wrong shape`);
  expect(reply.problems.some((p) => p.startsWith(`${type}: `))).toBe(true);
  expect(reply.hint).toContain("The next finish is accepted as it is");

  const fixed = await agentTurn(input({ ...base, ledger: right, contents: first.contents, finishRejected: 1 }));
  expect(fixed.kind).toBe("finish");
  if (fixed.kind !== "finish") return;
  expect(fixed.failedCheck).toBeUndefined();
  expect(fixed.plan.subQuestions).toEqual([]);

  const second = await agentTurn(input({ ...base, ledger: wrong, contents: first.contents, finishRejected: 1 }));
  expect(second.kind).toBe("finish");
  if (second.kind !== "finish") return;
  expect(second.failedCheck?.typeCheck?.type).toBe(type);
  const line = second.plan.subQuestions.find((s) => s.includes("evidence is incomplete"));
  expect(line).toMatch(/Say plainly what could not be established; do not present it as answered\.$/);
  expect(line).toMatch(expectProblem);
}

beforeEach(() => {
  vi.resetAllMocks();
  resetPrefixCache();
  flags.verify = true;
  mEdge.mockResolvedValue(EDGE);
});

describe("classification — the router's type first, the code rules as fallback (question-type.ts)", () => {
  const c = (items: string[], causal = false, outputShape = "number"): AgentContract => ({ items, outputShape: outputShape as AgentContract["outputShape"], causal });
  it("the router's type wins over the wording, the contract and finish's intent", () => {
    expect(classifyFinishType({ question: "sales last week", contract: c(["net sales"]), routeLabel: "why" })).toEqual({ type: "why", by: "router label why", source: "router" });
    expect(classifyFinishType({ question: "send this every morning", contract: c(["net sales"]), routeLabel: "pulse" })).toMatchObject({ type: "pulse", source: "router" });
    expect(classifyFinishType({ question: "net sales", contract: c(["net sales"]), routeLabel: "comparison" })).toMatchObject({ type: "comparison", source: "router" });
    // wording that the code rules would read as a comparison / a why / a board ask
    expect(classifyFinishType({ question: "Net sales this week vs last week", contract: c(["net sales"]), routeLabel: "lookup" })).toMatchObject({ type: "lookup", source: "router" });
    expect(classifyFinishType({ question: "Why did sales drop?", contract: c(["net sales"], true), routeLabel: "trend" })).toMatchObject({ type: "trend", source: "router" });
    expect(classifyFinishType({ question: "net sales by store", contract: c(["net sales"]), finishIntent: "board", routeLabel: "ranking" })).toMatchObject({ type: "ranking", source: "router" });
  });
  it("a routing label, 'unknown' or no router → the code rules", () => {
    for (const routeLabel of ["needs_new_data", "edit_previous", "pushback", "unknown", undefined]) {
      expect(classifyFinishType({ question: "Net sales this week vs last week", contract: c(["net sales"]), ...(routeLabel ? { routeLabel } : {}) })).toEqual({
        type: "comparison",
        by: "comparison words",
        source: "fallback",
      });
    }
  });
  it("the code rules: the contract, finish's intent, then the words", () => {
    expect(classifyFinishType({ question: "Why did sales drop?", contract: c(["net sales"], true) }).type).toBe("why");
    expect(classifyFinishType({ question: "put this on my board", contract: c(["net sales"]), finishIntent: "board" }).type).toBe("board_edit");
    expect(classifyFinishType({ question: "send this every morning", contract: c(["net sales"]), finishIntent: "pulse" }).type).toBe("pulse");
    expect(classifyFinishType({ question: "Net sales this week vs last week", contract: c(["net sales"]) }).type).toBe("comparison");
    expect(classifyFinishType({ question: "How is Whitefield tracking against target?", contract: c(["net sales"]) }).type).toBe("comparison");
    expect(classifyFinishType({ question: "net sales last 7 days", contract: c(["net sales last 7 days", "net sales the week before"]) }).type).toBe("comparison");
    expect(classifyFinishType({ question: "Which store sold the most last week?", contract: c(["net sales by store"]) }).type).toBe("ranking");
    expect(classifyFinishType({ question: "Top 5 SKUs by units", contract: c(["units by sku"]) }).type).toBe("ranking");
    expect(classifyFinishType({ question: "How has net sales trended over the last 14 days?", contract: c(["net sales"]) }).type).toBe("trend");
    expect(classifyFinishType({ question: "Net sales yesterday", contract: c(["net sales yesterday"]) }).type).toBe("lookup");
    // "what is the target" alone is a lookup, not a comparison
    expect(classifyFinishType({ question: "What is the July target for Koramangala?", contract: c(["target for July"]) }).type).toBe("lookup");
  });
  it("reads the ranked noun and the N asked", () => {
    expect(rankingAsk("Top 5 stores by net sales")).toMatchObject({ noun: "stores", dim: "store_id", n: 5 });
    expect(rankingAsk("the top three categories")).toMatchObject({ noun: "categories", n: 3 });
    expect(rankingAsk("which store did best")).toMatchObject({ noun: "store", n: null });
  });
  it("reads the list a question counts: the N and the noun it stands before", () => {
    expect(countedListAsk("Which 5 SKUs sold the most units in the last 7 days?")).toMatchObject({ n: 5, noun: "skus", roots: ["sku", "product", "item"], direction: "desc" });
    expect(countedListAsk("Top 5 stores by net sales over the last 7 days.")).toMatchObject({ n: 5, noun: "stores", direction: "desc" });
    expect(countedListAsk("What are the bottom five stores by net sales yesterday?")).toMatchObject({ n: 5, noun: "stores", direction: "asc" });
    expect(countedListAsk("Which stores sold the most of our 3 best-selling SKUs?")).toMatchObject({ n: 3, noun: "skus" });
    // the count belongs to the noun after it, not to the first ranked noun
    expect(countedListAsk("Which categories do the top 10 customers by spend this month buy?")).toBeNull();
    // a window is not a list, and neither is a question that ranks nothing
    expect(countedListAsk("Which store sold the most in the last 7 days?")).toBeNull();
    expect(countedListAsk("Top 3 days by net sales")).toBeNull();
    expect(countedListAsk("Net sales for the 3 stores in the east zone")).toBeNull();
  });
});

describe("lookup / number: the right metric over the asked window", () => {
  const contract: AgentContract = { items: ["net sales yesterday"], outputShape: "number", causal: false };
  const cover = [{ item: "net sales yesterday", status: "covered", evidence: "e0" }];
  it("a named day: a 7-day figure is rejected once, the day's figure is accepted, the second failure is told to the user", async () => {
    await threePaths(
      "lookup",
      { question: "What were net sales yesterday?", contract },
      [ok({ window: { start: "2026-08-02", end: EDGE } })],
      [ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { start: EDGE, end: EDGE } }, window: { start: EDGE, end: EDGE } })],
      cover,
      /cites e0 over 2026-08-02 → 2026-08-08, but the question asks for 2026-08-08 \("yesterday"\)/,
    );
  });

  it("last N days: a 7-day window for a 14-day question is rejected; lastNDays 14 passes", async () => {
    const c14: AgentContract = { items: ["net sales last 14 days"], outputShape: "number", causal: false };
    await threePaths(
      "lookup",
      { question: "Net sales over the last 14 days?", contract: c14 },
      [ok()],
      [ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 14 } } })],
      [{ item: "net sales last 14 days", status: "covered", evidence: "e0" }],
      /the question asks for the last 14 days/,
    );
  });

  it("the metric the item names: bills covered by a net-sales result is rejected", () => {
    const check = checkFinishCoverage(
      { items: ["bills last 7 days"], outputShape: "number", causal: false },
      { coverage: [{ item: "bills last 7 days", status: "covered", evidence: "e0" }] },
      [ok()],
      undefined,
      { question: "How many bills last 7 days?", dataEdge: EDGE },
    );
    expect(check.ok).toBe(false);
    expect(check.failing).toEqual([]);
    expect(check.typeCheck?.problems).toEqual(['"bills last 7 days": cites e0 (v4_trading_day.net_sales), not bills']);
    const right = checkFinishCoverage(
      { items: ["bills last 7 days"], outputShape: "number", causal: false },
      { coverage: [{ item: "bills last 7 days", status: "covered", evidence: "e0" }] },
      [ok({ call: { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }, label: "Bills (last 7d)" })],
      undefined,
      { question: "How many bills last 7 days?", dataEdge: EDGE },
    );
    expect(right.ok).toBe(true);
  });

  it("the router's type decides which rule runs: 'trend' holds a one-number answer to the trend rule; without the router the same finish is a lookup and passes", () => {
    const c14: AgentContract = { items: ["net sales last 14 days"], outputShape: "number", causal: false };
    const cover14 = { coverage: [{ item: "net sales last 14 days", status: "covered", evidence: "e0" }] };
    const ledger = [ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 14 } } })];
    const routed = checkFinishCoverage(c14, cover14, ledger, undefined, { question: "Net sales over the last 14 days", routeLabel: "trend", dataEdge: EDGE });
    expect(routed.typeCheck).toMatchObject({ type: "trend", source: "router", by: "router label trend" });
    expect(routed.typeCheck?.problems).toEqual(["a trend needs a dated series — the metric by date (or week / month), at least 3 points; the ledger has none"]);
    expect(checkFinishCoverage(c14, cover14, ledger, undefined, { question: "Net sales over the last 14 days", dataEdge: EDGE }).ok).toBe(true);
    expect(checkFinishCoverage(c14, cover14, ledger, undefined, { question: "Net sales over the last 14 days", routeLabel: "needs_new_data", dataEdge: EDGE }).ok).toBe(true);
  });

  it("through agentTurn: the router's 'ranking' is the type for a question worded as a lookup", async () => {
    const contract: AgentContract = { items: ["net sales last 7 days"], outputShape: "number", causal: false };
    mGen.mockResolvedValue(finishCall([{ item: "net sales last 7 days", status: "covered", evidence: "e0" }]));
    const out = await agentTurn(input({ question: "Net sales by store last week", contract, ledger: [ok()], routeLabel: "ranking" }));
    expect(out.kind).toBe("rejected");
    if (out.kind !== "rejected") return;
    expect(out.check.typeCheck).toMatchObject({ type: "ranking", source: "router" });
    expect(out.check.typeCheck?.problems.join(" ")).toMatch(/a ranking needs a breakdown by stores?; the ledger has no breakdown/);
  });

  it("no data edge (the data service unreachable): the named day is not judged", () => {
    const check = checkFinishCoverage(contract, { coverage: cover }, [ok({ window: { start: "2026-08-02", end: EDGE } })], undefined, { question: "What were net sales yesterday?", dataEdge: null });
    expect(check.ok).toBe(true);
  });
});

describe("comparison: both sides over the same window length", () => {
  const contract: AgentContract = { items: ["net sales last 7 days", "net sales the week before"], outputShape: "table", causal: false };
  const cover = [
    { item: "net sales last 7 days", status: "covered", evidence: "e0" },
    { item: "net sales the week before", status: "covered", evidence: "e0" },
  ];
  it("one side is rejected once, the offset twin is accepted, the second failure is told to the user", async () => {
    await threePaths(
      "comparison",
      { question: "Net sales last 7 days vs the week before", contract },
      [ok()],
      [ok(), ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }, value: 11000000 })],
      cover,
      /only one side has evidence/,
    );
  });

  it("two sides of different lengths are rejected, naming both", () => {
    const check = checkFinishCoverage(contract, { coverage: cover }, [ok(), ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 6, offsetDays: 7 } } })], undefined, {
      question: "Net sales last 7 days vs the week before",
    });
    expect(check.typeCheck?.problems).toEqual(["e0 covers 7 days and e1 covers 6 days — the two sides of a comparison need the same window length"]);
  });

  it("an executor-computed change, a target over the same window, or two entities in one breakdown are both sides", () => {
    const q = { question: "Net sales last 7 days vs the week before" };
    expect(checkFinishCoverage(contract, { coverage: cover }, [ok({ change: 1, changePct: 1, comparedTo: "prior" })], undefined, q).ok).toBe(true);
    const target: AgentContract = { items: ["net sales last 7 days", "target last 7 days"], outputShape: "table", causal: false };
    expect(
      checkFinishCoverage(
        target,
        { coverage: [{ item: "net sales last 7 days", status: "covered", evidence: "e0" }, { item: "target last 7 days", status: "covered", evidence: "e1" }] },
        [ok(), ok({ call: { table: "v4_trading_day", metric: "target_value", dateRange: { lastNDays: 7 } }, label: "Target Value" })],
        undefined,
        { question: "Net sales last 7 days against target" },
      ).ok,
    ).toBe(true);
    const entities: AgentContract = { items: ["net sales Koramangala vs Indiranagar last 7 days"], outputShape: "table", causal: false };
    expect(
      checkFinishCoverage(
        entities,
        { coverage: [{ item: "net sales Koramangala vs Indiranagar last 7 days", status: "covered", evidence: "e0" }] },
        [ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }, series: storeRows(2) })],
        undefined,
        { question: "Koramangala vs Indiranagar net sales last 7 days" },
      ).ok,
    ).toBe(true);
  });
});

describe("trend: a dated series of at least 3 points", () => {
  const contract: AgentContract = { items: ["net sales by day over the last 14 days"], outputShape: "chart", causal: false };
  const cover = [{ item: "net sales by day over the last 14 days", status: "covered", evidence: "e0" }];
  const daily = (n: number) =>
    ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 14 } }, series: Array.from({ length: n }, (_, i) => ({ date: `2026-08-0${i + 1}`, value: i })) });
  it("one number is rejected once, the daily series is accepted, the second failure is told to the user", async () => {
    await threePaths("trend", { question: "How has net sales trended over the last 14 days?", contract }, [ok()], [daily(14)], cover, /a trend needs a dated series/);
  });
  it("two dated points are not a trend; three single-day calls are", () => {
    const q = { question: "How has net sales trended over the last 14 days?" };
    expect(checkFinishCoverage(contract, { coverage: cover }, [daily(2)], undefined, q).typeCheck?.problems).toEqual(["e0 has only 2 dated points — a trend needs at least 3"]);
    const day = (d: number) => ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1, offsetDays: d } } });
    expect(checkFinishCoverage(contract, { coverage: cover }, [day(0), day(1), day(2)], undefined, q).ok).toBe(true);
  });
});

describe("ranking: a breakdown by the asked dimension, enough rows for the N asked", () => {
  const contract: AgentContract = { items: ["net sales by store last week", "the top 5 stores"], outputShape: "table", causal: false };
  const cover = [
    { item: "net sales by store last week", status: "covered", evidence: "e0" },
    { item: "the top 5 stores", status: "covered", evidence: "e0" },
  ];
  const byStore = (over: Partial<MetricResult> = {}) => ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }, series: storeRows(11), ...over });
  it("a breakdown by the wrong dimension is rejected once, by store is accepted, the second failure is told to the user", async () => {
    await threePaths(
      "ranking",
      { question: "Which are the top 5 stores by net sales last week?", contract },
      [ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["category"], dateRange: { lastNDays: 7 } }, series: [{ category: "a", value: 1 }] })],
      [byStore()],
      cover,
      /a ranking needs a breakdown by stores; the breakdowns are e0 by category/,
    );
  });
  it("k=3 for a top 5 is too few rows; with no N asked, a filtered breakdown is not every store", () => {
    const q = { question: "Which are the top 5 stores by net sales last week?" };
    const capped = byStore({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 }, topKByChange: { compareOffsetDays: 7, k: 3 } }, series: storeRows(3) });
    expect(checkFinishCoverage(contract, { coverage: cover }, [capped], undefined, q).typeCheck?.problems).toEqual(["e0 has 3 rows (capped at k=3) — the question asks for the top 5"]);
    const all: AgentContract = { items: ["net sales by store last week"], outputShape: "table", causal: false };
    const filtered = byStore({
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 }, filters: [{ column: "store_id", op: "in", value: ["s1", "s2"] }] },
      series: storeRows(2),
    });
    const q2 = { question: "Which store sold the most last week?" };
    const cover2 = [{ item: "net sales by store last week", status: "covered", evidence: "e0" }];
    expect(checkFinishCoverage(all, { coverage: cover2 }, [filtered], undefined, q2).typeCheck?.problems).toEqual(["e0 has 2 rows (filtered to some store) — the question asks for every store"]);
    expect(checkFinishCoverage(all, { coverage: cover2 }, [byStore()], undefined, q2).ok).toBe(true);
  });
});

describe("board / pulse: a proposal exists (attachable, or its errors went back)", () => {
  const contract: AgentContract = { items: ["net sales by store last 7 days"], outputShape: "table", causal: false };
  const cover = [{ item: "net sales by store last 7 days", status: "covered", evidence: "e0" }];
  const ledger = [ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }, series: storeRows(11) })];
  const card = (attachable: boolean): AgentProposal => ({ kind: "board", tool: "propose_card", action: "add", attachable, errors: attachable ? [] : ["a chart holds one series"], presentationOnly: false, final: !attachable });

  it("no proposal is rejected once, a proposal is accepted, the second failure is told to the user", async () => {
    const base = { question: "Add net sales by store to my board", contract };
    mGen.mockResolvedValue(finishCall(cover, "board"));
    const first = await agentTurn(input({ ...base, ledger }));
    expect(first.kind).toBe("rejected");
    if (first.kind !== "rejected") return;
    expect(first.check.typeCheck).toMatchObject({ type: "board_edit", by: "finish intent board", source: "fallback" });
    expect(first.check.typeCheck?.problems).toEqual(["a board or pulse ask needs its proposal: no propose_card or draft_pulse call produced one"]);

    const fixed = await agentTurn(input({ ...base, ledger, proposal: card(true), contents: first.contents, finishRejected: 1 }));
    expect(fixed.kind === "finish" && fixed.failedCheck).toBeFalsy();

    const second = await agentTurn(input({ ...base, ledger, contents: first.contents, finishRejected: 1 }));
    expect(second.kind).toBe("finish");
    if (second.kind !== "finish") return;
    expect(second.plan.subQuestions).toEqual([
      "This board question's evidence is incomplete — a board or pulse ask needs its proposal: no propose_card or draft_pulse call produced one. Say plainly what could not be established; do not present it as answered.",
    ]);
  });

  it("a proposal whose errors went back to the model counts; the router's pulse label classifies it too", () => {
    expect(checkFinishCoverage(contract, { intent: "board", coverage: cover }, ledger, undefined, { question: "add it", proposal: card(false) }).ok).toBe(true);
    expect(checkFinishCoverage(contract, { intent: "question", coverage: cover }, ledger, undefined, { question: "send me this", routeLabel: "pulse" }).typeCheck).toMatchObject({ type: "pulse", source: "router" });
  });
});

describe("the flag off, and a why-question", () => {
  it("flag off: the same wrong-window finish is accepted as is", async () => {
    flags.verify = false;
    mGen.mockResolvedValue(finishCall([{ item: "net sales yesterday", status: "covered", evidence: "e0" }]));
    const out = await agentTurn(
      input({ question: "What were net sales yesterday?", contract: { items: ["net sales yesterday"], outputShape: "number", causal: false }, ledger: [ok({ window: { start: "2026-08-02", end: EDGE } })] }),
    );
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([]);
    // One read only: the first turn's DATES line (date-context.ts). The finish check itself never reads the edge with the flag off.
    expect(mEdge).toHaveBeenCalledTimes(1);
  });

  it("a why-question gets only the causal rule — no type check", () => {
    const check = checkFinishCoverage(
      { items: ["net sales last 7 days"], outputShape: "prose", causal: true },
      { coverage: [{ item: "net sales last 7 days", status: "covered", evidence: "e0" }] },
      [ok()],
      { outcome: "explained" } as never,
      { question: "Why did net sales drop yesterday?", dataEdge: EDGE },
    );
    expect(check.ok).toBe(true);
    expect(check.typeCheck).toBeUndefined();
  });
});
