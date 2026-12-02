/**
 * The board kicker / browser section label (5-Oct-2026): "Trading" is the
 * retail chain's word. A brand with no physical stores reads "Sales"; the
 * demo (legacy) keeps "Trading". The section key stays `trading`.
 */
import { describe, expect, it } from "vitest"
import { boardSubtitle, sectionLabel } from "./api"

describe("sectionLabel", () => {
  it("legacy / the demo keeps Trading", () => {
    expect(sectionLabel("trading")).toBe("Trading")
    expect(sectionLabel("trading", false)).toBe("Trading")
  })

  it("a brand with no physical stores reads Sales", () => {
    expect(sectionLabel("trading", true)).toBe("Sales")
  })

  it("other sections are unchanged either way", () => {
    expect(sectionLabel("product", true)).toBe("Product")
    expect(sectionLabel("inventory", false)).toBe("Inventory")
  })

  it("the browser subtitle follows", () => {
    const b = { section: "trading", source: "builtin" } as Parameters<typeof boardSubtitle>[0]
    expect(boardSubtitle(b)).toBe("Trading · hand-built")
    expect(boardSubtitle(b, true)).toBe("Sales · hand-built")
  })
})
