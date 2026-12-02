/**
 * Daily · "Website Performance Close" (Web Flow board).
 *
 * Answers "did performance hold, what explains the result, and what should
 * someone act on?" for the completed previous day — the daily counterpart to
 * web-flow-live-watch.ts's hourly "is something breaking right now?". Every
 * number is read off the SAME v3 endpoints WebFlowTiles.tsx already renders:
 *
 *   net sales / sessions / conversion / AOV, Yesterday and Last 7 days
 *                          web-flow/rca's `net_sales_identity` windows — the
 *                          RCA tile's own L0 identity table. Both windows'
 *                          baseline is metrics/web_flow.py's documented
 *                          "trailing 28 days immediately before the window,
 *                          blended" — NOT a same-weekday or a flat 30-day
 *                          baseline. This card's copy says "vs baseline"
 *                          rather than mis-naming that window, per
 *                          BOARD-DESIGN-GUIDELINES.md §1.3 ("state the gap,
 *                          do not hide it") — see the module's own note if a
 *                          same-weekday/30-day cut is wanted later; it would
 *                          need a new metric, which "one computation, never
 *                          two" reserves for a deliberate decision, not a
 *                          pulse-copy shortcut.
 *   orders, revenue/session
 *                          DERIVED from the SAME identity row values, not a
 *                          new query: net_sales_identity's own total is
 *                          defined as sessions × (conversion/100) ×
 *                          orders_per_purchasing_session × AOV (see
 *                          _net_sales_identity_calc in metrics/web_flow.py).
 *                          orders = sessions × conversion/100 ×
 *                          orders_per_purchasing_session; revenue/session =
 *                          totalActual / sessions. Same precedent as
 *                          providers/network-pulse.ts's storeDrivers(): "a
 *                          decomposition of numbers the board already
 *                          holds... no new metric is introduced."
 *   top 3 actions          web-flow/summary's items — the SAME ranked-by-₹
 *                          items providers/web-flow.ts's useWebFlowActions()
 *                          surfaces on Actions-across-boards, condensed to
 *                          one phone-width line each (numbers unchanged, only
 *                          the phrasing shortened — the same trade wa-adapt.ts
 *                          makes for every board-origin pulse card).
 *
 * The model shape and the WhatsApp text (`websiteCloseText`) live in
 * @workspace/pulse-web-flow-text, NOT here — see web-flow-live-watch.ts's
 * doc comment for why (no canvas/Node dependency, so pilotstore's Pulse
 * Digest panel imports the exact same function this file re-exports rather
 * than a client copy that could drift). `deriveOrders`/
 * `deriveRevenuePerSession` stay here: only the server-side adapter that
 * BUILDS the model calls them, before the text functions ever run.
 */
import type { WaVariantSpec } from "../report-renderer.js";
import { inr } from "../card-canvas.js";
import type { WebsiteCloseModel } from "@workspace/pulse-web-flow-text";

export * from "@workspace/pulse-web-flow-text";

// ── Derivation (used by the adapter) ────────────────────────────────────────

/** sessions × (conversion/100) × orders_per_purchasing_session — the same
 *  multiplication net_sales_identity's own total is built from (see module
 *  doc). Reversing one factor of an identity the tile already asserts is not
 *  a new computation; it is reading off a number implicit in the row set. */
export function deriveOrders(sessions: number, conversionPct: number, ordersPerPurchasingSession: number): number {
  return sessions * (conversionPct / 100) * ordersPerPurchasingSession;
}

export function deriveRevenuePerSession(netSales: number, sessions: number): number {
  return sessions > 0 ? netSales / sessions : 0;
}

// ── Optional phone-card companion ───────────────────────────────────────────
// Not this pulse's PRIMARY renderer today (the text is the deliverable) —
// kept here so a future "also send the visual" pass has a ready
// model→WaVariantSpec mapping instead of a second computation. Stays
// server-side: needs card-canvas.ts's canvas-registered inr.

function relPct(actual: number, baseline: number): number | null {
  if (baseline === 0) return null;
  return ((actual - baseline) / baseline) * 100;
}

export function toWaVariant(m: WebsiteCloseModel): WaVariantSpec {
  const gap = relPct(m.yesterday.netSales.actual, m.yesterday.netSales.baseline);
  return {
    title: "Website Close · Yesterday",
    hero: {
      label: "Net sales",
      value: inr(m.yesterday.netSales.actual),
      deltaText: gap == null ? undefined : `${gap >= 0 ? "+" : "−"}${Math.abs(gap).toFixed(1)}% vs baseline`,
      deltaUp: gap == null ? undefined : gap >= 0,
    },
    secondary: [
      { label: "Sessions", value: Math.round(m.yesterday.sessions.actual).toLocaleString("en-IN") },
      { label: "Orders", value: Math.round(m.yesterday.orders.actual).toLocaleString("en-IN") },
      { label: "Conversion", value: `${m.yesterday.conversionPct.actual.toFixed(2)}%` },
    ],
    // drawRails (card-blocks.ts) right-aligns `value` into a fixed 250px
    // column with no wrap/truncation — a full action sentence there
    // overlaps the label instead of clipping. Keep both columns short here;
    // the complete sentence is what the WhatsApp CAPTION carries (see
    // websiteCloseText, now in @workspace/pulse-web-flow-text) — the PNG is
    // the optional companion, not where the detail is meant to live
    // (BOARD-DESIGN-GUIDELINES.md's own "detailed tables stay on the board"
    // rule applies just as much here).
    rows: m.actions.map((a, i) => ({
      label: `${i + 1}. ${a.kind}`,
      value: a.impactInr > 0 ? inr(a.impactInr) : "—",
    })),
  };
}
