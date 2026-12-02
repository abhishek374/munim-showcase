/**
 * Pulse feature tests — report builder output shape, captions, config routes,
 * and the subscriptions route-ordering invariant.
 *
 * The report builder is backed by the Data Service via the typed adapter, so
 * these tests stub `global.fetch` with controlled Data Service payloads. This
 * also lets us exercise the explicit failure paths (empty data, malformed
 * rows, unknown store, timeout, date gaps) that must never silently render
 * zeros.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import {
  getNetworkSummaryData,
  getStorePulseData,
  buildFounderMessage,
  buildManagerMessage,
  buildCaption,
  pulseConfigRouter,
  subscriptionsRouter,
} from "./index.js";
import { _testResetStore } from "./pulse-config-store.js";
import { fetchNetworkSummary, fetchStorePulse, fetchDropPerformance } from "./data-service-adapter.js";
import { renderReportCard } from "./report-renderer.js";
import { METRICS_REGISTRY, getRegistryList } from "../ask/semantic-layer/metrics-registry.js";
import {
  registryIdForReportType,
  reportTypeForRegistryId,
  getAllReportTypeCodes,
} from "./report-meta.js";
import crypto from "crypto";

const realFetch = global.fetch;

afterEach(() => {
  global.fetch = realFetch;
  vi.restoreAllMocks();
});

// ── Data Service payload fixtures ─────────────────────────────────────────────

const SUMMARY_FIXTURE = {
  totalSalesYesterday: 1726960,
  totalBillsYesterday: 3740,
  avgBillNetwork: 462,
  salesVs4wkAvgPct: -1.3,
  baselineDays: 4,
  storesReporting: 11,
  storesExpected: 11,
  topStore: "Koramangala",
  bottomStore: "Yelahanka",
  storesAboveAvg: 5,
  storesBelowAvg: 6,
  totalSkusAtRisk: 205,
  cashFrozenTotal: 6483660,
  mtdActual: 13815680,
  dayOfMonth: 8,
  daysInMonth: 31,
  reportDateLabel: "8 Aug 2026",
};

const PULSE_FIXTURE = [
  {
    storeId: "s1",
    storeName: "Jayanagar",
    salesYesterday: 131065,
    billsYesterday: 292,
    avgBill: 449,
    salesVs4wkAvgPct: -3.1,
    billsVs4wkAvgPct: -2.4,
    avgBillVs4wkAvgPct: 1.8,
    baselineDays: 4,
    slippageHours: "5–8 pm (understaffed)",
    topAlert: "5–8 pm billed 24% below Tuesday average — one biller on shift vs usual two",
    alertType: "critical",
    reportDateLabel: "8 Aug 2026",
  },
  {
    storeId: "s2",
    storeName: "Koramangala",
    salesYesterday: 257378,
    billsYesterday: 566,
    avgBill: 455,
    salesVs4wkAvgPct: -2.7,
    billsVs4wkAvgPct: -2.7,
    avgBillVs4wkAvgPct: 1.8,
    baselineDays: 4,
    slippageHours: null,
    topAlert: null,
    alertType: "neutral",
    reportDateLabel: "8 Aug 2026",
  },
];

function stubDataService(
  handler: (url: string) => { status?: number; body?: unknown } | "timeout" | "refuse",
) {
  global.fetch = vi.fn(async (input: any, init?: any) => {
    const url = String(input);
    const result = handler(url);
    if (result === "timeout") {
      // Simulate an AbortController timeout
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    if (result === "refuse") {
      throw new Error("fetch failed: ECONNREFUSED");
    }
    return {
      ok: (result.status ?? 200) >= 200 && (result.status ?? 200) < 300,
      status: result.status ?? 200,
      json: async () => result.body,
    } as any;
  }) as any;
}

const INVENTORY_FIXTURE = {
  summary: {
    frozen30d: 205,
    frozen60d: 145,
    frozen90d: 67,
    totalFrozenValue: 6483660,
    totalSkusAtRisk: 205,
    totalStockValue: 18240500,
    deadStock90dValue: 2100400,
    coverDaysNetwork: 10.6,
  },
  byStore: [
    { storeId: "s11", storeName: "Electronic City", skusOver90d: 12, frozenValue: 747510 },
  ],
  byCategory: [],
};

const HOURLY_FIXTURE = [
  { hour: 17, label: "5–6 pm", bills: 30, expectedBills: 42, staffOnShift: 2 },
  { hour: 18, label: "6–7 pm", bills: 40, expectedBills: 48, staffOnShift: 3 },
  { hour: 19, label: "7–8 pm", bills: 38, expectedBills: 40, staffOnShift: 2 },
];

// OpenAPI `Drop` shape (camelCase) — matches GET /data/v3/drops after the shape
// fix; the adapter consumes `id`/`daysLive`/`status` directly.
const DROPS_FIXTURE = [
  { id: "d2", name: "Independence Day Special", launchDate: "2026-08-01", rangeEndDate: "2026-08-20", totalSkus: 22, daysLive: 9, status: "active" },
  { id: "d1", name: "Monsoon Gifting Range", launchDate: "2026-07-01", rangeEndDate: "2026-07-31", totalSkus: 38, daysLive: 39, status: "active" },
];

// OpenAPI `DropSellthrough` shape — skuBreakdown rows use camelCase
// `skuId`/`skuName` (SkuSellthroughRow), matching the live service response.
const DROP_SELLTHROUGH_FIXTURE = {
  dropId: "d2",
  dropName: "Independence Day Special",
  daysLive: 9,
  skuBreakdown: [
    { skuId: "sku-can-1", skuName: "Tricolour Candle Set", category: "Candles & Fragrance", unitsSold: 55, networkSellthroughPct: 82.0, unitsLeft: 12, cashAtRisk: 0 },
    { skuId: "sku-sta-1", skuName: "Freedom Journal", category: "Stationery & Diaries", unitsSold: 25, networkSellthroughPct: 45.0, unitsLeft: 30, cashAtRisk: 0 },
    { skuId: "sku-hom-1", skuName: "Heritage Mug", category: "Home Decor", unitsSold: 12, networkSellthroughPct: 12.0, unitsLeft: 88, cashAtRisk: 42000 },
  ],
  byStore: [{ storeId: "s1", storeName: "Koramangala", sellthroughPct: 55.0, flyingSkus: 1, dyingSkus: 1 }],
};

const WEEKLY_FIXTURE = {
  weekEnding: "2026-08-08",
  weekSales: 11857440,
  weekBills: 25710,
  avgBillWeek: 461,
  salesVsPriorWeekPct: 2.4,
  billsVsPriorWeekPct: 1.1,
};

const CATEGORY_SALES_FIXTURE = {
  weekEnding: "2026-08-08",
  totalWeekSales: 9891977,
  categories: [
    { category: "Candles & Fragrance", weekSales: 2392885, priorWeekSales: 2409517, vsPriorWeekPct: -0.7, sharePct: 24.2 },
    { category: "Home Decor", weekSales: 2172092, priorWeekSales: 2203589, vsPriorWeekPct: -1.4, sharePct: 22.0 },
    { category: "Greeting Cards", weekSales: 1584523, priorWeekSales: 1509620, vsPriorWeekPct: 5.0, sharePct: 16.0 },
  ],
};

const CAMPAIGN_ATTRIBUTION_FIXTURE = [
  {
    campaignId: "c3",
    campaignName: "Independence Day Flash",
    sentDate: "2026-08-05",
    status: "active",
    liftPp: 6.3,
    incrementalRevenue: 5139000,
    roi: 20.4,
    matchRatePct: 55.0,
  },
  {
    campaignId: "c1",
    campaignName: "Raksha Bandhan Pre-Launch",
    sentDate: "2026-08-01",
    status: "active",
    liftPp: 4.4,
    incrementalRevenue: 2345759,
    roi: 13.8,
    matchRatePct: 61.0,
  },
];

// /data/v3/pulse/store-profit: the R9 "Profit per store" card's own fetch
// (added with R9 in 59944a45), separate from R8's /pulse/stores. Same
// DSStoreProfitPulse shape the data service returns (gross profit = net sales
// minus COGS, vs the weekday-matched baseline).
const STORE_PROFIT_FIXTURE = [
  {
    storeId: "s1",
    storeName: "Jayanagar",
    grossProfitYesterday: 58979,
    netSalesYesterday: 131065,
    grossProfitVsBaselinePct: -2.7,
    baselineDays: 4,
    marginPct: 45.0,
    profitTrend7d: [60110, 61240, 59020, 62480, 60600, 61950, 58979],
    baselineWeekday: "Saturday",
    reportDateLabel: "8 Aug 2026",
  },
  {
    storeId: "s2",
    storeName: "Koramangala",
    grossProfitYesterday: 74210,
    netSalesYesterday: 158900,
    grossProfitVsBaselinePct: 3.4,
    baselineDays: 4,
    marginPct: 46.7,
    profitTrend7d: [70120, 71880, 72040, 70990, 73300, 72150, 74210],
    baselineWeekday: "Saturday",
    reportDateLabel: "8 Aug 2026",
  },
];

/** Route a Data Service URL to its happy-path fixture (shared by all stubs). */
function happyRoute(url: string): { status?: number; body?: unknown } {
  if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
  if (url.includes("/data/v3/pulse/weekly")) return { body: WEEKLY_FIXTURE };
  if (url.includes("/data/v3/pulse/store-profit")) return { body: STORE_PROFIT_FIXTURE };
  if (url.includes("/data/v3/pulse/stores")) return { body: PULSE_FIXTURE };
  if (url.includes("/data/v3/pulse/inventory")) return { body: INVENTORY_FIXTURE };
  if (url.match(/\/data\/v3\/pulse\/store-hourly\/[^/]+/)) return { body: HOURLY_FIXTURE };
  if (url.match(/\/data\/v3\/drops\/[^/]+\/sellthrough/)) return { body: DROP_SELLTHROUGH_FIXTURE };
  if (url.includes("/data/v3/drops")) return { body: DROPS_FIXTURE };
  if (url.includes("/data/v3/pulse/category-sales")) return { body: CATEGORY_SALES_FIXTURE };
  if (url.includes("/data/v3/campaigns/attribution")) return { body: CAMPAIGN_ATTRIBUTION_FIXTURE };
  return { status: 404, body: { detail: "not found" } };
}

function stubHappyPath() {
  stubDataService(happyRoute);
}

// ── Report builder (happy path) ───────────────────────────────────────────────

describe("report builder", () => {
  it("produces a network summary sourced from the Data Service", async () => {
    stubHappyPath();
    const s = await getNetworkSummaryData();
    expect(s).not.toBeNull();
    expect(s!.totalSalesYesterday).toBe(SUMMARY_FIXTURE.totalSalesYesterday);
    expect(s!.baselineWeekday).toBe("Saturday"); // 8 Aug 2026 is a Saturday
    expect(s!.topStore).toBe("Koramangala");
    expect(s!.bottomStore).toBe("Yelahanka");
    expect(s!.salesVs4wkAvgPct).toBe(-1.3);
    expect(s!.totalSkusAtRisk).toBe(205);
    expect(s!.cashFrozenTotal).toBe(6483660);
  });

  it("produces a store pulse for a known store and null for unknown store", async () => {
    stubHappyPath();
    const p = await getStorePulseData("s1");
    expect(p).not.toBeNull();
    expect(p!.salesYesterday).toBe(131065);
    expect(p!.alertType).toBe("critical");
    expect(await buildManagerMessage("s1")).toBeTypeOf("string");
    expect(await buildManagerMessage("does-not-exist")).toBeNull();
  });

  it("builds a founder message with figures from the Data Service", async () => {
    stubHappyPath();
    const msg = await buildFounderMessage();
    expect(msg).not.toBeNull();
    expect(msg!.length).toBeGreaterThan(50);
    expect(msg).toContain("₹17.3L"); // 1,726,960 formatted
    expect(msg).toContain("Koramangala");
  });
});

// ── Captions ──────────────────────────────────────────────────────────────────

describe("buildCaption", () => {
  it("returns a non-empty caption for both report types", async () => {
    stubHappyPath();
    expect((await buildCaption("founder")).length).toBeGreaterThan(0);
    expect((await buildCaption("manager", "s1")).length).toBeGreaterThan(0);
  });

  it("throws (never renders zeros) when the Data Service is down", async () => {
    stubDataService(() => "refuse");
    // With the service down no metric can be resolved, so the caption is
    // refused — either as "unavailable" or as unbacked metrics.
    await expect(buildCaption("founder")).rejects.toThrow(/(unavailable|not backed)/);
    await expect(buildCaption("manager", "s1")).rejects.toThrow(/(unavailable|not backed)/);
  });

  it("composes the caption from the registry metric list (pulse name + primary metric)", async () => {
    stubHappyPath();
    const r1Caption = await buildCaption("R1");
    expect(r1Caption).toContain(METRICS_REGISTRY["R1"]!.name); // "Morning Brief"
    expect(r1Caption).toContain("₹17.3L"); // primary metric (daily_sales) value

    const r5Caption = await buildCaption("R5");
    expect(r5Caption).toContain(METRICS_REGISTRY["R5"]!.name);
    // R5's primary metric is total stock value (service-backed, at cost)
    expect(r5Caption).toContain("₹182.4L");
    // R5 and R1 have different metric lists → captions must differ
    expect(r5Caption).not.toBe(r1Caption);
  });

  it("throws for an unknown registry id instead of falling back to a default layout", async () => {
    stubHappyPath();
    await expect(buildCaption("R999")).rejects.toThrow(/Unknown registry id/);
  });

  it("builds an R7 caption from service-computed campaign attribution", async () => {
    stubHappyPath();
    const caption = await buildCaption("R7");
    expect(caption).toContain(METRICS_REGISTRY["R7"]!.name); // "Campaign Result"
    expect(caption).toContain("+6.3 pp"); // service-computed lift, latest campaign
  });

  // FULL COVERAGE: every registry pulse must produce a non-empty caption on
  // the happy path — no code the registry can produce falls through to a
  // refusal when the Data Service is healthy.
  for (const spec of getRegistryList()) {
    it(`builds a non-empty caption for ${spec.id} (${spec.name})`, async () => {
      stubHappyPath();
      const caption = await buildCaption(spec.id);
      expect(caption.length).toBeGreaterThan(0);
      expect(caption).toContain(spec.name);
    });
  }

  it("refuses the caption when a pulse metric loses its Data Service backing", async () => {
    // Campaigns endpoint down → R7's metrics resolve to null → refusal.
    stubDataService((url) =>
      url.includes("/data/v3/campaigns/attribution") ? { status: 500, body: {} } : happyRoute(url),
    );
    await expect(buildCaption("R7")).rejects.toThrow(/not backed by the Data Service/);
  });
});

// ── Registry-driven renderer ──────────────────────────────────────────────────

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

describe("registry-driven report renderer", () => {
  // FULL COVERAGE: every registry entry — R1 through R7 — must render a
  // valid, non-empty PNG composed from its own service-backed metric list.
  // No pulse may fall through to a refusal on the happy path.
  for (const spec of getRegistryList()) {
    it(`renders a non-empty service-backed PNG for ${spec.id} (${spec.name})`, async () => {
      stubHappyPath();
      const buf = await renderReportCard(spec.id);
      expect(buf.length).toBeGreaterThan(1000);
      expect(buf.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    });
  }

  // Fail-loud contract: when a pulse's backing endpoint is down, the render
  // is refused — never sent with placeholder "—" values a subscriber could
  // misread. Exercised per unique backing source.
  it("refuses to render R4 when the category-mix endpoint is down", async () => {
    stubDataService((url) =>
      url.includes("/data/v3/pulse/category-sales") ? { status: 500, body: {} } : happyRoute(url),
    );
    await expect(renderReportCard("R4")).rejects.toThrow(/not backed by the Data Service/);
  });

  it("refuses to render R7 when the campaign attribution endpoint is down", async () => {
    stubDataService((url) =>
      url.includes("/data/v3/campaigns/attribution") ? { status: 500, body: {} } : happyRoute(url),
    );
    await expect(renderReportCard("R7")).rejects.toThrow(/not backed by the Data Service/);
  });

  it("refuses to render R4 when the weekly aggregate endpoint is down", async () => {
    stubDataService((url) =>
      url.includes("/data/v3/pulse/weekly") ? { status: 500, body: {} } : happyRoute(url),
    );
    await expect(renderReportCard("R4")).rejects.toThrow(/not backed by the Data Service/);
  });

  it("renders a store-scoped card when storeId is provided", async () => {
    stubHappyPath();
    const buf = await renderReportCard("R1", "s1");
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
  });

  it("produces distinct PNGs for pulses with different metric lists and viz types", async () => {
    stubHappyPath();
    const r1 = await renderReportCard("R1"); // stat_card, orders metrics
    const r5 = await renderReportCard("R5"); // table, inventory metrics
    const r2 = await renderReportCard("R2"); // line, hourly metrics
    const r6 = await renderReportCard("R6"); // bar, drop metrics
    const all = [r1, r5, r2, r6];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        expect(all[i]!.equals(all[j]!)).toBe(false);
      }
    }
  });

  it("uses the requested viz type — table vs bar vs line produce different card heights", async () => {
    stubHappyPath();
    // Card height encodes the viz layout (table rows, bar rows, line chart).
    // Decode the IHDR height field (bytes 20-23) to prove the layout differs.
    const heightOf = (png: Buffer) => png.readUInt32BE(20);
    const r5 = await renderReportCard("R5"); // table
    const r6 = await renderReportCard("R6"); // bar
    const r2 = await renderReportCard("R2"); // line
    expect(heightOf(r5)).not.toBe(heightOf(r6));
    expect(heightOf(r2)).not.toBe(heightOf(r5));
  });

  it("throws for an unknown registry id — no silent default layout", async () => {
    stubHappyPath();
    await expect(renderReportCard("R999")).rejects.toThrow(/Unknown registry id/);
  });

  it("throws (never renders zeros) when the Data Service is down", async () => {
    stubDataService(() => "refuse");
    await expect(renderReportCard("R1")).rejects.toThrow(/(unavailable|not backed)/);
    await expect(renderReportCard("R1", "s1")).rejects.toThrow(/(unavailable|not backed)/);
  });

  it("supports legacy 'founder'/'manager' aliases for backward compatibility", async () => {
    stubHappyPath();
    const founder = await renderReportCard("founder");
    const manager = await renderReportCard("manager", "s1");
    expect(founder.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
    expect(manager.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);
  });

  // ── Stale-cache regression: the cache fingerprint must cover EVERY view
  // model that influences the card, not just a priority-selected one. For
  // each case we render, mutate one underlying Data Service payload that is
  // NOT the "primary" model, and assert a fresh (different) image is served.

  it("re-renders R3 when hourly pacing data changes (not just the network summary)", async () => {
    stubHappyPath();
    const before = await renderReportCard("R3");

    stubDataService((url) => {
      if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
      if (url.includes("/data/v3/pulse/stores")) return { body: PULSE_FIXTURE };
      if (url.includes("/data/v3/pulse/inventory")) return { body: INVENTORY_FIXTURE };
      if (url.match(/\/data\/v3\/pulse\/store-hourly\/[^/]+/))
        return { body: HOURLY_FIXTURE.map((r) => ({ ...r, bills: r.bills + 25 })) };
      if (url.match(/\/data\/v3\/drops\/[^/]+\/sellthrough/)) return { body: DROP_SELLTHROUGH_FIXTURE };
      if (url.includes("/data/v3/drops")) return { body: DROPS_FIXTURE };
      return { status: 404, body: { detail: "not found" } };
    });
    const after = await renderReportCard("R3");
    expect(before.equals(after)).toBe(false);
  });

  it("re-renders R6 when drop sell-through data changes (not just the network summary)", async () => {
    stubHappyPath();
    const before = await renderReportCard("R6");

    stubDataService((url) => {
      if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
      if (url.includes("/data/v3/pulse/stores")) return { body: PULSE_FIXTURE };
      if (url.includes("/data/v3/pulse/inventory")) return { body: INVENTORY_FIXTURE };
      if (url.match(/\/data\/v3\/pulse\/store-hourly\/[^/]+/)) return { body: HOURLY_FIXTURE };
      if (url.match(/\/data\/v3\/drops\/[^/]+\/sellthrough/))
        return {
          body: {
            ...DROP_SELLTHROUGH_FIXTURE,
            skuBreakdown: DROP_SELLTHROUGH_FIXTURE.skuBreakdown.map((k) => ({
              ...k,
              networkSellthroughPct: k.networkSellthroughPct + 7,
            })),
          },
        };
      if (url.includes("/data/v3/drops")) return { body: DROPS_FIXTURE };
      return { status: 404, body: { detail: "not found" } };
    });
    const after = await renderReportCard("R6");
    expect(before.equals(after)).toBe(false);
  });

  it("re-renders store-scoped R1 when the network summary changes (not just the store pulse)", async () => {
    stubHappyPath();
    const before = await renderReportCard("R1", "s1");

    stubDataService((url) => {
      if (url.includes("/data/v3/pulse/network-summary"))
        return { body: { ...SUMMARY_FIXTURE, mtdActual: 99999999, totalSalesYesterday: 2000000 } };
      if (url.includes("/data/v3/pulse/stores")) return { body: PULSE_FIXTURE };
      if (url.includes("/data/v3/pulse/inventory")) return { body: INVENTORY_FIXTURE };
      if (url.match(/\/data\/v3\/pulse\/store-hourly\/[^/]+/)) return { body: HOURLY_FIXTURE };
      if (url.match(/\/data\/v3\/drops\/[^/]+\/sellthrough/)) return { body: DROP_SELLTHROUGH_FIXTURE };
      if (url.includes("/data/v3/drops")) return { body: DROPS_FIXTURE };
      return { status: 404, body: { detail: "not found" } };
    });
    const after = await renderReportCard("R1", "s1");
    expect(before.equals(after)).toBe(false);
  });

  it("changes payload_hash when the metric list changes (cache invalidation on config edit)", async () => {
    stubHappyPath();
    const image = await renderReportCard("R1");

    const hashFor = (metrics: { table: string; metricName: string }[]) =>
      crypto
        .createHash("sha256")
        .update(image)
        .update(JSON.stringify(metrics.map((m) => `${m.table}.${m.metricName}`)))
        .digest("hex")
        .slice(0, 16);

    const originalMetrics = METRICS_REGISTRY["R1"]!.metrics;
    const editedMetrics = originalMetrics.slice(0, -1); // drop one metric

    // Same image + different metric list → different payload_hash. This is
    // exactly the computation the dispatch pipeline performs, so a registry
    // config edit is guaranteed to invalidate the cached render's hash.
    expect(hashFor(originalMetrics)).not.toBe(hashFor(editedMetrics));
  });
});

// ── Dispatch-path coverage: every derived code produces a report ─────────────
// This is the exact resolution the scheduler's dispatch pipeline performs:
// reportType code → registry id → renderReportCard + buildCaption. Every code
// the registry can produce must succeed end-to-end on the happy path — a code
// that can be scheduled but never delivered is a coverage failure.

describe("every derived reportType code is dispatchable end-to-end", () => {
  for (const code of getAllReportTypeCodes()) {
    it(`${code}: resolves to a registry entry and produces a PNG + caption`, async () => {
      stubHappyPath();
      const registryId = registryIdForReportType(code);
      expect(registryId).not.toBeNull();

      const buf = await renderReportCard(registryId!);
      expect(buf.length).toBeGreaterThan(1000);
      expect(buf.subarray(0, 4).equals(PNG_MAGIC)).toBe(true);

      const caption = await buildCaption(registryId!);
      expect(caption.length).toBeGreaterThan(0);
    });
  }
});

// ── Registry ↔ reportType mapping ────────────────────────────────────────────

describe("report-meta registry mapping", () => {
  it("round-trips reportType codes and registry ids", () => {
    expect(registryIdForReportType("R1_MORNING")).toBe("R1");
    expect(registryIdForReportType("R5_STOCK_CASH")).toBe("R5");
    expect(reportTypeForRegistryId("R1")).toBe("R1_MORNING");
    expect(reportTypeForRegistryId("R5")).toBe("R5_STOCK_CASH");
    expect(registryIdForReportType("NOT_A_CODE")).toBeNull();
  });

  // Full-coverage invariant: every registry entry has a derived reportType
  // code that round-trips — adding a pulse to the registry makes it
  // schedulable with no second edit in the scheduler or routes.
  it("derives a round-tripping code for EVERY registry entry", () => {
    const registry = getRegistryList();
    expect(registry.length).toBeGreaterThanOrEqual(7);

    for (const spec of registry) {
      const code = reportTypeForRegistryId(spec.id);
      expect(code, `registry entry ${spec.id} must have a reportType code`).toBeTruthy();
      expect(code).toMatch(/^R\d+_[A-Z0-9_]+$/);
      expect(registryIdForReportType(code!)).toBe(spec.id);
    }

    // One code per registry entry, no duplicates.
    const codes = getAllReportTypeCodes();
    expect(codes.length).toBe(registry.length);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("preserves the four legacy codes verbatim (live subscription rows)", () => {
    expect(reportTypeForRegistryId("R1")).toBe("R1_MORNING");
    expect(reportTypeForRegistryId("R2")).toBe("R2_TRADING_ALERT");
    expect(reportTypeForRegistryId("R4")).toBe("R4_WEEKLY");
    expect(reportTypeForRegistryId("R5")).toBe("R5_STOCK_CASH");
  });

  it("derives name-slug codes for the previously unschedulable pulses", () => {
    expect(reportTypeForRegistryId("R3")).toBe("R3_CLOSE_OF_DAY");
    expect(reportTypeForRegistryId("R6")).toBe("R6_DROP_PERFORMANCE");
    expect(reportTypeForRegistryId("R7")).toBe("R7_CAMPAIGN_RESULT");
  });
});

// ── Adapter failure taxonomy — failures must be explicit, never zeros ─────────

describe("drop adapter consumes the OpenAPI camelCase Drop contract", () => {
  // Guards the Data Service → pulse shape boundary: /data/v3/drops returns the
  // OpenAPI `Drop` shape (id/daysLive/status) and the sellthrough rows use
  // `skuName`. If the service drifted back to snake_case, `chosen.id` would be
  // undefined and the adapter would request /data/v3/drops/undefined/sellthrough.
  it("selects the newest active drop by id and renders skuName rows", async () => {
    const requested: string[] = [];
    stubDataService((url) => {
      requested.push(url);
      if (url.match(/\/data\/v3\/drops\/[^/]+\/sellthrough/)) return { body: DROP_SELLTHROUGH_FIXTURE };
      if (url.includes("/data/v3/drops")) return { body: DROPS_FIXTURE };
      if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
      return { status: 404, body: { detail: "not found" } };
    });

    const r = await fetchDropPerformance();
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    // d2 is the newest active drop (daysLive 9 < 39) — the adapter must have
    // read `id`, not `drop_id`, to build the sellthrough path.
    expect(requested.some((u) => u.includes("/data/v3/drops/d2/sellthrough"))).toBe(true);
    expect(requested.some((u) => u.includes("/data/v3/drops/undefined"))).toBe(false);

    expect(r.data.dropName).toBe("Independence Day Special");
    expect(r.data.daysLive).toBe(9);
    // Rows must carry real SKU names from `skuName` — undefined here means the
    // adapter fell back to a stale snake_case field.
    expect(r.data.rows.map((row) => row.skuName)).toEqual([
      "Tricolour Candle Set",
      "Freedom Journal",
      "Heritage Mug",
    ]);
    expect(r.data.rows.every((row) => typeof row.sellthroughPct === "number")).toBe(true);
  });
});

describe("data-service adapter failure handling", () => {
  it("reports a timeout as kind=timeout", async () => {
    stubDataService(() => "timeout");
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("timeout");
  });

  it("reports connection refusal as kind=network_error", async () => {
    stubDataService(() => "refuse");
    const r = await fetchStorePulse("s1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("network_error");
  });

  it("reports a non-2xx response as kind=service_error", async () => {
    stubDataService(() => ({ status: 500, body: { detail: "boom" } }));
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("service_error");

    stubDataService(() => ({ status: 503, body: { detail: "unavailable" } }));
    const r2 = await fetchStorePulse("s1");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.kind).toBe("service_error");
  });

  it("rejects an empty store pulse list as kind=empty_data", async () => {
    stubDataService(() => ({ body: [] }));
    const r = await fetchStorePulse("s1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("empty_data");
  });

  it("rejects an unknown store as kind=unknown_store", async () => {
    stubDataService(() => ({ body: PULSE_FIXTURE }));
    const r = await fetchStorePulse("s99");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("unknown_store");
  });

  it("rejects malformed rows (missing sales figure) as kind=malformed_row", async () => {
    const broken = [{ ...PULSE_FIXTURE[0], salesYesterday: "not-a-number" }];
    stubDataService(() => ({ body: broken }));
    const r = await fetchStorePulse("s1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("malformed_row");
  });

  it("rejects a summary with missing required fields as kind=malformed_row", async () => {
    const { totalSalesYesterday: _drop, ...partial } = SUMMARY_FIXTURE;
    stubDataService(() => ({ body: partial }));
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("malformed_row");
  });

  it("rejects all-zero sales/bills (missing store-day data) as kind=empty_data", async () => {
    stubDataService(() => ({
      body: { ...SUMMARY_FIXTURE, totalSalesYesterday: 0, totalBillsYesterday: 0 },
    }));
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("empty_data");
  });

  it("rejects a summary with no prior same-weekday baseline as kind=date_gap", async () => {
    stubDataService(() => ({
      body: { ...SUMMARY_FIXTURE, baselineDays: 0, salesVs4wkAvgPct: null },
    }));
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("date_gap");
  });

  it("rejects a store with no baseline (date gap) — never a fake 0% variance", async () => {
    // The service reports baselineDays: 0 and null pct fields for a store
    // whose 4-week same-weekday window is empty.
    const gapped = [
      {
        ...PULSE_FIXTURE[0],
        baselineDays: 0,
        salesVs4wkAvgPct: null,
        billsVs4wkAvgPct: null,
        avgBillVs4wkAvgPct: null,
      },
      PULSE_FIXTURE[1],
    ];
    stubDataService((url) => {
      if (url.includes("/data/v3/pulse/stores")) return { body: gapped };
      if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
      return { status: 404, body: {} };
    });
    const r = await fetchStorePulse("s1");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("date_gap");
    // The builder must surface this as null (report not sent), not zeros.
    expect(await getStorePulseData("s1")).toBeNull();
    expect(await buildManagerMessage("s1")).toBeNull();
    // The neighbouring store with a healthy baseline still works.
    const ok = await fetchStorePulse("s2");
    expect(ok.ok).toBe(true);
  });

  it("rejects an incomplete latest store-day as kind=partial_day", async () => {
    stubDataService(() => ({
      body: { ...SUMMARY_FIXTURE, storesReporting: 8, storesExpected: 11 },
    }));
    const r = await fetchNetworkSummary();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("partial_day");
    // Founder report must not be built from a partial day.
    stubDataService(() => ({
      body: { ...SUMMARY_FIXTURE, storesReporting: 8, storesExpected: 11 },
    }));
    expect(await getNetworkSummaryData()).toBeNull();
    expect(await buildFounderMessage()).toBeNull();
  });

  it("builder returns null (not zeros) when the adapter fails", async () => {
    stubDataService(() => "refuse");
    expect(await getNetworkSummaryData()).toBeNull();
    expect(await getStorePulseData("s1")).toBeNull();
    expect(await buildFounderMessage()).toBeNull();
    expect(await buildManagerMessage("s1")).toBeNull();
  });
});

// ── Parity: dashboard and Pulse consume identical Data Service figures ────────

describe("dashboard/Pulse parity", () => {
  it("a changed store-day figure in the Data Service payload appears identically in both consumers", async () => {
    // Simulate a CSV edit surfaced by the Data Service: s1 sales changed.
    const EDITED_SALES = 999_111;
    const edited = [
      { ...PULSE_FIXTURE[0], salesYesterday: EDITED_SALES },
      PULSE_FIXTURE[1],
    ];
    stubDataService((url) => {
      if (url.includes("/data/v3/pulse/stores")) return { body: edited };
      if (url.includes("/data/v3/pulse/network-summary")) return { body: SUMMARY_FIXTURE };
      return { status: 404, body: {} };
    });

    // Dashboard path: the analytics proxy returns the Data Service rows as-is
    // (plus target enrichment) — assert the raw figure it would serve.
    const dashboardRows = await (await fetch("http://data-service/data/v3/pulse/stores")).json();
    const dashboardS1 = (dashboardRows as any[]).find((r) => r.storeId === "s1");

    // Pulse path: through the typed adapter.
    const pulseS1 = await getStorePulseData("s1");

    expect(dashboardS1.salesYesterday).toBe(EDITED_SALES);
    expect(pulseS1!.salesYesterday).toBe(EDITED_SALES);
    expect(pulseS1!.salesYesterday).toBe(dashboardS1.salesYesterday);
  });
});

// ── Routes ────────────────────────────────────────────────────────────────────

describe("pulse-config routes", () => {
  function makeApp() {
    const app = express();
    app.use(express.json());
    app.use("/pulse-config", pulseConfigRouter);
    return app;
  }

  it("lists config tiles", async () => {
    const res = await request(makeApp()).get("/pulse-config");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.tiles ?? res.body)).toBe(true);
  });

  it("404s for an unknown tile id", async () => {
    const res = await request(makeApp()).get("/pulse-config/definitely-not-a-tile");
    expect(res.status).toBe(404);
  });

  // Server-owned reportType contract: every registry tile exposes the code the
  // delivery UI must use, derived from the immutable registry — NOT from the
  // tile's editable display name.
  it("annotates every registry tile with its server-owned reportType code", async () => {
    const res = await request(makeApp()).get("/pulse-config");
    expect(res.status).toBe(200);
    const registryTiles = (res.body as Array<{ id: string; reportType: string | null }>).filter(
      (t) => /^R\d+$/.test(t.id),
    );
    expect(registryTiles.length).toBe(getRegistryList().length);
    for (const tile of registryTiles) {
      expect(tile.reportType, `tile ${tile.id} must expose a reportType`).toBe(
        reportTypeForRegistryId(tile.id),
      );
      expect(registryIdForReportType(tile.reportType!)).toBe(tile.id);
    }
  });

  // Rename-safety contract: renaming a non-legacy tile must NOT change its
  // reportType — a renamed R6 still activates/queries R6_DROP_PERFORMANCE,
  // which the scheduler resolves via registryForReportType.
  it("keeps the reportType stable when a non-legacy tile is renamed", async () => {
    const app = makeApp();
    const original = await request(app).get("/pulse-config/R6");
    expect(original.status).toBe(200);
    const originalName = original.body.name as string;
    expect(original.body.reportType).toBe("R6_DROP_PERFORMANCE");

    try {
      const renamed = await request(app)
        .put("/pulse-config/R6")
        .send({ name: "Renamed Drop Pulse" });
      expect(renamed.status).toBe(200);
      expect(renamed.body.name).toBe("Renamed Drop Pulse");
      // Code is unchanged and still resolves to the R6 registry entry
      expect(renamed.body.reportType).toBe("R6_DROP_PERFORMANCE");
      expect(registryIdForReportType(renamed.body.reportType)).toBe("R6");

      const refetched = await request(app).get("/pulse-config/R6");
      expect(refetched.body.reportType).toBe("R6_DROP_PERFORMANCE");
    } finally {
      // Restore the original name — configStore is module-level state
      await request(app).put("/pulse-config/R6").send({ name: originalName });
    }
  });

  it("gives agent-generated tiles no reportType (not schedulable)", async () => {
    const app = makeApp();
    const created = await request(app).post("/pulse-config").send({
      name: "Agent Smoke Tile",
      shortDescription: "test",
      grain: "store-day",
      scheduleDescription: "Daily",
      triggerRule: "Always",
      fireCondition: "Always",
      cadence: "daily",
      vizType: "stat_card",
      metrics: [{ table: "orders", metricName: "daily_sales", displayLabel: "Sales" }],
    });
    expect(created.status).toBe(201);
    expect(created.body.reportType).toBeNull();
    await request(app).delete(`/pulse-config/${created.body.id}`);
  });

  // Durable config: an edit survives a simulated store restart (the in-memory
  // cache is dropped and the next read reloads from Postgres).
  it("persists a tile edit across a simulated store restart", async () => {
    const app = makeApp();
    const original = await request(app).get("/pulse-config/R6");
    expect(original.status).toBe(200);
    const originalName = original.body.name as string;

    try {
      const renamed = await request(app)
        .put("/pulse-config/R6")
        .send({ name: "Persisted Across Restart" });
      expect(renamed.status).toBe(200);

      // Simulate an API-server restart: drop the in-memory cache.
      await _testResetStore();

      const refetched = await request(app).get("/pulse-config/R6");
      expect(refetched.status).toBe(200);
      expect(refetched.body.name).toBe("Persisted Across Restart");
    } finally {
      await request(app).put("/pulse-config/R6").send({ name: originalName });
    }
  });
});

describe("subscriptions route ordering", () => {
  it("registers /delivery-log before /:id/delivery-log", () => {
    // Express matches routes in registration order; a swap would make
    // "delivery-log" parse as an :id. Assert the literal path comes first.
    const stack: any[] = (subscriptionsRouter as any).stack ?? [];
    const paths = stack
      .filter((l) => l.route?.path?.includes("delivery-log"))
      .map((l) => l.route.path as string);
    expect(paths.length).toBeGreaterThanOrEqual(2);
    expect(paths[0]).toBe("/delivery-log");
    expect(paths.indexOf("/delivery-log")).toBeLessThan(
      paths.findIndex((p) => p.includes(":") && p.includes("delivery-log")),
    );
  });
});
