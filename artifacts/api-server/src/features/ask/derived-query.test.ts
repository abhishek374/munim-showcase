/**
 * Derived queries — custom formulas and free-form joins (derived-query.ts).
 * The executor bridge (metric-tool.ts executeDerived), the label and gathered
 * block, the proposed-metric ledger key, the validator tracing figures to the
 * derived output, the planner rule behind its flag. No data service, no LLM.
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { executeMetricCalls, gatheredDataBlock, type MetricCall, type MetricResult } from "./metric-tool.js";
import {
  checkDerivedCall,
  customFormulaDisclosure,
  derivedColumnNames,
  derivedShape,
  derivedTables,
  CUSTOM_FORMULA_TAG,
  DERIVED_GRAMMAR,
  type DerivedCallSpec,
} from "./derived-query.js";
import { draftMetricFor, gapKeyOf, shapeOf } from "./rawspec-gap.js";
import { validateAnswer } from "./answer-validator.js";
import { DERIVED_RULE } from "./planner.js";
import type { AskResult } from "./ask-service.js";

const giftIntensity = (threshold = 500, window: Record<string, unknown> = { calendarMonths: 1 }): DerivedCallSpec => ({
  name: "gift intensity",
  definition: "units per order on orders over ₹500, by category",
  query: {
    steps: [
      { name: "orders", from: "fact_order_line", dateRange: window, groupBy: ["order_id"], measures: [{ name: "v", agg: "SUM", column: "net_sales_inr" }], having: [{ column: "v", op: "gt", value: threshold }] },
      {
        name: "by_category",
        from: "fact_order_line",
        dateRange: window,
        joins: [{ to: "dim_sku", on: ["sku_id"], select: ["category"], where: [{ column: "is_current", op: "eq", value: true }] }],
        where: [{ column: "order_id", op: "in", valueFrom: { step: "orders", column: "order_id" } }],
        groupBy: ["category"],
        measures: [
          { name: "units", agg: "SUM", column: "ordered_quantity" },
          { name: "orders", agg: "COUNT_DISTINCT", column: "order_id" },
        ],
        select: [{ name: "gift_intensity", expr: { op: "/", args: ["units", "orders"] } }],
      },
    ],
  },
});

const call = (d = giftIntensity()): MetricCall => ({ table: "derived", derived: d });

const SERIES = [
  { category: "DIY kit", units: 1910, orders: 578, gift_intensity: 3.3045 },
  { category: "Socks", units: 105, orders: 89, gift_intensity: 1.1798 },
];
const COLUMNS = [
  { name: "units", definition: "SUM(ordered_quantity) per category over fact_order_line" },
  { name: "gift_intensity", definition: "(units ÷ orders)" },
];

afterEach(() => vi.unstubAllGlobals());

describe("the derived call", () => {
  it("is checked for a name, a definition and 1–12 steps (ASK_DERIVED_MAX_STEPS) before anything runs", () => {
    expect(checkDerivedCall(call())).toBeNull();
    expect(checkDerivedCall({ derived: { ...giftIntensity(), name: " " } })).toMatchObject({ error: expect.stringContaining("name") });
    expect(checkDerivedCall({ derived: { ...giftIntensity(), definition: "" } })).toMatchObject({ error: expect.stringContaining("definition") });
    expect(checkDerivedCall({ derived: { ...giftIntensity(), query: { steps: [] } } })).toMatchObject({ error: expect.stringContaining("1–12") });
    const step = giftIntensity().query.steps[0]!;
    const twelve = Array.from({ length: 12 }, (_, i) => ({ ...step, name: `s${i}` }));
    expect(checkDerivedCall({ derived: { ...giftIntensity(), query: { steps: twelve } } })).toBeNull();
    expect(checkDerivedCall({ derived: { ...giftIntensity(), query: { steps: [...twelve, { ...step, name: "s12" }] } } })).toMatchObject({ error: expect.stringContaining("1–12") });
  });

  it("names the real tables it reads (never a step) and the columns it mentions (never a value)", () => {
    expect(derivedTables(giftIntensity().query)).toEqual(["fact_order_line", "dim_sku"]);
    const cols = derivedColumnNames(giftIntensity().query);
    expect(cols).toEqual(expect.arrayContaining(["net_sales_inr", "ordered_quantity", "category", "order_id"]));
    expect(cols).not.toContain("by_category"); // a step's own name is not a column
    expect(cols).not.toContain("fact_order_line"); // nor a table
    expect(cols).not.toContain("SUM"); // nor an aggregation
  });
});

describe("execution (metric-tool.ts)", () => {
  it("sends ONE /data/metric call with spec kind derived, raw, and no call-level window — and labels the result a custom formula", async () => {
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => ({
      ok: true,
      json: async () => ({ status: "ok", series: SERIES, meta: { derived: true, columns: COLUMNS, window: { start: "2026-09-01", end: "2026-09-30" } } }),
      init,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const [r] = await executeMetricCalls([call()]);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body).toEqual({ spec: { kind: "derived", query: giftIntensity().query }, raw: true });
    expect(r).toMatchObject({ status: "ok", series: SERIES, columns: COLUMNS, window: { start: "2026-09-01", end: "2026-09-30" } });
    expect(r!.label).toBe(`${CUSTOM_FORMULA_TAG} gift intensity: units per order on orders over ₹500, by category (2026-09-01 → 2026-09-30)`);
  });

  it("a 400 from the data service is a plan error with its words; a missing definition never reaches the network", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ detail: "derived query: step 'orders': unknown column 'net' in table fact_order_line" }) })));
    const [r] = await executeMetricCalls([call()]);
    expect(r).toMatchObject({ status: "error", errorKind: "plan", reason: expect.stringContaining("unknown column 'net'") });

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const [bad] = await executeMetricCalls([call({ ...giftIntensity(), definition: "" })]);
    expect(bad).toMatchObject({ status: "error", errorKind: "plan" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the gathered block and the validator", () => {
  const derived: MetricResult = {
    call: call(),
    status: "ok",
    series: SERIES,
    columns: COLUMNS,
    label: `${CUSTOM_FORMULA_TAG} gift intensity: units per order on orders over ₹500, by category (2026-09-01 → 2026-09-30)`,
  };
  const block = gatheredDataBlock([derived])!;

  it("prints the rows, each column's definition and the not-a-verified-metric instruction", () => {
    expect(block).toContain(`[d0] ${CUSTOM_FORMULA_TAG} gift intensity`);
    expect(block).toContain("  COLUMNS: units = SUM(ordered_quantity) per category over fact_order_line; gift_intensity = (units ÷ orders)");
    expect(block).toContain('{"category":"DIY kit","units":1910,"orders":578,"gift_intensity":3.3045}');
    expect(block).toContain("NOT verified metrics");
    // Draft metrics (5-Oct): the model never claims a save — the app offers one.
    expect(block).toContain("Say nothing about saving, filing, drafts or confirming it as a metric");
  });

  it("is absent from a block with no custom formula (the prompt is unchanged)", () => {
    const plain = gatheredDataBlock([{ call: { table: "v4_trading_day", metric: "net_sales" }, status: "ok", value: 1, label: "v4_trading_day.net_sales" }])!;
    expect(plain).not.toContain("CUSTOM FORMULA");
    expect(plain).not.toContain("COLUMNS:");
  });

  const answer = (text: string) => ({ answer: text, supportingData: null, answerType: "prose", chartType: null, tableData: null, chartData: null }) as AskResult;

  it("traces every figure the answer takes from the derived output — and flags one it does not have", () => {
    expect(validateAnswer(answer("DIY kit's gift intensity was 3.30 units per order (1,910 units over 578 orders)."), [block])).toEqual([]);
    const findings = validateAnswer(answer("DIY kit's gift intensity was 4.75 units per order across 2,410 units."), [block]);
    expect(findings.join(" ")).toMatch(/2,410|2410/);
  });
});

describe("the proposed-metric flow (rawspec-gap.ts)", () => {
  it("keys on the query's shape: another month or threshold is the same proposed metric; another column is not", () => {
    const a = gapKeyOf(call(giftIntensity(500, { calendarMonths: 1 })));
    const b = gapKeyOf(call(giftIntensity(900, { lastNDays: 30 })));
    expect(a).toMatch(/^derived\|gift_intensity\|[0-9a-f]{12}$/);
    expect(a).toBe(b);
    const other = giftIntensity();
    other.query.steps[1]!.measures![0]!.column = "net_sales_inr";
    expect(gapKeyOf(call(other))).not.toBe(a);
    expect(derivedShape(giftIntensity().query)).not.toContain(500);
  });

  it("drafts it as a registry metric a person reviews, with the definition as asked", () => {
    const draft = draftMetricFor(shapeOf(call())!);
    expect(draft).toMatchObject({ name: "gift_intensity", kind: "registry" });
    expect(draft.formulaDescription).toContain("units per order on orders over ₹500, by category");
  });
});

describe("the disclosure finalize adds", () => {
  const used: MetricResult = { call: call(), status: "ok", series: SERIES, label: "x" };
  it("only when a derived result landed and the answer does not already say custom formula — one short tag (batch-1, 5-Oct-2026)", () => {
    expect(customFormulaDisclosure([used], "DIY kit led at 3.30.")).toBe("(custom formula)");
    expect(customFormulaDisclosure([used], "Gift intensity (custom formula) was 3.30.")).toBeNull();
    expect(customFormulaDisclosure([used], "Gift intensity — a custom formula, not a verified metric — was 3.30.")).toBeNull();
    expect(customFormulaDisclosure([{ ...used, status: "error" }], "x")).toBeNull();
    expect(customFormulaDisclosure([], "x")).toBeNull();
  });
});

describe("the planner rule (ASK_DERIVED_QUERIES)", () => {
  it("teaches the order-level semi-join and the grammar, and says a defined measure is never 'not available'", () => {
    expect(DERIVED_RULE).toContain('"derived"');
    expect(DERIVED_RULE).toContain(DERIVED_GRAMMAR);
    expect(DERIVED_RULE).toMatch(/Filtering LINES by a category is a different number/);
    expect(DERIVED_RULE).toMatch(/Never answer "not available"/);
    // the worked example is valid JSON
    const example = DERIVED_RULE.split('one without": ')[1]!.split("}}}. ")[0] + "}}}";
    expect(() => JSON.parse(example)).not.toThrow();
  });
});

describe("the agent's run_custom_query tool", () => {
  it("runs the query through the executor, replies with rows and column definitions, and lands the result in the ledger", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", series: SERIES, meta: { derived: true, columns: COLUMNS } }) })));
    const { runTool, AGENT_TOOLS } = await import("./agent-engine.js");
    expect(AGENT_TOOLS.map((t) => t.name)).toContain("run_custom_query");
    const g = giftIntensity();
    const out = await runTool("run_custom_query", { name: g.name, definition: g.definition, steps: g.query.steps }, { question: "q", ledger: [], emit: () => undefined });
    expect(out.ok).toBe(true);
    expect(out.primary?.call).toEqual({ table: "derived", derived: g });
    expect(out.response).toMatchObject({ status: "ok", rowCount: 2, columns: COLUMNS, label: expect.stringContaining(CUSTOM_FORMULA_TAG) });
    expect(out.gathered).toHaveLength(1);
  });

  it("stops accepting queries after ASK_DERIVED_MAX_REJECTIONS (3) rejections in the turn, without calling the data service", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { runTool } = await import("./agent-engine.js");
    const g = giftIntensity();
    const rejected = (i: number): MetricResult => ({
      call: call({ ...g, name: `try ${i}` }),
      status: "error",
      errorKind: "plan",
      reason: "derived query: unknown column",
      label: `custom formula try ${i}`,
    });
    const two = await runTool("run_custom_query", { name: g.name, definition: g.definition, steps: [] }, { question: "q", ledger: [rejected(1), rejected(2)], emit: () => undefined });
    expect(String(two.response["error"] ?? "")).not.toContain("no more attempts"); // the third try still goes through the check
    const out = await runTool("run_custom_query", { name: g.name, definition: g.definition, steps: g.query.steps }, { question: "q", ledger: [rejected(1), rejected(2), rejected(3)], emit: () => undefined });
    expect(out.ok).toBe(false);
    expect(String(out.response["error"])).toContain("no more attempts");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("teaches the common mistakes and the step cap in the tool description and the planner grammar", async () => {
    const { AGENT_TOOLS } = await import("./agent-engine.js");
    const tool = AGENT_TOOLS.find((t) => t.name === "run_custom_query")!;
    expect(tool.description).toContain("COMMON MISTAKES");
    expect(tool.description).toContain("At most 12 steps");
    expect(DERIVED_GRAMMAR).toContain("steps (1–12)");
    expect(DERIVED_GRAMMAR).toContain("never a measure, window or select name of the same step");
  });
});
