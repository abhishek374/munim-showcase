import { describe, expect, it } from "vitest"
import type { AskAnswer } from "@/features/ask/api"
import { chartAskedFor, shapeForPulseCard } from "./card-shape"

const table = [{ SKU: "sku-1", "Net Sales": "₹47.2K" }]

describe("shapeForPulseCard — one visual, exactly what was asked", () => {
  it("drops the stat band and the unasked chart, keeps the first table (the top-ten SKU case, 3-Sep)", () => {
    const a = {
      answerType: "table",
      tableData: table,
      stats: [{ label: "Online Net Sales", value: "₹14.9L" }],
      blocks: [
        { kind: "stats", stats: [{ label: "Online Net Sales", value: "₹14.9L" }] },
        { kind: "chart", title: "Store Category Sales", chartType: "bar", data: [{ label: "Candles", value: 4 }] },
        { kind: "table", title: "Top Online SKUs", rows: table },
        { kind: "note", text: "Physical stores record category-level sales." },
      ],
    } as unknown as AskAnswer
    const s = shapeForPulseCard(a, "Add a card with the top ten selling SKUs yesterday: amount, share, unit price")
    expect(s.stats).toBeUndefined()
    // top-level tableData is the card — the duplicate table block goes too
    expect((s.blocks ?? []).map((b) => b.kind)).toEqual(["note"])
    expect(s.answerType).toBe("table")
  })

  it("keeps the chart when the user asked for one", () => {
    const a = {
      answerType: "chart",
      chartType: "line",
      chartData: [{ label: "Mon", value: 1 }],
      blocks: [{ kind: "chart", title: "Sales", chartType: "line", data: [{ label: "Mon", value: 1 }] }],
    } as unknown as AskAnswer
    const s = shapeForPulseCard(a, "Add a chart of daily sales for the last 14 days")
    expect(s.answerType).toBe("chart")
    expect((s.blocks ?? []).map((b) => b.kind)).toEqual(["chart"])
  })

  it("an unasked chart answer with a table renders as the table; chartData stays for the toggle", () => {
    const a = { answerType: "chart", chartType: "bar", chartData: [{ label: "A", value: 1 }], tableData: table } as unknown as AskAnswer
    const s = shapeForPulseCard(a, "Sales by store yesterday")
    expect(s.answerType).toBe("table")
    expect(s.chartType).toBeUndefined()
    expect(s.chartData).toEqual(a.chartData)
  })

  it("a single number keeps its tile", () => {
    const a = { answerType: "prose", stats: [{ label: "Net sales", value: "₹9.7Cr" }] } as unknown as AskAnswer
    const s = shapeForPulseCard(a, "Network MTD sales")
    expect(s.stats).toEqual(a.stats)
  })

  it("chartAskedFor reads the question, not the data", () => {
    expect(chartAskedFor("show me a trend of sales")).toBe(true)
    expect(chartAskedFor("top 5 stores by sales")).toBe(false)
    expect(chartAskedFor(null)).toBe(false)
  })
})
