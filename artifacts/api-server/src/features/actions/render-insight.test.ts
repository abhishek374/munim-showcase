/**
 * The §5.2 table, pinned. Each case is one row of
 * docs/ACTIONS-RENDERING-GUIDELINES.md — if a template here changes, the
 * doc changes with it (and vice versa). Pure: no executor, no DB.
 */
import { describe, expect, it } from "vitest";
import type { DriverCheck, Investigation } from "../ask/rca-engine.js";
import { CAUSAL_WORDS, componentShares, renderAction, renderClusterLine, renderDrivers, renderInsight, renderWhy, shortEntity, withClusterLine, type RenderContext } from "./render-insight.js";
import type { ActionCluster, StockoutLostSales } from "./types.js";
import type { MetricDef } from "../ask/semantic-layer/schema.js";
import { byUnit } from "./format.js";

const ctx: RenderContext = { entityLabel: "Malleshwaram", unit: "INR", windowDays: 7 };

// Literal, not imported: a value import of rca-engine.js pulls the DB pool in
// at module load, and pure tests must stay runnable from a worktree with no
// DATABASE_URL (munim-worktree-env).
const RCA_BUDGETS = { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 } as Investigation["budgets"];

function base(over: Partial<Investigation>): Investigation {
  return {
    primaryMetric: "v4_trading_day.net_sales",
    window: "last 7 days vs the 7 days before",
    totalDelta: { current: 420_000, prior: 500_000, delta: -80_000, pctChange: -16 },
    dimensionsScanned: [],
    dimensionsSkipped: [],
    hypotheses: [],
    outcome: "inconclusive",
    priorsUsed: 0,
    budgets: RCA_BUDGETS,
    ...over,
  };
}

describe("renderWhy — §5.2 rows", () => {
  it("not-an-anomaly: states the measurement, names no cause", () => {
    const inv = base({
      outcome: "not-an-anomaly",
      anomalyCheck: { observed: 420_000, expected: 430_000, deviationPct: -2.3, typicalDeviationPct: 4.1, isAnomalous: false },
    });
    const why = renderWhy(inv, ctx);
    expect(why).toBe(
      "Sales in the last 7 days were normal for Malleshwaram: ₹4.2L, 2% less than the ₹4.3L a normal period gives. They usually move by about 4% either way, so there is nothing to look for.",
    );
    expect(why).not.toMatch(CAUSAL_WORDS);
  });

  it("an untested check is never called normal and never shows ±0.0% (24-Nov Batman SKU)", () => {
    const inv = base({
      outcome: "not-an-anomaly",
      anomalyCheck: { observed: 24_400, expected: 95_400, deviationPct: -74.4, typicalDeviationPct: 0, isAnomalous: false, untested: true },
    });
    const why = renderWhy(inv, ctx);
    expect(why).not.toContain("normal for");
    expect(why).toContain("could not tell whether this is unusual");
    expect(why).toContain("74% less than");
    const gap = renderDrivers(inv, ctx).find((r) => r.label === "Difference")!;
    expect(gap.unit).toContain("too little history to know its usual range");
    expect(gap.unit).not.toContain("±0.0%");
  });

  it("names a SKU by its short name and number (§0.3): 'Batman #4380'", () => {
    expect(shortEntity("DIY Block Set Super Hero - Batman · SKU …4380")).toBe("Batman #4380");
    expect(shortEntity("Bottle Graphic · SKU …0042")).toBe("Bottle Graphic #0042");
    expect(shortEntity("Malleshwaram")).toBe("Malleshwaram");
    expect(shortEntity("the whole business")).toBe("the whole business");
    const inv = base({
      outcome: "not-an-anomaly",
      anomalyCheck: { observed: 24_400, expected: 95_400, deviationPct: -74.4, typicalDeviationPct: 0, isAnomalous: false, untested: true },
    });
    expect(renderWhy(inv, { ...ctx, entityLabel: "DIY Block Set Super Hero - Batman · SKU …4380" })).toBe(
      "Munim could not tell whether this is unusual: Batman #4380 has too little history to know its normal level. In the last 7 days it sold ₹24.4k, 74% less than the ₹95.4k we expected.",
    );
  });

  it("explained: attributes to the verified contributor with its numbers", () => {
    const inv = base({
      outcome: "explained",
      dimensionsScanned: [
        {
          dimension: "category [via order_lines.category_sales]",
          materiality: 0.7,
          topContributors: [{ key: "Candles", current: 100_000, prior: 160_000, delta: -60_000, shareOfDelta: 0.75 }],
        },
      ],
      hypotheses: [
        {
          rank: 1,
          statement: "…",
          dimension: "category [via order_lines.category_sales]",
          contributorKey: "Candles",
          verification: { verdict: "supported", contributionPct: 72, detail: "…" },
        },
      ],
    });
    expect(renderWhy(inv, ctx)).toBe(
      'category (via order lines.category sales) "Candles" accounts for 72% of the fall: it went from ₹1.6L to ₹1.0L in the same period.',
    );
  });

  it("partial/inconclusive: what was checked, the ceiling, what wasn't reached — never a single cause", () => {
    const inv = base({
      outcome: "partial",
      dimensionsScanned: [
        { dimension: "weekday", materiality: 0.3, topContributors: [{ key: "Sat", current: 1, prior: 2, delta: -1, shareOfDelta: 0.3 }] },
        { dimension: "occasion_code", materiality: 0.1, topContributors: [] },
      ],
      dimensionsSkipped: ["zone"],
      hypotheses: [
        { rank: 1, statement: "…", dimension: "weekday", contributorKey: "Sat", verification: { verdict: "supported", contributionPct: 31, detail: "…" } },
      ],
    });
    const why = renderWhy(inv, ctx);
    // …and (§19.2) closes with the breakdown: the 31% slice was verified, so it is a contribution, not a cause.
    expect(why).toBe(
      'Munim checked weekday and occasion code. None of them made up more than 31% of the change. Not checked yet: zone. Part of the change: weekday "Sat".',
    );
    expect(why).not.toMatch(/explains|accounts for/);
  });

  it("influence driver: hedged, never 'caused by'", () => {
    const inv = base({
      outcome: "partial",
      driverChecks: [
        {
          metric: "v4_inventory_snapshot.stockout_rate",
          displayName: "Stock-out Rate %",
          kind: "influence",
          direction: "inverse",
          relationship: "…",
          current: 6.2,
          prior: 4.1,
          pctChange: 51.2,
          anomalous: true,
          status: "ok",
        },
      ],
    });
    const why = renderWhy(inv, ctx);
    expect(why).toContain("Stock-out Rate % also went up in the same period. This may be linked; it is not proven.");
    expect(why).not.toMatch(CAUSAL_WORDS);
    expect(why).not.toMatch(/confirmed\b(?! ?\.)/);
  });

  it("component drivers: arithmetic share, direct attribution allowed", () => {
    const inv = base({
      outcome: "partial",
      totalDelta: { current: 420_000, prior: 500_000, delta: -80_000, pctChange: -16 },
      driverChecks: [
        { metric: "v4_trading_day.bills", displayName: "Bills", kind: "component", direction: "same", relationship: "…", current: 1200, prior: 1400, pctChange: -14.3, anomalous: true, status: "ok" },
        { metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", kind: "component", direction: "same", relationship: "…", current: 350, prior: 357, pctChange: -2, anomalous: false, status: "ok" },
      ],
    });
    const why = renderWhy(inv, ctx);
    expect(why).toContain("Bills accounts for 89% of the change; Average Bill Value (₹) accounts for the rest.");
  });

  it("a share past 100% is shown as an offset, never trimmed; a whole-move component names the leg that moved the other way", () => {
    const inv = base({
      outcome: "explained",
      totalDelta: { current: 441_000, prior: 723_000, delta: -282_000, pctChange: -39 },
      dimensionsScanned: [
        { dimension: "occasion_code", materiality: 1.5, topContributors: [{ key: "friendship_day", current: 2_410_000, prior: 7_230_000, delta: -4_820_000, shareOfDelta: 1.5 }] },
      ],
      hypotheses: [{ rank: 1, statement: "…", dimension: "occasion_code", contributorKey: "friendship_day", verification: { verdict: "supported", contributionPct: 150, detail: "…" } }],
      driverChecks: [
        { metric: "v4_trading_day.bills", displayName: "Bills", kind: "component", direction: "same", relationship: "…", current: 2415, prior: 4000, pctChange: -39.6, anomalous: true, status: "ok" },
        { metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", kind: "component", direction: "same", relationship: "…", current: 1826, prior: 1808, pctChange: 1, anomalous: false, status: "ok" },
      ],
    });
    const why = renderWhy(inv, ctx);
    expect(why).toContain('occasion code "friendship_day" accounts for 150% of the fall (more than all of it: other parts moved the other way): it went from ₹72.3L to ₹24.1L in the same period.');
    expect(why).toContain("Bills accounts for all of the change; Average Bill Value (₹) moved the other way (+1.0%).");
  });

  it("inconclusive with no signal says so plainly and keeps the dimension lists short", () => {
    const inv = base({
      outcome: "inconclusive",
      dimensionsScanned: ["a", "b", "c", "d", "e", "f"].map((dimension) => ({ dimension, materiality: 0, topContributors: [] })),
      dimensionsSkipped: ["g"],
    });
    expect(renderWhy(inv, ctx)).toBe("Munim checked a, b, c, d and 2 more. None of them made up any of the change. Not checked yet: g.");
  });

  it("componentShares is exact on a multiplicative identity", () => {
    // 0.9 × 0.98 = 0.882 → −11.8%; log shares must sum to 100.
    const s = componentShares(-11.8, [{ pctChange: -10 }, { pctChange: -2 }])!;
    expect(s[0]! + s[1]!).toBe(100);
    expect(componentShares(null, [{ pctChange: -10 }])).toBeNull();
    expect(componentShares(-5, [{ pctChange: -100 }])).toBeNull();
  });
});

describe("renderDrivers — §6", () => {
  it("leads with observed / expected / gap, renders unavailable drivers, marks ruled-out ones", () => {
    const inv = base({
      anomalyCheck: { observed: 420_000, expected: 500_000, deviationPct: -16, typicalDeviationPct: 3.4, isAnomalous: true },
      driverChecks: [
        { metric: "v4_trading_day.bills", displayName: "Bills", kind: "component", direction: "same", relationship: "…", current: 1200, prior: 1400, pctChange: -14.3, anomalous: true, expected: 1364, deviationPct: -12.0, status: "ok" },
        { metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", kind: "component", direction: "same", relationship: "…", current: 350, prior: 357, pctChange: -2, anomalous: false, status: "ok" },
        { metric: "campaigns.incremental_revenue", displayName: "Incremental Revenue", kind: "influence", direction: "same", relationship: "…", current: null, prior: null, pctChange: null, status: "unavailable" },
      ],
      hypotheses: [
        { rank: 1, statement: "…", dimension: "weekday", contributorKey: "Sat", verification: { verdict: "refuted", contributionPct: 4, detail: "…" } },
      ],
      dimensionsScanned: [{ dimension: "weekday", materiality: 0.05, topContributors: [{ key: "Sat", current: 60_000, prior: 63_000, delta: -3_000, shareOfDelta: 0.04 }] }],
    });
    const rows = renderDrivers(inv, ctx);
    expect(rows.slice(0, 3)).toEqual([
      { label: "Actual", value: "₹4.2L", unit: "last 7 days" },
      { label: "Expected", value: "₹5.0L", unit: "what a normal period gives" },
      { label: "Difference", value: "−₹80.0k", unit: "−16.0% · normally moves about 3.4% either way" },
    ]);
    // The verdict row carries the BASELINE deviation, not the window-over-window move —
    // and names the §19.2 bucket (a component in the declared direction contributes).
    expect(rows).toContainEqual({ label: "Bills", value: "1,200", unit: "−12.0% against its normal level — part of the change" });
    expect(rows).toContainEqual({ label: "Average Bill Value (₹)", value: "₹350", unit: "normal for it — ruled out" });
    expect(rows).toContainEqual({ label: "Incremental Revenue", value: "—", unit: "not measured this period" });
    expect(rows).toContainEqual({ label: "weekday: Sat", value: "₹60.0k", unit: "4% of the change — ruled out" });
  });
});

describe("a percentage metric reads in percent, whichever scale it arrived on", () => {
  const anomaly = (observed: number, expected: number) =>
    base({ anomalyCheck: { observed, expected, deviationPct: -8.2, typicalDeviationPct: 2.1, isAnomalous: true } });
  const def = (spec: MetricDef["spec"]): MetricDef =>
    ({ name: "m", displayName: "M", formulaDescription: "", unit: "%", baselineRule: "", spec }) as MetricDef;
  const fraction = def({ kind: "ratio" } as MetricDef["spec"]);
  const points = def({ kind: "registry", fn: "conversion_rate" } as MetricDef["spec"]);

  it("a ratio metric arrives as a fraction (gross margin 0.328) and prints 32.8%, its gap with it", () => {
    const rows = renderDrivers(anomaly(0.328, 0.357), { ...ctx, unit: "%", def: fraction });
    expect(rows.slice(0, 3).map((r) => r.value)).toEqual(["32.8%", "35.7%", "−2.9%"]);
  });

  it("a registry metric arrives in percent points and is left alone", () => {
    const rows = renderDrivers(anomaly(18.4, 21.0), { ...ctx, unit: "%", def: points });
    expect(rows.slice(0, 3).map((r) => r.value)).toEqual(["18.4%", "21.0%", "−2.6%"]);
  });

  it("with no definition the value prints as it came, as before", () => {
    expect(byUnit(0.328, "%")).toBe("0.3%");
    expect(byUnit(0.328, "%", fraction)).toBe("32.8%");
    expect(byUnit(420_000, "INR", fraction)).toBe("₹4.2L");
  });
});

// ── §19.2 / §19.3 / §19.4 ───────────────────────────────────────────────────

const driver = (over: Partial<DriverCheck>): DriverCheck => ({
  metric: "v4_trading_day.bills",
  displayName: "Bills",
  kind: "component",
  direction: "same",
  relationship: "…",
  current: 1200,
  prior: 1400,
  pctChange: null,
  anomalous: false,
  status: "ok",
  ...over,
});

const NET_SALES_DRIVERS: DriverCheck[] = [
  driver({}),
  driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 350, prior: 357 }),
  driver({ metric: "v4_inventory_snapshot.stockout_rate", displayName: "Stock-out Rate %", kind: "influence", direction: "inverse", current: 4.1, prior: 4.0 }),
  driver({ metric: "campaigns.incremental_revenue", displayName: "Incremental Revenue", kind: "influence", current: 90_000, prior: 92_000 }),
];

const UNMEASURED = [
  { factor: "Footfall", reason: "no visitor-count or door-sensor data — bills are the only traffic proxy" },
  { factor: "Weather", reason: "no weather feed is joined to the trading calendar" },
  { factor: "Marketing spend skew", reason: "campaign sends are checked, but whether spend was allocated away from this store is not modeled" },
];

const shortfall = { observed: 420_000, expected: 500_000, deviationPct: -16, typicalDeviationPct: 3.4, isAnomalous: true };

const lostSales = (over: Partial<StockoutLostSales>): StockoutLostSales => ({ windowDays: 7, items: [], totalInr: 0, gapInr: -80_000, pctOfGap: null, ...over });
const bottleGraphic = { skuName: "Bottle Graphic", zeroDays: 7, instockDays: 24, velocityPerDay: 10.79, priceInr: 749.3, estInr: 56_605 };

describe("§19.2 — the three-way breakdown closes every investigation", () => {
  const fullyRuledOut = base({
    outcome: "inconclusive",
    anomalyCheck: shortfall,
    dimensionsScanned: [{ dimension: "weekday", materiality: 0, topContributors: [] }],
    driverChecks: NET_SALES_DRIVERS,
  });
  const fullCtx: RenderContext = { ...ctx, unmeasured: UNMEASURED, lostSales: lostSales({}) };

  it("a fully-checked, unexplained case reads as a closed investigation: what was ruled out, what could not be checked", () => {
    const why = renderWhy(fullyRuledOut, fullCtx);
    expect(why).toBe(
      "Munim checked weekday. None of them made up any of the change. " +
        "In all, Munim checked 4 things; none of them explains it. " +
        "Ruled out: Bills, Average Bill Value (₹), Stock-out Rate % and Incremental Revenue. " +
        "No data to check: footfall, weather and marketing spend skew.",
    );
    expect(why).not.toMatch(CAUSAL_WORDS);
  });

  it("the stock-out driver is ruled out physically — no seller sat at zero — and absent factors are rows, not silence", () => {
    const rows = renderDrivers(fullyRuledOut, fullCtx);
    expect(rows).toContainEqual({ label: "Stock-out Rate %", value: "4.1", unit: "no best-seller ran out of stock this period — ruled out" });
    expect(rows).toContainEqual({ label: "Footfall", value: "—", unit: "no data to check" });
    expect(rows).toContainEqual({ label: "Weather", value: "—", unit: "no data to check" });
    expect(rows[rows.length - 1]).toEqual({ label: "Marketing spend skew", value: "—", unit: "no data to check" });
  });

  it("the fully-ruled-out case carries NO driver-derived action — the item's own line (the honest generic one) stands", () => {
    expect(renderAction(fullyRuledOut, fullCtx)).toBeNull();
    const r = renderInsight(fullyRuledOut, fullCtx);
    expect(r.action).toBeNull();
    expect(r.checks.map((c) => c.outcome)).toEqual(["ruled-out", "ruled-out", "ruled-out", "ruled-out", "not-measurable", "not-measurable", "not-measurable"]);
  });

  it("buckets render in order — contributes, consistent-not-confirmed, ruled out, undecided, not measured, not measurable", () => {
    const inv = base({
      outcome: "partial",
      anomalyCheck: shortfall,
      driverChecks: [
        driver({ anomalous: true, deviationPct: -12, pctChange: -14.3 }),
        driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 350, prior: 357, anomalous: false }),
        driver({ metric: "v4_inventory_snapshot.stockout_rate", displayName: "Stock-out Rate %", kind: "influence", direction: "inverse", current: 6.2, prior: 4.1, pctChange: 51.2, anomalous: true, deviationPct: 40 }),
        driver({ metric: "campaigns.incremental_revenue", displayName: "Incremental Revenue", kind: "influence", current: 90_000, prior: 92_000, anomalous: undefined, pctChange: -2.2 }),
      ],
      hypotheses: [{ rank: 1, statement: "…", dimension: "weekday", contributorKey: "Sat", verification: { verdict: "refuted", contributionPct: 4, detail: "…" } }],
      dimensionsScanned: [{ dimension: "weekday", materiality: 0.05, topContributors: [{ key: "Sat", current: 60_000, prior: 63_000, delta: -3_000, shareOfDelta: 0.04 }] }],
    });
    const why = renderWhy(inv, { ...ctx, unmeasured: UNMEASURED });
    expect(why).toContain("Stock-out Rate % also went up in the same period. This may be linked; it is not proven.");
    expect(why.endsWith(
      "Part of the change: Bills. Moved at the same time, not proven: Stock-out Rate %. " +
        'Ruled out: Average Bill Value (₹) and weekday "Sat". Checked, could not tell: Incremental Revenue. ' +
        "No data to check: footfall, weather and marketing spend skew.",
    )).toBe(true);
    expect(why).not.toMatch(CAUSAL_WORDS);
    const rows = renderDrivers(inv, { ...ctx, unmeasured: UNMEASURED });
    expect(rows).toContainEqual({ label: "Stock-out Rate %", value: "6.2", unit: "+40.0% against its normal level — moved at the same time, not proven" });
    expect(rows).toContainEqual({ label: "Incremental Revenue", value: "₹90.0k", unit: "−2.2% against the period before — could not tell" });
  });

  it("an anomalous driver that moved the other way is ruled out and says so", () => {
    const inv = base({
      outcome: "partial",
      anomalyCheck: shortfall,
      driverChecks: [driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 360, prior: 357, pctChange: 1, anomalous: true, deviationPct: 4.2 })],
    });
    expect(renderDrivers(inv, ctx)).toContainEqual({ label: "Average Bill Value (₹)", value: "₹360", unit: "+4.2% against its normal level — moved the other way, ruled out" });
    expect(renderWhy(inv, ctx)).toContain("Ruled out: Average Bill Value (₹).");
  });
});

describe("§19.3 — the stock-out lost-sales estimate, in its own hedged register", () => {
  const inv = base({ outcome: "partial", anomalyCheck: shortfall, driverChecks: NET_SALES_DRIVERS, dimensionsScanned: [{ dimension: "weekday", materiality: 0, topContributors: [] }] });
  const withEstimate: RenderContext = { ...ctx, unmeasured: UNMEASURED, lostSales: lostSales({ items: [bottleGraphic], totalInr: 56_605, gapInr: -80_000, pctOfGap: 70.8 }) };

  it("states the estimate, its share of the gap and its assumptions — never as a verified cause", () => {
    const why = renderWhy(inv, withEstimate);
    expect(why).toContain(
      "Being out of stock on Bottle Graphic (out of stock 7 of 7 days) cost about ₹56.6k, roughly 70.8% of the shortfall. " +
        "This is an estimate, not proven: it assumes normal sales on the days in stock (10.8 units a day) and that buyers did not switch to another product or store.",
    );
    // The stock-out check is a contribution, in the estimate's register — the paragraph must not ALSO list it as ruled out or as a plain influence.
    expect(why).toContain("Ruled out: Bills, Average Bill Value (₹) and Incremental Revenue.");
    expect(why).not.toContain("worth checking");
    expect(why).not.toMatch(/explains \d+%/);
    expect(why).not.toMatch(CAUSAL_WORDS);
  });

  it("renders the estimate block: the total against the gap, then each SKU with the inputs the number came from", () => {
    const rows = renderDrivers(inv, withEstimate);
    expect(rows).toContainEqual({ label: "Stock-out Rate %", value: "4.1", unit: "estimate below — not proven" });
    expect(rows).toContainEqual({ label: "Lost to stock-outs (estimate)", value: "₹56.6k", unit: "about 70.8% of the shortfall · assumes normal sales, no switching" });
    expect(rows).toContainEqual({ label: "Bottle Graphic — out of stock 7 of 7 days", value: "₹56.6k", unit: "10.8 a day × ₹749 · estimate" });
  });

  it("when the entity is NOT behind its baseline the estimate says so and claims no share", () => {
    const above = base({ ...inv, anomalyCheck: { observed: 700_000, expected: 450_000, deviationPct: 55.6, typicalDeviationPct: 16, isAnomalous: true } });
    const c: RenderContext = { ...ctx, lostSales: lostSales({ items: [bottleGraphic], totalInr: 56_605, gapInr: 250_000, pctOfGap: null }) };
    const why = renderWhy(above, c);
    expect(why).toContain("cost about ₹56.6k. This is an estimate, not proven: it assumes normal sales on the days in stock");
    expect(why).toContain("Malleshwaram is not behind what we expected this period, so this does not explain a shortfall.");
    expect(renderDrivers(above, c)).toContainEqual({ label: "Lost to stock-outs (estimate)", value: "₹56.6k", unit: "not against a shortfall · assumes normal sales, no switching" });
    expect(renderAction(above, c)).toBeNull();
  });

  it("several SKUs are summarised, a sub-1% share reads 'under 1%'", () => {
    const c: RenderContext = {
      ...ctx,
      lostSales: lostSales({
        items: [bottleGraphic, { ...bottleGraphic, skuName: "Belly Pot Candle - Pink", estInr: 57_713 }, { ...bottleGraphic, skuName: "Astro Supercute Bags", zeroDays: 2, estInr: 20_727 }],
        totalInr: 135_045,
        gapInr: -20_000_000,
        pctOfGap: 0.7,
      }),
    };
    expect(renderWhy(inv, c)).toContain("Being out of stock on 3 products (Bottle Graphic, Belly Pot Candle - Pink and Astro Supercute Bags) cost about ₹1.4L, roughly under 1% of the shortfall. This is an estimate, not proven: it assumes normal sales on the days in stock and that buyers did not switch");
  });
});

describe("§19.4 — the action is pulled from the driver that moved", () => {
  const inv = (drivers: DriverCheck[], over: Partial<Investigation> = {}) => base({ outcome: "partial", anomalyCheck: shortfall, driverChecks: drivers, ...over });

  it("a stock-out-explained shortfall recommends the transfer/PO in the Inventory & Cash summary's own words", () => {
    const c: RenderContext = { ...ctx, lostSales: lostSales({ items: [bottleGraphic], totalInr: 56_605, pctOfGap: 70.8 }) };
    expect(renderAction(inv(NET_SALES_DRIVERS), c)).toBe("Move stock of Bottle Graphic from a store that is not selling it, or raise a PO: Bottle Graphic was out of stock 7 of 7 days.");
    const many: RenderContext = { ...ctx, lostSales: lostSales({ items: [bottleGraphic, { ...bottleGraphic, skuName: "Belly Pot Candle - Pink" }, { ...bottleGraphic, skuName: "Astro Supercute Bags" }], totalInr: 1, pctOfGap: 1 }) };
    expect(renderAction(inv(NET_SALES_DRIVERS), many)).toBe("Move stock of Bottle Graphic, Belly Pot Candle - Pink and 1 more from a store that is not selling it, or raise a PO: 3 products were out of stock this period.");
  });

  it("a stock-out rate that moved with no estimate available points at stock cover on Inventory & Cash", () => {
    const d = [driver({ metric: "v4_inventory_snapshot.stockout_rate", displayName: "Stock-out Rate %", kind: "influence", direction: "inverse", current: 6.2, prior: 4.1, pctChange: 51.2, anomalous: true, deviationPct: 40 })];
    expect(renderAction(inv(d), ctx)).toBe("Check stock at Malleshwaram on Inventory & Cash: it ran out of stock more often than usual (+40.0% against normal).");
  });

  it("a basket-shaped shortfall points at pricing/assortment; a traffic-shaped one at the floor", () => {
    const basket = [driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 300, prior: 357, pctChange: -16, anomalous: true, deviationPct: -15.2 })];
    expect(renderAction(inv(basket), ctx)).toBe("Check prices and range at Malleshwaram: the average bill is what changed (−15.2% against normal).");
    const traffic = [driver({ anomalous: true, pctChange: -14.3, deviationPct: -12 }), driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 350, prior: 357, pctChange: -2, anomalous: false })];
    expect(renderAction(inv(traffic), ctx)).toBe("Ask the store lead what changed at Malleshwaram: bills fell −12.0% against normal. Check staffing, opening hours and shelf stock.");
    // Both legs moved: the larger arithmetic share decides.
    const both = [driver({ anomalous: true, pctChange: -3, deviationPct: -3 }), driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 300, prior: 357, pctChange: -13.4, anomalous: true, deviationPct: -12 })];
    expect(renderAction(inv(both), ctx)).toMatch(/^Check prices and range/);
  });

  it("an online-only brand is never sent to a store lead, a floor or another store's stock (PilotStore, 4-Oct-2026)", () => {
    const online: RenderContext = { ...ctx, entityLabel: "the business", noStores: true };
    const traffic = [driver({ anomalous: true, pctChange: -14.3, deviationPct: -12 }), driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 350, prior: 357, pctChange: -2, anomalous: false })];
    expect(renderAction(inv(traffic), online)).toBe("Check what changed on the site for the business: orders fell −12.0% against normal. Look at traffic, ads, checkout and best-sellers that are out of stock.");
    const basket = [driver({ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", current: 300, prior: 357, pctChange: -16, anomalous: true, deviationPct: -15.2 })];
    expect(renderAction(inv(basket), online)).toBe("Check prices and range for the business: the average order is what changed (−15.2% against normal).");
    const ls: RenderContext = { ...online, lostSales: lostSales({ items: [bottleGraphic], totalInr: 56_605, pctOfGap: 70.8 }) };
    expect(renderAction(inv(NET_SALES_DRIVERS), ls)).toBe("Restock Bottle Graphic or raise a PO: Bottle Graphic was out of stock 7 of 7 days.");
  });

  it("a campaign-shaped shortfall asks about the send list", () => {
    const d = [driver({ metric: "campaigns.incremental_revenue", displayName: "Incremental Revenue", kind: "influence", current: 60_000, prior: 92_000, pctChange: -34.8, anomalous: true, deviationPct: -30 })];
    expect(renderAction(inv(d), ctx)).toBe("Check whether Malleshwaram was in this week's campaign messages: sales from campaigns fell −30.0% along with sales.");
  });

  it("no action for a rise, for a non-anomaly, or for a move a slice explains — the item keeps its own line", () => {
    const traffic = [driver({ anomalous: true, pctChange: 14.3, deviationPct: 12 })];
    expect(renderAction(inv(traffic, { totalDelta: { current: 500_000, prior: 420_000, delta: 80_000, pctChange: 19 }, anomalyCheck: { ...shortfall, observed: 500_000, expected: 420_000, deviationPct: 19 } }), ctx)).toBeNull();
    expect(renderAction(base({ outcome: "not-an-anomaly", anomalyCheck: { ...shortfall, isAnomalous: false } }), ctx)).toBeNull();
    expect(
      renderAction(
        inv([driver({ anomalous: true, pctChange: -39.6, deviationPct: -30 })], {
          outcome: "explained",
          hypotheses: [{ rank: 1, statement: "…", dimension: "occasion_code", contributorKey: "friendship_day", verification: { verdict: "supported", contributionPct: 150, detail: "…" } }],
        }),
        ctx,
      ),
    ).toBeNull();
  });
});

describe("cluster lines — §13 root and symptoms (T4)", () => {
  const label = "HSR Layout · 7 days to 8 Aug — 8 items share this cause";
  const root: ActionCluster = { rootKey: "entity|sku|sku-08", role: "root", size: 8, label };
  const child: ActionCluster = { ...root, role: "child" };

  it("a root row's body closes with the count through its label", () => {
    expect(renderClusterLine(root)).toBe(label);
    expect(withClusterLine("₹41.0k frozen at HSR Layout against a 60-day shelf life.", root)).toBe(
      "₹41.0k frozen at HSR Layout against a 60-day shelf life. HSR Layout · 7 days to 8 Aug — 8 items share this cause.",
    );
  });

  it("a child row's body says which root it is part of", () => {
    expect(renderClusterLine(child)).toBe(`part of: ${label}`);
    expect(withClusterLine("₹3.2k frozen. ", child)).toBe(`₹3.2k frozen. part of: ${label}.`);
    expect(withClusterLine("₹3.2k frozen.", child)).not.toMatch(CAUSAL_WORDS);
  });
});
