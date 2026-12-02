/**
 * The CSV export serialises the answer's FULL dataset, raw. The rules that
 * must not drift: blocks win over the flat table (same precedence the visuals
 * render by), values stay unformatted numbers, escaping is RFC 4180, and the
 * file opens as UTF-8 in Excel (BOM). The 20-row display cap must never leak
 * into the file — that cap is the whole reason this export exists.
 */
import { describe, expect, it } from "vitest"
import type { AskAnswer } from "./api"
import { answerCsv, tableCsv } from "./answer-csv"

const BOM = "﻿"

function answerWith(partial: Partial<AskAnswer>): AskAnswer {
  return { answer: "x", ...partial } as AskAnswer
}

describe("answerCsv", () => {
  it("returns null for a prose-only answer", () => {
    expect(answerCsv(answerWith({}))).toBeNull()
    expect(answerCsv(answerWith({ tableData: [], chartData: [] }))).toBeNull()
  })

  it("serialises every tableData row, not the 20-row display cap", () => {
    const rows = Array.from({ length: 55 }, (_, i) => ({ store: `S${i}`, sales: i * 100 }))
    const out = answerCsv(answerWith({ tableData: rows }))!
    const lines = out.content.replace(BOM, "").trimEnd().split("\r\n")
    expect(lines[0]).toBe("store,sales")
    expect(lines).toHaveLength(56)
    expect(lines[55]).toBe("S54,5400")
  })

  it("keeps values raw — no en-IN grouping, no Cr/L/K", () => {
    const out = answerCsv(answerWith({ tableData: [{ store: "Koramangala", sales: 13465926 }] }))!
    expect(out.content).toContain("Koramangala,13465926")
  })

  it("escapes commas, quotes, and newlines per RFC 4180", () => {
    const out = answerCsv(
      answerWith({ tableData: [{ name: 'HSR, "Layout"', note: "two\nlines" }] }),
    )!
    expect(out.content).toContain('"HSR, ""Layout""","two\nlines"')
  })

  it("unions columns across rows in first-seen order, blank where missing", () => {
    const out = answerCsv(
      answerWith({ tableData: [{ a: 1 }, { a: 2, b: "x" }] }),
    )!
    const lines = out.content.replace(BOM, "").trimEnd().split("\r\n")
    expect(lines[0]).toBe("a,b")
    expect(lines[1]).toBe("1,")
    expect(lines[2]).toBe("2,x")
  })

  it("prefers report blocks over the flat table, with section titles", () => {
    const out = answerCsv(
      answerWith({
        tableData: [{ ignored: true }],
        blocks: [
          { kind: "note", text: "prose" },
          { kind: "chart", title: "Net Sales by Store", chartType: "bar", data: [{ label: "Koramangala", value: 100 }] },
          {
            kind: "waterfall",
            title: "What moved net sales",
            steps: [
              { label: "Prior", value: 84247134, kind: "start" },
              { label: "Koramangala", value: 13465926, kind: "delta" },
            ],
          },
        ],
      }),
    )!
    expect(out.content).not.toContain("ignored")
    const body = out.content.replace(BOM, "")
    expect(body).toContain("Net Sales by Store\r\nlabel,value\r\nKoramangala,100")
    expect(body).toContain("What moved net sales\r\nlabel,value,kind\r\nPrior,84247134,start\r\nKoramangala,13465926,delta")
    // Sections are separated by exactly one blank line.
    expect(body).toContain("Koramangala,100\r\n\r\nWhat moved net sales")
  })

  it("falls back to chartData when there is no table", () => {
    const out = answerCsv(answerWith({ chartData: [{ label: "2026-08-02", value: 42 }] }))!
    expect(out.content.replace(BOM, "")).toBe("label,value\r\n2026-08-02,42\r\n")
  })

  it("writes one column per series when chartSeries is present (ask-chart-types, 15-Sep)", () => {
    const out = answerCsv(
      answerWith({
        chartData: [
          { label: "1 Sep", value: 120, values: [120, 100] },
          { label: "2 Sep", value: 140, values: [140, 95] },
        ],
        chartSeries: ["This week", "Last week"],
      }),
    )!
    expect(out.content.replace(BOM, "")).toBe(
      "label,This week,Last week\r\n1 Sep,120,100\r\n2 Sep,140,95\r\n",
    )
  })

  it("keeps the old two-column label,value shape when chartSeries is absent or a single name", () => {
    const noSeries = answerCsv(answerWith({ chartData: [{ label: "A", value: 1, values: [1] }] }))!
    expect(noSeries.content.replace(BOM, "")).toBe("label,value\r\nA,1\r\n")
    const oneName = answerCsv(
      answerWith({ chartData: [{ label: "A", value: 1 }], chartSeries: ["Only series"] }),
    )!
    expect(oneName.content.replace(BOM, "")).toBe("label,value\r\nA,1\r\n")
  })

  it("starts with a UTF-8 BOM so Excel keeps non-ASCII intact", () => {
    const out = answerCsv(answerWith({ tableData: [{ v: "₹1" }] }))!
    expect(out.content.startsWith(BOM)).toBe(true)
  })

  it("names the file from the matched report, else the question, else a default", () => {
    const rows = [{ a: 1 }]
    expect(answerCsv(answerWith({ tableData: rows, matchedReportName: "Store Scorecard" }))!.filename).toBe(
      "munim-store-scorecard.csv",
    )
    expect(answerCsv(answerWith({ tableData: rows }), "Sales by store this week?")!.filename).toBe(
      "munim-sales-by-store-this-week.csv",
    )
    expect(answerCsv(answerWith({ tableData: rows }))!.filename).toBe("munim-data.csv")
  })
})

describe("tableCsv", () => {
  it("serialises one table completely, with BOM and header", () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ sku: `K${i}`, qty: i }))
    const content = tableCsv(rows)!
    const lines = content.replace(BOM, "").trimEnd().split("\r\n")
    expect(content.startsWith(BOM)).toBe(true)
    expect(lines[0]).toBe("sku,qty")
    expect(lines).toHaveLength(151)
    expect(lines[150]).toBe("K149,149")
  })

  it("returns null when there are no usable rows", () => {
    expect(tableCsv([])).toBeNull()
  })
})
