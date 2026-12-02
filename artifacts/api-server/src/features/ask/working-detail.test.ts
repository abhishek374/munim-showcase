import { describe, expect, it } from "vitest";
import { buildWorkingDetail, groundedWorking } from "./working-detail.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import type { MetricResult } from "./metric-tool.js";
import type { AskWorking } from "./ask-service.js";

/** A real dictionary metric, so the definition lookup exercises the layer. */
const realTable = Object.values(SEMANTIC_LAYER.tables).find((t) => t.metrics.some((m) => m.spec.kind !== "not_computable"))!;
const realMetric = realTable.metrics.find((m) => m.spec.kind !== "not_computable")!;

function res(partial: Partial<MetricResult> & { call: MetricResult["call"] }): MetricResult {
  return { status: "ok", label: "t", ...partial } as MetricResult;
}

describe("buildWorkingDetail", () => {
  it("carries the semantic layer's definition for a dictionary metric", () => {
    const entries = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name }, value: 123456 }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.metric).toBe(realMetric.displayName);
    expect(entries[0]!.definition).toBe(realMetric.formulaDescription);
    expect(entries[0]!.table).toBe(realTable.name);
    expect(entries[0]!.result).toContain("1,23,456");
  });

  it("groups an RCA-style scan of one metric into ONE row", () => {
    const calls = ["store_id", "category", "channel"].map((dim) =>
      res({
        call: { table: realTable.name, metric: realMetric.name, dimension: [dim] },
        series: [{ [dim]: "a", value: 1 }, { [dim]: "b", value: 2 }],
      }),
    );
    const entries = buildWorkingDetail(calls);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.conditions).toContain("grouped by store_id");
    expect(entries[0]!.conditions).toContain("grouped by category");
    expect(entries[0]!.result).toMatch(/6 rows across 3 queries/);
  });

  it("two different metrics make two rows", () => {
    const other = realTable.metrics.filter((m) => m.spec.kind !== "not_computable")[1];
    const entries = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name }, value: 1 }),
      res({ call: { table: realTable.name, metric: other?.name ?? "other" }, value: 2 }),
    ]);
    expect(entries).toHaveLength(2);
  });

  it("resolves the window from returned dates instead of echoing the request", () => {
    const entries = buildWorkingDetail([
      res({
        call: { table: realTable.name, metric: realMetric.name, dateRange: { lastNDays: 7 } },
        series: [
          { date: "2026-08-02", value: 1 },
          { date: "2026-08-08", value: 2 },
        ],
      }),
    ]);
    expect(entries[0]!.window).toBe("2026-08-02 → 2026-08-08");
  });

  it("words the requested window when no rows carry dates", () => {
    const latest = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name, dateRange: { lastNDays: 1 } }, value: 9 }),
    ]);
    expect(latest[0]!.window).toBe("Latest day on record");
    const mtd = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name, dateRange: { mtd: true } }, value: 9 }),
    ]);
    expect(mtd[0]!.window).toBe("Month to date");
  });

  it("words a shifted window (the same-day-last-week baseline) with the resolved date when the executor has it", () => {
    const shifted = buildWorkingDetail([
      res({
        call: { table: realTable.name, metric: realMetric.name, dateRange: { lastNDays: 1, offsetDays: 7 } },
        value: 9,
        window: { start: "2026-08-25", end: "2026-08-25" },
      }),
    ]);
    expect(shifted[0]!.window).toBe("Same day last week, 2026-08-25");
    const unresolved = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name, dateRange: { lastNDays: 7, offsetPeriods: 1 } }, value: 9 }),
    ]);
    expect(unresolved[0]!.window).toBe("Last 7d shifted 7 days earlier");
  });

  it("shows filters as readable conditions and refusals with their reason", () => {
    const entries = buildWorkingDetail([
      res({
        call: {
          table: realTable.name,
          metric: realMetric.name,
          filters: [{ column: "store_id", op: "eq", value: "s6" }],
        },
        status: "NOT_COMPUTABLE",
        reason: "unknown column: customer_type",
      }),
    ]);
    expect(entries[0]!.conditions).toBe("store_id = s6");
    expect(entries[0]!.result).toBe("Not computable — unknown column: customer_type");
  });

  it("returns nothing when nothing executed", () => {
    expect(buildWorkingDetail([])).toEqual([]);
  });

  it("says every row came back when the calls carried no filter", () => {
    const entries = buildWorkingDetail([
      res({ call: { table: realTable.name, metric: realMetric.name }, value: 120 }),
    ]);
    expect(entries[0]!.conditions).toBe("No filter — every row in the window was returned");
  });

  it("discloses the rows a breakdown dropped for a NULL key", () => {
    const entries = buildWorkingDetail([
      res({
        call: { table: realTable.name, metric: realMetric.name, dimension: ["character_ip"] },
        series: [{ character_ip: "Disney", value: 13 }],
        nullDropped: { rows: 56, value: 52, byDimension: { character_ip: 56 } },
      }),
    ]);
    expect(entries[0]!.result).toContain("52 excluded — no character_ip on record");
  });
});

/**
 * 27-Sep-2026 (eval run 2026-09-27-standing-context, ctrl-01-r3): the answer
 * said Gross Margin was 35.7% and the drawer beside it said "0.36 %". The
 * data service returns a ratio metric as a 0–1 fraction and a registry
 * metric in percent points, both under the unit "%"; the drawer printed
 * whichever came back. Each value below is on the scale the data service
 * returns that metric on (run against data/v3, 27-Sep-2026).
 */
describe("the Result cell of a percentage metric", () => {
  const metricOn = (tableKey: string, name: string) => {
    const table = SEMANTIC_LAYER.tables[tableKey]!;
    return { table: table.name, def: table.metrics.find((m) => m.name === name)! };
  };
  const resultFor = (tableKey: string, name: string, value: number): string => {
    const { table } = metricOn(tableKey, name);
    return buildWorkingDetail([res({ call: { table, metric: name, dateRange: { lastNDays: 1 } }, value })])[0]!.result;
  };

  it("a ratio metric returned as a fraction reads in percent, as the answer states it", () => {
    expect(metricOn("v4_trading_day", "gross_margin_pct").def.spec).toMatchObject({ kind: "ratio" });
    expect(resultFor("v4_trading_day", "gross_margin_pct", 0.357)).toBe("35.7%");
    expect(resultFor("fact_web_event", "website_conversion_rate", 0.069864360629286)).toBe("6.99%");
  });

  it("a ratio metric whose spec already scales by 100 is not scaled twice", () => {
    expect(metricOn("sales_sku_day", "sku_discount_rate_pct").def.spec).toMatchObject({ kind: "ratio", scale: 100 });
    expect(resultFor("sales_sku_day", "sku_discount_rate_pct", 17.78501621308594)).toBe("17.79%");
  });

  it("a registry metric already in percent points is left alone, however small the value", () => {
    expect(resultFor("v4_input_metrics", "conversion_rate", 23.325935343000996)).toBe("23.33%");
    // 0.17% of ranged pairs are out of stock — a "value below 1 is a fraction" guess would print 17.15%.
    expect(resultFor("v4_inventory_snapshot", "stockout_rate", 0.17152658662092624)).toBe("0.17%");
  });

  it("a rupee metric is unchanged", () => {
    expect(metricOn("v4_trading_day", "net_sales").def.unit).toBe("INR");
    expect(resultFor("v4_trading_day", "net_sales", 5350728)).toBe("53,50,728 INR");
    expect(resultFor("v4_trading_day", "net_sales", 0.357)).toBe("0.36 INR");
  });

  it("an ad-hoc formula has no unit and is never scaled", () => {
    const entries = buildWorkingDetail([
      res({ call: { table: "sales_sku_day", rawSpec: { table: "sales_sku_day", aggregation: "AVG", column: "discount_inr" } }, value: 0.357 }),
    ]);
    expect(entries[0]!.result).toBe("0.36");
  });

  it("every percentage metric's scale is one the spec declares: a ratio scaled by 1 or 100, a registry function or a baked column", () => {
    const odd: string[] = [];
    for (const [key, table] of Object.entries(SEMANTIC_LAYER.tables)) {
      for (const m of table.metrics) {
        if (m.unit.trim() !== "%" || m.spec.kind === "not_computable") continue;
        const known =
          m.spec.kind === "ratio" ? [undefined, 1, 100].includes(m.spec.scale) : m.spec.kind === "registry" || m.spec.kind === "simple";
        if (!known) odd.push(`${key}.${m.name}`);
      }
    }
    expect(odd).toEqual([]);
  });
});

/**
 * Fix 2 (live, 8-Sep): "how many SKUs have 'bottle' in their name?" ran ONE
 * call with no filter — the planner has no substring filter, so all 120 SKUs
 * came back and the answer model counted the matches while writing. The
 * answer was right; `working.filters` claimed `sku_name contains "Bottle"`,
 * a server-side filter that never executed, and that claim is what the next
 * turn replays as "the real scope".
 */
describe("groundedWorking", () => {
  const invented: AskWorking = {
    metricName: "SKU count",
    dateRange: "All time",
    filters: 'sku_name contains "Bottle"',
    joinPath: "dim_sku",
  };

  it("replaces an invented filter with the executed call's own account", () => {
    const w = groundedWorking(
      [
        res({
          call: { table: "products", rawSpec: { table: "dim_sku", aggregation: "COUNT_DISTINCT", column: "sku_id" }, dimension: ["sku_name"] },
          series: [{ sku_name: "Steel Bottle", value: 1 }],
        }),
      ],
      invented,
    );
    expect(w.filters).not.toContain("contains");
    expect(w.filters).toContain("grouped by sku_name");
    expect(w.filters).toContain("no filter — every row was returned");
    expect(w.joinPath).toBe("n/a");
  });

  it("keeps the real filters when the calls really carried them", () => {
    const w = groundedWorking(
      [
        res({
          call: { table: realTable.name, metric: realMetric.name, filters: [{ column: "store_id", op: "eq", value: "s6" }], dateRange: { lastNDays: 7 } },
          value: 5,
        }),
      ],
      invented,
    );
    expect(w.filters).toBe("store_id = s6");
    expect(w.dateRange).toBe("Last 7 days");
    expect(w.metricName).toBe(realMetric.displayName);
  });

  it("reports the join that actually ran", () => {
    const w = groundedWorking(
      [
        res({
          call: { table: "order_lines", metric: realMetric.name, dimension: ["character_ip"] },
          series: [{ character_ip: "Disney", value: 1 }],
          joins: [{ table: "dim_sku", on: "sku_id", select: ["character_ip"] }],
        }),
      ],
      invented,
    );
    expect(w.joinPath).toBe("order_lines → dim_sku on sku_id (for character_ip)");
  });

  it("leaves the model's account alone when nothing executed", () => {
    expect(groundedWorking([], invented)).toEqual(invented);
    expect(groundedWorking([res({ call: { table: "t", metric: "m" }, status: "error", reason: "boom" })], invented)).toEqual(invented);
  });
});

describe("session upload tables in the drawer (T11)", () => {
  const promo = {
    table: "upload_0123456789ab",
    name: "promo-list.xlsx",
    hash: "h",
    rowCount: 312,
    columns: [
      { name: "SKU", type: "VARCHAR" },
      { name: "Target", type: "DOUBLE" },
    ],
    expiresAt: "2099-01-01T00:00:00Z",
    objectPath: "/bucket/private/ask-attachments/u1/a",
  };
  const valueFrom = { upload: promo.table, column: "SKU" };

  it("a valueFrom filter reads as the count of values of the file's column, never the ids", () => {
    const entries = buildWorkingDetail(
      [res({ call: { table: realTable.name, metric: realMetric.name, filters: [{ column: "sku_id", op: "in", valueFrom }] }, value: 1 })],
      [promo],
    );
    expect(entries[0]!.conditions).toBe('sku_id in the 312 values of column SKU of "promo-list.xlsx"');
    // Without the upload list (an older transcript) it still names the upload column rather than printing "undefined".
    const bare = buildWorkingDetail([res({ call: { table: realTable.name, metric: realMetric.name, filters: [{ column: "sku_id", op: "in", valueFrom }] }, value: 1 })]);
    expect(bare[0]!.conditions).toBe("sku_id in the values of column SKU of upload_0123456789ab");
  });

  it("a rawSpec over an upload names the file as the table", () => {
    const entries = buildWorkingDetail(
      [res({ call: { table: promo.table, rawSpec: { table: promo.table, aggregation: "SUM", column: "Target" } }, value: 4200 })],
      [promo],
    );
    expect(entries[0]!.table).toBe('"promo-list.xlsx" (attached table)');
    expect(entries[0]!.definition).toContain('on "promo-list.xlsx" (attached table)');
    expect(entries[0]!.metric).toBe("SUM(Target)");
  });

  it("groundedWorking's filters carry the same wording", () => {
    const model: AskWorking = { metricName: "x", dateRange: "y", filters: "z", joinPath: "n/a" };
    const w = groundedWorking(
      [res({ call: { table: realTable.name, metric: realMetric.name, filters: [{ column: "sku_id", op: "in", valueFrom }] }, value: 1 })],
      model,
      [promo],
    );
    expect(w.filters).toBe('sku_id in the 312 values of column SKU of "promo-list.xlsx"');
  });
});

describe("dependent plan steps in the drawer (T7)", () => {
  const ranking: MetricResult["call"] = {
    table: "sales_sku_day",
    metric: "sku_net_sales",
    dimension: ["sku_id"],
    dateRange: { lastNDays: 30 },
    topKByChange: { compareOffsetDays: 30, direction: "increase", k: 5 },
  };
  const dependent: MetricResult["call"] = {
    table: "v4_inventory_snapshot",
    metric: "days_of_cover",
    dimension: ["sku_id"],
    filters: [{ column: "sku_id", op: "in", valueFrom: { call: 0, column: "sku_id" } }],
  };
  const gathered = [
    res({ call: ranking, series: [{ sku_id: "sku-a", value: 9, prior: 3, change: 6 }] }),
    res({ call: dependent, series: [{ sku_id: "sku-a", value: 41 }], resolvedFrom: { call: 0, count: 5 } }),
  ];

  it("a dependent filter reads as the count of values the step returned and how that step chose them — never the ids", () => {
    const entries = buildWorkingDetail(gathered);
    expect(entries).toHaveLength(2);
    expect(entries[1]!.conditions).toBe("sku_id in the 5 values step 1 returned (top 5 by SKU Net Sales (₹) growth) · grouped by sku_id");
    expect(entries[1]!.conditions).not.toContain("sku-a");
    // The ranking step's own row is unchanged.
    expect(entries[0]!.conditions).toBe("grouped by sku_id · no filter — every row was returned");
  });

  it("names a rawSpec topK step by its rank, and a plain step by its metric and breakdown; without resolvedFrom it omits the count", () => {
    const topK: MetricResult["call"] = {
      table: "v4_trading_day",
      rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "bills", preAggregate: { groupBy: ["store_id"], topK: { column: "bills", aggregation: "SUM", direction: "desc", k: 3 } } },
      dimension: ["store_id"],
      dateRange: { lastNDays: 1 },
    };
    const atThose: MetricResult["call"] = {
      table: "v4_trading_day",
      metric: "avg_bill_value",
      filters: [{ column: "store_id", op: "in", valueFrom: { call: 0, column: "store_id" } }],
      dateRange: { lastNDays: 1 },
    };
    const byRank = buildWorkingDetail([res({ call: topK, series: [{ store_id: "s1", value: 1 }] }), res({ call: atThose, value: 812, resolvedFrom: { call: 0, count: 3 } })]);
    expect(byRank[1]!.conditions).toBe("store_id in the 3 values step 1 returned (top 3 by SUM(bills))");
    // The ranking step's own name: a group filter has no inner aggregation, and
    // read "SUM across per-store_id undefined(bills)" on prod (28-Sep-2026).
    expect(byRank[0]!.metric).toBe("SUM(bills) of the top 3 store_id by SUM(bills)");
    expect(byRank[0]!.definition).toBe(
      "Ad-hoc formula: ranks store_id by SUM(bills) and keeps the top 3, then takes SUM of bills over their rows — composed for this question, not a dictionary metric.",
    );
    // …and the working line the answer shows is built from the same name.
    const shown = groundedWorking([res({ call: topK, series: [{ store_id: "s1", value: 1 }] })], { metricName: "x", dateRange: "y", filters: "z", joinPath: "n/a" });
    expect(shown.metricName).toBe("SUM(bills) of the top 3 store_id by SUM(bills)");
    const plain = buildWorkingDetail([res({ call: { table: "v4_trading_day", metric: "bills", dimension: ["store_id"] }, series: [{ store_id: "s1", value: 1 }] }), res({ call: atThose, value: 812 })]);
    expect(plain[1]!.conditions).toBe("store_id in the values step 1 returned (Bills by store_id)");
  });

  it("names a threshold formula by its threshold, and a two-stage average as before — never 'undefined'", () => {
    const raw = (preAggregate: NonNullable<NonNullable<MetricResult["call"]["rawSpec"]>["preAggregate"]>): MetricResult["call"] => ({
      table: "sales_line",
      rawSpec: { table: "sales_line", aggregation: "SUM", column: "discount_inr", preAggregate },
    });
    const having = buildWorkingDetail([res({ call: raw({ groupBy: ["txn_id"], having: { column: "net_sales_inr", aggregation: "SUM", op: "gt", value: 2000 } }), value: 5 })])[0]!;
    expect(having.metric).toBe("SUM(discount_inr) of the txn_id whose SUM(net_sales_inr) is above 2000");
    const both = buildWorkingDetail([
      res({ call: raw({ groupBy: ["sku_id"], having: { column: "units", aggregation: "SUM", op: "gte", value: 10 }, topK: { column: "units", aggregation: "SUM", direction: "asc", k: 5 } }), value: 5 }),
    ])[0]!;
    expect(both.metric).toBe("SUM(discount_inr) of the bottom 5 sku_id by SUM(units)");
    expect(both.definition).toContain("keeps the sku_id whose SUM(units) is at least 10, then ranks them by SUM(units) and keeps the bottom 5, then takes SUM of discount_inr");
    const average = buildWorkingDetail([res({ call: { table: "sales_line", rawSpec: { table: "sales_line", aggregation: "AVG", column: "net_sales_inr", preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" } } }, value: 5 })])[0]!;
    expect(average.metric).toBe("AVG across per-txn_id SUM(net_sales_inr)");
    for (const e of [having, both, average]) expect(`${e.metric} ${e.definition}`).not.toContain("undefined");
  });

  it("groundedWorking's filters carry the same wording", () => {
    const model: AskWorking = { metricName: "x", dateRange: "y", filters: "z", joinPath: "n/a" };
    const w = groundedWorking(gathered, model);
    expect(w.filters).toContain("sku_id in the 5 values step 1 returned (top 5 by SKU Net Sales (₹) growth)");
    expect(w.metricName).toContain("Days of Cover");
  });
});
