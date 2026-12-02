/**
 * A tile's Munim button must open the board's OWN dock when one is mounted —
 * navigating to the /ask tab from inside a board loses the tile the user was
 * looking at (Abhishek, 31-Aug: spec-board tiles did exactly that). The /ask
 * navigation survives only as the fallback for tiles outside a DockFrame.
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DockBus } from "../dock-bus"
import { TileCard } from "./BoardChrome"

afterEach(() => {
  window.history.pushState({}, "", "/")
})

function renderCard(openDock: ((t: { ref: string; label: string } | null) => void) | null) {
  return render(
    <TooltipProvider>
      <DockBus.Provider value={openDock}>
        <TileCard title="Top sellers" tileRef="product:top_sellers">
          <div>body</div>
        </TileCard>
      </DockBus.Provider>
    </TooltipProvider>,
  )
}

describe("TileCard Munim button and the dock bus", () => {
  it("opens the dock with the tile in context when a DockFrame is mounted", () => {
    const openDock = vi.fn()
    renderCard(openDock)

    fireEvent.click(screen.getByLabelText("Ask Munim about Top sellers"))

    expect(openDock).toHaveBeenCalledWith({ ref: "product:top_sellers", label: "Top sellers" })
    // No navigation happened — the board (and the tile) stayed on screen.
    expect(window.location.pathname).toBe("/")
  })

  it("falls back to the /ask tab outside a DockFrame", () => {
    renderCard(null)

    fireEvent.click(screen.getByLabelText("Ask Munim about Top sellers"))

    expect(window.location.pathname).toBe("/ask")
    expect(window.location.search).toContain("ctx=tile")
    expect(window.location.search).toContain("ref=product%3Atop_sellers")
  })
})
