/** inr() — a negative reads "−₹71.0k" (never "₹-71.0k"), byte for byte with the server's actions/format.ts. */
import { describe, expect, it } from "vitest"
import { inr } from "./BoardChrome"
import { parseCellNumber, sortCellNumber } from "@/features/ask/table-sort"

describe("inr", () => {
  it("prints a negative with a real minus before the symbol, at every tier", () => {
    expect(inr(-71_000)).toBe("−₹71.0k")
    expect(inr(-483)).toBe("−₹483")
    expect(inr(-2_50_000)).toBe("−₹2.5L")
    expect(inr(-3_20_00_000)).toBe("−₹3.20Cr")
    expect(inr(-0.4)).toBe("₹0")
    expect(inr(71_000)).toBe("₹71.0k")
  })

  it("reads back as negative for charts and for sorting", () => {
    expect(parseCellNumber(inr(-2_50_000))).toBe(-250_000)
    expect(sortCellNumber(inr(-2_50_000))).toBe(-250_000)
    expect(parseCellNumber("₹48.02L")).toBe(4_802_000)
    expect(parseCellNumber("-5%")).toBe(-5)
  })
})
