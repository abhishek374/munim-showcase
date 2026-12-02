/**
 * Agent engine unit tests — the tool loop's mechanics with the model, the
 * executor and the RCA engine mocked: the table of contents, describe/search,
 * run_metric's reply and evidence ids, the finish → PlannerResult bridge, the
 * budget stop, the one-time nudge, and parallel tool replies folded into one
 * user turn. Prompt quality and stopping judgement are the eval bank's job.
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
// undeclared-tables.ts's cache is warmed out of band (loadContextStep) — a
// unit test that never calls warmUndeclaredTables() would already see "" and
// need no mock, but tableIndex()'s "line present" behaviour is asserted
// directly, so the getter is mocked and controlled per test.
vi.mock("./undeclared-tables.js", () => ({ undeclaredTablesLine: vi.fn(() => ""), warmUndeclaredTables: vi.fn() }));
vi.mock("./rca-engine.js", () => ({ computeAnomalyCheck: vi.fn(), runRcaInvestigation: vi.fn() }));
// RCA parity: run_investigation goes through the workflow rca node's entry
// point — the compiled subgraph's invoke function is the seam.
vi.mock("./rca-graph.js", () => ({ invokeRcaGraph: vi.fn() }));
// ASK_GATE_V2 per test: off = the v1 check (computeAnomalyCheck), on = the
// workflow anomalyGate node's evaluator (evaluateGate), mocked here.
// ASK_RCA_STEER per test: off = the unsteered subgraph (today's call), on = steered.
// ASK_AGENT_VERIFY per test: off = finish accepted as is, on = the finish guard.
const flags = vi.hoisted(() => ({ gateV2: false, rcaSteer: false, verify: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_GATE_V2() {
      return flags.gateV2;
    },
    get ASK_AGENT_VERIFY() {
      return flags.verify;
    },
    get ASK_RCA_STEER() {
      return flags.rcaSteer;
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
// The data edge a named day resolves against (named-day.ts) — per test;
// undefined after resetAllMocks = the data service is unreachable, no day resolved.
vi.mock("./named-day.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./named-day.js")>();
  return { ...real, latestDataDay: vi.fn() };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { COLUMN_VALUES } from "./semantic-layer/column-values.generated.js";
import { executeMetricCalls, type MetricCall, type MetricResult } from "./metric-tool.js";
import { fetchTableProfile } from "./table-profile-tool.js";
import { searchValues } from "./value-search-tool.js";
import { undeclaredTablesLine } from "./undeclared-tables.js";
import { latestDataDay, normalizeNamedDayWindows } from "./named-day.js";
import { computeAnomalyCheck, type Investigation } from "./rca-engine.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { evaluateGate, type GateEvidence, type GateOutcome } from "./anomaly-gate.js";
import { getRcaPriors } from "./rca-patterns.js";
import {
  AGENT_MAX_TOOL_CALLS,
  AGENT_TOOLS,
  agentSystemPrompt,
  agentTurn,
  answerFinish,
  checkFinishCoverage,
  NEEDS_INVESTIGATION,
  NO_INVESTIGATION_LINE,
  questionDirection,
  cardNumbersPreamble,
  compactTranscript,
  contractGrounding,
  describeTable,
  distinctValues,
  initialContents,
  markSupportingEvidence,
  planFromLedger,
  questionPreamble,
  RECOVERY_HEAD,
  recoveryPreamble,
  recoveryTextOf,
  resetPrefixCache,
  runTool,
  runToolCalls,
  searchMetrics,
  tableIndex,
  type AgentTurnInput,
  type Content,
} from "./agent-engine.js";

const mGen = vi.mocked(ai.models.generateContent);
const mCache = vi.mocked(ai.caches.create);
const mExec = vi.mocked(executeMetricCalls);
const mGate = vi.mocked(computeAnomalyCheck);
const mEval = vi.mocked(evaluateGate);
/** The RCA subgraph's invoke (rca-graph.ts) — the entry point the workflow's rca node uses, now the agent's too. */
const mInv = vi.mocked(invokeRcaGraph);
const withWriter = expect.objectContaining({ writer: expect.any(Function) });
const mPriors = vi.mocked(getRcaPriors);
const mEdge = vi.mocked(latestDataDay);
const mProfile = vi.mocked(fetchTableProfile);
const mSearchValues = vi.mocked(searchValues);
const mUndeclaredLine = vi.mocked(undeclaredTablesLine);

const ok = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } },
  status: "ok",
  value: 12345678,
  label: "Net Sales (₹) (last 7d)",
  ...over,
});

/** A Gemini response whose model turn carries the given function calls (and a thought signature). */
function modelCalls(calls: { name: string; args?: Record<string, unknown> }[]) {
  const parts = [{ thoughtSignature: "sig", thought: true, text: "thinking" }, ...calls.map((c) => ({ functionCall: { name: c.name, args: c.args ?? {} } }))];
  return {
    functionCalls: calls.map((c) => ({ name: c.name, args: c.args ?? {} })),
    candidates: [{ content: { role: "model", parts } }],
    usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 40, thoughtsTokenCount: 200, totalTokenCount: 5240 },
    text: undefined,
  } as never;
}
function modelText(text: string) {
  return {
    functionCalls: undefined,
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 20, totalTokenCount: 5020 },
    text,
  } as never;
}

const emit = vi.fn();
function input(over: Partial<AgentTurnInput> = {}): AgentTurnInput {
  return {
    question: "How did Koramangala trade last week?",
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

beforeEach(() => {
  vi.resetAllMocks();
  resetPrefixCache();
  flags.gateV2 = false;
  flags.verify = false;
});

describe("the table of contents and the openers", () => {
  it("lists every visible table, aggregates first", () => {
    const idx = tableIndex();
    const lines = idx.split("\n");
    expect(lines[0]).toMatch(/^- \S+ \[aggregate\]/);
    expect(idx).toContain("- v4_trading_day [aggregate]");
    expect(idx).toContain("- products [dimension]");
    expect(lines.length).toBeGreaterThan(20);
  });

  it("describe_table shows a metric-only grouping (period on the by_period metrics) and nothing on its siblings", () => {
    const table = Object.values(SEMANTIC_LAYER.tables).find((t) => t.metrics.some((m) => m.name === "mobile_error_session_rate_by_period"))!;
    const d = describeTable(table.name) as { dimensions: { column: string }[]; metrics: { metric: string; extraDimensions?: string[] }[] };
    expect(d.dimensions.map((x) => x.column)).not.toContain("period");
    expect(d.metrics.find((m) => m.metric === "mobile_error_session_rate_by_period")?.extraDimensions).toEqual(["period"]);
    expect(d.metrics.find((m) => m.metric === "mobile_error_session_rate")?.extraDimensions).toBeUndefined();
    const compact = compactTranscript([
      { role: "user", parts: [{ functionResponse: { name: "describe_table", response: d } }] },
      { role: "user", parts: [{ text: "later" }] },
    ]);
    const metrics = (compact[0]!.parts![0]!.functionResponse!.response as { metrics: string[] }).metrics;
    expect(metrics.find((m) => m.startsWith("mobile_error_session_rate_by_period"))).toMatch(/groups by period$/);
  });

  it("describe_table returns metrics, dimensions with values, and the rawSpec table", () => {
    const d = describeTable("v4_trading_day") as { metrics: { metric: string }[]; dimensions: { column: string; values?: string[] }[]; rawSpecTable: string; dateColumn: string };
    expect(d.metrics.map((m) => m.metric)).toContain("net_sales");
    expect(d.rawSpecTable).toBe("agg_trading_day");
    expect(d.dateColumn).toBe("date");
    // store_id is a dimension; its ids come from the STORES block of the
    // prompt (the data service), not from the generated column values.
    expect(d.dimensions.map((x) => x.column)).toContain("store_id");
    // A low-cardinality categorical carries its legal values inline.
    const withValues = d.dimensions.filter((x) => x.values?.length);
    expect(withValues.length).toBeGreaterThan(0);
  });

  it("describe_table on an unknown name answers with the index, not a guess", () => {
    const d = describeTable("sales_by_store");
    expect(String(d["error"])).toContain("Unknown table");
    expect(String(d["error"])).toContain("- v4_trading_day [aggregate]");
  });

  it("S3: a table's always-filter shows in describe_table and, as its own clause, on the index line", () => {
    const products = describeTable("products") as { alwaysFilter?: string; gotchas?: string[]; sampleQuestions?: string[] };
    expect(products.alwaysFilter).toContain("is_current");
    expect((describeTable("v4_inventory_snapshot") as { alwaysFilter?: string }).alwaysFilter).toMatch(/latestOnly/);
    const line = (name: string) => tableIndex().split("\n").find((l) => l.startsWith(`- ${name} [`))!;
    expect(line("products")).toContain("· ALWAYS FILTER: is_current = true");
    // Only the clause — the explanation after the dash stays in describe_table.
    expect(line("products")).not.toContain("slowly-changing");
    expect(line("hourly_billing")).toContain("ALWAYS FILTER: grain_level = 'store'");
    expect(line("v4_inventory_snapshot")).toContain("ALWAYS FILTER: latestOnly: true");
    // A table with neither carries no flag.
    const bare = Object.values(SEMANTIC_LAYER.tables).find((t) => !t.hidden && !t.alwaysFilter && !t.gotchas?.length)!;
    expect(line(bare.name)).not.toMatch(/ALWAYS FILTER|!gotchas/);
    expect(describeTable(bare.name)).not.toHaveProperty("alwaysFilter");
  });

  it("S3: a table with gotchas is flagged in the index and returns them, with its sample questions, from describe_table", () => {
    const t = Object.values(SEMANTIC_LAYER.tables).find((x) => !x.hidden && x.gotchas?.length && x.sampleQuestions?.length)!;
    const d = describeTable(t.name) as { gotchas?: string[]; sampleQuestions?: string[] };
    expect(d.gotchas).toEqual(t.gotchas);
    expect(d.sampleQuestions).toEqual(t.sampleQuestions);
    expect(tableIndex().split("\n").find((l) => l.startsWith(`- ${t.name} [`))).toContain("(!gotchas)");
    // The index stays one line per table and deterministic (cached prefix).
    expect(tableIndex()).toBe(tableIndex());
    expect(agentSystemPrompt({ storeList: "x" })).toContain("(!gotchas) has traps");
  });

  it("S3: metric-level gotchas ride on the metric's describe_table entry; the always-filter survives compaction", () => {
    // No metric declares gotchas yet — give one a line for the test, then restore it.
    const table = Object.values(SEMANTIC_LAYER.tables).find((t) => !t.hidden && t.alwaysFilter && t.metrics.length)!;
    const m = table.metrics[0]!;
    const before = m.gotchas;
    m.gotchas = ["sums the NETWORK rollup rows too unless the always-filter is kept"];
    try {
      const d = describeTable(table.name) as { metrics: { metric: string; gotchas?: string[] }[] };
      expect(d.metrics.find((x) => x.metric === m.name)?.gotchas).toEqual(["sums the NETWORK rollup rows too unless the always-filter is kept"]);
      expect(d.metrics.filter((x) => x.metric !== m.name).every((x) => x.gotchas === undefined || table.metrics.find((y) => y.name === x.metric)?.gotchas)).toBe(true);
      const compact = compactTranscript([
        { role: "user", parts: [{ functionResponse: { name: "describe_table", response: d } }] },
        { role: "user", parts: [{ text: "later" }] },
      ]);
      const r = compact[0]!.parts![0]!.functionResponse!.response as { alwaysFilter?: string; gotchas?: unknown };
      expect(r.alwaysFilter).toBe(table.alwaysFilter);
      expect(r.gotchas).toBeUndefined();
    } finally {
      if (before) m.gotchas = before;
      else delete m.gotchas;
    }
  });

  it("search_metrics finds a measure by its display name", () => {
    const r = searchMetrics("net sales") as { metrics: { table: string; metric: string }[] };
    expect(r.metrics.some((m) => m.table === "v4_trading_day" && m.metric === "net_sales")).toBe(true);
  });

  it("profile_table's description steers usage: only for an undeclared table, or a missing column — never instead of describe_table", () => {
    const t = AGENT_TOOLS.find((x) => x.name === "profile_table")!;
    expect(t.description).toMatch(/NOT in the TABLE INDEX/);
    expect(t.description).toMatch(/Never call this instead of describe_table/);
  });

  it("the undeclared-tables line is appended to the index only when warmed (agent-engine only — the workflow planner never reads it)", () => {
    mUndeclaredLine.mockReturnValue("");
    expect(tableIndex()).not.toMatch(/UNDECLARED/);
    mUndeclaredLine.mockReturnValue("UNDECLARED v3 tables (no TableDef — open with profile_table, never describe_table): a_new_table");
    const idx = tableIndex();
    expect(idx.endsWith("UNDECLARED v3 tables (no TableDef — open with profile_table, never describe_table): a_new_table")).toBe(true);
    // Still one call per table plus exactly the one appended line.
    expect(idx.split("\n").filter((l) => l.startsWith("UNDECLARED"))).toHaveLength(1);
  });

  it("every tool declares a JSON-schema parameters object", () => {
    for (const t of AGENT_TOOLS) {
      expect(t.name).toBeTruthy();
      expect((t.parametersJsonSchema as { type: string }).type).toBe("object");
    }
    expect(AGENT_TOOLS.map((t) => t.name)).toEqual(["set_contract", "describe_table", "profile_table", "search_metrics", "distinct_values", "run_metric", "anomaly_check", "run_investigation", "propose_card", "draft_pulse", "run_custom_query", "finish"]);
  });
});

describe("run_metric", () => {
  it("executes through the executor, replies with the value, and hands the result to the ledger (id assigned by the step)", async () => {
    mExec.mockResolvedValue([ok()]);
    const out = await runTool("run_metric", { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 }, filters: [{ column: "store_id", op: "eq", value: "s2" }] }, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(true);
    expect(out.response["evidenceId"]).toBe("pending");
    expect(out.primary).toBeDefined();
    expect(out.response["value"]).toBe(12345678);
    expect(out.response["reads"]).toBe("₹1.23Cr");
    expect(out.gathered).toHaveLength(1);
    // The executor saw the call the model asked for.
    expect(mExec.mock.calls[0]![0][0]).toMatchObject({ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s2" }] });
  });

  it("re-runs the ledger's successful calls alongside the new one so offset twins get their change computed", async () => {
    const prior = ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }, value: 10000000 });
    mExec.mockResolvedValue([prior, ok({ change: 2345678, changePct: 23.4, comparedTo: prior.label })]);
    const run = await runToolCalls([{ name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } }], [], { question: "q", ledger: [prior], emit, stepBase: 0 });
    expect(mExec.mock.calls[0]![0]).toHaveLength(2);
    const reply = (run.contents[0]!.parts![0] as { functionResponse: { response: Record<string, unknown> } }).functionResponse.response;
    expect(reply["evidenceId"]).toBe("e1");
    expect(reply["change"]).toBe(2345678);
    expect(run.trace[0]!.evidence).toBe("e1");
  });

  it("a full ledger never pushes the new call out of the executor's batch (17-Sep: a value-discovery plan fills 8)", async () => {
    // The real executor caps the batch at MAX_CALLS (8): keep only what fits,
    // so the test fails if the new call is not inside the cap.
    mExec.mockImplementation(async (calls) => calls.slice(0, 8).map((c) => ok({ call: c })));
    const ledger = Array.from({ length: 9 }, (_, i) => ok({ call: { table: "sales_sku_day", metric: "sku_units", filters: [{ column: "sku_id", op: "eq", value: `sku-${i}` }] } }));
    const out = await runTool("run_metric", { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }, { question: "q", ledger, emit });
    expect(mExec.mock.calls[0]![0].length).toBeLessThanOrEqual(8);
    expect(out.primary!.call).toMatchObject({ table: "v4_trading_day", metric: "net_sales" });
  });

  it("two twins issued in the same step get distinct evidence ids", async () => {
    mExec.mockImplementation(async (calls) => calls.map((c) => ok({ call: c })));
    const run = await runToolCalls(
      [
        { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } },
        { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } } },
      ],
      [],
      { question: "q", ledger: [], emit, stepBase: 0 },
    );
    expect(run.trace.map((t) => t.evidence)).toEqual(["e0", "e1"]);
  });

  it("a plan error comes back as the tool reply with a fix hint, not a throw", async () => {
    mExec.mockResolvedValue([ok({ status: "error", errorKind: "plan", reason: "store_id 'koramangala' is not a known value", value: undefined })]);
    const out = await runTool("run_metric", { table: "v4_trading_day", metric: "net_sales" }, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(false);
    expect(out.response["errorKind"]).toBe("plan");
    expect(String(out.response["hint"])).toMatch(/fix it/i);
  });
});

describe("profile_table", () => {
  it("calls the data service and replies with the profile, un-gathered (metadata, never an evidence id)", async () => {
    const profile = { table: "a_new_table", rows: 1200, sampled: false, dateColumn: "date", grainCandidates: [], dimensions: ["category"], identifiers: [], text: [], columns: [] };
    mProfile.mockResolvedValue(profile);
    const out = await runTool("profile_table", { table: "a_new_table", top: 5 }, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(true);
    expect(out.response).toEqual(profile);
    // No `gathered` and no `primary` — runToolCalls only folds `gathered`
    // into the ledger, so this can never become a cited evidence id.
    expect(out.gathered).toBeUndefined();
    expect(out.primary).toBeUndefined();
    expect(mProfile).toHaveBeenCalledWith("a_new_table", 5);
  });

  it("an unknown table comes back as a tool error, not a throw", async () => {
    mProfile.mockResolvedValue({ error: 'Unknown v3 table "nope" — not in data/v3/manifest.json and not a table the data service knows. Use a name from the TABLE INDEX\'s undeclared-tables line, or a rawSpecTable from describe_table.' });
    const out = await runTool("profile_table", { table: "nope" }, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(false);
    expect(String(out.response["error"])).toMatch(/Unknown v3 table/);
  });

  it("requires a table name before calling the data service", async () => {
    const out = await runTool("profile_table", {}, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(false);
    expect(mProfile).not.toHaveBeenCalled();
  });

  it("through runToolCalls, its reply never enters the evidence ledger (gathered stays empty)", async () => {
    mProfile.mockResolvedValue({ table: "a_new_table", rows: 10, sampled: false, dateColumn: null, grainCandidates: [], dimensions: [], identifiers: [], text: [], columns: [] });
    const run = await runToolCalls([{ name: "profile_table", args: { table: "a_new_table" } }], [], { question: "q", ledger: [], emit, stepBase: 0 });
    expect(run.gathered).toEqual([]);
    expect(run.trace[0]).toMatchObject({ tool: "profile_table", ok: true });
    expect(run.trace[0]!.evidence).toBeUndefined();
  });
});

describe("distinct_values (agent-value-discovery, 16-Sep)", () => {
  it("a query fuzzy-searches through the data service and returns ranked candidates with the id column", async () => {
    mSearchValues.mockResolvedValue({
      table: "dim_sku", column: "sku_name", query: "Belly Pot Candle", idColumn: "sku_id", isCurrentOnly: true, truncated: false,
      candidates: [
        { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.95 },
        { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.95 },
      ],
    });
    const out = await distinctValues({ table: "products", column: "sku_name", query: "Belly Pot Candle" });
    expect(mSearchValues).toHaveBeenCalledWith("dim_sku", "sku_name", "Belly Pot Candle", 10);
    expect(out["idColumn"]).toBe("sku_id");
    expect(out["candidates"]).toEqual([
      { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.95 },
      { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.95 },
    ]);
    expect(String(out["note"])).toMatch(/ambiguous/);
    expect(String(out["note"])).toContain("sku_id");
  });

  it("no candidate comes back as found:false, not a thrown error or a stale hint", async () => {
    mSearchValues.mockResolvedValue({ table: "dim_sku", column: "sku_name", query: "glorbnaxfoo", idColumn: "sku_id", isCurrentOnly: true, truncated: false, candidates: [] });
    const out = await distinctValues({ table: "products", column: "sku_name", query: "glorbnaxfoo" });
    expect(out["found"]).toBe(false);
  });

  it("a data-service failure falls back to the static known-values list, unchanged from before", async () => {
    mSearchValues.mockResolvedValue({ error: "data service unreachable: ECONNREFUSED" });
    // price_band is a declared enum (a known list with no real-table search need to succeed).
    const out = await distinctValues({ table: "products", column: "price_band", query: "300-699" });
    expect(out["source"]).toBe("declared");
    expect(out["values"]).toEqual(["300-699"]);
  });

  it("no query still returns the plain known list — fuzzy search is never called", async () => {
    const out = await distinctValues({ table: "products", column: "price_band" });
    expect(mSearchValues).not.toHaveBeenCalled();
    expect(out["values"]).toEqual(["300-699", "700-1499", "1500+"]);
  });

  it("a column with no real table to search (realSource null) falls straight to the resolver, unchanged", async () => {
    mSearchValues.mockClear();
    const mResolve = vi.mocked((await import("./dimension-resolver.js")).resolveDimensionFilter);
    mResolve.mockResolvedValue({ column: "store_id", value: "s2", note: "resolved" });
    const out = await distinctValues({ table: "stores", column: "store_name", query: "Koramangala" });
    expect(mSearchValues).not.toHaveBeenCalled();
    expect(out["resolved"]).toEqual({ column: "store_id", value: "s2", note: "resolved" });
  });
});

describe("anomaly_check", () => {
  it("runs the current window then the gate, and words the verdict for the loop", async () => {
    mExec.mockResolvedValue([ok({ value: 500000 })]);
    mGate.mockResolvedValue({ observed: 500000, expected: 480000, deviationPct: 4.2, typicalDeviationPct: 6, isAnomalous: false });
    const out = await runTool("anomaly_check", { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s2" }], lastNDays: 1 }, { question: "q", ledger: [], emit });
    expect(out.ok).toBe(true);
    expect(out.response["isAnomalous"]).toBe(false);
    expect(String(out.response["verdict"])).toMatch(/within normal range/);
    expect(mGate.mock.calls[0]![1]).toBe(1);
  });

  it("a table with no date axis is 'not applicable', never 'normal'", async () => {
    const noAxis = Object.values(SEMANTIC_LAYER.tables).find((t) => !t.hidden && !t.dateColumn && t.metrics.length);
    expect(noAxis, "the semantic layer has at least one visible table without a date column").toBeDefined();
    const out = await runTool("anomaly_check", { table: noAxis!.name, metric: noAxis!.metrics[0]!.name }, { question: "q", ledger: [], emit });
    expect(out.response["verdict"]).toBe("not applicable");
    expect(mExec).not.toHaveBeenCalled();
  });
});

describe("a day the question names is the window both tools judge (named-day.ts, as on the workflow path)", () => {
  // gate-04 / gate-08 (runs/2026-09-15-rca-flex): the agent gated and
  // investigated the default trailing 7 days, missed Monday's single-day
  // anomaly (p=0.003) and said "within normal bounds".
  const EDGE = "2026-08-08"; // Saturday — Monday is 3 Aug, Thursday 6 Aug
  const monday = "Why did Indiranagar's bills drop on Monday?";
  const s3: MetricCall["filters"] = [{ column: "store_id", op: "eq", value: "s3" }];
  /** `null` = a call with no filters. */
  const dayCall = (day: string, filters: MetricCall["filters"] | null = s3): MetricCall => ({ table: "v4_trading_day", metric: "bills", ...(filters ? { filters } : {}), dateRange: { start: day, end: day } });
  const dayResult = (day: string, filters: MetricCall["filters"] | null = s3) => ok({ call: dayCall(day, filters), value: 172, label: "Bills", window: { start: day, end: day } });
  const ctx = (question: string, gate?: GateOutcome) => ({ question, ledger: [] as MetricResult[], emit, ...(gate ? { gate } : {}) });
  function outcome(start: string, end = start): GateOutcome {
    const evidence = {
      metric: "v4_trading_day.bills",
      displayName: "Bills",
      profile: { kind: "count", additive: true, unit: "count", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "COUNT" },
      window: { start, end, n: start === end ? 1 : 7 },
      scope: { level: "scope", observed: 172, expected: 300, deviationPct: -42.7, test: "poisson-nb", statistic: -3, pValue: 0.003, pAdj: null, shareOfTotal: 1, impact: -128, unit: "count", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal_long", noiseBandPct: 20 } },
      rows: [],
      slices: [],
      status: "ok",
      calls: 1,
      ms: 10,
    } as unknown as GateEvidence;
    return { evidence, triage: { verdict: "anomaly", investigate: [], reason: "rules", by: "rules" }, route: { route: "rca", reason: "verdict", policy: "strict" } } as GateOutcome;
  }
  const inv = () => ({ primaryMetric: "v4_trading_day.bills", outcome: "explained", window: "w", totalDelta: {}, hypotheses: [], dimensionsScanned: [] }) as unknown as Investigation;
  beforeEach(() => {
    mEdge.mockResolvedValue(EDGE);
    mPriors.mockResolvedValue({ material: [], deadEnds: [], patternCount: 0 } as never);
  });

  it("anomaly_check with no window (gate-04): the gate judges Monday, with namedDay, not the trailing week", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mEval.mockResolvedValue(outcome("2026-08-03"));
    const out = await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: s3 }, ctx(monday));
    expect(mExec).toHaveBeenCalledWith([dayCall("2026-08-03")]);
    expect(mEval).toHaveBeenCalledWith(expect.objectContaining({ primary: dayCall("2026-08-03"), namedDay: "2026-08-03" }));
    expect(out.response["window"]).toBe("2026-08-03");
    expect(String(out.response["windowNote"])).toMatch(/2026-08-03, the day the question names \("on monday"\) — not latest 7 days/);
  });

  it("the model cannot fall back to the trailing week: lastNDays 7 (either form) still judges Monday", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mEval.mockResolvedValue(outcome("2026-08-03"));
    for (const args of [{ lastNDays: 7 }, { dateRange: { lastNDays: 7 } }, { dateRange: { start: "2026-08-02", end: "2026-08-08" } }]) {
      await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: s3, ...args }, ctx(monday));
    }
    expect(mEval).toHaveBeenCalledTimes(3);
    for (const [input] of mEval.mock.calls) expect(input).toMatchObject({ primary: dayCall("2026-08-03"), namedDay: "2026-08-03" });
  });

  it("the model's own single day, when it is the named one, goes through without a note", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mEval.mockResolvedValue(outcome("2026-08-03"));
    const out = await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: s3, dateRange: { start: "2026-08-03", end: "2026-08-03" } }, ctx(monday));
    expect(out.response["windowNote"]).toBeUndefined();
  });

  it("parity: the gate gets exactly the workflow anomalyGate node's input for the same question (normalizeNamedDayWindows + plan.namedDay)", async () => {
    flags.gateV2 = true;
    // What the planner emitted in every 14-Sep run, and what the workflow made of it.
    const planned: MetricCall = { table: "v4_trading_day", metric: "bills", filters: s3, dateRange: { lastNDays: 14 } };
    const workflow = normalizeNamedDayWindows(monday, [planned], EDGE);
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mEval.mockResolvedValue(outcome("2026-08-03"));
    await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: s3, dateRange: { lastNDays: 14 } }, ctx(monday));
    const input = mEval.mock.calls[0]![0];
    expect(input.primary).toEqual(workflow.calls[0]);
    expect(input.namedDay).toBe(workflow.day);
    expect(input).toMatchObject({ question: monday, policy: "strict" });
  });

  it("run_investigation 'on Thursday 6 August': the gate and the RCA plan both carry that day", async () => {
    flags.gateV2 = true;
    const question = "Why did Indiranagar's bills fall on Thursday 6 August?";
    mExec.mockResolvedValue([dayResult("2026-08-06")]);
    const o = outcome("2026-08-06");
    mEval.mockResolvedValue(o);
    mInv.mockResolvedValue({ investigation: inv(), usage: [] });
    const out = await runTool("run_investigation", { table: "v4_trading_day", metric: "bills", filters: s3, dateRange: { lastNDays: 7 } }, ctx(question));
    expect(mEval).toHaveBeenCalledWith(expect.objectContaining({ primary: dayCall("2026-08-06"), namedDay: "2026-08-06" }));
    // rca-graph's headline reads plan.namedDay — the workflow planner's field.
    expect(mInv).toHaveBeenCalledWith({ question, plan: expect.objectContaining({ metricCalls: [dayCall("2026-08-06")], namedDay: "2026-08-06" }), gate: o, steer: false }, withWriter);
    expect(out.ok).toBe(true);
    expect(String(out.response["windowNote"])).toMatch(/2026-08-06/);
  });

  it("an anomaly_check over the trailing week is not reused as the premise for a named day: run_investigation gates Monday afresh", async () => {
    flags.gateV2 = true;
    const week = outcome("2026-08-02", "2026-08-08");
    const day = outcome("2026-08-03");
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mEval.mockResolvedValue(day);
    mInv.mockResolvedValue({ investigation: inv(), usage: [] });
    const out = await runTool("run_investigation", { table: "v4_trading_day", metric: "bills", filters: s3 }, ctx(monday, week));
    expect(mEval).toHaveBeenCalledTimes(1);
    expect(mInv).toHaveBeenCalledWith(expect.objectContaining({ gate: day }), withWriter);
    expect(out.gate).toBe(day);
  });

  it("flag off: the v1 check runs one day, anchored on Monday's own dates", async () => {
    mExec.mockResolvedValue([dayResult("2026-08-03")]);
    mGate.mockResolvedValue({ observed: 172, expected: 300, deviationPct: -42.7, typicalDeviationPct: 12, isAnomalous: true });
    const out = await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: s3 }, ctx(monday));
    expect(mGate.mock.calls[0]![1]).toBe(1);
    expect(mGate.mock.calls[0]![3]).toEqual({ start: "2026-08-03", end: "2026-08-03" });
    expect(mGate.mock.calls[0]![0]({ lastNDays: 5 }, ["date"]).filters).toEqual(s3);
    expect(out.response["window"]).toBe("2026-08-03");
  });

  it("a date filter becomes the window and leaves the filters (gate-08 sent date eq 2026-08-02 and no window)", async () => {
    flags.gateV2 = true;
    const question = "Why did bills spike on Sunday 2 August?";
    mExec.mockResolvedValue([dayResult("2026-08-02", null)]);
    mEval.mockResolvedValue(outcome("2026-08-02"));
    await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: [{ column: "date", op: "eq", value: "2026-08-02" }], lastNDays: 1 }, ctx(question));
    expect(mExec).toHaveBeenCalledWith([dayCall("2026-08-02", null)]);
    expect(mEval).toHaveBeenCalledWith(expect.objectContaining({ namedDay: "2026-08-02" }));
    // With no day in the question, the filter alone sets the window.
    mEdge.mockResolvedValue(null);
    await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", filters: [{ column: "date", op: "gte", value: "2026-08-01" }, { column: "date", op: "lte", value: "2026-08-02" }] }, ctx("Why did bills spike?"));
    expect(mExec.mock.calls[1]![0]).toEqual([{ table: "v4_trading_day", metric: "bills", dateRange: { start: "2026-08-01", end: "2026-08-02" } }]);
    expect(mEval.mock.calls[1]![0]).toMatchObject({ namedDay: null });
  });

  it("no day named: the model's window is used as sent (a span, or lastNDays) and namedDay stays null", async () => {
    flags.gateV2 = true;
    const question = "Why did bills drop this week?";
    mExec.mockResolvedValue([ok({ value: 1500 })]);
    mEval.mockResolvedValue(outcome("2026-08-02", "2026-08-08"));
    await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", dateRange: { start: "2026-08-02", end: "2026-08-08" } }, ctx(question));
    await runTool("anomaly_check", { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 14 } }, ctx(question));
    expect(mEval.mock.calls[0]![0]).toMatchObject({ primary: { dateRange: { start: "2026-08-02", end: "2026-08-08" } }, namedDay: null });
    expect(mEval.mock.calls[1]![0]).toMatchObject({ primary: { dateRange: { lastNDays: 14 } }, namedDay: null });
  });

  it("the tool schema teaches a day as start = end, and the why-rule sends the same dateRange to both tools", () => {
    for (const name of ["anomaly_check", "run_investigation"]) {
      const schema = AGENT_TOOLS.find((t) => t.name === name)!.parametersJsonSchema as { properties: Record<string, { description?: string; properties?: Record<string, unknown> }> };
      expect(schema.properties["lastNDays"]).toBeUndefined();
      expect(Object.keys(schema.properties["dateRange"]!.properties!)).toEqual(["start", "end", "lastNDays"]);
      expect(schema.properties["dateRange"]!.description).toMatch(/single day is start = end/);
    }
    expect(agentSystemPrompt({ storeList: "x" })).toMatch(/dateRange set to the window the question asks about — a named day is start = end = that date, and run_investigation takes the same dateRange/);
  });
});

describe("anomaly_check uses the workflow's gate for the same flags", () => {
  const gateCall = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } };
  const args = { table: "v4_trading_day", metric: "net_sales", lastNDays: 1 };
  const question = "Why did net sales jump yesterday?";
  const ctx = () => ({ question, ledger: [] as MetricResult[], emit });
  const cur = () => ok({ call: gateCall, value: 9112194, label: "Net Sales (₹) (yesterday)" });
  function gateOutcome(kind: "localized" | "normal" | "deviation"): GateOutcome {
    const evidence: GateEvidence = {
      metric: "v4_trading_day.net_sales",
      displayName: "Net Sales (₹)",
      profile: { kind: "amount", additive: true, unit: "INR", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "SUM in INR" } as GateEvidence["profile"],
      window: { start: "2026-08-08", end: "2026-08-08", n: 1 },
      scope: { level: "scope", observed: 9112194, expected: 8700000, deviationPct: kind === "deviation" ? 12.3 : 4.7, test: "robust-z", statistic: 0.4, pValue: 0.6, pAdj: null, shareOfTotal: 1, impact: 412194, unit: "INR", volume: "ok", flagged: false, direction: "up", baseline: { chosen: "seasonal_long", noiseBandPct: 9.5 } },
      rows:
        kind === "localized"
          ? [{ level: "slice", dimension: "store_id", key: "s3", observed: 400000, expected: 700000, deviationPct: -42.9, test: "robust-z", statistic: -4.1, pValue: 0.0001, pAdj: 0.001, shareOfTotal: 0.08, impact: -300000, unit: "INR", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal_long", noiseBandPct: 20 } }]
          : [],
      slices: [{ dimension: "store_id", source: "declared", origin: "declared" }] as GateEvidence["slices"],
      status: "ok",
      calls: 2,
      ms: 100,
    };
    if (kind === "localized") {
      return { evidence, triage: { verdict: "localized", investigate: [{ dimension: "store_id", key: "s3" }], reason: "rules", by: "rules" }, route: { route: "rca", reason: "verdict", policy: "strict" } };
    }
    if (kind === "normal") {
      return { evidence, triage: { verdict: "not-an-anomaly", investigate: [], reason: "rules", by: "rules" }, route: { route: "answer", reason: "strict", policy: "strict" } };
    }
    return { evidence, triage: { verdict: "not-an-anomaly", investigate: [], reason: "rules", by: "rules" }, route: { route: "rca", reason: "deviation", policy: "deviation" } };
  }
  const investigation = (over: Record<string, unknown> = {}) =>
    ({ primaryMetric: "v4_trading_day.net_sales", outcome: "explained", window: "w", totalDelta: {}, hypotheses: [], dimensionsScanned: [], ...over }) as unknown as Investigation;
  // resetAllMocks leaves getRcaPriors returning undefined; the real one is async and never throws.
  beforeEach(() => {
    mPriors.mockResolvedValue({ material: [], deadEnds: [], patternCount: 0 } as never);
  });

  it("flag off: the v1 check (computeAnomalyCheck), never the v2 evaluator", async () => {
    mExec.mockResolvedValue([cur()]);
    mGate.mockResolvedValue({ observed: 9112194, expected: 8700000, deviationPct: 4.7, typicalDeviationPct: 9, isAnomalous: false });
    const out = await runTool("anomaly_check", args, ctx());
    expect(mGate).toHaveBeenCalledTimes(1);
    expect(mEval).not.toHaveBeenCalled();
    expect(out.response["verdict"]).toMatch(/within normal range/);
    expect(out.gate).toBeUndefined();
  });

  it("flag on: calls the v2 evaluator (rules triage, no LLM) and returns its verdict, scope, decision band and flagged slices", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    mPriors.mockResolvedValue({ material: ["store_id"], deadEnds: [], patternCount: 0 } as never);
    const o = gateOutcome("localized");
    mEval.mockResolvedValue(o);
    const out = await runTool("anomaly_check", args, ctx());
    expect(mGate).not.toHaveBeenCalled();
    expect(mGen).not.toHaveBeenCalled();
    expect(mEval).toHaveBeenCalledWith(expect.objectContaining({ question, primary: gateCall, picks: [], priors: ["store_id"], policy: "strict", namedDay: null }));
    expect(out.ok).toBe(true);
    expect(out.gate).toBe(o);
    expect(out.investigation).toBeUndefined();
    expect(out.gathered).toEqual([cur()]);
    expect(out.response).toMatchObject({
      gate: "v2",
      verdict: "localized",
      window: "2026-08-08",
      scope: { observed: 9112194, expected: 8700000, deviationPct: 4.7, noiseBandPct: 9.5, baseline: "seasonal_long" },
      flaggedSlices: [{ slice: "store_id=s3", observed: 400000, expected: 700000, deviationPct: -42.9 }],
      route: "rca (verdict; policy strict)",
    });
    expect(String(out.response["next"])).toMatch(/run_investigation once[\s\S]*name every flagged slice/);
    // The static prompt's why-rules name the localized branch the reply points at.
    expect(agentSystemPrompt({ storeList: "x" })).toMatch(/Localized \(the total is normal, some slices moved on their own\) → run_investigation once/);
  });

  it("flag on, a normal verdict routed to the answer: builds the not-an-anomaly investigation with the gate, says finish, and refuses run_investigation", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    const o = gateOutcome("normal");
    mEval.mockResolvedValue(o);
    const inv = investigation({ outcome: "not-an-anomaly", gate: o });
    mInv.mockResolvedValue({ investigation: inv, usage: [] });
    const out = await runTool("anomaly_check", args, ctx());
    // Built with steering off, as the workflow's anomalyTriage node builds it.
    expect(mInv).toHaveBeenCalledWith({ question, plan: expect.objectContaining({ intent: "rca", metricCalls: [gateCall] }), gate: o, steer: false }, withWriter);
    expect(out.investigation).toBe(inv);
    expect(out.response["verdict"]).toBe("not-an-anomaly");
    expect(String(out.response["next"])).toMatch(/finish now[\s\S]*names no cause/);
    const again = await runTool("run_investigation", args, { ...ctx(), gate: o });
    expect(again.ok).toBe(false);
    expect(String(again.response["error"])).toMatch(/within its normal range/);
    expect(mInv).toHaveBeenCalledTimes(1);
  });

  it("flag on, deviation policy beyond the band: sent to run_investigation with its findings marked not causes, and the engine gets the gate", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    const o = gateOutcome("deviation");
    mEval.mockResolvedValue(o);
    const out = await runTool("anomaly_check", args, ctx());
    expect(mInv).not.toHaveBeenCalled();
    expect(out.response["route"]).toBe("rca (deviation; policy deviation)");
    expect(String(out.response["next"])).toMatch(/run_investigation once[\s\S]*NOT causes/);
    mInv.mockResolvedValue({ investigation: investigation({ rcaReason: "deviation", gate: o }), usage: [] });
    const r = await runTool("run_investigation", args, { ...ctx(), gate: o });
    expect(r.ok).toBe(true);
    // The gate goes to the subgraph as the workflow's rca node hands it over (its deviation route marks the findings not cause-eligible).
    expect(mInv).toHaveBeenCalledWith({ question, plan: expect.objectContaining({ metricCalls: [gateCall] }), gate: o, steer: false }, withWriter);
    expect(r.note).toMatch(/anomaly gate v2: verdict .* → rca \(deviation\)/);
  });

  it("flag off: run_investigation calls the engine exactly as before — no gate, steering off", async () => {
    mInv.mockResolvedValue({ investigation: investigation(), usage: [] });
    await runTool("run_investigation", args, { ...ctx(), gate: gateOutcome("deviation") });
    expect(mInv).toHaveBeenCalledTimes(1);
    expect(mInv.mock.calls[0]![0]).toEqual({ question, plan: expect.objectContaining({ intent: "rca", metricCalls: [gateCall] }), gate: null, steer: false });
  });

  // ── run_investigation gates first when no anomaly_check did (workflow parity) ──

  it("flag on, run_investigation with no prior anomaly_check: the v2 gate runs first (anomaly_check's call shape), then the investigation gets the gate", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    const o = gateOutcome("localized");
    mEval.mockResolvedValue(o);
    mInv.mockResolvedValue({ investigation: investigation({ gate: o }), usage: [] });
    const c = ctx() as ReturnType<typeof ctx> & { gate?: GateOutcome | null };
    const out = await runTool("run_investigation", args, c);
    expect(mExec).toHaveBeenCalledWith([gateCall]);
    expect(mEval).toHaveBeenCalledTimes(1);
    expect(mEval).toHaveBeenCalledWith(expect.objectContaining({ question, primary: gateCall, policy: "strict" }));
    expect(mInv).toHaveBeenCalledTimes(1);
    expect(mInv).toHaveBeenCalledWith({ question, plan: expect.objectContaining({ metricCalls: [gateCall] }), gate: o, steer: false }, withWriter);
    expect(out.ok).toBe(true);
    expect(out.gate).toBe(o); // → graph state, for the answer node's localized contract
    expect(c.gate).toBe(o);
    expect(out.gathered).toEqual([cur()]);
    expect(out.note).toMatch(/anomaly gate v2: verdict localized/);
  });

  it("flag on, the gate says normal: no investigation runs, the no-cause response comes back, and the gate and premise reach state and the finish guard", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    const o = gateOutcome("normal");
    mEval.mockResolvedValue(o);
    const notAnAnomaly = investigation({ outcome: "not-an-anomaly", gate: o });
    mInv.mockResolvedValue({ investigation: notAnAnomaly, usage: [] });
    const run = await runToolCalls([{ name: "run_investigation", args }], [], { ...ctx(), stepBase: 0 });
    // Only the not-an-anomaly build (steering off, the gate attached), as the workflow's anomalyTriage node does — no scan.
    expect(mInv).toHaveBeenCalledTimes(1);
    expect(mInv).toHaveBeenCalledWith({ question, plan: expect.objectContaining({ metricCalls: [gateCall] }), gate: o, steer: false }, withWriter);
    const reply = run.contents[0]!.parts![0]!.functionResponse!.response as { error: string };
    expect(reply.error).toMatch(/within its normal range .* there is no cause to investigate; finish and the answer will say so/);
    expect(run.trace[0]).toMatchObject({ tool: "run_investigation", ok: false });
    expect(run.gate).toBe(o);
    expect(run.investigation).toBe(notAnAnomaly);
    expect(run.gathered).toEqual([cur()]);
    expect(run.premise).toMatchObject({ verdict: "normal", metric: "v4_trading_day.net_sales" });
    // The causal finish rule counts the verdict as it counts anomaly_check's.
    const causal = { items: ["net sales yesterday"], outputShape: "prose" as const, causal: true };
    const finish = { coverage: [{ item: "net sales yesterday", status: "covered", evidence: "e0" }] };
    expect(checkFinishCoverage(causal, finish, [cur()], undefined, { premise: run.premise, question })).toMatchObject({ ok: true, noInvestigation: false });
  });

  it("flag on, a prior anomaly_check on the metric: run_investigation makes no second gate call", async () => {
    flags.gateV2 = true;
    const o = gateOutcome("deviation");
    mInv.mockResolvedValue({ investigation: investigation({ gate: o }), usage: [] });
    const out = await runTool("run_investigation", args, { ...ctx(), gate: o });
    expect(mEval).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    expect(mInv).toHaveBeenCalledWith(expect.objectContaining({ gate: o }), withWriter);
    expect(out.gate).toBeUndefined(); // already on state
  });

  it("flag off: run_investigation runs no gate of any kind", async () => {
    mInv.mockResolvedValue({ investigation: investigation(), usage: [] });
    const out = await runTool("run_investigation", args, ctx());
    expect(mEval).not.toHaveBeenCalled();
    expect(mGate).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    expect(mInv.mock.calls[0]![0]).toMatchObject({ gate: null });
    expect(out.gate).toBeUndefined();
    expect(out.gathered).toBeUndefined();
  });

  it("RCA parity, steering off (the default): the step carries no usage and the trace row reads like the rca node's", async () => {
    mInv.mockResolvedValue({ investigation: investigation(), usage: [] });
    const run = await runToolCalls([{ name: "run_investigation", args }], [], { ...ctx(), stepBase: 0 });
    expect(mInv.mock.calls[0]![0]).toMatchObject({ steer: false });
    expect(run.usage).toBeUndefined();
    expect(run.trace[0]).toMatchObject({ tool: "run_investigation", ok: true, engine: "agent" });
    expect(run.trace[0]!.note).toMatch(/^outcome: /);
  });

  it("RCA parity, ASK_RCA_STEER on: the agent path runs the steered subgraph and its LLM usage reaches the step's result", async () => {
    flags.rcaSteer = true;
    try {
      const steerUsage = { node: "rca-steer", model: "m", promptTokens: 900, outputTokens: 40, thoughtTokens: 0, cachedTokens: 0, totalTokens: 940 };
      mInv.mockResolvedValue({ investigation: investigation(), usage: [steerUsage] });
      const run = await runToolCalls([{ name: "run_investigation", args }], [], { ...ctx(), stepBase: 0 });
      expect(mInv.mock.calls[0]![0]).toMatchObject({ steer: true, gate: null });
      expect(run.usage).toEqual([steerUsage]);
      expect(run.investigation).toBeTruthy();
    } finally {
      flags.rcaSteer = false;
    }
  });

  it("runToolCalls carries the step's gate outcome up for graph state, with the current figure's evidence id", async () => {
    flags.gateV2 = true;
    mExec.mockResolvedValue([cur()]);
    const o = gateOutcome("localized");
    mEval.mockResolvedValue(o);
    const run = await runToolCalls([{ name: "anomaly_check", args }], [], { ...ctx(), stepBase: 0 });
    expect(run.gate).toBe(o);
    const reply = run.contents[0]!.parts![0]!.functionResponse!.response as Record<string, unknown>;
    expect(reply["evidenceId"]).toBe("e0");
  });
});

describe("finish → the plan the answer node expects", () => {
  const ledger = [
    ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } }),
    ok({ call: { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }, value: 4200 }),
    ok({ call: { table: "sales_line", rawSpec: { table: "sales_line", aggregation: "COUNT_DISTINCT", column: "order_id" } }, status: "error", errorKind: "plan", reason: "x", value: undefined }),
  ];

  it("keeps only successful calls, dedupes metrics, and turns not_available coverage into open sub-questions", () => {
    const { plan, causal } = planFromLedger(
      { question: "How did Koramangala trade last week?", options: {}, ledger, investigation: undefined, contract: undefined },
      { intent: "question", coverage: [{ item: "net sales", status: "covered", evidence: "e0" }, { item: "rent", status: "not_available", note: "rent is not in the data" }] },
      "finished",
    );
    expect(plan.intent).toBe("question");
    expect(plan.tables).toEqual(["v4_trading_day"]);
    expect(plan.metrics).toEqual([
      { table: "v4_trading_day", metricName: "net_sales" },
      { table: "v4_trading_day", metricName: "bills" },
    ]);
    expect(plan.metricCalls).toHaveLength(2);
    expect(plan.subQuestions).toEqual(["rent — could not be established: rent is not in the data"]);
    expect(causal).toBe(false);
  });

  it("a budget stop carries the contract as one checklist note, never a per-item 'not established'", () => {
    const { plan } = planFromLedger(
      { question: "q", options: {}, ledger, investigation: undefined, contract: { items: ["net sales", "the prior week", "the change"], outputShape: "number", causal: false } },
      undefined,
      "budget",
    );
    expect(plan.subQuestions).toHaveLength(1);
    expect(plan.subQuestions[0]).toContain("net sales; the prior week; the change");
    expect(plan.subQuestions[0]).not.toMatch(/not established/);
    expect(plan.matchReason).toBe("agent stopped: budget");
  });

  it("the destination wins over the model's intent, and a bogus registry id is dropped", () => {
    const { plan } = planFromLedger({ question: "q", options: { destination: "pulse" }, ledger, investigation: undefined, contract: undefined }, { intent: "question", coverage: [], matchedRegistryId: "R99" }, "finished");
    expect(plan.intent).toBe("pulse");
    expect(plan.matchedRegistryId).toBeNull();
  });

  // ── The answer contract: one shape for both engines (AskResult.contract) ──

  it("carries set_contract's items onto the plan, so the answer step sees one shape either way", () => {
    const contract = { items: ["net sales, Koramangala, last 7 days", "the week before", "the change"], outputShape: "number" as const, causal: false };
    const { plan } = planFromLedger({ question: "q", options: {}, ledger, investigation: undefined, contract }, { intent: "question", coverage: [] }, "finished");
    expect(plan.contract).toEqual(contract.items);
  });

  it("normalizes finish's coverage into the AskResult.contract shape, folding `note` into `reason`", () => {
    const { coverage } = planFromLedger(
      { question: "q", options: {}, ledger, investigation: undefined, contract: { items: ["net sales", "rent"], outputShape: "number", causal: false } },
      {
        intent: "question",
        coverage: [
          { item: "net sales", status: "covered", evidence: "e0, e1" },
          { item: "rent", status: "not_available", note: "rent is not in the data" },
          { item: "", status: "covered" },
          "junk",
        ],
      },
      "finished",
    );
    expect(coverage).toEqual([
      { item: "net sales", status: "covered", evidence: "e0, e1" },
      { item: "rent", status: "not_available", reason: "rent is not in the data" },
    ]);
  });

  it("reports an empty contract and empty coverage when the loop never wrote one", () => {
    const { plan, coverage } = planFromLedger(
      { question: "q", options: {}, ledger, investigation: undefined, contract: undefined },
      { intent: "question" },
      "finished",
    );
    expect(plan.contract).toEqual([]);
    expect(coverage).toEqual([]);
  });

  it("a budget stop still reports the items and an empty coverage — it never reached finish", () => {
    const contract = { items: ["net sales", "the prior week"], outputShape: "number" as const, causal: false };
    const { plan, coverage } = planFromLedger({ question: "q", options: {}, ledger, investigation: undefined, contract }, undefined, "budget");
    expect(plan.contract).toEqual(contract.items);
    expect(coverage).toEqual([]);
  });
});

describe("the static prefix, the question preamble and the compacted transcript", () => {
  it("the registry block and the thread memory travel in the first user turn, not the system prompt", () => {
    const none = questionPreamble({ destination: "none", question: "How did Koramangala trade?" });
    expect(none).toBe("");
    const pulse = questionPreamble({ destination: "pulse", question: "weekly sales pulse", memoryContext: "THREAD SUMMARY: sales" });
    expect(pulse).toContain("REGISTERED PULSE REPORT TYPES");
    expect(pulse).toContain("THREAD SUMMARY: sales");
    const first = initialContents([], "q", pulse);
    expect(first).toHaveLength(1);
    expect(first[0]!.parts?.[0]?.text).toMatch(/^REGISTERED PULSE REPORT TYPES[\s\S]*QUESTION: q$/);
  });

  it("the recovery seed names the rejected calls in the executor's words and the landed evidence by id, and rides in the first user turn", async () => {
    const rejected: MetricResult = {
      call: { table: "fact_web_event", metric: "mobile_error_session_rate", dimension: ["week"], filters: [{ column: "device_type", op: "eq", value: "mobile" }], dateRange: { lastNDays: 28 } },
      status: "error",
      errorKind: "plan",
      reason: "mobile_error_session_rate cannot group by 'week' (supported: browser, device_type, os, utm_source)",
      label: "mobile_error_session_rate by week",
    };
    const landed = ok({ call: { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }, value: 812, label: "Bills (last 7d)" });
    const seed = recoveryPreamble([rejected, landed]);
    expect(seed).toMatch(/^RECOVERY\./);
    expect(seed).toContain("fact_web_event.mobile_error_session_rate by week where device_type eq \"mobile\"");
    expect(seed).toContain("cannot group by 'week'");
    expect(seed).toContain("e1: Bills (last 7d) = 812"); // the loop's own id scheme (run_metric replies use eN)
    expect(seed).not.toContain("e0: "); // the rejected call has no evidence to reuse
    mGen.mockResolvedValue(modelCalls([{ name: "set_contract", args: { items: ["a"] } }]));
    const out = await agentTurn(input({ ledger: [rejected, landed], recovery: seed }));
    if (out.kind !== "tools") throw new Error(out.kind);
    const first = out.contents[0]!.parts?.[0]?.text ?? "";
    // The DATES line (date-context.ts) leads the first turn; the recovery seed follows it.
    expect(first).toMatch(/^DATES: [^\n]*\n\nRECOVERY\.[\s\S]*QUESTION: How did Koramangala trade last week\?$/);
    expect(recoveryPreamble([])).toMatch(/^RECOVERY\./); // still a seed when nothing landed
  });

  it("an explicit cache, once granted, replaces the inline prefix on every turn and is created once", async () => {
    mCache.mockResolvedValue({ name: "cachedContents/abc", usageMetadata: { totalTokenCount: 8000 } } as never);
    mGen.mockResolvedValue(modelCalls([{ name: "set_contract", args: { items: ["a"] } }]));
    await agentTurn(input());
    await agentTurn(input({ turns: 1 }));
    expect(mCache).toHaveBeenCalledTimes(1);
    const created = mCache.mock.calls[0]![0] as { config: { systemInstruction: string; tools: unknown[]; ttl: string } };
    expect(created.config.systemInstruction).toContain("TABLE INDEX");
    expect(created.config.tools).toHaveLength(1);
    expect(created.config.ttl).toMatch(/^\d+s$/);
    for (const call of mGen.mock.calls) {
      const cfg = call[0].config as { cachedContent?: string; systemInstruction?: string; tools?: unknown[] };
      expect(cfg.cachedContent).toBe("cachedContents/abc");
      expect(cfg.systemInstruction).toBeUndefined();
      expect(cfg.tools).toBeUndefined();
    }
  });

  it("a refused cache falls back to the inline prefix and is not retried on the next turn", async () => {
    mCache.mockRejectedValue(new Error("cache too small"));
    mGen.mockResolvedValue(modelCalls([{ name: "set_contract", args: { items: ["a"] } }]));
    await agentTurn(input());
    await agentTurn(input({ turns: 1 }));
    expect(mCache).toHaveBeenCalledTimes(1);
    const cfg = mGen.mock.calls[1]![0].config as { cachedContent?: string; systemInstruction?: string; tools?: unknown[] };
    expect(cfg.cachedContent).toBeUndefined();
    expect(cfg.systemInstruction).toContain("TABLE INDEX");
    expect(cfg.tools).toHaveLength(1);
  });

  it("compaction trims earlier tool replies, never the latest reply turn nor a model turn", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ store_id: `s${i}`, value: i }));
    const reply = (name: string, response: Record<string, unknown>) => ({ functionResponse: { name, response } });
    const contents: Content[] = [
      { role: "user", parts: [{ text: "QUESTION: q" }] },
      { role: "model", parts: [{ thoughtSignature: "sig1", functionCall: { name: "describe_table", args: {} } }] },
      { role: "user", parts: [reply("describe_table", describeTable("v4_trading_day"))] },
      { role: "model", parts: [{ thoughtSignature: "sig2", functionCall: { name: "run_metric", args: {} } }] },
      { role: "user", parts: [reply("run_metric", { evidenceId: "e0", status: "ok", label: "Net Sales by store", rowCount: 10, rows, note: "x" })] },
      { role: "model", parts: [{ thoughtSignature: "sig3", functionCall: { name: "run_metric", args: {} } }] },
      { role: "user", parts: [reply("run_metric", { evidenceId: "e1", status: "ok", label: "latest", rowCount: 10, rows })] },
    ];
    const out = compactTranscript(contents);
    expect(out[1]).toBe(contents[1]);
    expect(out[3]).toBe(contents[3]);
    const described = out[2]!.parts![0]!.functionResponse!.response as { metrics: string[]; dimensions: unknown[]; note: string };
    expect(described.metrics.some((m) => m.startsWith("net_sales ("))).toBe(true);
    expect(described.dimensions.length).toBeGreaterThan(0);
    expect(described.note).toMatch(/compacted/);
    const earlier = out[4]!.parts![0]!.functionResponse!.response as { rows: unknown[]; evidenceId: string; note: string };
    expect(earlier.rows).toHaveLength(3);
    expect(earlier.evidenceId).toBe("e0");
    expect(earlier.note).toContain("7 more rows omitted");
    const latest = out[6]!.parts![0]!.functionResponse!.response as { rows: unknown[] };
    expect(latest.rows).toHaveLength(10);
    // the state's transcript is untouched
    expect((contents[4]!.parts![0]!.functionResponse!.response as { rows: unknown[] }).rows).toHaveLength(10);
  });
});

describe("agentTurn", () => {
  it("a tool call routes to the tools node with the model turn appended verbatim", async () => {
    mGen.mockResolvedValue(modelCalls([{ name: "set_contract", args: { items: ["a"], outputShape: "number", causal: false } }]));
    const out = await agentTurn(input());
    expect(out.kind).toBe("tools");
    if (out.kind !== "tools") return;
    expect(out.calls[0]!.name).toBe("set_contract");
    // question turn + the model's own turn, thought signature intact
    expect(out.contents).toHaveLength(2);
    expect(out.contents[1]!.role).toBe("model");
    expect(out.contents[1]!.parts?.[0]).toMatchObject({ thoughtSignature: "sig" });
    expect(out.usage?.node).toBe("agent");
    // The tools are declared on the call, the system prompt carries the index.
    const cfg = mGen.mock.calls[0]![0].config as { tools: unknown[]; systemInstruction: string };
    expect(cfg.tools).toHaveLength(1);
    expect(cfg.systemInstruction).toContain("TABLE INDEX");
    expect(cfg.systemInstruction).toContain("Koramangala (store_id: s2)");
  });

  it("text without a tool call is nudged once, then finished on the ledger", async () => {
    mGen.mockResolvedValue(modelText("I would look at v4_trading_day."));
    const first = await agentTurn(input());
    expect(first.kind).toBe("nudge");
    if (first.kind !== "nudge") return;
    expect(first.contents[first.contents.length - 1]!.role).toBe("user");
    const second = await agentTurn(input({ contents: first.contents, nudged: true, turns: 1, ledger: [ok()] }));
    expect(second.kind).toBe("finish");
    if (second.kind !== "finish") return;
    expect(second.stop).toBe("no-tool-call");
    expect(second.plan.metricCalls).toHaveLength(1);
  });

  it("finish carries the plan and the stop reason", async () => {
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: { intent: "rca", coverage: [{ item: "a", status: "covered", evidence: "e0" }] } }]));
    const out = await agentTurn(input({ ledger: [ok()], turns: 3, toolCalls: 4 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.stop).toBe("finished");
    expect(out.plan.intent).toBe("rca");
    expect(out.causal).toBe(true);
  });

  it("the budget ends the loop without another model call, keeping the evidence and the contract as a checklist", async () => {
    const out = await agentTurn(input({ toolCalls: AGENT_MAX_TOOL_CALLS, ledger: [ok()], contract: { items: ["a", "b"], outputShape: "number", causal: false } }));
    expect(mGen).not.toHaveBeenCalled();
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.stop).toBe("budget");
    expect(out.plan.metricCalls).toHaveLength(1);
    expect(out.plan.subQuestions).toHaveLength(1);
    expect(out.plan.subQuestions[0]).toMatch(/Checklist .*: a; b$/);
  });

  it("finish sent beside other calls runs the others first and carries finish's arguments for the step after", async () => {
    mGen.mockResolvedValue(modelCalls([{ name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales" } }, { name: "finish", args: { intent: "question", coverage: [] } }]));
    const out = await agentTurn(input());
    expect(out.kind).toBe("tools");
    if (out.kind !== "tools") return;
    expect(out.calls.map((c) => c.name)).toEqual(["run_metric"]);
    expect(out.pendingFinish).toEqual({ intent: "question", coverage: [] });
  });

  it("a failed tool call records why in the trace", async () => {
    mExec.mockResolvedValue([ok({ status: "error", errorKind: "plan", reason: "unknown dimension 'period'", value: undefined })]);
    const run = await runToolCalls([{ name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dimension: ["period"] } }], [], { question: "q", ledger: [], emit, stepBase: 0 });
    expect(run.trace[0]!.ok).toBe(false);
    expect(run.trace[0]!.note).toContain("unknown dimension");
  });
});

describe("the finish guard (ASK_AGENT_VERIFY)", () => {
  const contract = { items: ["net sales last 7 days", "net sales the week before"], outputShape: "number" as const, causal: false };
  const ledger = [ok(), ok({ call: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }, value: 11000000 })];
  const unproven = {
    intent: "question",
    coverage: [
      { item: "net sales last 7 days", status: "covered", evidence: "e0" },
      { item: "net sales the week before", status: "covered", evidence: "e7" },
    ],
  };

  it("flag on: a finish citing an unknown id is rejected once, then accepted with that item not established", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: unproven }]));
    const first = await agentTurn(input({ ledger, contract, turns: 3, toolCalls: 3 }));
    expect(first.kind).toBe("rejected");
    if (first.kind !== "rejected") return;
    expect(first.check.failing).toEqual([{ item: "net sales the week before", why: "cites e7, not in the evidence ledger (the ledger holds e0–e1)" }]);
    // finish is answered with the problems in a user turn after the model's own turn
    const reply = first.contents[first.contents.length - 1]!;
    expect(reply.role).toBe("user");
    expect(first.contents[first.contents.length - 2]!.role).toBe("model");
    const fr = reply.parts![0]!.functionResponse!;
    expect(fr.name).toBe("finish");
    expect(fr.response).toMatchObject({ accepted: false, problems: ['"net sales the week before": cites e7, not in the evidence ledger (the ledger holds e0–e1)'] });

    const second = await agentTurn(input({ ledger, contract, turns: 4, toolCalls: 3, contents: first.contents, finishRejected: 1 }));
    expect(second.kind).toBe("finish");
    if (second.kind !== "finish") return;
    expect(second.stop).toBe("finished");
    expect(second.failedCheck?.failing.map((u) => u.item)).toEqual(["net sales the week before"]);
    expect(second.plan.subQuestions).toEqual(["net sales the week before — could not be established: no gathered result establishes it"]);
    expect(second.coverage).toEqual([
      { item: "net sales last 7 days", status: "covered", evidence: "e0" },
      { item: "net sales the week before", status: "not_available", reason: "no gathered result establishes it" },
    ]);
  });

  it("flag on: a finish with every item covered by ok evidence is accepted the first time", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(
      modelCalls([
        {
          name: "finish",
          args: {
            intent: "question",
            coverage: [
              { item: "Net sales, last 7 days", status: "covered", evidence: "e0" },
              { item: "net sales the week before", status: "covered", evidence: "[e1]" },
            ],
          },
        },
      ]),
    );
    const out = await agentTurn(input({ ledger, contract, turns: 3, toolCalls: 3 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([]);
  });

  it("flag off: the same unproven finish is accepted as is — no check, no rejection", async () => {
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: unproven }]));
    const out = await agentTurn(input({ ledger, contract, turns: 3, toolCalls: 3 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([]);
    expect(out.coverage[1]).toEqual({ item: "net sales the week before", status: "covered", evidence: "e7" });
  });

  it("names each problem: missing from coverage, covered without an id, a failed result, not_available without a reason", () => {
    const failed = ok({ call: { table: "v4_trading_day", metric: "net_sales", dimension: ["period"] }, status: "error", errorKind: "plan", reason: "unknown dimension 'period'", value: undefined });
    const items = ["net sales", "bills", "the change", "rent", "the weekday split"];
    const check = checkFinishCoverage(
      { items, outputShape: "table", causal: false },
      {
        coverage: [
          { item: "net sales", status: "covered", evidence: "e0" },
          { item: "bills", status: "covered" },
          { item: "the change", status: "covered", evidence: "e1" },
          { item: "rent", status: "not_available" },
        ],
      },
      [ok(), failed],
      undefined,
    );
    expect(check.ok).toBe(false);
    expect(check.failing).toEqual([
      { item: "bills", why: "covered without an evidence id" },
      { item: "the change", why: "cites e1 (unknown dimension 'period'), a failed result" },
      { item: "rent", why: "marked not_available without a reason" },
      { item: "the weekday split", why: "missing from finish's coverage" },
    ]);
  });

  it("an item covered by the investigation passes only when one ran; no contract means nothing to check", () => {
    const contractWhy = { items: ["what drove the drop"], outputShape: "prose" as const, causal: true };
    const finish = { coverage: [{ item: "what drove the drop", status: "covered", evidence: "investigation" }] };
    expect(checkFinishCoverage(contractWhy, finish, [], { outcome: "explained" } as unknown as Investigation).ok).toBe(true);
    expect(checkFinishCoverage(contractWhy, finish, [], undefined).failing).toEqual([{ item: "what drove the drop", why: "cites an investigation, but none ran" }]);
    expect(checkFinishCoverage(undefined, { coverage: [] }, [], undefined).ok).toBe(true);
  });

  it("answerFinish answers an outstanding finish inside the tool-reply turn the model has not read yet, once", () => {
    const contents: Content[] = [
      { role: "user", parts: [{ text: "q" }] },
      { role: "model", parts: [{ functionCall: { name: "run_metric", args: {} } }, { functionCall: { name: "finish", id: "f1", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "run_metric", response: { evidenceId: "e0" } } }] },
    ];
    const out = answerFinish(contents, { accepted: false }, "look again");
    expect(out).toHaveLength(3);
    expect(out[2]!.parts).toEqual([
      { functionResponse: { name: "run_metric", response: { evidenceId: "e0" } } },
      { functionResponse: { name: "finish", id: "f1", response: { accepted: false } } },
      { text: "look again" },
    ]);
    // already answered: only the text is added
    expect(answerFinish(out, { accepted: false }, "again")[2]!.parts).toHaveLength(4);
    // the state's transcript is not mutated
    expect(contents[2]!.parts).toHaveLength(1);
  });
});

describe("the finish guard's causal rule (ASK_AGENT_VERIFY)", () => {
  const question = "Why did net sales drop last week?";
  const causalContract = { items: ["net sales last 7 days"], outputShape: "prose" as const, causal: true };
  const covered = { intent: "rca", coverage: [{ item: "net sales last 7 days", status: "covered", evidence: "e0" }] };
  const inv = { primaryMetric: "v4_trading_day.net_sales", outcome: "explained", window: "w", totalDelta: {}, hypotheses: [], dimensionsScanned: [] } as unknown as Investigation;

  it("a causal contract finished with no investigation is rejected once; after run_investigation the finish is accepted", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: covered }]));
    const first = await agentTurn(input({ question, ledger: [ok()], contract: causalContract, turns: 3, toolCalls: 3 }));
    expect(first.kind).toBe("rejected");
    if (first.kind !== "rejected") return;
    expect(first.check).toMatchObject({ ok: false, failing: [], noInvestigation: true });
    const fr = first.contents[first.contents.length - 1]!.parts![0]!.functionResponse!;
    expect(fr.response).toMatchObject({ accepted: false, error: "finish rejected: a why-question needs the investigation", problems: [NEEDS_INVESTIGATION] });
    expect(NEEDS_INVESTIGATION).toBe("a why-question needs the investigation: call run_investigation on the primary metric (or anomaly_check first); then finish");

    mInv.mockResolvedValue({ investigation: inv, usage: [] });
    const run = await runToolCalls([{ name: "run_investigation", args: { table: "v4_trading_day", metric: "net_sales" } }], first.contents, { question, ledger: [ok()], emit, stepBase: 3 });
    expect(run.investigation).toBe(inv);
    const second = await agentTurn(input({ question, ledger: [ok()], contract: causalContract, turns: 4, toolCalls: 4, contents: run.contents, finishRejected: 1, investigation: run.investigation }));
    expect(second.kind).toBe("finish");
    if (second.kind !== "finish") return;
    expect(second.failedCheck).toBeUndefined();
    expect(second.plan.subQuestions).toEqual([]);
  });

  it("a second failure shares the one retry: accepted, with a sub-question saying no investigation ran", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: covered }]));
    const out = await agentTurn(input({ question, ledger: [ok()], contract: causalContract, turns: 4, toolCalls: 3, finishRejected: 1 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toMatchObject({ failing: [], noInvestigation: true });
    expect(out.plan.subQuestions).toEqual([NO_INVESTIGATION_LINE]);
  });

  it("an anomaly_check that says within range is enough: accepted, and the answer is told to say normal and name no cause", async () => {
    flags.verify = true;
    mExec.mockResolvedValue([ok()]);
    mGate.mockResolvedValue({ observed: 12345678, expected: 12700000, deviationPct: -2.8, typicalDeviationPct: 6, isAnomalous: false });
    const run = await runToolCalls([{ name: "anomaly_check", args: { table: "v4_trading_day", metric: "net_sales" } }], [], { question, ledger: [], emit, stepBase: 0 });
    expect(run.premise).toMatchObject({ verdict: "normal", metric: "v4_trading_day.net_sales" });
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: covered }]));
    const out = await agentTurn(input({ question, ledger: [ok()], contract: causalContract, turns: 2, toolCalls: 1, premise: run.premise }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([
      "The premise check found v4_trading_day.net_sales within its normal range (-2.8% vs its baseline) — say plainly that the move is normal and name no cause.",
    ]);
  });

  it("a premise found false — the metric actually rose — is accepted too; an anomalous premise is not", async () => {
    flags.verify = true;
    mExec.mockResolvedValue([ok()]);
    mGate.mockResolvedValue({ observed: 14000000, expected: 12500000, deviationPct: 12, typicalDeviationPct: 6, isAnomalous: true });
    const run = await runToolCalls([{ name: "anomaly_check", args: { table: "v4_trading_day", metric: "net_sales" } }], [], { question, ledger: [], emit, stepBase: 0 });
    expect(run.premise?.verdict).toBe("premise-false");
    const accepted = checkFinishCoverage(causalContract, covered, [ok()], undefined, { premise: run.premise, question });
    expect(accepted.ok).toBe(true);
    expect(accepted.premiseNote).toBe(
      "The premise does not hold: the question presumes v4_trading_day.net_sales went down, but it is up (+12% vs its baseline) — say so plainly and name no cause.",
    );
    // the executor's own comparison says the same thing
    const byDelta = checkFinishCoverage(causalContract, covered, [ok({ change: 1400000, changePct: 11.3, comparedTo: "the prior 7 days" } as Partial<MetricResult>)], undefined, { question });
    expect(byDelta.ok).toBe(true);
    expect(byDelta.premiseNote).toMatch(/every comparison computed went up/);
    // an anomalous move with no investigation still needs one
    const anomalous = checkFinishCoverage(causalContract, covered, [ok()], undefined, { premise: { verdict: "anomalous", metric: "v4_trading_day.net_sales", note: "x" }, question });
    expect(anomalous).toMatchObject({ ok: false, noInvestigation: true });
  });

  it("a non-causal contract is unaffected: no investigation needed", async () => {
    flags.verify = true;
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: covered }]));
    const out = await agentTurn(input({ question, ledger: [ok()], contract: { ...causalContract, causal: false }, turns: 2, toolCalls: 2 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([]);
  });

  it("flag off: a causal contract finished with no investigation is accepted as is", async () => {
    mGen.mockResolvedValue(modelCalls([{ name: "finish", args: covered }]));
    const out = await agentTurn(input({ question, ledger: [ok()], contract: causalContract, turns: 3, toolCalls: 3 }));
    expect(out.kind).toBe("finish");
    if (out.kind !== "finish") return;
    expect(out.failedCheck).toBeUndefined();
    expect(out.plan.subQuestions).toEqual([]);
  });

  it("questionDirection reads the direction a why-question presumes, and nothing when it names none or both", () => {
    expect(questionDirection("Why did net sales drop last week?")).toBe("down");
    expect(questionDirection("Why is Whitefield trading below baseline?")).toBe("down");
    expect(questionDirection("Why did bills rise on Saturday?")).toBe("up");
    expect(questionDirection("What drove the move in net sales?")).toBeNull();
  });
});

describe("a card-scoped ask: the card's figures reach the loop's first user turn", () => {
  const block = 'CARD NUMBERS (as rendered 2026-08-08) — card "Store sales":\nHeadline: Net sales ₹91.1L\n(2 rows) — Store | Net sales\n  Koramangala | ₹12.4L\n  Whitefield | ₹9.8L\nThese are the card\'s own displayed figures — real, current values. When the user asks about this card, quote them exactly as shown; never re-estimate them.';

  it("the card's block rides verbatim, labelled as the card's figures, before the question — and is sized as its own part", async () => {
    mGen.mockResolvedValueOnce(modelCalls([{ name: "set_contract", args: {} }]));
    const out = await agentTurn(input({ question: "Why is Whitefield lower?", options: { cardNumbers: { block, isSubject: true } } }));
    const sent = mGen.mock.calls[0]![0].contents as Content[];
    const first = sent[sent.length - 1]!.parts![0]!.text!;
    expect(first).toContain("THE CARD THIS QUESTION IS ABOUT — its figures exactly as the user sees them");
    expect(first).toContain(block);
    expect(first.indexOf(block)).toBeLessThan(first.indexOf("QUESTION: Why is Whitefield lower?"));
    // Per-question, never in the cached static prefix.
    expect(agentSystemPrompt({ storeList: "x" })).not.toContain("CARD NUMBERS");
    expect(out.usage!.contextSizes!["cardNumbers"]).toBe(cardNumbersPreamble({ block, isSubject: true }).length);
  });

  it("a whole board's numbers are labelled as background, not scope; no card, no block", () => {
    const board = questionPreamble({ destination: "none", question: "q", cardNumbers: { block: "BOARD NUMBERS — board \"Sales\":\n…", isSubject: false } });
    expect(board).toContain("THE BOARD IN CONTEXT");
    expect(board).not.toContain("THE CARD THIS QUESTION IS ABOUT");
    expect(questionPreamble({ destination: "none", question: "q" })).toBe("");
    expect(initialContents([], "q", questionPreamble({ destination: "none", question: "q" }))[0]!.parts![0]!.text).not.toMatch(/CARD|BOARD/);
  });

  it("the subject card grounds the contract; a board's numbers do not", () => {
    expect(contractGrounding("q", { cardNumbers: { block, isSubject: true } })).toContain(block);
    expect(contractGrounding("q", { cardNumbers: { block, isSubject: false } })).toEqual(["q"]);
  });
});

describe("Ask determinism: one model per agent loop", () => {
  it("a turn of a pinned loop goes to the loop's model, inside the pin, and records its input hashes", async () => {
    const { pinnedModel, sha256 } = await import("./ask-determinism.js");
    let pinned: string | undefined;
    mGen.mockImplementationOnce((async () => {
      pinned = pinnedModel();
      return modelCalls([{ name: "set_contract", args: {} }]);
    }) as never);
    const out = await agentTurn(input({ model: "gemini-3.7-flash" }));
    const req = mGen.mock.calls[0]![0];
    expect(req.model).toBe("gemini-3.7-flash");
    expect(pinned).toBe("gemini-3.7-flash");
    // The explicit cache belongs to AGENT_MODEL — a loop on another model sends its prefix inline.
    expect((req.config as { cachedContent?: string }).cachedContent).toBeUndefined();
    expect(out.usage?.inputs?.contentsSha256).toBe(sha256(JSON.stringify(req.contents)));
  });

  it("the first turn (no loop model yet) is not pinned", async () => {
    const { pinnedModel } = await import("./ask-determinism.js");
    let pinned: string | undefined = "x";
    mGen.mockImplementationOnce((async () => {
      pinned = pinnedModel();
      return modelCalls([{ name: "set_contract", args: {} }]);
    }) as never);
    await agentTurn(input());
    expect(pinned).toBeUndefined();
  });
});

describe("the agent turn in the C8b/C9 ledger", () => {
  it("sends NODE_GEN_CONFIG.agent (today's values) and records per-part context sizes, the estimate and the budget flag on its usage row", async () => {
    mGen.mockResolvedValueOnce(modelCalls([{ name: "set_contract", args: {} }]));
    const out = await agentTurn(input({ options: { history: [{ role: "user", text: "earlier" }], summary: "THREAD SUMMARY" } }));
    const cfg = mGen.mock.calls[0]![0].config!;
    // Ask determinism (ask-determinism.ts): temperature 0 and a pinned thinking level on top of NODE_GEN_CONFIG.agent.
    expect(cfg.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
    expect(cfg.temperature).toBe(0);
    expect(cfg).not.toHaveProperty("maxOutputTokens");
    const u = out.usage!;
    expect(u.node).toBe("agent");
    expect(Object.keys(u.contextSizes!)).toEqual(["staticPrefix", "preamble", "cardNumbers", "recovery", "history", "question", "transcript", "toolReplies"]);
    expect(u.contextSizes!["cardNumbers"]).toBe(0);
    expect(u.contextSizes!["staticPrefix"]).toBeGreaterThan(10_000);
    expect(u.contextSizes!["preamble"]).toBeGreaterThan("THREAD SUMMARY".length - 1);
    expect(u.contextSizes!["history"]).toBe("earlier".length);
    expect(u.contextSizes!["question"]).toBe(input().question.length);
    expect(u.contextSizes!["recovery"]).toBe(0);
    expect(u.contextSizes!["transcript"]).toBe(0);
    expect(u.promptChars).toBeGreaterThan(u.contextSizes!["staticPrefix"]!);
    expect(u.estInputTokens).toBe(Math.ceil(u.promptChars! / 3.5));
    expect(u.overBudget).toBe(false);
  });

  it("a later turn sizes the tool replies and the recovery block; one over the agent budget is flagged and still sent (log-only)", async () => {
    mGen.mockResolvedValueOnce(modelCalls([{ name: "finish", args: { intent: "question", coverage: [] } }]));
    const contents: Content[] = [
      { role: "user", parts: [{ text: `${RECOVERY_HEAD} and the executor rejected its calls.\n\nGather the evidence for this question, then finish.\n\nQUESTION: q` }] },
      { role: "model", parts: [{ functionCall: { name: "run_metric", args: { table: "v4_trading_day" } } }] },
      { role: "user", parts: [{ functionResponse: { name: "run_metric", response: { note: "x".repeat(100_000) } } }] },
    ];
    const out = await agentTurn(input({ contents, turns: 1 }));
    expect(mGen).toHaveBeenCalledTimes(1);
    const u = out.usage!;
    expect(u.contextSizes!["recovery"]).toBeGreaterThan(RECOVERY_HEAD.length - 1);
    expect(u.contextSizes!["toolReplies"]).toBeGreaterThan(100_000);
    expect(u.contextSizes!["transcript"]).toBeGreaterThan(u.contextSizes!["toolReplies"]!);
    expect(u.estInputTokens).toBeGreaterThan(24_000);
    expect(u.overBudget).toBe(true);
  });
});

describe("runToolCalls", () => {
  it("runs several calls in parallel and folds every reply into one user turn, in order", async () => {
    mExec.mockResolvedValue([ok()]);
    const calls = [
      { name: "set_contract", args: { items: ["net sales last 7d"], outputShape: "number", causal: false } },
      { name: "run_metric", args: { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } } },
      { name: "describe_table", args: { table: "nope" } },
    ];
    const run = await runToolCalls(calls, [{ role: "user", parts: [{ text: "q" }] }], { question: "What were net sales over the last 7 days?", ledger: [], emit, stepBase: 2 });
    const last = run.contents[run.contents.length - 1]!;
    expect(last.role).toBe("user");
    expect(last.parts!.map((p) => (p as { functionResponse: { name: string } }).functionResponse.name)).toEqual(["set_contract", "run_metric", "describe_table"]);
    expect(run.contract?.items).toEqual(["net sales last 7d"]);
    expect(run.gathered).toHaveLength(1);
    expect(run.trace.map((t) => [t.step, t.tool, t.ok])).toEqual([
      [3, "set_contract", true],
      [4, "run_metric", true],
      [5, "describe_table", false],
    ]);
    expect(run.trace[1]!.evidence).toBe("e0");
  });
});

describe("guard 1 — set_contract items must trace to the question", () => {
  const recent = "How many payment failures were there yesterday?";
  const invented = ["Payment failure count yesterday", "Koramangala net sales after festival week", "Drivers/root cause of Koramangala sales fall"];

  it("lat-wf-recent: the untraced items come back named, only the traced one is recorded, and the call is marked failed", async () => {
    const out = await runTool("set_contract", { items: invented, outputShape: "prose", causal: true }, { question: recent, ledger: [], emit });
    expect(out.ok).toBe(false);
    expect(out.contract?.items).toEqual(["Payment failure count yesterday"]);
    expect(out.response["error"]).toBe("2 contract items do not trace to the question");
    expect(out.response["untraced"]).toEqual([
      expect.stringContaining('"Koramangala net sales after festival week" names the store "Koramangala"'),
      expect.stringContaining('"Drivers/root cause of Koramangala sales fall" names the store "Koramangala"'),
    ]);
    expect(String(out.response["hint"])).toContain("Restate the contract with set_contract");
  });

  it("a contract that traces is recorded whole, exactly as before", async () => {
    const out = await runTool("set_contract", { items: ["Payment failure count yesterday"], outputShape: "number", causal: false }, { question: recent, ledger: [], emit });
    expect(out).toMatchObject({ ok: true, contract: { items: ["Payment failure count yesterday"] }, response: { recorded: 1 } });
  });

  it("the thread's context grounds a follow-up's items; the durable user memory does not", async () => {
    const grounding = contractGrounding("and last week?", { history: [{ role: "munim", text: "Koramangala net sales fell 12% after festival week." }] });
    const out = await runTool("set_contract", { items: ["Koramangala net sales last week"], outputShape: "number", causal: false }, { question: "and last week?", ledger: [], emit, grounding });
    expect(out.ok).toBe(true);
    // durableMemory is not in the Pick — the grounding never reads it.
    expect(contractGrounding("q", { summary: "S", activeContext: "A", referenceBlock: "R" })).toEqual(["q", "S", "A", "R"]);
  });

  it("on a recovery run the RECOVERY block is grounding, read back from the first user turn", async () => {
    const seed = recoveryPreamble([
      { call: { table: "v4_trading_day", metric: "net_sales", dimension: ["week"], filters: [{ column: "store_id", op: "eq", value: "s2" }] }, status: "error", errorKind: "plan", reason: "no week", label: "x" },
    ]);
    const contents = initialContents([], "How are we trending by week?", seed);
    const block = recoveryTextOf(contents);
    expect(block).toContain("RECOVERY. The planner tried this question twice");
    expect(block).not.toContain("Gather the evidence");
    expect(recoveryTextOf(initialContents([], "q"))).toBeUndefined();
    expect(contractGrounding("How are we trending by week?", {}, contents)).toHaveLength(2);
  });
});

describe("guard 2 — the hand-off marks agent-gathered evidence as supporting on a causal turn", () => {
  it("stamps each successful entry, keeps the call key (so the [dN] id does not move), and leaves failures and plain lookups alone", () => {
    const failed: MetricResult = { call: { table: "v4_trading_day", metric: "bills" }, status: "error", errorKind: "plan", reason: "r", label: "l" };
    const ledger = [ok(), failed];
    const marked = markSupportingEvidence(ledger, { causal: true, investigation: undefined })!;
    expect(marked).toEqual([{ ...ok(), evidenceRole: "supporting" }]);
    expect(JSON.stringify(marked[0]!.call)).toBe(JSON.stringify(ledger[0]!.call));
    expect(markSupportingEvidence(ledger, { causal: false, investigation: null })).toBeUndefined();
  });
});

describe("the static prefix carries no content a model could copy into a contract", () => {
  // lat-wf-recent (15-Sep): the set_contract schema's example item was
  // literally "net sales, Koramangala, last 7 days", and the agent's contract
  // for a payment-failure question came back about Koramangala net sales.
  // The store list is the ONLY place a store may appear — it is passed in,
  // so a placeholder here proves nothing else in the prefix names one.
  const prefix = `${agentSystemPrompt({ storeList: "<STORE LIST>" })}\n${JSON.stringify(AGENT_TOOLS)}`;
  const names = [...new Set([...(COLUMN_VALUES["dim_store.store_name"] ?? []), ...(COLUMN_VALUES["agg_store_league_day.store_name"] ?? [])])].filter((n) => !/online/i.test(n));
  const ids = [...new Set([...(COLUMN_VALUES["sales_category_day.store_id"] ?? [])])].filter((id) => id !== "web");

  it("the rosters it checks against are real (so an empty list cannot pass vacuously)", () => {
    expect(names).toEqual(expect.arrayContaining(["Koramangala", "Whitefield", "JP Nagar"]));
    expect(ids).toEqual(expect.arrayContaining(["s1", "s11"]));
  });

  it("no store name or store id from the semantic layer appears in the system prompt or any tool schema", () => {
    const lower = prefix.toLowerCase();
    expect(names.filter((n) => lower.includes(n.toLowerCase()))).toEqual([]);
    expect(ids.filter((id) => new RegExp(`(^|[^a-z0-9_])${id}([^a-z0-9_]|$)`, "i").test(prefix))).toEqual([]);
  });

  it("set_contract's example items are placeholders, not a measure-entity-window to copy", () => {
    const items = (AGENT_TOOLS.find((t) => t.name === "set_contract")!.parametersJsonSchema as { properties: { items: { description: string } } }).properties.items.description;
    expect(items).toContain("<measure> for <entity or scope named in the question> over <window>");
    expect(items).not.toMatch(/net sales|last 7 days/i);
  });
});
