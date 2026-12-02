/** 24-Nov-2026: a 49-row category card should show its top 15, the rest behind "Show all". */
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { AskAnswer } from "../api"
import { AnswerVisual } from "./AnswerVisual"

const rows = Array.from({ length: 49 }, (_, i) => ({ Category: `Cat ${i + 1}`, Sales: `₹${(49 - i) * 1000}` }))
const answer = { answer: "Categories.", answerType: "table", tableData: rows } as unknown as AskAnswer

const bodyRows = () => screen.getByTestId("answer-table").querySelectorAll("tbody tr").length

describe("answer card table collapse", () => {
  it("shows the top 15 and expands to all 49", () => {
    render(<AnswerVisual answer={answer} collapseAt={15} />)
    expect(bodyRows()).toBe(15)
    expect(screen.getByText("Cat 15")).toBeTruthy()
    expect(screen.queryByText("Cat 16")).toBeNull()
    fireEvent.click(screen.getByTestId("table-expand"))
    expect(bodyRows()).toBe(49)
    fireEvent.click(screen.getByTestId("table-expand"))
    expect(bodyRows()).toBe(15)
  })

  it("chat (no collapseAt) shows every row", () => {
    render(<AnswerVisual answer={answer} />)
    expect(bodyRows()).toBe(49)
    expect(screen.queryByTestId("table-expand")).toBeNull()
  })

  it("does not collapse a table only one or two rows over", () => {
    const short = { ...answer, tableData: rows.slice(0, 17) } as unknown as AskAnswer
    render(<AnswerVisual answer={short} collapseAt={15} />)
    expect(bodyRows()).toBe(17)
  })
})
