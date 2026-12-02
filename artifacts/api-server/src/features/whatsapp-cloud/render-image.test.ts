/**
 * The image renderer. Pure — takes an AskResult-shaped object, returns a PNG
 * buffer + caption or null. Asserting on drawn pixels would be brittle, so
 * these check the contract render-image.ts promises: when it draws, what it
 * draws from (table beats chart, row/column caps, caption truncation), and
 * when it correctly declines (prose-only) so the caller falls back to text.
 */
import { describe, expect, it } from "vitest";
import type { AskResult } from "../ask/ask-service.js";
import {
  brandMark,
  columnWidths,
  friendlyWindow,
  isDrawable,
  safeGlyphs,
  shortPeriods,
  hasVisual,
  initialsOf,
  parseCellNumber,
  planHeader,
  planStats,
  planTable,
  renderAnswerImage,
  tidyMoneyText,
  WA_IMAGE_CAPTION_LIMIT,
} from "./render-image.js";
import { createCard, CARD_W, FONT_MONO, PAD, T, font } from "../pulse/card-canvas.js";
import { tilesHeight, wrapText } from "../pulse/card-blocks.js";

const answer = (over: Partial<AskResult>): AskResult =>
  ({
    answer: "",
    confidence: "high",
    sourceFunction: "test",
    grain: "day",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "n/a", dateRange: "n/a", filters: "none", joinPath: "n/a" },
    spec: {} as AskResult["spec"],
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
    ...over,
  }) as AskResult;

/** A real (if tiny) PNG signature — the only structural thing worth asserting on a Buffer. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("hasVisual", () => {
  it("is false for a prose-only answer", () => {
    expect(hasVisual(answer({ answer: "It went up." }))).toBe(false);
  });

  it("is true for a table", () => {
    expect(hasVisual(answer({ tableData: [{ store: "Koramangala", sales: 100 }] }))).toBe(true);
  });

  it("is true for a chart", () => {
    expect(hasVisual(answer({ chartData: [{ label: "Mon", value: 1 }] }))).toBe(true);
  });

  it("is false for an empty table or chart array", () => {
    expect(hasVisual(answer({ tableData: [], chartData: [] }))).toBe(false);
  });
});

describe("renderAnswerImage", () => {
  it("returns null for a prose-only answer — the caller's cue to render text instead", () => {
    expect(renderAnswerImage(answer({ answer: "Revenue was ₹4.2L." }))).toBeNull();
  });

  it("draws a PNG for a table and carries the prose as a formatted caption", () => {
    const result = renderAnswerImage(
      answer({
        answer: "Koramangala led at ₹16.0L.",
        tableData: [
          { store: "Koramangala", sales: 1_600_000 },
          { store: "Indiranagar", sales: 1_380_000 },
        ],
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(result!.caption).toBe("Koramangala led at *₹16.0L*.");
  });

  it("draws a PNG for a chart when there is no table", () => {
    const result = renderAnswerImage(
      answer({
        answer: "Monday led the week.",
        chartData: [
          { label: "Monday", value: 120 },
          { label: "Tuesday", value: 90 },
        ],
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it("prefers the table when an answer somehow carries both", () => {
    // Not asserting on pixels — just that it doesn't throw picking between
    // them, and that a table-shaped and chart-shaped answer both render.
    const withBoth = renderAnswerImage(
      answer({
        tableData: [{ store: "A", sales: 1 }],
        chartData: [{ label: "A", value: 1 }],
      }),
    );
    expect(withBoth).not.toBeNull();
  });

  it("truncates a caption longer than WhatsApp's image-caption limit", () => {
    const longAnswer = "x".repeat(WA_IMAGE_CAPTION_LIMIT + 200);
    const result = renderAnswerImage(answer({ answer: longAnswer, tableData: [{ a: 1 }] }));

    expect(result!.caption.length).toBe(WA_IMAGE_CAPTION_LIMIT);
    expect(result!.caption.endsWith("…")).toBe(true);
  });

  it("renders without throwing for a wide table (more columns than the display cap)", () => {
    const wideRow: Record<string, number> = {};
    for (let i = 0; i < 10; i++) wideRow[`col${i}`] = i;
    const result = renderAnswerImage(answer({ tableData: [wideRow] }));
    expect(result!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it("renders without throwing for a long table (more rows than the display cap)", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ store: `Store ${i}`, sales: i * 1000 }));
    const result = renderAnswerImage(answer({ tableData: rows }));
    expect(result!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it("gives an empty caption, not a throw, when the answer has no prose", () => {
    const result = renderAnswerImage(answer({ answer: "", tableData: [{ a: 1 }] }));
    expect(result!.caption).toBe("");
  });
});

// A real PilotStore answer (Sep 2026), trimmed to four rows plus answer-table's remainder.
const topProducts = [
  { Product: "DIY Block Set Super Hero", "Net sales": "₹2,67,719.74", Note: "" },
  { Product: "DIY Kit - Marine Life", "Net sales": "₹1,39,470.02", Note: "" },
  { Product: "DIY Mini Floral Pot", "Net sales": "₹82,922.21", Note: "" },
  { Product: "Key Holder - 90's vibe", "Net sales": "₹27,434.79", Note: "" },
  { Product: "275 other products", "Net sales": "₹24.56–₹25,529.40, median ₹1,180.00", Note: "275 ranked" },
];

// The real two-period answer (dev-check turn 2), trimmed.
const twoPeriod = [
  { "Product Title": "DIY Block Set Super Hero", "SKU Net Sales (₹) · 1 Oct 2026": "₹19,627.04", "SKU Net Sales (₹) · Sep 2026 daily avg": "₹8,923.99", "Share · 1 Oct 2026": "26.2%", "Share · Sep 2026": "18.3%", Note: "" },
  { "Product Title": "DIY Block set Anime", "SKU Net Sales (₹) · 1 Oct 2026": "₹7,397.83", "SKU Net Sales (₹) · Sep 2026 daily avg": "₹3,704.54", "Share · 1 Oct 2026": "9.9%", "Share · Sep 2026": "7.6%", Note: "" },
  { "Product Title": "43 other products", "SKU Net Sales (₹) · 1 Oct 2026": "₹16.66–₹1,522.89, median ₹338.13", "SKU Net Sales (₹) · Sep 2026 daily avg": "₹3.21–₹1,072.59", "Share · 1 Oct 2026": "26.8%", "Share · Sep 2026": "13.7%", Note: "43 ranked" },
];

describe("parseCellNumber (the web table's reading of a formatted cell)", () => {
  it("reads rupees, compact units, percentages and plain numbers", () => {
    expect(parseCellNumber("₹2,67,719.74")).toBeCloseTo(267719.74);
    expect(parseCellNumber("₹2.68L")).toBeCloseTo(268000);
    expect(parseCellNumber("−₹71.0k")).toBeCloseTo(-71000);
    expect(parseCellNumber("12.5%")).toBe(12.5);
    expect(parseCellNumber(42)).toBe(42);
  });
  it("stays null for labels and ranges", () => {
    expect(parseCellNumber("Jayanagar")).toBeNull();
    expect(parseCellNumber("₹24.56–₹25,529.40")).toBeNull();
    expect(parseCellNumber("—")).toBeNull();
  });
});

describe("planTable", () => {
  it("right-aligns a rupee-string column and shows it compact, as the prose does", () => {
    const plan = planTable(topProducts);
    const net = plan.columns.find((c) => c.key === "Net sales")!;
    expect(net.numeric).toBe(true);
    expect(net.money).toBe(true);
    expect(plan.columns[0]!.numeric).toBe(false);
    expect(plan.rows[0]).toEqual(["DIY Block Set Super Hero", "₹2.68L"]);
    expect(plan.rows[2]![1]).toBe("₹82.9K");
  });

  it("keeps a mixed text column left-aligned", () => {
    const plan = planTable([
      { store: "A", status: "₹10", note: "ok" },
      { store: "B", status: "closed", note: "ok" },
    ]);
    expect(plan.columns.map((c) => c.numeric)).toEqual([false, false, false]);
  });

  it("drops a Note column that is empty except for the remainder, and turns the remainder into a footnote", () => {
    const plan = planTable(topProducts);
    expect(plan.droppedColumns).toEqual(["Note"]);
    expect(plan.columns.map((c) => c.key)).toEqual(["Product", "Net sales"]);
    expect(plan.rows).toHaveLength(4);
    expect(plan.rows.some((r) => r[0]!.includes("other products"))).toBe(false);
    // One numeric column: no column label needed; rupees whole, median dropped.
    expect(plan.footnote).toBe("275 other products · ₹25–₹25,529 · 275 ranked");
    expect(plan.remainder).toEqual({ count: 275, noun: "products" });
  });

  it("keeps a Note column that has content in body rows, and has no footnote without a remainder", () => {
    const plan = planTable([
      { Store: "A", Sales: 100, Note: "new" },
      { Store: "B", Sales: 90, Note: "" },
    ]);
    expect(plan.droppedColumns).toEqual([]);
    expect(plan.footnote).toBeNull();
  });

  it("labels a lone period column with its metric and a short period", () => {
    const plan = planTable([
      { Product: "A", "Net sales": "₹26,812.40", "Net sales · Sep 2026": "₹2,67,719.74" },
      { Product: "B", "Net sales": "₹9,420.00", "Net sales · Sep 2026": "₹1,39,470.02" },
    ]);
    expect(plan.columns[2]!.label).toBe("Net sales Sep");
    expect(plan.columns[2]!.numeric).toBe(true);
    expect(plan.caption).toBeNull();
  });


  it("names a shared metric once and labels its columns by short period", () => {
    const plan = planTable(twoPeriod);
    expect(plan.caption).toBe("SKU Net Sales (₹)");
    expect(plan.columns.map((c) => c.label)).toEqual(["Product Title", "1 Oct", "Sep daily avg", "Share 1 Oct", "Share Sep"]);
    expect(plan.columns.filter((c) => c.percent).map((c) => c.key)).toEqual(["Share · 1 Oct 2026", "Share · Sep 2026"]);
  });

  it("labels each footnote figure with its column", () => {
    expect(planTable(twoPeriod).footnote).toBe(
      "43 other products · 1 Oct ₹17–₹1,523 · Sep daily avg ₹3–₹1,073 · share 26.8% / 13.7% · 43 ranked",
    );
  });

  it("sizes numeric columns so a period header is never cut (two lines at most)", () => {
    const plan = planTable(twoPeriod);
    const ctx = createCard(1).ctx;
    const widths = columnWidths(ctx, plan, CARD_W - 2 * PAD);
    expect(widths.reduce((a, w) => a + w, 0)).toBeCloseTo(CARD_W - 2 * PAD);
    ctx.font = font(600, T.tableHead, FONT_MONO);
    plan.columns.forEach((c, i) => {
      if (!c.numeric) return;
      const lines = wrapText(ctx, c.label.toUpperCase(), widths[i]! - 14 + 0.5);
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const l of lines) expect(ctx.measureText(l).width).toBeLessThanOrEqual(widths[i]! - 14 + 0.5);
    });
  });
});

describe("friendly windows and glyphs", () => {
  it("formats the working window as a reader says it", () => {
    expect(friendlyWindow("2026-10-01 → 2026-10-01 · 2026-09-01 → 2026-09-30 (the last complete calendar month)")).toBe("1 Oct vs Sep 2026");
    expect(friendlyWindow("2026-09-01 → 2026-09-30 (the last complete calendar month)")).toBe("Sep 2026");
    expect(friendlyWindow("2026-10-01 → 2026-10-01")).toBe("1 Oct 2026");
    expect(friendlyWindow("2026-09-08 → 2026-09-14")).toBe("8–14 Sep 2026");
    expect(friendlyWindow("2025-12-01 → 2025-12-31 · 2026-01-01 → 2026-01-31")).toBe("Dec 2025 vs Jan 2026");
    expect(friendlyWindow("Sep 2026")).toBe("Sep 2026");
  });

  it("drops the year from column periods when all periods share or neighbour it", () => {
    expect(shortPeriods(["1 Oct 2026", "Sep 2026 daily avg"])).toEqual(["1 Oct", "Sep daily avg"]);
    expect(shortPeriods(["Dec 2025", "Jan 2026"])).toEqual(["Dec", "Jan"]);
    expect(shortPeriods(["Sep 2024", "Sep 2026"])).toEqual(["Sep 2024", "Sep 2026"]);
  });

  it("replaces glyphs the fonts lack", () => {
    expect(safeGlyphs("2026-10-01 → 2026-10-01")).toBe("2026-10-01 – 2026-10-01");
    expect(safeGlyphs("a ⊠ b")).toBe("a – b");
    expect(safeGlyphs("₹2.68L · Δ 5% … “ok”")).toBe("₹2.68L · Δ 5% … “ok”");
  });

  it("draws only supported characters in the header, tiles, labels and footnote of a real answer", () => {
    const result = answer({
      card: { title: "Daily Top Product Share vs Last Month", headline: "On 1 Oct 2026 → ₹75.0K, led by DIY Block Set Super Hero 🚀." },
      working: { metricName: "x", dateRange: "2026-10-01 → 2026-10-01 · 2026-09-01 → 2026-09-30 (the last complete calendar month)", filters: "", joinPath: "" },
      blocks: [{ kind: "stats", stats: [{ label: "Top SKU Sales (Yesterday) →", value: "₹19.6K" }] }],
      tableData: twoPeriod,
    });
    const header = planHeader(result, "g")!;
    const plan = planTable(twoPeriod);
    const stats = planStats(result, plan);
    const drawn = [
      header.title, header.meta, header.headline ?? "", header.mark ?? "",
      ...stats.flatMap((t) => [t.label, t.value, t.delta ?? ""]),
      plan.caption ?? "", plan.footnote ?? "",
      ...plan.columns.map((c) => c.label.toUpperCase()),
      ...plan.rows.flat(),
    ].join("");
    for (const ch of drawn) expect(isDrawable(ch), `U+${ch.codePointAt(0)!.toString(16)} ${ch}`).toBe(true);
    expect(header.meta).toBe("1 Oct vs Sep 2026");
  });
});

describe("tidyMoneyText", () => {
  it("rounds full-precision rupees in running text", () => {
    expect(tidyMoneyText("₹49.00–₹1,450.00, median ₹3,45,000.10")).toBe("₹49–₹1,450, median ₹3.45L");
  });
});

describe("planHeader", () => {
  it("uses the card contract's title and headline, with the period as the meta line", () => {
    const h = planHeader(
      answer({
        card: { title: "Top products by net sales", headline: "DIY Block Set Super Hero drove the most net sales at ₹2.68L" },
        working: { metricName: "net_sales", dateRange: "Sep 2026", filters: "none", joinPath: "n/a" },
      }),
    );
    expect(h).toEqual({
      mark: null,
      title: "Top products by net sales",
      meta: "Sep 2026",
      headline: "DIY Block Set Super Hero drove the most net sales at ₹2.68L",
    });
  });

  it("is null when the answer names neither a title nor a headline", () => {
    expect(planHeader(answer({}))).toBeNull();
  });

  it("carries the brand mark it is given", () => {
    expect(planHeader(answer({ card: { title: "Sales" } }), "lb")!.mark).toBe("lb");
  });
});

describe("brand mark", () => {
  it("takes lower-case initials from a brand name", () => {
    expect(initialsOf("PilotStore")).toBe("gg");
    expect(initialsOf("Little Box India")).toBe("lb");
    expect(initialsOf("Bloom")).toBe("b");
    expect(initialsOf("  ")).toBeNull();
    expect(initialsOf(undefined)).toBeNull();
  });

  it("is null outside a brand with no demo brand name — no other brand's mark", () => {
    const prev = process.env["MUNIM_CARD_BRAND"];
    delete process.env["MUNIM_CARD_BRAND"];
    try {
      expect(brandMark()).toBeNull();
      process.env["MUNIM_CARD_BRAND"] = "GG Gifts";
      expect(brandMark()).toBe("gg");
    } finally {
      if (prev === undefined) delete process.env["MUNIM_CARD_BRAND"];
      else process.env["MUNIM_CARD_BRAND"] = prev;
    }
  });

  it("renders with no mark and with a mark", () => {
    const a = answer({ card: { title: "Sales" }, tableData: topProducts });
    expect(renderAnswerImage(a, { mark: null })!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(renderAnswerImage(a, { mark: "gg" })!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });
});

describe("planStats", () => {
  it("prefers the answer's own stats block", () => {
    const tiles = planStats(
      answer({ blocks: [{ kind: "stats", stats: [{ label: "Net sales", value: "₹14.60L" }, { label: "Orders", value: "1,204" }] }] }),
      planTable(topProducts),
    );
    expect(tiles).toEqual([
      { label: "Net sales", value: "₹14.60L" },
      { label: "Orders", value: "1,204" },
    ]);
  });

  it("computes a labelled partial total, the top row and the entity count when there is a remainder", () => {
    const tiles = planStats(answer({}), planTable(topProducts));
    expect(tiles.map((t) => [t.label, t.value])).toEqual([
      ["Top 4 total", "₹5.18L"],
      ["Top", "₹2.68L"],
      ["Products", "279"],
    ]);
    expect(tiles[1]!.delta).toBe("DIY Block Set Super Hero");
  });

  it("calls a complete table's sum Total, and gives a rate column no total", () => {
    const whole = planStats(answer({}), planTable([{ s: "A", Sales: 60000 }, { s: "B", Sales: 40000 }]));
    expect(whole[0]).toEqual({ label: "Total", value: "1.00L" });
    const rate = planStats(answer({}), planTable([{ s: "A", "Conversion rate": "2.1%" }, { s: "B", "Conversion rate": "3.4%" }]));
    expect(rate.map((t) => t.label)).toEqual(["Top"]);
    expect(rate[0]!.value).toBe("3.4%");
  });

  it("shows the executor's whole-result total as Total, remainder included", () => {
    const tiles = planStats(answer({ tableTotal: { column: "Net sales", value: 1_459_960.18 } }), planTable(topProducts));
    expect(tiles[0]).toEqual({ label: "Total", value: "₹14.60L" });
    expect(tiles[1]!.label).toBe("Top");
  });

  it("ignores a whole-result total for a column the table does not show", () => {
    const tiles = planStats(answer({ tableTotal: { column: "Orders", value: 999 } }), planTable(topProducts));
    expect(tiles[0]!.label).toBe("Top 4 total");
  });

  it("never totals or leads with a share column", () => {
    const plan = planTable([
      { Product: "A", "Share · Sep 2026": "18.3%", "Net sales": "₹2,67,719.74" },
      { Product: "B", "Share · Sep 2026": "9.6%", "Net sales": "₹1,39,470.02" },
    ]);
    const share = plan.columns[1]!;
    expect(share.numeric && share.percent).toBe(true);
    expect(plan.values[0]![1]).toBe(18.3);
    const tiles = planStats(answer({}), plan);
    expect(tiles.map((t) => [t.label, t.value])).toEqual([
      ["Total", "₹4.07L"],
      ["Top", "₹2.68L"],
    ]);
  });

  it("is empty when the table has no numeric column", () => {
    expect(planStats(answer({}), planTable([{ a: "x", b: "y" }, { a: "z", b: "w" }]))).toEqual([]);
  });
});

describe("renderAnswerImage with header and stats", () => {
  it("draws a taller PNG when a header and stats strip sit above the table", () => {
    const plain = renderAnswerImage(answer({ tableData: topProducts }))!;
    const headed = renderAnswerImage(
      answer({ tableData: topProducts, card: { title: "Top products by net sales", headline: "Super Hero led." } }),
    )!;
    expect(headed.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(headed.png.readUInt32BE(20)).toBeGreaterThan(plain.png.readUInt32BE(20));
  });

  it("draws a chart answer with a header too", () => {
    const result = renderAnswerImage(
      answer({ card: { title: "Daily sales" }, chartData: [{ label: "Mon", value: 1 }, { label: "Tue", value: 2 }] }),
    );
    expect(result!.png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });
});

describe("stat tiles with long labels", () => {
  it("grow by a line for a two-line label, and stay as before by default", () => {
    const ctx = createCard(1).ctx;
    const tiles = [
      { label: "Yesterday Net Sales", value: "₹75.0K" },
      { label: "Top SKU Sales (Yesterday)", value: "₹19.6K" },
      { label: "Yesterday Top SKU Share", value: "26.2%" },
    ];
    expect(tilesHeight(ctx, tiles)).toBe(92);
    expect(tilesHeight(ctx, tiles, { labelLines: 2 })).toBe(112);
    expect(tilesHeight(ctx, [{ label: "Total", value: "₹1L" }], { labelLines: 2 })).toBe(92);
  });
});
