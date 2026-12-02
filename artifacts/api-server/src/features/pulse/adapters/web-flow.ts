/**
 * adapt(raw) -> model, for the two Web Flow pulses (web-flow-live-watch.ts /
 * web-flow-close.ts). Reads the SAME v3 endpoints WebFlowTiles.tsx renders —
 * stat-band, rca, summary — never a fourth source those tiles don't already
 * use. See each card model file's own doc comment for exactly which field
 * maps to which board number.
 */

import { pick, type ResolvedSource } from "../card-models.js";
import { inr } from "../card-canvas.js";
import {
  type WebLiveWatchModel,
  type FunnelStagePoint,
  type FunnelStageKey,
  STAGE_LABEL,
  worstFunnelStage,
} from "../cards/web-flow-live-watch.js";
import {
  type WebsiteCloseModel,
  type CloseWindow,
  type CloseAction,
  type ActionKind,
  MAX_ACTIONS,
  deriveOrders,
  deriveRevenuePerSession,
} from "../cards/web-flow-close.js";

// ── Raw endpoint shapes (only the fields these cards read) ─────────────────

interface RawKpi {
  actual: number | null;
  baseline: number | null;
  error?: string;
}
interface RawStatBand {
  hour: number;
  date: string;
  weekday: string;
  metrics: {
    sessions: RawKpi;
    net_sales: RawKpi;
    orders: RawKpi;
    website_conversion_rate: RawKpi;
    online_aov: RawKpi;
  };
  siteHealth: { allUp: boolean | null; downProbes: string[] } | null;
  /** Brand mode with a d2c live slice: `date` is today's part day up to `hour`:00. */
  live?: { day: string; through: string | null };
}

interface RawIdentityRow {
  term: "sessions" | "website_conversion_rate" | "orders_per_purchasing_session" | "online_aov";
  actual: number;
  baseline: number;
  contributionInr: number;
}
interface RawFunnelRow {
  stage: FunnelStageKey;
  actualRatePct: number;
  baselineRatePct: number;
  impactInr: number;
}
interface RawRcaWindow {
  identity: { totalActual: number; totalBaseline: number; gap: number; rows: RawIdentityRow[] };
  /** null for a brand folder: the funnel-stage table is the Pixel's. */
  funnel: { rows: RawFunnelRow[] } | null;
}
interface RawRca {
  yesterday: RawRcaWindow;
  last7: RawRcaWindow;
}

interface RawPaymentItem {
  kind: "payment";
  totalExposureInr: number | null;
  paymentExposureInr: number | null;
  gateways: Record<string, number>;
}
interface RawMobileItem {
  kind: "mobile";
  conversionLossPp: { yesterday: number | null; last7dAvg: number | null; last30dAvg: number | null };
}
interface RawProductItem {
  kind: "product";
  sku: string;
  viewToCartPct: number | null;
  categoryViewToCartPct: number | null;
  opportunityInr: number;
}
type RawSummaryItem = RawPaymentItem | RawMobileItem | RawProductItem;
interface RawSummary {
  items: RawSummaryItem[];
}

// Same floor as WebFlowTiles.tsx's paymentCopy() / providers/web-flow.ts's
// paymentItem() — deliberately the SAME 500, not this file's own number, so
// "does payment materially contribute" can never disagree with what the
// board and the action provider already call material.
const PAYMENT_MATERIALITY_FLOOR_INR = 500;

/** A source the brand's data may not feed (its endpoint gated out by pulse-visibility.ts:
 *  a Shopify brand has the stat band and the RCA identity, not the Pixel's summary). */
function pickIfDeclared(sources: ResolvedSource[], endpoint: string): unknown {
  return sources.some((s) => s.endpoint === endpoint) ? pick(sources, endpoint) : undefined;
}

function pctText(n: number | null, digits = 2): string {
  return n == null ? "—" : `${n.toFixed(digits)}%`;
}

function ppText(n: number | null, digits = 1): string {
  if (n == null) return "—";
  return `${Math.abs(n).toFixed(digits)}pp`;
}

// ── Hourly · Web Live Watch ──────────────────────────────────────────────────

function siteFlags(health: RawStatBand["siteHealth"]): { siteUp: boolean | null; checkoutUp: boolean | null } {
  if (!health) return { siteUp: null, checkoutUp: null };
  if (health.allUp) return { siteUp: true, checkoutUp: true };
  // metrics/web_flow.py's site_probe_uptime only ever scopes "site" | "checkout"
  // — "checkout" in downProbes is the one checkout-specific token this list
  // can carry; anything else down is a site-wide probe failure.
  const checkoutDown = health.downProbes.includes("checkout");
  const otherDown = health.downProbes.some((p) => p !== "checkout");
  return { siteUp: otherDown ? false : true, checkoutUp: checkoutDown ? false : true };
}

function buildPaymentItem(items: RawSummaryItem[]): RawPaymentItem | undefined {
  return items.find((it): it is RawPaymentItem => it.kind === "payment");
}

export function adaptWebLiveWatch(sources: ResolvedSource[]): WebLiveWatchModel {
  const statBand = pick(sources, "web-flow/stat-band") as RawStatBand;
  const rca = pickIfDeclared(sources, "web-flow/rca") as RawRca | undefined;
  const summary = pickIfDeclared(sources, "web-flow/summary") as RawSummary | undefined;

  const { siteUp, checkoutUp } = siteFlags(statBand.siteHealth);

  const funnelStages: FunnelStagePoint[] = (rca?.yesterday.funnel?.rows ?? []).map((r) => ({
    stage: r.stage,
    label: STAGE_LABEL[r.stage] ?? r.stage,
    actualRatePct: r.actualRatePct,
    baselineRatePct: r.baselineRatePct,
    impactInr: r.impactInr,
  }));
  const worstStage = worstFunnelStage(funnelStages);

  const payment = buildPaymentItem(summary?.items ?? []);
  const hasExposure = payment != null && (payment.totalExposureInr ?? 0) >= PAYMENT_MATERIALITY_FLOOR_INR;
  const worstGatewayEntry = payment
    ? Object.entries(payment.gateways).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0]
    : undefined;

  // Only surface the payment gateway when it EXPLAINS the leak — the worst
  // funnel stage is the payment step itself AND that leak clears the same
  // materiality floor the board already applies.
  const paymentIssue =
    worstStage?.stage === "checkout_to_purchase" && hasExposure && worstGatewayEntry
      ? {
          gateway: worstGatewayEntry[0],
          failureRatePct: worstGatewayEntry[1] ?? 0,
          totalExposureInr: payment!.totalExposureInr ?? 0,
        }
      : null;

  return {
    hour: statBand.hour,
    weekday: statBand.weekday,
    date: statBand.date,
    siteUp,
    checkoutUp,
    downProbes: statBand.siteHealth?.downProbes ?? [],
    sessions: { actual: statBand.metrics.sessions.actual, baseline: statBand.metrics.sessions.baseline },
    netSales: { actual: statBand.metrics.net_sales.actual, baseline: statBand.metrics.net_sales.baseline },
    orders: { actual: statBand.metrics.orders.actual, baseline: statBand.metrics.orders.baseline },
    conversion: {
      actual: statBand.metrics.website_conversion_rate.actual,
      baseline: statBand.metrics.website_conversion_rate.baseline,
    },
    funnelStages,
    worstStage,
    paymentIssue,
    ...(statBand.live ? { live: true } : {}),
  };
}

// ── Daily · Website Performance Close ────────────────────────────────────────

function rowByTerm(rows: RawIdentityRow[], term: RawIdentityRow["term"]): RawIdentityRow | undefined {
  return rows.find((r) => r.term === term);
}

function buildWindow(w: RawRcaWindow): CloseWindow {
  const sessions = rowByTerm(w.identity.rows, "sessions");
  const conversion = rowByTerm(w.identity.rows, "website_conversion_rate");
  const opps = rowByTerm(w.identity.rows, "orders_per_purchasing_session");
  const aov = rowByTerm(w.identity.rows, "online_aov");

  const sessionsPoint = { actual: sessions?.actual ?? 0, baseline: sessions?.baseline ?? 0 };
  // net_sales_identity's `website_conversion_rate` term is a RAW FRACTION
  // (0.0676 = 6.76%) — verified against a live /web-flow/rca response, where
  // it multiplies directly into the identity total alongside sessions × ops
  // × aov with no /100 anywhere in that arithmetic (see
  // _net_sales_identity_calc in metrics/web_flow.py). This is a DIFFERENT
  // scale from web-flow/stat-band's `website_conversion_rate`, which is
  // already percentage-scale (6.57 = 6.57%) — the two endpoints disagree on
  // units for a same-named metric. Scaling ×100 here is what makes this
  // card's own conversionPct percentage-scale and consistent throughout
  // (deriveOrders below expects percentage-scale input for exactly that
  // reason); it does not touch the identity row's raw value anywhere else.
  const conversionPoint = {
    actual: (conversion?.actual ?? 0) * 100,
    baseline: (conversion?.baseline ?? 0) * 100,
  };
  // A brand's identity has no orders-per-purchasing-session row: its conversion is
  // orders ÷ sessions, so the term is exactly 1 and orders = sessions × conversion.
  const oppsPoint = opps ? { actual: opps.actual, baseline: opps.baseline } : { actual: 1, baseline: 1 };
  const aovPoint = { actual: aov?.actual ?? 0, baseline: aov?.baseline ?? 0 };

  return {
    netSales: { actual: w.identity.totalActual, baseline: w.identity.totalBaseline },
    sessions: sessionsPoint,
    conversionPct: conversionPoint,
    ordersPerPurchasingSession: oppsPoint,
    onlineAov: aovPoint,
    orders: {
      actual: deriveOrders(sessionsPoint.actual, conversionPoint.actual, oppsPoint.actual),
      baseline: deriveOrders(sessionsPoint.baseline, conversionPoint.baseline, oppsPoint.baseline),
    },
    revenuePerSession: {
      actual: deriveRevenuePerSession(w.identity.totalActual, sessionsPoint.actual),
      baseline: deriveRevenuePerSession(w.identity.totalBaseline, sessionsPoint.baseline),
    },
  };
}

/** One phone-width line per summary item — same numbers as
 *  providers/web-flow.ts's paymentItem()/mobileItem()/productItem(), just
 *  condensed for a text message (the wa-adapt.ts trade: shorten the label,
 *  never the figure). */
function actionFor(item: RawSummaryItem): CloseAction | null {
  if (item.kind === "payment") {
    const hasExposure = (item.totalExposureInr ?? 0) >= PAYMENT_MATERIALITY_FLOOR_INR;
    const worst = Object.entries(item.gateways).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0];
    if (hasExposure) {
      return {
        kind: "payment" as ActionKind,
        line: `Checkout → purchase: ${inr(item.totalExposureInr ?? 0)} weekly exposure${
          worst ? ` (${worst[0]} ${pctText(worst[1], 0)} failures)` : ""
        }`,
        impactInr: item.totalExposureInr ?? 0,
      };
    }
    if (worst) {
      return {
        kind: "payment" as ActionKind,
        line: `${worst[0]} fails ${pctText(worst[1], 0)} of attempts — no fresh revenue loss this week`,
        impactInr: 0,
      };
    }
    return null;
  }
  if (item.kind === "mobile") {
    return {
      kind: "mobile" as ActionKind,
      line: `Mobile: error sessions convert ${ppText(item.conversionLossPp.last7dAvg)} worse (7-day avg)`,
      // No ₹ figure this item ranks by — same convention as
      // providers/web-flow.ts's mobileItem(): 0 sorts it last.
      impactInr: 0,
    };
  }
  // product
  return {
    kind: "product" as ActionKind,
    line: `${item.sku}: ${inr(item.opportunityInr)} opportunity — view→cart ${pctText(
      item.viewToCartPct,
    )} vs ${pctText(item.categoryViewToCartPct)} category`,
    impactInr: item.opportunityInr,
  };
}

export function adaptWebsiteClose(sources: ResolvedSource[]): WebsiteCloseModel {
  const rca = pick(sources, "web-flow/rca") as RawRca;
  const summary = pickIfDeclared(sources, "web-flow/summary") as RawSummary | undefined;

  const actions = (summary?.items ?? [])
    .map(actionFor)
    .filter((a): a is CloseAction => a != null)
    .sort((a, b) => b.impactInr - a.impactInr)
    .slice(0, MAX_ACTIONS);

  return {
    yesterday: buildWindow(rca.yesterday),
    last7: buildWindow(rca.last7),
    actions,
  };
}
