/**
 * Hourly · "Web Live Watch" (Web Flow board).
 *
 * Answers ONE question — "is something breaking right now?" — never the
 * detailed tables the board already carries. Every number below is read off
 * the SAME v3 endpoints WebFlowTiles.tsx already renders (`one computation,
 * never two`):
 *
 *   site/checkout uptime   web-flow/stat-band's `siteHealth` (allUp,
 *                          downProbes) — the same live check the Heartbeat
 *                          tile's `siteClause` reads, split into a site line
 *                          and a checkout line by whether "checkout" is in
 *                          downProbes (metrics/web_flow.py's `probe_type`
 *                          values; site_probe_uptime only ever scopes
 *                          "site" | "checkout", so that name is the one
 *                          checkout-specific token this list can carry).
 *   sessions/orders/sales/conversion vs expected-by-this-hour
 *                          web-flow/stat-band's KPI metrics — today-so-far
 *                          cumulative vs the same-hour-weekday baseline,
 *                          exactly WebFlowStatBandTile's own numbers.
 *   four funnel stages     web-flow/rca's `yesterday.funnel.rows` — the
 *                          RCA tile's 4-stage funnel (session→view,
 *                          view→cart, cart→checkout, checkout→purchase),
 *                          NOT the 7-stage payment funnel. There is no
 *                          intraday version of this table yet, so — per the
 *                          product spec this card was built from — it reads
 *                          YESTERDAY's funnel (each stage vs ITS OWN
 *                          trailing-28-day baseline), not a same-hour cut.
 *                          The message says "yesterday's funnel" rather than
 *                          implying a live one; state the gap, don't hide it
 *                          (BOARD-DESIGN-GUIDELINES.md §1.3).
 *   payment gateway issue  web-flow/summary's payment item — the SAME
 *                          totalExposureInr/paymentExposureInr/gateways the
 *                          Act Now tile's paymentCopy() and the board-action
 *                          provider's paymentItem() read, including the same
 *                          ₹500 materiality floor. Surfaced ONLY when the
 *                          funnel's worst stage IS checkout_to_purchase AND
 *                          that exposure clears the floor — never as a
 *                          standalone worry unrelated to the leak.
 *
 * The model shape and the WhatsApp text (`webLiveWatchText`) live in
 * @workspace/pulse-web-flow-text, NOT here — that package has no
 * canvas/Node dependency, so pilotstore's Pulse Digest panel imports the exact
 * same `webLiveWatchText` this file re-exports, rather than a client copy
 * that could drift from what actually gets sent. This file re-exports that
 * package's members for existing importers (pulse-registry.ts,
 * adapters/web-flow.ts) and keeps the parts that only make sense on the
 * server: `worstFunnelStage` (used by the adapter that BUILDS the model),
 * `hasMaterialChange` (the scheduler's send-gate) and `toWaVariant` (the
 * optional PNG companion, which needs card-canvas.ts's canvas-registered
 * `inr`/`pct`).
 */
import type { WaVariantSpec } from "../report-renderer.js";
import { inr, pct } from "../card-canvas.js";
import {
  EXPOSURE_MATERIALITY_FLOOR_INR,
  relPct,
  ppDelta,
  type FunnelStagePoint,
  type WebLiveWatchModel,
} from "@workspace/pulse-web-flow-text";

export * from "@workspace/pulse-web-flow-text";

// ── hasMaterialChange thresholds ─────────────────────────────────────────────
// No precedent for hourly hair-trigger thresholds exists anywhere else in the
// repo — these are this card's own judgement calls, named and centralised so
// they are one place to retune rather than magic numbers sprinkled through
// this comparator. Server-only: nothing in the digest panel or the WhatsApp
// text reads these, only the scheduler's send-gate.

/** hasMaterialChange: a swing bigger than this on the headline sales-vs-
 *  expected read is what earns a fresh send. */
const MATERIAL_SALES_SWING_PCT = 5;
/** hasMaterialChange: a swing bigger than this on conversion vs baseline. */
const MATERIAL_CONVERSION_SWING_PP = 1;
/** hasMaterialChange: a swing bigger than this on the worst stage's ₹
 *  exposure, once it's already past the materiality floor. */
const MATERIAL_EXPOSURE_SWING_INR = 5_000;

// ── Derivation helpers (used by the adapter) ────────────────────────────────

/** Worst stage = most negative impactInr; null when nothing is below its own
 *  baseline — the same "nothing on fire" reading the payment-funnel tile's
 *  worstStage already expresses (see WebFlowPaymentFunnelTile). */
export function worstFunnelStage(stages: FunnelStagePoint[]): FunnelStagePoint | null {
  const negative = stages.filter((s) => s.impactInr < 0);
  if (negative.length === 0) return null;
  return negative.reduce((worst, s) => (s.impactInr < worst.impactInr ? s : worst));
}

// ── Material-change gate ─────────────────────────────────────────────────────
// Hourly cadence exists so a reader is not blindly pinged every hour — a send
// only goes out when something about the read has actually moved. This is a
// pure comparator; state persistence (what "last sent" means) lives with the
// scheduler wiring in pulse-registry.ts's material-change map, not here.

export function hasMaterialChange(prev: WebLiveWatchModel | null, curr: WebLiveWatchModel): boolean {
  if (!prev) return true; // nothing sent yet — always send the first read

  if (prev.siteUp !== curr.siteUp || prev.checkoutUp !== curr.checkoutUp) return true;

  const prevWorstStage = prev.worstStage?.stage ?? null;
  const currWorstStage = curr.worstStage?.stage ?? null;
  if (prevWorstStage !== currWorstStage) return true;

  const prevExposure = Math.abs(prev.worstStage?.impactInr ?? 0);
  const currExposure = Math.abs(curr.worstStage?.impactInr ?? 0);
  const crossedFloor =
    (prevExposure >= EXPOSURE_MATERIALITY_FLOOR_INR) !== (currExposure >= EXPOSURE_MATERIALITY_FLOOR_INR);
  if (crossedFloor || Math.abs(currExposure - prevExposure) >= MATERIAL_EXPOSURE_SWING_INR) return true;

  if ((prev.paymentIssue != null) !== (curr.paymentIssue != null)) return true;

  const prevSalesGap = relPct(prev.netSales.actual, prev.netSales.baseline) ?? 0;
  const currSalesGap = relPct(curr.netSales.actual, curr.netSales.baseline) ?? 0;
  if (Math.abs(currSalesGap - prevSalesGap) >= MATERIAL_SALES_SWING_PCT) return true;

  const prevConvGap = ppDelta(prev.conversion.actual, prev.conversion.baseline) ?? 0;
  const currConvGap = ppDelta(curr.conversion.actual, curr.conversion.baseline) ?? 0;
  if (Math.abs(currConvGap - prevConvGap) >= MATERIAL_CONVERSION_SWING_PP) return true;

  return false;
}

// ── Optional phone-card companion ───────────────────────────────────────────
// Not registered as this pulse's PRIMARY renderer today (the text is the
// deliverable) — kept here so a future "also send the visual" pass has a
// ready model→WaVariantSpec mapping instead of a second computation. Stays
// server-side: needs card-canvas.ts's canvas-registered inr/pct.

function hourLabel(hour: number): string {
  const h = hour % 24;
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${ampm}`;
}

export function toWaVariant(m: WebLiveWatchModel): WaVariantSpec {
  const gap = relPct(m.netSales.actual, m.netSales.baseline);
  return {
    title: `Web Live Watch · ${m.live ? "live to " : ""}${hourLabel(m.hour)}`,
    hero: {
      label: "Net sales so far",
      value: m.netSales.actual == null ? "—" : inr(m.netSales.actual),
      deltaText: gap == null ? undefined : `${pct(gap, 0)} vs expected`,
      deltaUp: gap == null ? undefined : gap >= 0,
    },
    secondary: [
      { label: "Sessions", value: m.sessions.actual == null ? "—" : Math.round(m.sessions.actual).toLocaleString("en-IN") },
      { label: "Orders", value: m.orders.actual == null ? "—" : Math.round(m.orders.actual).toLocaleString("en-IN") },
      { label: "Conversion", value: m.conversion.actual == null ? "—" : `${m.conversion.actual.toFixed(2)}%` },
    ],
    rows: m.funnelStages.map((s) => ({
      label: s.label,
      value: `${s.actualRatePct.toFixed(2)}%`,
      delta: `${inr(s.impactInr)} vs baseline`,
    })),
  };
}
