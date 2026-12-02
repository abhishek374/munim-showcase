/**
 * Decorations re-attach from executed series to answer tables by cell-value
 * match — the model never carries them (a mangled URL is worse than none).
 */
import { describe, expect, it } from "vitest";
import { decorationIndex, decorateRows, decorateAnswerTables, decorationsRequested } from "./answer-decorations.js";
import type { MetricResult } from "./metric-tool.js";
import type { AskResult } from "./ask-service.js";

const IMG = "https://cdn.example.com/bearista.png";

function okResult(series: Record<string, unknown>[]): MetricResult {
  return { call: {} as MetricResult["call"], status: "ok", series, label: "t" };
}

describe("decorationIndex", () => {
  it("indexes decorations by every string cell of the row, lowercased", () => {
    const idx = decorationIndex([
      okResult([{ sku_name: "Bearista Cup", value: 12, _image: IMG }]),
    ]);
    expect(idx.get("bearista cup")).toEqual({ _image: IMG });
  });

  it("ignores rows without decorations, failed results, and empty urls", () => {
    const idx = decorationIndex([
      okResult([{ sku_name: "Plain", value: 1 }]),
      okResult([{ sku_name: "Missing", value: 2, _image: "" }]),
      { call: {} as MetricResult["call"], status: "error", label: "x" },
    ]);
    expect(idx.size).toBe(0);
  });

  it("keeps the first writer when two rows share a printable value", () => {
    const idx = decorationIndex([
      okResult([
        { sku_name: "Twin", value: 1, _image: IMG },
        { sku_name: "Twin", value: 2, _image: "https://cdn.example.com/other.png" },
      ]),
    ]);
    expect(idx.get("twin")).toEqual({ _image: IMG });
  });
});

describe("decorateRows", () => {
  it("matches by any string cell and fills misses so the key set stays uniform", () => {
    const idx = decorationIndex([okResult([{ sku_name: "Bearista Cup", value: 1, _image: IMG }])]);
    const rows: Record<string, string | number>[] = [
      { "#": 1, SKU: "Bearista Cup", Units: 366 },
      { "#": 2, SKU: "Unknown Thing", Units: 12 },
    ];
    expect(decorateRows(rows, idx)).toBe(true);
    expect(rows[0]!["_image"]).toBe(IMG);
    // the validator's format contract: every row carries the key
    expect(rows[1]!["_image"]).toBe("");
  });

  it("leaves rows untouched when nothing matches", () => {
    const idx = decorationIndex([okResult([{ sku_name: "Bearista Cup", value: 1, _image: IMG }])]);
    const rows = [{ Store: "Jayanagar", Sales: 100 }];
    expect(decorateRows(rows, idx)).toBe(false);
    expect(Object.keys(rows[0]!)).toEqual(["Store", "Sales"]);
  });
});

describe("decorateAnswerTables", () => {
  it("decorates flat tableData and table blocks, not charts", () => {
    const result = {
      tableData: [{ SKU: "Bearista Cup", Units: 366 }],
      chartData: [{ label: "Bearista Cup", value: 366 }],
      blocks: [
        { kind: "table", title: "T", rows: [{ SKU: "Bearista Cup", Units: 366 }] },
        { kind: "chart", title: "C", chartType: "bar", data: [{ label: "Bearista Cup", value: 366 }] },
      ],
    } as unknown as AskResult;
    decorateAnswerTables(
      result,
      [okResult([{ sku_name: "Bearista Cup", value: 366, _image: IMG }])],
      "top sellers with images",
    );
    expect(result.tableData![0]!["_image"]).toBe(IMG);
    const tableBlock = result.blocks![0] as { rows: Record<string, unknown>[] };
    expect(tableBlock.rows[0]!["_image"]).toBe(IMG);
    expect(result.chartData![0]).toEqual({ label: "Bearista Cup", value: 366 });
  });

  it("is a no-op when the question never asked for images (on-request, 31-Aug)", () => {
    const result = { tableData: [{ SKU: "Bearista Cup", Units: 366 }] } as unknown as AskResult;
    decorateAnswerTables(
      result,
      [okResult([{ sku_name: "Bearista Cup", value: 366, _image: IMG }])],
      "top sellers by units last 7 days",
    );
    expect(Object.keys(result.tableData![0]!)).toEqual(["SKU", "Units"]);
  });
});

describe("decorationsRequested", () => {
  it.each(["show images too", "with product photos", "add a thumbnail per SKU", "make it visual with pictures"])(
    "matches %j",
    (q) => expect(decorationsRequested(q)).toBe(true),
  )
  it.each(["top sellers by units", "which SKUs are imaged in the catalogue system"])(
    "stays quiet for %j",
    (q) => expect(decorationsRequested(q)).toBe(false),
  )
});
