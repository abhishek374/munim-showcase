/**
 * Capability honesty (capability-honesty.ts), against the PilotStore Shopify
 * capabilities fixture: the self-description, the prompt's data-access line,
 * the closing-action filter, the "network" wording, the dictionary / lineage
 * gates and the unblocker codes. Pure — no database, no LLM.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseCapabilities } from "../../lib/capabilities.js";
import { plainUnblocker } from "../../lib/unblocker-words.js";
import {
  applyCapabilityHonesty,
  availableDictionaryEntries,
  COST_COVERAGE_RELIABLE,
  availableLineage,
  costsReliable,
  capabilitySentence,
  dataAccessLine,
  describeCapabilities,
  filterUnsupportedFollowUps,
  groundedClose,
  neutralizeNetworkWording,
  snapshotHeadings,
  stripUnsupportedActions,
  tableListed,
} from "./capability-honesty.js";
import type { AskResult } from "./ask-service.js";

const RAW = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8"),
) as Record<string, unknown>;
const PILOTSTORE = parseCapabilities(RAW);
/** A multi-store brand with everything: nothing is stripped or reworded. */
const FULL = parseCapabilities({
  ...RAW,
  cost_coverage: 0.98,
  flags: { stock_reliable: true, has_physical_stores: true, has_sessions: true, has_customer_ids: true, has_forecast: true, has_targets: true },
  metrics: { ...(RAW["metrics"] as object), "meta_ads.meta_spend": { status: "yes" } },
});

describe("describeCapabilities / capabilitySentence", () => {
  it("lists only what PilotStore's capabilities support", () => {
    const view = describeCapabilities(PILOTSTORE)!;
    expect(view.can).toEqual([
      "orders and net sales",
      "products and categories",
      "customers (new and repeat)",
      "discounts",
      "returns",
      "the sales forecast",
    ]);
    expect(view.cannot.join(" | ")).toMatch(/stock levels/);
    expect(view.cannot.join(" | ")).toMatch(/website sessions/);
    expect(view.cannot.join(" | ")).toMatch(/unit costs cover only about 40% of sales/);
    expect(view.cannot.join(" | ")).toMatch(/physical store sales/);
  });

  it("never claims stock, sessions, costs or stores for PilotStore", () => {
    const s = capabilitySentence(PILOTSTORE, "web")!;
    const claimed = s.split(" I can't see ")[0]!;
    expect(claimed).toBe(
      "I have pilotstore's online store data: orders and net sales, products and categories, customers (new and repeat), discounts, returns and the sales forecast.",
    );
    expect(claimed).not.toMatch(/stock|inventory|session|margin|cost|physical|network/i);
  });

  it("is null in legacy mode", () => {
    expect(capabilitySentence(null, "web")).toBeNull();
    expect(dataAccessLine(null)).toBeNull();
  });
});

describe("dataAccessLine (answer prompt)", () => {
  it("drops the old web-sessions / inventory claim and names the one online store", () => {
    const line = dataAccessLine(PILOTSTORE)!;
    expect(line).toMatch(/^You have access to the business's orders and net sales/);
    expect(line).toMatch(/You do NOT have stock levels/);
    expect(line.split("You do NOT have")[0]).not.toMatch(/session|inventory|stock/);
    expect(line).toMatch(/never "network" or "stores"/);
  });

  it("a brand with physical stores gets no network instruction", () => {
    expect(dataAccessLine(FULL)).not.toMatch(/network/);
  });
});

describe("stripUnsupportedActions — the closing action", () => {
  const FOUNDER_ANSWER =
    "Over the last 7 days, DIY kits led net sales at ₹1.2L, followed by Candles at ₹80K. Review stock levels for top-selling DIY kit SKUs this week to ensure high-demand items remain in stock.";

  it("removes the 4-Oct stock action for a brand without reliable stock", () => {
    const out = stripUnsupportedActions(FOUNDER_ANSWER, PILOTSTORE);
    expect(out.text).toBe("Over the last 7 days, DIY kits led net sales at ₹1.2L, followed by Candles at ₹80K.");
    expect(out.removed[0]).toMatch(/stock/);
  });

  it("removes session / conversion and margin actions too", () => {
    const text =
      "Net sales were ₹4.15L. Check the conversion rate on the DIY kit pages. Focus on high-margin candles this week. Feature DIY kits on the home page this week.";
    const out = stripUnsupportedActions(text, PILOTSTORE);
    expect(out.text).toBe("Net sales were ₹4.15L. Feature DIY kits on the home page this week.");
    expect(out.removed).toHaveLength(2);
  });

  it("keeps an honest gap statement and statements of fact", () => {
    const text = "Stock counts are not reliable for this brand, so days of cover cannot be computed. Net sales rose 12%.";
    expect(stripUnsupportedActions(text, PILOTSTORE).text).toBe(text);
  });

  it("changes nothing for a brand that has the data, or in legacy mode", () => {
    expect(stripUnsupportedActions(FOUNDER_ANSWER, FULL).text).toBe(FOUNDER_ANSWER);
    expect(stripUnsupportedActions(FOUNDER_ANSWER, null).text).toBe(FOUNDER_ANSWER);
  });

  it("drops follow-ups that ask for missing data", () => {
    const out = filterUnsupportedFollowUps(
      ["Which DIY kits are low on stock?", "What was the conversion rate last week?", "How did DIY kits do the week before?"],
      PILOTSTORE,
    );
    expect(out.followUps).toEqual(["How did DIY kits do the week before?"]);
  });
});

describe("neutralizeNetworkWording — one online store", () => {
  it("rewrites network / stores wording in prose", () => {
    expect(neutralizeNetworkWording("Network-level sales were ₹4.15L yesterday.", PILOTSTORE)).toBe("Net sales were ₹4.15L yesterday.");
    expect(neutralizeNetworkWording("EDP Perfume was the top SKU across the network with 3,996 units.", PILOTSTORE)).toBe(
      "EDP Perfume was the top SKU with 3,996 units.",
    );
    expect(neutralizeNetworkWording("Keep these top movers visible across all stores.", PILOTSTORE)).toBe("Keep these top movers visible.");
    expect(neutralizeNetworkWording("Network units fell 12%.", PILOTSTORE)).toBe("Total units fell 12%.");
  });

  it("leaves a multi-store brand and legacy mode alone", () => {
    const t = "Network sales were ₹1.2Cr across all stores.";
    expect(neutralizeNetworkWording(t, FULL)).toBe(t);
    expect(neutralizeNetworkWording(t, null)).toBe(t);
  });

  it("rewords the table header, total row, chart series and card", () => {
    const result = {
      answer: "Network sales were ₹4.15L.",
      followUps: [],
      tableData: [
        { Category: "DIY kits", "Network Net Sales": 120000 },
        { Category: "Network", "Network Net Sales": 415000 },
      ],
      chartData: [{ label: "Network", value: 415000 }],
      chartSeries: ["Network sales", "Baseline"],
      card: { title: "Network sales by category", headline: "Network sales ₹4.15L" },
    } as unknown as AskResult;
    applyCapabilityHonesty(result, PILOTSTORE);
    expect(result.answer).toBe("Net sales were ₹4.15L.");
    expect(result.tableData).toEqual([
      { Category: "DIY kits", "Net Sales": 120000 },
      { Category: "Total", "Net Sales": 415000 },
    ]);
    expect(result.chartData![0]!.label).toBe("Total");
    expect(result.chartSeries).toEqual(["Net sales", "Baseline"]);
    expect(result.card).toMatchObject({ title: "Net sales by category", headline: "Net sales ₹4.15L" });
  });

  it("the data snapshot heading says total, not network, and drops the store lines", () => {
    expect(snapshotHeadings(PILOTSTORE)).toMatchObject({ daily: "DAILY NET SALES (most recent last)", salesLabel: "Net sales", storeLines: false });
    expect(snapshotHeadings(PILOTSTORE).latest).not.toMatch(/network/i);
    expect(snapshotHeadings(null).latest).toBe("NETWORK — MOST RECENT DAY (v4 — the same numbers the Sales board shows; includes online)");
  });
});

describe("dictionary and lineage gates", () => {
  const isAvail = (key: string) => {
    const s = PILOTSTORE.metrics[key]?.status;
    return s === "yes" || s === "partial";
  };
  const node = (table: string, name: string) => ({ table, name, label: name });

  it("drops lineage nodes the brand cannot feed", () => {
    const out = availableLineage(
      {
        explainedBy: [node("v4_trading_day", "bills"), node("v4_inventory_snapshot", "stockout_rate"), node("fact_web_event", "sessions")],
        explains: [node("v4_inventory_current", "capital_in_stock"), node("v4_trading_day", "mtd_sales")],
      },
      isAvail,
    );
    expect(out.explainedBy.map((n) => n.name)).toEqual(["bills"]);
    expect(out.explains.map((n) => n.name)).toEqual(["mtd_sales"]);
  });

  it("drops dictionary entries the brand cannot feed", () => {
    const entries = [
      { metricTable: "v4_trading_day", metricName: "net_sales" },
      { metricTable: "fact_web_event", metricName: "website_conversion_rate" },
    ];
    expect(availableDictionaryEntries(entries, isAvail)).toEqual([entries[0]]);
  });

  it("drops a metric-less table capabilities.json marks absent", () => {
    const caps = parseCapabilities({ ...RAW, tables: { ...(RAW["tables"] as object), native_session_funnel_hourly: false } });
    expect(tableListed({ name: "native_session_funnel_hourly", metrics: [] }, 0, caps)).toBe(false);
    expect(tableListed({ name: "dim_sku", metrics: [] }, 0, caps)).toBe(true);
    expect(tableListed({ name: "x", realSource: "inventory_snapshot", metrics: [] }, 0, caps)).toBe(false);
    expect(tableListed({ name: "fact_web_event", metrics: [{}] }, 0, caps)).toBe(false);
    expect(tableListed({ name: "native_session_funnel_hourly", metrics: [] }, 0, null)).toBe(true);
  });
});

describe("unblocker codes become plain words", () => {
  it("maps the exporter's codes", () => {
    expect(plainUnblocker("[PIX]")).toBe("Needs a website event stream (web pixel)");
    expect(plainUnblocker("door counter [FOOT]")).toBe("Needs door-counter footfall");
    expect(plainUnblocker("[CRM] sends with holdouts")).toBe("Needs CRM campaign sends with holdouts");
    expect(plainUnblocker("[PIX][PG]")).toBe("Needs a website event stream (web pixel) and payment gateway data");
    expect(plainUnblocker("Needs door-counter footfall")).toBe("Needs door-counter footfall");
  });

  it("parseCapabilities applies it, so no refusal carries a code", () => {
    const caps = parseCapabilities({
      ...RAW,
      metrics: {
        "v4_input_metrics.footfall": { status: "no", unblocker: "door counter [FOOT]" },
        "fact_web_event.payment_failure_rate": { status: "no", unblocker: "[PIX][PG]" },
      },
    });
    expect(caps.metrics["v4_input_metrics.footfall"]!.unblocker).toBe("Needs door-counter footfall");
    expect(caps.metrics["fact_web_event.payment_failure_rate"]!.unblocker).not.toMatch(/\[/);
  });
});

// ── The real PilotStore export (rel5 brand folder, 4-Oct-2026) ─────────────────

/** C:/munim-brands-gg-rel5/t_pilot/capabilities.json, copied verbatim (cost_coverage 0.0). */
const REL5 = parseCapabilities(
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-rel5.fixture.json"), "utf8")),
);

describe("the real rel5 PilotStore capabilities.json", () => {
  it("reads cost_coverage as written: 0 → no unit costs are recorded, never 40%", () => {
    expect(REL5.cost_coverage).toBe(0);
    const s = capabilitySentence(REL5, "web")!;
    expect(s).toContain("product costs or margin (no unit costs are recorded)");
    expect(s).not.toMatch(/40%/);
    expect(s.split(" I can't see ")[0]).toBe(
      "I have pilotstore's online store data: orders and net sales, products and categories, customers (new and repeat), discounts, returns and the sales forecast.",
    );
    expect(s).toMatch(/I can't see stock levels .*website sessions or conversion.*physical store sales/);
  });

  it("the older repo fixture's 0.4 still reads as a share", () => {
    expect(capabilitySentence(PILOTSTORE, "web")).toContain("unit costs cover only about 40% of sales");
  });

  it("leaves no exporter code in any unblocker", () => {
    for (const [key, m] of Object.entries(REL5.metrics)) {
      if (m.unblocker) expect(`${key}: ${m.unblocker}`).not.toMatch(/\[[A-Z]{2,6}\]/);
    }
    expect(REL5.metrics["v4_input_metrics.footfall"]?.unblocker).toBe("Needs door-counter footfall");
  });
});

describe("a stripped close is replaced, never left empty", () => {
  const STOCK_CLOSE = "Review stock levels for top-selling DIY kit SKUs this week to ensure high-demand items remain in stock.";

  it("names the top entities from the answer's own rows", () => {
    const result = {
      answer: `DIY kits led net sales over the last 7 days at ₹1.2L, followed by Candles and Bags. ${STOCK_CLOSE}`,
      followUps: [],
      tableData: [
        { Category: "Candles", "Net Sales": 80000 },
        { Category: "DIY kits", "Net Sales": 120000 },
        { Category: "Bags", "Net Sales": 50000 },
        { Category: "Cards", "Net Sales": 20000 },
        { Category: "Total", "Net Sales": 270000 },
      ],
      chartData: null,
    } as unknown as AskResult;
    const notes = applyCapabilityHonesty(result, REL5);
    expect(result.answer).toBe(
      "DIY kits led net sales over the last 7 days at ₹1.2L, followed by Candles and Bags. This week, push DIY kits, Candles and Bags, the top three categories by net sales here.",
    );
    expect(notes.some((n) => /closing action replaced/.test(n))).toBe(true);
  });

  it("uses chart points when there is no table, when the chart's dimension is promotable", () => {
    const chart = { tableData: null, chartData: [{ label: "Candles", value: 2 }, { label: "DIY kits", value: 5 }], chartSeries: ["Net sales"] };
    expect(groundedClose({ ...chart, entityDimension: "category" } as never, REL5)).toBe(
      "This week, push DIY kits and Candles, the top two categories by net sales here.",
    );
    // the only dimension the executed calls grouped by
    expect(groundedClose({ ...chart, lastMetricCalls: [{ table: "order_lines", metric: "category_sales", dimension: ["category"] }] } as never, REL5)).toMatch(
      /^This week, push DIY kits and Candles/,
    );
    // a chart whose dimension is unknown is not pushed
    expect(groundedClose(chart as never, REL5)).toMatch(/^Next, ask: "How does this compare/);
  });

  it("falls back to a neutral next step for a single figure or a dated series", () => {
    const one = { answer: `Net sales were ₹4.15L. ${STOCK_CLOSE}`, followUps: [], tableData: null, chartData: null } as unknown as AskResult;
    applyCapabilityHonesty(one, REL5);
    // 5-Oct-2026: the old "Next, compare these figures …" boilerplate is now a question about this answer
    expect(one.answer).toBe('Net sales were ₹4.15L. Next, ask: "How does this compare with the same period last month?"');
    expect(
      groundedClose({ tableData: [{ Date: "2026-09-30", "Net Sales": 1 }, { Date: "2026-10-01", "Net Sales": 2 }], chartData: null } as never, REL5),
    ).toMatch(/^Next, ask: "How does this compare/);
    expect(
      groundedClose({ tableData: null, chartData: [{ label: "2026-09-30", value: 1 }, { label: "2026-10-01", value: 2 }] } as never, REL5),
    ).toMatch(/^Next, ask: "How does this compare/);
  });

  it("never names unavailable data in the replacement", () => {
    const close = groundedClose(
      { tableData: [{ Category: "Stock clearance", Units: 9 }, { Category: "Candles", Units: 5 }], chartData: null } as never,
      REL5,
    );
    expect(close).toMatch(/^Next, ask: "How does this compare/);
  });

  it("adds nothing when an available action survives", () => {
    const result = {
      answer: `Net sales were ₹4.15L. Feature DIY kits on the home page this week. ${STOCK_CLOSE}`,
      followUps: [],
      tableData: null,
      chartData: null,
    } as unknown as AskResult;
    applyCapabilityHonesty(result, REL5);
    expect(result.answer).toBe("Net sales were ₹4.15L. Feature DIY kits on the home page this week.");
  });
});

describe("COST_COVERAGE_RELIABLE", () => {
  it("is 0.95, the exporter's own 'needs 95%' gate", () => {
    expect(COST_COVERAGE_RELIABLE).toBe(0.95);
    expect(costsReliable(parseCapabilities({ ...RAW, cost_coverage: 0.95 }))).toBe(true);
    expect(costsReliable(parseCapabilities({ ...RAW, cost_coverage: 0.94 }))).toBe(false);
    expect(capabilitySentence(parseCapabilities({ ...RAW, cost_coverage: 0.92 }), "x")).toContain("unit costs cover only about 92% of sales");
  });
});
