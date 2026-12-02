/**
 * The two rules this file exists to stop from drifting back:
 *
 *   1. A tile's filter strip is right-aligned, in ONE place. Five tiles had
 *      hand-rolled the div and three had drifted left.
 *   2. Threshold colour is a verdict — green only when the target is met.
 *
 * The board itself sits behind a login this suite cannot pass, so the placement
 * rule is asserted on the shared component rather than on a rendered board.
 */
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { TileCard } from "./BoardChrome"
import { TileControls, Segmented, floorColor, bandColor, shortSkuName, splitSkuTail } from "./TableGrammar"

describe("TileControls", () => {
  it("renders the filter INSIDE the card header, not in a bar below it", () => {
    // Guideline 7: filters live top-right of the card header, on the same line
    // as the title. A bar under the header is what reads as misaligned, so
    // assert the control actually lands in the header subtree.
    const { container } = render(
      <TooltipProvider>
        <TileCard title="Catalog pulse" tileRef="product-catalogue:catalog-pulse">
          <table>
            <tbody>
              <tr>
                <td>body</td>
              </tr>
            </tbody>
          </table>
          <TileControls label="Channel">
            <button>Overall</button>
          </TileControls>
        </TileCard>
      </TooltipProvider>,
    )
    const header = container.querySelector("h2")!.closest("div")!.parentElement!
    expect(header.textContent).toContain("Channel")
    expect(header.textContent).toContain("Overall")
    // The control must NOT also appear in the tile body (which clips sideways
    // since the phone review, 20-Nov-2026; only a table scrolls).
    expect(container.querySelector(".overflow-x-clip")!.textContent).not.toContain("Overall")
  })

  it("falls back to a right-aligned strip outside a TileCard", () => {
    const { container } = render(
      <TileControls label="Channel">
        <button>Overall</button>
      </TileControls>,
    )
    const strip = container.firstElementChild as HTMLElement
    expect(strip.className).toContain("justify-end")
    // ...and never the left-aligned form the drifted tiles used.
    expect(strip.className).not.toMatch(/\bjustify-start\b/)
  })

  it("renders the caption only when one is given", () => {
    const { rerender, container } = render(
      <TileControls label="Store">
        <span>x</span>
      </TileControls>,
    )
    expect(screen.getByText("Store")).toBeInTheDocument()
    rerender(
      <TileControls>
        <span>x</span>
      </TileControls>,
    )
    expect(container.textContent).toBe("x")
  })
})

describe("Segmented", () => {
  it("drives a useState the way every tile wires it", () => {
    // Exercised through useState because that is the shape that broke inference:
    // a Dispatch<SetStateAction<T>> handler offered a bad candidate for T and
    // silently widened it to string|number until NoInfer pinned it to `value`.
    function Harness() {
      const [chan, setChan] = useState<"all" | "physical">("all")
      return (
        <>
          <span data-testid="picked">{chan}</span>
          <Segmented
            value={chan}
            options={[
              ["all", "Overall"],
              ["physical", "Retail"],
            ]}
            onPick={setChan}
          />
        </>
      )
    }
    render(<Harness />)
    expect(screen.getByTestId("picked").textContent).toBe("all")
    fireEvent.click(screen.getByText("Retail"))
    expect(screen.getByTestId("picked").textContent).toBe("physical")
  })
})

describe("catalogue pulse verdicts", () => {
  // Saturday 2026-08-08: the weekend target applies.
  const WEEKEND = 35
  const WEEKDAY = 30

  it("greens % sold only once the day's own target is met", () => {
    expect(floorColor(98.2, WEEKEND)).toBe("var(--pos)")
    expect(floorColor(31, WEEKEND)).toBe("var(--neg)")
    expect(floorColor(31, WEEKDAY)).toBe("var(--pos)")
  })

  it("judges SKUs-to-80 as a floor and new-SKU share as a band", () => {
    expect(floorColor(63, 60)).toBe("var(--pos)")
    expect(floorColor(57, 60)).toBe("var(--neg)")
    // 0% new-SKU share is the miss the pulse card reports.
    expect(bandColor(0, 8, 15)).toBe("var(--neg)")
    expect(bandColor(11, 8, 15)).toBe("var(--pos)")
  })

  it("leaves a missing value uncoloured rather than guessing a verdict", () => {
    expect(floorColor(null, WEEKDAY)).toBe("var(--ink)")
    expect(bandColor(undefined, 8, 15)).toBe("var(--ink)")
  })
})

// Phone product rows (20-Nov-2026): the family prefix drops and the SKU tail
// moves to the grey line, in both forms the data service writes.

describe("phone product names", () => {
  it("drops the family prefix", () => {
    expect(shortSkuName("Socks - Sushi")).toBe("Sushi")
    expect(shortSkuName("Frog")).toBe("Frog")
  })
  it("splits the '· SKU …1234' tail", () => {
    expect(splitSkuTail("DIY Block Set Super Hero - Spider Man · SKU …9228")).toEqual({ main: "Spider Man", sku: "SKU …9228" })
  })
  it("splits the '#1234' tail", () => {
    expect(splitSkuTail("DIY Block Set Super Hero - Batman #8668")).toEqual({ main: "Batman", sku: "#8668" })
  })
  it("leaves a name with no tail whole", () => {
    expect(splitSkuTail("Leather - Navy blue")).toEqual({ main: "Navy blue", sku: null })
  })
})
