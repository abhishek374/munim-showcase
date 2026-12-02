/**
 * "Website Performance Close" (Web Flow board, daily) — model shape + the
 * WhatsApp message text. Moved out of api-server's cards/web-flow-close.ts
 * for the same reason as live-watch.ts in this package: the Pulse Digest
 * panel and the WhatsApp send must show the exact same string, so both read
 * it from one function.
 *
 * `deriveOrders`/`deriveRevenuePerSession` (used only by the server-side
 * adapter that BUILDS this model, before the text functions ever run) stay
 * in api-server/src/features/pulse/cards/web-flow-close.ts, which
 * re-exports everything from here for its existing importers.
 */
import { inr } from "./format.js";

// ── Model ────────────────────────────────────────────────────────────────────

export interface WindowPoint {
  actual: number;
  baseline: number;
}

/** One window's full KPI set — Yesterday or Last 7 days, each vs ITS OWN
 *  trailing-28-day baseline (see the original module doc). */
export interface CloseWindow {
  netSales: WindowPoint;
  sessions: WindowPoint;
  /** Already a percentage (5.73 means 5.73%). */
  conversionPct: WindowPoint;
  ordersPerPurchasingSession: WindowPoint;
  onlineAov: WindowPoint;
  /** Derived — see cards/web-flow-close.ts's deriveOrders. */
  orders: WindowPoint;
  /** Derived — see cards/web-flow-close.ts's deriveRevenuePerSession. */
  revenuePerSession: WindowPoint;
}

export type ActionKind = "payment" | "mobile" | "product";

export interface CloseAction {
  kind: ActionKind;
  /** One phone-width line — see actionLines() below. */
  line: string;
  impactInr: number;
}

export interface WebsiteCloseModel {
  yesterday: CloseWindow;
  last7: CloseWindow;
  /** Already capped and sorted by |impactInr| descending — see the adapter. */
  actions: CloseAction[];
}

export const MAX_ACTIONS = 3;

// ── Formatting helpers ──────────────────────────────────────────────────────

function relPct(actual: number, baseline: number): number | null {
  if (baseline === 0) return null;
  return ((actual - baseline) / baseline) * 100;
}

function ppDelta(actual: number, baseline: number): number {
  return actual - baseline;
}

function signedPctText(v: number | null): string {
  if (v == null) return "—";
  const sign = v >= 0 ? "+" : "−";
  return `${sign}${Math.abs(v).toFixed(1)}%`;
}

// ── WhatsApp text ────────────────────────────────────────────────────────────

function headline(m: WebsiteCloseModel): string {
  const gap = relPct(m.yesterday.netSales.actual, m.yesterday.netSales.baseline);
  const magnitude = gap == null ? null : Math.abs(gap).toFixed(1);
  const verdict = gap == null ? "" : ` — ${magnitude}% ${gap >= 0 ? "above" : "below"} expected`;
  return `Net sales ${inr(m.yesterday.netSales.actual)}${verdict}`;
}

function sessionsOrdersLine(m: WebsiteCloseModel): string {
  const sessionsGap = relPct(m.yesterday.sessions.actual, m.yesterday.sessions.baseline);
  const ordersGap = relPct(m.yesterday.orders.actual, m.yesterday.orders.baseline);
  return `Sessions ${signedPctText(sessionsGap)} · Orders ${signedPctText(ordersGap)}`;
}

function conversionAovLine(m: WebsiteCloseModel): string {
  const convGap = ppDelta(m.yesterday.conversionPct.actual, m.yesterday.conversionPct.baseline);
  const aovGap = relPct(m.yesterday.onlineAov.actual, m.yesterday.onlineAov.baseline);
  const convClause = `Conversion ${m.yesterday.conversionPct.actual.toFixed(2)}% — ${Math.abs(convGap).toFixed(1)}pp ${
    convGap < 0 ? "below" : "above"
  } baseline`;
  const aovClause =
    aovGap == null || Math.abs(aovGap) < 1 ? "AOV stable" : `AOV ${aovGap >= 0 ? "+" : "−"}${Math.abs(aovGap).toFixed(1)}%`;
  return `${convClause} · ${aovClause}`;
}

function last7Line(m: WebsiteCloseModel): string {
  const salesGap = relPct(m.last7.netSales.actual, m.last7.netSales.baseline);
  const sessionsGap = relPct(m.last7.sessions.actual, m.last7.sessions.baseline);
  return `Last 7 days: sales ${signedPctText(salesGap)} · sessions ${signedPctText(sessionsGap)} vs trailing baseline`;
}

/** The 1-3 numbered action lines. Empty when the board has nothing flagged. */
function actionLines(m: WebsiteCloseModel): string[] {
  return m.actions.slice(0, MAX_ACTIONS).map((a, i) => `${i + 1}. ${a.line}`);
}

/** The complete WhatsApp message text — headline, evidence, up to 3 actions,
 *  a deep-link close. Detailed tables never appear here; they stay on the
 *  board (BOARD-DESIGN-GUIDELINES.md's own phone-density rules).
 *
 *  THE deliverable for this card (see the module doc) — the Pulse Digest
 *  panel and the WhatsApp send must show exactly this string, which is why
 *  it lives here rather than in api-server alone. */
export function websiteCloseText(m: WebsiteCloseModel): string {
  const lines = ["Website Close · Yesterday", headline(m), sessionsOrdersLine(m), conversionAovLine(m), last7Line(m)];

  const actions = actionLines(m);
  if (actions.length > 0) {
    lines.push("What needs attention");
    lines.push(...actions);
  }

  lines.push("Open the relevant board or Ask Munim for the RCA.");
  return lines.join("\n");
}
