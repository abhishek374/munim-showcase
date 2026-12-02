/**
 * workflow-value-discovery.ts — the code-only gap detector and the
 * substitute/ask/fall-through decision graph.ts's plan node uses under
 * ASK_VALUE_DISCOVERY (16-Sep-2026).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlannerResult } from "./planner.js";
import type { MetricCall, MetricResult } from "./metric-tool.js";
import type { ValueSearchResult, DescribeResult } from "./value-search-tool.js";

vi.mock("./value-search-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./value-search-tool.js")>();
  return { ...real, searchValues: vi.fn(), describeCandidates: vi.fn() };
});
import { searchValues, describeCandidates } from "./value-search-tool.js";
const mSearch = vi.mocked(searchValues);
const mDescribe = vi.mocked(describeCandidates);

import { findValueGaps, applyValueDiscovery, buildAmbiguousSkuDisclosure, redactCandidateIds, redactCandidateIdsDeep } from "./workflow-value-discovery.js";

beforeEach(() => {
  vi.clearAllMocks();
  // Default: no description available — every test that doesn't care about
  // the SKU-wording enrichment falls back to plain value+id, deterministically,
  // never a real network call.
  mDescribe.mockResolvedValue({ error: "not mocked in this test" });
});

const basePlan: PlannerResult = {
  intent: "question",
  tables: ["products"],
  metrics: [],
  metricCalls: [],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
};

describe("findValueGaps", () => {
  it("an eq filter whose value is not in the low-cardinality known list is a gap", () => {
    const p: PlannerResult = {
      ...basePlan,
      tables: ["sales_line"],
      metricCalls: [{ table: "sales_line", metric: "bill_count", filters: [{ column: "delivery_status", op: "eq", value: "delivererd" }] }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toHaveLength(1);
    // delivery_status is a real, directly-declared string column of
    // sales_line itself (no join needed) — realTable is sales_line's own real file.
    expect(gaps[0]).toMatchObject({ column: "delivery_status", value: "delivererd", realTable: "sales_line" });
  });

  it("a value already in the known list is NOT a gap", () => {
    const p: PlannerResult = {
      ...basePlan,
      tables: ["v4_trading_day"],
      metricCalls: [{ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s2" }] }],
    };
    // store_id is on the SKIP_COLUMNS list (a real id, dimension-resolver's job) — not a gap either way.
    expect(findValueGaps(p)).toEqual([]);
  });

  it("a high-cardinality column with no known list at all is still a gap", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "products", metric: "sku_count", filters: [{ column: "sku_name", op: "eq", value: "Belly Pot Candle" }] }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toEqual([{ callIndexes: [0], onRawSpec: false, filterIndex: 0, column: "sku_name", value: "Belly Pot Candle", inIndex: undefined, realTable: "dim_sku" }]);
  });

  it("is_null/is_not_null and boolean-valued filters are never gaps", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [
        { table: "products", metric: "m", filters: [{ column: "sku_name", op: "is_not_null" }] },
        { table: "products", metric: "m", filters: [{ column: "is_current", op: "eq", value: true }] },
      ],
    };
    expect(findValueGaps(p)).toEqual([]);
  });

  it("an `in` filter contributes one gap per unresolved string entry, keeping its array position", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "in", value: ["Belly Pot Candle - Pink", "made up name"] }] }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toHaveLength(2);
    expect(gaps.map((g) => g.inIndex)).toEqual([0, 1]);
  });

  it("a rawSpec filter is checked against its OWN (real) table directly, no semantic lookup needed", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "products", rawSpec: { table: "dim_sku", aggregation: "COUNT", column: "sku_id", filters: [{ column: "sku_name", op: "eq", value: "Scented Fruits Candle" }] } }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toEqual([{ callIndexes: [0], onRawSpec: true, filterIndex: 0, column: "sku_name", value: "Scented Fruits Candle", inIndex: undefined, realTable: "dim_sku" }]);
  });

  it("no gap at all on a plan with no string eq/in filters", () => {
    expect(findValueGaps({ ...basePlan, metricCalls: [{ table: "products", metric: "m" }] })).toEqual([]);
  });
});

// Bug 1 (16-Sep discovery-5 eval): a `contains` filter — the shape a
// partial-name question like "Belly Pot Candle" naturally produces — used to
// be skipped by findValueGaps entirely, so the bank's one genuine ambiguity
// case (3 SKUs tied) was silently summed instead of surfaced.
describe("findValueGaps — contains filters", () => {
  it("a contains filter that already matches exactly one known value is NOT a gap", () => {
    // sales_line.delivery_status has a known list ["delivered","in_transit","rto"] —
    // "deliver" is a substring of exactly one of them.
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "sales_line", metric: "bill_count", filters: [{ column: "delivery_status", op: "contains", value: "deliver" }] }],
    };
    expect(findValueGaps(p)).toEqual([]);
  });

  it("a contains filter that matches ZERO known values (a typo) is a gap", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "sales_line", metric: "bill_count", filters: [{ column: "delivery_status", op: "contains", value: "delvered" }] }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toEqual([{ callIndexes: [0], onRawSpec: false, filterIndex: 0, column: "delivery_status", value: "delvered", inIndex: undefined, realTable: "sales_line" }]);
  });

  it("a contains filter on a high-cardinality column with no known list is always a gap (the disc-02 case)", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] }],
    };
    const gaps = findValueGaps(p);
    expect(gaps).toEqual([{ callIndexes: [0], onRawSpec: false, filterIndex: 0, column: "sku_name", value: "Belly Pot Candle", inIndex: undefined, realTable: "dim_sku" }]);
  });
});

// Bug 2 (16-Sep discovery-5 eval): sales_line.category and
// fact_web_event_item.utm_source both 400'd from the data service because
// those columns are not physically stored on the table the call filters —
// category lives on products/dim_sku (17-Sep, fix/sales-line-join-path: now
// a CURATED joinRegistry entry, sales_line -> products via sku_id — the key
// that actually, functionally determines category, unlike the store_id
// FK-scan fallback this test used to exercise before that fix landed),
// utm_source is declared `enum` (a small hand-declared contract, not a
// fuzzy-searchable free-text string) even on the table that carries it.
describe("findValueGaps — column resolution (join redirect / non-string skip)", () => {
  it("a filter column not on the call's own table, but reachable by exactly one join, resolves against the JOINED real table", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "sales_line", metric: "line_net_sales", filters: [{ column: "category", op: "eq", value: "Cndles & Fragrance" }] }],
    };
    const gaps = findValueGaps(p);
    // category is not a column of sales_line at all — it is one join away on
    // products/dim_sku (curated join, sku_id) — the gap must be searched
    // THERE, not on sales_line (which would 400, exactly what disc-03 hit).
    expect(gaps).toEqual([{ callIndexes: [0], onRawSpec: false, filterIndex: 0, column: "category", value: "Cndles & Fragrance", inIndex: undefined, realTable: "dim_sku" }]);
  });

  it("a filter column that is declared enum (a small hand-declared contract), not string, is never a gap even on the table that carries it", () => {
    // fact_web_event_item.utm_source (rawSpec) — the exact disc-04 case: utm_source
    // isn't even a column of fact_web_event_item, AND on fact_web_event (where it
    // really lives) it's declared `enum`, not `string` — never fuzzy-searched.
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "fact_web_event_item", rawSpec: { table: "fact_web_event_item", aggregation: "SUM", column: "line_value", filters: [{ column: "utm_source", op: "eq", value: "instagram" }] } }],
    };
    expect(findValueGaps(p)).toEqual([]);
  });

  it("a filter column with no real backing anywhere (not on its own table, no join finds it) is never a gap", () => {
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [{ table: "products", metric: "m", filters: [{ column: "nonexistent_column", op: "eq", value: "x" }] }],
    };
    expect(findValueGaps(p)).toEqual([]);
  });
});

const searchResult = (over: Partial<ValueSearchResult> = {}): ValueSearchResult => ({
  table: "dim_sku", column: "sku_name", query: "x", idColumn: "sku_id", isCurrentOnly: true, candidates: [], truncated: false,
  ...over,
});

describe("applyValueDiscovery", () => {
  it("no gaps: the plan comes back unchanged, no lookup made", async () => {
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "m" }] };
    const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(plan).toBe(p);
    expect(trace).toEqual([]);
    expect(mSearch).not.toHaveBeenCalled();
  });

  it("exactly one confident candidate WITH an id column: substitutes column+value, searches the JOINED table (bug 2), no clarifying note", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "Candles & Fragrance", id: "cat-candles", score: 0.96 }], idColumn: "category_id", table: "dim_sku", column: "category" }));
    const p: PlannerResult = {
      ...basePlan,
      tables: ["sales_line"],
      metricCalls: [{ table: "sales_line", metric: "line_net_sales", filters: [{ column: "category", op: "eq", value: "Cndles & Fragrance" }] }],
    };
    const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    // category is not a column of sales_line — the lookup must run against
    // products/dim_sku (curated join, sku_id), never sales_line (which would 400, disc-03).
    expect(mSearch).toHaveBeenCalledWith("dim_sku", "category", "Cndles & Fragrance", 8, 1000);
    expect(plan.metricCalls).toHaveLength(1);
    expect(plan.metricCalls[0]!.filters).toEqual([{ column: "category_id", op: "eq", value: "cat-candles" }]);
    expect(plan.valueDiscoveryNotes).toBeUndefined();
    expect(trace[0]).toMatchObject({ tool: "value_discovery", ok: true });
    expect(trace[0]!.note).toContain("substituted");
    expect(trace[0]!.note).toContain("Candles & Fragrance");
  });

  it("exactly one confident candidate with NO id column: corrects the value in place, same column", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "in_transit", score: 0.93 }], idColumn: null, table: "sales_line", column: "delivery_status" }));
    const p: PlannerResult = {
      ...basePlan,
      tables: ["sales_line"],
      metricCalls: [{ table: "sales_line", metric: "bill_count", filters: [{ column: "delivery_status", op: "eq", value: "in_trnsit" }] }],
    };
    const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(plan.metricCalls[0]!.filters).toEqual([{ column: "delivery_status", op: "eq", value: "in_transit" }]);
  });

  it("several confident candidates: drops every call carrying the filter and writes a clarifying question, NO substitution", async () => {
    mSearch.mockResolvedValue(
      searchResult({
        idColumn: "sku_id",
        candidates: [
          { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.95 },
          { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.95 },
          { value: "Belly Pot Candle - Pink", id: "sku-candles-15", score: 0.95 },
        ],
      }),
    );
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [
        { table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "Belly Pot Candle" }] },
        { table: "products", metric: "m2" }, // unaffected call — must survive
      ],
    };
    const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(plan.metricCalls).toEqual([{ table: "products", metric: "m2" }]);
    expect(plan.valueDiscoveryNotes).toHaveLength(1);
    expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-01");
    expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-08");
    expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-15");
    expect(plan.valueDiscoveryNotes![0]).toMatch(/ask which one/i);
    expect(trace.some((t) => t.note?.includes("ambiguous"))).toBe(true);
  });

  it("no candidate at all: the call is unchanged and the answer is told the value was NOT FOUND, never zero (J6)", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [] }));
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "glorbnaxfoo" }] }] };
    const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(plan.metricCalls).toEqual(p.metricCalls);
    expect(plan.valueDiscoveryNotes).toHaveLength(1);
    expect(plan.valueDiscoveryNotes![0]).toContain('"glorbnaxfoo" in the question was NOT FOUND');
    expect(plan.valueDiscoveryNotes![0]).toContain("Never report zero");
    expect(trace[0]).toMatchObject({ ok: true });
    expect(trace[0]!.note).toMatch(/^no candidate — not found/);
  });

  describe("aliases (J6: the store writes `ig` for Instagram)", () => {
    const utmCall = (value: string | string[]): MetricCall => ({
      table: "customer_facts",
      metric: "customer_count",
      dimension: ["first_order_utm_source"],
      filters: [{ column: "first_order_utm_source", op: Array.isArray(value) ? "in" : "eq", value }],
    });
    const utmResult = (over: Partial<ValueSearchResult> = {}) =>
      searchResult({
        table: "customer_facts", column: "first_order_utm_source", idColumn: null, isCurrentOnly: false,
        candidates: [{ value: "google", score: 0.6 }],
        allValues: [{ value: "direct", rows: 1581 }, { value: "facebook", rows: 1288 }, { value: "google", rows: 1278 }, { value: "ig", rows: 519 }],
        ...over,
      });

    it("an `in` position with no confident match but a stored alias is replaced by it, and disclosed", async () => {
      mSearch.mockImplementation(async (_t, _c, q) => (q === "google" ? utmResult({ candidates: [{ value: "google", score: 1 }] }) : utmResult()));
      const p: PlannerResult = { ...basePlan, metricCalls: [utmCall(["instagram", "google"])] };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "Instagram vs Google customers");
      expect(plan.metricCalls[0]!.filters![0]).toMatchObject({ op: "in", value: ["ig", "google"] });
      expect(plan.valueDiscoveryDisclosures).toEqual(["I read 'instagram' as 'ig', the first-order UTM source value the data stores for it."]);
      expect(plan.valueDiscoveryNotes).toBeUndefined();
      expect(trace.some((t) => t.note?.startsWith("alias: first_order_utm_source \"instagram\" → ig"))).toBe(true);
    });

    it("an eq filter resolves the same way", async () => {
      mSearch.mockResolvedValue(utmResult());
      const p: PlannerResult = { ...basePlan, metricCalls: [utmCall("Instagram")] };
      const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "Instagram customers");
      expect(plan.metricCalls[0]!.filters![0]).toMatchObject({ op: "eq", value: "ig" });
    });

    it("no stored alias: unchanged, and the note lists the stored values most rows first", async () => {
      mSearch.mockResolvedValue(utmResult({ allValues: [{ value: "direct", rows: 9 }, { value: "google", rows: 3 }] }));
      const p: PlannerResult = { ...basePlan, metricCalls: [utmCall("instagram")] };
      const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "Instagram customers");
      expect(plan.metricCalls).toEqual(p.metricCalls);
      expect(plan.valueDiscoveryNotes![0]).toContain('the values it stores, most rows first: "direct", "google"');
    });

    it("a product-name column never takes a traffic-source alias", async () => {
      mSearch.mockResolvedValue(searchResult({ candidates: [], allValues: [{ value: "ig", rows: 1 }] }));
      const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "instagram" }] }] };
      const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "instagram");
      expect(plan.metricCalls).toEqual(p.metricCalls);
      expect(plan.valueDiscoveryDisclosures).toBeUndefined();
    });
  });

  it("a lookup failure (data service down) falls through unchanged — a discovery failure never breaks an answer", async () => {
    mSearch.mockResolvedValue({ error: "data service unreachable: ECONNREFUSED" });
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "Belly Pot Candle" }] }] };
    const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(plan.metricCalls).toEqual(p.metricCalls);
    expect(trace[0]).toMatchObject({ ok: false });
    expect(trace[0]!.note).toContain("ECONNREFUSED");
  });

  it("caps distinct lookups at maxLookups and records the overflow as a skipped trace row", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [] }));
    const p: PlannerResult = {
      ...basePlan,
      metricCalls: [
        { table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "a" }] },
        { table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "b" }] },
        { table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "c" }] },
      ],
    };
    const { trace } = await applyValueDiscovery(p, 2, 1000, 0, "irrelevant question text");
    expect(mSearch).toHaveBeenCalledTimes(2);
    expect(trace.some((t) => t.note?.includes("over ASK_VALUE_DISCOVERY_MAX_LOOKUPS"))).toBe(true);
  });

  it("the same (table, column, value) gap on two calls (e.g. a metric and its offset twin) is ONE lookup applied to both", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "Candles & Fragrance", id: "cat-candles", score: 0.96 }], idColumn: "category_id", table: "dim_sku", column: "category" }));
    const p: PlannerResult = {
      ...basePlan,
      tables: ["sales_line"],
      metricCalls: [
        { table: "sales_line", metric: "line_net_sales", filters: [{ column: "category", op: "eq", value: "Cndles & Fragrance" }] },
        { table: "sales_line", metric: "line_net_sales", dateRange: { lastNDays: 1, offsetDays: 7 }, filters: [{ column: "category", op: "eq", value: "Cndles & Fragrance" }] },
      ],
    };
    const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
    expect(mSearch).toHaveBeenCalledTimes(1);
    expect(mSearch).toHaveBeenCalledWith("dim_sku", "category", "Cndles & Fragrance", 8, 1000);
    expect(plan.metricCalls[0]!.filters).toEqual([{ column: "category_id", op: "eq", value: "cat-candles" }]);
    expect(plan.metricCalls[1]!.filters).toEqual([{ column: "category_id", op: "eq", value: "cat-candles" }]);
  });

  it("passes the timeout and k through to searchValues", async () => {
    mSearch.mockResolvedValue(searchResult({ candidates: [] }));
    const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "x" }] }] };
    await applyValueDiscovery(p, 3, 777, 0, "irrelevant question text");
    expect(mSearch).toHaveBeenCalledWith("dim_sku", "sku_name", "x", 8, 777);
  });

  // Bug 1 (16-Sep discovery-5 eval, disc-02): a `contains` filter now goes
  // through the SAME search + confidence-bucketing as `eq`.
  describe("contains filters", () => {
    it("one confident candidate: substitutes an exact eq on that value/id — never left as contains", async () => {
      mSearch.mockResolvedValue(
        searchResult({ candidates: [{ value: "Scented Fruits Candle", id: "sku-candles-03", score: 0.97 }], idColumn: "sku_id" }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "contains", value: "Scented Fruits" }] }],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
      expect(plan.metricCalls[0]!.filters).toEqual([{ column: "sku_id", op: "eq", value: "sku-candles-03" }]);
      expect(plan.valueDiscoveryNotes).toBeUndefined();
      expect(trace[0]!.note).toContain("substituted");
    });

    it("several confident candidates (the 3 tied Belly Pot Candle SKUs): asks which one, NEVER silently sums — the disc-02 regression", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-15", score: 0.9543 },
          ],
        }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "sku_units", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] }],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
      // The call is dropped — no units figure computed for any of the 3 —
      // and a clarifying question naming all 3 candidates is written instead
      // of the plan silently going ahead with a contains filter that (at
      // execution time) would sum all three SKUs into one number.
      expect(plan.metricCalls).toEqual([]);
      expect(plan.valueDiscoveryNotes).toHaveLength(1);
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-01");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-08");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-15");
      expect(plan.valueDiscoveryNotes![0]).toMatch(/ask which one/i);
      expect(trace.some((t) => t.note?.includes("ambiguous"))).toBe(true);
    });

    it("no confident candidate: the contains filter is left exactly as the planner wrote it", async () => {
      mSearch.mockResolvedValue(searchResult({ candidates: [] }));
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "contains", value: "totally made up" }] }],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1000, 0, "irrelevant question text");
      expect(plan.metricCalls).toEqual(p.metricCalls);
      expect(plan.metricCalls[0]!.filters![0]!.op).toBe("contains");
    });
  });

  // 17-Sep-2026 (ask-value-discovery-wording): the SKU ambiguous case now
  // describes candidates the way a store owner would recognise them —
  // never a bare id — the exact disc-02 scenario, real attribute values
  // verified against data/v3/dim_sku.parquet.
  describe("ambiguous SKU wording", () => {
    const describeResult = (over: Partial<DescribeResult> = {}): DescribeResult => ({ table: "dim_sku", idColumn: "sku_id", candidates: [], ...over });

    it("answer-first (17-Sep): never drops the calls — runs one per candidate plus a combined total, tagged for the disclosure builder", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-15", score: 0.9543 },
          ],
        }),
      );
      mDescribe.mockResolvedValue(
        describeResult({
          candidates: [
            { id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-08", subcategory: "wax-melt-set", list_price: 1089, character_ip: "Hello Kitty", discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-15", subcategory: "votive-trio", list_price: 259, character_ip: null, discontinued_date: "2025-08-03", occasion_tag: "diwali" },
          ],
        }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "sku_units", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot" }] }],
      };
      // The user's own question says the full "Belly Pot Candle" — the
      // planner's own filter above is the SHORTER "Belly Pot" (mirrors the
      // live disc-02 case, 17-Sep review fix).
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "How many units of the Belly Pot Candle have we sold this month?");
      expect(mDescribe).toHaveBeenCalledWith("dim_sku", "sku_id", ["sku-candles-01", "sku-candles-08", "sku-candles-15"], 1500);
      // No clarifying question, no dropped-with-nothing-computed call — 4 real
      // calls instead (3 candidates + 1 combined), each an exact eq/in on sku_id.
      expect(plan.metricCalls).toHaveLength(4);
      const [c1, c2, c3, combined] = plan.metricCalls;
      expect(c1).toMatchObject({ filters: [{ column: "sku_id", op: "eq", value: "sku-candles-01" }] });
      expect(c1!.valueDiscoveryCandidate).toMatchObject({ kind: "candidate", label: "the soy candle (₹669)", matchedCount: 3, shownCount: 3, id: "sku-candles-01" });
      expect(c2!.valueDiscoveryCandidate).toMatchObject({ kind: "candidate", label: "the Hello Kitty wax melt set (₹1,089)", id: "sku-candles-08" });
      expect(c3!.valueDiscoveryCandidate).toMatchObject({ kind: "candidate", label: "the votive trio (₹259, discontinued)", id: "sku-candles-15" });
      expect(combined).toMatchObject({ filters: [{ column: "sku_id", op: "in", value: ["sku-candles-01", "sku-candles-08", "sku-candles-15"] }] });
      expect(combined!.valueDiscoveryCandidate).toMatchObject({ kind: "combined", label: "Combined total" });
      expect(combined!.valueDiscoveryCandidate!.id).toBeUndefined(); // no single id for the combined row
      // originalQuery recovers the user's FULL phrase, not the planner's shorter filter.
      expect(c1!.valueDiscoveryCandidate!.originalQuery).toBe("Belly Pot Candle");
      // All 4 share one groupId (buildAmbiguousSkuDisclosure groups by it).
      const groupIds = new Set(plan.metricCalls.map((c) => c.valueDiscoveryCandidate!.groupId));
      expect(groupIds.size).toBe(1);
      expect(trace.some((t) => t.note === "candidate descriptions fetched")).toBe(true);
      expect(trace.some((t) => t.note?.includes("running 3") && t.note?.includes("combined total per group (1) instead of asking"))).toBe(true);
      // Defect 1a (17-Sep review fix): the answer model gets told each
      // candidate's real name up front, so it refers to it by name, not id.
      expect(plan.valueDiscoveryNotes).toHaveLength(1);
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-01 = the soy candle");
      expect(plan.valueDiscoveryNotes![0]).toMatch(/never by id/i);
    });

    it("strips a leftover dimension from the original call — each candidate/combined call must return a plain scalar, never a series (live bug, 17-Sep)", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
          ],
        }),
      );
      mDescribe.mockResolvedValue(
        describeResult({
          candidates: [
            { id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-08", subcategory: "wax-melt-set", list_price: 1089, character_ip: "Hello Kitty", discontinued_date: null, occasion_tag: null },
          ],
        }),
      );
      // The planner's own call groups by sku_id (a natural way to break down
      // an ambiguous-name question) — this must NOT survive into the cloned
      // per-candidate/combined calls, or the executor returns a `series`
      // instead of a scalar `.value`, and formatGatheredValue reads nothing.
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "sku_units", dimension: ["sku_id"], filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] }],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      for (const c of plan.metricCalls) expect(c.dimension).toBeUndefined();
    });

    it("originalQuery falls back to the planner's own filter value when the question doesn't contain it at all", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
          ],
        }),
      );
      mDescribe.mockResolvedValue(
        describeResult({
          candidates: [
            { id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-08", subcategory: "wax-melt-set", list_price: 1089, character_ip: "Hello Kitty", discontinued_date: null, occasion_tag: null },
          ],
        }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "sku_units", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] }],
      };
      // A paraphrased follow-up turn whose text never actually contains the
      // planner's own filter value — userPhraseFor has nothing to recover
      // from, so it falls back to the filter value itself, unchanged.
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "and the month before that?");
      expect(plan.metricCalls[0]!.valueDiscoveryCandidate!.originalQuery).toBe("Belly Pot Candle");
    });

    it("caps at AMBIGUOUS_SKU_CAP (5): shows the top 5 by score plus their own combined total", async () => {
      const candidates = Array.from({ length: 7 }, (_, i) => ({ value: "Belly Pot Candle - Pink", id: `sku-${i}`, score: 0.99 - i * 0.001 }));
      mSearch.mockResolvedValue(searchResult({ idColumn: "sku_id", candidates }));
      mDescribe.mockResolvedValue(
        describeResult({ candidates: candidates.slice(0, 5).map((c, i) => ({ id: c.id, subcategory: `type-${i}`, list_price: 100 + i, character_ip: null, discontinued_date: null, occasion_tag: null })) }),
      );
      const p: PlannerResult = { ...basePlan, metricCalls: [{ table: "products", metric: "sku_units", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] }] };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(mDescribe).toHaveBeenCalledWith("dim_sku", "sku_id", ["sku-0", "sku-1", "sku-2", "sku-3", "sku-4"], 1500);
      expect(plan.metricCalls).toHaveLength(6); // 5 candidates + 1 combined
      expect(plan.metricCalls[0]!.valueDiscoveryCandidate).toMatchObject({ matchedCount: 7, shownCount: 5 });
    });

    // 17-Sep, ask-value-discovery-multi-metric: reproduces the live bug —
    // two DIFFERENT metrics (units, net sales) both asking about the same
    // ambiguous SKU name used to land under one groupId, merging their rows
    // into one undifferentiated block and silently dropping one combined
    // total.
    it("two different metrics on the same ambiguous SKU value get SEPARATE groups, never merged — the live bug", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-15", score: 0.9543 },
          ],
        }),
      );
      mDescribe.mockResolvedValue(
        describeResult({
          candidates: [
            { id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-08", subcategory: "wax-melt-set", list_price: 1089, character_ip: "Hello Kitty", discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-15", subcategory: "votive-trio", list_price: 259, character_ip: null, discontinued_date: "2025-08-03", occasion_tag: "diwali" },
          ],
        }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [
          { table: "products", metric: "sku_units", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] },
          { table: "products", metric: "line_net_sales", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] },
        ],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "How many units and how much net sales for the Belly Pot Candle this month?");
      // 2 metrics x (3 candidates + 1 combined) = 8 — exactly metric-tool.ts's MAX_CALLS, no degrade needed.
      expect(plan.metricCalls).toHaveLength(8);
      const groupIds = new Set(plan.metricCalls.map((c) => c.valueDiscoveryCandidate!.groupId));
      expect(groupIds.size).toBe(2); // one per metric, never merged
      const unitsCalls = plan.metricCalls.filter((c) => c.metric === "sku_units");
      const salesCalls = plan.metricCalls.filter((c) => c.metric === "line_net_sales");
      expect(unitsCalls).toHaveLength(4); // 3 candidates + 1 combined
      expect(salesCalls).toHaveLength(4);
      expect(new Set(unitsCalls.map((c) => c.valueDiscoveryCandidate!.groupId)).size).toBe(1);
      expect(new Set(salesCalls.map((c) => c.valueDiscoveryCandidate!.groupId)).size).toBe(1);
      expect(unitsCalls[0]!.valueDiscoveryCandidate!.groupId).not.toBe(salesCalls[0]!.valueDiscoveryCandidate!.groupId);
      // Both metrics share the SAME originalQuery — buildAmbiguousSkuDisclosure
      // groups by that for the shared, single closing line.
      expect(unitsCalls.every((c) => c.valueDiscoveryCandidate!.originalQuery === "Belly Pot Candle")).toBe(true);
      expect(salesCalls.every((c) => c.valueDiscoveryCandidate!.originalQuery === "Belly Pot Candle")).toBe(true);
      // Each metric got its own combined ("in") call — TWO combined rows total, never one dropped.
      expect(unitsCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "combined")).toHaveLength(1);
      expect(salesCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "combined")).toHaveLength(1);
      expect(trace.some((t) => t.note?.includes("per group (2)"))).toBe(true);
    });

    it("degrades honestly when the budget can't fit AMBIGUOUS_SKU_CAP candidates across several metrics", async () => {
      // 3 metrics x (5 candidates + 1) = 18 would blow MAX_CALLS_VALUE_DISCOVERY (12) —
      // must cap candidates per metric, never silently drop a row.
      const candidates = Array.from({ length: 5 }, (_, i) => ({ value: "Belly Pot Candle - Pink", id: `sku-${i}`, score: 0.99 - i * 0.001 }));
      mSearch.mockResolvedValue(searchResult({ idColumn: "sku_id", candidates }));
      mDescribe.mockResolvedValue(
        describeResult({ candidates: candidates.map((c, i) => ({ id: c.id, subcategory: `type-${i}`, list_price: 100 + i, character_ip: null, discontinued_date: null, occasion_tag: null })) }),
      );
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [
          { table: "products", metric: "m1", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] },
          { table: "products", metric: "m2", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] },
          { table: "products", metric: "m3", filters: [{ column: "sku_name", op: "contains", value: "Belly Pot Candle" }] },
        ],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      // floor(MAX_CALLS_VALUE_DISCOVERY 12 / 3) - 1 = 3 candidates (of 5) + 1 combined per metric = 4 x 3 = 12, exactly the budget.
      expect(plan.metricCalls.length).toBeLessThanOrEqual(12);
      const byMetric = (m: string) => plan.metricCalls.filter((c) => c.metric === m);
      for (const m of ["m1", "m2", "m3"]) {
        const calls = byMetric(m);
        expect(calls.filter((c) => c.valueDiscoveryCandidate!.kind === "candidate")).toHaveLength(3);
        expect(calls.filter((c) => c.valueDiscoveryCandidate!.kind === "combined")).toHaveLength(1);
      }
      expect(trace.some((t) => t.note?.includes("reduced from the usual top") && t.note?.includes("budget"))).toBe(true);
    });

    // 17-Sep, ask-value-discovery-breakdown. Plan shapes the planner can emit
    // for "units of the Belly Pot Candle this month" beyond one scalar per metric.
    const mockCandles = (): void => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: ["01", "08", "15"].map((n) => ({ value: "Belly Pot Candle - Pink", id: `sku-candles-${n}`, score: 0.9543 })),
        }),
      );
      mDescribe.mockResolvedValue(
        describeResult({
          candidates: [
            { id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-08", subcategory: "wax-melt-set", list_price: 1089, character_ip: "Hello Kitty", discontinued_date: null, occasion_tag: null },
            { id: "sku-candles-15", subcategory: "votive-trio", list_price: 259, character_ip: null, discontinued_date: "2025-08-03", occasion_tag: null },
          ],
        }),
      );
    };
    const candle = [{ column: "sku_name", op: "contains" as const, value: "Belly Pot Candle" }];
    const allIds = ["sku-candles-01", "sku-candles-08", "sku-candles-15"];

    it("a by-store call keeps per-product rows AND its breakdown, as one combined call by store — never silently stripped", async () => {
      mockCandles();
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [
          { table: "sales_sku_day", metric: "sku_units", filters: candle, dateRange: { mtd: true } },
          { table: "sales_sku_day", metric: "sku_net_sales", dimension: ["store_id"], filters: candle, dateRange: { mtd: true } },
        ],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "Units and net sales by store for the Belly Pot Candle this month?");
      // 2 groups x (3 candidates + 1 combined) + 1 breakdown = 9, within MAX_CALLS_VALUE_DISCOVERY.
      expect(plan.metricCalls).toHaveLength(9);
      const sales = plan.metricCalls.filter((c) => c.metric === "sku_net_sales");
      expect(sales.filter((c) => c.valueDiscoveryCandidate!.kind === "candidate").every((c) => c.dimension === undefined)).toBe(true);
      const breakdowns = plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "breakdown");
      expect(breakdowns).toHaveLength(1);
      expect(breakdowns[0]).toMatchObject({ metric: "sku_net_sales", dimension: ["store_id"], dateRange: { mtd: true }, filters: [{ column: "sku_id", op: "in", value: allIds }] });
      expect(plan.valueDiscoveryNotes!.some((n) => n.includes("by store id") && n.includes("COMBINED"))).toBe(true);
      expect(plan.valueDiscoveryDisclosures).toBeUndefined();
      expect(trace.some((t) => t.note?.includes("1 of 1 breakdown(s) kept"))).toBe(true);
    });

    it("an overall call and its by-store twin collapse into ONE row-set (no duplicate rows), with the breakdown kept", async () => {
      mockCandles();
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [
          { table: "sales_sku_day", metric: "sku_net_sales", filters: candle, dateRange: { mtd: true } },
          { table: "sales_sku_day", metric: "sku_net_sales", dimension: ["store_id"], filters: candle, dateRange: { mtd: true } },
        ],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "Net sales of the Belly Pot Candle this month, and by store?");
      expect(plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "candidate")).toHaveLength(3);
      expect(plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "combined")).toHaveLength(1);
      expect(plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "breakdown")).toHaveLength(1);
    });

    it("this month vs last month on one metric: two row-sets, never one merged list with duplicate labels", async () => {
      mockCandles();
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [
          { table: "sales_sku_day", metric: "sku_units", filters: candle, dateRange: { lastNDays: 30 } },
          { table: "sales_sku_day", metric: "sku_units", filters: candle, dateRange: { lastNDays: 30, offsetDays: 30 } },
        ],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "Belly Pot Candle units, last 30 days vs the 30 before?");
      expect(plan.metricCalls).toHaveLength(8);
      const groupIds = new Set(plan.metricCalls.map((c) => c.valueDiscoveryCandidate!.groupId));
      expect(groupIds.size).toBe(2);
      for (const id of groupIds) {
        const rows = plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.groupId === id);
        expect(new Set(rows.map((c) => JSON.stringify(c.dateRange))).size).toBe(1);
        expect(rows.filter((c) => c.valueDiscoveryCandidate!.kind === "combined")).toHaveLength(1);
      }
    });

    it("a breakdown that does not fit the budget is disclosed, never dropped silently — per-product rows come first", async () => {
      mockCandles();
      const byStore = (metric: string): MetricCall => ({ table: "sales_sku_day", metric, dimension: ["store_id"], filters: candle, dateRange: { mtd: true } });
      const p: PlannerResult = { ...basePlan, metricCalls: [byStore("m1"), byStore("m2"), byStore("m3")] };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "Belly Pot Candle m1, m2, m3 by store this month?");
      // 3 groups x (3 + 1) = 12 fills the budget: every candidate row runs, no breakdown fits.
      expect(plan.metricCalls).toHaveLength(12);
      expect(plan.metricCalls.filter((c) => c.valueDiscoveryCandidate!.kind === "candidate")).toHaveLength(9);
      expect(plan.metricCalls.some((c) => c.valueDiscoveryCandidate!.kind === "breakdown")).toBe(false);
      expect(plan.valueDiscoveryDisclosures).toHaveLength(3);
      expect(plan.valueDiscoveryDisclosures![0]).toMatch(/haven't split .* by store id for the three products matching "Belly Pot Candle"/);
    });

    it("a breakdown by the product's own id or name is not a breakdown — the per-product rows already are it", async () => {
      mockCandles();
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "sales_sku_day", metric: "sku_units", dimension: ["sku_id"], filters: candle, dateRange: { mtd: true } }],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "Belly Pot Candle units this month?");
      expect(plan.metricCalls).toHaveLength(4);
      expect(plan.metricCalls.some((c) => c.valueDiscoveryCandidate!.kind === "breakdown")).toBe(false);
      expect(plan.valueDiscoveryDisclosures).toBeUndefined();
    });

    it("falls back to value+id when the attribute fetch errors — never breaks the answer", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
          ],
        }),
      );
      mDescribe.mockResolvedValue({ error: "data service unreachable: ECONNREFUSED" });
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "Belly Pot Candle" }] }],
      };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-01");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-08");
      expect(plan.valueDiscoveryNotes![0]).toMatch(/ask which one/i);
      expect(trace.some((t) => t.ok === false && t.note?.includes("ECONNREFUSED"))).toBe(true);
    });

    it("falls back to value+id when the description rows don't cover every candidate", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "sku_id",
          candidates: [
            { value: "Belly Pot Candle - Pink", id: "sku-candles-01", score: 0.9543 },
            { value: "Belly Pot Candle - Pink", id: "sku-candles-08", score: 0.9543 },
          ],
        }),
      );
      // Only one of the two candidates came back — incomplete, must not guess.
      mDescribe.mockResolvedValue(describeResult({ candidates: [{ id: "sku-candles-01", subcategory: "soy-candle", list_price: 669, character_ip: null, discontinued_date: null, occasion_tag: null }] }));
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "products", metric: "m", filters: [{ column: "sku_name", op: "eq", value: "Belly Pot Candle" }] }],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-01");
      expect(plan.valueDiscoveryNotes![0]).toContain("sku-candles-08");
    });

    it("a non-SKU ambiguous column never calls describeCandidates and uses plain values when they already differ", async () => {
      mSearch.mockResolvedValue(
        searchResult({
          idColumn: "store_id",
          table: "dim_store",
          column: "store_name",
          candidates: [
            { value: "Jayanagar", id: "s1", score: 0.95 },
            { value: "Jayanagar Extension", id: "s9", score: 0.93 },
          ],
        }),
      );
      // delivery_status is a real, directly-declared string column of sales_line
      // (store_id itself is SKIP_COLUMNS'd) — the mocked search result's shape
      // above is what matters for this test, not which real column triggered it.
      const p: PlannerResult = {
        ...basePlan,
        metricCalls: [{ table: "sales_line", metric: "bill_count", filters: [{ column: "delivery_status", op: "eq", value: "Jaynagar" }] }],
      };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(mDescribe).not.toHaveBeenCalled();
      expect(plan.valueDiscoveryNotes![0]).toContain('"Jayanagar"');
      expect(plan.valueDiscoveryNotes![0]).toContain('"Jayanagar Extension"');
      expect(plan.valueDiscoveryNotes![0]).not.toContain("s1");
      expect(plan.valueDiscoveryNotes![0]).not.toContain("s9");
    });
  });

  // Answer-first (17-Sep): case 1 (exact) vs case 2 (one approximate match,
  // still substituted, but with a deterministic plain-words disclosure) vs
  // the BORDERLINE carve-out (still asks, same as before).
  describe("approximate-match disclosure", () => {
    it("an EXACT match (score 1) substitutes with no disclosure", async () => {
      mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "Koramangala", id: "s2", score: 1 }], idColumn: "store_id" }));
      const p: PlannerResult = { ...basePlan, tables: ["v4_trading_day"], metricCalls: [{ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_name", op: "eq", value: "Koramangala" }] }] };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(plan.metricCalls[0]!.filters).toEqual([{ column: "store_id", op: "eq", value: "s2" }]);
      expect(plan.valueDiscoveryDisclosures).toBeUndefined();
    });

    it("an APPROXIMATE match well above the confidence floor substitutes AND discloses — the disc-01 case", async () => {
      mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "Koramangala", id: "s2", score: 0.9618 }], idColumn: "store_id" }));
      const p: PlannerResult = { ...basePlan, tables: ["v4_trading_day"], metricCalls: [{ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_name", op: "eq", value: "Koramangla" }] }] };
      const { plan } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      // Substituted AND answerable — no dropped call, no clarifying question.
      expect(plan.metricCalls[0]!.filters).toEqual([{ column: "store_id", op: "eq", value: "s2" }]);
      expect(plan.valueDiscoveryNotes).toBeUndefined();
      expect(plan.valueDiscoveryDisclosures).toEqual(["I read 'Koramangla' as Koramangala — the closest store name match."]);
    });

    it("a BORDERLINE score (just above the confidence floor) still asks instead of guessing", async () => {
      mSearch.mockResolvedValue(searchResult({ candidates: [{ value: "Koramangala", id: "s2", score: 0.91 }], idColumn: "store_id" }));
      const p: PlannerResult = { ...basePlan, tables: ["v4_trading_day"], metricCalls: [{ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_name", op: "eq", value: "Koramangla" }] }] };
      const { plan, trace } = await applyValueDiscovery(p, 3, 1500, 0, "irrelevant question text");
      expect(plan.metricCalls).toEqual([]); // dropped — nothing guessed
      expect(plan.valueDiscoveryDisclosures).toBeUndefined();
      expect(plan.valueDiscoveryNotes).toHaveLength(1);
      expect(plan.valueDiscoveryNotes![0]).toMatch(/possible but not confident/i);
      expect(trace.some((t) => t.note?.startsWith("borderline:"))).toBe(true);
    });
  });
});

describe("buildAmbiguousSkuDisclosure", () => {
  const tag = (over: Partial<NonNullable<MetricCall["valueDiscoveryCandidate"]>> = {}): NonNullable<MetricCall["valueDiscoveryCandidate"]> => ({
    groupId: "g1",
    label: "the soy candle (₹669)",
    kind: "candidate",
    originalQuery: "Belly Pot Candle",
    matchedCount: 3,
    shownCount: 3,
    ...over,
  });
  const result = (call: Partial<MetricCall>, over: Partial<MetricResult> = {}): MetricResult => ({ call: { table: "products", ...call } as MetricCall, status: "ok", value: 0, label: "sku_units", ...over });

  it("returns null when nothing is tagged (every ordinary question)", () => {
    expect(buildAmbiguousSkuDisclosure([result({}, { value: 42 })])).toBeNull();
  });

  it("builds the real per-candidate table + total from gathered values — the disc-02 case", () => {
    const gathered: MetricResult[] = [
      result({ valueDiscoveryCandidate: tag({ label: "the soy candle (₹669)" }) }, { value: 812, label: "sku_units" }),
      result({ valueDiscoveryCandidate: tag({ label: "the Hello Kitty wax melt set (₹1,089)" }) }, { value: 391, label: "sku_units" }),
      result({ valueDiscoveryCandidate: tag({ label: "the votive trio (₹259, discontinued)" }) }, { value: 0, label: "sku_units", status: "ok" }),
      result({ valueDiscoveryCandidate: tag({ kind: "combined", label: "Combined total" }) }, { value: 1203, label: "sku_units" }),
    ];
    const out = buildAmbiguousSkuDisclosure(gathered);
    expect(out).toBe(
      "- the soy candle (₹669): 812\n" +
        "- the Hello Kitty wax melt set (₹1,089): 391\n" +
        "- the votive trio (₹259, discontinued): 0\n" +
        "- Combined total: 1,203\n\n" +
        "'Belly Pot Candle' matched three products, so I've shown each and the total — tell me if you meant just one.",
    );
  });

  it("says 'not available' for a candidate the executor genuinely could not compute (status !== ok) — never a guessed number", () => {
    const gathered: MetricResult[] = [
      result({ valueDiscoveryCandidate: tag() }, { value: 812 }),
      result({ valueDiscoveryCandidate: tag({ label: "the votive trio (discontinued)" }) }, { status: "NOT_COMPUTABLE", value: null, reason: "no rows" }),
    ];
    expect(buildAmbiguousSkuDisclosure(gathered)).toContain("the votive trio (discontinued): not available");
  });

  it("shows 0, not 'not available', when the call SUCCEEDED but matched zero rows (17-Sep review fix — live bug)", () => {
    // status: "ok" + value: null is a real, executed query that matched
    // nothing (SUM/COUNT over zero rows) — additive, so 0 is the honest
    // reading, never "not available" for a call that actually ran.
    const gathered: MetricResult[] = [result({ valueDiscoveryCandidate: tag({ label: "the votive trio (₹259, discontinued)" }) }, { status: "ok", value: null })];
    const out = buildAmbiguousSkuDisclosure(gathered)!;
    expect(out).toContain("the votive trio (₹259, discontinued): 0");
    expect(out).not.toContain("not available");
  });

  it("an error status with a stray non-null value still reads 'not available' — status decides, never the value", () => {
    const gathered: MetricResult[] = [result({ valueDiscoveryCandidate: tag() }, { status: "error", value: 999, reason: "data service unreachable" })];
    expect(buildAmbiguousSkuDisclosure(gathered)).toContain("the soy candle (₹669): not available");
  });

  it("notes the cap when more candidates matched than were shown", () => {
    const gathered: MetricResult[] = [result({ valueDiscoveryCandidate: tag({ matchedCount: 7, shownCount: 5 }) }, { value: 1 })];
    expect(buildAmbiguousSkuDisclosure(gathered)).toContain("showing the top 5 of 7 by match score");
  });

  it("groups several ambiguous SKU filters in one plan into separate blocks", () => {
    const gathered: MetricResult[] = [
      result({ valueDiscoveryCandidate: tag({ groupId: "g1", originalQuery: "Belly Pot Candle" }) }, { value: 1 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g2", originalQuery: "Scented Fruits" }) }, { value: 2 }),
    ];
    const out = buildAmbiguousSkuDisclosure(gathered)!;
    expect(out).toContain("Belly Pot Candle");
    expect(out).toContain("Scented Fruits");
    expect(out.split("\n\n")).toHaveLength(4); // 2 blocks x (list + closing line)
  });

  // 17-Sep, ask-value-discovery-multi-metric: the live bug, at the
  // rendering level — two DIFFERENT metrics (same originalQuery, same
  // matchedCount/shownCount, but DIFFERENT groupId + metricLabel) must
  // render as two labelled sub-blocks under ONE shared closing line, with
  // BOTH combined totals present — never merged, never a dropped total.
  it("two different metrics sharing one ambiguous value render as separate labelled blocks with ONE closing line and BOTH combined totals", () => {
    const gathered: MetricResult[] = [
      result({ valueDiscoveryCandidate: tag({ groupId: "g-units", metricLabel: "Units Sold", label: "the soy candle (₹669)" }) }, { value: 1151 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g-units", metricLabel: "Units Sold", label: "the Hello Kitty wax melt set (₹1,089)" }) }, { value: 844 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g-units", metricLabel: "Units Sold", kind: "combined", label: "Combined total" }) }, { value: 1995 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g-sales", metricLabel: "Net Sales (₹)", label: "the soy candle (₹669)" }) }, { value: 552148 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g-sales", metricLabel: "Net Sales (₹)", label: "the Hello Kitty wax melt set (₹1,089)" }) }, { value: 698287 }),
      result({ valueDiscoveryCandidate: tag({ groupId: "g-sales", metricLabel: "Net Sales (₹)", kind: "combined", label: "Combined total" }) }, { value: 1250435 }),
    ];
    const out = buildAmbiguousSkuDisclosure(gathered)!;
    // Both metric sub-headings present, and appear before their own rows.
    expect(out.indexOf("Units Sold:")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("Net Sales (₹):")).toBeGreaterThan(out.indexOf("Units Sold:"));
    // BOTH combined totals present — the live bug dropped one.
    expect(out).toContain("Combined total: 1,995");
    expect(out).toContain("Combined total: 12,50,435");
    // Exactly ONE closing line — not one per metric.
    expect(out.match(/matched three products/g)).toHaveLength(1);
    expect(out.match(/tell me if you meant just one/g)).toHaveLength(1);
  });

  // 17-Sep, ask-value-discovery-breakdown.
  it("one metric over two periods renders two headed blocks named by period, each with its own total", () => {
    const cur = { lastNDays: 30 };
    const prior = { lastNDays: 30, offsetDays: 30 };
    const gathered: MetricResult[] = [
      result({ dateRange: cur, valueDiscoveryCandidate: tag({ groupId: "g-cur", metricLabel: "Units Sold" }) }, { value: 1151 }),
      result({ dateRange: cur, valueDiscoveryCandidate: tag({ groupId: "g-cur", metricLabel: "Units Sold", kind: "combined", label: "Combined total" }) }, { value: 1995, window: { start: "2026-07-10", end: "2026-08-08" } }),
      result({ dateRange: prior, valueDiscoveryCandidate: tag({ groupId: "g-prior", metricLabel: "Units Sold" }) }, { value: 900 }),
      result({ dateRange: prior, valueDiscoveryCandidate: tag({ groupId: "g-prior", metricLabel: "Units Sold", kind: "combined", label: "Combined total" }) }, { value: 1500, window: { start: "2026-06-10", end: "2026-07-09" } }),
    ];
    const out = buildAmbiguousSkuDisclosure(gathered)!;
    expect(out).toContain("Units Sold (2026-07-10 → 2026-08-08):");
    expect(out).toContain("Units Sold (2026-06-10 → 2026-07-09):");
    expect(out).toContain("Combined total: 1,995");
    expect(out).toContain("Combined total: 1,500");
  });

  it("a breakdown result is narrated by the answer, never printed as a candidate row", () => {
    const gathered: MetricResult[] = [
      result({ valueDiscoveryCandidate: tag() }, { value: 5 }),
      result({ valueDiscoveryCandidate: tag({ kind: "combined", label: "Combined total" }) }, { value: 9 }),
      result({ dimension: ["store_id"], valueDiscoveryCandidate: tag({ kind: "breakdown", label: "Net Sales by store id" }) }, { value: null, series: [{ store_id: "s2", value: 9 }] }),
    ];
    const out = buildAmbiguousSkuDisclosure(gathered)!;
    expect(out).not.toContain("by store id");
    expect(out.match(/^- /gm)).toHaveLength(2);
  });
});

// 17-Sep review fix, defect 1: the answer model's own prose sometimes still
// names a candidate by its literal sku_id despite the plan-time hint —
// finalize()'s deterministic last-resort guard.
describe("redactCandidateIds", () => {
  const tag = (over: Partial<NonNullable<MetricCall["valueDiscoveryCandidate"]>> = {}): NonNullable<MetricCall["valueDiscoveryCandidate"]> => ({
    groupId: "g1",
    label: "the soy candle (₹669)",
    kind: "candidate",
    originalQuery: "Belly Pot Candle",
    matchedCount: 3,
    shownCount: 3,
    id: "sku-candles-01",
    ...over,
  });
  const result = (call: Partial<MetricCall>): MetricResult => ({ call: { table: "products", ...call } as MetricCall, status: "ok", value: 1, label: "sku_units" });

  it("replaces a known candidate id with its bare (no-parenthetical) description", () => {
    const gathered = [result({ valueDiscoveryCandidate: tag() })];
    const out = redactCandidateIds("Driven by sku-candles-01 with strong volume.", gathered);
    expect(out).toBe("Driven by the soy candle with strong volume.");
  });

  it("replaces every occurrence, and several different known ids in the same text", () => {
    const gathered = [
      result({ valueDiscoveryCandidate: tag({ id: "sku-candles-01", label: "the soy candle (₹669)" }) }),
      result({ valueDiscoveryCandidate: tag({ id: "sku-candles-08", label: "the Hello Kitty wax melt set (₹1,089)" }) }),
    ];
    const out = redactCandidateIds("sku-candles-01 led, then sku-candles-08, then sku-candles-01 again.", gathered);
    expect(out).toBe("the soy candle led, then the Hello Kitty wax melt set, then the soy candle again.");
  });

  it("never touches text that names no known candidate id — a no-op on every ordinary answer", () => {
    const text = "Koramangala generated ₹78.4L in net sales.";
    expect(redactCandidateIds(text, [])).toBe(text);
    expect(redactCandidateIds(text, [result({})])).toBe(text);
  });

  it("only replaces ids THIS run's tagged candidates actually cover — an unrelated id-shaped substring is untouched", () => {
    const gathered = [result({ valueDiscoveryCandidate: tag({ id: "sku-candles-01" }) })];
    // "sku-candles-99" is not among the tagged candidates — must survive verbatim.
    expect(redactCandidateIds("See also sku-candles-99 for context.", gathered)).toBe("See also sku-candles-99 for context.");
  });

  it("redactCandidateIdsDeep names candidates in table rows too, leaving numbers and other strings alone (17-Sep live check)", () => {
    const gathered = [
      result({ valueDiscoveryCandidate: tag({ id: "sku-candles-01", label: "the soy candle (₹669)" }) }),
      result({ valueDiscoveryCandidate: tag({ id: "sku-candles-08", label: "the Hello Kitty wax melt set (₹1,089)" }) }),
    ];
    const table = [
      { "SKU Variant": "sku-candles-01", "Last 30 Days": 3197 },
      { "SKU Variant": "sku-candles-08", "Last 30 Days": 2390 },
      { "SKU Variant": "Total Belly Pot Candles", "Last 30 Days": 5587 },
    ];
    expect(redactCandidateIdsDeep(table, gathered)).toEqual([
      { "SKU Variant": "the soy candle", "Last 30 Days": 3197 },
      { "SKU Variant": "the Hello Kitty wax melt set", "Last 30 Days": 2390 },
      { "SKU Variant": "Total Belly Pot Candles", "Last 30 Days": 5587 },
    ]);
    expect(redactCandidateIdsDeep(table, [])).toBe(table);
  });

  it("ignores the combined row (no single id to redact)", () => {
    const gathered = [result({ valueDiscoveryCandidate: tag({ kind: "combined", label: "Combined total", id: undefined }) })];
    const text = "Combined total across variants.";
    expect(redactCandidateIds(text, gathered)).toBe(text);
  });
});
