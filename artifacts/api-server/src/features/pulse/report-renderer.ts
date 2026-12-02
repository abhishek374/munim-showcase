/**
 * Server-side PNG card renderer for Pulse reports.
 * Uses @napi-rs/canvas (native Canvas API, no Chromium dependency).
 *
 * Registry-driven output: every render call looks up the pulse's registry
 * entry (metrics array + vizType) and composes the card and caption from
 * that — there is no hardcoded layout switch on pulse ID or report-type code.
 *
 * Data contract: every business figure comes from the Python Data Service via
 * typed view models (report-builder → data-service-adapter). This renderer
 * performs no sales/bill/inventory math. A pulse whose metric list references
 * a table the Data Service does not yet back is *refused* (throws) rather than
 * rendered with placeholder values — a report never shows a fabricated or
 * blank "—" figure to a subscriber.
 */

import { currentBrandId } from "../../lib/brand-context.js";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { currentFreshness, dataAsOfStamp } from "../../lib/freshness.js";
import {
  getNetworkSummaryData,
  getStorePulseData,
  getInventoryData,
  getHourlyPacingData,
  getDropPerformanceData,
  getStorePulseList,
  getAllStorePulsesData,
  getAllStoreProfitPulsesData,
  getWeeklyData,
  getCategorySalesData,
  getCampaignData,
  type NetworkSummaryViewModel,
  type StorePulseViewModel,
  type StoreProfitPulseViewModel,
  type InventoryViewModel,
  type HourlyPacingViewModel,
  type DropViewModel,
  type WeeklyViewModel,
  type CategorySalesViewModel,
  type CampaignViewModel,
} from "./report-builder.js";
import {
  METRICS_REGISTRY,
  type MetricRef,
} from "../ask/semantic-layer/metrics-registry.js";
import { logger } from "../../lib/logger.js";
import {
  getPinnedDataVersion,
  withCurrentDataVersion,
} from "../materializations/index.js";
import { C, PAD, T, font as cardFont, createCard, toPng } from "./card-canvas.js";
import {
  drawHeader as blockHeader,
  drawFooter as blockFooter,
  drawTable as blockTable,
  drawCaption as blockCaption,
  drawHero as blockHero,
  drawTiles as blockTiles,
  drawPanel as blockPanel,
  drawSectionLabel as blockSectionLabel,
  sectionLabelHeight as blockSectionLabelHeight,
  drawRails as blockRails,
  railsHeight as blockRailsHeight,
  drawBarList as blockBarList,
  barListHeight as blockBarListHeight,
  wrapText as blockWrapText,
  tableHeight as blockTableHeight,
  HEAD_H as BLOCK_HEAD_H,
  HEAD_H_1LINE as BLOCK_HEAD_H_1LINE,
  HEADER_H as BLOCK_HEADER_H,
  FOOTER_H as BLOCK_FOOTER_H,
  PANEL_PAD,
  type Column as BlockColumn,
  type TableRow as BlockTableRow,
  type Rail as BlockRail,
  type RailItem as BlockRailItem,
  type BarListItem,
} from "./card-blocks.js";
import { cardBrand, cardDomain } from "./brand.js";
import { ROWS as CARD_ROWS, TABLE_PAGINATE_OVER } from "@workspace/board-grammar";

// ── Design tokens ─────────────────────────────────────────────────────────────
const WA_GREEN = "#128C7E";
const CARD_W = 600;
const CARD_BG = "#FFFFFF";
const TEXT_DARK = "#1A1A1A";
const TEXT_MID = "#555555";
const TEXT_LIGHT = "#888888";
const GREEN_FG = "#16A34A";
const GREEN_BG = "#DCFCE7";
const RED_FG = "#DC2626";
const RED_BG = "#FEE2E2";
const AMBER_FG = "#92400E";
const AMBER_BG = "#FEF3C7";
const BORDER = "#E5E7EB";

type Ctx = ReturnType<ReturnType<typeof createCanvas>["getContext"]>;

// ── Metric backing: which Data Service view model supplies each metric ────────
// A pulse is renderable only if EVERY metric in its registry entry maps to a
// value here. Any metric with no service-backed view model resolves to null,
// so a pulse that references it is refused rather than rendered with
// placeholders.

type DataBundle = {
  network: NetworkSummaryViewModel | null;
  store: StorePulseViewModel | null;
  inventory: InventoryViewModel | null;
  hourly: HourlyPacingViewModel | null;
  drop: DropViewModel | null;
  /** Weekly network aggregates — loaded only for weekly-cadence pulses (R4). */
  weekly: WeeklyViewModel | null;
  /** True when this pulse's orders metrics MUST come from the weekly
   *  aggregate. A weekly pulse whose weekly fetch failed is refused — it must
   *  never fall back to daily figures under week-labelled metrics. */
  weeklyRequired: boolean;
  /** Category mix from order_lines — loaded when a pulse references it (R4). */
  category: CategorySalesViewModel | null;
  /** Campaign holdout attribution — loaded when a pulse references it (R4/R7). */
  campaign: CampaignViewModel | null;
  /** Full per-store breakdown — loaded for network-scope store-day TABLE
   *  pulses (R8 Store Scorecard), one row per store. */
  storeRows: StorePulseViewModel[] | null;
  /** Full per-store GROSS PROFIT breakdown (v4 universe) — loaded for the
   *  "Profit per store" pulse (grain "store-day-profit"), one row per store.
   *  A separate fetch from storeRows above (different Data Service endpoint,
   *  different source table) — never conflated with the sales scorecard. */
  profitRows: StoreProfitPulseViewModel[] | null;
};

/** A rendered metric value plus optional trend percentage. */
interface MetricValue {
  value: string;
  pct?: number;
}

/**
 * Resolve one registry metric to a service-backed display value, or return
 * null when the Data Service does not back it. Store-scoped renders pass a
 * non-null `store` bundle and prefer store figures for network/orders metrics.
 */
function resolveMetric(metric: MetricRef, d: DataBundle): MetricValue | null {
  const { network: n, store: s, inventory: inv, hourly: h, drop: dr, weekly: wk, category: cat, campaign: cp } = d;

  switch (metric.metricName) {
    // ── v4_trading_day (weekly aggregate / network summary / store pulse) ──
    // Weekly-cadence pulses (R4) resolve sales metrics ONLY from the weekly
    // aggregate — a failed weekly fetch refuses the pulse rather than showing
    // a daily figure under a week-labelled metric. Daily pulses never load it.
    // The legacy metric names (daily_sales, daily_bills, inventory_value_total,
    // cover_days_network, stockout_risk_skus — the retired `orders` /
    // `inventory_snapshot` entities) stay as aliases so pulse cards persisted
    // before 8-Sep still render.
    case "net_sales":
    case "daily_sales":
      if (d.weeklyRequired) {
        return wk ? { value: formatCurrency(wk.weekSales), pct: wk.salesVsPriorWeekPct ?? undefined } : null;
      }
      if (s) return { value: formatCurrency(s.salesYesterday), pct: s.salesVs4wkAvgPct };
      if (n) return { value: formatCurrency(n.totalSalesYesterday), pct: n.salesVs4wkAvgPct };
      return null;
    case "bills":
    case "daily_bills":
      if (d.weeklyRequired) {
        return wk ? { value: formatNumber(wk.weekBills), pct: wk.billsVsPriorWeekPct ?? undefined } : null;
      }
      if (s) return { value: formatNumber(s.billsYesterday), pct: s.billsVs4wkAvgPct };
      if (n) return { value: formatNumber(n.totalBillsYesterday) };
      return null;
    case "avg_bill_value":
      if (d.weeklyRequired) {
        return wk ? { value: formatCurrency(wk.avgBillWeek) } : null;
      }
      if (s) return { value: formatCurrency(s.avgBill), pct: s.avgBillVs4wkAvgPct };
      if (n) return { value: formatCurrency(n.avgBillNetwork) };
      return null;
    case "mtd_sales":
      // Month-to-date network sales, straight from the service (day N of M
      // for context). No local target math — targets are a later feature. In
      // store scope this network figure isn't applicable, so surface the
      // store's sales-vs-baseline instead (service-backed, no fabrication).
      if (n && n.mtdActual !== null) {
        return { value: formatCurrency(n.mtdActual) };
      }
      if (s) return { value: `${s.salesVs4wkAvgPct >= 0 ? "+" : ""}${s.salesVs4wkAvgPct}% vs usual` };
      return null;

    // ── hourly_billing (intra-day pacing) ──
    case "hourly_pacing":
      if (h) return { value: `${h.pacingPct}% of curve`, pct: h.pacingPct - 100 };
      return null;
    case "billing_gap":
      if (h) return { value: `${h.worstHourGap} bills (${h.worstHourLabel})` };
      return null;

    // ── v4_inventory_current / v4_inventory_snapshot (Inventory & Cash board figures) ──
    case "capital_in_stock":
    case "inventory_value_total":
      if (inv) return { value: formatCurrency(inv.totalInventoryValue) };
      return null;
    case "days_of_cover":
    case "cover_days_network":
      if (inv) return { value: `${inv.coverDaysNetwork} days` };
      return null;
    case "dead_stock_value":
      if (dr) return { value: formatCurrency(dr.stuckCash) };
      if (inv) return { value: formatCurrency(inv.deadStockValue) };
      if (n) return { value: formatCurrency(n.cashFrozenTotal) };
      return null;
    case "stockouts_on_sellers":
    case "stockout_risk_skus":
      if (dr) return { value: `${dr.reorderSkus} SKUs` };
      if (inv) return { value: `${inv.stockoutRiskSkus} SKUs` };
      if (n) return { value: `${n.totalSkusAtRisk} SKUs` };
      return null;
    case "sell_through_by_drop":
      if (dr) return { value: `${dr.networkSellthroughPct}%` };
      return null;

    // ── order_lines (category mix, service-computed weekly split) ──
    case "category_sales":
      if (cat && cat.rows.length > 0) {
        const top = cat.rows[0]!;
        return {
          value: `${top.category} ${formatCurrency(top.weekSales)}`,
          pct: top.vsPriorWeekPct ?? undefined,
        };
      }
      return null;

    // ── campaigns (holdout attribution, service-computed) ──
    case "incremental_lift_pp":
      if (cp) return { value: `${cp.liftPp >= 0 ? "+" : ""}${cp.liftPp} pp` };
      return null;
    case "incremental_revenue":
      if (cp) return { value: formatCurrency(cp.incrementalRevenue) };
      return null;
    case "roi":
      if (cp) return { value: `${cp.roi}×` };
      return null;
    case "campaign_match_rate":
      // Per the R7 trigger rule: match rate is always reported alongside
      // attributed revenue. On the v3 universe it is not measurable (every
      // comms_send recipient is an identified customer), so the row states
      // that rather than disappearing or reading as 100%.
      if (cp) return { value: cp.matchRatePct === null ? "n/a (all recipients identified)" : `${cp.matchRatePct}%` };
      return null;

    // Any metric with no service-backed view model resolves to null, so the
    // pulse referencing it is refused rather than rendered with placeholders.
    default:
      return null;
  }
}

/** True when every metric in the list is backed by the given data bundle. */
function allMetricsBacked(metrics: MetricRef[], d: DataBundle): boolean {
  return metrics.every((m) => resolveMetric(m, d) !== null);
}

// ── In-memory render cache ────────────────────────────────────────────────────
// Key: `${registryId}:${storeId ?? "network"}:${payloadHash}`
// The payload hash covers both the view-model content AND the pulse's metric
// list, so any change in the underlying figures or in the registry metric list
// produces a new cache entry — a stale image is never served for fresh data or
// a changed config. The midnight IST flush bounds memory growth.

const renderCache = new Map<string, Buffer>();
let midnightTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleMidnightFlush() {
  if (midnightTimer) return;

  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000; // ms
  const nowIST = new Date(now.getTime() + istOffset);
  const nextMidnightIST = new Date(
    Date.UTC(
      nowIST.getUTCFullYear(),
      nowIST.getUTCMonth(),
      nowIST.getUTCDate() + 1,
      0,
      0,
      0,
      0,
    ),
  );
  const msUntilMidnight = nextMidnightIST.getTime() - istOffset - now.getTime();

  midnightTimer = setTimeout(() => {
    renderCache.clear();
    midnightTimer = null;
    logger.info("Render cache flushed at midnight IST");
    scheduleMidnightFlush();
  }, msUntilMidnight);
}

/**
 * Stable fingerprint of a view model AND metric list — changes whenever any
 * figure changes OR the registry metric list is edited. Including the metric
 * list ensures a config edit (adding/removing a metric) invalidates all cached
 * renders for that pulse automatically, even when the data figures are the same.
 */
function fingerprint(viewModel: unknown, metrics: MetricRef[]): string {
  const metricKeys = metrics.map((m) => `${m.table}.${m.metricName}`);
  const json = JSON.stringify({ viewModel, metricKeys });
  let h = 5381;
  for (let i = 0; i < json.length; i++) {
    h = ((h << 5) + h + json.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function cacheKey(
  registryId: string,
  storeId: string | undefined,
  viewModel: unknown,
  metrics: MetricRef[],
): string {
  return `${registryId}:${storeId ?? "network"}:${fingerprint(viewModel, metrics)}`;
}

// ── Drawing helpers ───────────────────────────────────────────────────────────

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function formatCurrency(value: number): string {
  if (value >= 100000) return `₹${(value / 100000).toFixed(1)}L`;
  return `₹${value.toLocaleString("en-IN")}`;
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-IN");
}

function absPct(pct: number): string {
  return Math.abs(pct).toFixed(1);
}

function truncate(ctx: Ctx, text: string, maxWidth: number): string {
  let t = text;
  while (ctx.measureText(t).width > maxWidth && t.length > 3) t = t.slice(0, -4) + "…";
  return t;
}

// ── Shared card chrome ────────────────────────────────────────────────────────

/** The Pulse Digest's own accent pair (Abhishek, 30-Aug: "stick to red and
 *  black that we have decided for the pulse digest for WhatsApp too") — the
 *  first card of a send anchors in red, every following card in ink, exactly
 *  like DigestCardShell. The old WhatsApp-green header made a card the app
 *  called "the same card" look like a different product on the phone. */
const HEADER_RED = "#b3271b";
const HEADER_INK = "#22201d";
export type HeaderAccent = "red" | "ink";

function drawHeader(ctx: Ctx, title: string, subtitle: string, rightLabel: string, accent: HeaderAccent = "red") {
  ctx.fillStyle = accent === "ink" ? HEADER_INK : HEADER_RED;
  ctx.fillRect(0, 0, CARD_W, 72);

  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.beginPath();
  ctx.arc(40, 36, 18, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "bold 14px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("G", 40, 36);

  ctx.fillStyle = "#FFFFFF";
  ctx.font = "bold 18px sans-serif";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(truncate(ctx, title, CARD_W - 200), 68, 33);

  ctx.fillStyle = "rgba(255,255,255,0.72)";
  ctx.font = "13px sans-serif";
  ctx.fillText(subtitle, 68, 53);

  ctx.fillStyle = "rgba(255,255,255,0.8)";
  ctx.font = "12px sans-serif";
  ctx.textAlign = "right";
  ctx.fillText(rightLabel, CARD_W - 20, 40);
}

function drawFooter(ctx: Ctx, cardH: number, sentLabel: string) {
  const footerY = cardH - 22;
  ctx.fillStyle = BORDER;
  ctx.fillRect(24, footerY - 10, CARD_W - 48, 1);

  ctx.fillStyle = TEXT_LIGHT;
  ctx.font = "11px sans-serif";
  ctx.textAlign = "left";
  // "data as of" for a brand with freshness (card-blocks drawFooter); legacy unchanged.
  const fresh = currentFreshness();
  ctx.fillText(fresh ? `${sentLabel} · data as of ${dataAsOfStamp(fresh)}` : sentLabel, 24, footerY + 5);

  ctx.textAlign = "right";
  ctx.fillText(cardDomain(), CARD_W - 24, footerY + 5);
}

// ── Metric tile grid (used by every viz layout) ───────────────────────────────

interface TileData {
  label: string;
  value: string;
  pct?: number;
}

function drawMetricTiles(ctx: Ctx, tiles: TileData[], startY: number, tileH = 90): number {
  const n = Math.min(tiles.length, 4);
  if (n === 0) return startY;
  const tileW = (CARD_W - 48 - (n - 1) * 8) / n;

  tiles.slice(0, n).forEach((m, i) => {
    const x = 24 + i * (tileW + 8);
    const hasPct = m.pct !== undefined;
    const isUp = (m.pct ?? 0) >= 0;

    ctx.fillStyle = "#F9FAFB";
    roundRect(ctx, x, startY, tileW, tileH, 8);
    ctx.fill();
    ctx.strokeStyle = BORDER;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = TEXT_LIGHT;
    ctx.font = "11px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(truncate(ctx, m.label, tileW - 20), x + 12, startY + 20);

    ctx.fillStyle = TEXT_DARK;
    ctx.font = "bold 18px sans-serif";
    ctx.fillText(truncate(ctx, m.value, tileW - 24), x + 12, startY + 46);

    if (hasPct) {
      const pillBg = isUp ? GREEN_BG : RED_BG;
      const pillFg = isUp ? GREEN_FG : RED_FG;
      const arrow = isUp ? "▲" : "▼";
      const pillText = `${arrow} ${absPct(m.pct!)}%`;

      ctx.font = "11px sans-serif";
      const pillW = ctx.measureText(pillText).width + 16;
      const pillX = x + 12;
      const pillY = startY + 57;

      ctx.fillStyle = pillBg;
      roundRect(ctx, pillX, pillY, pillW, 18, 9);
      ctx.fill();

      ctx.fillStyle = pillFg;
      ctx.textAlign = "left";
      ctx.fillText(pillText, pillX + 8, pillY + 13);
    }
  });

  return startY + tileH;
}

function drawAlertBox(
  ctx: Ctx,
  topAlert: string | null,
  alertType: string | null | undefined,
  startY: number,
  boxH = 60,
): number {
  const hasAlert = !!topAlert;
  const aType: string = alertType ?? (hasAlert ? "warning" : "neutral");

  let boxBg: string, boxBorder: string, boxFg: string, boxLabel: string;
  if (!hasAlert) {
    boxBg = GREEN_BG; boxBorder = "#86EFAC"; boxFg = GREEN_FG; boxLabel = "✓  All metrics on track";
  } else if (aType === "critical") {
    boxBg = RED_BG; boxBorder = "#FCA5A5"; boxFg = RED_FG; boxLabel = "⚠  Critical alert";
  } else if (aType === "positive") {
    boxBg = GREEN_BG; boxBorder = "#86EFAC"; boxFg = GREEN_FG; boxLabel = "✓  Positive signal";
  } else {
    boxBg = AMBER_BG; boxBorder = "#FCD34D"; boxFg = AMBER_FG; boxLabel = "ℹ  Watch this";
  }

  ctx.fillStyle = boxBg;
  roundRect(ctx, 24, startY, CARD_W - 48, boxH, 10);
  ctx.fill();
  ctx.strokeStyle = boxBorder;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = boxFg;
  ctx.font = "bold 12px sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(boxLabel, 36, startY + 20);

  if (hasAlert && topAlert) {
    ctx.fillStyle = boxFg;
    ctx.font = "11px sans-serif";
    ctx.fillText(truncate(ctx, topAlert, CARD_W - 72), 36, startY + 38);
  }

  return startY + boxH;
}

// ── Viz layouts ───────────────────────────────────────────────────────────────
// Each layout is a pure drawing function over resolved (service-backed) tiles
// plus the pulse-specific extras its viz type needs. None of them compute
// business figures.

function buildTiles(metrics: MetricRef[], d: DataBundle): TileData[] {
  return metrics.map((m) => {
    const resolved = resolveMetric(m, d)!; // guaranteed by allMetricsBacked
    return { label: m.displayLabel, value: resolved.value, pct: resolved.pct };
  });
}

/** stat_card: hero metric + secondary tiles + (network) alert / (store) alert. */
function renderStatCard(
  pulseName: string,
  dateLabel: string,
  rightLabel: string,
  weekday: string,
  tiles: TileData[],
  alert: { text: string | null; type: string | null } | null,
): Buffer {
  const CARD_H = 340;
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = CARD_BG;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  drawHeader(ctx, pulseName, dateLabel, rightLabel);

  // Hero = first metric
  const hero = tiles[0];
  const heroY = 84;
  ctx.fillStyle = "#F9FAFB";
  roundRect(ctx, 24, heroY, CARD_W - 48, 70, 10);
  ctx.fill();
  ctx.strokeStyle = BORDER;
  ctx.lineWidth = 1;
  ctx.stroke();

  if (hero) {
    ctx.fillStyle = TEXT_LIGHT;
    ctx.font = "11px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(hero.label.toUpperCase(), 36, heroY + 18);

    ctx.fillStyle = TEXT_DARK;
    ctx.font = "bold 28px sans-serif";
    ctx.fillText(hero.value, 36, heroY + 50);

    if (hero.pct !== undefined) {
      const isUp = hero.pct >= 0;
      const pillBg = isUp ? GREEN_BG : RED_BG;
      const pillFg = isUp ? GREEN_FG : RED_FG;
      const arrow = isUp ? "▲" : "▼";
      const pillText = `${arrow} ${absPct(hero.pct)}% vs usual ${weekday}`;
      ctx.font = "12px sans-serif";
      const pillW = ctx.measureText(pillText).width + 16;
      const pillX = CARD_W - 24 - pillW;
      ctx.fillStyle = pillBg;
      roundRect(ctx, pillX, heroY + 36, pillW, 20, 10);
      ctx.fill();
      ctx.fillStyle = pillFg;
      ctx.textAlign = "left";
      ctx.fillText(pillText, pillX + 8, heroY + 50);
    }
  }

  // Secondary tiles (metrics 2-4)
  const afterTiles = drawMetricTiles(ctx, tiles.slice(1, 4), heroY + 84, 84);

  // Alert / status box
  drawAlertBox(ctx, alert?.text ?? null, alert?.type ?? null, afterTiles + 8);

  drawFooter(ctx, CARD_H, `Sent by ${cardBrand()} · ${dateLabel}`);
  return canvas.toBuffer("image/png");
}

/** line: pacing sparkline over the hourly actual-vs-expected rows. */
function renderLineCard(
  pulseName: string,
  dateLabel: string,
  rightLabel: string,
  tiles: TileData[],
  series: { label: string; bills: number; expectedBills: number }[],
): Buffer {
  const CARD_H = 360;
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = CARD_BG;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  drawHeader(ctx, pulseName, dateLabel, rightLabel);
  drawMetricTiles(ctx, tiles, 84, 80);

  // Sparkline chart area
  const chartX = 24, chartY = 184, chartW = CARD_W - 48, chartH = 120;
  ctx.fillStyle = "#F9FAFB";
  roundRect(ctx, chartX, chartY, chartW, chartH, 8);
  ctx.fill();
  ctx.strokeStyle = BORDER;
  ctx.lineWidth = 1;
  ctx.stroke();

  const maxVal = Math.max(1, ...series.map((r) => Math.max(r.bills, r.expectedBills)));
  const stepX = chartW / Math.max(1, series.length - 1);
  const plotY = (v: number) => chartY + chartH - 12 - (v / maxVal) * (chartH - 24);

  // Expected (dashed grey) then actual (green)
  const drawSeries = (key: "bills" | "expectedBills", color: string, dashed: boolean) => {
    ctx.beginPath();
    series.forEach((r, i) => {
      const x = chartX + i * stepX;
      const y = plotY(r[key]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    if (dashed) ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  };
  drawSeries("expectedBills", TEXT_LIGHT, true);
  drawSeries("bills", WA_GREEN, false);

  // Legend
  ctx.font = "10px sans-serif";
  ctx.textAlign = "left";
  ctx.fillStyle = WA_GREEN;
  ctx.fillText("● Actual bills", chartX + 8, chartY + 16);
  ctx.fillStyle = TEXT_LIGHT;
  ctx.fillText("- - Expected (curve)", chartX + 100, chartY + 16);

  drawFooter(ctx, CARD_H, `Sent by ${cardBrand()} · ${dateLabel}`);
  return canvas.toBuffer("image/png");
}

/** Fixed width reserved for a drawn (not glyph) sparkline — real rectangles,
 *  never Unicode block characters: this renderer's fonts have no guaranteed
 *  coverage of U+2581-2588, so a glyph sparkline risks the same tofu-box
 *  failure the ₹ sign has (PULSE-GUIDELINES.md) — bars drawn with fillRect
 *  can't miss a glyph because there is no glyph. */
const SPARK_W = 46;
const SPARK_BAR_W = 4;
const SPARK_GAP = 2;
const SPARK_H = 16;

/** Draw a single row's trailing series as tiny bars, right-aligned within a
 *  SPARK_W-wide box whose right edge is `rightX`. Scaled to the series' OWN
 *  range (never a card-wide scale) — the same "small store's real movement
 *  must not read as flat" rule the pulse card canvas system already applies
 *  to bar charts. The most recent value is drawn in the accent colour. */
function drawSparkline(ctx: Ctx, values: number[], rightX: number, centerY: number): void {
  if (values.length === 0) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const top = centerY - SPARK_H / 2;
  const totalW = values.length * SPARK_BAR_W + (values.length - 1) * SPARK_GAP;
  let x = rightX - totalW;
  values.forEach((v, i) => {
    const h = Math.max(2, span > 0 ? Math.round(((v - min) / span) * (SPARK_H - 2)) + 2 : SPARK_H);
    ctx.fillStyle = i === values.length - 1 ? WA_GREEN : "#D1D5DB";
    ctx.fillRect(x, top + (SPARK_H - h), SPARK_BAR_W, h);
    x += SPARK_BAR_W + SPARK_GAP;
  });
}

/** table: one row per metric label/value — used for inventory (R5). */
function renderTableCard(
  pulseName: string,
  dateLabel: string,
  rightLabel: string,
  rows: TileData[],
  extraRows: { label: string; value: string; spark?: number[] }[],
  accent: HeaderAccent = "red",
  /** Value-column truncate width in logical px. R8's two-fact rows
   *  ("₹8.1L · ▲12% vs baseline") fit the 180px default; a row carrying more
   *  facts (profit · vs baseline · margin) passes a wider value. */
  valueMaxW = 180,
): Buffer {
  const rowH = 40;
  const allRows: { label: string; value: string; spark?: number[] }[] = [
    ...rows.map((r) => ({ label: r.label, value: r.value })),
    ...extraRows,
  ];
  const hasSpark = allRows.some((r) => r.spark && r.spark.length > 0);
  const CARD_H = 108 + allRows.length * rowH + 40;
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = CARD_BG;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  drawHeader(ctx, pulseName, dateLabel, rightLabel, accent);

  // Value column gives up its own right edge to a reserved sparkline box
  // when any row carries one, so the two never overlap.
  const sparkReserve = hasSpark ? SPARK_W + 12 : 0;
  const valueRightX = CARD_W - 36 - sparkReserve;
  // Label gets whatever room the value column (+ sparkline reserve) leaves —
  // store names never need the full 360px default, but a wider value must
  // not run under them.
  const labelMaxW = Math.min(360, CARD_W - 72 - valueMaxW - sparkReserve);

  let y = 96;
  allRows.forEach((r, i) => {
    if (i % 2 === 0) {
      ctx.fillStyle = "#F9FAFB";
      ctx.fillRect(24, y - 6, CARD_W - 48, rowH);
    }
    ctx.fillStyle = TEXT_MID;
    ctx.font = "13px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(truncate(ctx, r.label, labelMaxW), 36, y + 18);

    ctx.fillStyle = TEXT_DARK;
    ctx.font = "bold 15px sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(truncate(ctx, r.value, valueMaxW), valueRightX, y + 18);

    if (r.spark && r.spark.length > 0) {
      drawSparkline(ctx, r.spark, CARD_W - 36, y + 12);
    }
    y += rowH;
  });

  drawFooter(ctx, CARD_H, `Sent by ${cardBrand()} · ${dateLabel}`);
  return canvas.toBuffer("image/png");
}

/** bar: horizontal bars per row — drop sell-through (R6), hourly close (R3). */
function renderBarCard(
  pulseName: string,
  dateLabel: string,
  rightLabel: string,
  tiles: TileData[],
  sectionLabel: string,
  bars: { label: string; pct: number }[],
): Buffer {
  const barH = 34;
  const CARD_H = 180 + bars.length * barH + 40;
  const canvas = createCanvas(CARD_W, CARD_H);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = CARD_BG;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  drawHeader(ctx, pulseName, dateLabel, rightLabel);
  drawMetricTiles(ctx, tiles, 84, 80);

  let y = 184;
  ctx.fillStyle = TEXT_MID;
  ctx.font = "12px sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(sectionLabel, 24, y);
  y += 14;

  const trackX = 200, trackW = CARD_W - trackX - 60;
  bars.forEach((b) => {
    ctx.fillStyle = TEXT_MID;
    ctx.font = "12px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(truncate(ctx, b.label, trackX - 36), 24, y + 20);

    ctx.fillStyle = "#F1F5F9";
    roundRect(ctx, trackX, y + 8, trackW, 16, 8);
    ctx.fill();

    const pct = Math.max(0, Math.min(100, b.pct));
    const fillW = Math.max(4, (pct / 100) * trackW);
    ctx.fillStyle = pct >= 50 ? WA_GREEN : pct >= 30 ? AMBER_FG : RED_FG;
    roundRect(ctx, trackX, y + 8, fillW, 16, 8);
    ctx.fill();

    ctx.fillStyle = TEXT_DARK;
    ctx.font = "bold 12px sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(`${b.pct}%`, CARD_W - 24, y + 21);
    y += barH;
  });

  drawFooter(ctx, CARD_H, `Sent by ${cardBrand()} · ${dateLabel}`);
  return canvas.toBuffer("image/png");
}

// ── Data loading ──────────────────────────────────────────────────────────────
// Fetch only the view models a pulse's metric tables reference, so an unrelated
// endpoint failure never blocks a pulse that doesn't need it.

async function loadDataBundle(
  metrics: MetricRef[],
  storeId: string | undefined,
  cadence?: string,
  needsStoreRows = false,
  needsProfitRows = false,
): Promise<DataBundle> {
  const tables = new Set(metrics.map((m) => m.table));
  // v4 table names first; the retired `orders` / `inventory_snapshot` names
  // are accepted as aliases for pulse cards persisted before 8-Sep-2026.
  const salesTable = tables.has("v4_trading_day") || tables.has("orders");
  const inventoryTable =
    tables.has("v4_inventory_current") || tables.has("v4_inventory_snapshot") || tables.has("inventory_snapshot");
  const needsNetwork = salesTable || inventoryTable;
  const needsStore = !!storeId;
  const needsInventory = inventoryTable;
  const needsHourly = tables.has("hourly_billing");
  const needsDrop = metrics.some((m) => m.metricName === "sell_through_by_drop");
  // Weekly-cadence pulses (R4) aggregate sales over the week, not yesterday.
  const needsWeekly = cadence === "weekly" && salesTable;
  const needsCategory = tables.has("order_lines");
  const needsCampaign = tables.has("campaigns");

  // Hourly pacing is a per-store endpoint. In store scope, use that store; in
  // network scope, use the network's busiest store as the representative
  // sample (the registry's Trading Alert grain is store × hour).
  let hourlyStoreId: string | undefined;
  if (needsHourly) {
    hourlyStoreId = storeId ?? (await busiestStoreId());
  }

  const [network, store, inventory, hourly, drop, weekly, category, campaign, storeRows, profitRows] = await Promise.all([
    needsNetwork ? getNetworkSummaryData() : Promise.resolve(null),
    needsStore ? getStorePulseData(storeId!) : Promise.resolve(null),
    needsInventory && !storeId ? getInventoryData() : Promise.resolve(null),
    needsHourly && hourlyStoreId ? getHourlyPacingData(hourlyStoreId) : Promise.resolve(null),
    needsDrop && !storeId ? getDropPerformanceData() : Promise.resolve(null),
    needsWeekly ? getWeeklyData() : Promise.resolve(null),
    needsCategory ? getCategorySalesData() : Promise.resolve(null),
    needsCampaign ? getCampaignData() : Promise.resolve(null),
    needsStoreRows && !storeId ? getAllStorePulsesData() : Promise.resolve(null),
    needsProfitRows && !storeId ? getAllStoreProfitPulsesData() : Promise.resolve(null),
  ]);

  return { network, store, inventory, hourly, drop, weekly, category, campaign, storeRows, profitRows, weeklyRequired: needsWeekly };
}

/**
 * Resolve the id of the network's busiest store from the Data Service pulse
 * list (sorted by sales). Used to pick a representative store for the
 * network-scope Trading Alert pacing chart. Returns undefined if unavailable.
 */
async function busiestStoreId(): Promise<string | undefined> {
  const list = await getStorePulseList();
  return list?.[0]?.storeId;
}

function reportDate(d: DataBundle): string {
  return (
    d.store?.reportDateLabel ??
    d.network?.reportDateLabel ??
    d.inventory?.reportDateLabel ??
    d.hourly?.reportDateLabel ??
    d.drop?.reportDateLabel ??
    d.weekly?.reportDateLabel ??
    d.category?.reportDateLabel ??
    d.campaign?.reportDateLabel ??
    d.profitRows?.[0]?.reportDateLabel ??
    ""
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Resolve legacy aliases and unknown ids to a registry entry (throws if none). */
function resolveEntry(registryId: string, verb: string) {
  const resolvedId =
    registryId === "founder" ? "R1" : registryId === "manager" ? "R1" : registryId;
  const entry = METRICS_REGISTRY[resolvedId];
  if (!entry) {
    throw new Error(`Unknown registry id "${resolvedId}" — cannot ${verb}`);
  }
  return { resolvedId, entry };
}

/**
 * Render (or return cached) a PNG Buffer for the given registry pulse.
 *
 * `registryId` — registry key (e.g. "R1", "R5"). The renderer composes the
 *   card from the entry's metric list + vizType. Legacy "founder"/"manager"
 *   map to R1 (network / store-scoped).
 * `storeId`    — provide for a store-scoped render; omit for network scope.
 *
 * Throws when the pulse references a metric the Data Service does not back, or
 * when a required view model is unavailable — the caller (dispatch pipeline,
 * preview route) must treat that as an explicit failure and never send a
 * placeholder card.
 */
export async function renderReportCard(registryId: string, storeId?: string): Promise<Buffer> {
  if (process.env.NODE_ENV !== "test" && !getPinnedDataVersion()) {
    return withCurrentDataVersion(() => renderReportCard(registryId, storeId));
  }
  scheduleMidnightFlush();

  const { resolvedId, entry } = resolveEntry(registryId, "render report card");
  const { metrics, vizType, name: pulseName, cadence } = entry;

  // A network-scope store-day TABLE pulse (R8 Store Scorecard) renders one row
  // per store — registry-driven, not keyed on the pulse id.
  const needsStoreRows = vizType === "table" && entry.grain === "store-day" && !storeId;
  // Same idea, separate data source: "Profit per store" (R9), the v4/
  // agg_trading_day gross-profit breakdown — never conflated with R8's
  // net-sales storeRows above.
  const needsProfitRows = vizType === "table" && entry.grain === "store-day-profit" && !storeId;
  const data = await loadDataBundle(metrics, storeId, cadence, needsStoreRows, needsProfitRows);

  if (needsStoreRows && (!data.storeRows || data.storeRows.length === 0)) {
    throw new Error(
      `Pulse ${resolvedId} (${pulseName}) needs the per-store breakdown but the Data Service returned none — report not rendered`,
    );
  }
  if (needsProfitRows && (!data.profitRows || data.profitRows.length === 0)) {
    throw new Error(
      `Pulse ${resolvedId} (${pulseName}) needs the per-store profit breakdown but the Data Service returned none — report not rendered`,
    );
  }

  if (!allMetricsBacked(metrics, data)) {
    const unbacked = metrics.filter((m) => resolveMetric(m, data) === null).map((m) => `${m.table}.${m.metricName}`);
    throw new Error(
      `Pulse ${resolvedId} (${pulseName}) references metrics not backed by the Data Service: ${unbacked.join(", ")} — report not rendered`,
    );
  }

  // Cache key covers the ENTIRE fetched data bundle + metric list — every
  // view model that can influence any rendered tile, chart row, or alert is
  // fingerprinted, so a change in any source (network summary, store pulse,
  // inventory, hourly pacing, drop sell-through) invalidates the cached PNG.
  // Multi-brand: the card carries the brand's name in its footer — never another brand's image.
  const key = `${currentBrandId()}:${cacheKey(resolvedId, storeId, data, metrics)}`;
  const cached = renderCache.get(key);
  if (cached) {
    logger.debug({ key, registryId: resolvedId }, "Render cache hit");
    return cached;
  }

  logger.info({ registryId: resolvedId, storeId, vizType, key }, "Rendering report card");

  const dateLabel = reportDate(data);
  const tiles = buildTiles(metrics, data);
  let buf: Buffer;

  switch (vizType) {
    case "line": {
      buf = renderLineCard(pulseName, dateLabel, "pacing", tiles, data.hourly?.rows ?? []);
      break;
    }
    case "table": {
      // Rows are the registry metric list, plus — for a store-day network
      // table — one row per store, ranked worst/best per the pulse's own
      // metric. Two SEPARATE data sources share this vizType: R8 Store
      // Scorecard (storeRows, net sales per store) and "Profit per store"
      // (profitRows, v4 agg_trading_day) — never conflated.
      const storeExtras = data.profitRows
        ? data.profitRows
            .slice()
            .sort((a, b) => b.grossProfitYesterday - a.grossProfitYesterday)
            .map((s) => ({
              label: s.storeName,
              value:
                `${formatCurrency(s.grossProfitYesterday)} · ${s.grossProfitVsBaselinePct >= 0 ? "▲" : "▼"}${absPct(s.grossProfitVsBaselinePct)}% vs base` +
                (s.marginPct !== null ? ` · ${s.marginPct.toFixed(1)}% mgn` : ""),
              spark: s.profitTrend7d,
            }))
        : (data.storeRows ?? [])
            .slice()
            .sort((a, b) => b.salesYesterday - a.salesYesterday)
            .map((s) => ({
              label: s.storeName,
              value: `${formatCurrency(s.salesYesterday)} · ${s.salesVs4wkAvgPct >= 0 ? "▲" : "▼"}${absPct(s.salesVs4wkAvgPct)}% vs baseline`,
            }));
      const rightLabel = data.profitRows
        ? `${data.profitRows.length} stores`
        : data.storeRows
          ? `${data.storeRows.length} stores`
          : "table";
      buf = data.profitRows
        ? renderTableCard(pulseName, dateLabel, rightLabel, tiles, storeExtras, "red", 360)
        : renderTableCard(pulseName, dateLabel, rightLabel, tiles, storeExtras);
      break;
    }
    case "bar": {
      // Bars come from whichever service-backed row set this pulse fetched:
      // category-mix share (R4), drop sell-through rows (R6), or hourly
      // billing-vs-curve rows (R3).
      let sectionLabel: string;
      let bars: { label: string; pct: number }[];
      if (data.category) {
        // Long-list rule (TABLE_PAGINATE_OVER): a card cannot page, so a large
        // catalogue (~180 categories) shows its top ROWS by share, no zero
        // rows, and says how many it left out — never a 6,000px card.
        const selling = data.category.rows
          .filter((r) => r.weekSales > 0)
          .sort((a, b) => b.sharePct - a.sharePct);
        const shown = selling.length > TABLE_PAGINATE_OVER ? selling.slice(0, CARD_ROWS) : selling;
        sectionLabel =
          shown.length < selling.length
            ? `CATEGORY SHARE OF WEEK SALES · TOP ${shown.length} OF ${selling.length}`
            : "CATEGORY SHARE OF WEEK SALES";
        bars = shown.map((r) => ({ label: r.category, pct: r.sharePct }));
      } else if (data.drop) {
        sectionLabel = "SELL-THROUGH BY SKU";
        bars = data.drop.rows.map((r) => ({ label: r.skuName, pct: r.sellthroughPct }));
      } else if (data.hourly) {
        sectionLabel = "BILLS vs EXPECTED BY HOUR";
        bars = data.hourly.rows.map((r) => ({
          label: r.label,
          pct: r.expectedBills > 0 ? Math.round((r.bills / r.expectedBills) * 100) : 0,
        }));
      } else {
        sectionLabel = "";
        bars = [];
      }
      buf = renderBarCard(pulseName, dateLabel, "bar", tiles, sectionLabel, bars);
      break;
    }
    case "stat_card":
    default: {
      const rightLabel = storeId
        ? pulseName
        : data.network
          ? `${data.network.storesAboveAvg + data.network.storesBelowAvg} stores`
          : pulseName;
      const weekday = data.store?.baselineWeekday ?? data.network?.baselineWeekday ?? "";
      const alert = data.store
        ? { text: data.store.topAlert, type: data.store.alertType }
        : null;
      buf = renderStatCard(pulseName, dateLabel, rightLabel, weekday, tiles, alert);
      break;
    }
  }

  renderCache.set(key, buf);
  return buf;
}

/**
 * Render a kind:"answer" pulse card — a label/value table resolved from the
 * card's own recipe (see answer-card.ts::resolveAnswerTable). Uncached: the
 * resolver already re-ran the metric calls, so the data is this-moment fresh
 * and there is no bundle to fingerprint a cache key from.
 */
export function renderAnswerCard(
  resolved: {
    title: string;
    note: string | null;
    rows: { label: string; value: string }[];
    /** Fresh multi-column rebuild — drawn in full (capped at 4 columns for
     *  the phone) instead of the label/value flatten that dropped columns. */
    table?: { columns: string[]; rows: Record<string, string>[] } | null;
    /** Primary metric as numeric points — the bar rendering when the saved
     *  view is "chart". */
    chartPoints?: { label: string; value: number }[] | null;
    /** The regenerated 1–2 line note — drawn under the table, and the same
     *  string the digest card and the WhatsApp caption carry. */
    narrative?: string | null;
  },
  accent: HeaderAccent = "red",
  /** The card's saved view (chart↔table toggle) — the image renders exactly
   *  the form that was last selected; there is no toggle on a PNG. */
  viz: "chart" | "table" = "table",
): Buffer {
  const dateLabel = new Date().toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Kolkata",
  });

  if (viz === "chart" && resolved.chartPoints?.length) {
    return renderAnswerBars(resolved, dateLabel, accent);
  }

  // Same header colours every other card uses (card-blocks.ts's C.acc / C.headerBg
  // ARE the old HEADER_RED / HEADER_INK values — the header already matched;
  // fonts, sizes and the body palette below did not).
  const headerBg = accent === "ink" ? C.headerBg : C.acc;
  const note = resolved.narrative ?? null;
  const width = CARD_W - PAD * 2;

  // Font metrics don't depend on canvas size, so a throwaway probe card is
  // enough to size the real one before it's created (same idiom as the
  // registry cards' own multi-panel height math, e.g. cards/inventory-health.ts).
  const probe = createCard(10);
  probe.ctx.font = cardFont(400, T.caption);
  const noteLines = note ? blockWrapText(probe.ctx, note, width) : [];

  const cols = resolved.table ? resolved.table.columns.slice(0, 4) : null;
  let columns: BlockColumn[];
  let tableRows: BlockTableRow[];
  let headH: number;
  if (cols && resolved.table) {
    // Column geometry: first column gets the widest share (entity names), the
    // value columns split the rest and right-align, digest-table style.
    const entityW = Math.round(width * (cols.length === 2 ? 0.5 : 0.34));
    const valueW = Math.round((width - entityW) / (cols.length - 1));
    columns = [
      { label: cols[0]!, width: entityW, align: "left" },
      ...cols.slice(1).map((c) => ({ label: c, width: valueW, align: "right" as const, mono: true })),
    ];
    tableRows = resolved.table.rows.slice(0, 15).map((r) => ({
      cells: [{ text: r[cols[0]!] ?? "—" }, ...cols.slice(1).map((c) => ({ text: r[c] ?? "—" }))],
    }));
    headH = BLOCK_HEAD_H;
  } else {
    // No multi-column rebuild available — fall back to the flattened
    // label/value pairs (answer-card.ts::resolveAnswerTable's legacy shape).
    // No real column headers here, so a shorter header band.
    columns = [
      { label: "", width: Math.round(width * 0.6), align: "left" },
      { label: "", width: Math.round(width * 0.4), align: "right", mono: true },
    ];
    tableRows = resolved.rows.slice(0, 15).map((r) => ({ cells: [{ text: r.label }, { text: r.value }] }));
    headH = BLOCK_HEAD_H_1LINE;
  }

  const captionH = noteLines.length ? noteLines.length * 27 + 16 : 0;
  const cardH = BLOCK_HEADER_H + blockTableHeight(tableRows, headH) + captionH + BLOCK_FOOTER_H;
  const card = createCard(cardH);
  const { ctx } = card;

  blockHeader(ctx, resolved.title, resolved.note ? `${dateLabel} · ${resolved.note}` : dateLabel, headerBg);
  const tableBottom = blockTable(ctx, PAD, BLOCK_HEADER_H, columns, tableRows, headH);
  if (note) blockCaption(ctx, PAD, tableBottom, width, [{ text: note }]);
  blockFooter(ctx, cardH, `Sent by ${cardBrand()} · ${dateLabel}`);
  return toPng(card);
}

/**
 * The bar rendering of an answer card — one horizontal bar per entity for
 * the primary metric, in the digest accent. Display values come from the
 * resolved label/value rows (already ₹-formatted) so the bars and any table
 * rendering of the same card can never disagree on a figure.
 */
function renderAnswerBars(
  resolved: {
    title: string;
    note: string | null;
    rows: { label: string; value: string }[];
    chartPoints?: { label: string; value: number }[] | null;
    narrative?: string | null;
  },
  dateLabel: string,
  accent: HeaderAccent,
): Buffer {
  const points = (resolved.chartPoints ?? []).slice(0, 12);
  const display = new Map(resolved.rows.map((r) => [r.label, r.value]));
  const max = Math.max(...points.map((p) => Math.abs(p.value)), 1);
  const headerBg = accent === "ink" ? C.headerBg : C.acc;
  const note = resolved.narrative ?? null;
  const width = CARD_W - PAD * 2;

  const measure = createCanvas(10, 10).getContext("2d");
  measure.font = cardFont(400, T.caption);
  const noteLines = note ? blockWrapText(measure, note, width) : [];
  const captionH = noteLines.length ? noteLines.length * 27 + 16 : 0;

  const items: BarListItem[] = points.map((p) => ({
    label: p.label,
    value: display.get(p.label) ?? p.value.toLocaleString("en-IN"),
    p: Math.abs(p.value) / max,
  }));

  const cardH = BLOCK_HEADER_H + blockBarListHeight(items) + captionH + BLOCK_FOOTER_H;
  const card = createCard(cardH);
  const { ctx } = card;

  blockHeader(ctx, resolved.title, resolved.note ? `${dateLabel} · ${resolved.note}` : dateLabel, headerBg);
  const barsBottom = blockBarList(ctx, PAD, BLOCK_HEADER_H, items, headerBg, width);
  if (note) blockCaption(ctx, PAD, barsBottom, width, [{ text: note }]);
  blockFooter(ctx, cardH, `Sent by ${cardBrand()} · ${dateLabel}`);
  return toPng(card);
}

/**
 * The constrained output shape wa-adapt/wa-redraw are allowed to produce
 * (HANDOFF-pulse-create-step.md §4D) — a hero figure plus up to 3 secondary
 * ones. No color/font/layout fields: the model chooses WHAT to show and
 * which number is the hero, never HOW it looks. Enforced by
 * routes/pulses.ts's validator before this ever reaches the renderer.
 */
export interface WaVariantSpec {
  title: string;
  hero: { label: string; value: string; deltaText?: string; deltaUp?: boolean };
  secondary: { label: string; value: string }[]; // ≤ 3, enforced by the caller
  /**
   * The COMPLETE data list — every row of the source card, appended
   * deterministically by wa-adapt's sanitizer from the computed draft, never
   * chosen by the model. Present whenever the card has more rows than the
   * hero + secondary callouts can carry: a phone fit REFORMATS, it never
   * drops data points (Abhishek, 30-Aug — the store-status variant shipped
   * 3 of 11 stores).
   */
  rows?: { label: string; value: string; delta?: string }[];
}

/**
 * Render a phone-fit WhatsApp variant of a card — same chrome/primitives as
 * renderStatCard (hero tile + secondary grid), but driven by a pre-computed
 * WaVariantSpec instead of a registry metric list, since the spec's numbers
 * were already resolved (and, for the hero, chosen) upstream.
 */
export function renderWaVariant(spec: WaVariantSpec): Buffer {
  const dateLabel = new Date().toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Kolkata",
  });
  const rows = spec.rows ?? [];
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const probe = createCard(10);

  const heroTop = BLOCK_HEADER_H + 12;
  const heroH = PANEL_PAD * 2 + 66; // drawHero's own footprint at T.hero size
  const tilesTop = heroTop + heroH + 8;
  const tilesH = 92; // drawTiles' fixed tile-box height

  const railItems: BlockRailItem[] = rows.map((r) => ({ label: r.label, value: r.value, note: r.delta ?? "" }));
  const rowsTop = tilesTop + tilesH + 12;
  const rowsLabel = `All ${rows.length} rows`;
  const rowsLabelH = rows.length ? blockSectionLabelHeight(probe.ctx, rowsLabel, inner) : 0;
  // No rows: card ends right after the tiles. With rows it grows to hold the
  // COMPLETE list — that completeness is the point.
  const cardH = rows.length
    ? rowsTop + rowsLabelH + blockRailsHeight(railItems) + 12 + BLOCK_FOOTER_H
    : rowsTop + BLOCK_FOOTER_H - 12;

  const card = createCard(cardH);
  const { ctx } = card;

  blockHeader(ctx, spec.title, dateLabel, C.acc);

  blockPanel(ctx, PAD, heroTop, band, heroH);
  blockHero(
    ctx,
    PAD + PANEL_PAD,
    heroTop + PANEL_PAD,
    {
      label: spec.hero.label,
      value: spec.hero.value,
      delta: spec.hero.deltaText,
      deltaColor: spec.hero.deltaUp === false ? C.neg : undefined,
      deltaBg: spec.hero.deltaUp === false ? "rgba(179,39,27,0.1)" : undefined,
    },
    inner,
  );

  const tiles = spec.secondary.slice(0, 3).map((s) => ({ label: s.label, value: s.value }));
  blockTiles(ctx, PAD, tilesTop, tiles);

  // The complete list, compact — hero/secondary above are CALLOUTS over this
  // list, not a replacement for it (a phone fit reformats, never drops rows).
  if (rows.length) {
    blockSectionLabel(ctx, PAD, rowsTop, rowsLabel, inner);
    blockRails(ctx, PAD, rowsTop + rowsLabelH, railItems);
  }

  blockFooter(ctx, cardH, `Sent by ${cardBrand()} · ${dateLabel}`);
  return toPng(card);
}

/**
 * Build a plain-text WhatsApp caption from the registry entry and live data.
 * Composed from the pulse's metric list so it stays in sync when metrics change.
 * Truncated to 1024 chars (WhatsApp image caption limit).
 *
 * Same failure contract as renderReportCard: throws on unbacked metrics or an
 * unavailable Data Service.
 */
export async function buildCaption(registryId: string, storeId?: string): Promise<string> {
  if (process.env.NODE_ENV !== "test" && !getPinnedDataVersion()) {
    return withCurrentDataVersion(() => buildCaption(registryId, storeId));
  }
  const { resolvedId, entry } = resolveEntry(registryId, "build caption");
  const { metrics, name: pulseName, cadence } = entry;

  const needsStoreRows = entry.vizType === "table" && entry.grain === "store-day" && !storeId;
  const data = await loadDataBundle(metrics, storeId, cadence, needsStoreRows);

  if (!allMetricsBacked(metrics, data)) {
    const unbacked = metrics.filter((m) => resolveMetric(m, data) === null).map((m) => `${m.table}.${m.metricName}`);
    throw new Error(
      `Pulse ${resolvedId} (${pulseName}) references metrics not backed by the Data Service: ${unbacked.join(", ")} — caption not built`,
    );
  }

  const parts: string[] = [pulseName];
  const scopeLabel = data.store?.storeName ?? "Network";

  // Primary metric with trend
  const primary = metrics[0];
  if (primary) {
    const { value, pct } = resolveMetric(primary, data)!;
    const trendStr = pct !== undefined ? ` ${pct >= 0 ? "▲" : "▼"}${absPct(pct)}%` : "";
    parts.push(`${scopeLabel} · ${value}${trendStr}`);
  }

  // Network-scope stat cards surface top/lagging store context.
  if (!storeId && data.network) {
    parts.push(`Top: ${data.network.topStore}`);
    parts.push(`Lagging: ${data.network.bottomStore}`);
  }

  // Additional metrics (brief) — from the same registry list.
  for (const m of metrics.slice(1, 3)) {
    const { value } = resolveMetric(m, data)!;
    parts.push(`${m.displayLabel}: ${value}`);
  }

  // Store-scorecard captions carry the full ranked store list — the caption
  // stays useful even before the image loads.
  if (data.storeRows && data.storeRows.length > 0) {
    const ranked = data.storeRows.slice().sort((a, b) => b.salesYesterday - a.salesYesterday);
    for (const s of ranked) {
      parts.push(`${s.storeName} ${formatCurrency(s.salesYesterday)} ${s.salesVs4wkAvgPct >= 0 ? "▲" : "▼"}${absPct(s.salesVs4wkAvgPct)}%`);
    }
  }

  if (data.store?.topAlert) parts.push(`Action: ${data.store.topAlert}`);

  return parts.join(" | ").slice(0, 1024);
}

// ── Multi-card composition (pulse-keyed delivery) ─────────────────────────────
// A pulse carries several cards "delivered together — never split per card".
// WhatsApp sends one image per message, so the N rendered card PNGs are stacked
// into a single vertical PNG here and sent as ONE message. This performs no
// data math — it only lays the already-rendered cards on one canvas.

/** Vertical gap between stacked cards, and outer margin, in px. */
const COMPOSE_GAP = 16;
const COMPOSE_MARGIN = 16;
const COMPOSE_BG = "#ECE5DD"; // WhatsApp chat backdrop tone

/**
 * Stack pre-rendered card PNGs into a single PNG so a multi-card pulse arrives
 * as one WhatsApp message. A single card is returned unchanged (no wasted
 * re-encode). Throws on an empty list — the caller must never send nothing.
 */
export async function composeCards(cards: Buffer[]): Promise<Buffer> {
  if (cards.length === 0) {
    throw new Error("composeCards: no cards to compose");
  }
  if (cards.length === 1) return cards[0]!;

  const images = await Promise.all(cards.map((buf) => loadImage(buf)));

  const contentW = Math.max(...images.map((img) => img.width));
  const width = contentW + COMPOSE_MARGIN * 2;
  const contentH = images.reduce((sum, img) => sum + img.height, 0);
  const height = contentH + COMPOSE_MARGIN * 2 + COMPOSE_GAP * (images.length - 1);

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = COMPOSE_BG;
  ctx.fillRect(0, 0, width, height);

  let y = COMPOSE_MARGIN;
  for (const img of images) {
    // Centre each card horizontally in case widths differ.
    const x = Math.round((width - img.width) / 2);
    ctx.drawImage(img, x, y);
    y += img.height + COMPOSE_GAP;
  }

  return canvas.toBuffer("image/png");
}
