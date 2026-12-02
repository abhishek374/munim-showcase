/**
 * A8 — the ?tile= click-through must actually land on the tile.
 *
 * The Actions pane's board chip links to /boards/<slug>?tile=<sourceTileKey>
 * (handoff §2.2). The board behind a login can't be rendered here, so the
 * contract is asserted on the shared TileCard shell: the card whose tileRef
 * matches the param scrolls itself into view; every other card stays put.
 */
import { render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { TileCard } from "./BoardChrome"

const scrollIntoView = vi.fn()

beforeEach(() => {
  // setup.ts already stubs HTMLElement.prototype.scrollIntoView — replace it
  // (an Element.prototype mock would be shadowed by that stub).
  window.HTMLElement.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
})

afterEach(() => {
  window.history.pushState({}, "", "/")
})

function renderCard(tileRef: string) {
  return render(
    <TooltipProvider>
      <TileCard title="Stock-outs" tileRef={tileRef}>
        <div>body</div>
      </TileCard>
    </TooltipProvider>,
  )
}

describe("TileCard ?tile= click-through", () => {
  it("scrolls the matching tile into view and marks it", async () => {
    window.history.pushState({}, "", "/boards/inventory-aging?tile=inventory-aging%3Astockouts")
    const { container } = renderCard("inventory-aging:stockouts")

    const section = container.querySelector('[data-tile-ref="inventory-aging:stockouts"]')
    expect(section).not.toBeNull()

    await waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" }),
    )
  })

  it("leaves every non-matching tile alone", async () => {
    window.history.pushState({}, "", "/boards/inventory-aging?tile=inventory-aging%3Astockouts")
    renderCard("inventory-aging:transfers")

    await new Promise((r) => setTimeout(r, 200))
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it("does nothing when there is no tile param at all", async () => {
    window.history.pushState({}, "", "/boards/inventory-aging")
    renderCard("inventory-aging:stockouts")

    await new Promise((r) => setTimeout(r, 200))
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})
