/**
 * metric-tool.ts × dependent plan steps (T7, ASK_PLAN_DEPENDENT_STEPS): a
 * call whose filter takes its value list from an EARLIER call's rows.
 * Covers the structural check (flag, op, value+valueFrom, forward/self
 * reference, limit), the ordered execution (the dependent request goes out
 * only after its dependency answered, carrying the substituted `in` list;
 * independent calls still start together), the failure shapes (a failed /
 * not-computable / scalar dependency → plan error naming the step; an EMPTY
 * dependency → an honest empty result and NO request), the cap, the result
 * bookkeeping (`call` is the ORIGINAL, `resolvedFrom` the step and count, the
 * label names the step) and the offset-twin guard. Bare fetch mocked, no
 * data service — same pattern as metric-tool.upload.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// The flag is read at module load — set it BEFORE the module is imported.
process.env.ASK_PLAN_DEPENDENT_STEPS = "on";
const on = await import("./metric-tool.js");
const { _testResetCache } = await import("./dimension-resolver.js");
const storesModule = await import("./stores.js");
type MetricCall = import("./metric-tool.js").MetricCall;
type MetricResult = import("./metric-tool.js").MetricResult;

const { executeMetricCalls, checkDependentSteps, checkFilterValues, attachOffsetComparisons, MAX_DEPENDENT_VALUES, describeFilter } = on;

/** Step 0 of the worked example: the 5 SKUs whose net sales grew the most. */
const ranking: MetricCall = {
  table: "sales_sku_day",
  metric: "sku_net_sales",
  dimension: ["sku_id"],
  dateRange: { lastNDays: 30 },
  topKByChange: { compareOffsetDays: 30, direction: "increase", k: 5 },
};
/** Step 1: their days of cover, filtered by step 0's rows. */
const dependent: MetricCall = {
  table: "v4_inventory_snapshot",
  metric: "days_of_cover",
  dimension: ["sku_id"],
  filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id" } }],
};
/** What the data service returns for the ranking step — decorated rows, the raw key first. */
const rankingRows = [
  { sku_id: "sku-candles-01", _name: "Soy Candle", value: 900, prior: 300, change: 600 },
  { sku_id: "sku-bags-04", _name: "Tote", value: 700, prior: 250, change: 450 },
  { sku_id: "sku-mugs-02", _name: "Mug", value: 500, prior: 200, change: 300 },
];

type Body = Record<string, any>;
function bodyOf(init: RequestInit | undefined): Body {
  return JSON.parse(String(init?.body ?? "{}"));
}

/** A fetch that answers from a per-request function, recording every body in order. */
function fetchAnswering(answer: (body: Body, n: number) => { ok?: boolean; status?: number; json: unknown }) {
  const bodies: Body[] = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = bodyOf(init);
    bodies.push(body);
    const a = answer(body, bodies.length - 1);
    return { ok: a.ok ?? true, status: a.status ?? 200, json: async () => a.json };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, bodies };
}

const okRanking = { status: "ok", series: rankingRows, meta: { window: { start: "2026-07-10", end: "2026-08-08" } } };

describe("checkDependentSteps — the structural check", () => {
  it("an independent plan has no dependencies; a backward reference lists its dependency once", () => {
    expect(checkDependentSteps([ranking])).toEqual([{ on: [] }]);
    const twice: MetricCall = {
      ...dependent,
      filters: [...dependent.filters!, { column: "store_id", op: "in", valueFrom: { call: 0, column: "store_id" } }],
    };
    expect(checkDependentSteps([ranking, twice])).toEqual([{ on: [] }, { on: [0] }]);
  });

  it("a forward reference and a self reference are plan errors, never something to wait on", () => {
    const [self] = checkDependentSteps([{ ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id" } }] }]);
    expect((self as { error: string }).error).toMatch(/valueFrom\.call 0 must name an EARLIER call than this one \(call 0\)/);
    const [, fwd] = checkDependentSteps([ranking, { ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: 2, column: "sku_id" } }] }]);
    expect((fwd as { error: string }).error).toMatch(/valueFrom\.call 2 must name an EARLIER call than this one \(call 1\)/);
    const [, neg] = checkDependentSteps([ranking, { ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: -1, column: "sku_id" } }] }]);
    expect((neg as { error: string }).error).toMatch(/0-based index of an earlier call/);
  });

  it('needs op "in", no literal value beside it, a column, and a limit within the cap', () => {
    const err = (f: MetricCall["filters"]) => (checkDependentSteps([ranking, { ...dependent, filters: f }])[1] as { error: string }).error;
    expect(err([{ column: "sku_id", op: "eq", valueFrom: { call: 0, column: "sku_id" } }])).toMatch(/valueFrom needs "op": "in" \(got "eq"\) — the earlier step's rows/);
    expect(err([{ column: "sku_id", op: "in", value: ["a"], valueFrom: { call: 0, column: "sku_id" } }])).toMatch(/either "value" or "valueFrom", not both/);
    expect(err([{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "" } }])).toMatch(/valueFrom\.column must name a column of step 1 \[d0\]'s rows/);
    expect(err([{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id", limit: 0 } }])).toMatch(new RegExp(`limit must be an integer from 1 to ${MAX_DEPENDENT_VALUES}`));
    expect(err([{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id", limit: MAX_DEPENDENT_VALUES + 1 } }])).toMatch(/limit must be an integer/);
    // populationFilters and rawSpec.filters are checked too, named by where they live.
    const pop = checkDependentSteps([ranking, { ...dependent, includeZeros: true, populationFilters: [{ column: "sku_id", op: "eq", valueFrom: { call: 0, column: "sku_id" } }] }])[1] as { error: string };
    expect(pop.error).toMatch(/^populationFilters filter on sku_id: valueFrom needs "op": "in"/);
    const raw = checkDependentSteps([ranking, { table: "sales_sku_day", rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "units", filters: [{ column: "sku_id", op: "in", valueFrom: { call: 1, column: "sku_id" } }] } }])[1] as { error: string };
    expect(raw.error).toMatch(/^rawSpec\.filters filter on sku_id: valueFrom\.call 1 must name an EARLIER call/);
  });
});

describe("executeMetricCalls — dependent steps run after their dependency", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("runs the ranking first and sends the dependent call with the substituted `in` list (no valueFrom on the wire)", async () => {
    const { bodies } = fetchAnswering((body) => (body.topKByChange ? { json: okRanking } : { json: { status: "ok", series: [{ sku_id: "sku-candles-01", value: 41.2 }] } }));
    const [r0, r1] = await executeMetricCalls([ranking, dependent]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.topKByChange).toEqual({ compareOffsetDays: 30, direction: "increase", k: 5 });
    expect(bodies[1]!.filters).toEqual([{ column: "sku_id", op: "in", value: ["sku-candles-01", "sku-bags-04", "sku-mugs-02"] }]);
    expect(JSON.stringify(bodies[1])).not.toContain("valueFrom");
    expect(r0!.status).toBe("ok");
    expect(r1!.status).toBe("ok");
    // The result keeps the ORIGINAL planned call — valueFrom intact, no id list — plus the step bookkeeping.
    expect(r1!.call).toBe(dependent);
    expect(r1!.call.filters![0]!.value).toBeUndefined();
    expect(r1!.resolvedFrom).toEqual({ call: 0, count: 3 });
    // The label names the step and the count, never the ids.
    expect(r1!.label).toContain("v4_inventory_snapshot.days_of_cover by sku_id where sku_id in the 3 values step 1 [d0] returned");
    expect(r1!.label).not.toContain("sku-candles-01");
    // The ranking step is untouched by any of this.
    expect(r0!.resolvedFrom).toBeUndefined();
  });

  it("reads the RAW dimension key, dedupes it and ignores decorated fields and blanks", async () => {
    const rows = [
      { sku_id: "a", _name: "Alpha", value: 1 },
      { sku_id: "a", _name: "Alpha again", value: 1 },
      { sku_id: "", _name: "blank", value: 1 },
      { sku_id: null, _name: "null", value: 1 },
      { sku_id: "b", _name: "Beta", value: 1 },
    ];
    const { bodies } = fetchAnswering((body) => (body.topKByChange ? { json: { status: "ok", series: rows } } : { json: { status: "ok", value: 1 } }));
    const [, r1] = await executeMetricCalls([ranking, { ...dependent, dimension: undefined }]);
    expect(bodies[1]!.filters[0].value).toEqual(["a", "b"]);
    expect(r1!.resolvedFrom).toEqual({ call: 0, count: 2 });
  });

  it("a rawSpec.filters reference is substituted inside spec.filters, valueFrom stripped", async () => {
    const dep: MetricCall = {
      table: "sales_sku_day",
      rawSpec: { table: "sales_sku_day", aggregation: "SUM", column: "units", filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id" } }] },
      dateRange: { lastNDays: 7 },
    };
    const { bodies } = fetchAnswering((body) => (body.topKByChange ? { json: okRanking } : { json: { status: "ok", value: 12 } }));
    const [, r1] = await executeMetricCalls([ranking, dep]);
    expect(r1!.status).toBe("ok");
    expect(bodies[1]!.spec.filters).toEqual([{ column: "sku_id", op: "in", value: ["sku-candles-01", "sku-bags-04", "sku-mugs-02"] }]);
    expect(JSON.stringify(bodies[1])).not.toContain("valueFrom");
    expect(r1!.call).toBe(dep);
    expect(r1!.resolvedFrom).toEqual({ call: 0, count: 3 });
  });

  it("a forward reference is a plan error and that call never reaches the network; the other calls still run", async () => {
    const { bodies } = fetchAnswering(() => ({ json: okRanking }));
    const bad: MetricCall = { ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: 1, column: "sku_id" } }] };
    const [r0, r1] = await executeMetricCalls([ranking, bad]);
    expect(r0!.status).toBe("ok");
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/valueFrom\.call 1 must name an EARLIER call than this one \(call 1\)/);
    expect(bodies).toHaveLength(1);
  });

  it("a FAILED dependency makes the dependent call a plan error naming the step, with no request sent", async () => {
    const { bodies } = fetchAnswering(() => ({ ok: false, status: 400, json: { detail: "unknown column 'nope'" } }));
    const [r0, r1] = await executeMetricCalls([ranking, dependent]);
    expect(r0!.status).toBe("error");
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/filter on sku_id: step 1 \[d0\] failed \(unknown column 'nope'\), so this step could not be filtered by its rows — fix that step first/);
    expect(bodies).toHaveLength(1);
  });

  it("a NOT_COMPUTABLE dependency reads the same way", async () => {
    const { bodies } = fetchAnswering(() => ({ json: { status: "NOT_COMPUTABLE", reason: "no source yet" } }));
    const [, r1] = await executeMetricCalls([ranking, dependent]);
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/step 1 \[d0\] was not computable \(no source yet\)/);
    expect(bodies).toHaveLength(1);
  });

  it("a dependency that returned a single figure (no rows) is a plan error asking for a dimension", async () => {
    const scalar: MetricCall = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } };
    const dep: MetricCall = { table: "v4_trading_day", metric: "bills", filters: [{ column: "store_id", op: "in", valueFrom: { call: 0, column: "store_id" } }], dateRange: { lastNDays: 1 } };
    const { bodies } = fetchAnswering(() => ({ json: { status: "ok", value: 100 } }));
    const [, r1] = await executeMetricCalls([scalar, dep]);
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/step 1 \[d0\] returned a single figure, not rows — give it "dimension": \["store_id"\]/);
    expect(bodies).toHaveLength(1);
  });

  it("an EMPTY dependency yields an honest empty result — NOT a call against the whole table", async () => {
    const { bodies } = fetchAnswering(() => ({ json: { status: "ok", series: [] } }));
    const [r0, r1] = await executeMetricCalls([ranking, dependent]);
    expect(r0!.status).toBe("ok");
    expect(bodies).toHaveLength(1); // the dependent call was never sent
    expect(r1!.status).toBe("ok");
    expect(r1!.series).toEqual([]);
    expect(r1!.value).toBeUndefined();
    expect(r1!.call).toBe(dependent);
    expect(r1!.resolvedFrom).toEqual({ call: 0, count: 0 });
    expect(r1!.label).toContain("where sku_id in the 0 values step 1 [d0] returned");
    expect(r1!.label).toContain("— step 1 [d0] returned no rows, so nothing to filter by");
    // A scalar dependent (no dimension) reads `value: null` instead of an empty series.
    const [, s1] = await executeMetricCalls([ranking, { ...dependent, dimension: undefined }]);
    expect(s1!.status).toBe("ok");
    expect(s1!.value).toBeNull();
    expect(s1!.series).toBeUndefined();
  });

  it("a column that is on none of the dependency's rows is a plan error listing the row keys", async () => {
    const { bodies } = fetchAnswering(() => ({ json: okRanking }));
    const [, r1] = await executeMetricCalls([ranking, { ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "store_id" } }] }]);
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/"store_id" is not a column of step 1 \[d0\]'s rows — its columns are: sku_id, value, prior, change/);
    expect(bodies).toHaveLength(1);
  });

  it("more distinct values than the limit (or the default cap) is a plan error naming the cap, with no request sent", async () => {
    const { bodies } = fetchAnswering(() => ({ json: okRanking }));
    const [, capped] = await executeMetricCalls([ranking, { ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id", limit: 2 } }] }]);
    expect(capped!.status).toBe("error");
    expect(capped!.errorKind).toBe("plan");
    expect(capped!.reason).toMatch(/step 1 \[d0\] returned 3 distinct sku_id values, over the 2 this step may filter by — bound the step with topKByChange or a preAggregate\.topK/);
    expect(bodies).toHaveLength(1);

    const many = Array.from({ length: MAX_DEPENDENT_VALUES + 1 }, (_, i) => ({ sku_id: `sku-${i}`, value: i }));
    fetchAnswering(() => ({ json: { status: "ok", series: many } }));
    const [, overDefault] = await executeMetricCalls([ranking, dependent]);
    expect(overDefault!.status).toBe("error");
    expect(overDefault!.reason).toMatch(new RegExp(`returned ${MAX_DEPENDENT_VALUES + 1} distinct sku_id values, over the ${MAX_DEPENDENT_VALUES} this step may filter by`));
  });

  it("independent calls still start together; the dependent request waits for its dependency's answer", async () => {
    const pending: { body: Body; resolve: (v: unknown) => void }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((resolve) => {
            pending.push({ body: bodyOf(init), resolve });
          }),
      ),
    );
    const other: MetricCall = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } };
    const running = executeMetricCalls([ranking, other, dependent]);
    // Both independent requests are in flight before anything has answered…
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending.map((p) => p.body.topKByChange !== null)).toEqual([true, false]);
    // …and the dependent one has not been sent.
    expect(pending.some((p) => Array.isArray(p.body.filters) && p.body.filters.length)).toBe(false);
    // The unrelated call answering does not release it either.
    pending[1]!.resolve({ ok: true, json: async () => ({ status: "ok", value: 5 }) });
    await new Promise((r) => setTimeout(r, 10));
    expect(pending).toHaveLength(2);
    // Its dependency answering does.
    pending[0]!.resolve({ ok: true, json: async () => okRanking });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2]!.body.filters).toEqual([{ column: "sku_id", op: "in", value: ["sku-candles-01", "sku-bags-04", "sku-mugs-02"] }]);
    pending[2]!.resolve({ ok: true, json: async () => ({ status: "ok", series: [{ sku_id: "sku-candles-01", value: 40 }] }) });
    const [r0, r1, r2] = await running;
    expect([r0!.status, r1!.status, r2!.status]).toEqual(["ok", "ok", "ok"]);
    expect(r2!.resolvedFrom).toEqual({ call: 0, count: 3 });
  });

  it("checkFilterValues alone (a single-call caller) rejects an unresolved call reference and passes a resolved one", () => {
    const alone = checkFilterValues(dependent);
    expect((alone as { error: string }).error).toMatch(/valueFrom\.call names an earlier call of the same plan, which only executeMetricCalls can resolve/);
    const resolved = checkFilterValues({ ...dependent, filters: [{ ...dependent.filters![0]!, value: ["sku-candles-01"] }] });
    expect("error" in resolved).toBe(false);
  });
});

describe("attachOffsetComparisons — a dependent step and its dependency are never an offset pair", () => {
  const res = (partial: Partial<MetricResult> & { call: MetricCall }): MetricResult => ({ status: "ok", label: "t", ...partial }) as MetricResult;
  const cur: MetricCall = { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 1 } };
  const prior: MetricCall = { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 1, offsetDays: 7 } };

  it("the executed pair's ORIGINAL shapes differ (one carries the valueFrom filter), so they do not pair; a same-shape pair still does", () => {
    const step0 = res({ call: { table: "v4_trading_day", metric: "bills", dimension: ["store_id"], dateRange: { lastNDays: 1 }, topKByChange: { compareOffsetDays: 7, k: 3 } }, series: [{ store_id: "s1", value: 1 }] });
    const step1 = res({
      call: { table: "v4_trading_day", metric: "bills", filters: [{ column: "store_id", op: "in", valueFrom: { call: 0, column: "store_id" } }], dateRange: { lastNDays: 1, offsetDays: 7 } },
      value: 90,
      resolvedFrom: { call: 0, count: 3 },
    });
    const [a, b] = attachOffsetComparisons([step0, step1]);
    expect(a!.change).toBeUndefined();
    expect(b!.change).toBeUndefined();
    // Positive control: the plain current/prior pair pairs as before.
    const [c] = attachOffsetComparisons([res({ call: cur, value: 100 }), res({ call: prior, value: 80 })]);
    expect(c!.change).toBe(20);
  });

  it("the explicit guard: even identical shapes do not pair when one result says it was resolved from the other", () => {
    const [c] = attachOffsetComparisons([res({ call: cur, value: 100 }), res({ call: prior, value: 80, resolvedFrom: { call: 0, count: 3 } })]);
    expect(c!.change).toBeUndefined();
    const [, d] = attachOffsetComparisons([res({ call: prior, value: 80 }), res({ call: cur, value: 100, resolvedFrom: { call: 0, count: 3 } })]);
    expect(d!.change).toBeUndefined();
  });

  it("two dependent steps over the same window shifted — both filtered by the same step — DO pair: that is a real before/after", () => {
    const f = [{ column: "store_id", op: "in" as const, valueFrom: { call: 0, column: "store_id" } }];
    const step0 = res({ call: { table: "v4_trading_day", metric: "bills", dimension: ["store_id"], dateRange: { lastNDays: 1 }, topKByChange: { compareOffsetDays: 7, k: 3 } }, series: [{ store_id: "s1", value: 1 }] });
    const now = res({ call: { ...cur, filters: f }, value: 100, resolvedFrom: { call: 0, count: 3 } });
    const then = res({ call: { ...prior, filters: f }, value: 80, resolvedFrom: { call: 0, count: 3 } });
    const [, a] = attachOffsetComparisons([step0, now, then]);
    expect(a!.change).toBe(20);
    expect(a!.changePct).toBe(25);
  });
});

describe("describeFilter — a call reference", () => {
  it("names the step and the count once resolved, and the step alone before", () => {
    expect(describeFilter({ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id" }, value: ["a", "b"] })).toBe("sku_id in the 2 values step 1 [d0] returned");
    expect(describeFilter({ column: "sku_id", op: "in", valueFrom: { call: 2, column: "sku_id" } })).toBe("sku_id in the values step 3 [d2] returns");
  });
});

describe("dropCallsKeepingSteps — taking a call out of a plan that has steps", () => {
  const plain = (metric: string): MetricCall => ({ table: "v4_trading_day", metric, dimension: ["store_id"] });
  const stepOn = (call: number): MetricCall => ({ ...dependent, filters: [{ column: "sku_id", op: "in", valueFrom: { call, column: "sku_id" } }] });
  const refs = (calls: MetricCall[]) => calls.map((c) => (c.filters?.[0]?.valueFrom as { call?: number } | undefined)?.call ?? null);

  it("re-points a step at its dependency's new position when an earlier call goes", () => {
    // [dropped, ranking, step→1]  →  [ranking, step→0]
    const { calls, orphaned } = on.dropCallsKeepingSteps([plain("net_sales"), ranking, stepOn(1)], new Set([0]));
    expect(calls.map((c) => c.metric)).toEqual(["sku_net_sales", "days_of_cover"]);
    expect(refs(calls)).toEqual([null, 0]);
    expect(orphaned).toEqual([]);
    expect(on.checkDependentSteps(calls)).toEqual([{ on: [] }, { on: [0] }]);
  });

  it("drops a step whose dependency was removed, and the steps that hung off it", () => {
    const chained: MetricCall = { ...plain("bills"), filters: [{ column: "store_id", op: "in", valueFrom: { call: 1, column: "store_id" } }] };
    const { calls, orphaned } = on.dropCallsKeepingSteps([ranking, stepOn(0), chained, plain("net_sales")], new Set([0]));
    expect(calls.map((c) => c.metric)).toEqual(["net_sales"]);
    expect(orphaned).toEqual([1, 2]);
  });

  it("keeps the reference right for calls appended after the originals", () => {
    // value discovery appends its per-candidate calls at the end
    const { calls } = on.dropCallsKeepingSteps([plain("a"), plain("b"), ranking, plain("c"), stepOn(2)], new Set([0, 1]));
    expect(refs(calls)).toEqual([null, null, 0]);
  });

  it("rewrites references in rawSpec.filters and populationFilters too, and never mutates the plan", () => {
    const raw: MetricCall = {
      table: "sales_line",
      rawSpec: { table: "sales_line", aggregation: "SUM", column: "net_sales_inr", filters: [{ column: "sku_id", op: "in", valueFrom: { call: 1, column: "sku_id" } }] },
      populationFilters: [{ column: "sku_id", op: "in", valueFrom: { call: 1, column: "sku_id" } }],
      includeZeros: true,
      dimension: ["sku_id"],
    };
    const plan = [plain("a"), ranking, raw];
    const before = JSON.stringify(plan);
    const { calls } = on.dropCallsKeepingSteps(plan, new Set([0]));
    expect(calls[1]!.rawSpec!.filters![0]!.valueFrom).toEqual({ call: 0, column: "sku_id" });
    expect(calls[1]!.populationFilters![0]!.valueFrom).toEqual({ call: 0, column: "sku_id" });
    expect(JSON.stringify(plan)).toBe(before);
  });

  it("is the plain filter when the plan has no steps", () => {
    const plan = [plain("a"), plain("b"), plain("c")];
    const { calls, orphaned } = on.dropCallsKeepingSteps(plan, new Set([1]));
    expect(calls).toEqual([plan[0], plan[2]]);
    expect(orphaned).toEqual([]);
  });
});

describe("with ASK_PLAN_DEPENDENT_STEPS off", () => {
  it("a call reference in a plan is a plan error naming the flag, and nothing is sent", async () => {
    vi.resetModules();
    delete process.env.ASK_PLAN_DEPENDENT_STEPS;
    const off = await import("./metric-tool.js");
    process.env.ASK_PLAN_DEPENDENT_STEPS = "on";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const [r1] = await off.executeMetricCalls([dependent]);
    expect(r1!.status).toBe("error");
    expect(r1!.errorKind).toBe("plan");
    expect(r1!.reason).toMatch(/valueFrom\.call \(a step filtered by an earlier step's rows\) is not enabled — ASK_PLAN_DEPENDENT_STEPS is off/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(off.checkDependentSteps([ranking, dependent])[1]).toMatchObject({ error: expect.stringContaining("ASK_PLAN_DEPENDENT_STEPS is off") });
  });
});
