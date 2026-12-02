import { render, screen } from "@testing-library/react"
import { describe, it, expect, vi } from "vitest"
import { TourLoadingCard } from "./TourCard"

/**
 * TourLoadingCard is the brief flash shown while a step's target hasn't
 * mounted yet — usually mid page-navigation. Its wording used to be a fixed
 * "this part of the board", which read oddly on a destination that isn't a
 * board at all (Abhishek, 8-Sep: flagged this on the Pulse Digest page).
 */
describe("TourLoadingCard", () => {
  it("names the destination when a label is given", () => {
    render(<TourLoadingCard onSkip={vi.fn()} label="the Pulse Digest" />)
    expect(screen.getByText("Loading the Pulse Digest…")).toBeInTheDocument()
  })

  it("falls back to generic wording when no label is given", () => {
    render(<TourLoadingCard onSkip={vi.fn()} />)
    expect(screen.getByText("Loading the page…")).toBeInTheDocument()
  })
})
