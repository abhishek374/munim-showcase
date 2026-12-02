/**
 * The registry look-back scan is pure once the executor has answered — so the
 * pairing of calls into checks, the swing, the policy gate and the row's copy
 * are pinned here without a data service.
 */
import { describe, expect, it } from "vitest";
import type { MetricResult } from "../../ask/metric-tool.js";
import type { AlertPolicy, LookbackSpec, MetricDef } from "../../ask/semantic-layer/schema.js";
import { callsFor, entityModes, impactOf, lookbackPolicies, readChecks, registryItem, type RegistryPolicy } from "./registry.js";

const NET_SALES: MetricDef = {
  name: "net_sales",
  displayName: "Net Sales (₹)",
  formulaDescription: "",
  unit: "INR",
  baselineRule: "",
  spec: { kind: "simple", table: "agg_trading_day", aggregation: "SUM", column: "net_sales_inr" },
};

const SALES_7D: AlertPolicy & { lookback: LookbackSpec } = {
  dimension: "store_id",
  windowDays: 7,
  baseline: { method: "metric", metric: "forecast_net_sales", label: "forecast" },
  direction: "down",
  impact: { kind: "gap_vs_expected" },
  materiality: { minImpactInr: 50_000, minBaseInr: 100_000, minHistoryPoints: 3 },
  lookback: {
    board: "network-pulse",
    entities: "both",
    totalLabel: "The network",
    totalLabelNoStores: "The business",
    expected: { kind: "metric", metric: "forecast_net_sales", label: "forecast" },
    action: { each: "Ask the {name} store lead what changed this week.", total: "Read the store split before the weekly review.", noStores: "Read the week's orders against the forecast." },
  },
};
const P: RegistryPolicy = { table: "v4_trading_day", metric: NET_SALES, policy: SALES_7D };

const ok = (value: number | null, series?: Record<string, unknown>[]): MetricResult =>
  ({ call: { table: "v4_trading_day" }, status: "ok", value, series }) as MetricResult;

describe("callsFor — one executor batch per policy, whatever the entity count", () => {
  it("asks for this window and four prior ones, observed and expected, grouped by the dimension", () => {
    const calls = callsFor(P, "each");
    expect(calls).toHaveLength(10);
    expect(calls[0]).toEqual({ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetPeriods: 0 } });
    expect(calls[1]).toEqual({ table: "v4_trading_day", metric: "forecast_net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetPeriods: 0 } });
    expect(calls[9]!.dateRange).toEqual({ lastNDays: 7, offsetPeriods: 4 });
    expect(callsFor(P, "total")[0]!.dimension).toBeUndefined();
  });

  it("a weekday-matched expectation is the executor's own baselineWindow; a target needs no call; share_of adds one", () => {
    const wm: RegistryPolicy = { ...P, policy: { ...SALES_7D, baseline: { method: "weekday_matched", historyWindows: 4 }, lookback: { ...SALES_7D.lookback, expected: { kind: "weekday_matched" } } } };
    expect(callsFor(wm, "each")[1]).toMatchObject({ metric: "net_sales", baselineWindow: 7 });
    const tgt: RegistryPolicy = {
      ...P,
      policy: {
        ...SALES_7D,
        baseline: { method: "target", targetKey: "cover_days_target_band" },
        impact: { kind: "share_of", metric: "capital_in_stock", label: "Capital in stock" },
        lookback: { ...SALES_7D.lookback, expected: { kind: "target", targetKey: "cover_days_target_band" } },
      },
    };
    // A target is a constant: one observed window, no swing, plus the share_of call.
    const calls = callsFor(tgt, "each");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ metric: "capital_in_stock", dateRange: { lastNDays: 7 } });
    // A trailing expectation is the same metric over the N days before each window.
    const tr: RegistryPolicy = { ...P, policy: { ...SALES_7D, baseline: { method: "trailing", days: 28 }, lookback: { ...SALES_7D.lookback, expected: { kind: "trailing", days: 28 } } } };
    const trailing = callsFor(tr, "total");
    expect(trailing).toHaveLength(10);
    expect(trailing[1]!.dateRange).toEqual({ lastNDays: 28, offsetDays: 7 });
    expect(trailing[9]!.dateRange).toEqual({ lastNDays: 28, offsetDays: 35 });
  });
});

describe("readChecks — pairing the batch back into one check per entity", () => {
  const rows = (s1: number, s2: number) => [
    { store_id: "s1", store_name: "Jayanagar", value: s1 },
    { store_id: "s2", store_name: "Koramangala", value: s2 },
  ];
  // Jayanagar: 80% of forecast this week, 100/103/97/101% before. Koramangala: on forecast throughout.
  const results: MetricResult[] = [
    ok(null, rows(560_000, 700_000)), ok(null, rows(700_000, 700_000)),
    ok(null, rows(700_000, 700_000)), ok(null, rows(700_000, 700_000)),
    ok(null, rows(721_000, 700_000)), ok(null, rows(700_000, 700_000)),
    ok(null, rows(679_000, 700_000)), ok(null, rows(700_000, 700_000)),
    ok(null, rows(707_000, 700_000)), ok(null, rows(700_000, 700_000)),
  ];

  it("reads the deviation, the trimmed swing and the label off the decorated rows", () => {
    const checks = readChecks(P, "each", results);
    expect(checks).toHaveLength(2);
    const j = checks.find((c) => c.key === "s1")!;
    expect(j.label).toBe("Jayanagar");
    expect(j).toMatchObject({ observed: 560_000, expected: 700_000, deviationPct: -20, historyPoints: 4 });
    // prior |dev| = 0, 3, 3, 1 → drop the largest → mean(0, 3, 1) = 1.3
    expect(j.typicalDeviationPct).toBeCloseTo(1.3, 1);
    expect(checks.find((c) => c.key === "s2")!.deviationPct).toBe(0);
  });

  it("a total batch yields one check keyed null and named by the policy", () => {
    const total: MetricResult[] = [ok(1_260_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000), ok(1_400_000)];
    const [c] = readChecks(P, "total", total);
    expect(c).toMatchObject({ key: null, label: "The network", deviationPct: -10, historyPoints: 4 });
  });

  it("a target expectation is a constant; a band reads its low edge for direction down", () => {
    const tgt: RegistryPolicy = {
      table: "v4_inventory_snapshot",
      metric: { ...NET_SALES, name: "days_of_cover", displayName: "Days of Cover", unit: "days" },
      policy: {
        dimension: "category",
        windowDays: 28,
        baseline: { method: "target", targetKey: "cover_days_target_band" },
        direction: "down",
        impact: { kind: "restore_stock", table: "v4_inventory_current", metric: "capital_in_stock", label: "Stock to restore the band" },
        floorPct: 10,
        materiality: { minImpactInr: 500_000, minHistoryPoints: 0 },
        lookback: { board: "inventory-aging", entities: "each", expected: { kind: "target", targetKey: "cover_days_target_band" }, investigate: false, action: { each: "Bring {name} back inside the cover band." } },
      },
    };
    const cover = (v: number) => [{ category: "Bags & Totes", value: v }];
    const res: MetricResult[] = [ok(null, cover(37.7)), ok(null, [{ category: "Bags & Totes", value: 4_000_000 }])];
    const [c] = readChecks(tgt, "each", res);
    expect(c).toMatchObject({ key: "Bags & Totes", label: "Bags & Totes", observed: 37.7, expected: 55, shareBase: 4_000_000 });
    expect(c!.deviationPct).toBeCloseTo(-31.5, 1);
    // ₹ to restore the band: (55 − 37.7) days × (₹40L ÷ 37.7 days) ≈ ₹18.4L — a purchase requirement, said so.
    expect(impactOf(tgt, c!)).toBeCloseTo(1_835_544, -3);
    const item = registryItem(tgt, c!)!;
    // sev = 31.5 ÷ the policy's 10% floor = 3.1, impact ≥ 3 × ₹5L → act_today
    expect(item.severity).toBe("act_today");
    expect(item.title).toBe("Bags & Totes is 32% below its target range over the last 28 days");
    expect(item.contextLine).toMatch(/^How we measured: .* · ₹18\.4L of stock to buy to close the gap \(not lost sales\)$/);
    expect(item.target).toBeNull();
    expect(item.action).toBe("Bring Bags & Totes back inside the cover band.");
  });
});

describe("registryItem — the policy gate and the row's copy (guidelines §3/§4/§7)", () => {
  it("a store 31% behind a calm forecast over 7 days is act_today; the row names the forecast as the expectation", () => {
    const item = registryItem(P, { key: "s1", label: "Jayanagar", observed: 480_000, expected: 700_000, deviationPct: -31.4, typicalDeviationPct: 1.3, historyPoints: 4 })!;
    expect(item.severity).toBe("act_today");
    expect(item.impactInr).toBe(220_000);
    expect(item.title).toBe("Jayanagar is 31% below its forecast over the last 7 days");
    expect(item.body).toBe("Net Sales (₹): ₹4.8L over the last 7 days, against ₹7.0L for its forecast. Over 7-day periods it normally moves by about 1% either way.");
    expect(item.contextLine).toBe("How we measured: compared with its forecast, not last year · ₹2.2L short over the last 7 days");
    expect(item.action).toBe("Ask the Jayanagar store lead what changed this week.");
    expect(item.why).toBeNull();
    expect(item.target).toEqual({ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "s1" }], windowDays: 7, entityLabel: "Jayanagar" });
    expect(item.entity).toEqual({ kind: "store", id: "s1", label: "Jayanagar" });
    expect(item.patternKey).toBe("v4_trading_day.net_sales:s1:7d");
  });

  it("a rise, a gap inside the swing, and a gap under the ₹ floor are not rows; ₹1.4L at −20% is needs_look, not act_today", () => {
    const at = (observed: number, dev: number, swing: number) => registryItem(P, { key: "s1", label: "Jayanagar", observed, expected: 700_000, deviationPct: dev, typicalDeviationPct: swing, historyPoints: 4 });
    expect(at(800_000, 14.3, 5)).toBeNull();
    expect(at(658_000, -6, 15)).toBeNull();
    expect(registryItem(P, { key: "s1", label: "Jayanagar", observed: 160_000, expected: 200_000, deviationPct: -20, typicalDeviationPct: 2, historyPoints: 4 })).toBeNull();
    expect(at(560_000, -20, 1.3)!.severity).toBe("needs_look");
  });

  it("the total row uses the total action and no filter", () => {
    const item = registryItem(P, { key: null, label: "The network", observed: 5_600_000, expected: 7_000_000, deviationPct: -20, typicalDeviationPct: 2, historyPoints: 4 })!;
    expect(item.action).toBe("Read the store split before the weekly review.");
    expect(item.target?.filters).toEqual([]);
    expect(item.entity).toBeNull();
    expect(item.patternKey).toBe("v4_trading_day.net_sales:total:7d");
  });
});

describe("lookbackPolicies — what the semantic layer actually declares", () => {
  it("finds the Sales, Inventory and Web Flow look-back policies, each owned by a real board", () => {
    const policies = lookbackPolicies();
    const keys = policies.map((p) => `${p.table}.${p.metric.name}:${p.policy.windowDays}d:${p.policy.lookback.expected.kind}`);
    expect(keys).toEqual(
      expect.arrayContaining([
        "v4_trading_day.net_sales:7d:metric",
        "v4_trading_day.net_sales:28d:metric",
        "v4_inventory_snapshot.days_of_cover:28d:target",
        "fact_order_line.web_conversion_window:7d:trailing",
        "fact_order_line.web_conversion_window:28d:trailing",
        "fact_order_line.web_conversion_window:7d:target",
      ]),
    );
    for (const p of policies) expect(["network-pulse", "inventory-aging", "web-flow"]).toContain(p.policy.lookback.board);
  });
});

describe("an online-only brand (no physical stores) — PilotStore, 4-Oct-2026", () => {
  it("a store_id policy reads the total only: its one `web` store IS the total, and both readings flagged one shortfall twice", () => {
    expect(entityModes(P, false)).toEqual(["each", "total"]);
    expect(entityModes(P, true)).toEqual(["total"]);
    // A policy on another dimension is untouched.
    const cat: RegistryPolicy = { ...P, policy: { ...SALES_7D, dimension: "category", lookback: { ...SALES_7D.lookback, entities: "each" } } };
    expect(entityModes(cat, true)).toEqual(["each"]);
  });

  it("the total is named for the business, not a network of stores, and its step sends nobody to a store", () => {
    const total: MetricResult[] = Array.from({ length: 10 }, (_, i) => ok(i === 0 ? 1_260_000 : 1_400_000));
    const [c] = readChecks(P, "total", total, true);
    expect(c!.label).toBe("The business");
    const item = registryItem(P, c!, { noStores: true })!;
    expect(item.title).toBe("The business is 10% below its forecast over the last 7 days");
    expect(item.action).toBe("Read the week's orders against the forecast.");
    expect(item.action).not.toMatch(/store/i);
    expect(item.target?.entityLabel).toBe("the business");
    // Legacy keeps its words.
    expect(readChecks(P, "total", total)[0]!.label).toBe("The network");
    expect(registryItem(P, c!)!.action).toBe("Read the store split before the weekly review.");
  });

  it("the declared net-sales policies carry an online-only step with no store wording", () => {
    const sales = lookbackPolicies().filter((p) => p.metric.name === "net_sales" && p.policy.dimension === "store_id");
    expect(sales.length).toBeGreaterThanOrEqual(2);
    for (const p of sales) {
      expect(p.policy.lookback.totalLabelNoStores).toBe("The business");
      expect(p.policy.lookback.action.noStores).toBeTruthy();
      expect(p.policy.lookback.action.noStores).not.toMatch(/store lead|staffing|footfall|network/i);
    }
  });
});
