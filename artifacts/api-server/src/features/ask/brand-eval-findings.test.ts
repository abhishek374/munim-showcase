/**
 * Failures the paid Shopify brand evaluation found (d2c `Claude outputs/
 * munim-brand-eval/report.md`, Munim `eval/ask-munim/runs/2026-10-02-brand-eval`),
 * fixed in brand mode only — legacy keeps its behaviour and its prompts
 * byte-identical (eval/ask-munim/checks/dump-prompts.mts --diff):
 *
 *   1. Gate side door: raw reads of the columns behind a gated metric
 *      (agg_trading_day.gross_profit_inr / cogs_inr, sales_category_day.cogs_inr)
 *      are refused with that metric's unblocker. The set is derived from the
 *      semantic layer and the gate, not listed.
 *   2. Customers: an overlapping distinct breakdown carries its true distinct
 *      total (881, not fresh 394 + repeat 583 = 977), the review flags the sum,
 *      and customers_came_back answers "how many of last month's customers came
 *      back", computable iff the brand has customer ids.
 *   3. A one-day breakdown carries each group's weekday baseline; "same day
 *      last week" says it is not the baseline.
 *   4. No "loyalty-linked" / "Greeting Card Attach Rate" in brand mode.
 *   5. The planner's metric list says what unblocks a NOT COMPUTABLE metric.
 *
 * The brand is read once at import (P1), so brand-mode cases re-import.
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// lib/db refuses to import without a URL; nothing here queries it.
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const FIXTURE = path.resolve(import.meta.dirname, "../../../test-fixtures/brand-shopify");
const CAPS_FIXTURE = path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json");
const COSTS = "Unit costs are entered for 71% of sales; needs 95%";

/**
 * The fixture brand. `costs: false` gates the cost metrics the way the
 * munim-demo export does (71% cost coverage); `customerIds` sets the flag.
 */
function brandDir({ costs = false, customerIds = true, cameBack }: { costs?: boolean; customerIds?: boolean; cameBack?: "yes" | "no" } = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "brand-eval-"));
  for (const f of ["brand.json", "business_context.md", "semantic_overlay.json"]) copyFileSync(path.join(FIXTURE, f), path.join(dir, f));
  const caps = JSON.parse(readFileSync(CAPS_FIXTURE, "utf8"));
  if (!costs) {
    for (const k of ["v4_trading_day.gross_profit", "v4_trading_day.baseline_profit", "v4_trading_day.gross_margin_pct", "sales_sku_day.sku_cogs"]) {
      caps.metrics[k] = { status: "no", unblocker: COSTS };
    }
  }
  caps.flags.has_customer_ids = customerIds;
  if (cameBack) caps.metrics["v4_customer_day.customers_came_back"] = cameBack === "yes" ? { status: "yes" } : { status: "no", unblocker: "not exported" };
  writeFileSync(path.join(dir, "capabilities.json"), JSON.stringify(caps));
  return dir;
}

async function load(dir: string | null) {
  vi.resetModules();
  if (dir) process.env["MUNIM_BRAND_DIR"] = dir;
  else delete process.env["MUNIM_BRAND_DIR"];
  const { resetBrandCache } = await import("../../lib/brand-profile.js");
  resetBrandCache();
  const { _setCapabilitiesForTest } = await import("../../lib/capabilities.js");
  _setCapabilitiesForTest(undefined);
  const schema = await import("./semantic-layer/schema.js");
  const tool = await import("./metric-tool.js");
  const planner = await import("./planner.js");
  const gate = await import("./capability-gate.js");
  return { schema, tool, planner, gate };
}

type Spec = { kind: string; reason?: string; unblockedBy?: string; fn?: string };
const metricOf = (layer: { tables: Record<string, { metrics: { name: string }[] }> }, table: string, name: string) =>
  layer.tables[table]?.metrics.find((m) => m.name === name) as unknown as { spec: Spec; displayName: string } | undefined;

const raw = (table: string, rawSpec: Record<string, unknown>) => ({ table, rawSpec }) as never;

afterEach(() => {
  delete process.env["MUNIM_BRAND_DIR"];
  vi.unstubAllGlobals();
});

// ── 1. the gate's side door ──────────────────────────────────────────────────

describe("raw reads of a gated metric's own columns", () => {
  it("derives the cost columns from the layer, and keeps net sales readable", async () => {
    const { gate } = await load(brandDir());
    const cols = gate.gatedColumnNames();
    for (const c of [
      "v4_trading_day.gross_profit_inr",
      "v4_trading_day.cogs_inr",
      "v4_trading_day.gross_margin_pct",
      "v4_trading_day.baseline_profit_inr",
      "order_lines.cogs_inr",
      "sales_sku_day.cogs_inr",
      "sales_line.cogs_inr",
    ]) {
      expect(cols, c).toContain(c);
    }
    for (const c of ["v4_trading_day.net_sales_inr", "order_lines.net_sales_inr", "sales_sku_day.net_sales_inr", "v4_trading_day.bills"]) {
      expect(cols, c).not.toContain(c);
    }
  });

  it("refuses the 62.5% margin rawSpec with the gated metric's unblocker", async () => {
    const { tool } = await load(brandDir());
    const margin = tool.resolveSpec(
      raw("v4_trading_day", { table: "agg_trading_day", aggregation: "SUM", column: "gross_profit_inr", divideBy: { column: "net_sales_inr", aggregation: "SUM" } }),
    ) as Spec;
    expect(margin.kind).toBe("not_computable");
    expect(margin.unblockedBy).toBe(COSTS);
    expect(margin.reason).toContain("Gross");
    // The cost column as the divisor, and the precomputed margin column itself.
    const byCost = tool.resolveSpec(
      raw("v4_trading_day", { table: "agg_trading_day", aggregation: "SUM", column: "net_sales_inr", divideBy: { column: "cogs_inr", aggregation: "SUM" } }),
    ) as Spec;
    expect(byCost.kind).toBe("not_computable");
    const col = tool.resolveSpec(raw("v4_trading_day", { table: "agg_trading_day", aggregation: "AVG", column: "gross_margin_pct" })) as Spec;
    expect(col.kind).toBe("not_computable");
  });

  it("refuses category COGS on sales_category_day, under any table name the call uses", async () => {
    const { tool } = await load(brandDir());
    for (const call of [
      raw("order_lines", { table: "sales_category_day", aggregation: "SUM", column: "cogs_inr" }),
      raw("v4_trading_day", { table: "sales_category_day", aggregation: "SUM", column: "cogs_inr" }),
      raw("order_lines", { table: "order_lines", aggregation: "SUM", column: "cogs_inr" }),
      raw("sales_sku_day", { table: "sales_sku_day", aggregation: "SUM", column: "net_sales_inr", preAggregate: { groupBy: ["sku_id"], topK: { column: "cogs_inr", aggregation: "SUM", direction: "desc", k: 5 } } }),
    ]) {
      const spec = tool.resolveSpec(call) as Spec;
      expect(spec.kind, JSON.stringify(call)).toBe("not_computable");
      expect(spec.unblockedBy).toBe(COSTS);
    }
  });

  it("still answers raw net sales", async () => {
    const { tool } = await load(brandDir());
    const ns = tool.resolveSpec(
      raw("v4_trading_day", { table: "agg_trading_day", aggregation: "SUM", column: "net_sales_inr", filters: [{ column: "grain_level", op: "eq", value: "store" }] }),
    ) as Spec;
    expect(ns.kind).toBe("simple");
    const cat = tool.resolveSpec(raw("order_lines", { table: "sales_category_day", aggregation: "SUM", column: "net_sales_inr" })) as Spec;
    expect(cat.kind).toBe("simple");
  });

  it("a brand whose costs feed the margin reads the cost columns as before", async () => {
    const { gate, tool } = await load(brandDir({ costs: true }));
    expect(gate.gatedColumnNames()).not.toContain("v4_trading_day.gross_profit_inr");
    const spec = tool.resolveSpec(raw("order_lines", { table: "sales_category_day", aggregation: "SUM", column: "cogs_inr" })) as Spec;
    expect(spec.kind).toBe("simple");
  });

  it("legacy gates nothing", async () => {
    const { gate, tool } = await load(null);
    expect(gate.gatedColumnNames()).toEqual([]);
    const spec = tool.resolveSpec(raw("order_lines", { table: "sales_category_day", aggregation: "SUM", column: "cogs_inr" })) as Spec;
    expect(spec.kind).toBe("simple");
  });

  it("a table profile withholds a gated column's values", async () => {
    await load(brandDir());
    const { maskGatedColumns } = await import("./table-profile-tool.js");
    const profile = {
      table: "agg_trading_day", rows: 10, sampled: false, dateColumn: "date", grainCandidates: [], dimensions: [], identifiers: [], text: [],
      columns: [
        { name: "gross_margin_pct", type: "DOUBLE", class: "metric" as const, nullRate: 0, distinct: 9, min: 40, median: 62.5, max: 70 },
        { name: "net_sales_inr", type: "DOUBLE", class: "metric" as const, nullRate: 0, distinct: 9, min: 1, median: 2, max: 3 },
      ],
    };
    const out = maskGatedColumns(profile);
    expect(out.columns[0]).not.toHaveProperty("median");
    expect(out.columns[0]!.note).toContain(COSTS);
    expect(out.columns[1]!.median).toBe(2);
  });
});

// ── 5. the planner's metric list ─────────────────────────────────────────────

describe("the planner's NOT COMPUTABLE tag", () => {
  it("brand mode names the unblocker", async () => {
    const { planner } = await load(brandDir());
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    expect(prompt).toContain(`v4_trading_day.gross_margin_pct — Gross Margin (%) [NOT COMPUTABLE — needs: ${COSTS}]`);
  });

  it("legacy keeps the bare tag", async () => {
    const { planner } = await load(null);
    expect(planner.semanticIndex()).not.toContain("[NOT COMPUTABLE — needs:");
    expect(planner.semanticIndex()).toContain("[NOT COMPUTABLE]");
  });

  it("shortUnblocker cuts at a word, under the limit", async () => {
    const { planner } = await load(null);
    expect(planner.shortUnblocker("short one")).toBe("short one");
    const long = planner.shortUnblocker("The export has no targets; Upload monthly sales targets in the Business profile (targets-template.csv)");
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith("…")).toBe(true);
  });
});

// ── 2. customers ─────────────────────────────────────────────────────────────

/** fetch stub: the first call is the breakdown, any later one the ungrouped / baseline read. */
function stubFetch(handler: (body: Record<string, unknown>) => Record<string, unknown>) {
  const fn = vi.fn(async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    return { ok: true, json: async () => handler(body) };
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const AUGUST = { start: "2026-08-01", end: "2026-08-31" };

describe("an overlapping distinct breakdown", () => {
  const segments = (body: Record<string, unknown>) =>
    (body["dimension"] as string[]).length
      ? { status: "ok", series: [{ customer_type: "fresh", value: 394 }, { customer_type: "repeat", value: 583 }], meta: { window: AUGUST } }
      : { status: "ok", value: 881, meta: { window: AUGUST } };

  it("brand mode: carries the true distinct total and says the rows do not add up", async () => {
    const { tool } = await load(brandDir());
    const f = stubFetch(segments);
    const [r] = await tool.executeMetricCalls([
      { table: "v4_customer_day", metric: "identified_customers", dimension: ["customer_type"], dateRange: { calendarMonths: 1 } },
    ]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(r!.distinctTotal).toBe(881);
    const block = tool.gatheredDataBlock([r!])!;
    expect(block).toContain("DISTINCT TOTAL across all groups: 881");
    expect(block).toContain("never add the rows together");
  });

  it("the review flags an answer that states the sum", async () => {
    const { tool } = await load(brandDir());
    stubFetch(segments);
    const [r] = await tool.executeMetricCalls([
      { table: "v4_customer_day", metric: "identified_customers", dimension: ["customer_type"], dateRange: { calendarMonths: 1 } },
    ]);
    const { overlappingSumFindings } = await import("./pipeline-steps.js");
    const wrong = overlappingSumFindings({ answer: "583 repeat customers, 59.7% of all 977 identified customers.", supportingData: null, tableData: null } as never, [r!]);
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toContain("the distinct total is 881");
    const right = overlappingSumFindings({ answer: "583 of the 881 customers who bought were repeat customers.", supportingData: null, tableData: null } as never, [r!]);
    expect(right).toEqual([]);
  });

  it("legacy: one request, no distinct total", async () => {
    const { tool } = await load(null);
    const f = stubFetch(segments);
    const [r] = await tool.executeMetricCalls([
      { table: "v4_customer_day", metric: "identified_customers", dimension: ["customer_type"], dateRange: { calendarMonths: 1 } },
    ]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r!.distinctTotal).toBeUndefined();
  });
});

describe("customers_came_back", () => {
  it("is offered in brand mode when the brand has customer ids", async () => {
    const { schema, tool } = await load(brandDir());
    const m = metricOf(schema.SEMANTIC_LAYER, "v4_customer_day", "customers_came_back")!;
    expect(m.spec).toEqual({ kind: "registry", fn: "customers_came_back" });
    const spec = tool.resolveSpec({ table: "v4_customer_day", metric: "customers_came_back", dateRange: { calendarMonths: 1 } } as never) as Spec;
    expect(spec.kind).toBe("registry");
  });

  it("is not computable without customer ids, with the unblocker", async () => {
    const { schema } = await load(brandDir({ customerIds: false }));
    const m = metricOf(schema.SEMANTIC_LAYER, "v4_customer_day", "customers_came_back")!;
    expect(m.spec.kind).toBe("not_computable");
    expect(m.spec.unblockedBy).toMatch(/customer id/);
  });

  it("an explicit capabilities entry wins over the flag", async () => {
    const { schema } = await load(brandDir({ customerIds: true, cameBack: "no" }));
    expect(metricOf(schema.SEMANTIC_LAYER, "v4_customer_day", "customers_came_back")!.spec.unblockedBy).toBe("not exported");
  });

  it("legacy does not have it (the legacy planner list is unchanged)", async () => {
    const { schema } = await load(null);
    expect(metricOf(schema.SEMANTIC_LAYER, "v4_customer_day", "customers_came_back")).toBeUndefined();
  });
});

describe("customer_facts.repeat_rate (lifetime, J18)", () => {
  it("is offered when the brand has customer ids, though capabilities.json does not list it yet", async () => {
    const { schema } = await load(brandDir());
    expect(metricOf(schema.SEMANTIC_LAYER, "customer_facts", "repeat_rate")!.spec.kind).toBe("ratio");
  });

  it("is not computable without customer ids", async () => {
    const { schema } = await load(brandDir({ customerIds: false }));
    const m = metricOf(schema.SEMANTIC_LAYER, "customer_facts", "repeat_rate")!;
    expect(m.spec.kind).toBe("not_computable");
    expect(m.spec.unblockedBy).toMatch(/customer id/);
  });
});

// ── 3. a one-day breakdown against the weekday baseline ──────────────────────

describe("a one-day breakdown", () => {
  const DAY = { start: "2026-09-20", end: "2026-09-20" };
  const categories = (body: Record<string, unknown>) =>
    (body["spec"] as Record<string, unknown>)["baselineWindow"]
      ? { status: "ok", series: [{ category: "Saree", value: 43414.82 }, { category: "Kurta", value: 18583.1 }], meta: { window: DAY } }
      : { status: "ok", series: [{ category: "Saree", value: 18424.83 }, { category: "Kurta", value: 13799.74 }], meta: { window: DAY } };

  it("brand mode: each row carries its weekday baseline and the gap to it", async () => {
    const { tool } = await load(brandDir());
    const f = stubFetch(categories);
    const [r] = await tool.executeMetricCalls([
      { table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { start: "2026-09-20", end: "2026-09-20" } },
    ]);
    expect(f).toHaveBeenCalledTimes(2);
    // The plain median of the trailing 4 same weekdays, as v4_trading_day.baseline has it.
    expect(JSON.parse((f.mock.calls[1]![1] as { body: string }).body).spec).toMatchObject({ baselineWindow: 1, includeOccasionDays: true });
    expect(r!.weekdayBaseline).toBe(true);
    expect(r!.series![0]).toMatchObject({ category: "Saree", value: 18424.83, weekday_baseline: 43414.82, vs_baseline_pct: -57.6 });
    expect(tool.gatheredDataBlock([r!])).toContain("weekday_baseline = each group's OWN weekday baseline");
  });

  it("the same-day-last-week twin says it is not the baseline (brand), unchanged in legacy", async () => {
    let { tool } = await load(brandDir());
    expect(tool.describeDateRange({ lastNDays: 1, offsetDays: 7 }, DAY)).toBe("same day last week, 2026-09-20 — one earlier day, not the weekday baseline");
    ({ tool } = await load(null));
    expect(tool.describeDateRange({ lastNDays: 1, offsetDays: 7 }, DAY)).toBe("same day last week, 2026-09-20");
  });

  it("legacy: one request, rows unchanged", async () => {
    const { tool } = await load(null);
    const f = stubFetch(categories);
    const [r] = await tool.executeMetricCalls([
      { table: "order_lines", metric: "category_sales", dimension: ["category"], dateRange: { start: "2026-09-20", end: "2026-09-20" } },
    ]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r!.series![0]).toEqual({ category: "Saree", value: 18424.83 });
  });
});

// ── 4. wording, and the answer's close ───────────────────────────────────────

describe("base wording that does not fit a brand", () => {
  it("brand mode: no loyalty-linked customers, no Greeting Card attach rate", async () => {
    const { schema, planner } = await load(brandDir());
    const prompt = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    expect(prompt).not.toMatch(/loyalty-linked/i);
    expect(prompt).not.toMatch(/Greeting Card Attach/i);
    const attach = metricOf(schema.SEMANTIC_LAYER, "order_lines", "attach_rate")!;
    expect(attach.displayName).toBe("Attach Rate (%)");
    // The contract's unblocker replaces the base reason, which describes the legacy POS data.
    expect(attach.spec.reason).not.toMatch(/Greeting|sales_line/);
    expect(attach.spec.unblockedBy).toBe("PilotStore-specific greeting-card attach rate");
  });

  it("legacy keeps its wording", async () => {
    const { schema } = await load(null);
    expect(metricOf(schema.SEMANTIC_LAYER, "order_lines", "attach_rate")!.displayName).toBe("Greeting Card Attach Rate (%)");
    expect(schema.SEMANTIC_LAYER.tables["v4_customer_day"]!.useWhen).toContain("loyalty-linked");
  });

  it("brand mode: the answer prompt ends every business answer with cause, action and ₹ at stake", async () => {
    await load(brandDir());
    const steps = await import("./pipeline-steps.js");
    const prompt = steps.buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    expect(prompt).toContain("19. THE CLOSE");
    expect(prompt).toContain("end it with THE CLOSE (rule 19) — never optional");
    await load(null);
    const legacy = (await import("./pipeline-steps.js")).buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    expect(legacy).not.toContain("THE CLOSE");
    expect(legacy).toContain("end with what the owner should do if relevant");
  });
});

// ── second round (Sonnet judge on the first re-run) ─────────────────────────

describe("the close does not invent", () => {
  const a16 = {
    answer:
      "In August 2026 you acquired 394 new customers. Social ad acquisition remains your primary driver, with Facebook driving over 70% of tracked order traffic.",
    supportingData: null,
    tableData: null,
    chartData: null,
  };
  const gathered = [
    { call: { table: "v4_customer_day", metric: "identified_customers" }, status: "ok", value: 394, label: "v4_customer_day.identified_customers (last month)" },
  ];

  it("brand mode: a gated metric's declared threshold no longer grounds a stray percentage", async () => {
    await load(brandDir());
    const { reviewStep } = await import("./pipeline-steps.js");
    const findings = reviewStep(a16 as never, { dataSnapshot: "DATA AS OF: 2026-09-20", storeList: "  Online store (store_id: web)", gathered: gathered as never });
    expect(findings.some((f) => f.includes('"70%"'))).toBe(true);
  });

  it("the close rule forbids business-context evidence and a stretched ₹ at stake", async () => {
    await load(brandDir());
    const prompt = (await import("./pipeline-steps.js")).buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    expect(prompt).toContain("never evidence for a cause, a share");
    expect(prompt).toContain("When nothing gathered shows a cause, do not name one: say what to check next");
    expect(prompt).toContain("A figure about another group or period (what repeat customers already\n        spent) is not at stake");
  });
});

describe("a gated cost metric says how much IS costed", () => {
  it("names capabilities.json cost_coverage in the reason, and the unblocker under it", async () => {
    const dir = brandDir();
    const capsPath = path.join(dir, "capabilities.json");
    const caps = JSON.parse(readFileSync(capsPath, "utf8"));
    caps.cost_coverage = 0.7108;
    writeFileSync(capsPath, JSON.stringify(caps));
    const { schema, tool } = await load(dir);
    const m = metricOf(schema.SEMANTIC_LAYER, "v4_trading_day", "gross_margin_pct")!;
    expect(m.spec.reason).toContain("unit costs are entered for about 71% of sales");
    const block = tool.gatheredDataBlock([
      { call: { table: "v4_trading_day", metric: "gross_margin_pct" }, status: "NOT_COMPUTABLE", reason: m.spec.reason, unblockedBy: COSTS, label: "v4_trading_day.gross_margin_pct" } as never,
    ])!;
    expect(block).toContain(`NEEDS: ${COSTS} — say it in these words`);
    // Stock metrics keep their own reason.
    expect(metricOf(schema.SEMANTIC_LAYER, "v4_inventory_snapshot", "days_of_cover")!.spec.reason).not.toContain("unit costs are entered");
  });
});

describe("overlapping groups in a table", () => {
  it("the distinct-total line names the overlap and how to label the total row", async () => {
    const { tool } = await load(brandDir());
    const block = tool.gatheredDataBlock([
      {
        call: { table: "v4_customer_day", metric: "identified_customers", dimension: ["customer_type"] },
        status: "ok",
        series: [{ customer_type: "fresh", value: 394 }, { customer_type: "repeat", value: 583 }],
        distinctTotal: 881,
        label: "v4_customer_day.identified_customers by customer_type",
      } as never,
    ])!;
    expect(block).toContain("OVERLAP: 96 are in more than one group");
    expect(block).toContain('"All (distinct; 96 in both)"');
  });

  it("brand mode tells the answer that fresh vs repeat is judged within the synced history", async () => {
    const { schema } = await load(brandDir());
    expect(schema.SEMANTIC_LAYER.tables["v4_customer_day"]!.gotchas?.join(" ")).toContain("order history synced from the store");
    const legacy = await load(null);
    expect(legacy.schema.SEMANTIC_LAYER.tables["v4_customer_day"]!.gotchas?.join(" ")).not.toContain("synced");
  });
});

describe("a 'by day' question shows its rows", () => {
  const gathered = [
    {
      call: { table: "fact_returns", metric: "return_value_inr", dimension: ["return_date"], dateRange: { calendarMonths: 1 } },
      status: "ok",
      series: [{ return_date: "2026-08-01", value: 11095.93 }, { return_date: "2026-08-02", value: 8722.88 }, { return_date: "2026-08-05", value: 19112.19 }],
      label: "fact_returns.return_value_inr by return_date",
    },
  ];
  const chartOnly = () => ({ answer: "Refunds were ₹1.86L.", answerType: "chart", chartType: "line", chartData: [{ label: "01 Aug", value: 11095.93 }], tableData: null, multiEntity: true }) as never;

  it("brand mode: the executed series is added as the table", async () => {
    await load(brandDir());
    const { applyVizFallbacks, asksForBreakdown } = await import("./pipeline-steps.js");
    expect(asksForBreakdown("How much did refunds cost us last month, by the day they were paid?")).toBe(true);
    expect(asksForBreakdown("What was our gross margin last month?")).toBe(false);
    const r = chartOnly() as { tableData: unknown[] | null; chartData: unknown[] };
    applyVizFallbacks(r as never, gathered as never, null, "How much did refunds cost us last month, by the day they were paid?");
    expect(r.tableData).toHaveLength(3);
    expect(r.chartData).toHaveLength(1);
  });

  it("legacy leaves the answer as the model wrote it", async () => {
    await load(null);
    const { applyVizFallbacks, asksForBreakdown } = await import("./pipeline-steps.js");
    expect(asksForBreakdown("refunds by day")).toBe(false);
    const r = chartOnly() as { tableData: unknown[] | null };
    applyVizFallbacks(r as never, gathered as never, null, "How much did refunds cost us last month, by the day they were paid?");
    expect(r.tableData).toBeNull();
  });
});

describe("a forced breakdown table keeps to the rows the model was shown (24-Nov-2026)", () => {
  it("a 327-product prose answer becomes a 120-row table of the largest values, not 327 untraceable rows", async () => {
    const { applyVizFallbacks } = await import("./pipeline-steps.js");
    const series = Array.from({ length: 327 }, (_, i) => ({ product_title: `P${String(i).padStart(3, "0")}`, value: 1000 + ((i * 7919) % 327) * 10 }));
    const gathered = [{ status: "ok", label: "net sales by product", call: { table: "sales_line", metric: "net_sales", dimension: ["product_title"] }, series }];
    const r = { answer: "Your top product was P000.", answerType: "prose", chartType: null, chartData: null, tableData: null, multiEntity: true } as { tableData: Record<string, unknown>[] | null; answerType: string };
    applyVizFallbacks(r as never, gathered as never, null, "Which of our top products drove the most net sales last month?");
    expect(r.answerType).toBe("table");
    expect(r.tableData).toHaveLength(120);
    const smallestShown = Math.min(...[...series].sort((a, b) => b.value - a.value).slice(0, 120).map((x) => x.value));
    expect(smallestShown).toBeGreaterThan(1000);
  });

  it("a breakdown under the cap is lifted whole", async () => {
    const { rowsTheModelSaw } = await import("./pipeline-steps.js");
    const series = [{ k: "a", value: 1 }, { k: "b", value: 2 }, { k: "c", value: 3 }];
    expect(rowsTheModelSaw(series, { series } as never)).toEqual(series);
  });
});

// ── third round ──────────────────────────────────────────────────────────────

describe("each overlapping group's share of the distinct total", () => {
  it("is computed by the executor, so a share like 66.2% traces", async () => {
    const { tool } = await load(brandDir());
    stubFetch((body) =>
      (body["dimension"] as string[]).length
        ? { status: "ok", series: [{ customer_type: "fresh", value: 394 }, { customer_type: "repeat", value: 583 }], meta: { window: AUGUST } }
        : { status: "ok", value: 881, meta: { window: AUGUST } },
    );
    const [r] = await tool.executeMetricCalls([
      { table: "v4_customer_day", metric: "identified_customers", dimension: ["customer_type"], dateRange: { calendarMonths: 1 } },
    ]);
    // Ranked by value, largest first (rankByValue, 2-Oct-2026).
    expect(r!.series).toEqual([
      { customer_type: "repeat", value: 583, share_of_distinct_pct: 66.2 },
      { customer_type: "fresh", value: 394, share_of_distinct_pct: 44.7 },
    ]);
    const block = tool.gatheredDataBlock([r!])!;
    expect(block).toContain("HISTORY: fresh / first-time / repeat");
    const { validateAnswer } = await import("./answer-validator.js");
    const findings = validateAnswer(
      { answer: "583 of the 881 customers who bought in August (66.2%) were repeat customers.", supportingData: null, tableData: null, chartData: null } as never,
      [block],
      [block],
    );
    expect(findings).toEqual([]);
  });
});

describe("the business context is a qualitative view in every prompt", () => {
  const ctx = [
    "Status: DRAFT, needs review (generated 2026-10-02)",
    "<!-- builder note -->",
    "# Business context: Acme",
    "## Channels",
    "- Tracked traffic sources on orders: facebook (about 70.8%). [data]",
    "## Known from the founder",
    "- Acme runs 11 offline stores on a non-Shopify POS with their own inventory [owner].",
    "- A sudden drop in online stock can mean the stores sold it [owner].",
    "## Data caveats",
    "- Unit costs cover about 71% of sales [data].",
  ].join("\n");

  it("strips [data] lines, numbers, status and comments; keeps the owner's facts as words", async () => {
    await load(null);
    const { qualitativeContext } = await import("./business-context.js");
    const view = qualitativeContext(ctx);
    expect(view).not.toMatch(/\d/);
    expect(view).not.toMatch(/facebook|DRAFT|builder note|Data caveats/i);
    expect(view).toContain("- Acme runs offline stores on a non-Shopify POS with their own inventory [owner].");
    expect(view).toContain("A sudden drop in online stock can mean the stores sold it");
  });

  it("brand mode: the planner and the answer prompt both carry it, with no figure from it", async () => {
    const dir = brandDir();
    writeFileSync(path.join(dir, "business_context.md"), ctx);
    const { planner } = await load(dir);
    const answer = (await import("./pipeline-steps.js")).buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    const plan = planner.buildPlannerPrompt("chat" as never, "  Online store (web)");
    for (const prompt of [answer, plan]) {
      expect(prompt).toContain("A sudden drop in online stock can mean the stores sold it");
      expect(prompt).toContain("Qualitative view: every figure and every [data] line has been removed");
      expect(prompt).not.toContain("70.8%");
      expect(prompt).not.toContain("runs 11 offline");
    }
  });
});

describe("the validator traces a share of two small counts (brand mode)", () => {
  const block = [
    "GATHERED REAL DATA",
    '[d0] v4_customer_day.identified_customers (last month) where customer_type eq "fresh": 394',
    "[d1] v4_customer_day.identified_customers (last month): 881",
  ].join("\n");
  const answer = { answer: "394 of August's 881 customers (44.7%) were new.", supportingData: null, tableData: null, chartData: null } as never;

  it("brand mode: 394 ÷ 881 = 44.7% traces", async () => {
    await load(brandDir());
    const { validateAnswer, resultScalars } = await import("./answer-validator.js");
    expect(resultScalars([block])).toEqual([394, 881]);
    expect(validateAnswer(answer, [block], [block])).toEqual([]);
    // A percentage nothing derives still does not.
    const wrong = validateAnswer({ answer: "394 of 881 customers (52.1%) were new." } as never, [block], [block]);
    expect(wrong.some((f) => f.includes('"52.1%"'))).toBe(true);
  });

  it("legacy is unchanged (still flags it)", async () => {
    await load(null);
    const { validateAnswer } = await import("./answer-validator.js");
    expect(validateAnswer(answer, [block], [block]).some((f) => f.includes('"44.7%"'))).toBe(true);
  });
});
