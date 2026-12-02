/**
 * Server-attached decorations ("_image") render as thumbnails, never as
 * columns — and a table without them renders exactly as before. Asserted on
 * the component (Ask sits behind a login this suite cannot pass).
 */
import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { AskAnswer } from "../api"
import { AnswerVisual } from "./AnswerVisual"

const IMG = "https://cdn.example.com/bearista.png"

function tableAnswer(rows: Record<string, unknown>[]): AskAnswer {
  return {
    answer: "Top sellers.",
    answerType: "table",
    tableData: rows,
  } as unknown as AskAnswer
}

describe("AnswerVisual image decorations", () => {
  it("renders a thumbnail per decorated row and no _image column", () => {
    const { container } = render(
      <AnswerVisual
        answer={tableAnswer([
          { SKU: "Bearista Cup", Units: 366, _image: IMG },
          { SKU: "Unknown Thing", Units: 12, _image: "" },
        ])}
      />,
    )

    const thumbs = container.querySelectorAll('[data-testid="row-thumb"]')
    expect(thumbs.length).toBe(1)
    expect((thumbs[0] as HTMLImageElement).src).toBe(IMG)

    // The decoration key never becomes a header; data columns still render.
    expect(screen.queryByText("_image")).toBeNull()
    expect(screen.getByText("SKU")).toBeTruthy()
    expect(screen.getByText("Units")).toBeTruthy()
    expect(screen.getByText("Unknown Thing")).toBeTruthy()
  })

  it("renders an undecorated table with no thumbnail column at all", () => {
    const { container } = render(
      <AnswerVisual answer={tableAnswer([{ SKU: "Plain", Units: 3 }])} />,
    )
    expect(container.querySelectorAll('[data-testid="row-thumb"]').length).toBe(0)
    // no leading empty header cell
    const headers = container.querySelectorAll("th")
    expect(headers.length).toBe(2)
  })
})
