/**
 * "Web Live Watch" (Web Flow board, hourly) — model shape + the WhatsApp
 * message text. Moved out of api-server's cards/web-flow-live-watch.ts so
 * the SAME function that builds the text Munim sends is what the Pulse
 * Digest panel renders — see this package's README-equivalent, the doc
 * comment on card-canvas's note in format.ts, and CardRenderers.tsx's
 * "web-flow:live-watch" entry.
 *
 * Everything specific to the SERVER side — worstFunnelStage (used by the
 * adapter that BUILDS this model), hasMaterialChange (the scheduler's
 * send-gate) and toWaVariant (the optional PNG companion, which needs
 * card-canvas.ts's canvas-registered `inr`) — stays in
 * api-server/src/features/pulse/cards/web-flow-live-watch.ts, which
 * re-exports everything from here for its existing importers.
 */
import { inr } from "./format.js";

// ── Model ────────────────────────────────────────────────────────────────────

export interface KpiPoint {
  actual: number | null;
  baseline: number | null;
}

export type FunnelStageKey = "session_to_view" | "view_to_cart" | "cart_to_checkout" | "checkout_to_purchase";

export interface FunnelStagePoint {
  stage: FunnelStageKey;
  label: string;
  actualRatePct: number;
  baselineRatePct: number;
  impactInr: number;
}

export interface PaymentIssue {
  gateway: string;
  failureRatePct: number;
  totalExposureInr: number;
}

export interface WebLiveWatchModel {
  hour: number;
  weekday: string;
  date: string;
  siteUp: boolean | null;
  checkoutUp: boolean | null;
  downProbes: string[];
  sessions: KpiPoint;
  netSales: KpiPoint;
  orders: KpiPoint;
  /** Already a percentage (5.73 means 5.73%), matching web_flow's own KPI shape. */
  conversion: KpiPoint;
  /** RCA's `yesterday.funnel.rows`, all 4 stages, in their natural order. */
  funnelStages: FunnelStagePoint[];
  /** The stage with the most negative impactInr — null when every stage is
   *  at/above its own baseline (a genuine "nothing on fire" reading). */
  worstStage: FunnelStagePoint | null;
  /** Only populated when the payment step materially explains the worst
   *  stage's leak — see the module doc's payment-issue rule. */
  paymentIssue: PaymentIssue | null;
  /** The d2c live slice fed this read: today's part day, synced hourly up to `hour`:00
   *  (provisional). Absent: the settled data's latest day. */
  live?: boolean;
}

export const STAGE_LABEL: Record<FunnelStageKey, string> = {
  session_to_view: "Session → view",
  view_to_cart: "View → cart",
  cart_to_checkout: "Cart → checkout",
  checkout_to_purchase: "Checkout → purchase",
};

// ── Thresholds ───────────────────────────────────────────────────────────────
// See the original module doc (api-server's web-flow-live-watch.ts) for the
// reasoning — these are this card's own judgement calls, named and
// centralised rather than magic numbers. Exported so hasMaterialChange
// (server-only) can share the SAME floor rather than a second copy of it.

/** Below this, a stage's ₹ exposure is display noise, same reasoning as
 *  WebFlowTiles.tsx's PAYMENT_MATERIALITY_FLOOR_INR. */
export const EXPOSURE_MATERIALITY_FLOOR_INR = 1_000;
/** A sessions/sales gap inside ±this many points of "on pace" reads as
 *  "broadly normal" rather than worth a line of its own. */
const PACE_NORMAL_BAND_PCT = 5;
/** A conversion gap inside ±this many percentage points reads as normal. */
const CONVERSION_NORMAL_BAND_PP = 1;

// ── Formatting helpers ──────────────────────────────────────────────────────

function hourLabel(hour: number): string {
  const h = hour % 24;
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${ampm}`;
}

/** Exported for hasMaterialChange (server-only) to reuse rather than
 *  redefine — the same "one computation" rule this package exists for. */
export function relPct(actual: number | null, baseline: number | null): number | null {
  if (actual == null || baseline == null || baseline === 0) return null;
  return ((actual - baseline) / baseline) * 100;
}

export function ppDelta(actual: number | null, baseline: number | null): number | null {
  if (actual == null || baseline == null) return null;
  return actual - baseline;
}

// ── The single-line "all clear" test ────────────────────────────────────────

/** True when nothing on this card is worth more than one line — site and
 *  checkout both up, no funnel stage past the materiality floor, sessions
 *  and conversion both inside their normal bands. */
export function isAllNormal(m: WebLiveWatchModel): boolean {
  if (m.siteUp === false || m.checkoutUp === false) return false;
  if (m.worstStage && Math.abs(m.worstStage.impactInr) >= EXPOSURE_MATERIALITY_FLOOR_INR) return false;
  const salesGap = relPct(m.netSales.actual, m.netSales.baseline);
  if (salesGap != null && Math.abs(salesGap) > PACE_NORMAL_BAND_PCT) return false;
  const convGap = ppDelta(m.conversion.actual, m.conversion.baseline);
  if (convGap != null && Math.abs(convGap) > CONVERSION_NORMAL_BAND_PP) return false;
  return true;
}

// ── WhatsApp text ────────────────────────────────────────────────────────────

function siteLine(m: WebLiveWatchModel): string {
  const siteWord = m.siteUp == null ? "site status unavailable" : m.siteUp ? "Site up" : "Site down";
  const checkoutWord =
    m.checkoutUp == null ? "checkout status unavailable" : m.checkoutUp ? "checkout healthy" : "checkout DOWN";
  return `${siteWord} · ${checkoutWord}`;
}

function salesLine(m: WebLiveWatchModel): string {
  const gap = relPct(m.netSales.actual, m.netSales.baseline);
  if (m.netSales.actual == null || m.netSales.baseline == null || gap == null) {
    return "Sales — no baseline yet this hour";
  }
  const magnitude = Math.abs(gap).toFixed(0);
  const verdict = gap >= 0 ? `${magnitude}% ahead` : `${magnitude}% behind`;
  return `Sales ${inr(m.netSales.actual)} vs ${inr(m.netSales.baseline)} expected — ${verdict}`;
}

function sessionsConversionLine(m: WebLiveWatchModel): string {
  const sessionsGap = relPct(m.sessions.actual, m.sessions.baseline);
  const sessionsClause =
    sessionsGap == null
      ? "sessions — no baseline yet"
      : Math.abs(sessionsGap) <= PACE_NORMAL_BAND_PCT
        ? "Sessions broadly normal"
        : `Sessions ${sessionsGap >= 0 ? "+" : ""}${sessionsGap.toFixed(0)}% vs expected`;
  const convGap = ppDelta(m.conversion.actual, m.conversion.baseline);
  const convClause =
    convGap == null
      ? "conversion — no baseline yet"
      : Math.abs(convGap) <= CONVERSION_NORMAL_BAND_PP
        ? "conversion in line with baseline"
        : `conversion ${Math.abs(convGap).toFixed(1)}pp ${convGap < 0 ? "below" : "above"} baseline`;
  return `${sessionsClause}; ${convClause}`;
}

function funnelLine(m: WebLiveWatchModel): string | null {
  const w = m.worstStage;
  if (!w || Math.abs(w.impactInr) < EXPOSURE_MATERIALITY_FLOOR_INR) return null;
  return `${w.label} is the largest leak (yesterday's funnel): ${inr(Math.abs(w.impactInr))} estimated exposure`;
}

function paymentLine(m: WebLiveWatchModel): string | null {
  const p = m.paymentIssue;
  if (!p) return null;
  return `${p.gateway} failures elevated to ${Math.round(p.failureRatePct)}%`;
}

function actionLine(m: WebLiveWatchModel): string | null {
  if (m.paymentIssue) {
    return `Action: Route retries away from ${m.paymentIssue.gateway} · Open Web Flow board`;
  }
  if (m.worstStage && Math.abs(m.worstStage.impactInr) >= EXPOSURE_MATERIALITY_FLOOR_INR) {
    return `Action: Investigate ${m.worstStage.label.toLowerCase()} · Open Web Flow board`;
  }
  return null;
}

/** The complete WhatsApp message text. A single short line when nothing is
 *  materially wrong (isAllNormal); otherwise the conclusion → evidence →
 *  action shape the product spec asked for, one line each.
 *
 *  THE deliverable for this card (see the module doc) — the Pulse Digest
 *  panel and the WhatsApp send must show exactly this string, which is why
 *  it lives here rather than in api-server alone. */
export function webLiveWatchText(m: WebLiveWatchModel): string {
  const title = `Web Live Watch · ${m.live ? "live to " : ""}${hourLabel(m.hour)}`;

  if (isAllNormal(m)) {
    return `${title}: Site up, funnel within expected range, no action required.`;
  }

  const lines = [title, siteLine(m), salesLine(m), sessionsConversionLine(m)];
  const fLine = funnelLine(m);
  if (fLine) lines.push(fLine);
  const pLine = paymentLine(m);
  if (pLine) lines.push(pLine);
  const aLine = actionLine(m);
  if (aLine) lines.push(aLine);
  else lines.push("Open Web Flow board");

  return lines.join("\n");
}
