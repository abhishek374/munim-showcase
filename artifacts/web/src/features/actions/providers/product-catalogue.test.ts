/**
 * Product Catalogue's action words for an online-only brand (PilotStore,
 * 4-Oct-2026): no "network contribution" — there is no network of stores —
 * and no step that points at a store or at Inventory & Cash.
 */
import { describe, expect, it } from "vitest"
import type { V3ExcItem } from "@/features/analytics/api-v3"
import { excDrivers, excText } from "./product-catalogue"

const DECLINER = {
  type: "decliningSku",
  name: "Jigsaw Puzzle Chibi CP",
  skuId: "53338372899132",
  outside: false,
  s30: 15_053,
  contrib: 1.0127,
  vel: -82.76,
  velKey: "d30",
} as unknown as V3ExcItem

describe("excText / excDrivers — declining SKU", () => {
  it("states now against before, in words, with no method terms", () => {
    const t = excText(DECLINER)
    expect(t.headline).toBe("Jigsaw Puzzle Chibi CP is selling 83% less than before")
    expect(t.detail).toBe(
      "₹15.1k in the last 30 days, down from ₹87.3k the 30 days before. No other product lost as much sales value, though the fall is still within its usual ups and downs.",
    )
    expect(`${t.headline} ${t.detail} ${t.action}`).not.toMatch(/velocity|band|mover|interval|baseline/i)
    expect(excDrivers(DECLINER)[3]).toMatchObject({ label: "Share of all store sales", value: "1.0%" })
  })

  it("an online-only brand reads a share of all sales, and its step points at the listing, not a store", () => {
    const copy = { noStores: true, noInventory: true }
    const t = excText(DECLINER, copy)
    expect(t.action).toBe("Check Jigsaw Puzzle Chibi CP's stock, price and photos on the site.")
    expect(`${t.headline} ${t.detail} ${t.action}`).not.toMatch(/network|store/i)
    expect(excDrivers(DECLINER, copy)[3]).toMatchObject({ label: "Share of all sales", value: "1.0%", unit: "last 30 days" })
  })

  it("the Batman card (prod 23-Nov-2026): short name, before, and the listing buyers may have moved to", () => {
    const batman = {
      type: "decliningSku", name: "DIY Block Set Super Hero - Batman #4380", shortName: "Batman #4380", skuId: "53342320984380",
      outside: false, s30: 31_075, contrib: 1.25, vel: -54.6, velKey: "d30", s30Prior: 68_450,
      family: { name: "DIY Block Set Super Hero - Batman", listings: 1, s30: 78_600, s30Prior: 22_000, top: { name: "DIY Block Set Super Hero - Batman #8668", shortName: "Batman #8668", s30: 78_600, s30Prior: 22_000 } },
    } as unknown as V3ExcItem
    const t = excText(batman, { noStores: true, noInventory: true })
    expect(t.headline).toBe("Batman #4380 is selling less than half what it did")
    expect(t.detail).toBe(
      "₹31.1k in the last 30 days, down from ₹68.5k the 30 days before. The same product also sells as Batman #8668, which went from ₹22.0k to ₹78.6k, so buyers may have moved to it. Both listings together sold ₹1.1L, up from ₹90.5k.",
    )
    expect(t.action).toBe("Check Batman #4380 is in stock and priced like Batman #8668. If the move to the new listing is deliberate, close this.")
  })
})
