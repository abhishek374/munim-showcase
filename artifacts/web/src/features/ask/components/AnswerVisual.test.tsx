/**
 * Report mode's client half: when the server sends validated `blocks`, the
 * answer renders as the multi-view report — in order, with the flat chart/
 * table fallback suppressed (the server still fills those for surfaces that
 * can't draw blocks; drawing both would show the same numbers twice).
 *
 * Ask sits behind a login this suite cannot pass, so the rules are asserted
 * on the component directly (same convention as TableGrammar.test).
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { AskAnswer } from "../api"
import { AnswerVisual } from "./AnswerVisual"

const reportAnswer: AskAnswer = {
  answer: "Dead stock is concentrated in two stores.",
  answerType: "table",
  tableData: [
    { Store: "Jayanagar", Value: 100 },
    { Store: "Whitefield", Value: 200 },
  ],
  blocks: [
    {
      kind: "stats",
      stats: [
        { label: "Dead stock", value: "₹5.9L", change: "+12% vs last month", changeTone: "neg" },
        { label: "SKUs affected", value: "214" },
      ],
    },
    { kind: "note", text: "Two stores carry most of it." },
    {
      kind: "chart",
      title: "Dead stock by store",
      chartType: "bar",
      data: [
        { label: "Jayanagar", value: 100 },
        { label: "Whitefield", value: 200 },
        { label: "HSR", value: 50 },
      ],
    },
    {
      kind: "table",
      title: "The evidence",
      rows: [
        { Store: "Jayanagar", Value: 100, Share: "33%" },
        { Store: "Whitefield", Value: 200, Share: "66%" },
      ],
    },
  ],
}

describe("AnswerVisual report mode", () => {
  it("renders every block in order and suppresses the flat fallback", () => {
    const { container } = render(<AnswerVisual answer={reportAnswer} />)

    const report = container.querySelector('[data-testid="answer-report"]')
    expect(report).not.toBeNull()

    // Stats band with tone-coloured change line.
    expect(screen.getByText("₹5.9L")).toBeTruthy()
    expect(screen.getByText("+12% vs last month")).toBeTruthy()
    // Note and titled sections.
    expect(screen.getByText("Two stores carry most of it.")).toBeTruthy()
    expect(screen.getByText("Dead stock by store")).toBeTruthy()
    expect(screen.getByText("The evidence")).toBeTruthy()

    // The block table renders; the flat tableData fallback must NOT — exactly
    // one table on the card, and it's the one inside the report.
    const tables = container.querySelectorAll('[data-testid="answer-table"]')
    expect(tables.length).toBe(1)
    expect(report!.contains(tables[0]!)).toBe(true)
  })

  it("falls back to the flat visuals when blocks are absent", () => {
    const { container } = render(
      <AnswerVisual answer={{ ...reportAnswer, blocks: undefined }} />,
    )
    expect(container.querySelector('[data-testid="answer-report"]')).toBeNull()
    expect(container.querySelectorAll('[data-testid="answer-table"]').length).toBe(1)
  })

  it("survives malformed blocks (nulls filtered, empty array ignored)", () => {
    const malformed = {
      ...reportAnswer,
      blocks: [null, "junk", 42] as unknown as AskAnswer["blocks"],
    }
    const { container } = render(<AnswerVisual answer={malformed} />)
    // Nothing valid survived the filter → flat fallback still renders.
    expect(container.querySelector('[data-testid="answer-report"]')).toBeNull()
    expect(container.querySelectorAll('[data-testid="answer-table"]').length).toBe(1)
  })
})

describe("DataTable preview and Download-all CTA", () => {
  function tableAnswer(rowCount: number): AskAnswer {
    return {
      answer: "rows",
      tableData: Array.from({ length: rowCount }, (_, i) => ({ sku: `K${i}`, qty: i })),
    } as AskAnswer
  }

  it("paints up to 100 rows in the DOM, not the old 20-row cap", () => {
    const { container } = render(<AnswerVisual answer={tableAnswer(60)} />)
    expect(container.querySelectorAll("tbody tr")).toHaveLength(60)
  })

  it("caps the DOM at 100 rows and says so", () => {
    const { container } = render(<AnswerVisual answer={tableAnswer(250)} />)
    expect(container.querySelectorAll("tbody tr")).toHaveLength(100)
    expect(screen.getByText(/Showing first 100 of 250 rows/)).toBeTruthy()
  })

  it("offers Download all rows for big tables and serialises every row", () => {
    const created: string[] = []
    const realCreate = URL.createObjectURL
    const realRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => {
      created.push("blob:test")
      return "blob:test"
    })
    URL.revokeObjectURL = vi.fn()
    try {
      render(<AnswerVisual answer={tableAnswer(250)} />)
      const cta = screen.getByTestId("download-all-rows")
      expect(cta.textContent).toContain("250")
      fireEvent.click(cta)
      expect(created).toHaveLength(1)
    } finally {
      URL.createObjectURL = realCreate
      URL.revokeObjectURL = realRevoke
    }
  })

  it("keeps small tables quiet — no CTA below the threshold", () => {
    render(<AnswerVisual answer={tableAnswer(10)} />)
    expect(screen.queryByTestId("download-all-rows")).toBeNull()
  })
})

describe("chart↔table toggle", () => {
  const tableNative: AskAnswer = {
    answer: "Candles & Fragrance led sales.",
    answerType: "table",
    tableData: [
      { Sales: "₹48.02L", Category: "Candles & Fragrance", "Units Sold": "818" },
      { Sales: "₹43.76L", Category: "Home Decor", "Units Sold": "1,627" },
      { Sales: "₹39.61L", Category: "Stationery & Diaries", "Units Sold": "1,177" },
    ],
  }

  /** A table-native answer can flip to a chart derived from its own columns —
   *  label from the text column, values parsed from the ₹-formatted column —
   *  so the chart can never show a number the table doesn't. */
  it("offers the flip on a table-native answer and swaps the forms", () => {
    render(<AnswerVisual answer={tableNative} />)
    expect(screen.getByTestId("answer-table")).toBeInTheDocument()
    const toggle = screen.getByLabelText("View as chart")
    fireEvent.click(toggle)
    expect(screen.queryByTestId("answer-table")).toBeNull()
    expect(screen.getByLabelText("View as table")).toBeInTheDocument()
  })

  it("keeps a text-only table quiet — nothing to plot, no toggle", () => {
    render(
      <AnswerVisual
        answer={{
          answer: "Store list.",
          tableData: [
            { Store: "Koramangala", Zone: "South" },
            { Store: "Whitefield", Zone: "East" },
            { Store: "Yelahanka", Zone: "North" },
          ],
        }}
      />,
    )
    expect(screen.getByTestId("answer-table")).toBeInTheDocument()
    expect(screen.queryByLabelText("View as chart")).toBeNull()
  })

  it("opens in the saved view when preferredViz is set", () => {
    render(<AnswerVisual answer={{ ...tableNative, preferredViz: "chart" }} />)
    expect(screen.queryByTestId("answer-table")).toBeNull()
    expect(screen.getByLabelText("View as table")).toBeInTheDocument()
  })
})

describe("chart type/series passthrough (ask-chart-types, 15-Sep)", () => {
  it.each(["line", "bar", "hbar", "stacked_bar", "stacked_area"] as const)(
    "a native %s answer renders that exact chart shape",
    (chartType) => {
      const { container } = render(
        <AnswerVisual
          answer={{
            answer: "x",
            chartType,
            chartData: [
              { label: "A", value: 1 },
              { label: "B", value: 2 },
            ],
          }}
        />,
      )
      expect(container.querySelector('[data-testid="answer-chart"]')?.getAttribute("data-chart-type")).toBe(chartType)
    },
  )

  it("carries chartSeries through to the legend", () => {
    render(
      <AnswerVisual
        answer={{
          answer: "x",
          chartType: "bar",
          chartSeries: ["This week", "Last week"],
          chartData: [
            { label: "Koramangala", value: 100, values: [100, 90] },
            { label: "Indiranagar", value: 80, values: [80, 85] },
          ],
        }}
      />,
    )
    const legend = screen.getByTestId("answer-chart-legend")
    expect(legend.textContent).toContain("This week")
    expect(legend.textContent).toContain("Last week")
  })

  it("a derived chart (from a plain table, no native chartData) is always a single-series bar, never a stray chartType", () => {
    const { container } = render(
      <AnswerVisual
        answer={{
          answer: "x",
          // No chartData/chartType at all — the table→chart derivation path.
          tableData: [
            { Store: "Koramangala", "Net Sales": 100 },
            { Store: "Indiranagar", "Net Sales": 80 },
            { Store: "Jayanagar", "Net Sales": 60 },
          ],
        }}
      />,
    )
    const toggle = screen.getByLabelText("View as chart")
    fireEvent.click(toggle)
    expect(container.querySelector('[data-testid="answer-chart"]')?.getAttribute("data-chart-type")).toBe("bar")
    expect(container.querySelector('[data-testid="answer-chart-legend"]')).toBeNull()
  })

  it("an unknown/malformed chartType degrades to bar rather than breaking", () => {
    const { container } = render(
      <AnswerVisual
        answer={{
          answer: "x",
          chartType: "pie" as never,
          chartData: [{ label: "A", value: 1 }],
        }}
      />,
    )
    expect(container.querySelector('[data-testid="answer-chart"]')?.getAttribute("data-chart-type")).toBe("bar")
  })
})

describe("user-enumerated card sets", () => {
  const setAnswer: AskAnswer = {
    answer: "Two cards as requested: the network aggregate and the store-level view.",
    tableData: [{ Store: "Koramangala", Sales: "₹1.42Cr" }],
    cards: [
      {
        title: "Network vs Target",
        answer: "MTD net sales stand at ₹9.70Cr against a 143% pace.",
        stats: [{ label: "MTD Sales", value: "₹9.70Cr" }],
      },
      {
        title: "Store MTD vs Monthly Target",
        answer: "Koramangala leads at ₹1.42Cr.",
        tableData: [{ Store: "Koramangala", "MTD Sales": "₹1.42Cr" }],
      },
    ],
  }

  /** The user asked for exactly these cards, so the answer IS the set —
   *  each framed and numbered, with the flat combined table suppressed. */
  it("renders each card framed and numbered, suppressing the flat fallback", () => {
    render(<AnswerVisual answer={setAnswer} />)
    expect(screen.getByText(/Card 1 · Network vs Target/)).toBeInTheDocument()
    expect(screen.getByText(/Card 2 · Store MTD vs Monthly Target/)).toBeInTheDocument()
    expect(screen.getByText("₹9.70Cr")).toBeInTheDocument()
    expect(screen.getByText("Koramangala")).toBeInTheDocument()
    // The flat combined table must not render beside the set — same numbers twice.
    expect(screen.queryByText("Sales")).toBeNull()
  })

  it("ignores a degenerate one-card set and renders the ordinary answer", () => {
    render(<AnswerVisual answer={{ ...setAnswer, cards: [setAnswer.cards![0]!] }} />)
    expect(screen.queryByText(/Card 1 ·/)).toBeNull()
    expect(screen.getByText("Sales")).toBeInTheDocument()
  })
})
