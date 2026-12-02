/**
 * Header-click sorting on the answer table, as a reader sees it: click a
 * money column → biggest on top, click again → smallest on top, third click
 * → the engine's order. A board tile (one with a tableSortKey) remembers the
 * choice per person; a remembered column that has gone away is ignored;
 * "Reset to default order" clears it. Ask sits behind a login this suite
 * cannot pass, so the rules are asserted on the component directly.
 */
import { fireEvent, render, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import type { AskAnswer } from "../api"
import { AnswerVisual } from "./AnswerVisual"

const answer: AskAnswer = {
  answer: "Sales by store.",
  answerType: "table",
  preferredViz: "table",
  tableData: [
    { Store: "Jayanagar", Sales: "₹9.5L" },
    { Store: "Whitefield", Sales: "₹48.02L" },
    { Store: "HSR", Sales: "₹1.1Cr" },
    { Store: "Indiranagar", Sales: "12,400" },
  ],
}

function storeOrder(): string[] {
  const table = screen.getByTestId("answer-table")
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0]!.textContent ?? "")
}

const ENGINE_ORDER = ["Jayanagar", "Whitefield", "HSR", "Indiranagar"]
const KEY = "munim-table-sort:u1:board:card"

describe("AnswerVisual — table sort", () => {
  beforeEach(() => window.localStorage.clear())

  it("starts in the engine's order with no sort footer", () => {
    render(<AnswerVisual answer={answer} />)
    expect(storeOrder()).toEqual(ENGINE_ORDER)
    expect(screen.queryByTestId("reset-sort")).toBeNull()
  })

  it("cycles a money column: largest first → smallest first → engine order", () => {
    render(<AnswerVisual answer={answer} />)
    const sales = screen.getByRole("button", { name: "Sort by Sales" })
    fireEvent.click(sales)
    expect(storeOrder()).toEqual(["HSR", "Whitefield", "Jayanagar", "Indiranagar"])
    expect(screen.getByTestId("table-footer-note").textContent).toContain("Sorted by Sales, largest first")
    fireEvent.click(sales)
    expect(storeOrder()).toEqual(["Indiranagar", "Jayanagar", "Whitefield", "HSR"])
    fireEvent.click(sales)
    expect(storeOrder()).toEqual(ENGINE_ORDER)
    expect(screen.queryByTestId("reset-sort")).toBeNull()
  })

  it("a text column starts A to Z and marks the header", () => {
    render(<AnswerVisual answer={answer} />)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Store" }))
    expect(storeOrder()).toEqual(["HSR", "Indiranagar", "Jayanagar", "Whitefield"])
    expect(screen.getByRole("columnheader", { name: /Store/ })).toHaveAttribute("aria-sort", "ascending")
    expect(screen.getByRole("columnheader", { name: /Sales/ })).toHaveAttribute("aria-sort", "none")
  })

  it("a chat table sorts but does not remember", () => {
    render(<AnswerVisual answer={answer} />)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    expect(window.localStorage.length).toBe(0)
  })

  it("a board tile remembers the reader's sort under its key", () => {
    render(<AnswerVisual answer={answer} surface="tile" tableSortKey={KEY} />)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    expect(JSON.parse(window.localStorage.getItem(KEY)!)).toEqual({ column: "Sales", dir: "desc" })
  })

  it("reopens in the remembered order, and Reset returns to engine order and forgets", () => {
    window.localStorage.setItem(KEY, JSON.stringify({ column: "Sales", dir: "asc" }))
    render(<AnswerVisual answer={answer} surface="tile" tableSortKey={KEY} />)
    expect(storeOrder()).toEqual(["Indiranagar", "Jayanagar", "Whitefield", "HSR"])
    fireEvent.click(screen.getByTestId("reset-sort"))
    expect(storeOrder()).toEqual(ENGINE_ORDER)
    expect(window.localStorage.getItem(KEY)).toBeNull()
  })

  it("ignores a remembered column the refreshed tile no longer has", () => {
    window.localStorage.setItem(KEY, JSON.stringify({ column: "Margin", dir: "desc" }))
    render(<AnswerVisual answer={answer} surface="tile" tableSortKey={KEY} />)
    expect(storeOrder()).toEqual(ENGINE_ORDER)
    expect(screen.queryByTestId("reset-sort")).toBeNull()
  })

  it("pins Total and Average rows under a divider while sorted, and frees them on reset", () => {
    const withSummary: AskAnswer = {
      ...answer,
      tableData: [
        { Month: "2026-08 (MTD)", Sales: "1,24,95,449" },
        { Month: "2026-07", Sales: "2,87,75,871" },
        { Month: "2026-06", Sales: "3,26,95,037" },
        { Month: "L12M Total", Sales: "7,39,66,357" },
        { Month: "L12M Monthly Average", Sales: "2,46,55,452" },
      ],
    }
    render(<AnswerVisual answer={withSummary} />)
    expect(screen.queryAllByTestId("answer-table").length).toBe(1)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    expect(storeOrder()).toEqual(["2026-06", "2026-07", "2026-08 (MTD)", "L12M Total", "L12M Monthly Average"])
    const rows = within(screen.getByTestId("answer-table")).getAllByRole("row").slice(1)
    expect(rows.map((r) => r.getAttribute("data-summary-row"))).toEqual([null, null, null, "true", "true"])
    fireEvent.click(screen.getByTestId("reset-sort"))
    const after = within(screen.getByTestId("answer-table")).getAllByRole("row").slice(1)
    expect(after.every((r) => r.getAttribute("data-summary-row") === null)).toBe(true)
  })

  it("two people on the same tile do not share a sort", () => {
    window.localStorage.setItem("munim-table-sort:u2:board:card", JSON.stringify({ column: "Sales", dir: "desc" }))
    render(<AnswerVisual answer={answer} surface="tile" tableSortKey={KEY} />)
    expect(storeOrder()).toEqual(ENGINE_ORDER)
  })
})
