/**
 * Anomaly gate v2 — pure unit tests (.agents/specs/anomaly-gate-v2.md §10):
 * metric profiling from metadata, the candidate pool, slice resolution
 * (the LLM's picks are an input here — the call itself lives in graph.ts),
 * the rules triage, routing under both policies, the always-RCA overrides,
 * the B6 window resolution, and flag-off parity of the v1 check. No DB, no
 * data service (the executor is mocked where a call is made).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { executeMetricCalls, type MetricCall, type MetricDateRange, type MetricResult } from "./metric-tool.js";
import {
  computeAnomalyCheck,
  deriveKind,
  profileMetric,
  hasDeclaredTarget,
  candidateSliceDimensions,
  resolveSliceDimensions,
  questionNamedDimensions,
  triageByRules,
  routeGate,
  alwaysInvestigate,
  comparisonWindow,
  currentWindow,
  windowLabel,
  windowLength,
  shiftIso,
  anomalyCheckFromEvidence,
  gateBlock,
  MAX_SLICE_DIMENSIONS,
  type GateEvidence,
  type GateRow,
  type MetricProfile,
  type GateOutcome,
} from "./anomaly-gate.js";
import { SEMANTIC_LAYER, findJoinPath, type Aggregation, type MetricSpec, type TableDef } from "./semantic-layer/schema.js";

vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
const mockExec = vi.mocked(executeMetricCalls);
beforeEach(() => {
  mockExec.mockReset();
});

// ── helpers ──────────────────────────────────────────────────────────────────

const dated: TableDef = { name: "t", description: "", grain: "", useWhen: "", realSource: "x", dateColumn: "date", dimensions: ["store_id", "date"], columns: [], metrics: [], layer: "aggregate" };
const undated: TableDef = { ...dated, dateColumn: null };
const simple = (aggregation: Aggregation, extra: Partial<Extract<MetricSpec, { kind: "simple" }>> = {}): MetricSpec =>
  ({ kind: "simple", table: "x", aggregation, column: "v", ...extra }) as MetricSpec;

function row(partial: Partial<GateRow> & { level: GateRow["level"] }): GateRow {
  return {
    observed: 100,
    expected: 100,
    deviationPct: 0,
    test: "robust-z",
    statistic: 0,
    pValue: 1,
    pAdj: null,
    shareOfTotal: null,
    impact: 0,
    unit: "INR",
    volume: "ok",
    flagged: false,
    direction: "flat",
    baseline: { chosen: "seasonal", noiseBandPct: 5 },
    ...partial,
  };
}

const profile = (over: Partial<MetricProfile> = {}): MetricProfile => ({
  kind: "amount",
  additive: true,
  unit: "INR",
  seasonality: "weekly",
  floorPct: 4,
  minDenominator: 30,
  sliceBy: [],
  kindSource: "derived",
  kindReason: "SUM in INR",
  ...over,
});

function evidence(scope: Partial<GateRow>, rows: GateRow[] = [], over: Partial<GateEvidence> = {}): GateEvidence {
  return {
    metric: "v4_trading_day.net_sales",
    displayName: "Net Sales (₹)",
    profile: profile(),
    window: { start: "2026-08-08", end: "2026-08-08", n: 1 },
    scope: row({ level: "scope", shareOfTotal: 1, ...scope }),
    rows,
    slices: [{ dimension: "store_id", source: "declared", origin: "declared" }],
    status: "ok",
    calls: 2,
    ms: 10,
    ...over,
  };
}

// ── metric profile from metadata ─────────────────────────────────────────────

describe("deriveKind — from spec + unit, never from a name", () => {
  it("a SUM in a money unit is an amount", () => {
    expect(deriveKind(simple("SUM"), "INR", dated).kind).toBe("amount");
  });
  it("a SUM in a count-like unit, or COUNT/COUNT_DISTINCT, is a count", () => {
    expect(deriveKind(simple("SUM"), "bills", dated).kind).toBe("count");
    expect(deriveKind(simple("COUNT_DISTINCT"), "sessions", dated).kind).toBe("count");
    expect(deriveKind(simple("COUNT"), "whatever", dated).kind).toBe("count");
  });
  it("AVG / MEDIAN / percentiles are per-period statistics (average)", () => {
    expect(deriveKind(simple("MEDIAN"), "INR", dated).kind).toBe("average");
    expect(deriveKind(simple("P90"), "INR", dated).kind).toBe("average");
  });
  it("a table without a date axis, a registry/store_attr spec or latestOnly is a level", () => {
    expect(deriveKind(simple("SUM"), "INR", undated).kind).toBe("level");
    expect(deriveKind({ kind: "registry", fn: "dead_stock_value" }, "INR", dated).kind).toBe("level");
    expect(deriveKind({ kind: "store_attr", attr: "sqft" }, "sqft", dated).kind).toBe("level");
    expect(deriveKind(simple("SUM", { latestOnly: true }), "INR", dated).kind).toBe("level");
  });
  it("a ratio whose numerator is the denominator plus filters is a rate; any other ratio is a ratio of sums", () => {
    const den = simple("COUNT_DISTINCT", { column: "session" });
    const numr = simple("COUNT_DISTINCT", { column: "session", filters: [{ column: "event", op: "eq", value: "purchase" }] });
    expect(deriveKind({ kind: "ratio", numerator: numr, denominator: den }, "%", dated).kind).toBe("rate");
    expect(deriveKind({ kind: "ratio", numerator: simple("SUM", { column: "sales" }), denominator: simple("SUM", { column: "bills" }) }, "INR", dated).kind).toBe("ratio");
  });
});

describe("profileMetric — real semantic-layer metrics", () => {
  it("net_sales is an additive amount with weekly seasonality, the declared exclusions and the declared slice", () => {
    const p = profileMetric("v4_trading_day", "net_sales")!;
    expect(p.kind).toBe("amount");
    expect(p.additive).toBe(true);
    expect(p.seasonality).toBe("weekly");
    expect(p.calendarExclusions?.table).toBe("dim_date");
    expect(p.sliceBy).toEqual(["store_id"]);
  });
  it("bills is declared a count (the declaration wins over the SUM/unit derivation)", () => {
    const p = profileMetric("v4_trading_day", "bills")!;
    expect(p.kind).toBe("count");
    expect(p.kindSource).toBe("declared");
  });
  it("website_conversion_rate is a rate with a denominator floor", () => {
    const p = profileMetric("fact_web_event", "website_conversion_rate")!;
    expect(p.kind).toBe("rate");
    expect(p.minDenominator).toBe(30);
  });
  it("dead_stock_value is a level — a stock, no movement test", () => {
    expect(profileMetric("v4_inventory_current", "dead_stock_value")?.kind ?? profileMetric("v4_inventory_snapshot", "dead_stock_value")?.kind).toBe("level");
  });
  it("avg_bill_value is a ratio of sums", () => {
    expect(profileMetric("v4_trading_day", "avg_bill_value")!.kind).toBe("ratio");
  });
  it("a target counts as declared from anomalyProfile, an alert policy or the baseline rule", () => {
    expect(hasDeclaredTarget({ name: "m", displayName: "", formulaDescription: "", unit: "", baselineRule: "vs prior period", spec: simple("SUM") })).toBe(false);
    expect(hasDeclaredTarget({ name: "m", displayName: "", formulaDescription: "", unit: "", baselineRule: "vs the 60-day target", spec: simple("SUM") })).toBe(true);
    expect(hasDeclaredTarget({ name: "m", displayName: "", formulaDescription: "", unit: "", baselineRule: "", spec: simple("SUM"), anomalyProfile: { target: 5 } })).toBe(true);
  });
});

// ── candidate pool and slice resolution ──────────────────────────────────────

describe("candidateSliceDimensions — declared, join-reachable, metric-tree", () => {
  const pool = candidateSliceDimensions("v4_trading_day", "net_sales", "why did network sales fall");
  it("declares the table's own dimensions (aliases collapsed, grain and date excluded)", () => {
    const declared = pool.filter((c) => c.origin === "declared").map((c) => c.dimension);
    expect(declared).toContain("store_id");
    expect(declared).toContain("grain_level");
    expect(declared).not.toContain("date");
    expect(pool.filter((c) => c.dimension === "store_name")).toHaveLength(0);
  });
  it("includes one-hop join-reachable columns with origin 'join' (on a table with a REAL safe join — v4_trading_day itself has none)", () => {
    // v4_trading_day is store-day grain with no SKU/category axis of its own.
    // Before 16-Sep (fix/sales-line-join-path) "category" showed up here via
    // findJoinPath's old fallback proposing a fan-out join (store_id ->
    // sales_category_day, many categories per store) — a candidate the
    // executor would have refused at query time ("does not uniquely
    // determine"). The hardened fallback now correctly offers NOTHING for
    // v4_trading_day: there is no safe one-hop dimension from store-day grain.
    const join = pool.filter((c) => c.origin === "join").map((c) => c.dimension);
    expect(join).toEqual([]);
    // The mechanism itself still works on a table with a genuinely safe join:
    // sales_sku_day is SKU-grain, and its curated join to products
    // (sales_sku_day_to_products, added alongside this fix) makes "category"
    // a real one-hop dimension.
    const skuPool = candidateSliceDimensions("sales_sku_day", "sku_net_sales", "why did sku sales fall");
    const skuJoin = skuPool.filter((c) => c.origin === "join").map((c) => c.dimension);
    expect(skuJoin.length).toBeGreaterThan(0);
    expect(skuJoin).toContain("category");
  });
  it("a metric-tree dimension appears only when reachable from the primary table", () => {
    // net_sales' drivers include v4_inventory_snapshot.stockout_rate (sku_id
    // reachable? only via a join) and campaigns.incremental_revenue (campaign
    // dims are not reachable from the trading table).
    const tree = pool.filter((c) => c.origin === "metric-tree");
    for (const c of tree) {
      expect(c.via).toBeTruthy();
      const t = SEMANTIC_LAYER.tables["v4_trading_day"]!;
      expect(t.dimensions.includes(c.dimension) || c.via!.startsWith("v4_trading_day.") || Boolean(findJoin(c.dimension))).toBe(true);
    }
    const campaignDims = SEMANTIC_LAYER.tables["campaigns"]?.dimensions ?? [];
    for (const d of campaignDims) {
      if (!findJoin(d)) expect(pool.some((c) => c.dimension === d)).toBe(false);
    }
  });
  it("carries a cardinality when the column is an enum", () => {
    expect(pool.find((c) => c.dimension === "grain_level")?.cardinality).toBe(3);
  });
  it("never offers an identifier dimension without a declared roster (session, customer, client ids)", () => {
    const web = candidateSliceDimensions("fact_web_event", "website_conversion_rate", "why did web conversion fall").map((c) => c.dimension);
    for (const d of ["munim_session_id", "client_id", "customer_id"]) expect(web).not.toContain(d);
    expect(web).toContain("device_type");
    // store_id has a roster (entity-populations) and stays a slice.
    expect(pool.map((c) => c.dimension)).toContain("store_id");
  });
  it("never offers calendar attributes reached through the date column (is_payday_window, weekday, occasion_phase)", () => {
    const names = pool.map((c) => c.dimension);
    for (const d of ["is_payday_window", "weekday", "occasion_phase", "is_weekend", "is_holiday", "month"]) expect(names).not.toContain(d);
    // …and a prior naming one is dropped at resolution, not sliced.
    const out = resolveSliceDimensions({ question: "why", primary: { table: "v4_trading_day", metric: "net_sales" }, profile: profile(), pool, priors: ["is_payday_window"] });
    expect(out).toEqual([]);
  });
});

function findJoin(col: string) {
  return findJoinPath("v4_trading_day", col);
}

describe("resolveSliceDimensions — question, declared, LLM picks, priors; cap 4", () => {
  // sales_sku_day, not v4_trading_day: these tests need a real join-origin
  // ("category") and a second llm-pickable join dimension ("price_band") in
  // the pool to exercise picks/off-pool-rejection/priors. v4_trading_day
  // (store-day grain) no longer offers any join-origin dimension at all
  // post-16-Sep — see the "includes one-hop join-reachable columns" test
  // above — so it can't carry these cases any more; sales_sku_day's curated
  // join to products (sales_sku_day_to_products) makes it the table that
  // actually has what these tests need.
  const primary: MetricCall = { table: "sales_sku_day", metric: "sku_net_sales", dateRange: { lastNDays: 1 } };
  const pool = candidateSliceDimensions("sales_sku_day", "sku_net_sales", "");
  it("declared sliceBy is always included, and the LLM's picks are used alongside it (declared is an input, not a replacement)", () => {
    const out = resolveSliceDimensions({ question: "why did sales fall", primary, profile: profile({ sliceBy: ["store_id"] }), pool, picks: [{ dimension: "category", reason: "product mix" }] });
    expect(out.map((s) => [s.dimension, s.source])).toEqual([
      ["store_id", "declared"],
      ["category", "llm"],
    ]);
    expect(out[1]!.origin).toBe("join");
    expect(out[1]!.reason).toBe("product mix");
  });
  it("a question-named dimension is always included, first", () => {
    const out = resolveSliceDimensions({ question: "why did sales fall by category", primary, profile: profile({ sliceBy: ["store_id"] }), pool, picks: [] });
    expect(out[0]).toMatchObject({ dimension: "category", source: "question" });
    expect(out[1]).toMatchObject({ dimension: "store_id", source: "declared" });
    expect(questionNamedDimensions("sales per store this week", primary, pool)).toEqual(["store_id"]);
  });
  it("a dimension pinned by an equality filter is never a slice", () => {
    const pinned: MetricCall = { ...primary, filters: [{ column: "store_id", op: "eq", value: "s3" }] };
    const out = resolveSliceDimensions({ question: "why did Whitefield's sales fall by store", primary: pinned, profile: profile({ sliceBy: ["store_id"] }), pool, picks: [{ dimension: "store_id", reason: "x" }] });
    expect(out.some((s) => s.dimension === "store_id")).toBe(false);
  });
  it("an off-pool pick is rejected (dropped and logged)", () => {
    const out = resolveSliceDimensions({ question: "why", primary, profile: profile(), pool, picks: [{ dimension: "supplier", reason: "nope" }, { dimension: "category", reason: "ok" }] });
    expect(out.map((s) => s.dimension)).toEqual(["category"]);
  });
  it("with nothing declared the picks are used, then priors fill; the cap holds", () => {
    const out = resolveSliceDimensions({
      question: "why",
      primary,
      profile: profile(),
      pool,
      picks: [{ dimension: "category", reason: "a" }, { dimension: "store_id", reason: "b" }, { dimension: "price_band", reason: "c" }],
      // "event_type"/"status" are off-pool for sales_sku_day (skipped, same
      // as an off-pool pick); "subcategory" IS in the pool (products join)
      // and not yet chosen, so it fills the 4th (cap) slot.
      priors: ["event_type", "status", "subcategory"],
    });
    expect(out.length).toBeLessThanOrEqual(MAX_SLICE_DIMENSIONS);
    expect(out.slice(0, 3).map((s) => s.source)).toEqual(["llm", "llm", "llm"]);
    expect(out[3]?.source).toBe("priors");
    expect(out[3]?.dimension).toBe("subcategory");
  });
  it("an alias of an already-chosen axis is not chosen twice", () => {
    const out = resolveSliceDimensions({ question: "why", primary, profile: profile({ sliceBy: ["store_id"] }), pool, picks: [{ dimension: "store_name", reason: "same axis" }] });
    expect(out.filter((s) => s.dimension.startsWith("store")).length).toBe(1);
  });
});

// ── rules triage ─────────────────────────────────────────────────────────────

describe("triageByRules", () => {
  it("a flagged scope is an anomaly; far beyond the band it is severe", () => {
    expect(triageByRules(evidence({ flagged: true, deviationPct: -12, statistic: -3.2, pValue: 0.001 })).verdict).toBe("anomaly");
    expect(triageByRules(evidence({ flagged: true, deviationPct: -60, statistic: -28, pValue: 1e-100 })).verdict).toBe("severe");
  });
  it("a normal scope with a material flagged slice is localized, and names it (the masked case)", () => {
    const t = triageByRules(
      evidence({ flagged: false, deviationPct: 0.5, expected: 1000 }, [
        row({ level: "slice", dimension: "store_id", key: "s3", flagged: true, deviationPct: -25, observed: 150, expected: 200, impact: -150, shareOfTotal: 0.2, pAdj: 0.001 }),
        row({ level: "slice", dimension: "store_id", key: "s9", flagged: true, deviationPct: -8, observed: 46, expected: 50, impact: -4, shareOfTotal: 0.05, pAdj: 0.03 }),
      ]),
    );
    expect(t.verdict).toBe("localized");
    expect(t.investigate).toEqual([{ dimension: "store_id", key: "s3" }]);
    expect(t.reason).toContain("store_id=s3");
  });
  it("a normal scope whose flagged slices are all negligible is not an anomaly", () => {
    const t = triageByRules(evidence({ flagged: false, expected: 1000 }, [row({ level: "slice", dimension: "store_id", key: "s9", flagged: true, impact: -4, deviationPct: -8 })]));
    expect(t.verdict).toBe("not-an-anomaly");
    expect(t.investigate).toEqual([]);
  });
  it("insufficient-volume rows are never evidence of anything", () => {
    const t = triageByRules(evidence({ flagged: false, expected: 1000 }, [row({ level: "slice", dimension: "device_type", key: "tablet", flagged: false, volume: "insufficient", deviationPct: -90, impact: -500 })]));
    expect(t.verdict).toBe("not-an-anomaly");
  });
  it("a scope the test could not judge is not applicable, never 'not an anomaly' (24-Nov Batman SKU)", () => {
    // data-service: robust_z → None ⇒ volume "insufficient", pValue null, band null, flagged false.
    const thin = evidence({ flagged: false, volume: "insufficient", pValue: null, observed: 24_400, expected: 95_400, deviationPct: -74.4, baseline: { chosen: "seasonal", noiseBandPct: null } });
    const t = triageByRules(thin);
    expect(t.verdict).toBe("not-applicable");
    expect(t.reason).toContain("too little history");
    expect(triageByRules(evidence({ flagged: false, pValue: null, deviationPct: -40 })).verdict).toBe("not-applicable");
    expect(routeGate(t, thin, { policy: "strict" })).toMatchObject({ route: "rca", reason: "not-applicable" });
    // An LLM triage that still says "not-an-anomaly" on it is not answered as normal.
    expect(routeGate({ verdict: "not-an-anomaly", investigate: [], reason: "", by: "llm" } as never, thin, { policy: "strict" })).toMatchObject({ route: "rca", reason: "not-applicable" });
    const ac = anomalyCheckFromEvidence(thin, t.verdict)!;
    expect(ac).toMatchObject({ isAnomalous: false, untested: true, deviationPct: -74.4 });
  });
  it("a tested scope carries no untested mark", () => {
    const ev = evidence({ flagged: false, deviationPct: -2, expected: 1000, observed: 980 });
    expect(anomalyCheckFromEvidence(ev, triageByRules(ev).verdict)!.untested).toBeUndefined();
  });
  it("a level metric or an unreadable series is not applicable", () => {
    expect(triageByRules(evidence({}, [], { status: "not-applicable", scope: null, reason: "level metric" })).verdict).toBe("not-applicable");
  });
});

// ── routing ──────────────────────────────────────────────────────────────────

describe("routeGate — strict vs deviation policy, and the overrides", () => {
  const normal = evidence({ flagged: false, deviationPct: -9, baseline: { chosen: "seasonal", noiseBandPct: 5 } });
  const tri = triageByRules(normal);
  it("strict: a normal verdict answers straight away", () => {
    expect(routeGate(tri, normal, { policy: "strict" })).toMatchObject({ route: "answer", reason: "strict" });
  });
  it("deviation: inside the noise band answers; beyond it RCA runs with reason 'deviation'", () => {
    const quiet = evidence({ flagged: false, deviationPct: -3, baseline: { chosen: "seasonal", noiseBandPct: 5 } });
    expect(routeGate(triageByRules(quiet), quiet, { policy: "deviation" })).toMatchObject({ route: "answer", reason: "noise-band" });
    expect(routeGate(tri, normal, { policy: "deviation" })).toMatchObject({ route: "rca", reason: "deviation" });
  });
  it("the noise band is at least the floor", () => {
    const tight = evidence({ flagged: false, deviationPct: -3.5, baseline: { chosen: "seasonal", noiseBandPct: 1 } });
    expect(routeGate(triageByRules(tight), tight, { policy: "deviation" }).route).toBe("answer");
  });
  it("anomaly / localized / severe always run RCA; not-applicable runs RCA directly", () => {
    const anom = evidence({ flagged: true, deviationPct: -20, statistic: -4 });
    expect(routeGate(triageByRules(anom), anom, { policy: "strict" })).toMatchObject({ route: "rca", reason: "verdict" });
    const na = evidence({}, [], { status: "not-applicable", scope: null });
    expect(routeGate(triageByRules(na), na, { policy: "strict" })).toMatchObject({ route: "rca", reason: "not-applicable" });
  });
  it("an override runs RCA under either policy and keeps its reason", () => {
    expect(routeGate(tri, normal, { policy: "strict", override: { dig: true, reason: "dig-in" } })).toMatchObject({ route: "rca", reason: "dig-in" });
  });
});

describe("alwaysInvestigate — deterministic overrides", () => {
  const def = SEMANTIC_LAYER.tables["v4_trading_day"]!.metrics.find((m) => m.name === "net_sales")!;
  it("dig in anyway / investigate regardless / break it down anyway", () => {
    expect(alwaysInvestigate("ok, dig in anyway", def)).toMatchObject({ dig: true, reason: "dig-in" });
    expect(alwaysInvestigate("investigate it regardless of the gate", def).dig).toBe(true);
    expect(alwaysInvestigate("break it down anyway", def).dig).toBe(true);
    expect(alwaysInvestigate("dig deeper into Whitefield", def).dig).toBe(true);
    expect(alwaysInvestigate("why did sales fall yesterday", def).dig).toBe(false);
  });
  it("an entity comparison with no time baseline", () => {
    expect(alwaysInvestigate("why is Koramangala ahead of Whitefield?", def)).toMatchObject({ dig: true, reason: "entity-comparison" });
    const plan = { metricCalls: [{ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq" as const, value: "s1" }] }, { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq" as const, value: "s2" }] }] };
    expect(alwaysInvestigate("why does Jayanagar do more than HSR?", def, plan).dig).toBe(false);
    expect(alwaysInvestigate("why is Jayanagar higher than HSR?", def, plan)).toMatchObject({ dig: true, reason: "entity-comparison" });
    expect(alwaysInvestigate("why is Jayanagar higher than last week?", def, { metricCalls: [{ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }] }).dig).toBe(false);
  });
  it("gap to target only when a target is declared", () => {
    const withTarget = { ...def, baselineRule: "vs the monthly target" };
    expect(alwaysInvestigate("why are we below target this month?", withTarget)).toMatchObject({ dig: true, reason: "gap-to-target" });
    expect(alwaysInvestigate("why are we below target this month?", { ...def, baselineRule: "vs prior period", alertPolicies: [] }).dig).toBe(false);
  });
});

// ── B6: windows ──────────────────────────────────────────────────────────────

describe("comparison windows follow the question (B6)", () => {
  it("no window → last 7 days vs the 7 before (unchanged default)", () => {
    const cur = currentWindow({ table: "t", metric: "m" });
    expect(cur).toEqual({ lastNDays: 7 });
    expect(comparisonWindow(cur)).toEqual({ lastNDays: 7, offsetPeriods: 1 });
  });
  it("the day the question named wins over the primary call's own window (gate-04: a 14-day series as primary)", () => {
    const cur = currentWindow({ table: "t", metric: "bills", dimension: ["date"], dateRange: { lastNDays: 14 } }, "2026-08-03");
    expect(cur).toEqual({ start: "2026-08-03", end: "2026-08-03" });
    expect(comparisonWindow(cur)).toEqual({ start: "2026-08-03", end: "2026-08-03", offsetDays: 1 });
    expect(currentWindow({ table: "t", metric: "bills", dateRange: { lastNDays: 14 } }, null)).toEqual({ lastNDays: 14 });
  });
  it("a single day / explicit window → the same dates shifted back by the window length", () => {
    expect(comparisonWindow({ start: "2026-08-03", end: "2026-08-03" })).toEqual({ start: "2026-08-03", end: "2026-08-03", offsetDays: 1 });
    expect(comparisonWindow({ start: "2026-08-01", end: "2026-08-07" })).toEqual({ start: "2026-08-01", end: "2026-08-07", offsetDays: 7 });
  });
  it("calendar months → offsetMonths + N", () => {
    expect(comparisonWindow({ calendarMonths: 1 })).toEqual({ calendarMonths: 1, offsetMonths: 1 });
    expect(comparisonWindow({ calendarMonths: 3, offsetMonths: 1 })).toEqual({ calendarMonths: 3, offsetMonths: 4 });
  });
  it("mtd → the resolved dates shifted back by their length", () => {
    expect(comparisonWindow({ mtd: true }, { start: "2026-08-01", end: "2026-08-08" })).toEqual({ start: "2026-08-01", end: "2026-08-08", offsetDays: 8 });
    expect(comparisonWindow({ mtd: true })).toBeNull();
  });
  it("labels carry the real dates when known", () => {
    expect(windowLabel({ lastNDays: 7 })).toBe("last 7 days vs the 7 days before");
    expect(windowLabel({ start: "2026-08-03", end: "2026-08-03" }, { start: "2026-08-03", end: "2026-08-03" }, { start: "2026-08-02", end: "2026-08-02" })).toBe("2026-08-03 vs 2026-08-02");
    expect(windowLength("2026-08-01", "2026-08-07")).toBe(7);
    expect(shiftIso("2026-08-08", -7)).toBe("2026-08-01");
  });
});

// ── v1 parity ────────────────────────────────────────────────────────────────

describe("computeAnomalyCheck (v1) — flag-off parity and the B6 anchor", () => {
  const baseCall = (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]): MetricCall => ({ table: "orders", metric: "daily_sales", dimension, filters, dateRange });
  const arm = (expected: number[]) =>
    mockExec.mockImplementation(async (calls: MetricCall[]): Promise<MetricResult[]> => {
      const [seriesCall, rawCall, ...rest] = calls;
      const series = Array.from({ length: 35 }, (_, i) => ({ date: `2026-07-${String(i + 1).padStart(2, "0")}`, value: 100 }));
      return [
        { call: seriesCall!, status: "ok", series, label: "series" },
        { call: rawCall!, status: "ok", value: expected[0], label: "raw" },
        ...rest.map((call, i): MetricResult => ({ call, status: "ok", value: expected[i], label: `e${i}` })),
      ];
    });
  it("without an anchor the call layout is exactly the v1 one (lastNDays / offsetPeriods)", async () => {
    arm([700, 700, 700, 700, 700]);
    const check = await computeAnomalyCheck(baseCall, 7, 690);
    const calls = mockExec.mock.calls[0]![0];
    expect(calls[0]).toMatchObject({ dateRange: { lastNDays: 35 }, dimension: ["date"] });
    expect(calls[1]).toMatchObject({ baselineWindow: 7, baselineIncludeOccasions: true, dateRange: { lastNDays: 7 } });
    calls.slice(2).forEach((c, k) => expect(c).toMatchObject({ baselineWindow: 7, dateRange: k ? { lastNDays: 7, offsetPeriods: k } : { lastNDays: 7 } }));
    expect(check).toMatchObject({ isAnomalous: false, expected: 700, typicalDeviationPct: 0 });
  });
  it("with an anchor every window is an explicit date range shifted back by whole window lengths", async () => {
    arm([700, 700, 700, 700, 700]);
    await computeAnomalyCheck(baseCall, 1, 690, { start: "2026-08-03", end: "2026-08-03" });
    const calls = mockExec.mock.calls[0]![0];
    expect(calls[0]).toMatchObject({ dateRange: { start: "2026-07-30", end: "2026-08-03" }, dimension: ["date"] });
    expect(calls[1]).toMatchObject({ dateRange: { start: "2026-08-03", end: "2026-08-03" }, baselineIncludeOccasions: true });
    expect(calls[3]).toMatchObject({ dateRange: { start: "2026-08-03", end: "2026-08-03", offsetDays: 1 } });
    expect(calls[6]).toMatchObject({ dateRange: { start: "2026-08-03", end: "2026-08-03", offsetDays: 4 } });
  });
});

// ── the v1-shaped view and the prompt block ──────────────────────────────────

describe("anomalyCheckFromEvidence and gateBlock", () => {
  it("maps the scope row to the v1 shape; the runner-up rides as the festival-style twin only when it disagrees", () => {
    const ev = evidence({ observed: 90, expected: 100, deviationPct: -10, baseline: { chosen: "seasonal_excl", runnerUp: "seasonal", noiseBandPct: 6, disagree: true, runnerUpExpected: 120, runnerUpDeviationPct: -25 } });
    const ac = anomalyCheckFromEvidence(ev, "anomaly")!;
    expect(ac).toMatchObject({ observed: 90, expected: 100, deviationPct: -10, typicalDeviationPct: 6, isAnomalous: true, expectedIncludingFestivals: 120, festivalBaselineShiftPct: 20 });
    expect(anomalyCheckFromEvidence(ev, "not-an-anomaly")!.isAnomalous).toBe(false);
  });
  it("renders the verdict, the baseline race and every row with its provenance", () => {
    const ev = evidence(
      { observed: 90, expected: 100, deviationPct: -10, flagged: true, baseline: { chosen: "seasonal", runnerUp: "trailing", noiseBandPct: 6, disagree: false, candidates: { seasonal: { expected: 100, errorPct: 6, points: 8 } } } },
      [row({ level: "slice", dimension: "store_id", dimensionSource: "llm", dimensionOrigin: "declared", dimensionReason: "owner-actionable", key: "s3", flagged: true, deviationPct: -25, impact: -50 })],
      { slices: [{ dimension: "store_id", source: "llm", origin: "declared", reason: "owner-actionable" }] },
    );
    const outcome: GateOutcome = { evidence: ev, triage: triageByRules(ev), route: routeGate(triageByRules(ev), ev, { policy: "strict" }) };
    const text = gateBlock(outcome);
    expect(text).toContain("verdict: ANOMALY");
    expect(text).toContain("seasonal chosen by backtest");
    expect(text).toContain("store_id=s3");
    expect(text).toContain("[llm/declared: owner-actionable]");
  });
});
