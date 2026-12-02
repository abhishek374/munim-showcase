/**
 * The stock-out lost-sales estimate, client side of the ONE computation
 * (HANDOFF-actions-across-boards §19.3). Pure — the executor call lives in
 * investigate.ts, so this module stays importable from a worktree with no
 * DATABASE_URL (munim-worktree-env).
 *
 * The number itself is computed once, in the data service's registry
 * (`metrics/inventory.py: stockout_lost_sales`, semantic metric
 * `v4_inventory_snapshot.stockout_lost_sales`) — the same path Ask Munim
 * would take for "how much did stock-outs cost Malleshwaram last week", so
 * the panel and Ask can never disagree on it. This file only reads the
 * per-SKU rows back and sets the total against the store's own gap.
 *
 * Why this is NOT contributionPct: a hypothesis share is a filtered
 * re-measure of an ADDITIVE slice of the metric's total (a store, a
 * category). A stock-out rate is not a slice of sales — filtering sales to
 * "stocked-out SKUs" measures nothing real. So the share here is a
 * different quantity — estimated foregone rupees over the gap — carried in
 * its own field (`pctOfGap`) and rendered in its own hedged register, never
 * mixed with a verified hypothesis's confidence.
 */
import type { MetricCall } from "../ask/metric-tool.js";
import type { Investigation } from "../ask/rca-engine.js";
import type { InvestigationTarget, StockoutLostSales, StockoutLostSalesItem } from "./types.js";

/** The executor call: the store's SKUs at zero this window, grouped by sku_id so each row carries its inputs. */
export function lostSalesCall(t: InvestigationTarget): MetricCall | null {
  const store = t.filters.filter((f) => f.column === "store_id");
  if (!store.length) return null;
  return {
    table: "v4_inventory_snapshot",
    metric: "stockout_lost_sales",
    dimension: ["sku_id"],
    filters: store,
    dateRange: { lastNDays: t.windowDays },
  };
}

/** The shortfall the estimate is read against — the premise check's gap when it ran, else window over window. */
export function gapOf(inv: Pick<Investigation, "anomalyCheck" | "totalDelta">): number {
  return inv.anomalyCheck ? inv.anomalyCheck.observed - inv.anomalyCheck.expected : inv.totalDelta.delta;
}

const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function itemOf(row: Record<string, unknown>): StockoutLostSalesItem | null {
  const skuName = typeof row["sku_name"] === "string" ? row["sku_name"] : typeof row["_name"] === "string" ? row["_name"] : null;
  const zeroDays = numOrNull(row["zero_days"]);
  if (!skuName || zeroDays === null) return null;
  const velocityPerDay = numOrNull(row["velocity_per_day"]);
  const priceInr = numOrNull(row["price_inr"]);
  const value = numOrNull(row["value"]);
  const estimable = row["estimable"] !== false && velocityPerDay !== null && priceInr !== null && value !== null;
  return {
    skuName,
    zeroDays,
    instockDays: numOrNull(row["instock_days"]) ?? 0,
    velocityPerDay,
    priceInr,
    estInr: estimable ? value : null,
  };
}

export function lostSalesFromSeries(series: Record<string, unknown>[] | undefined, gapInr: number | null, windowDays: number): StockoutLostSales {
  const items = (series ?? [])
    .map(itemOf)
    .filter((i): i is StockoutLostSalesItem => i !== null)
    .sort((a, z) => (z.estInr ?? 0) - (a.estInr ?? 0));
  const totalInr = items.reduce((s, i) => s + (i.estInr ?? 0), 0);
  const pctOfGap = gapInr !== null && gapInr < 0 && totalInr > 0 ? Number(((totalInr / -gapInr) * 100).toFixed(1)) : null;
  return { windowDays, items, totalInr, gapInr, pctOfGap };
}
