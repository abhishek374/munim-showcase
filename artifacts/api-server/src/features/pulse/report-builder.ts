/**
 * Pulse report builder.
 *
 * All business figures (sales, bills, inventory) come exclusively from the
 * Data Service via the typed adapter in data-service-adapter.ts. No business
 * math is performed here — this file only formats and assembles view models
 * into human-readable report strings.
 *
 * Error contract: every function that fetches live data is async and returns a
 * Result<T>. The caller must check result.ok before using the data. Failures
 * are logged by the adapter; this file adds a context-specific log entry and
 * propagates the failure upward — it never substitutes zeros.
 */

import {
  fetchNetworkSummary,
  fetchStorePulse,
  fetchInventory,
  fetchHourlyPacing,
  fetchDropPerformance,
  fetchStorePulseList,
  fetchAllStorePulses,
  fetchAllStoreProfitPulses,
  fetchWeekly,
  fetchCategorySales,
  fetchCampaignAttribution,
  type NetworkSummaryViewModel,
  type StorePulseViewModel,
  type StoreProfitPulseViewModel,
  type InventoryViewModel,
  type HourlyPacingViewModel,
  type DropViewModel,
  type WeeklyViewModel,
  type CategorySalesViewModel,
  type CampaignViewModel,
  type AlertType,
} from "./data-service-adapter.js";
import { logger } from "../../lib/logger.js";

// ── Formatting helpers ────────────────────────────────────────────────────────

/**
 * ₹8.1L / ₹1.17Cr / ₹45.3K — the house currency ladder documented in
 * docs/PULSE-GUIDELINES.md's "Numbers" section. This function had no crore
 * tier at all until 2-Sep-2026 (any value ≥1L just grew L digits forever —
 * ₹9.7Cr would have shown as "₹970.0L"), which is a different bug from the
 * SAME family as answer-table-join.ts's `inrCompact` — that one is the
 * canonical, already-correct implementation of this exact ladder; keep the
 * two in sync if either changes (a real de-duplication needs
 * answer-table-join.ts to stay import-free by design, so this is a second
 * copy on purpose, not an oversight).
 */
export function formatCurrency(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_00_00_000) return `₹${(value / 1_00_00_000).toFixed(2)}Cr`;
  if (abs >= 1_00_000) return `₹${(value / 1_00_000).toFixed(1)}L`;
  if (abs >= 1_000) return `₹${(value / 1_000).toFixed(1)}K`;
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString("en-IN");
}

export function trendArrow(pct: number): string {
  return pct >= 0 ? "▲" : "▼";
}

export function absPct(pct: number): string {
  return Math.abs(pct).toFixed(1);
}

// ── Data aggregators (now async, data from Data Service) ─────────────────────

/**
 * Fetch the network summary view model from the Data Service.
 * Returns null and logs an error if the fetch fails or data is invalid.
 */
export async function getNetworkSummaryData(): Promise<NetworkSummaryViewModel | null> {
  const result = await fetchNetworkSummary();
  if (!result.ok) {
    logger.error(
      { kind: result.kind, error: result.error },
      "getNetworkSummaryData: Data Service fetch failed — cannot build network report",
    );
    return null;
  }
  return result.data;
}

/**
 * Fetch the store pulse view model for a given store from the Data Service.
 * Returns null and logs an error when the store is not found, data is invalid,
 * or the service is unavailable.
 */
export async function getStorePulseData(storeId: string): Promise<StorePulseViewModel | null> {
  const result = await fetchStorePulse(storeId);
  if (!result.ok) {
    logger.error(
      { storeId, kind: result.kind, error: result.error },
      "getStorePulseData: Data Service fetch failed — cannot build store report",
    );
    return null;
  }
  return result.data;
}

/** Working-capital (inventory) view model — R5. null on failure. */
export async function getInventoryData(): Promise<InventoryViewModel | null> {
  const result = await fetchInventory();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getInventoryData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Intra-day pacing view model for a store — R2. null on failure. */
export async function getHourlyPacingData(storeId: string): Promise<HourlyPacingViewModel | null> {
  const result = await fetchHourlyPacing(storeId);
  if (!result.ok) {
    logger.error({ storeId, kind: result.kind, error: result.error }, "getHourlyPacingData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Store pulse list (busiest first) — used to pick a representative store. */
export async function getStorePulseList(): Promise<Array<{ storeId: string; storeName: string }> | null> {
  const result = await fetchStorePulseList();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getStorePulseList: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Drop-performance view model — R6. null on failure. */
export async function getDropPerformanceData(): Promise<DropViewModel | null> {
  const result = await fetchDropPerformance();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getDropPerformanceData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Weekly network view model — R4. null on failure. */
export async function getWeeklyData(): Promise<WeeklyViewModel | null> {
  const result = await fetchWeekly();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getWeeklyData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Category-mix view model — R4 category_sales. null on failure. */
export async function getCategorySalesData(): Promise<CategorySalesViewModel | null> {
  const result = await fetchCategorySales();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getCategorySalesData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Campaign attribution view model — R7. null on failure. */
export async function getCampaignData(): Promise<CampaignViewModel | null> {
  const result = await fetchCampaignAttribution();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getCampaignData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Full validated per-store breakdown — digest driver rows (Daily Close, Store vs Store, Targets). */
export async function getAllStorePulsesData(): Promise<StorePulseViewModel[] | null> {
  const result = await fetchAllStorePulses();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getAllStorePulsesData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

/** Full validated per-store gross-profit breakdown (v4 universe) — the
 *  "Profit per store" pulse card, a SEPARATE fetch from
 *  getAllStorePulsesData (R8, net sales per store). null on failure. */
export async function getAllStoreProfitPulsesData(): Promise<StoreProfitPulseViewModel[] | null> {
  const result = await fetchAllStoreProfitPulses();
  if (!result.ok) {
    logger.error({ kind: result.kind, error: result.error }, "getAllStoreProfitPulsesData: Data Service fetch failed");
    return null;
  }
  return result.data;
}

// Re-export types so callers that import from this module don't need to
// import from the adapter directly.
export type {
  NetworkSummaryViewModel,
  StorePulseViewModel,
  StoreProfitPulseViewModel,
  InventoryViewModel,
  HourlyPacingViewModel,
  DropViewModel,
  WeeklyViewModel,
  CategorySalesViewModel,
  CampaignViewModel,
  AlertType,
};

// ── Message builders ──────────────────────────────────────────────────────────

/**
 * Build the founder (network) WhatsApp text message.
 * Returns null when data is unavailable — the caller must NOT send a partial/
 * empty message; it should log the failure and skip the send.
 */
export async function buildFounderMessage(): Promise<string | null> {
  const summary = await getNetworkSummaryData();
  if (!summary) return null;

  const salesArrow = trendArrow(summary.salesVs4wkAvgPct);
  const weekday = summary.baselineWeekday;
  const date = summary.reportDateLabel;

  const lines: string[] = [
    `🌐 *Network Morning Briefing — ${date}*`,
    ``,
    `💰 Network Sales: *${formatCurrency(summary.totalSalesYesterday)}*  ${salesArrow} ${absPct(summary.salesVs4wkAvgPct)}% vs usual ${weekday}`,
    `🧾 Total Bills: *${formatNumber(summary.totalBillsYesterday)}*   Avg Bill: *${formatCurrency(summary.avgBillNetwork)}*`,
    ``,
    `📈 Above avg: ${summary.storesAboveAvg} stores   📉 Below avg: ${summary.storesBelowAvg} stores`,
    `🥇 Top: *${summary.topStore}*`,
    `🔴 Lagging: *${summary.bottomStore}*`,
    ``,
    `📦 SKUs at risk: *${summary.totalSkusAtRisk}*   Cash frozen: *${formatCurrency(summary.cashFrozenTotal)}*`,
    ``,
    `_Briefings sent to all ${summary.storesAboveAvg + summary.storesBelowAvg} store managers at 7:30 AM_`,
  ];

  return lines.join("\n");
}

/**
 * Build the manager (store) WhatsApp text message.
 * Returns null when the store is unknown or data is unavailable.
 */
export async function buildManagerMessage(storeId: string): Promise<string | null> {
  const store = await getStorePulseData(storeId);
  if (!store) return null;

  const date = store.reportDateLabel;
  const salesArrow = trendArrow(store.salesVs4wkAvgPct);
  const billsArrow = trendArrow(store.billsVs4wkAvgPct);
  const avgBillArrow = trendArrow(store.avgBillVs4wkAvgPct);
  const weekday = store.baselineWeekday;

  const lines: string[] = [
    `📊 *${store.storeName} — ${date}*`,
    ``,
    `💰 Sales: *${formatCurrency(store.salesYesterday)}*  ${salesArrow} ${absPct(store.salesVs4wkAvgPct)}% vs usual ${weekday}`,
    `🧾 Bills: *${formatNumber(store.billsYesterday)}*  ${billsArrow} ${absPct(store.billsVs4wkAvgPct)}% vs usual ${weekday}`,
    `💳 Avg Bill: *${formatCurrency(store.avgBill)}*  ${avgBillArrow} ${absPct(store.avgBillVs4wkAvgPct)}% vs usual ${weekday}`,
    ``,
  ];

  if (store.topAlert) {
    lines.push(`⚠️ *Action needed:*`);
    lines.push(store.topAlert);
  } else {
    lines.push(`✅ All metrics on track — great work!`);
  }

  if (store.slippageHours) {
    lines.push(``);
    lines.push(`🕐 Slippage window: ${store.slippageHours}`);
  }

  lines.push(``);
  lines.push(`_Sent by Munim at 7:30 AM_`);

  return lines.join("\n");
}
