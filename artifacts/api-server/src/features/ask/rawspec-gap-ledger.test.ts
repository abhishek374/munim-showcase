/**
 * The rawSpec promotion queue (T5) — the pure half (rawspec-gap.ts) and the
 * ledger's no-database guarantees (rawspec-gap-ledger.ts). No Postgres: the
 * DB import is lazy and every path here either never reaches it or is
 * expected to swallow its failure.
 */
import { describe, expect, it, vi } from "vitest";
import { SEMANTIC_LAYER, rawTableName } from "./semantic-layer/schema.js";
import {
  aggregateRawSpecUses,
  draftMetricFor,
  gapKeyOf,
  guessUnit,
  makeRecordRawSpecUse,
  questionHashOf,
  rowForUse,
  shapeOf,
  suggestName,
  suggestionsFrom,
  type RawSpecUseRow,
} from "./rawspec-gap.js";
import { rawSpecUseScope, recordRawSpecUseAndWait, withRawSpecUseContext, withRawSpecUseSource } from "./rawspec-gap-ledger.js";
import type { MetricCall } from "./metric-tool.js";

const base: MetricCall = {
  table: "sales_sku_day",
  rawSpec: {
    table: "sales_sku_day",
    aggregation: "SUM",
    column: "discount_inr",
    filters: [{ column: "store_id", op: "eq", value: "S01" }],
  },
  dateRange: { lastNDays: 7 } as MetricCall["dateRange"],
};

describe("gapKeyOf — the formula shape, nothing else", () => {
  it("ignores filters, dateRange, dimension and topKByChange", () => {
    const a = gapKeyOf(base);
    const b = gapKeyOf({
      ...base,
      rawSpec: { ...base.rawSpec!, filters: [{ column: "category", op: "in", value: ["Toys", "Decor"] }] },
      dateRange: { start: "2026-08-01", end: "2026-08-31" } as MetricCall["dateRange"],
      dimension: ["store_id"],
      topKByChange: { k: 5, direction: "increase", compareOffsetDays: 30 } as MetricCall["topKByChange"],
    });
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    expect(a).toBe("sales_sku_day|SUM(discount_inr)");
  });

  it("is null for a named-metric call — a hit is not a gap", () => {
    expect(gapKeyOf({ table: "sales_sku_day", metric: "net_sales_inr" })).toBeNull();
  });

  it("differs on divideBy", () => {
    const ratio = gapKeyOf({ ...base, rawSpec: { ...base.rawSpec!, divideBy: { column: "net_sales_inr", aggregation: "SUM" } } });
    expect(ratio).not.toBe(gapKeyOf(base));
    expect(ratio).toContain("div:SUM(net_sales_inr)");
  });

  it("differs on preAggregate.groupBy, and groupBy order does not matter", () => {
    const perStore = gapKeyOf({ ...base, rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["store_id"], aggregation: "SUM" } } });
    const perSku = gapKeyOf({ ...base, rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["sku_id"], aggregation: "SUM" } } });
    expect(perStore).not.toBe(perSku);
    expect(perStore).not.toBe(gapKeyOf(base));
    const ab = gapKeyOf({ ...base, rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["store_id", "sku_id"], aggregation: "SUM" } } });
    const ba = gapKeyOf({ ...base, rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["sku_id", "store_id"], aggregation: "SUM" } } });
    expect(ab).toBe(ba);
  });

  it("keeps the having / topK SHAPE (deciding aggregate) but not the threshold or k", () => {
    const having = (value: number) =>
      gapKeyOf({
        ...base,
        rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["order_id"], having: { column: "net_sales_inr", aggregation: "SUM", op: "gt", value } } },
      });
    expect(having(2000)).toBe(having(5000));
    const topK = (k: number) =>
      gapKeyOf({
        ...base,
        rawSpec: { ...base.rawSpec!, preAggregate: { groupBy: ["sku_id"], topK: { column: "units", aggregation: "SUM", direction: "desc", k } } },
      });
    expect(topK(5)).toBe(topK(10));
    expect(having(2000)).not.toBe(topK(5));
    expect(having(2000)).not.toBe(gapKeyOf(base));
  });

  it("honours latestOnly whether it sits on the rawSpec or the call, and folds the aggregation case", () => {
    const onSpec = gapKeyOf({ table: "inventory_snapshot", rawSpec: { table: "inventory_snapshot", aggregation: "sum", column: "stock_value_inr", latestOnly: true } });
    const onCall = gapKeyOf({ table: "inventory_snapshot", rawSpec: { table: "inventory_snapshot", aggregation: "SUM", column: "stock_value_inr" }, latestOnly: true });
    expect(onSpec).toBe(onCall);
    expect(onSpec).toMatch(/\|latest$/);
  });

  it("resolves a semantic table name to its real table, so both spellings share a key", () => {
    const entry = Object.values(SEMANTIC_LAYER.tables).find((t) => t.realSource && rawTableName(t.realSource) && rawTableName(t.realSource) !== t.name);
    if (!entry) return; // every semantic key is its file name — nothing to alias
    const real = rawTableName(entry.realSource!)!;
    const column = entry.columns[0]?.name ?? "x";
    const viaSemantic = gapKeyOf({ table: entry.name, rawSpec: { table: entry.name, aggregation: "COUNT", column } });
    const viaReal = gapKeyOf({ table: entry.name, rawSpec: { table: real, aggregation: "COUNT", column } });
    expect(viaSemantic).toBe(viaReal);
    expect(shapeOf({ rawSpec: { table: entry.name, aggregation: "COUNT", column } })?.table).toBe(real);
  });
});

describe("rowForUse — what a use becomes", () => {
  it("keeps a question hash and a 200-character head, never the filter values", () => {
    const question = "What was the discount in Indiranagar last week? ".repeat(10);
    const row = rowForUse({ call: base, question, userId: "u1", source: "agent" });
    expect(row).not.toBeNull();
    expect(row!.questionHead!.length).toBe(200);
    expect(row!.questionHash).toBe(questionHashOf(question));
    expect(JSON.stringify(row!.spec)).not.toContain("S01");
    expect(row!.source).toBe("agent");
  });

  it("hashes the same question the same way regardless of case and spacing", () => {
    expect(questionHashOf("  Total   Discount? ")).toBe(questionHashOf("total discount?"));
    expect(questionHashOf("")).toBeNull();
  });

  it("is null for a call without a rawSpec", () => {
    expect(rowForUse({ call: { table: "x", metric: "y" } })).toBeNull();
  });
});

function row(over: Omit<Partial<RawSpecUseRow>, "at"> & { key: string; at: string }): RawSpecUseRow {
  return {
    table: "sales_sku_day",
    aggregation: "SUM",
    column: "discount_inr",
    spec: { table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" },
    questionHash: null,
    questionHead: null,
    userId: null,
    source: "workflow",
    ...over,
    at: new Date(over.at),
  };
}

describe("aggregateRawSpecUses — ranking and counts", () => {
  const rows: RawSpecUseRow[] = [
    // key A: 3 distinct questions, 2 users, 4 uses
    row({ key: "A", questionHash: "q1", questionHead: "first A", userId: "u1", at: "2026-09-01T00:00:00Z" }),
    row({ key: "A", questionHash: "q1", questionHead: "first A again", userId: "u1", at: "2026-09-02T00:00:00Z" }),
    row({ key: "A", questionHash: "q2", questionHead: "second A", userId: "u2", at: "2026-09-03T00:00:00Z" }),
    row({ key: "A", questionHash: "q3", questionHead: "third A", userId: "u2", at: "2026-09-04T00:00:00Z" }),
    // key B: 2 distinct questions, 1 user
    row({ key: "B", questionHash: "q4", questionHead: "B one", userId: "u1", at: "2026-09-05T00:00:00Z" }),
    row({ key: "B", questionHash: "q5", questionHead: "B two", userId: "u1", at: "2026-09-06T00:00:00Z" }),
    // key C: 2 distinct questions, 3 users — same questions as B, more people
    row({ key: "C", questionHash: "q6", userId: "u1", at: "2026-09-01T00:00:00Z" }),
    row({ key: "C", questionHash: "q7", userId: "u2", at: "2026-09-02T00:00:00Z" }),
    row({ key: "C", questionHash: "q7", userId: "u3", at: "2026-09-03T00:00:00Z" }),
    // key D: one question — below the default floor
    row({ key: "D", questionHash: "q8", at: "2026-09-07T00:00:00Z" }),
    // key E: no question at all (anonymous rows count as ONE question)
    row({ key: "E", at: "2026-09-07T00:00:00Z" }),
    row({ key: "E", at: "2026-09-08T00:00:00Z" }),
  ];

  it("orders by distinct questions, then distinct users, then recency; drops keys under minQuestions", () => {
    const out = aggregateRawSpecUses(rows);
    expect(out.map((g) => g.key)).toEqual(["A", "C", "B"]);
    const a = out[0]!;
    expect(a.questions).toBe(3);
    expect(a.users).toBe(2);
    expect(a.uses).toBe(4);
    expect(a.firstSeen.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(a.lastSeen.toISOString()).toBe("2026-09-04T00:00:00.000Z");
    expect(a.exampleQuestion).toBe("third A");
    expect(out[1]!.users).toBe(3);
    expect(out[1]!.exampleQuestion).toBeNull();
  });

  it("minQuestions and limit are honoured; anonymous rows count as one question", () => {
    const all = aggregateRawSpecUses(rows, { minQuestions: 1 });
    // D and E tie on questions (1) and users (0); E was seen more recently.
    expect(all.map((g) => g.key)).toEqual(["A", "C", "B", "E", "D"]);
    expect(all.find((g) => g.key === "E")!.questions).toBe(1);
    expect(aggregateRawSpecUses(rows, { limit: 1 }).map((g) => g.key)).toEqual(["A"]);
  });

  it("suggestionsFrom flags keys with an open request and serialises dates", () => {
    const out = suggestionsFrom(aggregateRawSpecUses(rows), new Set(["B"]));
    expect(out.map((s) => [s.key, s.alreadyRequested])).toEqual([
      ["A", false],
      ["C", false],
      ["B", true],
    ]);
    expect(out[0]!.lastSeen).toBe("2026-09-04T00:00:00.000Z");
    expect(out[0]!.draft.name).toBe("total_discount_inr");
  });
});

describe("draftMetricFor — the munim-add-metric shape", () => {
  it("names and units a plain SUM of an INR column", () => {
    const d = draftMetricFor({ table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" });
    expect(d.name).toBe("total_discount_inr");
    expect(d.unit).toBe("INR");
    expect(d.displayName).toBe("Total Discount (₹)");
    expect(d.kind).toBe("simple");
    expect(d.formulaDescription).toBe("SUM(discount_inr) on sales_sku_day");
  });

  it("guesses % for *_pct / rate columns, count otherwise, days and ms from the suffix", () => {
    expect(guessUnit("return_rate")).toBe("%");
    expect(guessUnit("margin_pct")).toBe("%");
    expect(guessUnit("units")).toBe("count");
    expect(guessUnit("days_since_last_sale")).toBe("days");
    expect(guessUnit("page_load_ms")).toBe("ms");
    expect(guessUnit("net_sales_inr", { aggregation: "COUNT" })).toBe("count");
    expect(draftMetricFor({ table: "t", aggregation: "AVG", column: "units" }).displayName).toBe("Avg Units");
  });

  it("names read like the dictionary's, not like code (5-Oct: \"Units Per Bills (ratio)\")", () => {
    const perBill = draftMetricFor({ table: "agg_trading_day", aggregation: "SUM", column: "units", divideBy: { aggregation: "SUM", column: "bills" } });
    expect(perBill.displayName).toBe("Avg Units per Bill");
    const moneyPerBill = draftMetricFor({ table: "agg_trading_day", aggregation: "SUM", column: "discount_inr", divideBy: { aggregation: "SUM", column: "bills" } });
    expect(moneyPerBill.displayName).toBe("Avg Discount per Bill (₹)");
    const custom = draftMetricFor({
      table: "agg_trading_day",
      aggregation: "DERIVED",
      column: "avg_discount_per_bill",
      derived: { name: "Avg discount per bill", definition: "total discount ÷ bills", hash: "h", shape: {} },
    });
    expect(custom.displayName).toBe("Avg Discount per Bill");
  });

  it("renders a two-stage average, a having filter, a topK rank and a ratio in words", () => {
    const twoStage = draftMetricFor({
      table: "sales_sku_day",
      aggregation: "AVG",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["store_id"], aggregation: "SUM" },
    });
    expect(twoStage.name).toBe("avg_per_store_total_net_sales_inr");
    expect(twoStage.formulaDescription).toBe("SUM(net_sales_inr) per store_id on sales_sku_day, then AVG across the store_id groups");
    expect(twoStage.kind).toBe("simple");

    const having = draftMetricFor({
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "discount_inr",
      preAggregate: { groupBy: ["order_id"], having: { column: "net_sales_inr", aggregation: "SUM", op: "gt" } },
    });
    expect(having.kind).toBe("registry");
    expect(having.formulaDescription).toContain("over the order_id groups whose SUM(net_sales_inr) is above a threshold");

    const topK = draftMetricFor({
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "net_sales_inr",
      preAggregate: { groupBy: ["sku_id"], topK: { column: "units", aggregation: "SUM", direction: "desc" } },
    });
    expect(topK.formulaDescription).toContain("over the K sku_id groups with the highest SUM(units)");

    const ratio = draftMetricFor({
      table: "sales_sku_day",
      aggregation: "SUM",
      column: "discount_inr",
      divideBy: { column: "net_sales_inr", aggregation: "SUM" },
    });
    expect(ratio.name).toBe("discount_inr_per_net_sales_inr");
    expect(ratio.kind).toBe("ratio");
    expect(ratio.unit).toBe("ratio");
    expect(ratio.formulaDescription).toContain("divided by SUM(net_sales_inr)");
    expect(suggestName({ table: "inventory_snapshot", aggregation: "SUM", column: "stock_value_inr", latestOnly: true })).toBe("total_stock_value_inr_latest");
  });
});

describe("recordRawSpecUse — never throws, never rejects", () => {
  it("swallows a rejecting writer and reports it through onError", async () => {
    const onError = vi.fn();
    const record = makeRecordRawSpecUse(async () => {
      throw new Error("connection refused");
    }, onError);
    await expect(record({ call: base, question: "q" })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![1].key).toBe("sales_sku_day|SUM(discount_inr)");
  });

  it("swallows a writer that throws synchronously, and an onError hook that itself throws", async () => {
    const record = makeRecordRawSpecUse(
      () => {
        throw new Error("boom");
      },
      () => {
        throw new Error("hook boom");
      },
    );
    await expect(record({ call: base })).resolves.toBeUndefined();
  });

  it("does nothing for a named-metric call", async () => {
    const writer = vi.fn(async () => undefined);
    await makeRecordRawSpecUse(writer)({ call: { table: "x", metric: "y" } });
    expect(writer).not.toHaveBeenCalled();
  });

  it("a turn's scope names the question and the user; the agent loop re-labels its own calls and keeps both", async () => {
    expect(rawSpecUseScope()).toBeUndefined();
    const turn = { source: "workflow" as const, question: "Top 5 SKUs by units", userId: "u-1" };
    await withRawSpecUseContext(turn, async () => {
      expect(rawSpecUseScope()).toEqual(turn);
      // across an await, as the executor's call is
      await Promise.resolve();
      await withRawSpecUseSource("agent", async () => {
        await Promise.resolve();
        expect(rawSpecUseScope()).toEqual({ ...turn, source: "agent" });
      });
      // the workflow's scope is back once the loop's call returns
      expect(rawSpecUseScope()).toEqual(turn);
    });
    // with no turn in scope the engine is still named
    await withRawSpecUseSource("agent", async () => expect(rawSpecUseScope()).toEqual({ source: "agent" }));
  });

  it("the real ledger resolves without a database (this container has none) and reads its context scope", async () => {
    // With DATABASE_URL unset the lazy @workspace/db import throws; with one
    // set and unreachable the insert fails. Either way the promise resolves.
    await expect(recordRawSpecUseAndWait({ call: base })).resolves.toBeUndefined();
    await expect(
      withRawSpecUseContext({ source: "tile", question: "tile refresh", userId: "u" }, () => recordRawSpecUseAndWait({ call: base })),
    ).resolves.toBeUndefined();
  });
});
