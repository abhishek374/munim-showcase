import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import { AnswerProse } from "./AnswerProse"
import { mixedUnits } from "./AnswerVisual"

describe("AnswerProse", () => {
  it("sets line 1 apart, lists the bullets, and mutes the code notes", () => {
    render(
      <AnswerProse
        text={"Sales are 29% ahead of last month — keep the push.\n• Net sales ₹95.7K, +24.5% on last week.\n• Orders 201, +18% on last week.\n\nWindow: 19 Nov 2026.\n\n_Data as of 19 Nov_"}
      />,
    )
    expect(screen.getByText("Sales are 29% ahead of last month — keep the push.").className).toContain("font-semibold")
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Net sales ₹95.7K, +24.5% on last week.",
      "Orders 201, +18% on last week.",
    ])
    expect(screen.getByText("Data as of 19 Nov")).toBeTruthy()
  })

  it("renders a one-line answer as before", () => {
    render(<AnswerProse text="Net sales were ₹95.7K." />)
    expect(screen.queryByTestId("answer-prose")).toBeNull()
    expect(screen.getByText("Net sales were ₹95.7K.")).toBeTruthy()
  })
})

describe("mixedUnits", () => {
  it("is true for ₹, counts and % in one column", () => expect(mixedUnits(["₹95.7K", "201", "₹476"])).toBe(true))
  it("is false for one unit", () => expect(mixedUnits(["₹95.7K", "₹76.9K", "—"])).toBe(false))
})

import { orderedColumns } from "./AnswerVisual"

describe("orderedColumns", () => {
  const rows = [
    { "8 Oct": "₹71.1K", Metric: "Net sales", "vs 1 Oct": "−5.2%" },
    { "8 Oct": "158", Metric: "Orders", "vs 1 Oct": "−10.7%" },
  ]
  it("follows the server's order", () => expect(orderedColumns(rows, ["Metric", "8 Oct", "vs 1 Oct"])).toEqual(["Metric", "8 Oct", "vs 1 Oct"]))
  it("puts the naming column first on an older answer stored without one", () =>
    expect(orderedColumns(rows)).toEqual(["Metric", "8 Oct", "vs 1 Oct"]))
})
