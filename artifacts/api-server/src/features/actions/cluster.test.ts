/**
 * Root and symptoms (T4) — the pure clustering rules, pinned on ledger-shaped
 * fixtures. No DB, no executor, no LLM: a value import of rca-engine.js would
 * pull the pool in, so the Investigation fixture is typed only.
 */
import { describe, expect, it } from "vitest";
import type { Investigation } from "../ask/rca-engine.js";
import { resolveLineage } from "../ask/semantic-layer/schema.js";
import { clusterActionRows, clusterFactsOf, clusterLabel, clusterStamps, metricRefOf, namedBy, ownsTarget, windowPhrase, type ClusterFacts, type LedgerRowLike } from "./cluster.js";
import { ledgerKeyForTarget, storeTarget } from "./investigation-target.js";
import type { ActionSeverity } from "./types.js";

const HSR = storeTarget("HSR Layout");
const HSR_KEY = ledgerKeyForTarget(HSR); // "v4_trading_day.net_sales|store_id=HSR Layout|7d"
const WINDOW = "2026-08-02 → 2026-08-08 vs 2026-07-26 → 2026-08-01";

const verified = (over: Partial<ClusterFacts> = {}): ClusterFacts => ({
  outcome: "explained",
  window: WINDOW,
  supportedSlices: 1,
  supportedSliceKeys: [],
  supportedDrivers: [],
  ...over,
});

const sku = (i: number): string => `sku-${String(i).padStart(2, "0")}`;
/** The store-week run found these SKUs to be where the move sits. */
const naming = (...ids: number[]): ClusterFacts => verified({ supportedSlices: ids.length, supportedSliceKeys: ids.map((i) => ({ dimension: "sku_id", key: sku(i) })) });

function row(over: Partial<LedgerRowLike> & { ledgerKey: string }): LedgerRowLike {
  return {
    metric: "v4_trading_day.net_sales",
    entity: null,
    entityLabel: null,
    windowDays: 7,
    targetKey: null,
    ownsTarget: false,
    stockout: false,
    severity: "needs_look" as ActionSeverity,
    impactRupees: 10_000,
    facts: null,
    ...over,
  };
}

/** A SKU row at HSR whose investigation ran on the store's week (the target the pass shared, §18.2). */
const skuAtHsr = (i: number, over: Partial<LedgerRowLike> = {}): LedgerRowLike =>
  row({
    ledgerKey: `entity|sku|sku-${String(i).padStart(2, "0")}`,
    entity: `sku|sku-${String(i).padStart(2, "0")}`,
    entityLabel: "HSR Layout",
    targetKey: HSR_KEY,
    impactRupees: 1_000 * i,
    facts: verified(),
    ...over,
  });

/** The store's own row on the same run — the only kind of row that can be a root. */
const hsrStore = (over: Partial<LedgerRowLike> = {}): LedgerRowLike =>
  row({ ledgerKey: "entity|store|s3", entity: "store|s3", entityLabel: "HSR Layout", targetKey: HSR_KEY, ownsTarget: true, impactRupees: 500, facts: verified(), ...over });

describe("clusterActionRows — rule (a): the same verified target", () => {
  it("(a) the store's row is the root and the SKUs its investigation names are its symptoms", () => {
    const named = [1, 2, 3, 4, 5, 6, 7];
    const rows = [...named.map((i) => skuAtHsr(i)), hsrStore({ facts: naming(...named) })];
    const { clusters, singles } = clusterActionRows(rows);
    expect(singles).toEqual([]);
    expect(clusters).toHaveLength(1);
    const c = clusters[0]!;
    expect(c.key).toBe(`target:${HSR_KEY}`);
    // The root is the row the run is about, not the largest symptom.
    expect(c.root.ledgerKey).toBe("entity|store|s3");
    expect(c.children.map((r) => r.ledgerKey)[0]).toBe("entity|sku|sku-07");
    expect(c.children).toHaveLength(7);
    expect(c.label).toBe("HSR Layout · 7 days to 8 Aug — 8 items share this cause");
    const stamps = clusterStamps(clusters);
    expect(stamps.get("entity|store|s3")).toEqual({ rootKey: "entity|store|s3", role: "root", size: 8, label: c.label });
    expect(stamps.get("entity|sku|sku-01")).toEqual({ rootKey: "entity|store|s3", role: "child", size: 8, label: c.label });
  });

  it("two unrelated SKUs at one store are not a cluster: sharing a store and a week is not sharing a cause", () => {
    // No store row in the list → nothing to be the root.
    expect(clusterActionRows([skuAtHsr(1), skuAtHsr(2)]).clusters).toEqual([]);
    // A store row, but its investigation names neither SKU → the three stay singles.
    const { clusters, singles } = clusterActionRows([skuAtHsr(1), skuAtHsr(2), hsrStore({ facts: verified({ supportedSliceKeys: [{ dimension: "category", key: "Candles" }] }) })]);
    expect(clusters).toEqual([]);
    expect(singles).toHaveLength(3);
    // It names one of them → a cluster of two; the other stays a single.
    const one = clusterActionRows([skuAtHsr(1), skuAtHsr(2), hsrStore({ facts: naming(2) })]);
    expect(one.clusters[0]!.children.map((r) => r.ledgerKey)).toEqual(["entity|sku|sku-02"]);
    expect(one.clusters[0]!.label).toBe("HSR Layout · 7 days to 8 Aug — 2 items share this cause");
    expect(one.singles.map((r) => r.ledgerKey)).toEqual(["entity|sku|sku-01"]);
  });

  it("a stock-out item is a symptom when the run verified the stock-out driver, and only then", () => {
    const out = skuAtHsr(1, { stockout: true });
    const dead = skuAtHsr(2);
    const driver = verified({ supportedDrivers: [{ table: "v4_inventory_snapshot", metric: "stockout_rate" }] });
    const { clusters, singles } = clusterActionRows([out, dead, hsrStore({ facts: driver })]);
    expect(clusters[0]!.children.map((r) => r.ledgerKey)).toEqual([out.ledgerKey]);
    expect(singles.map((r) => r.ledgerKey)).toEqual([dead.ledgerKey]);
    expect(clusterActionRows([out, hsrStore()]).clusters).toEqual([]);
  });

  it("(b) two rows with different targets → no cluster", () => {
    const a = hsrStore({ facts: naming(2) });
    const b = skuAtHsr(2, { targetKey: ledgerKeyForTarget(storeTarget("Yelahanka")), entityLabel: "Yelahanka" });
    const { clusters, singles } = clusterActionRows([a, b]);
    expect(clusters).toEqual([]);
    expect(singles.map((r) => r.ledgerKey)).toEqual([a.ledgerKey, b.ledgerKey]);
  });

  it("(c) an inconclusive investigation never joins, even on a matching target — nor a missing one, nor one with no supported slice", () => {
    const rows = [
      hsrStore({ facts: naming(1, 2, 3, 4, 5, 6) }),
      skuAtHsr(2),
      skuAtHsr(3, { facts: verified({ outcome: "inconclusive" }) }),
      skuAtHsr(4, { facts: null }),
      skuAtHsr(5, { facts: verified({ outcome: "not-an-anomaly" }) }),
      skuAtHsr(6, { facts: verified({ outcome: "partial", supportedSlices: 0 }) }),
    ];
    const { clusters, singles } = clusterActionRows(rows);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.children.length + 1).toBe(2);
    expect(singles.map((r) => r.ledgerKey).sort()).toEqual(["entity|sku|sku-03", "entity|sku|sku-04", "entity|sku|sku-05", "entity|sku|sku-06"]);
    // A root whose own investigation did not verify roots nothing.
    expect(clusterActionRows([hsrStore({ facts: verified({ outcome: "inconclusive", supportedSliceKeys: [{ dimension: "sku_id", key: sku(2) }] }) }), skuAtHsr(2)]).clusters).toEqual([]);
  });

  it("a partial outcome with a supported slice is verified enough", () => {
    const { clusters } = clusterActionRows([hsrStore({ facts: { ...naming(2), outcome: "partial" } }), skuAtHsr(2, { facts: verified({ outcome: "partial" }) })]);
    expect(clusters).toHaveLength(1);
  });

  it("ownsTarget: a store row owns the store's week, a SKU row at that store borrowed it", () => {
    expect(ownsTarget("store|s3", HSR)).toBe(true);
    expect(ownsTarget("sku|sku-01", HSR)).toBe(false);
    expect(ownsTarget(null, HSR)).toBe(false);
    expect(ownsTarget("category|Candles", { ...HSR, filters: [{ column: "category", op: "eq", value: "Candles" }] })).toBe(true);
    expect(ownsTarget(null, { ...HSR, filters: [] })).toBe(true);
    expect(ownsTarget("store|s3", null)).toBe(false);
    expect(namedBy(naming(1), skuAtHsr(1, { entity: "sku|name:sku-01" }))).toBe(true);
    expect(namedBy(naming(1), skuAtHsr(2))).toBe(false);
  });
});

describe("clusterActionRows — rule (b): lineage", () => {
  // The real edge: v4_inventory_current.capital_in_stock declares
  // v4_trading_day.net_sales as an influence driver (schema.ts, "sell-down
  // converts stock to cash"). days_of_cover declares no drivers of its own,
  // so it cannot be a lineage child today — capital_in_stock is the fixture.
  const M = { table: "v4_inventory_current", metric: "capital_in_stock" };
  const D = { table: "v4_trading_day", metric: "net_sales" };

  it("the schema really declares the edge the fixture relies on", () => {
    expect(resolveLineage(M.table, M.metric).explainedBy.map((n) => `${n.table}.${n.name}`)).toContain(`${D.table}.${D.metric}`);
  });

  const capital = row({
    ledgerKey: "lookback|inventory-aging|v4_inventory_current.capital_in_stock:s10:7d",
    metric: `${M.table}.${M.metric}`,
    entity: "store|s10",
    entityLabel: "Yelahanka",
    windowDays: 7,
    targetKey: "v4_inventory_current.capital_in_stock|store_id=s10|7d",
    facts: verified({ outcome: "partial", supportedDrivers: [D] }),
  });
  const sales = row({
    ledgerKey: "entity|store|s10",
    metric: `${D.table}.${D.metric}`,
    entity: "store|s10",
    entityLabel: "Yelahanka",
    windowDays: 7,
    severity: "act_today",
    impactRupees: 49_000,
    targetKey: ledgerKeyForTarget(storeTarget("Yelahanka")),
    ownsTarget: true,
  });

  it("(d) capital_in_stock flagged with a supported driver net_sales, and a flagged net_sales row for the same store/window → clustered with net_sales as the root", () => {
    const { clusters, singles } = clusterActionRows([capital, sales]);
    expect(singles).toEqual([]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.key).toBe(`lineage:${sales.ledgerKey}`);
    expect(clusters[0]!.root.ledgerKey).toBe(sales.ledgerKey);
    expect(clusters[0]!.children.map((r) => r.ledgerKey)).toEqual([capital.ledgerKey]);
    expect(clusters[0]!.label).toBe("Yelahanka · last 7 days — 2 items share this cause");
  });

  it("no cluster when the driver row is another entity, another window, or the edge is not declared", () => {
    expect(clusterActionRows([capital, { ...sales, entity: "store|s2" }]).clusters).toEqual([]);
    expect(clusterActionRows([capital, { ...sales, windowDays: 28 }]).clusters).toEqual([]);
    expect(clusterActionRows([capital, sales], { lineage: () => [] }).clusters).toEqual([]);
    // The driver moved, but the investigation did not verify anything else — still a verified fact? No: rule (b) needs a verified investigation too.
    expect(clusterActionRows([{ ...capital, facts: verified({ outcome: "inconclusive", supportedDrivers: [D] }) }, sales]).clusters).toEqual([]);
  });

  it("(f) a row joins only one cluster — the target rule wins over lineage", () => {
    // `sales` shares a verified target with a second row → target cluster;
    // `capital` would have taken `sales` as its lineage root, but the root
    // is spoken for, so capital stays single.
    const salesVerified = { ...sales, facts: verified({ supportedSliceKeys: [{ dimension: "sku_id", key: "sku-77" }] }) };
    const sibling = row({
      ledgerKey: "entity|sku|sku-77",
      entity: "sku|sku-77",
      entityLabel: "Yelahanka",
      targetKey: salesVerified.targetKey,
      facts: verified(),
    });
    const { clusters, singles } = clusterActionRows([capital, salesVerified, sibling]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.key).toBe(`target:${salesVerified.targetKey}`);
    expect(singles.map((r) => r.ledgerKey)).toEqual([capital.ledgerKey]);
    const all = [...clusters.flatMap((c) => [c.root, ...c.children]), ...singles].map((r) => r.ledgerKey);
    expect(new Set(all).size).toBe(3);
  });
});

describe("clusterActionRows — order and determinism", () => {
  it("(e) the same input twice, in any order, gives identical output", () => {
    const YEL = ledgerKeyForTarget(storeTarget("Yelahanka"));
    const rows = [
      ...Array.from({ length: 5 }, (_, i) => skuAtHsr(i + 1)),
      hsrStore({ facts: naming(1, 2, 3, 4, 5) }),
      hsrStore({ ledgerKey: "entity|store|s10", entity: "store|s10", entityLabel: "Yelahanka", targetKey: YEL, severity: "act_today", facts: naming(10) }),
      skuAtHsr(10, { targetKey: YEL, entityLabel: "Yelahanka" }),
      row({ ledgerKey: "item|web-flow|conversion" }),
    ];
    const a = clusterActionRows(rows);
    const b = clusterActionRows([...rows].reverse());
    expect(JSON.stringify(a)).toBe(JSON.stringify(clusterActionRows(rows)));
    expect(a.clusters.map((c) => c.key)).toEqual(b.clusters.map((c) => c.key));
    expect(a.clusters.map((c) => [c.root.ledgerKey, ...c.children.map((r) => r.ledgerKey)])).toEqual(
      b.clusters.map((c) => [c.root.ledgerKey, ...c.children.map((r) => r.ledgerKey)]),
    );
    // Most severe cluster first (Yelahanka holds an act_today), then the larger HSR one.
    expect(a.clusters[0]!.label.startsWith("Yelahanka")).toBe(true);
    expect(a.clusters[1]!.label.startsWith("HSR Layout")).toBe(true);
    expect(a.singles.map((r) => r.ledgerKey)).toEqual(["item|web-flow|conversion"]);
  });
});

describe("clusterFactsOf — the engine's verdicts, re-read", () => {
  const RCA_BUDGETS = { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 } as Investigation["budgets"];
  const inv: Investigation = {
    primaryMetric: "v4_inventory_current.capital_in_stock",
    window: WINDOW,
    totalDelta: { current: 1_200_000, prior: 1_000_000, delta: 200_000, pctChange: 20 },
    dimensionsScanned: [],
    dimensionsSkipped: [],
    hypotheses: [
      { rank: 1, statement: "…", dimension: "category", contributorKey: "Bags & Totes", verification: { verdict: "supported", contributionPct: 60, detail: "…" } },
      { rank: 2, statement: "…", dimension: "is_payday_window", contributorKey: "true", verification: { verdict: "supported", contributionPct: 210, detail: "…" } },
      { rank: 3, statement: "…", dimension: "store_id", contributorKey: "s2", verification: { verdict: "refuted", contributionPct: 4, detail: "…" } },
    ],
    outcome: "partial",
    priorsUsed: 0,
    budgets: RCA_BUDGETS,
    driverChecks: [
      // inverse driver, sales down while capital up → consistent
      { metric: "v4_trading_day.net_sales", displayName: "Net Sales", kind: "influence", direction: "inverse", relationship: "…", current: 9, prior: 10, pctChange: -10, anomalous: true, status: "ok" },
      // same-direction driver that moved the other way → not a supported driver
      { metric: "v4_inventory_snapshot.days_of_cover", displayName: "Days of Cover", kind: "influence", direction: "same", relationship: "…", current: 50, prior: 60, pctChange: -16, anomalous: true, status: "ok" },
      // within its range → not supported
      { metric: "v4_inventory_current.aged_stock_value", displayName: "Aged", kind: "component", direction: "same", relationship: "…", current: 1, prior: 1, pctChange: 1, anomalous: false, status: "ok" },
      { metric: "campaigns.incremental_revenue", displayName: "Campaigns", kind: "influence", direction: "same", relationship: "…", current: null, prior: null, pctChange: null, status: "unavailable" },
    ],
  };

  it("counts supported non-calendar slices and the drivers that moved the declared way", () => {
    expect(clusterFactsOf(inv)).toEqual({
      outcome: "partial",
      window: WINDOW,
      supportedSlices: 1,
      supportedSliceKeys: [{ dimension: "category", key: "Bags & Totes" }],
      supportedDrivers: [{ table: "v4_trading_day", metric: "net_sales" }],
    });
  });

  it("metricRefOf splits at the last dot and rejects a bare name", () => {
    expect(metricRefOf("v4_trading_day.net_sales")).toEqual({ table: "v4_trading_day", metric: "net_sales" });
    expect(metricRefOf("net_sales")).toBeNull();
    expect(metricRefOf(null)).toBeNull();
  });
});

describe("labels", () => {
  it("windowPhrase reads the window's end date from the engine label, never the clock", () => {
    expect(windowPhrase(7, WINDOW)).toBe("7 days to 8 Aug");
    expect(windowPhrase(1, "2026-08-08 vs 2026-08-01")).toBe("8 Aug");
    expect(windowPhrase(28, null)).toBe("last 28 days");
    expect(windowPhrase(null, null)).toBe("this window");
    expect(windowPhrase(null, WINDOW)).toBe("to 8 Aug");
  });

  it("clusterLabel falls back to the entity key's id when the target carries no label", () => {
    expect(clusterLabel(row({ ledgerKey: "k", entity: "category|Bags & Totes", windowDays: 28 }), 3)).toBe("Bags & Totes · last 28 days — 3 items share this cause");
  });
});
