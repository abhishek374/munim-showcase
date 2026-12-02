/**
 * Prod WhatsApp, 9-Oct-2026: "Sales for yesterday and top selling product of
 * the day compared with last month share?" ran sku_net_sales by product_title
 * over the last 1 day AND over the last complete month. The month result was
 * folded in as a column with the SAME header as the primary measure ("SKU Net
 * Sales (₹)"), so each row's yesterday figure was overwritten by September's:
 * the card showed yesterday's products and order but September's rupees.
 * The fold must give each period its own header (or not fold at all).
 * Offline, no model call.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";

const at = await import("./answer-table.js");

type Row = Record<string, unknown>;
const N = 40;
const names = Array.from({ length: N }, (_, i) => `Product ${String(i + 1).padStart(2, "0")}`);
// yesterday: Product 01 sells most (₹26,800 … falling); September: the order runs the other way, ~10x larger
const dayRows: Row[] = names.map((p, i) => ({ product_title: p, value: 26800 - i * 500 }));
const monthRows: Row[] = names.map((p, i) => ({ product_title: p, value: 100000 + i * 5000 + 0.74 }));

const day = {
  label: "SKU net sales by product, yesterday",
  call: { table: "sales_sku_day", metric: "sku_net_sales", dimension: ["product_title"], dateRange: { lastNDays: 1 } },
  status: "ok" as const,
  series: dayRows,
  ranked: true,
  window: { start: "2026-10-08", end: "2026-10-08" },
};
const month = {
  label: "SKU net sales by product, last month",
  call: { table: "sales_sku_day", metric: "sku_net_sales", dimension: ["product_title"], dateRange: { calendarMonths: 1 } },
  status: "ok" as const,
  series: [...monthRows].sort((a, b) => (b["value"] as number) - (a["value"] as number)),
  ranked: true,
  window: { start: "2026-09-01", end: "2026-09-30" },
};
const reading = { question: "Sales for yesterday and top selling product of the day compared with last month share?" };

describe("same metric over two periods folded into one answer table (prod WhatsApp, 9-Oct)", () => {
  const t = at.answerTableFor([day, month] as never[], reading)!;

  it("builds on the 1-day result and folds the month in", async () => {
    expect(t).not.toBeNull();
    expect(t.index).toBe(0);
    if (process.env.ANSWER_TABLE_DUMP) (await import("node:fs")).writeFileSync(process.env.ANSWER_TABLE_DUMP, JSON.stringify({ columns: t.columns, rows: t.rows }, null, 1));
  });

  const sep = "SKU Net Sales (₹) · Sep 2026 daily avg";

  it("column headers are unique: the day, September per day, and each period's share", () => {
    expect(t.columns).toEqual(["Product Title", "SKU Net Sales (₹) · 8 Oct 2026", sep, "Share · 8 Oct 2026", "Share · Sep 2026", "Note"]);
    expect(t.measure.header).toBe("SKU Net Sales (₹) · 8 Oct 2026");
  });

  it("the primary column keeps yesterday's figures, in yesterday's ranking; September is per day; shares of each period's whole total", () => {
    const h = t.measure.header;
    const top = t.rows.slice(0, 10);
    expect(top.map((r) => r["Product Title"])).toEqual(names.slice(0, 10));
    expect(top.map((r) => r[h])).toEqual(dayRows.slice(0, 10).map((r) => `₹${(r["value"] as number).toLocaleString("en-IN")}`));
    // ₹1,00,000.74 over 30 September days
    expect(top[0]![sep]).toBe("₹3,333.36");
    // ₹26,800 of ₹6,82,000 (all 40 products) yesterday; ₹1,00,000.74 of ₹79,00,029.6 in September
    expect(top[0]!["Share · 8 Oct 2026"]).toBe("3.9%");
    expect(top[0]!["Share · Sep 2026"]).toBe("1.3%");
  });

  it("the remainder row: its range in the primary column, its per-day range, its combined shares", () => {
    const rest = t.rows.at(-1)!;
    expect(rest["Product Title"]).toBe("30 other products");
    expect(String(rest[t.measure.header])).toBe("₹7,300–₹21,800, median ₹14,550");
    expect(rest[sep]).toBe("₹5,000.02–₹9,833.36");
    // ₹4,36,500 of ₹6,82,000; ₹66,75,022.2 of ₹79,00,029.6
    expect(rest["Share · 8 Oct 2026"]).toBe("64%");
    expect(rest["Share · Sep 2026"]).toBe("84.5%");
  });
});

describe("same-length windows keep raw values, no shares", () => {
  it("last 7 days vs the 7 days before: raw totals, each headed by its dates", () => {
    const week = { ...day, call: { ...day.call, dateRange: { lastNDays: 7 } }, window: { start: "2026-10-02", end: "2026-10-08" } };
    const prior = { ...month, call: { ...month.call, dateRange: { lastNDays: 7, offsetDays: 7 } }, window: { start: "2026-09-25", end: "2026-10-01" } };
    const t = at.answerTableFor([week, prior] as never[], reading)!;
    expect(t.columns.filter((c) => c !== "Note")).toEqual(["Product Title", "SKU Net Sales (₹) · 2 – 8 Oct 2026", "SKU Net Sales (₹) · 25 Sep – 1 Oct 2026"]);
    expect(t.rows[0]!["SKU Net Sales (₹) · 25 Sep – 1 Oct 2026"]).toBe("₹1,00,000.74");
  });
});

describe("a rate is never averaged per day or shared", () => {
  it("discount rate yesterday vs September: raw rates, no shares", () => {
    const rate = (x: typeof day | typeof month, f: (i: number) => number) => ({ ...x, call: { ...x.call, metric: "sku_discount_rate_pct" }, series: names.map((p, i) => ({ product_title: p, value: f(i) })) });
    const t = at.answerTableFor([rate(day, (i) => 30 - i * 0.5), rate(month, (i) => 10 + i * 0.25)] as never[], { question: "top products by discount rate yesterday vs last month" })!;
    expect(t.columns.some((c) => /^Share/.test(c) || /daily avg/.test(c))).toBe(false);
    const sepCol = t.columns.find((c) => /Sep 2026/.test(c))!;
    expect(sepCol).toBeDefined();
    expect(t.rows[0]![sepCol]).toBe("10%");
  });
});

describe("tied rows keep the primary period's figure", () => {
  it("a run of tied products is one row with the 1-day figure, the per-day and share columns summed", () => {
    const tied = { ...day, series: dayRows.map((r, i) => ({ ...r, value: i < 5 ? 30000 : (r["value"] as number) })) };
    const t = at.answerTableFor([tied, month] as never[], reading)!;
    expect(new Set(t.columns).size).toBe(t.columns.length);
    expect(t.rows[0]![t.measure.header]).toBe("₹30,000");
    expect(t.rows[0]!["Note"]).toBe("5 products tied at ₹30,000");
    // Products 01-05 in September: ₹5,50,003.7 over 30 days
    expect(t.rows[0]!["SKU Net Sales (₹) · Sep 2026 daily avg"]).toBe("₹18,333.46");
  });
});

describe("a fold whose header cannot be made distinct is skipped", () => {
  it("same metric, same period, no window: not folded, headers unique", () => {
    const strip = ({ window: _w, ...r }: typeof day) => r;
    const twin = { ...strip(day), series: dayRows.map((r) => ({ ...r, value: (r["value"] as number) + 1 })) };
    const t = at.answerTableFor([strip(day), twin] as never[], reading)!;
    expect(new Set(t.columns).size).toBe(t.columns.length);
    expect(t.folded).toEqual([]);
    expect(t.rows[0]![t.measure.header]).toBe("₹26,800");
  });
});
