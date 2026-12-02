/**
 * RCA anomaly-gate unit tests — computeAnomalyCheck's premise math
 * (window bucketing, weekday-matched expectation, adaptive threshold),
 * with the executor mocked. Phase 0 of the LangGraph migration.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { computeAnomalyCheck, selectRcaTargets } from "./rca-engine.js";
import { executeMetricCalls, type MetricCall, type MetricDateRange, type MetricResult } from "./metric-tool.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";

vi.mock("./metric-tool.js", () => ({
  executeMetricCalls: vi.fn(),
  UNVERIFIED_TAG: "[UNVERIFIED — not cause-eligible]",
}));

const mockExec = vi.mocked(executeMetricCalls);

const N = 7;
const WINDOWS = 5;

const baseCall = (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]): MetricCall => ({
  table: "orders",
  metric: "daily_sales",
  dimension,
  filters,
  dateRange,
});

/** 35 ISO dates (sortable), value 100/day → every 7-day window observes 700. */
const flatSeries = (): Record<string, unknown>[] =>
  Array.from({ length: N * WINDOWS }, (_, i) => ({
    date: `2026-07-${String(i + 1).padStart(2, "0")}`,
    value: 100,
  }));

function arm(series: Record<string, unknown>[] | null, expected: (number | null)[]) {
  mockExec.mockImplementation(async (calls: MetricCall[]): Promise<MetricResult[]> => {
    // Call layout since the dual-baseline change: [dateSeries,
    // expectedRaw (festival-inclusive twin of window 0), ...expected per window].
    const [seriesCall, rawCall, ...rest] = calls;
    const seriesResult: MetricResult =
      series === null
        ? { call: seriesCall!, status: "error", reason: "down", label: "series" }
        : { call: seriesCall!, status: "ok", series, label: "series" };
    return [
      seriesResult,
      { call: rawCall!, status: "ok", value: expected[0], label: "expected raw" },
      ...rest.map((call, i): MetricResult => ({ call, status: "ok", value: expected[i], label: `expected ${i}` })),
    ];
  });
}

// Braces matter: mockReset() returns the mock, and a function returned from
// beforeEach is invoked by the runner as a cleanup hook (with no arguments).
beforeEach(() => {
  mockExec.mockReset();
});

type Plan = Parameters<typeof selectRcaTargets>[1];
const planOf = (metricCalls: MetricCall[]): Plan => ({ metricCalls }) as unknown as Plan;
const keyOf = (c: MetricCall): string => `${c.table}.${c.metric}`;
const whitefield: MetricCall["filters"] = [{ column: "store_id", op: "eq", value: "s5" }];

describe("selectRcaTargets — the metric an investigation (and the anomaly gate) runs on", () => {
  it("never investigates the reference series the question compares against (lat-rca-store, 2026-09-15)", () => {
    // The planner's exact calls for this question in the 2026-09-15-threeway run.
    const calls: MetricCall[] = [
      { table: "v4_trading_day", metric: "net_sales", filters: whitefield, dateRange: { lastNDays: 7 } },
      { table: "v4_trading_day", metric: "baseline", filters: whitefield, dateRange: { lastNDays: 7 } },
      { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], filters: whitefield, dateRange: { lastNDays: 7 } },
      { table: "v4_trading_day", metric: "baseline", dimension: ["date"], filters: whitefield, dateRange: { lastNDays: 7 } },
      { table: "v4_input_metrics", metric: "footfall", filters: whitefield, dateRange: { lastNDays: 7 } },
      { table: "v4_input_metrics", metric: "conversion_rate", filters: whitefield, dateRange: { lastNDays: 7 } },
    ];
    const targets = selectRcaTargets("Why did Whitefield trade below baseline last week?", planOf(calls));
    expect(targets.map(keyOf)).toEqual(["v4_trading_day.net_sales", "v4_input_metrics.footfall", "v4_input_metrics.conversion_rate"]);
    // The whole-week call represents net_sales, not its by-date series.
    expect(targets[0]).toBe(calls[0]);
  });

  it("demotes a forecast the question compares against, even when its name overlaps the question", () => {
    const calls: MetricCall[] = [
      { table: "v4_trading_day", metric: "forecast_net_sales", dateRange: { lastNDays: 7 } },
      { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } },
    ];
    const targets = selectRcaTargets("Why are we behind forecast this week?", planOf(calls));
    expect(targets.map(keyOf)).toEqual(["v4_trading_day.net_sales", "v4_trading_day.forecast_net_sales"]);
  });

  it("still investigates a reference series when it is the only scannable metric", () => {
    const calls: MetricCall[] = [{ table: "v4_trading_day", metric: "baseline", filters: whitefield, dateRange: { lastNDays: 7 } }];
    expect(selectRcaTargets("Why did the Whitefield baseline jump last week?", planOf(calls)).map(keyOf)).toEqual(["v4_trading_day.baseline"]);
  });

  it("ranks the current question's metric above a carried-over context call (board-01, 2026-08-29)", () => {
    const calls: MetricCall[] = [
      { table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s9" }], dateRange: { lastNDays: 7 } },
      { table: "drop_sellthrough", metric: "sell_through_by_drop", filters: [{ column: "drop_name", op: "eq", value: "Monsoon Edit" }] },
    ];
    expect(selectRcaTargets("show Monsoon sell-through", planOf(calls)).map(keyOf)[0]).toBe("drop_sellthrough.sell_through_by_drop");
  });

  it.each([
    ["the day first", true],
    ["the 14-day context series first", false],
  ])("a call pinned to the named day represents its metric (%s)", (_label, dayFirst) => {
    const context: MetricCall = { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 14 } };
    const day: MetricCall = { table: "v4_trading_day", metric: "bills", dateRange: { start: "2026-08-03", end: "2026-08-03" } };
    const targets = selectRcaTargets("Why did bills drop on Monday?", planOf(dayFirst ? [day, context] : [context, day]));
    expect(targets).toEqual([day]);
  });

  it("every metric whose baselineRule says it IS the baseline/target/forecast declares role: reference (drift guard)", () => {
    const says = /\bIS the (baseline|target|forecast)\b/;
    for (const [tableKey, t] of Object.entries(SEMANTIC_LAYER.tables)) {
      for (const m of t.metrics) {
        expect({ metric: `${tableKey}.${m.name}`, reference: m.role === "reference" }).toEqual({
          metric: `${tableKey}.${m.name}`,
          reference: says.test(m.baselineRule),
        });
      }
    }
  });
});

describe("computeAnomalyCheck", () => {
  it("issues 1 date series + 1 festival-inclusive twin + 5 baselineWindow calls with per-window offsets", async () => {
    arm(flatSeries(), [700, 700, 700, 700, 700]);
    await computeAnomalyCheck(baseCall, N, 700);
    const calls = mockExec.mock.calls[0]![0];
    expect(calls).toHaveLength(2 + WINDOWS);
    expect(calls[0]).toMatchObject({ dateRange: { lastNDays: N * WINDOWS }, dimension: ["date"] });
    expect(calls[1]).toMatchObject({ baselineWindow: N, baselineIncludeOccasions: true, dateRange: { lastNDays: N } });
    calls.slice(2).forEach((c, k) => {
      expect(c).toMatchObject({ baselineWindow: N, dateRange: { lastNDays: N, offsetPeriods: k } });
    });
  });

  it("is quiet on a small deviation over a stable history (3% floor)", async () => {
    arm(flatSeries(), [700, 700, 700, 700, 700]);
    const check = await computeAnomalyCheck(baseCall, N, 690);
    expect(check).toMatchObject({ isAnomalous: false, expected: 700, typicalDeviationPct: 0 });
    expect(check?.deviationPct).toBeCloseTo(-1.4, 1);
  });

  it("flags a clear move on a stable history", async () => {
    arm(flatSeries(), [700, 700, 700, 700, 700]);
    const check = await computeAnomalyCheck(baseCall, N, 500);
    expect(check).toMatchObject({ isAnomalous: true });
    expect(check?.deviationPct).toBeCloseTo(-28.6, 1);
  });

  it("raises the bar on a noisy metric (1.5× typical deviation beats the floor)", async () => {
    // Priors expect 600 but observe 700 → typical deviation ≈16.7%,
    // threshold ≈25%. A -20% move is normal here; -28.6% is not.
    arm(flatSeries(), [700, 600, 600, 600, 600]);
    const quiet = await computeAnomalyCheck(baseCall, N, 560);
    expect(quiet?.typicalDeviationPct).toBeCloseTo(16.7, 1);
    expect(quiet?.isAnomalous).toBe(false);

    arm(flatSeries(), [700, 600, 600, 600, 600]);
    const loud = await computeAnomalyCheck(baseCall, N, 500);
    expect(loud?.isAnomalous).toBe(true);
  });

  it("ignores measurement noise on an ultra-stable metric (4% floor — the ABV case)", async () => {
    arm(flatSeries(), [700, 700, 700, 700, 700]);
    const check = await computeAnomalyCheck(baseCall, N, 723); // +3.3%
    expect(check?.isAnomalous).toBe(false);

    arm(flatSeries(), [700, 700, 700, 700, 700]);
    const loud = await computeAnomalyCheck(baseCall, N, 732); // +4.6%
    expect(loud?.isAnomalous).toBe(true);
  });

  it("one festival-poisoned history window can't deafen the gate (trimmed mean)", async () => {
    // Windows all observe 700; one prior window expected 350 → a lone 100%
    // deviation. Plain mean would set threshold 37.5% and pass a −8.6% move;
    // trimming drops the outlier, leaving a quiet history and the 4% floor.
    arm(flatSeries(), [700, 350, 700, 700, 700]);
    const check = await computeAnomalyCheck(baseCall, N, 640);
    expect(check?.typicalDeviationPct).toBe(0);
    expect(check?.isAnomalous).toBe(true);
  });

  it("returns null when the premise can't be evaluated", async () => {
    arm(null, [700, 700, 700, 700, 700]);
    expect(await computeAnomalyCheck(baseCall, N, 700)).toBeNull();

    arm(flatSeries(), [0, 700, 700, 700, 700]);
    expect(await computeAnomalyCheck(baseCall, N, 700)).toBeNull();

    arm(flatSeries(), [null, 700, 700, 700, 700]);
    expect(await computeAnomalyCheck(baseCall, N, 700)).toBeNull();
  });
});

describe("driver edges (metric tree)", () => {
  it("every declared DriverEdge resolves to a real, computable, non-reference metric", async () => {
    const { SEMANTIC_LAYER, metricTier } = await import("./semantic-layer/schema.js");
    for (const table of Object.values(SEMANTIC_LAYER.tables)) {
      for (const metric of table.metrics) {
        if (metric.drivers?.length) {
          // A metric carrying drivers is a tree node — it must be classified.
          expect(["L0", "L1"], `${table.name}.${metric.name} has drivers but tier is ${metricTier(table.name, metric.name)}`).toContain(
            metricTier(table.name, metric.name),
          );
        }
        for (const edge of metric.drivers ?? []) {
          const target = SEMANTIC_LAYER.tables[edge.table];
          expect(target, `${table.name}.${metric.name} → ${edge.table}`).toBeDefined();
          const targetMetric = target!.metrics.find((m) => m.name === edge.metric);
          expect(targetMetric, `${table.name}.${metric.name} → ${edge.table}.${edge.metric}`).toBeDefined();
          expect(targetMetric!.spec.kind, `${edge.table}.${edge.metric} must be computable`).not.toBe("not_computable");
          expect(`${edge.table}.${edge.metric}`).not.toBe(`${table.name}.${metric.name}`);
          // Reference metrics (baselines, forecasts, targets, pacing) are what
          // metrics are compared AGAINST — they can never be a cause.
          expect(metricTier(edge.table, edge.metric), `${edge.table}.${edge.metric} is a reference metric — invalid driver`).not.toBe(
            "reference",
          );
        }
      }
    }
  });

  it("every METRIC_TIERS key names a real visible metric", async () => {
    const { SEMANTIC_LAYER, METRIC_TIERS } = await import("./semantic-layer/schema.js");
    for (const key of Object.keys(METRIC_TIERS)) {
      const [tableKey, metricName] = key.split(".") as [string, string];
      const table = SEMANTIC_LAYER.tables[tableKey];
      expect(table, key).toBeDefined();
      expect(table!.metrics.some((m) => m.name === metricName), key).toBe(true);
    }
  });

  it("net_sales declares the sales-first tree: bills × ABV components plus stockout/campaign influences", async () => {
    const { SEMANTIC_LAYER } = await import("./semantic-layer/schema.js");
    const drivers = SEMANTIC_LAYER.tables["v4_trading_day"]!.metrics.find((m) => m.name === "net_sales")!.drivers!;
    const byMetric = Object.fromEntries(drivers.map((d) => [`${d.table}.${d.metric}`, d]));
    expect(byMetric["v4_trading_day.bills"]).toMatchObject({ kind: "component", direction: "same" });
    expect(byMetric["v4_trading_day.avg_bill_value"]).toMatchObject({ kind: "component", direction: "same" });
    expect(byMetric["v4_inventory_snapshot.stockout_rate"]).toMatchObject({ kind: "influence", direction: "inverse" });
    expect(byMetric["campaigns.incremental_revenue"]).toMatchObject({ kind: "influence", direction: "same" });
  });

  it("net_sales declares what it CANNOT check — weather has no data source; footfall is measured since 5-Sep (actions §19.2)", async () => {
    const { SEMANTIC_LAYER } = await import("./semantic-layer/schema.js");
    const def = SEMANTIC_LAYER.tables["v4_trading_day"]!.metrics.find((m) => m.name === "net_sales")!;
    const factors = (def.unmeasured ?? []).map((u) => u.factor);
    expect(factors).not.toContain("Footfall");
    expect(factors).toContain("Weather");
    // An unmeasured factor must never also be a driver — it is the complement of the tree, not a node in it.
    for (const u of def.unmeasured ?? []) {
      expect(u.reason.length).toBeGreaterThan(10);
      expect(def.drivers!.some((d) => d.metric.toLowerCase().includes(u.factor.toLowerCase()))).toBe(false);
    }
  });
});
