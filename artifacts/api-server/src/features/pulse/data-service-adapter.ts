/**
 * Data Service Adapter for Pulse reports.
 *
 * This is the ONLY place where Data Service response shapes are converted into
 * Pulse report view models. Nothing in the Pulse feature computes a business
 * figure independently — all sales, bills, and inventory totals come through
 * this adapter.
 *
 * Failure contract:
 *   Every fetch returns a Result<T> — either { ok: true; data: T } or
 *   { ok: false; error: string; kind: PulseDataErrorKind }.
 *   The caller must inspect `ok` before using `data`; the adapter never
 *   substitutes zeros or plausible demo values for missing or malformed data.
 */

import { logger } from "../../lib/logger.js";
import {
  getPinnedDataVersion,
  readDataServiceJson,
} from "../materializations/index.js";

const DATA_SVC = process.env.DATA_SERVICE_URL ?? "http://localhost:8099";
const TEST_FETCH_TIMEOUT_MS = 10_000;

// ── Error taxonomy ────────────────────────────────────────────────────────────

export type PulseDataErrorKind =
  | "timeout"          // Data Service/materialization did not respond in time
  | "service_error"    // Data Service returned a non-2xx status
  | "empty_data"       // The response payload contains no usable rows
  | "malformed_row"    // A required field is missing or wrong type
  | "unknown_store"    // Requested storeId not found in the pulse response
  | "date_gap"         // Baseline window has no prior same-weekday data
  | "partial_day"      // Latest store-day is incomplete (some stores missing)
  | "network_error";   // Low-level connection failure (ECONNREFUSED, etc.)

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; kind: PulseDataErrorKind };

// ── Data Service response shapes ──────────────────────────────────────────────

/** Shape returned by GET /data/v3/pulse/network-summary */
interface DSSummary {
  totalSalesYesterday: number;
  totalBillsYesterday: number;
  avgBillNetwork: number;
  /** null when the baseline window has no prior same-weekday data. */
  salesVs4wkAvgPct: number | null;
  topStore: string;
  bottomStore: string;
  storesAboveAvg: number;
  storesBelowAvg: number;
  totalSkusAtRisk: number;
  cashFrozenTotal: number;
  /** Distinct prior same-weekday dates behind the 4-week baseline. 0 = date gap. */
  baselineDays?: number;
  /** Stores that reported a row for the latest date vs stores expected. */
  storesReporting?: number;
  storesExpected?: number;
  baselineWeekday?: string;
  reportDateLabel?: string;
  /** Month-to-date network sales (1st of the reported month → yesterday). */
  mtdActual?: number;
  /** Day-of-month of the reported date and days in that month. */
  dayOfMonth?: number;
  daysInMonth?: number;
}

/** Shape of one element returned by GET /data/v3/pulse/stores */
interface DSStorePulse {
  storeId: string;
  storeName: string;
  salesYesterday: number;
  billsYesterday: number;
  avgBill: number;
  /** null when this store has no prior same-weekday baseline. */
  salesVs4wkAvgPct: number | null;
  billsVs4wkAvgPct: number | null;
  avgBillVs4wkAvgPct: number | null;
  /** Distinct prior same-weekday dates behind this store's baseline. 0 = date gap. */
  baselineDays?: number;
  slippageHours: string | null;
  topAlert: string | null;
  alertType: string;
  reportDateLabel?: string;
  mtdActual?: number;
  dayOfMonth?: number;
  daysInMonth?: number;
}

// ── Pulse view-model types ────────────────────────────────────────────────────

/** View model consumed by the network (founder) report builder and renderer. */
export interface NetworkSummaryViewModel {
  totalSalesYesterday: number;
  totalBillsYesterday: number;
  avgBillNetwork: number;
  salesVs4wkAvgPct: number;
  topStore: string;
  bottomStore: string;
  storesAboveAvg: number;
  storesBelowAvg: number;
  totalSkusAtRisk: number;
  cashFrozenTotal: number;
  /** Yesterday's weekday name, e.g. "Monday". Derived from reportDateLabel or computed. */
  baselineWeekday: string;
  /** Human-readable date string, e.g. "Mon, 8 Aug". */
  reportDateLabel: string;
  /** Month-to-date network sales — null when the service doesn't report it. */
  mtdActual: number | null;
  /** Month progress (day N of M) — null when the service doesn't report it. */
  dayOfMonth: number | null;
  daysInMonth: number | null;
}

/** Alert severity level used in store pulse view models and cards. */
export type AlertType = "critical" | "warning" | "positive" | "neutral";

/** View model consumed by the store (manager) report builder and renderer. */
export interface StorePulseViewModel {
  storeId: string;
  storeName: string;
  salesYesterday: number;
  billsYesterday: number;
  avgBill: number;
  salesVs4wkAvgPct: number;
  billsVs4wkAvgPct: number;
  avgBillVs4wkAvgPct: number;
  slippageHours: string | null;
  topAlert: string | null;
  alertType: AlertType;
  baselineWeekday: string;
  reportDateLabel: string;
  /** Month-to-date sales for this store — null when the service doesn't report it. */
  mtdActual: number | null;
  dayOfMonth: number | null;
  daysInMonth: number | null;
}

/** Shape returned by GET /data/v3/pulse/inventory */
interface DSInventoryAging {
  summary: {
    frozen30d: number;
    frozen60d: number;
    frozen90d: number;
    totalFrozenValue: number;
    totalSkusAtRisk: number;
    /** Full on-hand inventory at cost (qty × cost price). */
    totalStockValue: number;
    /** Frozen value in SKUs unsold for 90+ days. */
    deadStock90dValue: number;
    /** Days current stock lasts at the recent avg daily network sales rate. */
    coverDaysNetwork: number | null;
  };
  byStore: Array<{ storeId: string; storeName: string; skusOver90d: number; frozenValue: number }>;
}

/** Shape of one element returned by GET /data/v3/pulse/store-hourly/{id} */
interface DSHourlyRow {
  hour: number;
  label: string;
  bills: number;
  /** Weekday-matched expectation: median of the same hour on the 4 prior same weekdays. */
  expectedBills: number;
  /** Not carried by the v3 universe (no shift data) — never read by the view model. */
  staffOnShift?: number;
}

/** Shape returned by GET /data/v3/drops/{id}/sellthrough */
interface DSDropSellthrough {
  dropId: string;
  dropName: string;
  daysLive: number;
  skuBreakdown: Array<{
    skuName: string;
    networkSellthroughPct: number;
    unitsLeft: number;
    cashAtRisk: number;
  }>;
  byStore: Array<{ storeName: string; sellthroughPct: number }>;
}

/** Shape of one element returned by GET /data/v3/drops (OpenAPI `Drop`). */
interface DSDrop {
  id: string;
  name: string;
  status: string;
  daysLive: number;
}

// ── Additional pulse view models (inventory / hourly / drops) ─────────────────

/** Working-capital view model — backs R5 (Stock & Cash) inventory metrics. */
export interface InventoryViewModel {
  reportDateLabel: string;
  totalInventoryValue: number;
  /** Network cover days = frozen-vs-total proxy derived by the service. */
  coverDaysNetwork: number;
  deadStockValue: number;
  stockoutRiskSkus: number;
  /** Per-store frozen-value breakdown, sorted worst-first. Feeds digest driver rows. */
  byStore: Array<{ storeId: string; storeName: string; skusOver90d: number; frozenValue: number }>;
}

/** Intra-day pacing view model — backs R2 (Trading Alert) hourly metrics. */
export interface HourlyPacingViewModel {
  reportDateLabel: string;
  storeName: string;
  /** Network/store pacing vs the curve-phased expected, as a % (100 = on curve). */
  pacingPct: number;
  /** Largest single-hour shortfall in bills vs expected. */
  worstHourLabel: string;
  worstHourGap: number;
  rows: Array<{ label: string; bills: number; expectedBills: number }>;
}

/** Drop sell-through view model — backs R6 (Drop Performance) metrics. */
export interface DropViewModel {
  reportDateLabel: string;
  dropName: string;
  daysLive: number;
  /** Network sell-through % across all SKUs in the drop. */
  networkSellthroughPct: number;
  /** SKUs already >70% sold (reorder candidates). */
  reorderSkus: number;
  /** Cash stuck in SKUs <20% sold. */
  stuckCash: number;
  rows: Array<{ skuName: string; sellthroughPct: number }>;
}

// ── Weekly / category / campaign raw shapes ──────────────────────────────────

interface DSWeekly {
  weekEnding: string;
  weekSales: number;
  weekBills: number;
  avgBillWeek: number;
  salesVsPriorWeekPct: number | null;
  billsVsPriorWeekPct: number | null;
}

interface DSCategorySales {
  weekEnding: string;
  totalWeekSales: number;
  categories: Array<{
    category: string;
    weekSales: number;
    priorWeekSales: number | null;
    vsPriorWeekPct: number | null;
    sharePct: number | null;
  }>;
}

/** One element of GET /data/v3/campaigns/attribution (agg_campaign). */
interface DSCampaignRow {
  campaignId: string;
  campaignName: string;
  sentDate: string;
  status: string;
  liftPp: number;
  incrementalRevenue: number;
  roi: number;
  /** null on the v3 universe — comms_send recipients are identified
   *  customers by construction, so there is no match rate to report. */
  matchRatePct: number | null;
}

/** Weekly network view model — backs R4 (Weekly Review) orders metrics. */
export interface WeeklyViewModel {
  reportDateLabel: string;
  weekEnding: string;
  weekSales: number;
  weekBills: number;
  avgBillWeek: number;
  /** null = prior week unavailable (never fabricated as 0). */
  salesVsPriorWeekPct: number | null;
  billsVsPriorWeekPct: number | null;
}

/** Category-mix view model — backs the order_lines category_sales metric (R4). */
export interface CategorySalesViewModel {
  reportDateLabel: string;
  weekEnding: string;
  totalWeekSales: number;
  rows: Array<{
    category: string;
    weekSales: number;
    vsPriorWeekPct: number | null;
    sharePct: number;
  }>;
}

/** Campaign attribution view model — backs R7 (Campaign Result) metrics.
 *  All figures (lift, incremental revenue, ROI, match rate) are computed by
 *  the Data Service from raw treated/holdout counts — never locally. */
export interface CampaignViewModel {
  reportDateLabel: string;
  campaignName: string;
  sentDate: string;
  liftPp: number;
  incrementalRevenue: number;
  roi: number;
  /** null = not measurable on this source (v3 comms_send); renderers say so
   *  explicitly rather than dropping the row — the R7 rule is "never omit". */
  matchRatePct: number | null;
}

/** Shape of one element returned by GET /data/v3/pulse/store-profit. v4
 *  universe (agg_trading_day) — a SEPARATE endpoint from /data/v3/pulse/stores
 *  (net sales / bills per store, backs R8 Store Scorecard): gross_profit_inr and its
 *  weekday-matched baseline_profit_inr are precomputed once in
 *  agg_trading_day, the same columns Ask Munim's semantic layer and the
 *  Sales board's "Profit per store" tile read. */
interface DSStoreProfitPulse {
  storeId: string;
  storeName: string;
  grossProfitYesterday: number;
  netSalesYesterday: number;
  /** null when this store has no prior same-weekday profit baseline. */
  grossProfitVsBaselinePct: number | null;
  /** Distinct prior same-weekday dates behind this store's baseline. 0 = date gap. */
  baselineDays?: number;
  marginPct: number | null;
  /** Trailing 7 days of gross_profit_inr, oldest → newest. */
  profitTrend7d: number[];
  baselineWeekday?: string;
  reportDateLabel?: string;
}

/** View model consumed by the "Profit per store" pulse card + board tile. */
export interface StoreProfitPulseViewModel {
  storeId: string;
  storeName: string;
  grossProfitYesterday: number;
  netSalesYesterday: number;
  grossProfitVsBaselinePct: number;
  marginPct: number | null;
  profitTrend7d: number[];
  baselineWeekday: string;
  reportDateLabel: string;
}

// ── Fetch helper ──────────────────────────────────────────────────────────────

/** Thrown by fetchJson for non-2xx responses so callers can classify them
 *  as service_error (the service answered, but with a failure status). */
class HttpStatusError extends Error {
  constructor(public readonly status: number, path: string) {
    super(`Data Service HTTP ${status}: ${path}`);
    this.name = "HttpStatusError";
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  // Adapter unit tests intentionally replace global fetch with small fixture
  // routers and do not boot the materialization worker/Object Storage. Keep
  // those tests focused on shape validation; production never takes this path.
  if (process.env.NODE_ENV === "test") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(`${DATA_SVC}${path}`, {
        signal: controller.signal,
      });
      if (!response.ok) throw new HttpStatusError(response.status, path);
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const result = await readDataServiceJson<T>(path, {
      // Scheduled sends are freshness-critical. Wait for a current-version
      // snapshot instead of silently sending last-good stale figures.
      allowStale: false,
      priority: 0,
      version: getPinnedDataVersion(),
    });
    return result.data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.match(/Data service (\d{3})/i)?.[1];
    if (status) {
      throw new HttpStatusError(Number(status), path);
    }
    throw err;
  }
}

/** Map a fetchJson failure to the adapter's error taxonomy. */
function classifyFetchError(err: unknown): PulseDataErrorKind {
  if (err instanceof HttpStatusError) return "service_error";
  if (err instanceof Error && err.name === "AbortError") return "timeout";
  return "network_error";
}

// ── Date helpers ──────────────────────────────────────────────────────────────

/**
 * Derive a weekday name and formatted date label from the Data Service
 * reportDateLabel (e.g. "8 Aug 2026"). Falls back to yesterday-derived values
 * when the field is absent (never used for business figures).
 */
function deriveDateFields(reportDateLabel: string | undefined): {
  baselineWeekday: string;
  reportDateLabel: string;
} {
  if (reportDateLabel) {
    // Try to parse "D Mon YYYY" → full Date
    const parsed = new Date(reportDateLabel);
    if (!isNaN(parsed.getTime())) {
      return {
        baselineWeekday: parsed.toLocaleDateString("en-IN", { weekday: "long" }),
        reportDateLabel: parsed.toLocaleDateString("en-IN", {
          weekday: "short",
          day: "numeric",
          month: "short",
        }),
      };
    }
  }
  // Fallback: yesterday
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return {
    baselineWeekday: d.toLocaleDateString("en-IN", { weekday: "long" }),
    reportDateLabel: d.toLocaleDateString("en-IN", {
      weekday: "short",
      day: "numeric",
      month: "short",
    }),
  };
}

// ── Validation helpers ────────────────────────────────────────────────────────

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && isFinite(v);
}

function validateSummary(raw: DSSummary): string | null {
  const required: Array<keyof DSSummary> = [
    "totalSalesYesterday",
    "totalBillsYesterday",
    "avgBillNetwork",
    "topStore",
    "bottomStore",
    "storesAboveAvg",
    "storesBelowAvg",
    "totalSkusAtRisk",
    "cashFrozenTotal",
  ];
  for (const key of required) {
    const v = raw[key];
    if (v === null || v === undefined) return `missing field: ${key}`;
    if (key !== "topStore" && key !== "bottomStore" && !isFiniteNumber(v)) {
      return `field ${key} is not a finite number (got ${typeof v}: ${v})`;
    }
  }
  // salesVs4wkAvgPct is checked separately: null is a valid service answer
  // meaning "no baseline" — the date-gap guard turns it into an explicit
  // failure rather than a malformed-row failure.
  if (raw.salesVs4wkAvgPct === undefined) return "missing field: salesVs4wkAvgPct";
  if (raw.salesVs4wkAvgPct !== null && !isFiniteNumber(raw.salesVs4wkAvgPct)) {
    return `field salesVs4wkAvgPct is not a finite number or null (got ${typeof raw.salesVs4wkAvgPct})`;
  }
  return null;
}

function validateStorePulse(raw: DSStorePulse): string | null {
  if (!raw.storeId || typeof raw.storeId !== "string") return "missing storeId";
  if (!raw.storeName || typeof raw.storeName !== "string") return "missing storeName";
  const numericFields: Array<keyof DSStorePulse> = [
    "salesYesterday",
    "billsYesterday",
    "avgBill",
  ];
  for (const key of numericFields) {
    if (!isFiniteNumber(raw[key] as unknown)) {
      return `field ${key} is not a finite number for store ${raw.storeId}`;
    }
  }
  // Baseline pct fields: null is a valid "no baseline" answer handled by the
  // date-gap guard; anything else must be a finite number.
  const pctFields: Array<keyof DSStorePulse> = [
    "salesVs4wkAvgPct",
    "billsVs4wkAvgPct",
    "avgBillVs4wkAvgPct",
  ];
  for (const key of pctFields) {
    const v = raw[key] as unknown;
    if (v !== null && !isFiniteNumber(v)) {
      return `field ${key} is not a finite number or null for store ${raw.storeId}`;
    }
  }
  return null;
}

function coerceAlertType(raw: string | undefined): AlertType {
  if (raw === "critical" || raw === "warning" || raw === "positive" || raw === "neutral") {
    return raw;
  }
  return "neutral";
}

// ── Public adapter API ────────────────────────────────────────────────────────

/**
 * Fetch and validate the network summary from the Data Service.
 * Returns a typed view model on success or an explicit failure with kind.
 *
 * Never returns zeros in place of a failed fetch — callers must check `ok`.
 */
export async function fetchNetworkSummary(): Promise<Result<NetworkSummaryViewModel>> {
  let raw: DSSummary;
  try {
    raw = await fetchJson<DSSummary>("/data/v3/pulse/network-summary");
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/network-summary", kind }, error);
    return { ok: false, error, kind };
  }

  // Validate required fields
  const validationError = validateSummary(raw);
  if (validationError) {
    const error = `Malformed /data/v3/pulse/network-summary response: ${validationError}`;
    logger.error({ raw, path: "/data/v3/pulse/network-summary" }, error);
    return { ok: false, error, kind: "malformed_row" };
  }

  // Empty-data guard: both zeros means something is wrong
  if (raw.totalSalesYesterday === 0 && raw.totalBillsYesterday === 0) {
    const error = "Network summary returned zero sales and zero bills — data may be missing for this date";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "empty_data" };
  }

  // Partial-day guard: a "network" total computed from an incomplete latest
  // day would be plausible but wrong — refuse to build a founder report.
  if (
    raw.storesReporting !== undefined &&
    raw.storesExpected !== undefined &&
    raw.storesReporting < raw.storesExpected
  ) {
    const error = `Latest store-day is incomplete: ${raw.storesReporting}/${raw.storesExpected} stores reported — refusing to build a partial network report`;
    logger.error(
      { storesReporting: raw.storesReporting, storesExpected: raw.storesExpected, reportDateLabel: raw.reportDateLabel },
      error,
    );
    return { ok: false, error, kind: "partial_day" };
  }

  // Date-gap guard: the 4-week baseline must have at least one prior
  // same-weekday date, otherwise the vs-usual comparison is meaningless.
  if (raw.baselineDays === 0 || raw.salesVs4wkAvgPct === null) {
    const error = "Network summary has no prior same-weekday baseline data — date gap in source";
    logger.error({ reportDateLabel: raw.reportDateLabel, baselineDays: raw.baselineDays }, error);
    return { ok: false, error, kind: "date_gap" };
  }

  const dateFields = deriveDateFields(raw.reportDateLabel);

  logger.debug(
    { totalSalesYesterday: raw.totalSalesYesterday, topStore: raw.topStore },
    "fetchNetworkSummary: OK",
  );

  return {
    ok: true,
    data: {
      totalSalesYesterday: raw.totalSalesYesterday,
      totalBillsYesterday: raw.totalBillsYesterday,
      avgBillNetwork: raw.avgBillNetwork,
      salesVs4wkAvgPct: raw.salesVs4wkAvgPct,
      topStore: raw.topStore,
      bottomStore: raw.bottomStore,
      storesAboveAvg: raw.storesAboveAvg,
      storesBelowAvg: raw.storesBelowAvg,
      totalSkusAtRisk: raw.totalSkusAtRisk,
      cashFrozenTotal: raw.cashFrozenTotal,
      baselineWeekday: raw.baselineWeekday || dateFields.baselineWeekday,
      reportDateLabel: dateFields.reportDateLabel,
      mtdActual: isFiniteNumber(raw.mtdActual) ? raw.mtdActual : null,
      dayOfMonth: isFiniteNumber(raw.dayOfMonth) ? raw.dayOfMonth : null,
      daysInMonth: isFiniteNumber(raw.daysInMonth) ? raw.daysInMonth : null,
    },
  };
}

/**
 * Fetch and validate all store pulses, then return the view model for a single
 * store. Returns explicit failure if the store is not found, the list is empty,
 * or any row fails validation.
 *
 * Never returns plausible-looking zeros for a failed fetch.
 */
export async function fetchStorePulse(storeId: string): Promise<Result<StorePulseViewModel>> {
  let pulses: DSStorePulse[];
  try {
    pulses = await fetchJson<DSStorePulse[]>("/data/v3/pulse/stores");
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, storeId, path: "/data/v3/pulse/stores", kind }, error);
    return { ok: false, error, kind };
  }

  if (!Array.isArray(pulses) || pulses.length === 0) {
    const error = "Data Service returned empty store pulse list";
    logger.error({ storeId }, error);
    return { ok: false, error, kind: "empty_data" };
  }

  const raw = pulses.find((p) => p.storeId === storeId);
  if (!raw) {
    const error = `Store ${storeId} not found in /data/v3/pulse/stores (got ${pulses.length} stores)`;
    logger.error({ storeId, availableIds: pulses.map((p) => p.storeId) }, error);
    return { ok: false, error, kind: "unknown_store" };
  }

  const validationError = validateStorePulse(raw);
  if (validationError) {
    const error = `Malformed store pulse row for ${storeId}: ${validationError}`;
    logger.error({ raw, storeId }, error);
    return { ok: false, error, kind: "malformed_row" };
  }

  // Date-gap guard: this store must have at least one prior same-weekday
  // date behind its 4-week baseline. baselineDays === 0 (or null pct fields)
  // means the vs-usual comparison is invalid — fail visibly instead of
  // rendering a manager report with a fake 0% variance.
  if (
    raw.baselineDays === 0 ||
    raw.salesVs4wkAvgPct === null ||
    raw.billsVs4wkAvgPct === null ||
    raw.avgBillVs4wkAvgPct === null
  ) {
    const error = `Store ${storeId} has no prior same-weekday baseline data — date gap in source`;
    logger.error(
      { storeId, baselineDays: raw.baselineDays, reportDateLabel: raw.reportDateLabel },
      error,
    );
    return { ok: false, error, kind: "date_gap" };
  }

  // Date fields come from the Data Service row (reportDateLabel = the actual
  // report date of the underlying CSV data, not "yesterday" by assumption).
  const dateFields = deriveDateFields(raw.reportDateLabel);

  logger.debug({ storeId, salesYesterday: raw.salesYesterday }, "fetchStorePulse: OK");

  return {
    ok: true,
    data: {
      storeId: raw.storeId,
      storeName: raw.storeName,
      salesYesterday: raw.salesYesterday,
      billsYesterday: raw.billsYesterday,
      avgBill: raw.avgBill,
      salesVs4wkAvgPct: raw.salesVs4wkAvgPct,
      billsVs4wkAvgPct: raw.billsVs4wkAvgPct,
      avgBillVs4wkAvgPct: raw.avgBillVs4wkAvgPct,
      slippageHours: raw.slippageHours ?? null,
      topAlert: raw.topAlert ?? null,
      alertType: coerceAlertType(raw.alertType),
      baselineWeekday: dateFields.baselineWeekday,
      reportDateLabel: dateFields.reportDateLabel,
      mtdActual: isFiniteNumber(raw.mtdActual) ? raw.mtdActual : null,
      dayOfMonth: isFiniteNumber(raw.dayOfMonth) ? raw.dayOfMonth : null,
      daysInMonth: isFiniteNumber(raw.daysInMonth) ? raw.daysInMonth : null,
    },
  };
}

/**
 * Fetch the full store pulse list (sorted by sales, descending) from the Data
 * Service. Returns lightweight {storeId, storeName} pairs — used to pick a
 * representative store for network-scope, per-store endpoints (e.g. hourly
 * pacing). Returns an explicit failure; never fabricates a list.
 */
export async function fetchStorePulseList(): Promise<Result<Array<{ storeId: string; storeName: string }>>> {
  let pulses: DSStorePulse[];
  try {
    pulses = await fetchJson<DSStorePulse[]>("/data/v3/pulse/stores");
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/stores", kind }, error);
    return { ok: false, error, kind };
  }
  if (!Array.isArray(pulses) || pulses.length === 0) {
    return { ok: false, error: "Data Service returned empty store pulse list", kind: "empty_data" };
  }
  return { ok: true, data: pulses.map((p) => ({ storeId: p.storeId, storeName: p.storeName })) };
}

/**
 * Fetch and validate the FULL per-store pulse array (all stores, fully
 * validated — not filtered down to one). Feeds digest driver rows that need
 * a real store-level breakdown (Daily Close · Network, Store vs Store) and
 * per-store MTD pace (Targets). Rows with an individual date-gap/malformed
 * baseline are dropped rather than failing the whole call — a network-wide
 * digest card should not go missing because one store has no baseline yet.
 */
export async function fetchAllStorePulses(): Promise<Result<StorePulseViewModel[]>> {
  let pulses: DSStorePulse[];
  try {
    pulses = await fetchJson<DSStorePulse[]>("/data/v3/pulse/stores");
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/stores", kind }, error);
    return { ok: false, error, kind };
  }
  if (!Array.isArray(pulses) || pulses.length === 0) {
    return { ok: false, error: "Data Service returned empty store pulse list", kind: "empty_data" };
  }

  const rows: StorePulseViewModel[] = [];
  for (const raw of pulses) {
    if (validateStorePulse(raw)) continue;
    if (
      raw.salesVs4wkAvgPct === null ||
      raw.billsVs4wkAvgPct === null ||
      raw.avgBillVs4wkAvgPct === null ||
      raw.baselineDays === 0
    ) {
      continue; // date-gap store — excluded, never rendered as a fake 0%
    }
    const dateFields = deriveDateFields(raw.reportDateLabel);
    rows.push({
      storeId: raw.storeId,
      storeName: raw.storeName,
      salesYesterday: raw.salesYesterday,
      billsYesterday: raw.billsYesterday,
      avgBill: raw.avgBill,
      salesVs4wkAvgPct: raw.salesVs4wkAvgPct,
      billsVs4wkAvgPct: raw.billsVs4wkAvgPct,
      avgBillVs4wkAvgPct: raw.avgBillVs4wkAvgPct,
      slippageHours: raw.slippageHours ?? null,
      topAlert: raw.topAlert ?? null,
      alertType: coerceAlertType(raw.alertType),
      baselineWeekday: dateFields.baselineWeekday,
      reportDateLabel: dateFields.reportDateLabel,
      mtdActual: isFiniteNumber(raw.mtdActual) ? raw.mtdActual : null,
      dayOfMonth: isFiniteNumber(raw.dayOfMonth) ? raw.dayOfMonth : null,
      daysInMonth: isFiniteNumber(raw.daysInMonth) ? raw.daysInMonth : null,
    });
  }
  if (rows.length === 0) {
    return { ok: false, error: "No store has a valid baseline — cannot build a network breakdown", kind: "date_gap" };
  }
  return { ok: true, data: rows.sort((a, b) => b.salesYesterday - a.salesYesterday) };
}

function validateStoreProfitPulse(raw: DSStoreProfitPulse): string | null {
  if (!raw.storeId || typeof raw.storeId !== "string") return "missing storeId";
  if (!raw.storeName || typeof raw.storeName !== "string") return "missing storeName";
  const numericFields: Array<keyof DSStoreProfitPulse> = ["grossProfitYesterday", "netSalesYesterday"];
  for (const key of numericFields) {
    if (!isFiniteNumber(raw[key] as unknown)) {
      return `field ${key} is not a finite number for store ${raw.storeId}`;
    }
  }
  if (raw.grossProfitVsBaselinePct !== null && !isFiniteNumber(raw.grossProfitVsBaselinePct)) {
    return `field grossProfitVsBaselinePct is not a finite number or null for store ${raw.storeId}`;
  }
  if (raw.marginPct !== null && !isFiniteNumber(raw.marginPct)) {
    return `field marginPct is not a finite number or null for store ${raw.storeId}`;
  }
  if (!Array.isArray(raw.profitTrend7d) || raw.profitTrend7d.some((v) => !isFiniteNumber(v))) {
    return `field profitTrend7d is not an array of finite numbers for store ${raw.storeId}`;
  }
  return null;
}

/**
 * Fetch and validate the FULL per-store gross-profit breakdown (v4 universe,
 * agg_trading_day) from the Data Service. Backs the "Profit per store" pulse
 * card — a SEPARATE fetch from fetchAllStorePulses (R8, net sales per store):
 * gross_profit_inr / baseline_profit_inr are the same columns the Sales
 * board's "Profit per store" tile and Ask Munim's v4_trading_day.gross_profit
 * read, so the pulse card can never disagree with either.
 *
 * A store with no prior same-weekday baseline yet (date gap) is dropped
 * rather than failing the whole call, matching fetchAllStorePulses.
 */
export async function fetchAllStoreProfitPulses(): Promise<Result<StoreProfitPulseViewModel[]>> {
  let pulses: DSStoreProfitPulse[];
  try {
    pulses = await fetchJson<DSStoreProfitPulse[]>("/data/v3/pulse/store-profit");
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/store-profit", kind }, error);
    return { ok: false, error, kind };
  }
  if (!Array.isArray(pulses) || pulses.length === 0) {
    return { ok: false, error: "Data Service returned empty profit pulse list", kind: "empty_data" };
  }

  const rows: StoreProfitPulseViewModel[] = [];
  for (const raw of pulses) {
    if (validateStoreProfitPulse(raw)) continue;
    if (raw.grossProfitVsBaselinePct === null || raw.baselineDays === 0) {
      continue; // date-gap store — excluded, never rendered as a fake 0%
    }
    const dateFields = deriveDateFields(raw.reportDateLabel);
    rows.push({
      storeId: raw.storeId,
      storeName: raw.storeName,
      grossProfitYesterday: raw.grossProfitYesterday,
      netSalesYesterday: raw.netSalesYesterday,
      grossProfitVsBaselinePct: raw.grossProfitVsBaselinePct,
      marginPct: raw.marginPct,
      profitTrend7d: raw.profitTrend7d,
      baselineWeekday: raw.baselineWeekday ?? dateFields.baselineWeekday,
      reportDateLabel: raw.reportDateLabel ?? dateFields.reportDateLabel,
    });
  }
  if (rows.length === 0) {
    return { ok: false, error: "No store has a valid profit baseline — cannot build a network breakdown", kind: "date_gap" };
  }
  return { ok: true, data: rows.sort((a, b) => b.grossProfitYesterday - a.grossProfitYesterday) };
}

/**
 * Fetch the working-capital (inventory) view model from the Data Service.
 * Backs R5 (Stock & Cash). All figures come from /data/v3/pulse/inventory plus
 * the network summary's reportDateLabel — no local inventory math.
 */
export async function fetchInventory(): Promise<Result<InventoryViewModel>> {
  let raw: DSInventoryAging;
  let summaryRaw: DSSummary;
  try {
    [raw, summaryRaw] = await Promise.all([
      fetchJson<DSInventoryAging>("/data/v3/pulse/inventory"),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/inventory", kind }, error);
    return { ok: false, error, kind };
  }

  if (!raw?.summary || !isFiniteNumber(raw.summary.totalFrozenValue)) {
    const error = "Malformed /data/v3/pulse/inventory response: missing summary totals";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "malformed_row" };
  }
  if (raw.summary.totalSkusAtRisk === 0 && raw.summary.totalFrozenValue === 0) {
    const error = "Inventory aging returned zero frozen value and zero SKUs at risk — data may be missing";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "empty_data" };
  }

  // All working-capital figures come straight from the service:
  //   totalStockValue   — full on-hand inventory at cost
  //   coverDaysNetwork  — stock ÷ recent avg daily network sales (service-computed)
  //   deadStock90dValue — frozen value in SKUs unsold for 90+ days
  const { totalStockValue, coverDaysNetwork, deadStock90dValue } = raw.summary;
  if (
    !isFiniteNumber(totalStockValue) ||
    !isFiniteNumber(deadStock90dValue) ||
    !isFiniteNumber(coverDaysNetwork)
  ) {
    const error =
      "Malformed /data/v3/pulse/inventory response: missing totalStockValue/coverDaysNetwork/deadStock90dValue";
    logger.error({ summary: raw.summary }, error);
    return { ok: false, error, kind: "malformed_row" };
  }

  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);

  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      totalInventoryValue: totalStockValue,
      coverDaysNetwork,
      deadStockValue: deadStock90dValue,
      stockoutRiskSkus: raw.summary.totalSkusAtRisk,
      byStore: Array.isArray(raw.byStore) ? raw.byStore.sort((a, b) => b.frozenValue - a.frozenValue) : [],
    },
  };
}

/**
 * Fetch the intra-day pacing view model for a store from the Data Service.
 * Backs R2 (Trading Alert). Pacing and the worst-hour gap are computed from
 * the service's /hourly rows (actual vs expected bills) — no local curve math
 * beyond summing the service-provided actual/expected values.
 */
export async function fetchHourlyPacing(storeId: string): Promise<Result<HourlyPacingViewModel>> {
  let rows: DSHourlyRow[];
  let summaryRaw: DSSummary;
  try {
    [rows, summaryRaw] = await Promise.all([
      fetchJson<DSHourlyRow[]>(`/data/v3/pulse/store-hourly/${storeId}`),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, storeId, path: "/data/v3/pulse/store-hourly/{id}", kind }, error);
    return { ok: false, error, kind };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    const error = `Data Service returned empty hourly rows for store ${storeId}`;
    logger.error({ storeId }, error);
    return { ok: false, error, kind: "empty_data" };
  }

  const totalBills = rows.reduce((s, r) => s + (r.bills ?? 0), 0);
  const totalExpected = rows.reduce((s, r) => s + (r.expectedBills ?? 0), 0);
  if (totalExpected === 0) {
    const error = `Hourly expected bills sum to zero for store ${storeId} — cannot compute pacing`;
    logger.error({ storeId }, error);
    return { ok: false, error, kind: "malformed_row" };
  }
  const pacingPct = Math.round((totalBills / totalExpected) * 100);

  // Worst single-hour shortfall (expected − actual), from service rows only.
  let worst = rows[0]!;
  let worstGap = -Infinity;
  for (const r of rows) {
    const gap = (r.expectedBills ?? 0) - (r.bills ?? 0);
    if (gap > worstGap) {
      worstGap = gap;
      worst = r;
    }
  }

  // The hourly rows carry no store name; the renderer labels the card by id
  // (the caller resolved the id from the store pulse list already).
  const store = storeId;
  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);

  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      storeName: store,
      pacingPct,
      worstHourLabel: worst.label,
      worstHourGap: Math.max(0, Math.round(worstGap)),
      rows: rows.map((r) => ({ label: r.label, bills: r.bills, expectedBills: r.expectedBills })),
    },
  };
}

/**
 * Fetch the drop-performance view model from the Data Service.
 * Backs R6 (Drop Performance). Picks the most recently launched active drop
 * and returns its service-computed sell-through, reorder count, and stuck cash.
 */
export async function fetchDropPerformance(): Promise<Result<DropViewModel>> {
  let drops: DSDrop[];
  let summaryRaw: DSSummary;
  try {
    [drops, summaryRaw] = await Promise.all([
      fetchJson<DSDrop[]>("/data/v3/drops"),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/drops", kind }, error);
    return { ok: false, error, kind };
  }

  const active = drops.filter((d) => d.status === "active");
  const chosen = (active.length ? active : drops).sort((a, b) => a.daysLive - b.daysLive)[0];
  if (!chosen) {
    const error = "Data Service returned no drops — cannot build drop performance report";
    logger.error({}, error);
    return { ok: false, error, kind: "empty_data" };
  }

  let detail: DSDropSellthrough;
  try {
    detail = await fetchJson<DSDropSellthrough>(`/data/v3/drops/${chosen.id}/sellthrough`);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, dropId: chosen.id, kind }, error);
    return { ok: false, error, kind };
  }

  if (!Array.isArray(detail.skuBreakdown) || detail.skuBreakdown.length === 0) {
    const error = `Drop ${chosen.id} has no SKU breakdown — cannot build report`;
    logger.error({ dropId: chosen.id }, error);
    return { ok: false, error, kind: "empty_data" };
  }

  const skus = detail.skuBreakdown;
  const totalReceived = skus.length;
  const networkSellthroughPct =
    Math.round((skus.reduce((s, k) => s + k.networkSellthroughPct, 0) / totalReceived) * 10) / 10;
  const reorderSkus = skus.filter((k) => k.networkSellthroughPct >= 70).length;
  const stuckCash = skus
    .filter((k) => k.networkSellthroughPct < 20)
    .reduce((s, k) => s + (k.cashAtRisk ?? 0), 0);

  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);

  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      dropName: detail.dropName,
      daysLive: detail.daysLive,
      networkSellthroughPct,
      reorderSkus,
      stuckCash,
      rows: skus.slice(0, 6).map((k) => ({ skuName: k.skuName, sellthroughPct: k.networkSellthroughPct })),
    },
  };
}

/**
 * Fetch the weekly network view model from the Data Service.
 * Backs R4 (Weekly Review) orders metrics — week sales/bills/AOV vs prior week.
 */
export async function fetchWeekly(): Promise<Result<WeeklyViewModel>> {
  let raw: DSWeekly;
  let summaryRaw: DSSummary;
  try {
    [raw, summaryRaw] = await Promise.all([
      fetchJson<DSWeekly>("/data/v3/pulse/weekly"),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/weekly", kind }, error);
    return { ok: false, error, kind };
  }

  if (
    !isFiniteNumber(raw?.weekSales) ||
    !isFiniteNumber(raw?.weekBills) ||
    !isFiniteNumber(raw?.avgBillWeek) ||
    typeof raw?.weekEnding !== "string"
  ) {
    const error = "Malformed /data/v3/pulse/weekly response: missing week totals";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "malformed_row" };
  }
  if (raw.weekSales <= 0 || raw.weekBills <= 0) {
    const error = "Weekly totals are zero — data may be missing";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "empty_data" };
  }
  for (const key of ["salesVsPriorWeekPct", "billsVsPriorWeekPct"] as const) {
    const v = raw[key];
    if (v !== null && !isFiniteNumber(v)) {
      const error = `Malformed /data/v3/pulse/weekly response: ${key} is not a finite number or null`;
      logger.error({ raw }, error);
      return { ok: false, error, kind: "malformed_row" };
    }
  }

  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);
  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      weekEnding: raw.weekEnding,
      weekSales: raw.weekSales,
      weekBills: raw.weekBills,
      avgBillWeek: raw.avgBillWeek,
      salesVsPriorWeekPct: raw.salesVsPriorWeekPct,
      billsVsPriorWeekPct: raw.billsVsPriorWeekPct,
    },
  };
}

/**
 * Fetch the category-mix view model from the Data Service.
 * Backs the order_lines category_sales metric (R4 Weekly Review).
 */
export async function fetchCategorySales(): Promise<Result<CategorySalesViewModel>> {
  let raw: DSCategorySales;
  let summaryRaw: DSSummary;
  try {
    [raw, summaryRaw] = await Promise.all([
      fetchJson<DSCategorySales>("/data/v3/pulse/category-sales"),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/pulse/category-sales", kind }, error);
    return { ok: false, error, kind };
  }

  if (!Array.isArray(raw?.categories) || raw.categories.length === 0) {
    const error = "Data Service returned no category rows — cannot build category mix";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "empty_data" };
  }
  if (!isFiniteNumber(raw.totalWeekSales) || raw.totalWeekSales <= 0) {
    const error = "Malformed /data/v3/pulse/category-sales response: totalWeekSales missing or zero";
    logger.error({ raw }, error);
    return { ok: false, error, kind: "malformed_row" };
  }
  for (const c of raw.categories) {
    if (!c.category || !isFiniteNumber(c.weekSales) || !isFiniteNumber(c.sharePct as unknown)) {
      const error = `Malformed category row: ${JSON.stringify(c)}`;
      logger.error({ row: c }, error);
      return { ok: false, error, kind: "malformed_row" };
    }
  }

  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);
  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      weekEnding: raw.weekEnding,
      totalWeekSales: raw.totalWeekSales,
      rows: raw.categories.map((c) => ({
        category: c.category,
        weekSales: c.weekSales,
        vsPriorWeekPct: c.vsPriorWeekPct,
        sharePct: c.sharePct as number,
      })),
    },
  };
}

/**
 * Fetch the campaign attribution view model from the Data Service.
 * Backs R7 (Campaign Result). Picks the most recently sent campaign (the
 * service sorts by sentDate descending). All attribution figures — lift,
 * incremental revenue, ROI, match rate — are service-computed from raw
 * treated/holdout counts; nothing is calculated here.
 */
export async function fetchCampaignAttribution(): Promise<Result<CampaignViewModel>> {
  let rows: DSCampaignRow[];
  let summaryRaw: DSSummary;
  try {
    [rows, summaryRaw] = await Promise.all([
      fetchJson<DSCampaignRow[]>("/data/v3/campaigns/attribution"),
      fetchJson<DSSummary>("/data/v3/pulse/network-summary"),
    ]);
  } catch (err) {
    const kind = classifyFetchError(err);
    const error = `Data Service unavailable: ${err instanceof Error ? err.message : String(err)}`;
    logger.error({ err, path: "/data/v3/campaigns/attribution", kind }, error);
    return { ok: false, error, kind };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    const error = "Data Service returned no campaigns — cannot build campaign report";
    logger.error({}, error);
    return { ok: false, error, kind: "empty_data" };
  }

  const latest = rows[0]!;
  const required: Array<keyof DSCampaignRow> = ["liftPp", "incrementalRevenue", "roi"];
  for (const key of required) {
    if (!isFiniteNumber(latest[key] as unknown)) {
      const error = `Malformed campaign attribution row: ${key} is not a finite number`;
      logger.error({ row: latest }, error);
      return { ok: false, error, kind: "malformed_row" };
    }
  }
  // matchRatePct is nullable (not measurable on v3) but never anything else.
  if (latest.matchRatePct !== null && !isFiniteNumber(latest.matchRatePct as unknown)) {
    const error = "Malformed campaign attribution row: matchRatePct is neither null nor a finite number";
    logger.error({ row: latest }, error);
    return { ok: false, error, kind: "malformed_row" };
  }
  if (!latest.campaignName || typeof latest.campaignName !== "string") {
    const error = "Malformed campaign attribution row: missing campaignName";
    logger.error({ row: latest }, error);
    return { ok: false, error, kind: "malformed_row" };
  }

  const dateFields = deriveDateFields(summaryRaw.reportDateLabel);
  return {
    ok: true,
    data: {
      reportDateLabel: dateFields.reportDateLabel,
      campaignName: latest.campaignName,
      sentDate: latest.sentDate,
      liftPp: latest.liftPp,
      incrementalRevenue: latest.incrementalRevenue,
      roi: latest.roi,
      matchRatePct: latest.matchRatePct,
    },
  };
}

