/**
 * The working drawer's contract: collapsed by default (correctness detail is
 * opt-in, never in the reading path), one click opens the structured table,
 * and every column the owner asked for is there — the metric with its
 * dictionary definition, the table, the conditions, the window, the result.
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { AnswerWorking } from "./AnswerWorking"

const entries = [
  {
    metric: "Dead stock value",
    definition: "SUM(stock_value_inr) where qty on hand > 0, no sale in 45+ days and 30-day velocity < 0.03.",
    table: "v4_inventory_snapshot",
    conditions: "store_id = s10",
    window: "2026-08-08",
    result: "98,80,000 INR",
  },
  {
    metric: "Net sales",
    definition: "SUM(net_sales_inr) over store-grain rows.",
    table: "agg_trading_day",
    conditions: "grouped by store_id",
    window: "2026-08-02 → 2026-08-08",
    result: "77 rows across 1 query",
    calculation: {
      measure: "SUM(net_sales_inr) on agg_trading_day",
      window: "2026-08-02 → 2026-08-08",
      conventions: ["Sales and discounts are EXCLUDING GST (tax-exclusive), as Shopify's net sales are."],
      conventionLabels: ["ex-GST"],
      filters: "grouped by store_id",
    },
  },
]

describe("AnswerWorking", () => {
  it("starts collapsed and expands to the full table on click", () => {
    const { container } = render(<AnswerWorking entries={entries} />)

    expect(screen.getByText(/How this was calculated/)).toBeTruthy()
    expect(screen.getByText(/2 metrics/)).toBeTruthy()
    expect(container.querySelector('[data-testid="working-table"]')).toBeNull()

    fireEvent.click(screen.getByTestId("working-toggle"))

    expect(container.querySelector('[data-testid="working-table"]')).not.toBeNull()
    // One row per metric, each with its labelled definition.
    expect(screen.getByText("Dead stock value")).toBeTruthy()
    expect(screen.getByText(/45\+ days and 30-day velocity/)).toBeTruthy()
    expect(screen.getByText("v4_inventory_snapshot")).toBeTruthy()
    expect(screen.getByText("store_id = s10")).toBeTruthy()
    expect(screen.getByText("2026-08-08")).toBeTruthy()
    expect(screen.getByText("98,80,000 INR")).toBeTruthy()
    expect(screen.getAllByText(/How it's defined/)).toHaveLength(2)
    // The code-built calculation: measure and conventions (decision 2, 4-Oct-2026).
    expect(screen.getByText(/SUM\(net_sales_inr\) on agg_trading_day/)).toBeTruthy()
    expect(screen.getByText(/EXCLUDING GST/)).toBeTruthy()
  })

  it("renders nothing at all when no metrics executed", () => {
    const { container } = render(<AnswerWorking entries={[]} />)
    expect(container.firstChild).toBeNull()
  })
})
