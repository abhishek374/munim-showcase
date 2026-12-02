/**
 * What an ask card contributes to a printed board (16-Sep-2026, second real
 * print). Asserted on the component — boards sit behind a login this suite
 * cannot pass — against the markers index.css's PRINT block acts on:
 *
 *   · the header's icon row (WhatsApp, history, move, edit, rename, chart/
 *     table, refresh, remove) is chrome and carries data-no-print — it was
 *     the one control row on the board that missed the marker, so every ask
 *     card printed its icons;
 *   · the card is a print tile (data-print-tile), so a long answer table
 *     flows across sheets instead of being clipped by overflow-hidden;
 *   · the grid stacks to one column in print (data-print-stack).
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { AskAnswer } from "@/features/ask"
import { StudioBus } from "../dock-bus"
import { TileGrid } from "./Board"

const answer: AskAnswer = {
  answer: "Net sales by store, last 7 days.",
  answerType: "table",
  tableData: [
    { Store: "Jayanagar", Sales: 120 },
    { Store: "Indiranagar", Sales: 90 },
  ],
} as AskAnswer

const cards = [
  { id: "a", cardId: "c1", title: "Sales by store", description: "", metricIds: [], scope: "network", vizType: "table", answer },
]

function renderGrid() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <StudioBus.Provider
        value={{ preview: null, setPreview: vi.fn(), focusCardId: null, clearFocus: vi.fn(), focusTile: vi.fn() }}
      >
        <TileGrid slug="funnel" cards={cards} />
      </StudioBus.Provider>
    </QueryClientProvider>,
  )
}

describe("ask card print markers", () => {
  it("keeps every header control out of the print and lets the card fragment", () => {
    const { container } = renderGrid()
    const refresh = screen.getByLabelText("Refresh tile")
    const rename = screen.getByLabelText("Rename tile")
    const controlRow = refresh.closest("[data-no-print]")
    expect(controlRow).not.toBeNull()
    expect(controlRow).toBe(rename.closest("[data-no-print]"))
    // The title is content: it is NOT inside the no-print row.
    expect(screen.getByText("Sales by store").closest("[data-no-print]")).toBeNull()

    const section = screen.getByText("Sales by store").closest("section")!
    expect(section.hasAttribute("data-print-tile")).toBe(true)
    expect(container.querySelector("[data-print-stack]")).not.toBeNull()
  })
})
