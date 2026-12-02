/**
 * workflow-profile-table.ts — the code-only gap detector, the candidate-table
 * ranker, and the figures-free profile renderer graph.ts's plan node uses
 * under ASK_WORKFLOW_PROFILE_TABLE (16-Sep-2026).
 */
import { describe, expect, it, vi } from "vitest";
import type { PlannerResult } from "./planner.js";
import type { TableProfile } from "./table-profile-tool.js";
import { detectSemanticGap, pickCandidateTables, profileForRetry, retryContextFor, type SemanticGap } from "./workflow-profile-table.js";

vi.mock("./table-profile-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./table-profile-tool.js")>();
  return { ...real, fetchTableProfile: vi.fn() };
});
import { fetchTableProfile } from "./table-profile-tool.js";
const mProfile = vi.mocked(fetchTableProfile);

const basePlan: PlannerResult = {
  intent: "question",
  tables: ["orders"],
  metrics: [{ table: "orders", metricName: "daily_sales" }],
  metricCalls: [{ table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
};

describe("detectSemanticGap", () => {
  it("no gap on a normal plan with a real dictionary call", () => {
    expect(detectSemanticGap(basePlan)).toBeUndefined();
  });

  it("a rawSpec naming a table with no TableDef is the strongest signal", () => {
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "orders", rawSpec: { table: "shop_promo_raw", aggregation: "SUM", column: "x" } }] };
    const gap = detectSemanticGap(p);
    expect(gap?.reason).toMatch(/rawSpec named a table with no TableDef/);
    expect(gap?.namedTables).toEqual(["shop_promo_raw"]);
  });

  it("a rawSpec on a REAL raw table (a declared TableDef's realSource) is not a gap", () => {
    // agg_trading_day is the real file behind the declared v4_trading_day table.
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "v4_trading_day", rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "net_sales_inr" } }] };
    expect(detectSemanticGap(p)).toBeUndefined();
  });

  it("invalidRefs naming a table not in the semantic layer at all", () => {
    const p: PlannerResult = { ...basePlan, metricCalls: [], invalidRefs: ["totally_made_up_table.some_metric"] };
    const gap = detectSemanticGap(p);
    expect(gap?.reason).toMatch(/invalidRefs named a table not in the semantic layer/);
    expect(gap?.namedTables).toEqual(["totally_made_up_table"]);
  });

  it("invalidRefs on a REAL table with just a wrong metric name is NOT a semantic-layer gap (a dictionary typo, not a missing table)", () => {
    const p: PlannerResult = { ...basePlan, metricCalls: [], invalidRefs: ["v4_trading_day.not_a_real_metric_name"] };
    expect(detectSemanticGap(p)).toBeUndefined();
  });

  it("closestMetrics with no fitting dictionary metric named at all", () => {
    const p: PlannerResult = { ...basePlan, metricCalls: [], closestMetrics: ["orders.daily_sales", "orders.bills"] };
    const gap = detectSemanticGap(p);
    expect(gap?.reason).toMatch(/no fitting dictionary metric/);
    expect(gap?.reason).toContain("orders.daily_sales");
    expect(gap?.namedTables).toEqual([]);
  });

  it("closestMetrics alongside a REAL metric call the model did emit is not a gap (best-effort path already worked)", () => {
    const p: PlannerResult = { ...basePlan, closestMetrics: ["orders.bills"] }; // basePlan's metricCalls already names a real metric
    expect(detectSemanticGap(p)).toBeUndefined();
  });
});

describe("pickCandidateTables", () => {
  const gap: SemanticGap = { reason: "x", namedTables: ["shop_promo_raw"] };

  it("an exact name match from the gap always wins, ranked first", () => {
    const picked = pickCandidateTables("q", gap, ["zzz_completely_other", "shop_promo_raw"], 2);
    expect(picked[0]).toBe("shop_promo_raw");
  });

  it("caps at max even when more overlap", () => {
    const gap2: SemanticGap = { reason: "x", namedTables: [] };
    const picked = pickCandidateTables("promo campaign performance", gap2, ["promo_events_raw", "promo_campaign_raw", "campaign_targets_raw"], 2);
    expect(picked).toHaveLength(2);
  });

  it("nothing overlapping the gap or the question returns []", () => {
    const gap2: SemanticGap = { reason: "x", namedTables: ["shop_promo_raw"] };
    expect(pickCandidateTables("net sales last week", gap2, ["zzz_completely_other"], 2)).toEqual([]);
  });

  it("a word every table name carries is no evidence: 'sku' alone does not pick bridge_drop_sku (live 16-Sep)", () => {
    const none: SemanticGap = { reason: "x", namedTables: [] };
    const undeclared = ["bridge_drop_sku", "sku_channel_availability", "agg_sku_day"];
    expect(pickCandidateTables("Which SKUs are available on which channel per day?", none, undeclared, 2)).toEqual(["sku_channel_availability"]);
    // the same holds for the words of a table the gap named
    const named: SemanticGap = { reason: "x", namedTables: ["fact_sku_day"] };
    expect(pickCandidateTables("q", named, ["dim_sku", "agg_store_day"], 2)).toEqual([]);
    // an exact name still wins, whatever its words are
    expect(pickCandidateTables("q", named, ["dim_sku", "fact_sku_day"], 2)).toEqual(["fact_sku_day"]);
  });

  it("an empty undeclared list returns [] without scoring anything", () => {
    expect(pickCandidateTables("anything", gap, [], 2)).toEqual([]);
  });
});

const profileOf = (over: Partial<TableProfile> = {}): TableProfile => ({
  table: "shop_promo_raw",
  rows: 12345,
  sampled: false,
  dateColumn: "date",
  dateMin: "2026-01-01",
  dateMax: "2026-01-31",
  missingDays: 2,
  grainCandidates: ["promo_id"],
  dimensions: ["channel"],
  identifiers: ["promo_id"],
  text: [],
  columns: [
    { name: "promo_id", type: "VARCHAR", class: "identifier", nullRate: 0, distinct: 12345 },
    { name: "channel", type: "VARCHAR", class: "dimension", nullRate: 0.01, distinct: 4, topValues: [{ value: "whatsapp", count: 900 }, { value: "email", count: 400 }] },
    { name: "discount_pct", type: "DOUBLE", class: "metric", nullRate: 0, distinct: 50, min: 0, median: 10, max: 50 },
    { name: "code", type: "VARCHAR", class: "dimension", nullRate: 0, distinct: 2, topValues: [{ value: "TBD", count: 3 }], placeholders: ["TBD"] },
  ],
  ...over,
});

describe("profileForRetry", () => {
  it("one trace row per table, ok on success, no evidence id, and a figures-free block", async () => {
    mProfile.mockResolvedValue(profileOf());
    const { block, trace } = await profileForRetry(["shop_promo_raw"], 6, 4000, 0);
    expect(trace).toEqual([{ step: 0, tool: "profile_table", args: "shop_promo_raw", ms: expect.any(Number), ok: true, engine: "graph" }]);
    expect(trace[0]).not.toHaveProperty("evidence");
    expect(block).toContain("shop_promo_raw");
    expect(block).toContain("channel");
    expect(block).toContain("whatsapp");
    expect(block).toContain("discount_pct");
    expect(block).toContain("has placeholder values");
    // No row counts, null rates, distinct counts, or numeric min/median/max.
    expect(block).not.toMatch(/\b12345\b/);
    expect(block).not.toMatch(/\bnull ?rate\b/i);
    expect(block).not.toMatch(/\bdistinct\b/i);
    expect(block).not.toMatch(/\bmin\b/i);
    expect(block).not.toMatch(/\bmedian\b/i);
    expect(block).not.toMatch(/\bmax\b/i);
    // The placeholder COUNT never appears (only the boolean "has placeholder
    // values" flag) — a value name like "TBD" showing up among a dimension's
    // top values is fine, the same as "whatsapp"/"email" above.
    expect(block).not.toMatch(/placeholders?["\s:]*\[?\d/i);
  });

  it("mixed success and failure: one block, two trace rows, the failed table contributes nothing to the text", async () => {
    mProfile.mockImplementation(async (table) => (table === "ok_table" ? profileOf({ table: "ok_table" }) : { error: "HTTP 503" }));
    const { block, trace } = await profileForRetry(["ok_table", "bad_table"], 6, 4000, 1);
    expect(trace).toHaveLength(2);
    expect(trace.find((t) => t.args === "ok_table")).toMatchObject({ ok: true, step: 1 });
    expect(trace.find((t) => t.args === "bad_table")).toMatchObject({ ok: false, step: 1, note: expect.stringContaining("503") });
    expect(block).toContain("ok_table");
    expect(block).not.toContain("bad_table");
  });

  it("every table failing yields an empty block and every trace row failed", async () => {
    mProfile.mockResolvedValue({ error: "data service unreachable: ECONNREFUSED" });
    const { block, trace } = await profileForRetry(["a", "b"], 6, 4000, 0);
    expect(block).toBe("");
    expect(trace.every((t) => t.ok === false)).toBe(true);
  });

  it("passes the timeout through to fetchTableProfile", async () => {
    mProfile.mockResolvedValue(profileOf());
    await profileForRetry(["shop_promo_raw"], 6, 1234, 0);
    expect(mProfile).toHaveBeenCalledWith("shop_promo_raw", 6, 1234);
  });
});

describe("retryContextFor", () => {
  it("carries the gap's reason and the block, and states the metadata-not-evidence rule", () => {
    const gap: SemanticGap = { reason: "rawSpec named a table with no TableDef (shop_promo_raw)", namedTables: ["shop_promo_raw"] };
    const text = retryContextFor(gap, "shop_promo_raw — grain: promo_id; date axis: date, 2026-01-01 → 2026-01-31");
    expect(text).toContain(gap.reason);
    expect(text).toContain("never cite a number from it");
    expect(text).toContain("shop_promo_raw — grain: promo_id");
  });
});
