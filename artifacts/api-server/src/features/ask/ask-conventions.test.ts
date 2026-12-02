/**
 * Founder decisions of 4-Oct-2026 on conventions, follow-ups and the standard
 * category columns, unit by unit:
 *   1. Munim's conventions written into the base metric definitions, in one
 *      place (semantic-layer/conventions.ts);
 *   2. "How this was calculated" built in code (working-detail.ts);
 *   3. the one-line convention disclosure and the custom-formula definition
 *      finding (answer-conventions.ts);
 *   4. follow-ups labelled by the router and read by the planner (follow-up.ts,
 *      router-roles.ts, planner.ts);
 *   5. category_std by default in brand mode, never in legacy (metric-tool.ts);
 *   6. the LOW VOLUME line under a ranked list (metric-tool.ts).
 * The brand is read once at import, so brand-mode cases re-import the modules.
 */
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");

async function load(brandDir: string | null) {
  vi.resetModules();
  if (brandDir) process.env["MUNIM_BRAND_DIR"] = brandDir;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  return {
    schema: await import("./semantic-layer/schema.js"),
    conv: await import("./semantic-layer/conventions.js"),
    answer: await import("./answer-conventions.js"),
    tool: await import("./metric-tool.js"),
    working: await import("./working-detail.js"),
    roles: await import("./router-roles.js"),
    followUp: await import("./follow-up.js"),
    planner: await import("./planner.js"),
  };
}

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
});

describe("1. conventions live in the metric definitions (one rule set)", () => {
  it("legacy: day gaps are calendar days and customer facts are identified-only; nothing is said ex-GST", async () => {
    const { schema, conv } = await load(null);
    const m = schema.SEMANTIC_LAYER.tables["customer_facts"]!.metrics.find((x) => x.name === "median_days_to_second_order")!;
    expect(m.conventions).toEqual(["identified_only", "calendar_days"]);
    const aov = schema.SEMANTIC_LAYER.tables["order_facts"]!.metrics.find((x) => x.name === "avg_order_value")!;
    expect(aov.conventions ?? []).not.toContain("ex_gst");
    expect(conv.conventionLine(["ex_gst", "identified_only"], "Net sales were ₹1.2L")).toBeNull(); // legacy: no answer line
  });

  it("brand: sales and discounts are ex-GST, a split by first-order category is identified-only and merged", async () => {
    const { schema, conv } = await load(FIXTURE);
    const aov = schema.SEMANTIC_LAYER.tables["order_facts"]!.metrics.find((x) => x.name === "avg_order_value")!;
    expect(aov.conventions).toContain("ex_gst");
    const rr = schema.SEMANTIC_LAYER.tables["customer_facts"]!.metrics.find((x) => x.name === "repeat_rate")!;
    const ids = conv.callConventions({ table: "customer_facts", metric: "repeat_rate", dimension: ["first_order_category"] }, rr);
    expect(ids).toEqual(["identified_only", "merged_categories"]);
    expect(ids).not.toContain("ex_gst"); // a breakdown never makes a count a sales figure
    // a custom formula carries what its columns name
    expect(conv.callConventions({ table: "derived", derived: { query: { steps: [{ name: "a", from: "order_facts", select: ["discount_inr", "is_first_order"] }] } } })).toEqual(["ex_gst", "identified_only"]);
  });

  it("brand: the material ones become ONE short line, never repeated", async () => {
    const { conv } = await load(FIXTURE);
    expect(conv.conventionLine(["ex_gst", "calendar_days"], "GG100 cost ₹1,041.61 per repeat customer")).toBe("Convention: discounts and sales are ex-GST; day gaps are calendar days.");
    expect(conv.conventionLine(["ex_gst"], "GG100 cost ₹1,041.61 per repeat customer")).toBe("Convention: discounts and sales are ex-GST.");
    expect(conv.conventionLine(["ex_gst"], "GG100's discount (ex-GST) was ₹29,152")).toBeNull();
    // 4-Oct J2: calendar days are said in the answer line too (the fallback when no figure was rewritten inline)
    expect(conv.conventionLine(["calendar_days"], "median 12 days")).toBe("Convention: day gaps are calendar days.");
    expect(conv.conventionLine(["calendar_days"], "median 12 calendar days")).toBeNull();
    expect(conv.conventionLine(["identified_only", "merged_categories"], "x")).toMatch(/identified customers only.*; categories merge/);
  });
});

const ratioResult = {
  call: { table: "customer_facts", metric: "repeat_rate", dimension: ["first_order_category"] },
  status: "ok" as const,
  label: "Repeat Rate by first_order_category",
  ranked: true,
  ratioBasis: { numerator: "COUNT_DISTINCT(customer_id) where orders_count gte 2", denominator: "COUNT_DISTINCT(customer_id)", scale: 100 },
  series: [
    { first_order_category: "Kits", value: 5, numerator: 10, denominator: 200 },
    { first_order_category: "Cards", value: 2, numerator: 1, denominator: 50 },
  ],
};

describe("2. How this was calculated — built in code", () => {
  it("a registered rate: measure from the spec, its base, the conventions, filters and window", async () => {
    const { working } = await load(FIXTURE);
    const [e] = working.buildWorkingDetail([ratioResult as never]);
    expect(e!.calculation!.measure).toContain("÷");
    expect(e!.calculation!.base).toContain("COUNT_DISTINCT(customer_id)");
    expect(e!.calculation!.conventionLabels).toEqual(["identified customers only", "merged categories"]);
    expect(e!.calculation!.filters).toContain("grouped by first_order_category");
  });

  it("a custom formula: its own name and definition, never 'no dictionary definition'", async () => {
    const { working } = await load(null);
    const call = { table: "derived", derived: { name: "first product repeat", definition: "repeat rate by first-order product", query: { steps: [{ name: "a", from: "sales_line" }] } } };
    const [e] = working.buildWorkingDetail([{ call, status: "ok", label: "x", series: [{ p: "a", v: 1 }] } as never]);
    expect(e!.metric).toBe("first product repeat");
    expect(e!.definition).toContain("Custom formula, not a verified metric: repeat rate by first-order product");
    expect(e!.calculation!.measure).toContain("steps: a from sales_line");
  });
});

describe("3. a custom formula's answer must state its definition", () => {
  const used = [{ status: "ok" as const, call: { table: "derived", derived: { name: "cost per repeat customer", definition: "discount given on all the code's orders divided by the first-order customers it brought who came back", query: { steps: [] } } } }];

  it("missing → a validator finding and, failing that, a code line at finalize", async () => {
    const { answer } = await load(null);
    const a = "DIY100 is the costliest code.";
    expect(answer.customDefinitionFindings(a, used as never)[0]).toMatch(/^\[definition\]/);
    expect(answer.customDefinitionLine(a, used as never)).toMatch(/^Definition: "cost per repeat customer" = discount given/);
  });

  it("stated → nothing", async () => {
    const { answer } = await load(null);
    const a = 'Cost per repeat customer (a custom formula) is defined as the discount given on all orders with the code ÷ repeat customers it brought.';
    expect(answer.customDefinitionFindings(a, used as never)).toEqual([]);
    expect(answer.customDefinitionLine(a, used as never)).toBeNull();
  });
});

describe("4. follow-ups: the router labels the kind, the planner reads the previous spec", () => {
  const prevCalls = [{ table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { lastNDays: 7 } }];
  const base = { fit: "exact", candidates: ["v4_trading_day.net_sales"], window: "last week", windowStated: true, grain: "day", measure: "net sales", driver: "none", difficulty: "standard" };

  it("a follow-up kind needs a previous answer; a filter is never a trivial edit", async () => {
    const { roles } = await load(null);
    expect(roles.parseRolesReading({ ...base, followUp: "check" })!.followUp).toBeUndefined();
    expect(roles.parseRolesReading({ ...base, followUp: "check" }, { previousCalls: prevCalls as never })!.followUp).toBe("check");
    expect(roles.parseRolesReading({ ...base, followUp: "trivial_edit" }, { previousCalls: prevCalls as never })!.followUp).toBe("modify");
    const derivedPrev = [{ table: "derived", derived: { name: "x", definition: "d", query: { steps: [{ name: "s", from: "sales_line" }] } } }];
    const r = roles.parseRolesReading({ ...base, followUp: "modify", edit: { addFilters: [{ column: "utm_source", op: "eq", value: "ig" }], limit: 20 } }, { previousCalls: derivedPrev as never })!;
    expect(r.edit).toEqual({ limit: 20 }); // the filter is dropped from the fast path
    expect(r.followUp).toBe("trivial_edit");
    expect(roles.ROLES_ROUTER_SECTION).toContain('"check" = it doubts a figure');
    expect(roles.rolesSchemaProperties()["followUp"]).toMatchObject({ enum: ["none", "trivial_edit", "modify", "check", "recompose"] });
  });

  it("the FOLLOW-UP block carries the previous question, the spec and the result; the PLANNER block the decision and checks", async () => {
    const { followUp, planner } = await load(null);
    const prev = { question: "net sales last week", lastMetricCalls: prevCalls, chartData: [{ label: "2026-09-29", value: 40000 }, { label: "2026-09-30", value: 12000 }], chartType: "bar" };
    const block = followUp.followUpBlock(prev as never, "check");
    expect(block).toContain('Previous question: "net sales last week"');
    expect(block).toContain("v4_trading_day.net_sales by date over {\"lastNDays\":7}");
    expect(block).toContain("2026-09-30=12000");
    expect(block).toContain('"followUpAction"');
    const ctx = planner.plannerContextBlock({ intent: "question", tables: [], metrics: [], metricCalls: [], invalidRefs: [], closestMetrics: [], subQuestions: [], matchedRegistryId: null, matchReason: "", contract: [], followUp: { kind: "check", action: "check", checks: ["DATA CHECK: x"] } });
    expect(ctx).toContain("FOLLOW-UP of the previous answer: check → the planner chose to check");
    expect(ctx).toContain("DATA CHECK: x");
  });
});

describe("5. the standard category by default", () => {
  it("brand: a breakdown by category reads category_std, on the catalogue and through the join", async () => {
    const { tool, schema } = await load(FIXTURE);
    expect(schema.SEMANTIC_LAYER.tables["products"]!.dimensions).toEqual(expect.arrayContaining(["category_std", "sku_family"]));
    const onCatalogue = tool.preferStandardCategory({ table: "products", rawSpec: { table: "dim_sku", aggregation: "COUNT_DISTINCT", column: "sku_id", preAggregate: { groupBy: ["category"] } }, dimension: ["category"] } as never);
    expect(onCatalogue.dimension).toEqual(["category_std"]);
    expect(onCatalogue.rawSpec!.preAggregate!.groupBy).toEqual(["category_std"]);
    const viaJoin = tool.preferStandardCategory({ table: "sales_line", metric: "net_sales", dimension: ["category"], filters: [{ column: "category", op: "eq", value: "Kits" }] } as never);
    expect(viaJoin.dimension).toEqual(["category_std"]);
    expect(viaJoin.filters![0]!.column).toBe("category_std");
  });

  it("a rawSpec with no table, or no groupBy, does not throw (24-Nov-2026 prod TypeError)", async () => {
    const { tool, schema } = await load(FIXTURE);
    expect(schema.rawTableName(undefined)).toBeNull();
    const noTable = tool.preferStandardCategory({ table: "sales_line", metric: "net_sales", rawSpec: { aggregation: "SUM", column: "net_sales" }, dimension: ["category"] } as never);
    expect(noTable.dimension).toEqual(["category_std"]);
    const noGroupBy = tool.preferStandardCategory({ table: "products", rawSpec: { table: "dim_sku", aggregation: "COUNT", column: "sku_id", preAggregate: {} }, dimension: ["category"] } as never);
    expect(noGroupBy.dimension).toEqual(["category_std"]);
  });

  it("legacy: nothing changes (no category_std in the layer)", async () => {
    const { tool, schema } = await load(null);
    expect(schema.SEMANTIC_LAYER.tables["products"]!.dimensions).not.toContain("category_std");
    const call = { table: "products", metric: "x", dimension: ["category"] };
    expect(tool.preferStandardCategory(call as never)).toBe(call);
  });
});

describe("6. ranking with low volume", () => {
  const rows = (vols: number[]) => vols.map((d, i) => ({ product: `p${i}`, value: 100 - i, numerator: Math.min(1, d), denominator: d }));

  it("most rows under 5 → highlight the top rows, say the rest are low volume", async () => {
    // one event per row: a pooled rate of 12 in 102 needs 17 per base, capped at the 5th-largest base (3) → 5
    const { tool } = await load(null);
    const r = { ...ratioResult, series: rows([40, 30, 12, 8, 3, 2, 2, 1, 1, 1, 1, 1]) };
    const line = tool.lowVolumeLine(r as never)!;
    expect(line).toContain("LOW VOLUME: 8 of 12 rows have under 5");
    expect(line).toContain("highlight only its top 5 rows");
  });

  it("a list with real volume, a short list or an unranked one → no line", async () => {
    const { tool } = await load(null);
    // batch-4: a rate's floor scales with its pooled rate (volumeFloor), so "real volume" is a rate that is
    // more than one event per row — here a third of each base
    const real = (vols: number[]) => vols.map((d, i) => ({ product: `p${i}`, value: 100 - i, numerator: Math.round(d / 3), denominator: d }));
    expect(tool.lowVolumeLine({ ...ratioResult, series: real([40, 30, 12, 8, 30, 20, 10, 9, 8, 7, 1, 1]) } as never)).toBeUndefined();
    expect(tool.lowVolumeLine({ ...ratioResult, series: rows([1, 1, 1]) } as never)).toBeUndefined();
    expect(tool.lowVolumeLine({ ...ratioResult, ranked: false, series: rows([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]) } as never)).toBeUndefined();
  });
});

// ── 4-Oct-2026 conventions round: answer shaping in code (J20, J17, J18, J2) ──

/** J20's ranked custom formula, as the executor returned it (cost per repeat customer, worst first). */
const j20 = {
  call: { table: "derived", derived: { name: "discount_per_repeat_customer", definition: "discount on the code's orders ÷ repeat customers it acquired", query: { steps: [{ name: "a", from: "order_facts", select: ["discount_code", "discount_inr"] }] } } },
  status: "ok" as const,
  label: "[CUSTOM FORMULA — not a verified metric] discount_per_repeat_customer",
  series: [
    { discount_code: "MUSKAAN100", total_discount_inr: 2298, acquired_customers_count: 1, repeat_customers_count: 1, cost_per_repeat_customer: 2298 },
    { discount_code: "GG100", total_discount_inr: 29165, acquired_customers_count: 324, repeat_customers_count: 28, cost_per_repeat_customer: 1041.6 },
    { discount_code: "DIY250", total_discount_inr: 1907, acquired_customers_count: 7, repeat_customers_count: 2, cost_per_repeat_customer: 953.5 },
    { discount_code: "Rakhi150", total_discount_inr: 1017, acquired_customers_count: 5, repeat_customers_count: 2, cost_per_repeat_customer: 508.5 },
    { discount_code: "GGIPV", total_discount_inr: 427, acquired_customers_count: 1, repeat_customers_count: 0, cost_per_repeat_customer: null },
  ],
};

describe("7. fix 1 — a low-volume row never leads (J20)", () => {
  it("rows under the minimum volume are marked in the ranked result the answer reads (ASK_ROLES)", async () => {
    process.env["ASK_ROLES"] = "on";
    try {
      const { tool } = await load(null);
      const lv = tool.lowVolumeRows(j20 as never)!;
      expect(lv.column).toBe("acquired_customers_count");
      expect([...lv.low]).toEqual([0, 4]);
      const block = tool.gatheredDataBlock([j20 as never])!;
      expect(block).toContain('LOW-VOLUME ROWS: 2 of 5 rows are marked "_lowVolume": true');
      expect(block).toMatch(/"discount_code":"MUSKAAN100".*"_lowVolume":true/);
      expect(block).not.toMatch(/"discount_code":"GG100".*"_lowVolume"/);
    } finally {
      delete process.env["ASK_ROLES"];
    }
  });

  it("flag off → the gathered block is unchanged", async () => {
    const { tool } = await load(null);
    expect(tool.gatheredDataBlock([j20 as never])).not.toContain("_lowVolume");
  });

  it("leading with MUSKAAN100 is a finding; the repair leads with GG100", async () => {
    const { answer } = await load(null);
    const a = "Among codes that produced repeat buyers, MUSKAAN100 cost the most at ₹2,298 per repeat customer, followed by GG100 at ₹1,042.";
    const [f] = answer.lowVolumeLeadFindings(a, [j20 as never]);
    expect(f).toMatch(/^\[low-volume lead\] the answer leads with MUSKAAN100, which rests on 1 acquired customers/);
    expect(f).toContain("Lead with GG100");
    expect(answer.lowVolumeLeadLine(a, [j20 as never])).toBe("GG100 leads among the rows with at least 5 acquired customers; MUSKAAN100 rests on 1 (low volume).");
  });

  it("leading with a qualifying row, or naming the low-volume one as such, passes", async () => {
    const { answer, tool } = await load(null);
    expect(answer.lowVolumeLeadFindings("GG100 costs the most at ₹1,042 per repeat customer (28 of 324); MUSKAAN100 is low volume.", [j20 as never])).toEqual([]);
    expect(answer.lowVolumeLeadFindings("MUSKAAN100 (low volume, 1 customer) is set aside; GG100 costs the most.", [j20 as never])).toEqual([]);
    expect(answer.lowVolumeLeadLine("GG100 costs the most.", [j20 as never])).toBeNull();
    // the volume IS the value (a "fewest orders" question) → never marked
    const counts = { call: { table: "order_facts", metric: "order_count", dimension: ["discount_code"] }, status: "ok", ranked: true, label: "x", series: [{ discount_code: "a", value: 1 }, { discount_code: "b", value: 9 }] };
    expect(tool.lowVolumeRows(counts as never)).toBeNull();
  });
});

describe("8. fix 2 — 'Counted as' when the question has more than one reading (J17, J18)", () => {
  const reading = { fit: "exact", candidates: [], window: "all history", windowStated: false, grain: "category", measure: "Repeat Rate (%)", driver: "none", difficulty: "standard" } as const;

  it("J18: a breakdown by first-order category → one category per customer, from the reading", async () => {
    const { answer } = await load(null);
    const line = answer.countedAsLine(reading as never, [ratioResult as never], "Hair Accessories 0% (0 of 48).");
    expect(line).toBe(
      "Counted as: Repeat Rate (%) per category — one category per customer — the category of their first order's largest line, so a first order with several categories counts once.",
    );
  });

  it("J17: new vs returning on v4_customer_day → the customer-day reading", async () => {
    const { answer } = await load(null);
    const call = { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"] };
    const line = answer.countedAsLine({ ...reading, grain: "month, customer type", measure: "net sales" } as never, [{ call, status: "ok" }] as never, "Returning sales grew ₹22.3K.");
    expect(line).toContain("Counted as: net sales per month, customer type — new vs returning by customer-day");
  });

  // batch-2 (founder, 5-Oct-2026; a11, a12): the router's own phrases are model text, garbled by
  // the brand wording pass or unchecked — the line is built from the code's readings only
  it("an open choice the router named is not added as model text", async () => {
    const { answer } = await load(null);
    const r = { ...reading, conventions: ["cost is total discount given on all orders with the code"] };
    const plain = [{ call: { table: "order_facts", metric: "order_count" }, status: "ok" }];
    expect(answer.countedAsLine(r as never, plain as never, "GG100 costs the most.")).toBeNull();
    expect(answer.countedAsLine(r as never, [ratioResult as never], "GG100 costs the most.")).not.toContain("cost is total discount");
  });

  it("one reading only, no reading, or already stated → no line", async () => {
    const { answer } = await load(null);
    const plain = [{ call: { table: "v4_trading_day", metric: "net_sales" }, status: "ok" }];
    expect(answer.countedAsLine(reading as never, plain as never, "Net sales ₹4.15L.")).toBeNull();
    expect(answer.countedAsLine(undefined, [ratioResult as never], "x")).toBeNull();
    expect(answer.countedAsLine(reading as never, [ratioResult as never], "Each customer counts once, by the category of their first order's largest line.")).toBeNull();
  });
});

describe("9. fix 3 — the groups shown reconcile, Uncategorised is kept (J2)", () => {
  const byCategory = (rows: [string, number][], over: Record<string, unknown> = {}) => ({
    call: { table: "customer_facts", metric: "customer_count", dimension: ["first_order_category"], filters: [{ column: "orders_count", op: "gte", value: 2 }] },
    status: "ok" as const,
    label: "Customers by first_order_category",
    series: rows.map(([c, n]) => ({ first_order_category: c, value: n })),
    ...over,
  });
  const rows: [string, number][] = [["DIY kit", 209], ["Jigsaw Puzzle", 41], ["Bottle", 26], ["Uncategorised", 19], ["Socks", 15], ["cushion", 9]];
  const table = [{ Category: "DIY kit", Repeaters: 209 }, { Category: "Jigsaw Puzzle", Repeaters: 41 }, { Category: "Bottle", Repeaters: 26 }, { Category: "Socks", Repeaters: 15 }];
  const Q = "How long does a typical customer take to place a second order, and how does that differ by the category of their first purchase?";

  it("Uncategorised dropped and no remainder → a finding, then a code line", async () => {
    const { answer } = await load(null);
    const a = "Median 12 days; DIY kit buyers return in 10 days, Socks in 51.";
    const [f] = answer.breakdownFindings(a, table, Q, [byCategory(rows) as never]);
    expect(f).toContain("[breakdown] first_order_category");
    expect(f).toContain("the Uncategorised group (19) is left out — keep it, as a row or named in the remainder");
    expect(f).toContain("the 4 groups shown add up to 291 of the 319 total");
    expect(answer.breakdownRemainderLine(a, table, Q, [byCategory(rows) as never])).toBe(
      "Not shown: 2 other first order category groups, with 28 of the 319 total, incl. Uncategorised (19).",
    );
  });

  it("a median's per-group count reconciles the same way", async () => {
    const { answer } = await load(null);
    const median = { call: { table: "customer_facts", metric: "median_days_to_second_order", dimension: ["first_order_category"] }, status: "ok", label: "Median days", series: rows.map(([c, n]) => ({ first_order_category: c, value: 10, count: n })) };
    expect(answer.breakdownFindings("x", table, Q, [median as never])[0]).toContain("add up to 291 of the 319 total");
  });

  it("a NULL key the grouping dropped counts as the Uncategorised group", async () => {
    const { answer } = await load(null);
    const r = byCategory(rows.filter(([c]) => c !== "Uncategorised"), { nullDropped: { rows: 19, value: 19, byDimension: { first_order_category: 19 } } });
    expect(answer.breakdownFindings("x", table, Q, [r as never])[0]).toContain("the Uncategorised group (19)");
  });

  it("a remainder row or clause, every group shown, or a top-N question → no remainder finding", async () => {
    const { answer } = await load(null);
    const all = rows.map(([c, n]) => ({ Category: c, Repeaters: n }));
    expect(answer.breakdownFindings("x", all, Q, [byCategory(rows) as never])).toEqual([]);
    expect(answer.breakdownFindings("x", [...table, { Category: "Uncategorised", Repeaters: 19 }, { Category: "Other (1)", Repeaters: 9 }], Q, [byCategory(rows) as never])).toEqual([]);
    expect(answer.breakdownFindings("Uncategorised holds 19; the other 2 categories hold the rest.", table, Q, [byCategory(rows) as never])).toEqual([]);
    // a ranking may show its top few — but never drop an Uncategorised group bigger than one it shows
    const [f] = answer.breakdownFindings("x", table, "Which first categories bring the most repeat buyers?", [byCategory(rows) as never]);
    expect(f).toContain("Uncategorised group (19)");
    expect(f).not.toContain("add up to");
  });

  it("a rate's breakdown (shares do not add) → no check", async () => {
    const { answer } = await load(null);
    const rate = { ...ratioResult, series: [...ratioResult.series, { first_order_category: "Pens", value: 1, numerator: 1, denominator: 90 }] };
    expect(answer.breakdownFindings("x", [{ c: "Kits" }, { c: "Cards" }], Q, [rate as never])).toEqual([]);
  });
});

describe("10. fix 4 — 'calendar days' in the answer line itself (J2)", () => {
  const gap = (value: number, series?: Record<string, unknown>[]) => ({
    call: { table: "customer_facts", metric: "median_days_to_second_order", ...(series ? { dimension: ["first_order_category"] } : {}) },
    status: "ok" as const,
    value,
    ...(series ? { series } : {}),
  });

  it("a day-gap figure reads 'N calendar days'; a window does not", async () => {
    const { answer } = await load(null);
    const g = [gap(12), gap(0, [{ first_order_category: "glass bottle", value: 6, count: 16 }, { first_order_category: "Bag Charm", value: 7.5, count: 18 }])];
    const a = "Over the last 30 days and all history, a typical customer takes a median of 12 days; glass bottle 6 days, Bag Charm 7.5 days.";
    expect(answer.calendarDaysInline(a, g as never)).toBe(
      "Over the last 30 days and all history, a typical customer takes a median of 12 calendar days; glass bottle 6 calendar days, Bag Charm 7.5 calendar days.",
    );
  });

  it("already said, or no day-gap call → unchanged", async () => {
    const { answer } = await load(null);
    expect(answer.calendarDaysInline("12 calendar days", [gap(12)] as never)).toBe("12 calendar days");
    expect(answer.calendarDaysInline("12 days", [{ call: { table: "v4_trading_day", metric: "net_sales" }, status: "ok", value: 12 }] as never)).toBe("12 days");
  });
});

// ── Round 2 (4-Oct-2026 Sonnet re-judge): rank order, dropped rows, superlatives, drivers ──

/** J20 as the executor returned it this round (worst first; 0 repeaters → no value). */
const j20r2 = {
  call: {
    table: "derived",
    derived: {
      name: "discount_cost_per_repeat_customer",
      definition: "discount on the code's orders ÷ repeat customers it acquired",
      query: { steps: [{ name: "code_metrics", from: "code_discounts", orderBy: ["-discount_per_repeat_customer", "-total_discount_inr"] }] },
    },
  },
  status: "ok" as const,
  label: "[CUSTOM FORMULA — not a verified metric] discount_cost_per_repeat_customer",
  series: [
    { discount_code: "MUSKAAN100", total_discount_inr: 2298, total_orders: 2, repeat_customers: 1, discount_per_repeat_customer: 2298 },
    { discount_code: "GG100", total_discount_inr: 29165.18, total_orders: 344, repeat_customers: 28, discount_per_repeat_customer: 1041.6136 },
    { discount_code: "DIY250", total_discount_inr: 1906.71, total_orders: 9, repeat_customers: 2, discount_per_repeat_customer: 953.355 },
    { discount_code: "Rakhi150", total_discount_inr: 1016.95, total_orders: 8, repeat_customers: 2, discount_per_repeat_customer: 508.475 },
    { discount_code: "DIY100", total_discount_inr: 7797.54, total_orders: 92, repeat_customers: 0, discount_per_repeat_customer: null },
    { discount_code: "GGInv30", total_discount_inr: 756.87, total_orders: 1, repeat_customers: 0, discount_per_repeat_customer: null },
    { discount_code: "BTS100", total_discount_inr: 599.06, total_orders: 7, repeat_customers: 0, discount_per_repeat_customer: null },
    { discount_code: "PILOTSTORE100", total_discount_inr: 536.7, total_orders: 6, repeat_customers: 0, discount_per_repeat_customer: null },
  ],
};
const j20Answer =
  "Codes with zero repeat customers rank worst, led by DIY100, which spent ₹7,797.54 without a single repeat buyer. " +
  "Among codes that produced repeat buyers, MUSKAAN100 was the highest cost at ₹2.3K (₹2,298.00) per repeat customer (low volume, 2 orders), while GG100 cost ₹1,041.61 per repeat customer.";
const j20Table = [
  { "Discount Code": "DIY100", "Cost per Repeat Customer": "Infinite (0 repeat)" },
  { "Discount Code": "MUSKAAN100 (Low Vol)", "Cost per Repeat Customer": "₹2,298.00" },
  { "Discount Code": "GG100", "Cost per Repeat Customer": "₹1,041.61" },
  { "Discount Code": "DIY250", "Cost per Repeat Customer": "₹953.36" },
  { "Discount Code": "Rakhi150", "Cost per Repeat Customer": "₹508.48" },
  { "Discount Code": "BTS100", "Cost per Repeat Customer": "Infinite (0 repeat)" },
];

describe("11. round 2 — a ranking is never headed by, nor crowns, a low-volume row (J20)", () => {
  it("the gathered block lists the qualifying rows first, the marked ones after (ASK_ROLES)", async () => {
    process.env["ASK_ROLES"] = "on";
    try {
      const { tool } = await load(null);
      const block = tool.gatheredDataBlock([j20r2 as never])!;
      expect(block.indexOf('"discount_code":"GG100"')).toBeLessThan(block.indexOf('"discount_code":"MUSKAAN100"'));
      expect(block.indexOf('"discount_code":"PILOTSTORE100"')).toBeLessThan(block.indexOf('"discount_code":"GGInv30"'));
      expect(block).toContain("listed AFTER the rows that qualify");
    } finally {
      delete process.env["ASK_ROLES"];
    }
  });

  it("a superlative on a low-volume row is a lead even with an aside; the repair names GG100", async () => {
    const { answer } = await load(null);
    const [f] = answer.lowVolumeLeadFindings(j20Answer, [j20r2 as never]);
    expect(f).toBe(
      "[low-volume lead] the answer calls MUSKAAN100 the highest, but it rests on 2 total orders — under the minimum volume of 5. " +
        "Name GG100 (1,041.61) as the highest among the rows that qualify, and MUSKAAN100 only as low volume (below the qualifying rows in the table).",
    );
    expect(answer.lowVolumeLeadLine(j20Answer, [j20r2 as never])).toBe(
      "Among the rows with at least 5 total orders, GG100 is the highest (1,041.61); MUSKAAN100 rests on 2 (low volume).",
    );
    expect(answer.lowVolumeLeadFindings("GG100 was the highest cost at ₹1,041.61; MUSKAAN100 (2 orders) is low volume.", [j20r2 as never])).toEqual([]);
  });

  it("the table: low-volume rows move below the last qualifying row; already last → unchanged", async () => {
    const { answer } = await load(null);
    const t = answer.lowVolumeLast(j20Table, [j20r2 as never])!;
    expect(t.map((r) => r["Discount Code"])).toEqual(["DIY100", "GG100", "DIY250", "Rakhi150", "BTS100", "MUSKAAN100 (Low Vol)"]);
    expect(answer.lowVolumeLast(t, [j20r2 as never])).toBeNull();
    // only an exact cell or the label plus a note shows a row ("Bag" is not shown by "Bag Charm")
    expect(answer.lowVolumeLast([{ c: "GG100" }, { c: "MUSKAAN100 Gift" }], [j20r2 as never])).toBeNull();
  });

  it("PILOTSTORE100 — level with DIY100 and BTS100 at no value — is a dropped row; the repair names it", async () => {
    const { answer } = await load(null);
    const [f] = answer.droppedRowFindings(j20Answer, j20Table, [j20r2 as never]);
    expect(f).toContain("[dropped row] PILOTSTORE100 (discount per repeat customer: none; total orders: 6) ties with DIY100 in the ranking");
    expect(answer.droppedRowLine(j20Answer, j20Table, [j20r2 as never])).toBe(
      "Also in this ranking, not in the table: PILOTSTORE100 (discount per repeat customer: none; total orders: 6).",
    );
    // the low-volume GGInv30 may go; all three shown, or a remainder noted → nothing
    const full = [...j20Table, { "Discount Code": "PILOTSTORE100", "Cost per Repeat Customer": "Infinite (0 repeat)" }];
    expect(answer.droppedRowFindings(j20Answer, full, [j20r2 as never])).toEqual([]);
    expect(answer.droppedRowFindings(`${j20Answer} 2 other codes are not shown.`, j20Table, [j20r2 as never])).toEqual([]);
  });

  it("J18: a qualifying row inside the shown ranking is dropped; under the answer's own minimum it may go", async () => {
    const { answer } = await load(null);
    const rows: [string, number, number, number][] = [
      ["Bottle", 5.21, 25, 480], ["DIY kit", 5.18, 223, 4308], ["candle", 5.15, 5, 97], ["Bag Charm", 4.97, 17, 342],
      ["Kids Bottle", 4.55, 1, 22], ["Socks", 4.27, 15, 351], ["Keychain", 2.22, 4, 180], ["Hair Accessories", 1.96, 1, 51],
      ["slipper", 1.72, 1, 58], ["Accessories", 0, 0, 17], ["fur slipper", 0, 0, 35],
    ];
    const rate = { ...ratioResult, series: rows.map(([c, v, n, d]) => ({ first_order_category: c, value: v, numerator: n, denominator: d })) };
    const table = ["fur slipper", "Hair Accessories", "Keychain", "Socks", "Bag Charm", "DIY kit", "Bottle"].map((c) => ({ Category: c }));
    const a = "Among categories with at least 30 acquired customers, fur slipper (0 of 35), Hair Accessories (1 of 51) and Keychain (4 of 180) repeat least.";
    // (round 4 walks the ranking in the table's direction, lowest first, so slipper comes first)
    const f = answer.droppedRowFindings(a, table, [rate as never]).sort();
    expect(f).toHaveLength(2);
    expect(f[0]).toContain("[dropped row] candle (5.15; 5 of 97) ranks between DIY kit and Bag Charm");
    expect(f[1]).toContain("[dropped row] slipper (1.72; 1 of 58) ranks between Hair Accessories and fur slipper");
    // Kids Bottle (22) and Accessories (17) are under the stated 30: not flagged.
    expect(f.join(" ")).not.toMatch(/Kids Bottle|\bAccessories \(/);
    // a supporting result the table does not follow (shown out of its own order) is never checked
    const counts = {
      ...ratioResult,
      call: { table: "customer_facts", metric: "customer_count", dimension: ["first_order_category"] },
      ratioBasis: undefined,
      series: ([["DIY kit", 4308], ["Bottle", 480], ["Socks", 351], ["Bag Charm", 342], ["Keychain", 180], ["candle", 97], ["slipper", 58], ["Hair Accessories", 51], ["fur slipper", 35]] as [string, number][])
        .map(([c, v]) => ({ first_order_category: c, value: v })),
    };
    expect(answer.droppedRowFindings(a, table, [counts as never])).toEqual([]);
  });
});

describe("12. round 2 — a superlative agrees with the rows shown (J2)", () => {
  const median = {
    call: { table: "customer_facts", metric: "median_days_to_second_order", dimension: ["first_order_category"] },
    status: "ok" as const,
    ranked: true,
    label: "customer_facts.median_days_to_second_order by first_order_category",
    series: ([["Socks", 51, 15], ["Jigsaw Puzzle", 22, 34], ["Bottle", 18, 25], ["DIY kit", 10, 223], ["Deleted product", 7, 11], ["Bag Charm", 6, 17], ["glass bottle", 6, 16], ["Kitchenkit", 2, 1]] as [string, number, number][])
      .map(([c, v, n]) => ({ first_order_category: c, value: v, count: n })),
  };
  const counts = {
    call: { table: "customer_facts", metric: "customer_count", dimension: ["first_order_category"] },
    status: "ok" as const,
    label: "customer_facts.customer_count by first_order_category where orders_count gte 2",
    series: ([["DIY kit", 223], ["Jigsaw Puzzle", 34], ["Bottle", 25], ["Bag Charm", 17], ["glass bottle", 16], ["Socks", 15]] as [string, number][])
      .map(([c, v]) => ({ first_order_category: c, value: v })),
  };
  const table = ["DIY kit", "Jigsaw Puzzle", "Bottle", "Bag Charm", "glass bottle", "Socks", "Deleted product"].map((c) => ({ "First-Order Category": c }));
  const a = "A typical repeat customer takes 12 calendar days. By category, high-volume DIY kit buyers return fastest in a median of 10 days (223 repeat buyers), while Socks buyers take 51 days.";

  it("'DIY kit return fastest (10)' beside Bag Charm and glass bottle at 6 → a finding, then a correction", async () => {
    const { answer } = await load(null);
    const [f] = answer.superlativeFindings(a, table, [median, counts] as never);
    expect(f).toContain("[superlative]");
    expect(f).toContain("DIY kit (10) is not the fastest of the rows the answer shows: Bag Charm and glass bottle are at 6");
    expect(answer.superlativeLine(a, table, [median, counts] as never)).toBe(
      "Correction: of the rows shown, Bag Charm and glass bottle are the fastest (6), not DIY kit (10).",
    );
  });

  it("a true claim, a low-volume winner the sentence sets aside, or a claim tied to no figure → nothing", async () => {
    const { answer } = await load(null);
    expect(answer.superlativeFindings("Bag Charm buyers return fastest, in a median of 6 days.", table, [median, counts] as never)).toEqual([]);
    expect(answer.superlativeFindings("Socks buyers take the longest at 51 days.", table, [median, counts] as never)).toEqual([]);
    // Kitchenkit (2 days, 1 repeater) is low volume: it beats Bag Charm only when the sentence does not restrict to volume
    const withKk = [...table, { "First-Order Category": "Kitchenkit" }];
    expect(answer.superlativeFindings("Among categories with at least 10 repeaters, Bag Charm buyers return fastest at 6 days.", withKk, [median, counts] as never)).toEqual([]);
    expect(answer.superlativeFindings("Bag Charm buyers return fastest at 6 days.", withKk, [median, counts] as never)[0]).toContain("Kitchenkit is at 2");
    expect(answer.superlativeFindings("DIY kit is the biggest group of buyers.", table, [median, counts] as never)).toEqual([]);
  });
});

describe("13. round 2 — the drivers read the headline's population and grain (J17)", () => {
  const Q = "How did September sales compare with August? How much of the change came from new versus returning customers, and which products drove the returning part?";
  const sep = { start: "2026-09-01", end: "2026-09-30" };
  const aug = { start: "2026-08-01", end: "2026-08-31" };
  const driver = {
    table: "sales_line", metric: "line_net_sales", dimension: ["sku_id"], filters: [{ column: "is_first_order", op: "eq", value: 0 }], dateRange: sep,
    topKByChange: { compareOffsetDays: 31, direction: "absolute", k: 10 },
  };
  const j17 = [
    { table: "v4_trading_day", metric: "net_sales", dateRange: sep },
    { table: "v4_trading_day", metric: "net_sales", dateRange: aug },
    { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: sep },
    { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: aug },
    driver,
  ];

  it("customer-day split → order-level split; SKU drivers → products; Sep vs the WHOLE of August", async () => {
    const { alignDriverPopulation } = await import("./driver-population.js");
    const { calls, notes } = alignDriverPopulation(j17 as never, Q);
    expect(notes).toHaveLength(4);
    expect(calls[0]).toEqual(j17[0]);
    expect(calls[2]).toEqual({ table: "sales_line", metric: "line_net_sales", dimension: ["is_first_order"], dateRange: sep });
    expect(calls[3]).toEqual({ table: "sales_line", metric: "line_net_sales", dimension: ["is_first_order"], dateRange: aug });
    expect(calls[4]).toMatchObject({
      dimension: ["product_title"], filters: [{ column: "is_first_order", op: "eq", value: 0 }],
      topKByChange: { compareOffsetDays: 31, direction: "absolute", k: 10, compareWindow: aug },
    });
  });

  it("a filtered split maps its value; no order-level driver, a SKU question, a part month → unchanged", async () => {
    const { alignDriverPopulation, previousWholeMonth } = await import("./driver-population.js");
    const filtered = { table: "v4_customer_day", metric: "identified_sales", filters: [{ column: "customer_type", op: "eq", value: "repeat" }], dateRange: sep };
    expect(alignDriverPopulation([filtered, driver] as never, Q).calls[0]).toEqual({
      table: "sales_line", metric: "line_net_sales", filters: [{ column: "is_first_order", op: "eq", value: 0 }], dateRange: sep,
    });
    const noOrderLevel = [j17[2], { ...driver, filters: undefined }];
    expect(alignDriverPopulation(noOrderLevel as never, "Which SKUs drove it?").notes).toEqual([
      "driver compared with the whole previous month 2026-08-01 → 2026-08-31 (a 31-day shift gave 2026-08-01 → 2026-08-30)",
    ]);
    expect(alignDriverPopulation([{ ...driver, dateRange: { start: "2026-09-01", end: "2026-09-20" } }] as never, "which SKUs grew").notes).toEqual([]);
    expect(previousWholeMonth({ start: "2026-03-01", end: "2026-03-31" } as never)).toEqual({ start: "2026-02-01", end: "2026-02-28" });
    expect(previousWholeMonth({ start: "2026-01-01", end: "2026-01-31" } as never)).toEqual({ start: "2025-12-01", end: "2025-12-31" });
    expect(previousWholeMonth({ lastNDays: 30 } as never)).toBeNull();
  });

  it("the rewritten calls resolve: is_first_order and product_title join onto sales_line; compareWindow passes the grammar", async () => {
    const { tool } = await load(FIXTURE);
    for (const d of ["is_first_order", "product_title"]) {
      const { joinSupplied } = tool.findJoinForCall({ table: "sales_line", metric: "line_net_sales", dimension: [d] } as never);
      expect(joinSupplied.has(d)).toBe(true);
      expect("error" in (tool.resolveSpec({ table: "sales_line", metric: "line_net_sales", dimension: [d] } as never, joinSupplied) as object)).toBe(false);
    }
    const ok = tool.normalizeTopKByChange({ compareOffsetDays: 31, k: 10, compareWindow: aug }, { dimension: ["product_title"], dateRange: sep } as never);
    expect(ok).toEqual({ topKByChange: { compareOffsetDays: 31, direction: "increase", k: 10, compareWindow: aug } });
    expect(tool.normalizeTopKByChange({ compareOffsetDays: 31, k: 10, compareWindow: { start: "Aug", end: "2026-08-31" } }, { dimension: ["sku_id"], dateRange: sep } as never)).toEqual({
      error: "topKByChange.compareWindow must be {start, end} (ISO dates YYYY-MM-DD)",
    });
  });
});

// ── Round 3 (4-Oct-2026 fix2 re-judge): volume is the base, the lead measure is the reading, catch-alls named, drivers aligned ──

/** J20 as fix2's composer returned it: two per-repeat-customer readings, ordered by the first-order one. */
const j20fix2 = () => ({
  call: {
    table: "derived",
    derived: {
      name: "discount_cost_per_repeat_customer",
      definition: "first-order and total code discount ÷ repeat customers created",
      query: { steps: [{ name: "combined", from: "cust_code", orderBy: ["-first_order_discount_per_repeat_customer"] }] },
    },
  },
  status: "ok" as const,
  label: "[CUSTOM FORMULA — not a verified metric] discount_cost_per_repeat_customer",
  series: [
    ["GG100", 324, 28, 27470.33, 344, 29165.18, 981.0832, 1041.6136],
    ["August100", 114, 13, 9661.21, 123, 10423.93, 743.17, 801.8408],
    ["DIY250", 7, 2, 1482.98, 9, 1906.71, 741.49, 953.355],
    ["Rakhi150", 5, 2, 635.6, 8, 1016.95, 317.8, 508.475],
    ["MUSKAAN100", 1, 1, 299, 2, 2298, 299, 2298],
    ["BTS100", 7, 0, 599.06, 7, 599.06, null, null],
    ["DIY100", 79, 0, 6695.74, 92, 7797.54, null, null],
    ["PILOTSTORE100", 8, 0, 706.19, 8, 706.19, null, null],
  ].map(([code, acq, rep, fo, orders, tot, foPer, totPer]) => ({
    first_order_discount_code: code, customers_acquired: acq, repeat_customers: rep, first_order_discount_inr: fo, total_orders: orders,
    total_discount_inr: tot, discount_code: code, first_order_discount_per_repeat_customer: foPer, total_discount_per_repeat_customer: totPer,
  })),
});
const Q20 = "Which discount code costs us the most in discount per repeat customer it creates?";

describe("14. round 3 — volume is the base; the lead measure is the question's reading (J20)", () => {
  it("a custom formula's volume is its orders, never an outcome count: DIY100 (92 orders, 0 repeaters) qualifies", async () => {
    const { tool } = await load(null);
    const r = j20fix2();
    expect(tool.volumeOf(r as never)).toEqual({ column: "total_orders", what: "total orders" });
    const lv = tool.lowVolumeRows(r as never)!;
    expect([...lv.low].map((i) => r.series[i]!.discount_code)).toEqual(["MUSKAAN100"]);
    // noun-first base ("customers_acquired") when there are no orders; money never ("first_order_discount_inr")
    const noOrders = { ...r, series: r.series.map(({ total_orders: _o, ...rest }) => rest) };
    expect(tool.volumeOf(noOrders as never)?.column).toBe("customers_acquired");
  });

  it("ordered by a first-order measure the question never asked for → re-ordered by the unrestricted sibling", async () => {
    const { answer } = await load(null);
    const [r] = answer.readingOrder([j20fix2()], Q20);
    expect((r!.call.derived!.query as { steps: { orderBy: string[] }[] }).steps[0]!.orderBy).toEqual(["-total_discount_per_repeat_customer", "-first_order_discount_per_repeat_customer"]);
    expect(r!.series!.map((x) => x["discount_code"])).toEqual(["MUSKAAN100", "GG100", "DIY250", "August100", "Rakhi150", "BTS100", "DIY100", "PILOTSTORE100"]);
    expect(answer.rankColumn(r!)).toBe("total_discount_per_repeat_customer");
    // the question asks for the first-order reading → unchanged
    const asked = answer.readingOrder([j20fix2()], "Which code costs the most in first-order discount per repeat customer?");
    expect(asked[0]).toEqual(j20fix2());
  });

  it("the gathered block names the lead measure (ASK_ROLES)", async () => {
    process.env["ASK_ROLES"] = "on";
    try {
      const { tool, answer } = await load(null);
      const block = tool.gatheredDataBlock(answer.readingOrder([j20fix2()], Q20) as never)!;
      expect(block).toContain('LEAD MEASURE: "total_discount_per_repeat_customer" is the question\'s reading');
      expect(block).toContain('"first_order_discount_per_repeat_customer" is a partial reading');
      expect(block).toContain("under 5 total orders");
    } finally {
      delete process.env["ASK_ROLES"];
    }
  });

  it("the lead opened on the partial measure → finalize leads with the reading, each number under its own name", async () => {
    const { answer } = await load(null);
    const g = answer.readingOrder([j20fix2()], Q20);
    const a = "Among codes with meaningful volume, GG100 cost the most at ₹981.08 in first-order discount (₹1,041.61 total discount) per repeat buyer.";
    expect(answer.measureLeadLine(a, g as never)).toBe(
      "GG100: total discount per repeat customer ₹1,041.61 (total discount ₹29,165.18 ÷ 28 repeat customers); first order discount per repeat customer ₹981.08 is a partial reading.",
    );
    expect(answer.measureLeadLine("GG100 costs ₹1,041.61 per repeat customer (₹981.08 on first orders only).", g as never)).toBeNull();
  });
});

describe("15. round 3 — catch-all groups are named with their own figures (J2)", () => {
  const Q = "How long does a typical customer take to place a second order, and how does that differ by the category of their first purchase?";
  const median = {
    call: { table: "customer_facts", metric: "customer_facts.median_days_to_second_order", dimension: ["first_order_category"] },
    status: "ok" as const,
    label: "median days by first_order_category",
    series: ([["DIY kit", 10, 223], ["Jigsaw Puzzle", 22, 34], ["Socks", 51, 15], ["Deleted product", 7, 11], ["Uncategorised", 55.5, 8], ["mugs", 60, 5]] as [string, number, number][])
      .map(([c, v, n]) => ({ first_order_category: c, value: v, count: n })),
  };
  const table = ["DIY kit", "Jigsaw Puzzle", "Socks"].map((c) => ({ Category: c }));

  it("a remainder that names only Uncategorised still owes the qualifying Deleted product — both named, with their medians", async () => {
    const { answer } = await load(null);
    const a = "Median 12 calendar days; DIY kit 10, Jigsaw Puzzle 22, Socks 51. Not shown: 3 other groups, incl. Uncategorised (8).";
    expect(answer.breakdownRemainderLine(a, table, Q, [median as never])).toBe(
      "Not shown: 3 other first order category groups, with 24 of the 296 counted, incl. Deleted product (11; median days to second order 7) and Uncategorised (8; median days to second order 55.5).",
    );
    // both named → nothing owed
    expect(answer.breakdownRemainderLine(`${a} Deleted product: 7 days (11).`, table, Q, [median as never])).toBeNull();
  });

  it("a ranking question owes only a catch-all as big as a group it shows", async () => {
    const { answer } = await load(null);
    expect(answer.breakdownFindings("x", table, "Which categories return slowest?", [median as never])).toEqual([]);
  });
});

describe("16. round 3 — the headline split follows drivers planned as two monthly breakdowns (fix2 J17)", () => {
  const Q = "How did September sales compare with August? How much of the change came from new versus returning customers, and which products drove the returning part?";
  const sep = { start: "2026-09-01", end: "2026-09-30" };
  const aug = { start: "2026-08-01", end: "2026-08-31" };
  const byProduct = (dateRange: object) => ({ table: "sales_line", metric: "line_net_sales", dimension: ["product_title"], filters: [{ column: "is_first_order", op: "eq", value: 0 }], dateRange });
  const fix2 = [
    { table: "v4_trading_day", metric: "net_sales", dateRange: sep },
    { table: "v4_trading_day", metric: "net_sales", dateRange: aug },
    { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: sep },
    { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: aug },
    byProduct(sep),
    byProduct(aug),
  ];

  it("the Sep / Aug product breakdowns become one ranked-by-change call; the split moves to orders", async () => {
    const { alignDriverPopulation } = await import("./driver-population.js");
    const { calls, notes } = alignDriverPopulation(fix2 as never, Q);
    expect(notes[0]).toContain("merged into one call ranked by change");
    expect(calls).toHaveLength(5);
    expect(calls.slice(2, 4)).toEqual([
      { table: "sales_line", metric: "line_net_sales", dimension: ["is_first_order"], dateRange: sep },
      { table: "sales_line", metric: "line_net_sales", dimension: ["is_first_order"], dateRange: aug },
    ]);
    expect(calls[4]).toEqual({ ...byProduct(sep), topKByChange: { compareOffsetDays: 31, direction: "absolute", k: 10, compareWindow: aug } });
  });

  it("the order-level split is stated in the 'Counted as' line (founder, 4 Oct)", async () => {
    const { answer } = await load(null);
    const reading = { fit: "near", candidates: [], window: "Sep vs Aug", windowStated: true, grain: "month", measure: "net sales", driver: "change", difficulty: "hard" } as const;
    const split = { call: { table: "sales_line", metric: "line_net_sales", dimension: ["is_first_order"], dateRange: sep }, status: "ok" as const };
    expect(answer.countedAsLine(reading as never, [split as never], "Sales fell 1.7%.")).toBe(
      "Counted as: net sales per month — new vs returning by order — a customer's first order is new, every later order is returning (identified customers).",
    );
    expect(answer.countedAsLine(reading as never, [split as never], "Sales fell 1.7%; new vs returning is order-level.")).toBeNull();
  });

  it("no driver question, or a call that reads another's rows → no merge", async () => {
    const { alignDriverPopulation } = await import("./driver-population.js");
    expect(alignDriverPopulation([byProduct(sep), byProduct(aug)] as never, "What were product sales in September and August?").calls).toHaveLength(2);
    const dependent = [byProduct(sep), byProduct(aug), { table: "dim_sku", metric: "x", filters: [{ column: "product_title", op: "in", valueFrom: { call: 0, column: "product_title" } }] }];
    expect(alignDriverPopulation(dependent as never, Q).calls).toHaveLength(3);
  });
});
