/**
 * The Web Flow pulses on a Shopify brand folder: web-flow/rca carries the
 * three-term identity (no purchasing-session row) and `funnel: null`, and the
 * Pixel's web-flow/summary is gated out of the card's sources
 * (pulse-visibility.ts). Both adapters must build from what is there.
 */
import { describe, expect, it } from "vitest";
import type { ResolvedSource } from "../card-models.js";
import { adaptWebLiveWatch, adaptWebsiteClose } from "./web-flow.js";

const src = (endpoint: string, data: unknown): ResolvedSource => ({ endpoint, params: {}, canonicalKey: endpoint, data });

// sessions × (orders ÷ sessions) × AOV: 840 × 0.025 × 600 = 12,600 against 700 × 0.02 × 500 = 7,000
const identity = {
  totalActual: 12600,
  totalBaseline: 7000,
  gap: 5600,
  rows: [
    { term: "sessions", actual: 840, baseline: 700, contributionInr: 1740 },
    { term: "website_conversion_rate", actual: 0.025, baseline: 0.02, contributionInr: 2120 },
    { term: "online_aov", actual: 600, baseline: 500, contributionInr: 1740 },
  ],
};
const rca = { yesterday: { identity, funnel: null }, last7: { identity, funnel: null }, source: "shopify_sessions" };
const kpi = (actual: number, baseline: number) => ({ actual, baseline });
const statBand = {
  hour: 14,
  date: "2026-09-30",
  weekday: "Wednesday",
  metrics: { sessions: kpi(80, 70), net_sales: kpi(900, 800), orders: kpi(2, 2), website_conversion_rate: kpi(2.5, 2.9), online_aov: kpi(450, 400) },
  siteHealth: null,
};

describe("Web Flow pulses on a brand folder", () => {
  it("Website Performance Close builds from the identity alone, orders = sessions × conversion", () => {
    const m = adaptWebsiteClose([src("web-flow/rca", rca)]);
    expect(m.actions).toEqual([]);
    expect(m.last7.netSales).toEqual({ actual: 12600, baseline: 7000 });
    expect(m.last7.conversionPct.actual).toBeCloseTo(2.5);
    expect(m.last7.ordersPerPurchasingSession).toEqual({ actual: 1, baseline: 1 });
    expect(m.last7.orders.actual).toBeCloseTo(21);
    expect(m.last7.orders.baseline).toBeCloseTo(14);
  });

  it("Web Live Watch has no funnel stages and no payment issue", () => {
    const m = adaptWebLiveWatch([src("web-flow/stat-band", statBand), src("web-flow/rca", rca)]);
    expect(m.funnelStages).toEqual([]);
    expect(m.worstStage).toBeNull();
    expect(m.paymentIssue).toBeNull();
    expect(m.sessions).toEqual({ actual: 80, baseline: 70 });
  });

  it("Web Live Watch builds from the stat band when rca is gated out too", () => {
    const m = adaptWebLiveWatch([src("web-flow/stat-band", statBand)]);
    expect(m.funnelStages).toEqual([]);
  });
});
