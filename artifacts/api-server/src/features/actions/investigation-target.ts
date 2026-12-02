/**
 * Ledger keys and staleness signatures — pure.
 *
 * §18.3: a ledger row IS a real-world entity. An item that names a SKU or a
 * store keys by that entity's stable id, whichever provider flagged it —
 * so Product Catalogue's declining SKU and Inventory & Cash's dead stock on
 * the same SKU are one row from the first pass, not two rows cross-referenced
 * later. The investigation a row runs (`ledgerKeyForTarget`) is a separate
 * identity: two rows on different entities can share one run per pass when
 * their targets coincide (two SKUs out at the same store both investigate
 * that store's week). The signature decides whether a stored investigation
 * is still valid (§17 item 5: only a meaningful change in magnitude or
 * severity re-runs it, not every scan).
 */
import type { FlaggedEntity, InvestigationTarget, ScannedActionItem } from "./types.js";

/** `col=value`, or `col=a,b,c` (sorted) for an `in` filter. */
function filterText(f: InvestigationTarget["filters"][number]): string {
  return `${f.column}=${Array.isArray(f.value) ? [...f.value].sort().join(",") : f.value}`;
}

/** `table.metric|col=value&col=value|Nd` — the investigation's identity; filters sorted so order never forks it. */
export function ledgerKeyForTarget(t: InvestigationTarget): string {
  const entity = t.filters.map(filterText).sort().join("&");
  return `${t.table}.${t.metric}|${entity}|${t.windowDays}d`;
}

/** `sku|sku-plush-09`, `store|s2` — the entity's identity across providers. */
export function entityKey(e: FlaggedEntity): string {
  return `${e.kind}|${e.id}`;
}

/**
 * An item that names a real-world entity keys by it. One that names none (a
 * cohort curve, an occasion note) is still tracked for lifecycle — keyed by
 * itself, so it can never merge with anything.
 */
export function ledgerKeyForItem(item: Pick<ScannedActionItem, "boardSlug" | "itemId" | "entity">): string {
  return item.entity ? `entity|${entityKey(item.entity)}` : `item|${item.boardSlug}|${item.itemId}`;
}

export function entityOf(t: InvestigationTarget): string {
  return t.filters.map(filterText).sort().join("&");
}

/**
 * Impact bucketed to half an order of magnitude: ₹17k and ₹21k are the same
 * signature (the investigation still holds), ₹17k → ₹90k is not.
 */
export function impactBucket(impactRupees: number): string {
  const v = Math.max(Math.abs(impactRupees), 1);
  return (Math.round(Math.log10(v) * 2) / 2).toFixed(1);
}

export function signatureFor(item: Pick<ScannedActionItem, "severity" | "impactRupees">): string {
  return `${item.severity}|${impactBucket(item.impactRupees)}`;
}

/**
 * The RCA engine's comparison is "last N days vs the N days before" on the
 * target table's own date axis. Windows are per table grain: the daily
 * trading fact reads a week; the weekly SKU fact needs four weeks to have
 * anything to compare.
 */
export const WINDOW_DAYS = {
  storeDaily: 7,
  skuWeekly: 28,
  /** A SKU's own daily fact: four weeks, so a 30-day decline has a window to compare. */
  skuDaily: 28,
  /** The 28-day forward note reads the network's last 28 days against the 28 before. */
  networkForward: 28,
  /** A launch cohort: at most two weeks, and never longer than half its age. */
  cohortMax: 14,
  cohortMin: 3,
} as const;

/** A store-scoped item investigates the store's own daily net sales — the
 * metric with the declared driver tree (bills / basket / stock-outs /
 * campaigns) that answers "what is happening at this store". */
export function storeTarget(storeName: string): InvestigationTarget {
  return {
    table: "v4_trading_day",
    metric: "net_sales",
    filters: [{ column: "store_id", op: "eq", value: storeName }],
    windowDays: WINDOW_DAYS.storeDaily,
    entityLabel: storeName,
  };
}

/**
 * A SKU-scoped item investigates the SKU's own daily net sales on the v3
 * fact the product and inventory boards compute from (`sales_sku_day`,
 * registered in the semantic layer since 8-Sep), keyed by the data service's
 * stable `sku_id` — names are not unique. This replaced the legacy
 * `sku_weekly_sales` shape, which was never wired: that table is the old
 * synthetic universe and contradicted the boards (4-Sep: the board said
 * "Soft Toy - Mini Coconut" was down 11% over 30 days, it said +7.6%).
 */
export function skuTarget(skuId: string, skuName: string): InvestigationTarget {
  return {
    table: "sales_sku_day",
    metric: "sku_net_sales",
    filters: [{ column: "sku_id", op: "eq", value: skuId }],
    windowDays: WINDOW_DAYS.skuDaily,
    entityLabel: skuName,
  };
}

/**
 * A launch cohort behind the catalogue's sell-through curve investigates the
 * cohort's own net sales — its SKUs together — over the most recent stretch
 * of its life it can compare: half its age, between 3 and 14 days, so both
 * windows fall after its launch. Null when the cohort is too young (under 6
 * days) or the snapshot predates the member list.
 */
export function cohortTarget(label: string, skuIds: string[] | undefined, cohortDate: string | undefined, latest: string): InvestigationTarget | null {
  if (!skuIds?.length || !cohortDate) return null;
  const age = Math.round((Date.parse(`${latest}T00:00:00Z`) - Date.parse(`${cohortDate}T00:00:00Z`)) / 86_400_000) + 1;
  const windowDays = Math.min(WINDOW_DAYS.cohortMax, Math.floor(age / 2));
  if (!Number.isFinite(windowDays) || windowDays < WINDOW_DAYS.cohortMin) return null;
  return {
    table: "sales_sku_day",
    metric: "sku_net_sales",
    filters: [{ column: "sku_id", op: "in", value: [...skuIds].sort() }],
    windowDays,
    entityLabel: `the ${label} launch cohort`,
  };
}

/**
 * The forward-28 note ("Next 28 days: we expect ₹X") investigates the whole
 * business's daily net sales over the last 28 days against the 28 before —
 * the trend the forecast is extrapolating. No filter: the network.
 */
export function networkTarget(): InvestigationTarget {
  return {
    table: "v4_trading_day",
    metric: "net_sales",
    filters: [],
    windowDays: WINDOW_DAYS.networkForward,
    entityLabel: "the whole business",
  };
}
