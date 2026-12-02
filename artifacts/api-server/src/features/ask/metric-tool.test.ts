/**
 * Metric-tool unit tests — resolveSpec (call → executable spec) and the
 * pure helpers around gathered results. No data service, no LLM.
 * Phase 0 of the LangGraph migration: pin the executor bridge's behavior.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  resolveSpec,
  resolveRawSpecMetricName,
  findBreakdown,
  gatheredDataBlock,
  executeMetricCalls,
  normalizeDateRange,
  findJoinForCall,
  MAX_JOINS_PER_CALL,
  normalizeTopKByChange,
  attachOffsetComparisons,
  describeDateRange,
  describeFilter,
  shiftDaysOf,
  cumulativeSeries,
  rollingAverageSeries,
  checkFilterValues,
  type MetricCall,
  type MetricResult,
} from "./metric-tool.js";
import { _testResetCache } from "./dimension-resolver.js";
import { declaredEnumDrift, matchColumnValue, renderColumnValues } from "./column-values.js";
import { SEMANTIC_LAYER, rawTableName } from "./semantic-layer/schema.js";
import * as storesModule from "./stores.js";

describe("resolveSpec", () => {
  it("resolves a named dictionary metric to its executable spec", () => {
    const spec = resolveSpec({ table: "v4_trading_day", metric: "net_sales" });
    expect(spec).toMatchObject({ kind: "simple", table: "agg_trading_day", column: "net_sales_inr" });
  });

  it('strips a redundant "table." prefix the model echoed back', () => {
    const spec = resolveSpec({ table: "v4_trading_day", metric: "v4_trading_day.net_sales" });
    expect(spec).toMatchObject({ kind: "simple", table: "agg_trading_day" });
  });

  it("errors on an unknown table or metric", () => {
    expect(resolveSpec({ table: "nope", metric: "net_sales" })).toMatchObject({
      error: expect.stringContaining('unknown semantic table'),
    });
    expect(resolveSpec({ table: "v4_trading_day", metric: "invented_metric" })).toMatchObject({
      error: expect.stringContaining("unknown metric"),
    });
  });

  it("validates dimensions against the table's declared list", () => {
    expect(resolveSpec({ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] })).toMatchObject({
      kind: "simple",
    });
    expect(resolveSpec({ table: "v4_trading_day", metric: "net_sales", dimension: ["category"] })).toMatchObject({
      error: expect.stringContaining('dimension "category" is not valid'),
    });
  });

  // "period" is a label the *_by_period web-flow registry functions invent
  // at query time (yesterday/last_7d_avg/…) — it is NOT a column of
  // fact_web_event and does not belong in the table's general `dimensions`
  // list (every other metric on the table would then wrongly accept it).
  // MetricDef.extraDimensions declares it for these metrics only; the
  // executor's dimension check must honour it for them and keep rejecting
  // it everywhere else on the same table (15-Sep-2026 defect: the semantic
  // layer and the Python registry both documented dimension=['period'] but
  // the executor 400'd it because it was missing from fact_web_event.dimensions).
  it("honours a metric's own extraDimensions (period on the *_by_period web-flow metrics)", () => {
    expect(
      resolveSpec({ table: "fact_web_event", metric: "mobile_error_session_rate_by_period", dimension: ["period"] }),
    ).toMatchObject({ kind: "registry", fn: "mobile_error_session_rate_by_period" });
    // Same defect, same fix, on the payment sibling (payment_gateway is
    // already a declared table dimension — only "period" was missing).
    expect(
      resolveSpec({
        table: "fact_web_event",
        metric: "payment_failure_rate_by_period",
        dimension: ["period", "payment_gateway"],
      }),
    ).toMatchObject({ kind: "registry", fn: "payment_failure_rate_by_period" });
  });

  it("still rejects period on a non-period metric of the same table", () => {
    expect(
      resolveSpec({ table: "fact_web_event", metric: "mobile_error_session_rate", dimension: ["period"] }),
    ).toMatchObject({
      error: expect.stringContaining('dimension "period" is not valid'),
    });
  });

  it("returns not_computable specs as-is (executeOne short-circuits them)", () => {
    // order_lines.attach_rate became computable on 2-Oct-2026 (metrics/basket.py)
    expect(resolveSpec({ table: "campaigns", metric: "campaign_match_rate" })).toMatchObject({
      kind: "not_computable",
    });
  });

  it("builds a simple spec from a rawSpec (dictionary-miss escape hatch)", () => {
    const spec = resolveSpec({
      table: "v4_trading_day",
      rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills", filters: [{ column: "grain_level", op: "eq", value: "store" }] },
    });
    expect(spec).toMatchObject({ kind: "simple", table: "agg_trading_day", column: "bills" });
  });

  it("a rawSpec over a table with rollup rows must name the grain — no grain_level filter is a plan error", () => {
    // agg_trading_day keeps a NETWORK row beside the store rows: unfiltered, SUM counts the stores twice
    // and a ranking returns NETWORK and STORES as "the top stores".
    const bare = resolveSpec({ table: "v4_trading_day", rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills" } });
    expect(bare).toMatchObject({ error: expect.stringContaining("has no grain_level filter") });
    expect((bare as { error: string }).error).toContain('{"column": "grain_level", "op": "eq", "value": "store"}');
    const ranked = resolveSpec({
      table: "v4_trading_day",
      dimension: ["store_id"],
      rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills", preAggregate: { groupBy: ["store_id"], topK: { column: "bills", aggregation: "SUM", direction: "desc", k: 3 } } },
    });
    expect(ranked).toMatchObject({ error: expect.stringContaining("has no grain_level filter") });
    // named anywhere it can be: the call's own filters, or as the grouping
    expect(resolveSpec({ table: "v4_trading_day", filters: [{ column: "grain_level", op: "eq", value: "network" }], rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills" } })).toMatchObject({ kind: "simple" });
    expect(resolveSpec({ table: "v4_trading_day", dimension: ["grain_level"], rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills" } })).toMatchObject({ kind: "simple" });
    // a table with no rollup rows is untouched
    expect(resolveSpec({ table: "order_lines", rawSpec: { table: "sales_category_day", aggregation: "SUM", column: "units" } })).toMatchObject({ kind: "simple" });
  });

  it("passes a two-stage rawSpec preAggregate through to the executable spec (average-of-the-stores)", () => {
    const spec = resolveSpec({
      table: "v4_trading_day",
      rawSpec: {
        table: "agg_trading_day",
        aggregation: "AVG",
        column: "net_sales_inr",
        filters: [{ column: "grain_level", op: "eq", value: "store" }],
        preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
      },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "agg_trading_day",
      aggregation: "AVG",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
    });
  });

  // 3-Sep: "category sales yesterday with an average row" planned the average as
  // AVG across per-category SUMs of `category_sales` — the METRIC name, since the
  // planner's semantic index never shows real columns — and the data service
  // 400'd with "unknown column 'category_sales' on table 'order_lines'".
  describe("rawSpec.column naming a dictionary metric (aggregate-of-aggregate)", () => {
    it("expands the metric to its own real column; the inner stage takes the metric's aggregation", () => {
      const spec = resolveSpec({
        table: "order_lines",
        rawSpec: {
          table: "sales_category_day",
          aggregation: "AVG",
          column: "category_sales",
          // planner said AVG here by mistake — per-category value must still BE the metric (SUM)
          preAggregate: { groupBy: ["category"], aggregation: "AVG" },
        },
      });
      expect(spec).toEqual({
        kind: "simple",
        table: "sales_category_day",
        aggregation: "AVG",
        column: "net_sales_inr",
        filters: undefined,
        preAggregate: { groupBy: ["category"], aggregation: "SUM" },
      });
    });

    it("carries the metric's standing filters and real table (v4 net_sales lives on agg_trading_day, store grain)", () => {
      const spec = resolveSpec({
        table: "v4_trading_day",
        rawSpec: {
          table: "agg_trading_day",
          aggregation: "MEDIAN",
          column: "net_sales",
          filters: [{ column: "store_id", op: "in", value: ["s1", "s2"] }],
          preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
        },
      });
      expect(spec).toMatchObject({
        kind: "simple",
        table: "agg_trading_day",
        column: "net_sales_inr",
        aggregation: "MEDIAN",
        filters: [
          { column: "grain_level", op: "eq", value: "store" },
          { column: "store_id", op: "in", value: ["s1", "s2"] },
        ],
        preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
      });
    });

    it('accepts the "table.metric" compound form the model sometimes echoes', () => {
      const spec = resolveSpec({
        table: "v4_trading_day",
        rawSpec: { table: "sales_category_day", aggregation: "SUM", column: "order_lines.category_sales" },
      });
      expect(spec).toMatchObject({ kind: "simple", table: "sales_category_day", column: "net_sales_inr", aggregation: "SUM" });
    });

    it("single-stage: only the column is substituted, the planner's aggregation stands", () => {
      const spec = resolveSpec({
        table: "order_lines",
        rawSpec: { table: "sales_category_day", aggregation: "MAX", column: "category_sales" },
      });
      expect(spec).toMatchObject({ kind: "simple", column: "net_sales_inr", aggregation: "MAX" });
      expect((spec as { preAggregate?: unknown }).preAggregate).toBeUndefined();
    });

    it("leaves a real column alone — including one that shares its name with a metric (v4_trading_day.bills)", () => {
      expect(
        resolveSpec({ table: "order_lines", rawSpec: { table: "sales_category_day", aggregation: "SUM", column: "units" } }),
      ).toMatchObject({ kind: "simple", column: "units" });
      expect(
        resolveSpec({ table: "v4_trading_day", rawSpec: { table: "agg_trading_day", aggregation: "AVG", column: "bills", filters: [{ column: "grain_level", op: "eq", value: "store" }] } }),
      ).toMatchObject({ kind: "simple", table: "agg_trading_day", column: "bills", aggregation: "AVG" });
    });

    it("a ratio metric has no single column — plan error telling the planner to call it as a metric", () => {
      const spec = resolveSpec({
        table: "v4_trading_day",
        rawSpec: {
          table: "agg_trading_day",
          aggregation: "AVG",
          column: "avg_bill_value",
          preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
        },
      });
      expect(spec).toMatchObject({ error: expect.stringContaining("ratio metric v4_trading_day.avg_bill_value") });
      expect((spec as { error: string }).error).toContain('"metric": "avg_bill_value"');
    });
  });

  // 9-Sep: "which active SKUs sold nothing at all in the last 30 days?" — the
  // planner's dimension:["sku_id"] call returned 113 rows of a 120-SKU
  // catalogue (a SKU with no sales has no row), nothing said so, and the
  // answer named 3 SKUs from an unrelated metric as the complete list. The
  // real answer was 7. includeZeros is the primitive that can express it.
  describe("includeZeros — entities with NO rows", () => {
    it("accepts one dimension that has a declared full population", () => {
      expect(
        resolveSpec({ table: "sales_sku_day", metric: "sku_units", dimension: ["sku_id"], includeZeros: true }),
      ).toMatchObject({ kind: "simple", table: "sales_sku_day", column: "units" });
    });

    it("needs exactly one dimension — a two-dimension roster is a cartesian spine, not an entity list", () => {
      for (const dimension of [[], ["sku_id", "store_id"]]) {
        expect(
          resolveSpec({ table: "sales_sku_day", metric: "sku_units", dimension, includeZeros: true }),
        ).toMatchObject({ error: expect.stringContaining("exactly one dimension") });
      }
    });

    it("rejects a dimension with no declared roster, naming the ones that have one", () => {
      const spec = resolveSpec({ table: "sales_sku_day", metric: "sku_units", dimension: ["date"], includeZeros: true });
      expect(spec).toMatchObject({ error: expect.stringContaining('not available for dimension "date"') });
      expect((spec as { error: string }).error).toContain("sku_id");
      expect((spec as { error: string }).error).toContain("store_id");
    });

    it("rejects a ratio metric — a completed roster would divide 0 by 0", () => {
      const spec = resolveSpec({
        table: "sales_sku_day",
        metric: "sku_avg_selling_price",
        dimension: ["sku_id"],
        includeZeros: true,
      });
      expect(spec).toMatchObject({ error: expect.stringContaining("only supported for a simple metric") });
    });

    it("rejects baselineWindow — an entity with no rows has no weekday-matched expectation", () => {
      expect(
        resolveSpec({
          table: "sales_sku_day",
          metric: "sku_units",
          dimension: ["sku_id"],
          includeZeros: true,
          baselineWindow: 7,
        }),
      ).toMatchObject({ error: expect.stringContaining("baselineWindow") });
    });

    it("rejects populationFilters without the flag — they would silently do nothing", () => {
      expect(
        resolveSpec({
          table: "sales_sku_day",
          metric: "sku_units",
          dimension: ["sku_id"],
          populationFilters: [{ column: "category", op: "eq", value: "Greeting Cards" }],
        }),
      ).toMatchObject({ error: expect.stringContaining("populationFilters only apply") });
    });
  });

  it("applies baselineWindow recursively into both sides of a ratio", () => {
    const spec = resolveSpec({ table: "v4_trading_day", metric: "avg_bill_value", baselineWindow: 7 });
    expect(spec).toMatchObject({
      kind: "ratio",
      numerator: { baselineWindow: 7 },
      denominator: { baselineWindow: 7 },
    });
  });
});

const ok = (call: MetricCall, over: Partial<MetricResult>): MetricResult => ({
  call,
  status: "ok",
  label: "test",
  ...over,
});

describe("findBreakdown", () => {
  it("returns the first ok dimensioned series with 3+ rows, coerced to table cells", () => {
    const call: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_name"] };
    const rows = [
      { store_name: "A", value: 1 },
      { store_name: "B", value: 2 },
      { store_name: "C", value: 3 },
    ];
    const hit = findBreakdown([ok(call, { series: rows })]);
    expect(hit?.dimension).toBe("store_name");
    expect(hit?.rows).toHaveLength(3);
  });

  it("ignores short, undimensioned, or failed results", () => {
    const dimCall: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_name"] };
    expect(findBreakdown([ok(dimCall, { series: [{ store_name: "A", value: 1 }] })])).toBeUndefined();
    expect(
      findBreakdown([ok({ table: "v4_trading_day", metric: "net_sales" }, { series: [{ v: 1 }, { v: 2 }, { v: 3 }] })]),
    ).toBeUndefined();
    expect(findBreakdown([{ ...ok(dimCall, {}), status: "error" }])).toBeUndefined();
  });
});

describe("executeMetricCalls — known-dimension filter auto-correction (24-Aug, board-01)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    storesModule.storeNameById.clear();
    storesModule.storeNameById.set("s9", "Yelahanka");
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("rewrites a wrong-column filter (store_name on a store_id-only table) to the real column, then executes", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 2130000 }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "v4_inventory_snapshot",
      metric: "frozen_capital",
      filters: [{ column: "store_name", op: "eq", value: "Yelahanka" }],
    };
    const [result] = await executeMetricCalls([call]);

    expect(result!.status).toBe("ok");
    expect(result!.value).toBe(2130000);
    // The data-service call must carry the CORRECTED filter (store_id, not
    // store_name) — this is the actual board-01 fix: the wrong column no
    // longer silently drops out and returns the network-wide total.
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.filters).toEqual([{ column: "store_id", op: "eq", value: "s9" }]);
  });

  it("rejects an unresolvable store_id value loudly, as a plan-level error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) })));
    const call: MetricCall = {
      table: "v4_trading_day",
      metric: "net_sales",
      filters: [{ column: "store_id", op: "eq", value: "nonexistent-store" }],
    };
    const [result] = await executeMetricCalls([call]);
    expect(result).toMatchObject({ status: "error", errorKind: "plan" });
    expect(result!.reason).toContain("nonexistent-store");
  });
});

describe("executeMetricCalls — one-hop join resolution (9-Sep: v4_inventory_snapshot phantom category column)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
  });

  it("resolves a dimension missing from the table to the table that REALLY has it (products/dim_sku), not a table that merely declared it by mistake", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 123 }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    // fact_order_line doesn't declare "category" — before the fix, findJoinPath's
    // FK scan wrongly matched v4_inventory_snapshot (which declared a "category"
    // column its real Parquet doesn't have, ahead of `products` in scan order),
    // and the data service 400'd with "join: column(s) ['category'] not on table
    // 'inventory_snapshot'". It must resolve to products' real table (dim_sku).
    const call: MetricCall = { table: "fact_order_line", metric: "online_net_sales", dimension: ["category"] };
    const [result] = await executeMetricCalls([call]);

    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.join).toEqual({ table: "dim_sku", on: "sku_id", select: ["category"] });
  });
});

describe("gatheredDataBlock", () => {
  it("renders ok values, NOT_COMPUTABLE reasons, and failures distinctly", () => {
    const call: MetricCall = { table: "v4_trading_day", metric: "net_sales" };
    const block = gatheredDataBlock([
      ok(call, { value: 1726960, label: "v4_trading_day.net_sales (last 7d)" }),
      { call, status: "NOT_COMPUTABLE", reason: "no data source", label: "order_lines.attach_rate" },
      { call, status: "error", reason: "data service unreachable", label: "v4_trading_day.mtd_sales" },
    ]);
    expect(block).toContain("v4_trading_day.net_sales (last 7d): 1726960");
    expect(block).toContain("NOT COMPUTABLE — no data source");
    expect(block).toContain("FAILED — data service unreachable");
  });

  it("is undefined with no results", () => {
    expect(gatheredDataBlock([])).toBeUndefined();
  });

  it("an over-cap entity breakdown shows its LARGEST rows, not the first ones by name (2-Oct g11)", () => {
    const call: MetricCall = { table: "product_facts", metric: "launch_units_30d", dimension: ["product_title"] };
    const series = Array.from({ length: 300 }, (_, i) => ({ product_title: `A product ${String(i).padStart(3, "0")}`, value: i === 299 ? 5000 : 1 }));
    const block = gatheredDataBlock([ok(call, { series, label: "product_facts.launch_units_30d" })])!;
    expect(block).toContain("A product 299");
    expect(block).toContain("the 120 largest values are shown");
    // a time series keeps its order
    const days = Array.from({ length: 300 }, (_, i) => ({ date: `d${String(i).padStart(3, "0")}`, value: i === 299 ? 5000 : 1 }));
    const block2 = gatheredDataBlock([ok({ table: "v4_trading_day", metric: "net_sales", dimension: ["date"] }, { series: days, label: "x" })])!;
    expect(block2).toContain("d000");
    expect(block2).not.toContain("d299");
  });

  it("adds the ad-hoc-formula disclosure only when a raw call is present", () => {
    const dict: MetricCall = { table: "v4_trading_day", metric: "net_sales" };
    const raw: MetricCall = {
      table: "v4_trading_day",
      rawSpec: {
        table: "agg_trading_day",
        aggregation: "AVG",
        column: "net_sales_inr",
        preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
      },
    };
    const withRaw = gatheredDataBlock([
      ok(dict, { value: 11700000, label: "v4_trading_day.net_sales" }),
      ok(raw, { value: 975000, label: "raw:AVG(per-store_id SUM of agg_trading_day.net_sales_inr)" }),
    ]);
    expect(withRaw).toContain("AD-HOC FORMULAS");
    expect(withRaw).toContain("SAY how each was calculated");
    const dictOnly = gatheredDataBlock([ok(dict, { value: 11700000, label: "v4_trading_day.net_sales" })]);
    expect(dictOnly).not.toContain("AD-HOC FORMULAS");
  });
});

/**
 * The live case, 8-Sep: COUNT_DISTINCT(sku_id) by character_ip returned six
 * groups totalling 68 of a 120-SKU catalog and disclosed nothing about the 52
 * SKUs with no character_ip. A share off that total reads 19% where the truth
 * is 11%.
 */
describe("nullDropped — a breakdown says what it left out", () => {
  // A call that resolves cleanly, so the fetch actually happens; the meta
  // below is the live character_ip case's real numbers.
  const call: MetricCall = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] };
  const series = [
    { character_ip: "Disney", value: 13 },
    { character_ip: "Marvel", value: 13 },
    { character_ip: "Snoopy", value: 13 },
    { character_ip: "Hello Kitty", value: 11 },
    { character_ip: "Studio Ghibli", value: 10 },
    { character_ip: "Doraemon", value: 8 },
  ];

  it("reads meta.nullDropped off the executor response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          series,
          meta: { dimension: ["character_ip"], nullDropped: { rows: 56, value: 52, byDimension: { character_ip: 56 } } },
        }),
      })),
    );
    const [result] = await executeMetricCalls([call]);
    expect(result!.nullDropped).toEqual({ rows: 56, value: 52, byDimension: { character_ip: 56 } });
  });

  it("puts the excluded rows in the gathered block, with the full-total rule", () => {
    const block = gatheredDataBlock([
      ok(call, { series, label: "products.sku_count by character_ip", nullDropped: { rows: 56, value: 52, byDimension: { character_ip: 56 } } }),
    ]);
    expect(block).toContain("NOT IN THE BREAKDOWN ABOVE: 52 more with no character_ip on record");
    expect(block).toContain("56 rows excluded");
    expect(block).toContain("never against the shown groups' sum");
  });

  it("says nothing at all when nothing was dropped", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", series, meta: { dimension: ["character_ip"] } }) })),
    );
    const [result] = await executeMetricCalls([call]);
    expect(result!.nullDropped).toBeUndefined();
    const block = gatheredDataBlock([result!]);
    expect(block).not.toContain("NOT IN THE BREAKDOWN");
    expect(block).not.toContain("excluded");
  });

  it("falls back to the row count when a two-stage metric has no value for the dropped rows", () => {
    const block = gatheredDataBlock([
      ok(call, { series, label: "l", nullDropped: { rows: 56, value: null, byDimension: { character_ip: 56 } } }),
    ]);
    expect(block).toContain("NOT IN THE BREAKDOWN ABOVE: 56 rows with no character_ip on record, excluded");
  });
});

describe("normalizeDateRange — the dateRange grammar (3-Sep, same-day-last-week baseline)", () => {
  it("passes the plain forms through and treats null/empty as no window", () => {
    expect(normalizeDateRange(undefined)).toEqual({ dateRange: undefined });
    expect(normalizeDateRange(null)).toEqual({ dateRange: undefined });
    expect(normalizeDateRange({})).toEqual({ dateRange: undefined });
    expect(normalizeDateRange({ lastNDays: 7 })).toEqual({ dateRange: { lastNDays: 7 } });
    expect(normalizeDateRange({ mtd: true })).toEqual({ dateRange: { mtd: true } });
    expect(normalizeDateRange({ start: "2026-08-01", end: "2026-08-08" })).toEqual({
      dateRange: { start: "2026-08-01", end: "2026-08-08" },
    });
  });

  it("accepts offsetDays on a lastNDays window (the same day last week) and on an explicit window", () => {
    expect(normalizeDateRange({ lastNDays: 1, offsetDays: 7 })).toEqual({ dateRange: { lastNDays: 1, offsetDays: 7 } });
    expect(normalizeDateRange({ start: "2026-08-08", end: "2026-08-08", offsetDays: 7 })).toEqual({
      dateRange: { start: "2026-08-08", end: "2026-08-08", offsetDays: 7 },
    });
    // RCA's offsetPeriods still parses, and the two add up.
    expect(normalizeDateRange({ lastNDays: 7, offsetPeriods: 1, offsetDays: 2 })).toEqual({
      dateRange: { lastNDays: 7, offsetPeriods: 1, offsetDays: 2 },
    });
    expect(shiftDaysOf({ lastNDays: 7, offsetPeriods: 1, offsetDays: 2 })).toBe(9);
    expect(shiftDaysOf({ lastNDays: 1, offsetDays: 7 })).toBe(7);
  });

  it("coerces numeric strings and drops zero offsets", () => {
    expect(normalizeDateRange({ lastNDays: "1", offsetDays: "7" })).toEqual({ dateRange: { lastNDays: 1, offsetDays: 7 } });
    expect(normalizeDateRange({ lastNDays: 7, offsetPeriods: 0, offsetDays: 0 })).toEqual({ dateRange: { lastNDays: 7 } });
  });

  it("rejects shapes the grammar cannot express, as a plan error", () => {
    const bad: unknown[] = [
      "yesterday",
      { sameDayLastWeek: true },
      { lastNDays: 0 },
      { lastNDays: 1.5 },
      { offsetDays: 7 },
      { lastNDays: 1, offsetDays: -1 },
      { offsetPeriods: 1, start: "2026-08-01" },
      { mtd: true, offsetDays: 7 },
      { mtd: true, lastNDays: 1 },
      { lastNDays: 1, start: "2026-08-01" },
      { start: "08/01/2026" },
      { start: "2026-08-09", end: "2026-08-08" },
      { lastMonth: true },
    ];
    for (const dr of bad) {
      expect(normalizeDateRange(dr), JSON.stringify(dr)).toHaveProperty("error");
    }
  });

  // calendarMonths — "last month" against the DATA EDGE, not the wall clock.
  // The planner must be able to emit it, so the normaliser has to accept it
  // (10-Sep: the planner reached for {start: "2026-08-01", end: "2026-08-31"}
  // for "last month" and the answer narrated a week of August as a month).
  it("accepts calendarMonths and offsetMonths", () => {
    expect(normalizeDateRange({ calendarMonths: 1 })).toEqual({ dateRange: { calendarMonths: 1 } });
    expect(normalizeDateRange({ calendarMonths: 3, offsetMonths: 3 })).toEqual({
      dateRange: { calendarMonths: 3, offsetMonths: 3 },
    });
    // Numeric strings and integral floats coerce, as they do for lastNDays.
    expect(normalizeDateRange({ calendarMonths: "2", offsetMonths: 1.0 })).toEqual({
      dateRange: { calendarMonths: 2, offsetMonths: 1 },
    });
    // A zero offset is dropped, same as offsetDays/offsetPeriods.
    expect(normalizeDateRange({ calendarMonths: 1, offsetMonths: 0 })).toEqual({
      dateRange: { calendarMonths: 1 },
    });
    // It shifts in MONTHS, so nothing may read it as a day offset.
    expect(shiftDaysOf({ calendarMonths: 3, offsetMonths: 2 })).toBe(0);
  });

  it("rejects calendarMonths shapes the grammar cannot express", () => {
    const bad: unknown[] = [
      { calendarMonths: 0 },
      { calendarMonths: -1 },
      { calendarMonths: 1.5 },
      { offsetMonths: 1 },
      { calendarMonths: 1, offsetMonths: -1 },
      // Not mixable with a day-grain window …
      { calendarMonths: 1, lastNDays: 30 },
      { calendarMonths: 1, start: "2026-07-01" },
      { calendarMonths: 1, end: "2026-07-31" },
      // … nor with mtd, the CURRENT partial month it exists to exclude …
      { calendarMonths: 1, mtd: true },
      // … and it shifts with offsetMonths, never the day offsets.
      { calendarMonths: 1, offsetDays: 30 },
      { calendarMonths: 1, offsetPeriods: 1 },
    ];
    for (const dr of bad) {
      expect(normalizeDateRange(dr), JSON.stringify(dr)).toHaveProperty("error");
    }
  });
});

describe("snapshot tables — never summed across snapshot dates (15-Sep, 2026-09-15-threeway)", () => {
  // The exact call shapes from the eval: the planner set rawSpec.latestOnly,
  // resolveSpec rebuilt the spec without it, and the data service summed all
  // 540 snapshots — ₹76.44 Cr of dead stock, 694,727 units of one SKU.
  const pulse02: MetricCall = {
    table: "v4_inventory_snapshot",
    rawSpec: {
      table: "inventory_snapshot",
      aggregation: "SUM",
      column: "stock_value_inr",
      latestOnly: true,
      filters: [{ column: "days_since_last_sale", op: "gt", value: 90 }],
    },
    dimension: ["sku_id"],
  };
  const board03: MetricCall = {
    table: "v4_inventory_snapshot",
    rawSpec: { table: "inventory_snapshot", aggregation: "SUM", column: "qty_on_hand", latestOnly: true },
    filters: [
      { column: "store_id", op: "eq", value: "s6" },
      { column: "sku_id", op: "eq", value: "sku-candles-11" },
    ],
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("resolveSpec keeps rawSpec.latestOnly on the executable spec", () => {
    for (const call of [pulse02, board03]) {
      expect(resolveSpec(call)).toMatchObject({ kind: "simple", table: "inventory_snapshot", latestOnly: true });
    }
    expect(resolveSpec(pulse02)).toMatchObject({
      filters: [{ column: "days_since_last_sale", op: "gt", value: 90 }],
    });
  });

  it("does not invent latestOnly on a rawSpec that did not ask for it", () => {
    const spec = resolveSpec({ ...board03, rawSpec: { ...board03.rawSpec!, latestOnly: undefined } });
    expect(spec).not.toHaveProperty("latestOnly");
  });

  it("honours latestOnly placed on the call instead of inside rawSpec", () => {
    const { latestOnly: _, ...bare } = board03.rawSpec!;
    expect(resolveSpec({ ...board03, rawSpec: bare, latestOnly: true })).toMatchObject({ latestOnly: true });
  });

  it("carries a named metric's own latestOnly through a rawSpec that wraps it", () => {
    // Borrow a real simple metric and give it snapshot semantics for the test.
    const t = SEMANTIC_LAYER.tables["sales_sku_day"]!;
    const m = t.metrics.find((x) => x.name === "sku_units")!;
    const original = m.spec;
    m.spec = { ...(original as Extract<typeof original, { kind: "simple" }>), latestOnly: true };
    try {
      const spec = resolveSpec({
        table: "sales_sku_day",
        rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "sku_units" },
      });
      expect(spec).toMatchObject({ kind: "simple", column: "units", latestOnly: true });
    } finally {
      m.spec = original;
    }
  });

  it("keeps latestOnly when rawSpec.column names a dictionary metric", () => {
    const spec = resolveSpec({
      table: "sales_sku_day",
      rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "sku_units", latestOnly: true },
    });
    expect(spec).toMatchObject({ kind: "simple", column: "units", latestOnly: true });
  });

  it("sends latestOnly to the data service and labels the latest-snapshot default with its day", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [{ sku_id: "sku-bottles-tumblers-02", value: 748_000 }],
        meta: {
          dimension: ["sku_id"],
          dateRange: null,
          window: { start: "2026-08-08", end: "2026-08-08" },
          latestSnapshot: true,
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const [result] = await executeMetricCalls([pulse02]);
    expect(result!.status).toBe("ok");
    const metricCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/data/metric"))!;
    const body = JSON.parse((metricCall[1] as RequestInit).body as string);
    expect(body.spec).toMatchObject({ table: "inventory_snapshot", column: "stock_value_inr", latestOnly: true });
    // No window invented client-side: the default is the data service's.
    expect(body.dateRange).toBeNull();
    expect(result!.window).toEqual({ start: "2026-08-08", end: "2026-08-08" });
    expect(result!.label).toBe("raw:SUM(inventory_snapshot.stock_value_inr) by sku_id (latest snapshot, 2026-08-08)");
  });

  it("labels a windowed snapshot read as the latest snapshot IN the window, not a window total", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        value: 237_018_281,
        meta: {
          dimension: [],
          dateRange: { lastNDays: 7 },
          window: { start: "2026-08-02", end: "2026-08-08" },
          latestSnapshot: true,
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "v4_inventory_snapshot",
      rawSpec: { table: "inventory_snapshot", aggregation: "SUM", column: "stock_value_inr" },
      dateRange: { lastNDays: 7 },
    };
    const [result] = await executeMetricCalls([call]);
    const metricCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/data/metric"))!;
    // The window goes over the wire untouched — the one-snapshot rule is the data service's.
    expect(JSON.parse((metricCall[1] as RequestInit).body as string).dateRange).toEqual({ lastNDays: 7 });
    expect(result!.label).toBe("raw:SUM(inventory_snapshot.stock_value_inr) (latest snapshot in last 7d)");
  });

  it("the semantic layer marks the inventory snapshot, and only it", () => {
    const snapshots = Object.values(SEMANTIC_LAYER.tables)
      .filter((t) => t.snapshot)
      .map((t) => t.name);
    expect(snapshots).toEqual(["v4_inventory_snapshot"]);
  });
});

describe("describeDateRange — the executor's window label", () => {
  it("keeps the short forms for unshifted windows", () => {
    expect(describeDateRange({ lastNDays: 7 })).toBe("last 7d");
    expect(describeDateRange({ lastNDays: 1 }, { start: "2026-09-01", end: "2026-09-01" })).toBe("last 1d");
    expect(describeDateRange({ mtd: true })).toBe("MTD");
    expect(describeDateRange({ start: "2026-08-01", end: "2026-08-08" })).toBe("2026-08-01 → 2026-08-08");
    expect(describeDateRange(undefined)).toBe("");
  });

  it("names the same day last week, with the resolved date once the data service echoed it", () => {
    expect(describeDateRange({ lastNDays: 1, offsetDays: 7 })).toBe("same day last week");
    expect(describeDateRange({ lastNDays: 1, offsetDays: 7 }, { start: "2026-08-25", end: "2026-08-25" })).toBe(
      "same day last week, 2026-08-25",
    );
  });

  it("names any other shift in days, with the resolved window", () => {
    expect(describeDateRange({ lastNDays: 7, offsetDays: 7 })).toBe("last 7d shifted 7 days earlier");
    expect(describeDateRange({ lastNDays: 7, offsetPeriods: 1 }, { start: "2026-08-19", end: "2026-08-25" })).toBe(
      "2026-08-19 → 2026-08-25, 7 days earlier",
    );
    expect(describeDateRange({ start: "2026-08-08", end: "2026-08-08", offsetDays: 7 }, { start: "2026-08-01", end: "2026-08-01" })).toBe(
      "2026-08-01, 7 days earlier than 2026-08-08",
    );
    expect(describeDateRange({ lastNDays: 1, offsetDays: 14 })).toBe("latest day shifted 14 days earlier");
  });

  // A calendar window is only useful to the answer if it NAMES the months —
  // "last month" is the phrasing that got July answered as August.
  it("leads with the resolved months for a calendarMonths window", () => {
    expect(describeDateRange({ calendarMonths: 1 })).toBe("the last complete calendar month");
    expect(describeDateRange({ calendarMonths: 1 }, { start: "2026-07-01", end: "2026-07-31" })).toBe(
      "2026-07-01 → 2026-07-31 (the last complete calendar month)",
    );
    expect(describeDateRange({ calendarMonths: 3 }, { start: "2026-05-01", end: "2026-07-31" })).toBe(
      "2026-05-01 → 2026-07-31 (3 complete calendar months)",
    );
    expect(describeDateRange({ calendarMonths: 1, offsetMonths: 1 }, { start: "2026-06-01", end: "2026-06-30" })).toBe(
      "2026-06-01 → 2026-06-30 (the last complete calendar month, 1 month earlier)",
    );
  });
});

describe("executeMetricCalls — offsetDays end to end (plan → data service → label)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("sends the shifted dateRange as-is and labels the result with the echoed window", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [{ sku_id: "K1", value: 1200 }],
        meta: { dimension: ["sku_id"], dateRange: { lastNDays: 1, offsetDays: 7 }, window: { start: "2026-08-25", end: "2026-08-25" } },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "v4_trading_day",
      metric: "net_sales",
      dimension: ["store_id"],
      dateRange: { lastNDays: 1, offsetDays: 7 },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    // No client-side date math: the relative form goes to the data service untouched.
    expect(body.dateRange).toEqual({ lastNDays: 1, offsetDays: 7 });
    expect(result!.window).toEqual({ start: "2026-08-25", end: "2026-08-25" });
    expect(result!.label).toBe("v4_trading_day.net_sales by store_id (same day last week, 2026-08-25)");
    expect(gatheredDataBlock([result!])).toContain("(same day last week, 2026-08-25):");
  });

  it("sends calendarMonths untouched and names the resolved months on the label", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        value: 8_450_000,
        meta: {
          dimension: [],
          dateRange: { calendarMonths: 1 },
          window: { start: "2026-07-01", end: "2026-07-31" },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = { table: "v4_trading_day", metric: "net_sales", dateRange: { calendarMonths: 1 } };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    // The month arithmetic belongs to the data service, anchored on the data
    // edge — the relative form goes over the wire untouched.
    expect(JSON.parse((init as RequestInit).body as string).dateRange).toEqual({ calendarMonths: 1 });
    expect(result!.label).toBe(
      "v4_trading_day.net_sales (2026-07-01 → 2026-07-31 (the last complete calendar month))",
    );
  });

  it("marks a window that overruns the data edge as PARTIAL on the label", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        value: 2_100_000,
        meta: {
          dimension: [],
          dateRange: { start: "2026-08-01", end: "2026-08-31" },
          window: { start: "2026-08-01", end: "2026-08-31", truncatedToLatest: true, latest: "2026-08-08" },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "v4_trading_day",
      metric: "net_sales",
      dateRange: { start: "2026-08-01", end: "2026-08-31" },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.window).toMatchObject({ truncatedToLatest: true, latest: "2026-08-08" });
    // The answer prompt reads this line — it must not be able to narrate eight
    // days of August as a whole month.
    expect(result!.label).toContain("PARTIAL: data only runs to 2026-08-08");
    expect(gatheredDataBlock([result!])).toContain("up to 2026-08-08");
  });

  it("rejects a dateRange outside the grammar as a plan error before calling the data service", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const call = { table: "v4_trading_day", metric: "net_sales", dateRange: { sameDayLastWeek: true } } as unknown as MetricCall;
    const [result] = await executeMetricCalls([call]);
    expect(result).toMatchObject({ status: "error", errorKind: "plan" });
    expect(result!.reason).toContain("sameDayLastWeek");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends includeZeros/populationFilters and surfaces meta.population on the result", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [
          { sku_id: "sku-cards-01", value: 0, _noRows: true },
          { sku_id: "sku-cards-02", value: 12486, _noRows: false },
        ],
        meta: {
          dimension: ["sku_id"],
          window: { start: "2026-07-10", end: "2026-08-08" },
          population: {
            dimension: "sku_id",
            table: "dim_sku",
            column: "sku_id",
            filters: [{ column: "is_current", op: "eq", value: true }],
            total: 120,
            withData: 113,
            withNoRows: 7,
          },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "sales_sku_day",
      metric: "sku_units",
      dimension: ["sku_id"],
      includeZeros: true,
      populationFilters: [{ column: "category", op: "eq", value: "Greeting Cards" }],
      dateRange: { lastNDays: 30 },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.includeZeros).toBe(true);
    expect(body.populationFilters).toEqual([{ column: "category", op: "eq", value: "Greeting Cards" }]);
    expect(result!.population).toEqual({
      dimension: "sku_id",
      table: "dim_sku",
      column: "sku_id",
      total: 120,
      withData: 113,
      withNoRows: 7,
    });
    expect(result!.label).toContain("by sku_id (EVERY one, zero-filled)");

    // The half of the fix that isn't SQL: the prompt block has to STATE the
    // denominator, or the answer can still read a subset as the whole.
    const block = gatheredDataBlock([result!])!;
    expect(block).toContain("COMPLETE POPULATION: all 120 sku_id values from dim_sku");
    expect(block).toContain("113 had rows in this window, 7 had NONE");
    expect(block).toContain('"_noRows":true');
  });

  it("never omits a _noRows row when the roster is larger than the prompt's row cap", async () => {
    // Plain slicing would drop entities-with-nothing — the exact failure the
    // call exists to prevent. The rows that get cut are the ones that HAD data.
    const series = Array.from({ length: 200 }, (_, i) => ({
      sku_id: `sku-${String(i).padStart(3, "0")}`,
      value: i % 40 === 39 ? 0 : i + 1,
      _noRows: i % 40 === 39,
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          status: "ok",
          series,
          meta: {
            dimension: ["sku_id"],
            population: { dimension: "sku_id", table: "dim_sku", column: "sku_id", total: 200, withData: 195, withNoRows: 5 },
          },
        }),
      })),
    );
    const [result] = await executeMetricCalls([
      { table: "sales_sku_day", metric: "sku_units", dimension: ["sku_id"], includeZeros: true },
    ]);
    const block = gatheredDataBlock([result!])!;
    for (const row of series.filter((r) => r._noRows)) {
      expect(block, row.sku_id).toContain(`"${row.sku_id}"`);
    }
    expect(block.match(/"_noRows":true/g)).toHaveLength(5);
  });
});

// 9-Sep: "the cumulative running total of online net sales, day by day" and
// "the 7-day moving average of daily sales" both returned only the PER-DAY
// series. Both are transforms over the series the executor already returns —
// so they live here, not in the SQL compiler. The rolling one is the half
// that is NOT purely local: its first displayed day needs history from before
// the window.
describe("ordered-series transforms — cumulative and rollingWindow", () => {
  it("running-sums the series and keeps each row's own figure as period_value", () => {
    expect(cumulativeSeries([{ date: "d1", value: 10 }, { date: "d2", value: 5 }, { date: "d3", value: 2 }])).toEqual([
      { date: "d1", period_value: 10, value: 10 },
      { date: "d2", period_value: 5, value: 15 },
      { date: "d3", period_value: 2, value: 17 },
    ]);
  });

  it("carries the running total flat across a day with no data, rather than breaking the series", () => {
    expect(cumulativeSeries([{ date: "d1", value: 10 }, { date: "d2", value: null }, { date: "d3", value: 4 }])).toEqual([
      { date: "d1", period_value: 10, value: 10 },
      { date: "d2", period_value: null, value: 10 },
      { date: "d3", period_value: 4, value: 14 },
    ]);
  });

  it("averages each trailing window, over the values PRESENT in it", () => {
    const out = rollingAverageSeries([{ v: 1, value: 3 }, { v: 2, value: 6 }, { v: 3, value: 9 }, { v: 4, value: 12 }], 3);
    // Rows 1-2 have a short window here on purpose — the widening rows exist
    // exactly so those never survive the trim into an answer.
    expect(out.map((r) => r["value"])).toEqual([3, 4.5, 6, 9]);
    expect(out.map((r) => r["period_value"])).toEqual([3, 6, 9, 12]);
  });

  it("fetches N-1 extra days, then trims back to the window that was asked for", async () => {
    // 5 days asked for, a 3-day average → 7 days fetched, 2 trimmed off.
    const days = ["2026-08-02", "2026-08-03", "2026-08-04", "2026-08-05", "2026-08-06", "2026-08-07", "2026-08-08"];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: days.map((d, i) => ({ date: d, value: (i + 1) * 10 })),
        meta: { window: { start: "2026-08-02", end: "2026-08-08" } },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const [result] = await executeMetricCalls([
      { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 5 }, rollingWindow: 3 },
    ]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.dateRange).toEqual({ lastNDays: 7 });
    expect(result!.status).toBe("ok");
    // Only the 5 asked-for days survive, each with a FULL 3-day window behind it.
    expect(result!.series).toEqual([
      { date: "2026-08-04", period_value: 30, value: 20 },
      { date: "2026-08-05", period_value: 40, value: 30 },
      { date: "2026-08-06", period_value: 50, value: 40 },
      { date: "2026-08-07", period_value: 60, value: 50 },
      { date: "2026-08-08", period_value: 70, value: 60 },
    ]);
    // The window reported is the one asked for, not the widened fetch.
    expect(result!.window).toEqual({ start: "2026-08-04", end: "2026-08-08" });
    expect(result!.label).toContain("3-day moving average");
  });

  it("converts offsetPeriods to the equivalent day shift before widening, so the shift does not move", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", series: [], meta: { window: { start: "2026-07-20", end: "2026-07-26" } } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await executeMetricCalls([
      { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 7, offsetPeriods: 1 }, rollingWindow: 3 },
    ]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    // offsetPeriods:1 on a 7-day window is 7 days back — widening lastNDays to
    // 9 would silently have made it 9.
    expect(body.dateRange).toEqual({ lastNDays: 9, offsetDays: 7 });
  });

  it("rejects the shapes the transforms cannot honour as plan errors, before the data service", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const base = { table: "v4_trading_day", metric: "net_sales" } as const;
    const cases: [MetricCall, string][] = [
      [{ ...base, dimension: ["date"], dateRange: { lastNDays: 5 }, cumulative: true, rollingWindow: 3 }, "cannot be combined"],
      [{ ...base, dateRange: { lastNDays: 5 }, cumulative: true }, "exactly one dimension"],
      [{ ...base, dimension: ["date", "store_id"], dateRange: { lastNDays: 5 }, rollingWindow: 3 }, "exactly one dimension"],
      [{ ...base, dimension: ["date"], dateRange: { lastNDays: 5 }, rollingWindow: 1 }, "integer >= 2"],
      [{ ...base, dimension: ["store_id"], dateRange: { lastNDays: 5 }, rollingWindow: 3 }, "day-grain date column"],
      [{ ...base, dimension: ["date"], dateRange: { mtd: true }, rollingWindow: 3 }, "lastNDays or an explicit start"],
    ];
    for (const [call, expected] of cases) {
      const [result] = await executeMetricCalls([call]);
      expect(result, expected).toMatchObject({ status: "error", errorKind: "plan" });
      expect(result!.reason).toContain(expected);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a scalar (undimensioned) result alone — there is no series to run a total over", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 42 }) })));
    const [result] = await executeMetricCalls([
      { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 5 }, cumulative: true },
    ]);
    expect(result).toMatchObject({ status: "ok", value: 42, series: undefined });
  });
});

// 9-Sep: "total sales of the top 5 SKUs by units sold" — a rank, not a
// threshold. Distinct from a plain dimensioned call, which returns every
// entity for the answer model to sort (fine for 11 stores, not for 120 SKUs).
describe("preAggregate.topK", () => {
  const topK = { column: "ordered_quantity", aggregation: "SUM", direction: "desc" as const, k: 5 };

  it("passes the rank through to the executable spec untouched", () => {
    const spec = resolveSpec({
      table: "fact_order_line",
      rawSpec: {
        table: "fact_order_line",
        aggregation: "SUM",
        column: "net_sales_inr",
        preAggregate: { groupBy: ["sku_id"], topK },
      },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "fact_order_line",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["sku_id"], topK },
    });
  });

  it("keeps the rank when rawSpec.column named a dictionary metric — dropping it would answer for ALL entities", () => {
    const raw = resolveRawSpecMetricName("v4_trading_day", {
      table: "agg_trading_day",
      aggregation: "SUM",
      column: "net_sales",
      preAggregate: { groupBy: ["store_id"], topK: { ...topK, column: "units" } },
    });
    expect(raw).toMatchObject({
      table: "agg_trading_day",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["store_id"], topK: { column: "units", k: 5 } },
    });
    // The two-stage `aggregation` must NOT be reintroduced: with a topK it is
    // unused, and setting it would turn the total into an average.
    expect((raw as { preAggregate?: { aggregation?: string } }).preAggregate?.aggregation).toBeUndefined();
  });

  // 9-Sep regression. "What was the total sales of the top 5 SKUs by units
  // sold, last 30 days?" plans BOTH names from the dictionary — the semantic
  // index lists metrics, never columns — so the outer column and the RANKING
  // column are both metric names. The outer one was resolved and the ranking
  // one was not, so the data service 400'd with "preAggregate.topK column
  // 'sku_units' not on table 'sales_sku_day'", and the bounded re-plan's fix
  // (drop topK) failed again with "unknown preAggregate aggregation None".
  it("resolves a topK ranking column that ALSO names a dictionary metric", () => {
    const raw = resolveRawSpecMetricName("sales_sku_day", {
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "sku_net_sales",
      preAggregate: {
        groupBy: ["sku_id"],
        topK: { column: "sku_units", aggregation: "SUM", direction: "desc", k: 5 },
      },
    });
    expect(raw).toMatchObject({
      table: "sales_sku_day",
      column: "net_sales_inr",
      // Both names expanded to the metrics' own real columns, and the rank —
      // direction and k — intact.
      preAggregate: {
        groupBy: ["sku_id"],
        topK: { column: "units", aggregation: "SUM", direction: "desc", k: 5 },
      },
    });
    expect((raw as { preAggregate?: { aggregation?: string } }).preAggregate?.aggregation).toBeUndefined();
  });

  // The two names are independent: a rawSpec may name a real column outside
  // and a metric inside, so the ranking resolution cannot sit behind the
  // outer one's "not a metric, pass through untouched" early return.
  it("resolves the ranking column even when the OUTER column is already a real column", () => {
    const raw = resolveRawSpecMetricName("sales_sku_day", {
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: {
        groupBy: ["sku_id"],
        topK: { column: "sku_units", aggregation: "SUM", direction: "desc", k: 3 },
      },
    });
    expect(raw).toMatchObject({
      column: "net_sales_inr",
      preAggregate: { groupBy: ["sku_id"], topK: { column: "units", k: 3 } },
    });
  });

  it("reaches the executable spec resolved, so the data service sees only real columns", () => {
    const spec = resolveSpec({
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "sku_net_sales",
        preAggregate: {
          groupBy: ["sku_id"],
          topK: { column: "sku_units", aggregation: "SUM", direction: "desc", k: 5 },
        },
      },
      dateRange: { lastNDays: 30 },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["sku_id"], topK: { column: "units", aggregation: "SUM", k: 5 } },
    });
  });

  // The ranking metric's own aggregation wins over the planner's guess: the
  // planner named the metric because it means "that metric per group", so a
  // COUNT guess against a SUM metric would rank by something the label does
  // not describe.
  it("takes the ranking metric's OWN aggregation, not the planner's guess", () => {
    const raw = resolveRawSpecMetricName("sales_sku_day", {
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: {
        groupBy: ["sku_id"],
        topK: { column: "sku_units", aggregation: "COUNT", direction: "desc", k: 5 },
      },
    });
    expect(raw).toMatchObject({ preAggregate: { topK: { column: "units", aggregation: "SUM" } } });
  });

  it("returns a PLAN error when the ranking column names a ratio metric, rather than a bare 400", () => {
    const raw = resolveRawSpecMetricName("sales_sku_day", {
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: {
        groupBy: ["sku_id"],
        topK: { column: "sku_discount_rate_pct", aggregation: "SUM", direction: "desc", k: 5 },
      },
    });
    expect(raw).toHaveProperty("error");
    expect((raw as { error: string }).error).toContain("sku_discount_rate_pct");
    expect((raw as { error: string }).error).toContain("real columns");
  });

  it("leaves a ranking column that is a real column alone", () => {
    const raw = resolveRawSpecMetricName("sales_sku_day", {
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["sku_id"], topK: { ...topK, column: "units" } },
    });
    expect(raw).toMatchObject({ preAggregate: { topK: { column: "units", aggregation: "SUM" } } });
  });

  it("labels the rank in words, so the ad-hoc-formula disclosure can name it", () => {
    const label = gatheredDataBlock([
      {
        call: {
          table: "fact_order_line",
          rawSpec: {
            table: "fact_order_line",
            aggregation: "SUM",
            column: "net_sales_inr",
            preAggregate: { groupBy: ["sku_id"], topK },
          },
          dateRange: { lastNDays: 30 },
        },
        status: "ok",
        value: 3490003,
        label: "",
      } as MetricResult,
    ]);
    expect(label).toContain("AD-HOC FORMULAS");
  });
});

// 9-Sep. Every reference block in the planner's prompt NAMES tables
// semantically, so a dictionary-miss rawSpec reaches for the name it was
// shown — "products", not "dim_sku" — and the data service, whose allowlist
// is the real universe, 400'd with "unknown table 'products'". Three
// catalogue questions in a row answered "I cannot compute this".
describe("rawSpec.table naming a SEMANTIC table", () => {
  it("rewrites it to the real table behind it", () => {
    expect(
      resolveSpec({
        table: "products",
        rawSpec: { table: "products", aggregation: "COUNT_DISTINCT", column: "sku_id" },
      }),
    ).toMatchObject({ kind: "simple", table: "dim_sku", aggregation: "COUNT_DISTINCT", column: "sku_id" });
  });

  it("leaves a table whose semantic key IS its real name alone", () => {
    expect(
      resolveSpec({
        table: "sales_sku_day",
        rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "net_sales_inr" },
      }),
    ).toMatchObject({ table: "sales_sku_day", column: "net_sales_inr" });
  });

  it("resolves the table BEFORE the column, so a metric name on a renamed table still expands", () => {
    // net_sales is a v4_trading_day metric over the real agg_trading_day.
    // With the table left semantic, findMetricNamedBy's spec.table match
    // fails and the column stays a metric name the executor has never heard of.
    expect(
      resolveSpec({
        table: "v4_trading_day",
        rawSpec: {
          table: "v4_trading_day",
          aggregation: "AVG",
          column: "net_sales",
          preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
        },
      }),
    ).toMatchObject({ table: "agg_trading_day", column: "net_sales_inr" });
  });

  it("passes an undeclared table through to the executor's honest 400", () => {
    expect(
      resolveSpec({
        table: "sales_sku_day",
        rawSpec: { table: "not_a_table", aggregation: "SUM", column: "x" },
      }),
    ).toMatchObject({ table: "not_a_table" });
  });
});

// 9-Sep: "total discount on orders above ₹2000" — a condition on a per-GROUP
// total, not a raw row. Same survivor-then-aggregate shape as topK, with a
// threshold instead of a rank. Originally built as a pandas
// groupby().transform() with a NotCompilable fallback; since the 8-Sep
// fallback closure there is no pandas body left to fall back TO, so it is
// real DuckDB SQL and this is the TypeScript half of the contract.
describe("preAggregate.having", () => {
  const having = { column: "net_sales_inr", aggregation: "SUM", op: "gt" as const, value: 2000 };

  it("passes the threshold through to the executable spec untouched", () => {
    const spec = resolveSpec({
      table: "fact_order_line",
      rawSpec: {
        table: "fact_order_line",
        aggregation: "SUM",
        column: "discount_inr",
        preAggregate: { groupBy: ["order_id"], having },
      },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "fact_order_line",
      aggregation: "SUM",
      column: "discount_inr",
      preAggregate: { groupBy: ["order_id"], having },
    });
    // The two-stage `aggregation` must NOT be reintroduced: it is unused under
    // a having, and setting it would average the survivors instead of totalling
    // their rows.
    expect((spec as { preAggregate?: { aggregation?: string } }).preAggregate?.aggregation).toBeUndefined();
  });

  it("keeps the threshold when rawSpec.column named a dictionary metric", () => {
    const raw = resolveRawSpecMetricName("v4_trading_day", {
      table: "agg_trading_day",
      aggregation: "SUM",
      column: "net_sales",
      preAggregate: { groupBy: ["store_id"], having: { ...having, column: "units", value: 50 } },
    });
    expect(raw).toMatchObject({
      table: "agg_trading_day",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["store_id"], having: { column: "units", value: 50 } },
    });
    expect((raw as { preAggregate?: { aggregation?: string } }).preAggregate?.aggregation).toBeUndefined();
  });

  it("labels the threshold in words rather than 'per-order_id undefined of ...'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 12345 }) })));
    const [result] = await executeMetricCalls([
      {
        table: "fact_order_line",
        rawSpec: {
          table: "fact_order_line",
          aggregation: "SUM",
          column: "discount_inr",
          preAggregate: { groupBy: ["order_id"], having },
        },
        dateRange: { lastNDays: 7 },
      },
    ]);
    expect(result!.label).toContain("whose SUM(net_sales_inr) gt 2000");
    expect(result!.label).not.toContain("undefined");
  });
});

// 9-Sep: the join mechanism only ever looked at `dimension`, so a FILTER on a
// column that lives one hop away 400'd. The filter/groupBy/having/topK lists
// all reach the same relation after the join, so none needs its own path.
describe("join enrichment beyond dimensions", () => {
  // The LAST POST — a filter on a KNOWN dimension column (sku_id) makes
  // dimension-resolver fetch that column's valid-id list first, and it uses
  // the same /data/metric endpoint, so calls[0] is not always the metric call.
  const bodyOf = (m: ReturnType<typeof vi.fn>) => {
    const call = m.mock.calls.at(-1)!;
    return JSON.parse((call[1] as RequestInit).body as string);
  };

  it("resolves a one-hop join for a FILTER column the base table lacks", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const [result] = await executeMetricCalls([
      {
        table: "fact_order_line",
        rawSpec: { table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr" },
        filters: [{ column: "mrp", op: "gt", value: 3000 }],
        dateRange: { lastNDays: 7 },
      },
    ]);
    expect(result!.status).toBe("ok");
    expect(bodyOf(fetchMock).join?.select).toContain("mrp");
  });

  it("resolves a one-hop join for a having.column and a topK.column", async () => {
    for (const pre of [
      { groupBy: ["order_id"], having: { column: "mrp", aggregation: "SUM", op: "gt" as const, value: 3000 } },
      { groupBy: ["order_id"], topK: { column: "mrp", aggregation: "SUM", direction: "desc" as const, k: 5 } },
    ]) {
      const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
      vi.stubGlobal("fetch", fetchMock);
      await executeMetricCalls([
        {
          table: "fact_order_line",
          rawSpec: { table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr", preAggregate: pre },
          dateRange: { lastNDays: 7 },
        },
      ]);
      expect(bodyOf(fetchMock).join?.select).toContain("mrp");
    }
  });

  it("does NOT look for a join for a column the table already has", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    await executeMetricCalls([
      {
        table: "fact_order_line",
        rawSpec: { table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr" },
        filters: [{ column: "sku_id", op: "eq", value: "sku_1" }],
        dateRange: { lastNDays: 7 },
      },
    ]);
    expect(bodyOf(fetchMock).join).toBeNull();
  });
});

// 9-Sep: a wrong ENUM filter value was the last silent-wrong-answer shape in
// the filter path — a real column with a real op matching zero rows, returned
// as a confident `value: null`.
describe("checkFilterValues", () => {
  it("rejects a value outside the column's declared enumValues, listing the real ones", () => {
    const out = checkFilterValues({
      table: "fact_price_change",
      rawSpec: { table: "fact_price_change", aggregation: "COUNT", column: "price_change_id" },
      filters: [{ column: "reason", op: "eq", value: "promotion" }],
    });
    expect(out).toHaveProperty("error");
    expect((out as { error: string }).error).toContain("valid values:");
    expect((out as { error: string }).error).toContain("promotional");
  });

  it("auto-corrects a case-only mismatch rather than burning a replan on it", () => {
    const out = checkFilterValues({
      table: "fact_price_change",
      rawSpec: { table: "fact_price_change", aggregation: "COUNT", column: "price_change_id" },
      filters: [{ column: "reason", op: "eq", value: "PROMOTIONAL" }],
    });
    expect(out).not.toHaveProperty("error");
    const fixed = out as { call: MetricCall; notes: string[] };
    expect(fixed.call.filters![0]!.value).toBe("promotional");
    expect(fixed.notes).toHaveLength(1);
  });

  it("catches a wrong VIRTUAL-dimension value too — channel is not a column, so nothing else sees it", () => {
    const out = checkFilterValues({
      table: "v4_trading_day",
      metric: "net_sales",
      filters: [{ column: "channel", op: "eq", value: "online" }],
    });
    expect(out).toHaveProperty("error");
    expect((out as { error: string }).error).toContain("web");
  });

  it("leaves a legitimate value, a range op and an unrelated column alone", () => {
    const call: MetricCall = {
      table: "v4_trading_day",
      metric: "net_sales",
      filters: [
        { column: "channel", op: "eq", value: "web" },
        { column: "store_id", op: "eq", value: "s6" },
      ],
    };
    expect(checkFilterValues(call)).toEqual({ call, notes: [] });
  });
});

// 9-Sep: the same silent-null hazard on a column NOBODY hand-typed as an enum.
// `category` is a plain string, so nothing in schema.ts says "Home Decor" is
// the real spelling — the values are auto-discovered from data/v3 into
// column-values.generated.ts and attached by column-values.ts, then checked by
// the SAME checkFilterValues path as declared enums and virtual dimensions.
describe("checkFilterValues — auto-discovered values of a plain string column", () => {
  it("corrects an accented near miss to the real observed value (Home Décor → Home Decor)", () => {
    const out = checkFilterValues({
      table: "order_lines",
      metric: "category_sales",
      filters: [{ column: "category", op: "eq", value: "Home Décor" }],
    });
    expect(out).not.toHaveProperty("error");
    const fixed = out as { call: MetricCall; notes: string[] };
    expect(fixed.call.filters![0]!.value).toBe("Home Decor");
    expect(fixed.notes).toHaveLength(1);
  });

  it("corrects an UNAMBIGUOUS substring, the dimension-resolver policy for real data (Decor → Home Decor)", () => {
    const out = checkFilterValues({
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "category", op: "eq", value: "Decor" }],
      },
    });
    expect(out).not.toHaveProperty("error");
    const fixed = out as { call: MetricCall; notes: string[] };
    expect(fixed.call.rawSpec!.filters![0]!.value).toBe("Home Decor");
  });

  it("rejects an unmatchable category with the real list AND the as-of date (an observed list is dated, a contract is not)", () => {
    const out = checkFilterValues({
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "category", op: "eq", value: "Kitchenware" }],
      },
    });
    expect(out).toHaveProperty("error");
    const { error } = out as { error: string };
    expect(error).toMatch(/values as of \d{4}-\d{2}-\d{2}/);
    expect(error).toContain("Home Decor");
    expect(error).toContain("Drinkware");
  });

  it("catches a wrong lifecycle_archetype — the 'hero SKUs' question's column, also a plain string", () => {
    const ok = checkFilterValues({
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "lifecycle_archetype", op: "eq", value: "hero" }],
      },
    });
    expect(ok).toEqual(expect.objectContaining({ notes: [] }));
    const bad = checkFilterValues({
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "lifecycle_archetype", op: "eq", value: "bestseller" }],
      },
    });
    expect(bad).toHaveProperty("error");
    expect((bad as { error: string }).error).toContain("late_bloomer");
  });

  it("leaves an id column to the LIVE dimension resolver — sku_id/store_id are never validated against a build-time snapshot", () => {
    const call: MetricCall = {
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "sku_id", op: "eq", value: "sku-drink-01" }],
      },
    };
    expect(checkFilterValues(call)).toEqual({ call, notes: [] });
  });

  // The correction policy is a function of the value SOURCE — see
  // column-values.ts matchColumnValue. A hand-typed contract gets exact +
  // case/accent equality only; the looser substring rule is reserved for
  // values read out of the real data.
  it("does NOT substring-match a DECLARED enum: price_band \"<300\" is rejected, never silently turned into \"300-699\"", () => {
    const out = checkFilterValues({
      table: "products",
      rawSpec: {
        table: "dim_sku",
        aggregation: "COUNT",
        column: "sku_id",
        filters: [{ column: "price_band", op: "eq", value: "<300" }],
      },
    });
    expect(out).toHaveProperty("error");
    expect((out as { error: string }).error).toContain("300-699");
  });
});

describe("column-values — matching policy, drift and prompt rendering", () => {
  it("matches a declared list strictly (case/accents only) and an observed list forgivingly (substring)", () => {
    const declared = { values: ["seasonal_markdown", "promotional"], source: "declared" as const, asOf: "" };
    expect(matchColumnValue(declared, "PROMOTIONAL")).toEqual({ value: "promotional", corrected: true });
    expect(matchColumnValue(declared, "promotion")).toBeNull(); // a contract miss is a real plan error
    const observed = { values: ["Home Decor", "Drinkware"], source: "observed" as const, asOf: "2026-09-09" };
    expect(matchColumnValue(observed, "Décor")).toEqual({ value: "Home Decor", corrected: true });
    expect(matchColumnValue(observed, "Drinkware")).toEqual({ value: "Drinkware", corrected: false });
  });

  it("never guesses on an ambiguous or numeric-shaped substring, on either source", () => {
    const observed = { values: ["300-699", "700-1499", "<300"], source: "observed" as const, asOf: "2026-09-09" };
    expect(matchColumnValue(observed, "<300")).toEqual({ value: "<300", corrected: false });
    expect(matchColumnValue(observed, "300")).toBeNull(); // "300" is inside two of them
    const ambiguous = { values: ["Candle Large", "Candle Small"], source: "observed" as const, asOf: "2026-09-09" };
    expect(matchColumnValue(ambiguous, "Candle")).toBeNull();
  });

  it("declaredEnumDrift names the hand-typed list the data has outgrown (price_band declares 3, dim_sku has 4)", () => {
    const drift = declaredEnumDrift().find((d) => d.table === "products" && d.column === "price_band");
    expect(drift?.missing).toEqual(["<300"]);
  });

  it("renders a contract as a closed set, an observed list with its date, and a repeat as a back-reference (the dedup fix)", () => {
    const declared = { values: ["a", "b"], source: "declared" as const, asOf: "" };
    expect(renderColumnValues(declared)).toBe(" (one of: a, b)");
    const observed = { values: ["Drinkware", "Home Decor"], source: "observed" as const, asOf: "2026-09-09" };
    expect(renderColumnValues(observed)).toBe(" (values as of 2026-09-09: Drinkware, Home Decor)");
    // The same 8 categories are a column of five semantic tables; printing the
    // list once per table roughly doubled that prompt block for no new fact.
    expect(renderColumnValues(observed, "order_lines.category")).toBe(" (same values as order_lines.category above)");
  });
});

// 9-Sep: rawTableName is the key EVERY consumer of a semantic table's real
// source uses (the planner's rawSpec hint, checkFilterValues' this-table test,
// findJoinPath's join target, the column-values key). Two realSource shapes
// broke it silently.
describe("rawTableName", () => {
  it("unwraps a partitioned directory with a prose annotation (sales_line)", () => {
    expect(rawTableName("data/v3/sales_line/ (monthly Parquet partitions)")).toBe("sales_line");
  });

  it("still handles the ordinary file and bare-name forms", () => {
    expect(rawTableName("data/v3/inventory_snapshot.parquet")).toBe("inventory_snapshot");
    expect(rawTableName("agg_customer_week")).toBe("agg_customer_week");
  });

  it("returns null for a multi-source realSource rather than picking whichever file is last", () => {
    expect(rawTableName("data/v3/footfall.parquet, agg_trading_day.parquet, dim_sku.parquet")).toBeNull();
  });
});

// ── 9-Sep-2026: three SQL-capability gaps live testing found, plus the
// boolean the FilterSpec type used to deny ─────────────────────────
describe("percentile aggregations (P<n>)", () => {
  it("carries a P90 rawSpec through to the executable spec, outer and preAggregate stages alike", () => {
    const spec = resolveSpec({
      table: "sales_line",
      rawSpec: {
        table: "sales_line",
        aggregation: "P90",
        column: "net_sales_inr",
        preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" },
      },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "sales_line",
      aggregation: "P90",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" },
    });
  });
});

describe("contains / is_null / is_not_null filters", () => {
  const rawSkuCount = { table: "dim_sku", aggregation: "COUNT_DISTINCT", column: "sku_id" } as const;

  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  const mockOk = (value: number) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("sends a contains filter to the data service verbatim — a substring, never resolved to an entity id", async () => {
    const fetchMock = mockOk(7);
    const call: MetricCall = {
      table: "products",
      rawSpec: { ...rawSkuCount },
      filters: [{ column: "sku_name", op: "contains", value: "bottle" }],
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    expect(result!.value).toBe(7);
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    // sku_name IS a display-name alias column of the sku family, so the
    // dimension resolver would otherwise have rewritten this to ONE sku_id
    // equality (or rejected "bottle" as "not a real value"). A substring is
    // not an entity reference — it has to survive untouched.
    expect(body.filters).toEqual([{ column: "sku_name", op: "contains", value: "bottle" }]);
  });

  it("sends is_null / is_not_null with no value at all, and labels them without a phantom value", async () => {
    const fetchMock = mockOk(12);
    const call: MetricCall = {
      table: "products",
      rawSpec: { ...rawSkuCount },
      filters: [
        { column: "character_ip", op: "is_null" },
        { column: "vendor_id", op: "is_not_null" },
      ],
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.filters).toEqual([
      { column: "character_ip", op: "is_null" },
      { column: "vendor_id", op: "is_not_null" },
    ]);
    expect(result!.label).toContain("character_ip is_null & vendor_id is_not_null");
    expect(result!.label).not.toContain("undefined");
    expect(gatheredDataBlock([result!])).not.toContain("undefined");
  });

  it("describeFilter renders each op the way the gathered block shows it", () => {
    expect(describeFilter({ column: "sku_name", op: "contains", value: "bottle" })).toBe(
      'sku_name contains "bottle"',
    );
    expect(describeFilter({ column: "vendor_id", op: "is_null" })).toBe("vendor_id is_null");
    expect(describeFilter({ column: "vendor_id", op: "is_not_null", value: "ignored" })).toBe(
      "vendor_id is_not_null",
    );
    expect(describeFilter({ column: "is_current", op: "eq", value: true })).toBe("is_current eq true");
  });
});

describe("boolean filter values (dim_sku is_current)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("passes a boolean through untouched — the executor always honoured it, only the TYPE denied it", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 120 }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "products",
      rawSpec: { table: "dim_sku", aggregation: "COUNT_DISTINCT", column: "sku_id" },
      filters: [{ column: "is_current", op: "eq", value: true }],
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    expect(result!.value).toBe(120);
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.filters).toEqual([{ column: "is_current", op: "eq", value: true }]);
  });
});

// The gap this closes: "which 5 SKUs grew the most, last 30d vs the prior 30d"
// used to resolve to TWO dimensioned calls (~113 SKUs each) with the delta AND
// the ranking done by the answer model's own arithmetic over ~226 retrieved
// numbers — exactly what this module's header forbids.
describe("normalizeTopKByChange — the rank-by-delta grammar", () => {
  const ranked: Pick<MetricCall, "dimension" | "dateRange"> = {
    dimension: ["sku_id"],
    dateRange: { lastNDays: 30 },
  };

  it("passes the full form through and defaults direction to increase", () => {
    expect(normalizeTopKByChange({ compareOffsetDays: 30, direction: "decrease", k: 5 }, ranked)).toEqual({
      topKByChange: { compareOffsetDays: 30, direction: "decrease", k: 5 },
    });
    expect(normalizeTopKByChange({ compareOffsetDays: 30, k: 5 }, ranked)).toEqual({
      topKByChange: { compareOffsetDays: 30, direction: "increase", k: 5 },
    });
    expect(normalizeTopKByChange({ compareOffsetDays: "7", k: "3" }, ranked)).toEqual({
      topKByChange: { compareOffsetDays: 7, direction: "increase", k: 3 },
    });
  });

  it("treats absent as no ranking at all", () => {
    expect(normalizeTopKByChange(undefined, ranked)).toEqual({ topKByChange: undefined });
    expect(normalizeTopKByChange(null, ranked)).toEqual({ topKByChange: undefined });
  });

  it("rejects shapes the grammar cannot express, as a plan error", () => {
    const bad: unknown[] = [
      "top 5",
      { k: 5 }, // no comparison window
      { compareOffsetDays: 30 }, // no k
      { compareOffsetDays: 0, k: 5 },
      { compareOffsetDays: 30, k: 0 },
      { compareOffsetDays: 30, k: 500 },
      { compareOffsetDays: 1.5, k: 5 },
      { compareOffsetDays: 30, k: 5, direction: "biggest" },
      { compareOffsetDays: 30, k: 5, sortBy: "pct" },
    ];
    for (const t of bad) {
      expect(normalizeTopKByChange(t, ranked), JSON.stringify(t)).toHaveProperty("error");
    }
  });

  it("needs something to rank and something to shift", () => {
    const t = { compareOffsetDays: 30, k: 5 };
    expect(normalizeTopKByChange(t, { dateRange: { lastNDays: 30 } })).toMatchObject({
      error: expect.stringContaining("needs a dimension"),
    });
    expect(normalizeTopKByChange(t, { dimension: ["sku_id"] })).toMatchObject({
      error: expect.stringContaining("needs a dateRange"),
    });
    expect(normalizeTopKByChange(t, { ...ranked, baselineWindow: 7 })).toMatchObject({
      error: expect.stringContaining("baselineWindow"),
    });
  });
});

describe("executeMetricCalls — topKByChange end to end (plan → data service → label)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  const grown: MetricCall = {
    table: "sales_sku_day",
    metric: "sku_units",
    dimension: ["sku_id"],
    dateRange: { lastNDays: 30 },
    topKByChange: { compareOffsetDays: 30, k: 5 },
  };

  it("sends topKByChange to the executor and labels the result with BOTH resolved windows", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [
          { sku_id: "sku-a", value: 120, prior: 40, change: 80 },
          { sku_id: "sku-b", value: 90, prior: 30, change: 60 },
        ],
        meta: {
          dimension: ["sku_id"],
          dateRange: { lastNDays: 30 },
          window: { start: "2026-08-10", end: "2026-09-08" },
          compareWindow: { start: "2026-07-11", end: "2026-08-09" },
          topKByChange: { compareOffsetDays: 30, direction: "increase", k: 5 },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const [result] = await executeMetricCalls([grown]);
    expect(result!.status).toBe("ok");
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    // Normalised (direction defaulted) and sent as-is — no client-side ranking.
    expect(body.topKByChange).toEqual({ compareOffsetDays: 30, direction: "increase", k: 5 });
    expect(body.dateRange).toEqual({ lastNDays: 30 });
    expect(result!.compareWindow).toEqual({ start: "2026-07-11", end: "2026-08-09" });
    expect(result!.label).toBe(
      "sales_sku_day.sku_units by sku_id (last 30d) — top 5 by increase vs 2026-07-11 → 2026-08-09",
    );
  });

  it("labels a decrease/absolute ranking, falling back to the offset when the window isn't echoed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", series: [{ store_id: "s1", value: 1, prior: 9, change: -8 }] }) })),
    );
    const [result] = await executeMetricCalls([
      { ...grown, dimension: ["store_id"], topKByChange: { compareOffsetDays: 7, direction: "decrease", k: 3 } },
    ]);
    expect(result!.label).toContain("top 3 by decrease vs 7 days earlier");
  });

  it("tells the answer the ranking and the deltas came from the executor, not from it", () => {
    const block = gatheredDataBlock([
      ok(grown, {
        label: "sales_sku_day.sku_units by sku_id (last 30d) — top 5 by increase vs 2026-07-11 → 2026-08-09",
        series: [{ sku_id: "sku-a", value: 120, prior: 40, change: 80 }],
      }),
    ]);
    expect(block).toContain("RANKED BY THE DATA SERVICE");
    expect(block).toContain('"change":80');
    expect(block).toContain("do not re-rank them");
    // Absent for an ordinary breakdown.
    expect(
      gatheredDataBlock([ok({ table: "v4_trading_day", metric: "net_sales" }, { value: 1, label: "x" })]),
    ).not.toContain("RANKED BY THE DATA SERVICE");
  });

  it("rejects a rank request with nothing to rank as a plan error, before the network call", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const [result] = await executeMetricCalls([{ ...grown, dimension: undefined }]);
    expect(result).toMatchObject({ status: "error", errorKind: "plan" });
    expect(result!.reason).toContain("needs a dimension");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves an ordinary call's body without the field", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 5 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    await executeMetricCalls([{ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }]);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string).topKByChange).toBeNull();
  });
});

describe("findJoinForCall — parallel one-hop enrichment", () => {
  it("finds ONE join for a single related-table column (no regression on the old path)", () => {
    const { joins, joinSupplied } = findJoinForCall({
      table: "sales_sku_day",
      metric: "sku_net_sales",
      dimension: ["character_ip"],
    });
    expect(joins).toEqual([{ table: "dim_sku", on: "sku_id", select: ["character_ip"] }]);
    expect([...joinSupplied]).toEqual(["character_ip"]);
  });

  it("keeps two columns off the SAME right table + key in ONE descriptor", () => {
    const { joins } = findJoinForCall({
      table: "sales_sku_day",
      metric: "sku_net_sales",
      dimension: ["subcategory", "character_ip"],
    });
    expect(joins).toHaveLength(1);
    expect(joins[0]!.select).toEqual(["subcategory", "character_ip"]);
  });

  it("collects TWO distinct joins when a product AND a store attribute are needed at once", () => {
    // "Net sales of Disney-licensed SKUs in North zone stores" — the shape
    // that used to bail at the second, different join.
    const { joins } = findJoinForCall({
      table: "sales_sku_day",
      metric: "sku_net_sales",
      filters: [
        { column: "character_ip", op: "eq", value: "Disney" },
        { column: "zone", op: "eq", value: "North" },
      ],
    });
    expect(joins).toEqual([
      { table: "dim_sku", on: "sku_id", select: ["character_ip"] },
      { table: "dim_store", on: "store_id", select: ["zone"] },
    ]);
  });

  it("resolves a join for a FILTER column, not just a dimension", () => {
    const { joins, joinSupplied } = findJoinForCall({
      table: "v4_inventory_snapshot",
      metric: "stock_value",
      filters: [{ column: "lifecycle_archetype", op: "eq", value: "hero" }],
    });
    expect(joins).toEqual([{ table: "dim_sku", on: "sku_id", select: ["lifecycle_archetype"] }]);
    // joinSupplied only names DIMENSIONS — it feeds resolveSpec's dimension
    // check, and a filter column was never on that list.
    expect([...joinSupplied]).toEqual([]);
  });

  it("mixes a dimension and a filter across the two joins", () => {
    const { joins, joinSupplied } = findJoinForCall({
      table: "sales_sku_day",
      metric: "sku_net_sales",
      dimension: ["zone"],
      filters: [{ column: "is_evergreen", op: "eq", value: "true" }],
    });
    expect(joins).toHaveLength(2);
    expect(joins.map((j) => j.table).sort()).toEqual(["dim_sku", "dim_store"]);
    expect([...joinSupplied]).toEqual(["zone"]);
  });

  it("bails honestly on a THIRD distinct join rather than guessing", () => {
    // products, stores and drops are three different right tables; only the
    // first two are taken. `occasion_code` stays unresolved, so resolveSpec then
    // rejects it as a dimension the table does not have — an honest error.
    const call: MetricCall = {
      table: "drop_sellthrough",
      metric: "sell_through_by_drop",
      dimension: ["character_ip", "zone", "occasion_code"],
    };
    const { joins, joinSupplied } = findJoinForCall(call);
    expect(joins.length).toBeLessThanOrEqual(MAX_JOINS_PER_CALL);
    expect(joins).toHaveLength(2);
    expect(joinSupplied.has("occasion_code")).toBe(false);
    expect(resolveSpec(call, joinSupplied)).toMatchObject({
      error: expect.stringContaining('dimension "occasion_code" is not valid'),
    });
  });

  it("joins a rawSpec only when it aggregates the entity's OWN table", () => {
    // Same table the entity maps to → same base rows, so the join applies.
    expect(
      findJoinForCall({
        table: "v4_inventory_snapshot",
        rawSpec: { table: "inventory_snapshot", aggregation: "SUM", column: "stock_value_inr" },
        filters: [
          { column: "lifecycle_archetype", op: "eq", value: "hero" },
          { column: "sqft", op: "gt", value: 1000 },
        ],
      }).joins,
    ).toEqual([
      { table: "dim_sku", on: "sku_id", select: ["lifecycle_archetype"] },
      { table: "dim_store", on: "store_id", select: ["sqft"] },
    ]);
    // A rawSpec over some OTHER table has a different base — no join, as before.
    expect(
      findJoinForCall({
        table: "v4_inventory_snapshot",
        rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "net_sales_inr" },
        filters: [{ column: "zone", op: "eq", value: "North" }],
      }).joins,
    ).toEqual([]);
  });

  it("never attempts a join for a virtual dimension", () => {
    expect(
      findJoinForCall({ table: "v4_trading_day", metric: "net_sales", dimension: ["channel", "month"] }).joins,
    ).toEqual([]);
  });

  it("sends `join` (singular) for one join and `joins` (plural) for two", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(init!.body as string));
        return { ok: true, json: async () => ({ status: "ok", value: 42 }) };
      }),
    );
    // One at a time: executeMetricCalls runs its calls in parallel, so the
    // order they reach the mock is not the order they were planned in.
    await executeMetricCalls([{ table: "sales_sku_day", metric: "sku_net_sales", dimension: ["character_ip"] }]);
    await executeMetricCalls([
      {
        table: "sales_sku_day",
        metric: "sku_net_sales",
        filters: [
          { column: "character_ip", op: "eq", value: "Disney" },
          { column: "zone", op: "eq", value: "North" },
        ],
      },
    ]);
    await executeMetricCalls([{ table: "v4_trading_day", metric: "net_sales" }]);
    // one join → the historical body, unchanged
    expect(bodies[0]!.join).toEqual({ table: "dim_sku", on: "sku_id", select: ["character_ip"] });
    expect(bodies[0]!.joins).toBeUndefined();
    // two joins → the additive plural key, and no `join` alongside it
    expect(bodies[1]!.join).toBeUndefined();
    expect(bodies[1]!.joins).toHaveLength(2);
    // no join → still an explicit null, as before
    expect(bodies[2]!.join).toBeNull();
  });
});

/**
 * The offset/baseline twin's delta, computed by the executor (10-Sep).
 *
 * route-simple, 10-Sep: the planner ran net_sales over {lastNDays:1} and
 * {lastNDays:1, offsetDays:7}, the answer subtracted them itself, and the
 * review gate flagged both the difference and the percentage — correct
 * arithmetic, a wasted revision pass. The two figures the answer is certain
 * to state are computed here instead.
 */
describe("attachOffsetComparisons", () => {
  const call = (dateRange: MetricCall["dateRange"]): MetricCall => ({ table: "v4_trading_day", metric: "net_sales", dateRange });

  it("attaches change and changePct to the current window of an offsetDays pair", () => {
    const [now, prior] = attachOffsetComparisons([
      ok(call({ lastNDays: 1 }), { value: 9112194, label: "Net Sales (₹) (2026-08-08)" }),
      ok(call({ lastNDays: 1, offsetDays: 7 }), { value: 22100000, label: "Net Sales (₹) (same day last week, 2026-08-01)" }),
    ]);
    expect(now!.change).toBe(9112194 - 22100000);
    expect(now!.changePct).toBeCloseTo(((9112194 - 22100000) / 22100000) * 100, 6);
    expect(now!.comparedTo).toBe("Net Sales (₹) (same day last week, 2026-08-01)");
    // The earlier window has nothing earlier to compare against.
    expect(prior!.change).toBeUndefined();
  });

  it("never alters an existing number", () => {
    const before = [
      ok(call({ lastNDays: 7 }), { value: 500, label: "A" }),
      ok(call({ lastNDays: 7, offsetPeriods: 1 }), { value: 400, label: "B" }),
    ];
    const after = attachOffsetComparisons(before);
    expect(after.map((r) => r.value)).toEqual([500, 400]);
    expect(after.map((r) => r.label)).toEqual(["A", "B"]);
    expect(after.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(after[0]!.change).toBe(100);
    expect(after[0]!.changePct).toBe(25);
  });

  it("only pairs calls that are the same question over the same window shape", () => {
    const different = attachOffsetComparisons([
      ok(call({ lastNDays: 1 }), { value: 100, label: "A" }),
      // A different metric — not a twin.
      ok({ table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 1, offsetDays: 7 } }, { value: 80, label: "B" }),
      // The same metric over a different window length — not a twin either.
      ok(call({ lastNDays: 30, offsetDays: 7 }), { value: 90, label: "C" }),
    ]);
    expect(different.every((r) => r.change === undefined)).toBe(true);
  });

  it("compares against the NEAREST earlier window when three are gathered", () => {
    const [now] = attachOffsetComparisons([
      ok(call({ lastNDays: 1 }), { value: 100, label: "now" }),
      ok(call({ lastNDays: 1, offsetDays: 14 }), { value: 25, label: "two weeks back" }),
      ok(call({ lastNDays: 1, offsetDays: 7 }), { value: 80, label: "last week" }),
    ]);
    expect(now!.comparedTo).toBe("last week");
    expect(now!.change).toBe(20);
  });

  it("leaves dimensioned (series) results alone — matching rows across two breakdowns is a different job", () => {
    const series = attachOffsetComparisons([
      ok({ ...call({ lastNDays: 1 }), dimension: ["store_id"] }, { series: [{ store_id: "s1", value: 100 }], label: "A" }),
      ok({ ...call({ lastNDays: 1, offsetDays: 7 }), dimension: ["store_id"] }, { series: [{ store_id: "s1", value: 80 }], label: "B" }),
    ]);
    expect(series.every((r) => r.change === undefined)).toBe(true);
  });

  it("gatheredDataBlock prints the executor's delta under the value and tells the answer to use it", () => {
    const block = gatheredDataBlock(
      attachOffsetComparisons([
        ok(call({ lastNDays: 1 }), { value: 9112194, label: "Net Sales (₹) (2026-08-08)" }),
        ok(call({ lastNDays: 1, offsetDays: 7 }), { value: 22100000, label: "Net Sales (₹) (same day last week)" }),
      ]),
    );
    expect(block).toContain("Net Sales (₹) (2026-08-08): 9112194");
    expect(block).toContain("change vs Net Sales (₹) (same day last week): -12987806 (= -₹1.30Cr) (-58.8%)");
    expect(block).toContain("do not recompute");
    // The twin's own line is untouched.
    expect(block).toContain("Net Sales (₹) (same day last week): 22100000");
  });

  it("prints a lakh/crore reading beside rupee scalars, and nothing beside counts (cal-02 case)", () => {
    const block = gatheredDataBlock([
      ok(call({ calendarMonths: 1 } as never), { value: 178445233, label: "Net Sales (₹) (July 2026)" }),
      ok(call({ lastNDays: 1 }), { value: 51909, label: "Bills (count)" }),
      ok(call({ lastNDays: 1 }), { value: 735256, label: "Net Sales (₹)" }),
    ]);
    expect(block).toContain("Net Sales (₹) (July 2026): 178445233 (= ₹17.84Cr)");
    expect(block).toContain("Bills (count): 51909\n");
    expect(block).toContain("Net Sales (₹): 735256 (= ₹7.35L)");
  });

  it("adds no line when there is no twin", () => {
    const block = gatheredDataBlock(attachOffsetComparisons([ok(call({ lastNDays: 1 }), { value: 9112194, label: "Net Sales (₹)" })]));
    expect(block).toContain("Net Sales (₹): 9112194");
    expect(block).not.toContain("change vs");
  });
});

// ── rawSpec guards (16-Sep-2026): row cap, query timeout, safe division ──────
describe("rawSpec.divideBy — safe division", () => {
  it("passes divideBy through to the executable spec untouched", () => {
    const spec = resolveSpec({
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "gross_sales_inr",
        divideBy: { column: "units", aggregation: "SUM" },
      },
    });
    expect(spec).toMatchObject({
      kind: "simple",
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "gross_sales_inr",
      divideBy: { column: "units", aggregation: "SUM" },
    });
  });

  it("rejects divideBy combined with preAggregate as a plan error (never a silent drop of one)", () => {
    const result = resolveSpec({
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "gross_sales_inr",
        divideBy: { column: "units", aggregation: "SUM" },
        preAggregate: { groupBy: ["store_id"], aggregation: "AVG" },
      },
    });
    expect(result).toMatchObject({ error: expect.stringContaining("divideBy") });
    expect((result as { error: string }).error).toContain("preAggregate");
  });

  it("rejects divideBy combined with baselineWindow, topKByChange or includeZeros", () => {
    const base = {
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "gross_sales_inr",
        divideBy: { column: "units", aggregation: "SUM" },
      },
    };
    expect(resolveSpec({ ...base, baselineWindow: 7 })).toMatchObject({ error: expect.stringContaining("divideBy") });
    expect(
      resolveSpec({ ...base, dimension: ["sku_id"], dateRange: { lastNDays: 30 }, topKByChange: { compareOffsetDays: 30, k: 5 } }),
    ).toMatchObject({ error: expect.stringContaining("divideBy") });
    expect(resolveSpec({ ...base, dimension: ["sku_id"], includeZeros: true })).toMatchObject({
      error: expect.stringContaining("divideBy"),
    });
  });

  it("labels the formula as a safe division, never silent on the zero-denominator guard", () => {
    const spec = resolveSpec({
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "gross_sales_inr",
        divideBy: { column: "units", aggregation: "SUM" },
      },
    });
    expect(spec).not.toHaveProperty("error");
    const call: MetricCall = {
      table: "sales_sku_day",
      rawSpec: {
        table: "sales_sku_day",
        aggregation: "SUM",
        column: "gross_sales_inr",
        divideBy: { column: "units", aggregation: "SUM" },
      },
    };
    expect(gatheredDataBlock([ok(call, { value: 12.5, label: "raw:SUM(sales_sku_day.gross_sales_inr) ÷ SUM(units) [zero denominator → null]" })])).toContain(
      "zero denominator → null",
    );
  });
});

describe("rawSpec row cap and timeout — the api-server side of the guard (16-Sep-2026)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("sends raw: true to the data service only for a rawSpec call, never a dictionary metric", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 1, meta: { dimension: [], dateRange: null, window: null } }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await executeMetricCalls([
      { table: "sales_sku_day", rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "units" } },
      { table: "v4_trading_day", metric: "net_sales" },
    ]);
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
    const rawCall = bodies.find((b) => b.spec?.table === "sales_sku_day");
    const dictCall = bodies.find((b) => b.spec === undefined || b.spec?.table !== "sales_sku_day");
    expect(rawCall.raw).toBe(true);
    expect(dictCall.raw).toBeUndefined();
  });

  it("surfaces meta.truncated/totalRows as a plan-visible note on the label and structured result fields", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [{ sku_id: "K1", value: 100 }],
        meta: { dimension: ["sku_id"], dateRange: { lastNDays: 30 }, window: { start: "2026-08-01", end: "2026-08-30" }, truncated: true, totalRows: 11340 },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "sales_sku_day",
      rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "units" },
      dimension: ["sku_id"],
      dateRange: { lastNDays: 30 },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.status).toBe("ok");
    expect(result!.truncated).toBe(true);
    expect(result!.totalRows).toBe(11340);
    expect(result!.label).toContain("result truncated to 1 of 11340 rows");
    expect(result!.label).toContain("add topK or a filter");
    expect(gatheredDataBlock([result!])).toContain("result truncated to 1 of 11340 rows");
  });

  it("does not set truncated when the data service omits it (the ordinary, uncapped case)", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        status: "ok",
        series: [{ sku_id: "K1", value: 100 }],
        meta: { dimension: ["sku_id"], dateRange: { lastNDays: 30 }, window: { start: "2026-08-01", end: "2026-08-30" } },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "sales_sku_day",
      rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "units" },
      dimension: ["sku_id"],
      dateRange: { lastNDays: 30 },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result!.truncated).toBeUndefined();
    expect(result!.label).not.toContain("truncated");
  });

  it("surfaces a query-timeout 400 from the data service as a retryable plan error, not infra", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ detail: "query took longer than 20s — narrow the window, filter, or use topK" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const call: MetricCall = {
      table: "sales_sku_day",
      rawSpec: { table: "sales_sku_day", aggregation: "AVG", column: "units" },
      dimension: ["sku_id"],
      dateRange: { lastNDays: 300 },
    };
    const [result] = await executeMetricCalls([call]);
    expect(result).toMatchObject({ status: "error", errorKind: "plan" });
    expect(result!.reason).toContain("query took longer than 20s");
  });
});

// ── 2-Oct-2026 PilotStore joins findings: ranked lists, a rate's own basis, small groups ──
describe("ranked lists and rate bases (2-Oct-2026)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  const reply = (body: Record<string, unknown>) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ status: "ok", ...body }) }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("sorts an entity breakdown by value, largest first, and states the ranking's size, median and rows above it (g11)", async () => {
    const series = Array.from({ length: 15 }, (_, i) => ({ product_title: `P${String(i).padStart(2, "0")}`, value: i === 3 ? 141 : i === 7 ? 217 : i }));
    reply({ series, meta: { dimension: ["product_title"] } });
    const [r] = await executeMetricCalls([{ table: "product_facts", metric: "launch_units_30d", dimension: ["product_title"] }]);
    expect(r!.ranked).toBe(true);
    expect(r!.series!.slice(0, 3).map((row) => row["value"])).toEqual([217, 141, 14]);
    const block = gatheredDataBlock([r!])!;
    expect(block).toContain("RANKED by value, largest first: 15 product_title rows with a value; median 9; 7 above the median");
    expect(block).toContain('"the top K of 15"');
    expect(block).toContain('never "the full list"');
  });

  it("keeps a date, ordinal or numeric dimension in its own order", async () => {
    const days = [{ date: "2026-09-01", value: 1 }, { date: "2026-09-02", value: 9 }];
    reply({ series: days });
    const [d] = await executeMetricCalls([{ table: "v4_trading_day", metric: "net_sales", dimension: ["date"] }]);
    expect(d!.ranked).toBeUndefined();
    expect(d!.series).toEqual(days);
    const counts = [{ orders_count: 1, value: 1 }, { orders_count: 2, value: 9 }];
    reply({ series: counts });
    const [c] = await executeMetricCalls([{ table: "customer_facts", metric: "customer_count", dimension: ["orders_count"] }]);
    expect(c!.series).toEqual(counts);
  });

  it("asks for a ratio's parts and prints its basis and the small groups (g07, g10)", async () => {
    const fetchMock = reply({
      series: [
        { first_order_utm_source: "direct", value: 5.34, numerator: 34, denominator: 637 },
        { first_order_utm_source: "paid social", value: 9.68, numerator: 3, denominator: 31 },
        { first_order_utm_source: "google", value: 3.28, numerator: 15, denominator: 458 },
      ],
    });
    const [r] = await executeMetricCalls([{ table: "customer_facts", metric: "repeat_rate_30d", dimension: ["first_order_utm_source"] }]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.ratioParts).toBe(true);
    expect(r!.ratioBasis).toMatchObject({ numerator: "SUM(repeat_within_30d) on customer_facts", denominator: "COUNT(repeat_within_30d) on customer_facts", scale: 100 });
    // ranked by the rate, so the small group sits on top — and is flagged
    expect(r!.series![0]!["first_order_utm_source"]).toBe("paid social");
    const block = gatheredDataBlock([r!])!;
    expect(block).toContain("RATE BASIS: value = numerator ÷ denominator × 100 on every row");
    expect(block).toContain("SMALL BASE: paid social (3 of 31), google (15 of 458)");
    expect(block).not.toMatch(/SMALL BASE:[^\n]*direct/);
    expect(block).toContain("never a count from another call");
  });

  it("gives a median breakdown each group's own count and flags a median over a handful (J2)", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      const counting = body.spec.aggregation === "COUNT";
      return {
        ok: true,
        json: async () => ({
          status: "ok",
          series: [
            { first_order_category: "DIY kit", value: counting ? 209 : 10 },
            { first_order_category: "Stationary", value: counting ? 1 : 278 },
          ],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const [r] = await executeMetricCalls([{ table: "customer_facts", metric: "median_days_to_second_order", dimension: ["first_order_category"] }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(r!.series).toContainEqual({ first_order_category: "Stationary", value: 278, count: 1 });
    const block = gatheredDataBlock([r!])!;
    expect(block).toContain('BASE: "count" on each row');
    expect(block).toContain("SMALL BASE: Stationary (over 1)");
    expect(block).not.toMatch(/SMALL BASE:[^\n]*DIY kit/);
  });

  it("does not count a sum breakdown's groups", async () => {
    const fetchMock = reply({ series: [{ first_order_category: "DIY kit", value: 5 }] });
    await executeMetricCalls([{ table: "customer_facts", metric: "customer_count", dimension: ["first_order_category"] }]);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse((init as RequestInit).body as string).spec?.aggregation === "COUNT")).toBe(false);
  });

  it("marks a base under 30 too small to rank, and keeps a 30+ base with few events rankable (J18)", async () => {
    reply({
      series: [
        { first_order_category: "Stationary", value: 0, numerator: 0, denominator: 14 },
        { first_order_category: "fur slipper", value: 0, numerator: 0, denominator: 35 },
        { first_order_category: "DIY kit", value: 5, numerator: 209, denominator: 4183 },
      ],
    });
    const [r] = await executeMetricCalls([{ table: "customer_facts", metric: "repeat_rate", dimension: ["first_order_category"] }]);
    const block = gatheredDataBlock([r!])!;
    expect(block).toContain("Stationary (0 of 14, too small to rank)");
    expect(block).toContain("fur slipper (0 of 35)");
    expect(block).not.toContain("fur slipper (0 of 35, too small");
    expect(block).not.toMatch(/SMALL BASE:[^\n]*DIY kit/);
  });

  it("prints a scalar rate's parts from meta.ratioParts", async () => {
    reply({ value: 6.61, meta: { ratioParts: { numerator: 15, denominator: 227 } } });
    const [r] = await executeMetricCalls([{ table: "customer_facts", metric: "repeat_rate_60d", filters: [{ column: "first_order_has_discount_code", op: "eq", value: 1 }] }]);
    expect(r!.ratioParts).toEqual({ numerator: 15, denominator: 227 });
    const block = gatheredDataBlock([r!])!;
    expect(block).toContain("RATE BASIS: 6.61 = 15 ÷ 227 × 100");
    expect(block).toContain("SMALL BASE: 15 of 227");
  });

  it("leaves a non-ratio call's request and block as before", async () => {
    const fetchMock = reply({ value: 10 });
    const [r] = await executeMetricCalls([{ table: "customer_facts", metric: "customer_count" }]);
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string).ratioParts).toBeUndefined();
    expect(gatheredDataBlock([r!])).not.toContain("RATE BASIS");
  });
});
