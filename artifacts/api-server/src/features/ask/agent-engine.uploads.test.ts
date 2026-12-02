/**
 * Contract (T11 seam, 27-Sep-2026): the agent engine sees the conversation's
 * attached tables — the ATTACHED TABLES block rides in the FIRST user message
 * (never the cached static prefix), run_metric / anomaly_check hand the
 * executor this turn's uploads and owner, profile_table passes the owner so an
 * upload_… table answers only for its user, and the run_metric filter schema
 * declares valueFrom. Everything else about the loop is untouched.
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

import { executeMetricCalls } from "./metric-tool.js";
import { fetchTableProfile } from "./table-profile-tool.js";
import { searchValues } from "./value-search-tool.js";
import { AGENT_TOOLS, questionPreamble, runTool, type ToolContext } from "./agent-engine.js";
import type { UploadTable } from "./upload-tables.js";
import type { MetricResult } from "./metric-tool.js";

const emit = vi.fn();
const mExec = vi.mocked(executeMetricCalls);
const mProfile = vi.mocked(fetchTableProfile);

const UPLOAD: UploadTable = {
  table: "upload_0123456789ab",
  name: "promo-list.xlsx",
  hash: "h",
  rowCount: 312,
  columns: [
    { name: "SKU", type: "VARCHAR" },
    { name: "Target", type: "DOUBLE" },
  ],
  expiresAt: "2026-09-28T06:00:00Z",
  objectPath: "ask-attachments/u1/x",
};
const exec = { uploads: [UPLOAD], owner: "u1" };
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ question: "sales of the SKUs in my file last week", ledger: [] as MetricResult[], emit, ...over });

beforeEach(() => {
  emit.mockReset();
  mExec.mockReset();
  mProfile.mockReset();
});

describe("questionPreamble — the ATTACHED TABLES block rides in the first user message", () => {
  it("includes the block verbatim when given, and is byte-identical without it", () => {
    const base = questionPreamble({ destination: "none", question: "hello" });
    const withBlock = questionPreamble({ destination: "none", question: "hello", uploadBlock: "ATTACHED TABLES\nupload_0123456789ab — from \"promo-list.xlsx\"" });
    expect(withBlock).toContain("ATTACHED TABLES");
    expect(withBlock).toContain("upload_0123456789ab");
    expect(questionPreamble({ destination: "none", question: "hello", uploadBlock: "  " })).toBe(base);
  });
});

describe("run_metric — the executor gets this turn's uploads and owner", () => {
  it("passes ctx.exec as the executor's options", async () => {
    const result: MetricResult = {
      call: { table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom: { upload: UPLOAD.table, column: "SKU" } }], dateRange: { lastNDays: 7 } },
      status: "ok",
      value: 1000,
      label: "SKU net sales (filtered by 312 SKU from \"promo-list.xlsx\") (last 7d)",
    };
    mExec.mockResolvedValue([result]);
    const out = await runTool(
      "run_metric",
      { table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom: { upload: UPLOAD.table, column: "SKU" } }], dateRange: { lastNDays: 7 } },
      ctx({ exec }),
    );
    expect(out.ok).toBe(true);
    expect(mExec).toHaveBeenCalledTimes(1);
    const [calls, maxCalls, opts] = mExec.mock.calls[0]!;
    expect(calls).toHaveLength(1);
    expect(maxCalls).toBeUndefined();
    expect(opts).toEqual(exec);
    // The filter reaches the executor untouched — valueFrom is not rewritten or dropped.
    expect((calls[0]!.filters ?? [])[0]).toEqual({ column: "sku_id", op: "in", valueFrom: { upload: UPLOAD.table, column: "SKU" } });
  });

  it("passes undefined options when the turn has no attached tables (the pre-T11 call shape)", async () => {
    mExec.mockResolvedValue([{ call: { table: "v4_trading_day", metric: "net_sales" }, status: "ok", value: 1, label: "x" }]);
    await runTool("run_metric", { table: "v4_trading_day", metric: "net_sales" }, ctx());
    expect(mExec.mock.calls[0]![2]).toBeUndefined();
  });
});

describe("profile_table — an upload answers only for its owner", () => {
  it("passes the owner in the options form; a universe table gets the same call shape", async () => {
    mProfile.mockResolvedValue({ table: UPLOAD.table, rowCount: 312, columns: [] } as never);
    const out = await runTool("profile_table", { table: UPLOAD.table, top: 5 }, ctx({ exec }));
    expect(out.ok).toBe(true);
    expect(mProfile).toHaveBeenCalledWith(UPLOAD.table, { top: 5, owner: "u1" });
    await runTool("profile_table", { table: "dim_sku" }, ctx());
    expect(mProfile).toHaveBeenLastCalledWith("dim_sku", undefined);
  });
});

describe("run_metric tool schema — the model can see valueFrom", () => {
  it("declares valueFrom on filters with upload and column required", () => {
    const runMetric = AGENT_TOOLS.find((t) => t.name === "run_metric")!;
    const filters = (runMetric.parametersJsonSchema as { properties: { filters: { items: { properties: Record<string, unknown>; required: string[] } } } }).properties.filters.items;
    const vf = filters.properties["valueFrom"] as { required: string[]; properties: Record<string, unknown> };
    expect(vf).toBeDefined();
    expect(vf.required).toEqual(["upload", "column"]);
    expect(Object.keys(vf.properties)).toEqual(["upload", "column"]);
    expect(filters.required).toEqual(["column", "op"]);
  });
});

// ── T11 follow-ups: describe_table / search_metrics / distinct_values on an upload ──

const mSearch = vi.mocked(searchValues);

describe("describe_table — an attached table is described from ctx.exec, never fetched", () => {
  it("answers with the file, its columns and types, the key columns, both usage forms and the session-table line", async () => {
    const out = await runTool("describe_table", { table: UPLOAD.table }, ctx({ exec }));
    expect(out.ok).toBe(true);
    expect(mProfile).not.toHaveBeenCalled();
    expect(mExec).not.toHaveBeenCalled();
    const r = out.response as Record<string, unknown>;
    expect(r["table"]).toBe(UPLOAD.table);
    expect(r["sourceFile"]).toBe("promo-list.xlsx");
    expect(r["rowCount"]).toBe(312);
    expect(r["columns"]).toEqual([
      { column: "SKU", type: "text", looksLikeKey: true },
      { column: "Target", type: "number" },
    ]);
    expect(r["keyColumns"]).toEqual(["SKU"]);
    const use = r["useAs"] as { filter: unknown; rawSpec: unknown };
    expect(use.filter).toEqual({ column: "sku_id", op: "in", valueFrom: { upload: UPLOAD.table, column: "SKU" } });
    expect(use.rawSpec).toEqual({ table: UPLOAD.table, rawSpec: { table: UPLOAD.table, aggregation: "SUM", column: "Target" }, note: "no dateRange" });
    expect(String(r["note"])).toContain("Not in the semantic layer");
    expect(String(r["note"])).toContain("expires 2026-09-28T06:00:00Z");
    // No metric names — an upload has none, and the model must not invent one.
    expect(r["metrics"]).toEqual([]);
  });

  it("an upload_ name that is not this turn's gets the unknown-table error plus the first-message hint", async () => {
    const out = await runTool("describe_table", { table: "upload_ffffffffffff" }, ctx({ exec }));
    expect(out.ok).toBe(false);
    const err = String((out.response as { error: string }).error);
    expect(err).toContain('Unknown table "upload_ffffffffffff"');
    expect(err).toContain("ATTACHED TABLES in the first message");
    // …and the same without any uploads on the turn.
    const none = await runTool("describe_table", { table: UPLOAD.table }, ctx());
    expect(none.ok).toBe(false);
    expect(String((none.response as { error: string }).error)).toContain("attach the file again");
  });

  it("a semantic table is still described as before", async () => {
    const out = await runTool("describe_table", { table: "sales_sku_day" }, ctx({ exec }));
    expect(out.ok).toBe(true);
    expect((out.response as { table: string }).table).toBe("sales_sku_day");
  });
});

describe("search_metrics — a query naming an attached column appends the ATTACHED TABLES hits", () => {
  it("appends table, column, type and the rawSpec form; never a metric name that does not exist", async () => {
    const out = await runTool("search_metrics", { query: "target per sku" }, ctx({ exec }));
    expect(out.ok).toBe(true);
    const r = out.response as { attachedTables?: { table: string; file: string; column: string; type: string; use: string }[]; metrics?: { metric: string }[] };
    expect(r.attachedTables).toBeDefined();
    const cols = r.attachedTables!.map((h) => h.column).sort();
    expect(cols).toEqual(["SKU", "Target"]);
    const target = r.attachedTables!.find((h) => h.column === "Target")!;
    expect(target).toMatchObject({ table: UPLOAD.table, file: "promo-list.xlsx", type: "number" });
    expect(target.use).toContain(`rawSpec {"table":"${UPLOAD.table}","aggregation":"SUM","column":"Target"}`);
    // The normal hit list is untouched and names only real metrics.
    for (const m of r.metrics ?? []) expect(typeof m.metric).toBe("string");
    expect(JSON.stringify(r.metrics ?? [])).not.toContain("upload_");
  });

  it("no hit list when the query names no attached column, or the turn has no uploads", async () => {
    const miss = await runTool("search_metrics", { query: "footfall conversion" }, ctx({ exec }));
    expect((miss.response as { attachedTables?: unknown }).attachedTables).toBeUndefined();
    const plain = await runTool("search_metrics", { query: "target" }, ctx());
    expect((plain.response as { attachedTables?: unknown }).attachedTables).toBeUndefined();
  });
});

describe("distinct_values — an upload table searches under its owner", () => {
  beforeEach(() => mSearch.mockReset());

  it("passes the upload, its real column and the owner to searchValues and returns the file's values", async () => {
    mSearch.mockResolvedValue({ table: UPLOAD.table, column: "SKU", query: "decor", idColumn: null, isCurrentOnly: false, truncated: false, candidates: [{ value: "sku-decor-12", score: 0.9 }] });
    const out = await runTool("distinct_values", { table: UPLOAD.table, column: "sku", query: "decor" }, ctx({ exec }));
    expect(out.ok).toBe(true);
    expect(mSearch).toHaveBeenCalledWith(UPLOAD.table, "SKU", "decor", 10, undefined, { owner: "u1" });
    const r = out.response as { file: string; column: string; candidates: unknown[]; note: string };
    expect(r.file).toBe("promo-list.xlsx");
    expect(r.column).toBe("SKU");
    expect(r.candidates).toEqual([{ value: "sku-decor-12", score: 0.9 }]);
    expect(r.note).toContain("valueFrom");
  });

  it("a stale upload, a wrong column and a missing query are answered in code — no fetch", async () => {
    const stale = await runTool("distinct_values", { table: "upload_ffffffffffff", column: "SKU", query: "x" }, ctx({ exec }));
    expect(stale.ok).toBe(false);
    expect(String((stale.response as { error: string }).error)).toContain("ATTACHED TABLES in the first message");
    const col = await runTool("distinct_values", { table: UPLOAD.table, column: "Region", query: "x" }, ctx({ exec }));
    expect(col.ok).toBe(false);
    expect(String((col.response as { error: string }).error)).toContain("its columns are: SKU, Target");
    const noQuery = await runTool("distinct_values", { table: UPLOAD.table, column: "SKU" }, ctx({ exec }));
    expect(noQuery.ok).toBe(true);
    expect(String((noQuery.response as { hint: string }).hint)).toContain("valueFrom");
    expect(mSearch).not.toHaveBeenCalled();
  });

  it("a data-service error comes back as the tool's error", async () => {
    mSearch.mockResolvedValue({ error: 'data service returned HTTP 400 for values/search(upload_0123456789ab.SKU, "x"): unknown upload table upload_0123456789ab — attach the file again' });
    const out = await runTool("distinct_values", { table: UPLOAD.table, column: "SKU", query: "x" }, ctx({ exec }));
    expect(out.ok).toBe(false);
    expect(String((out.response as { error: string }).error)).toContain("attach the file again");
  });
});
