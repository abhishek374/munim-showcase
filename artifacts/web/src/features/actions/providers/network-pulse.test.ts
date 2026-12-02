/**
 * Sales Deep Dive's store-miss drivers for a brand without stores or costs
 * (PilotStore, 4-Oct-2026): orders, not bills, and no margin row — with no unit
 * costs, cogs is 0 and "margin after discount" would read 100%.
 */
import { describe, expect, it } from "vitest"
import type { WindowAgg } from "@/features/boards/lib/windows"
import { storeDrivers } from "./network-pulse"

const agg = (over: Partial<WindowAgg>): WindowAgg => ({
  sales: 60_000,
  bills: 150,
  avgBill: 400,
  marginOnCostPct: 100,
  marginAfterDiscountPct: 100,
  discountPct: 5,
  vsExpectedPct: null,
  totalSales: 60_000,
  totalBills: 150,
  rowCount: 1,
  ...over,
})

describe("storeDrivers", () => {
  it("legacy: bills, average bill, discount and margin", () => {
    expect(storeDrivers(agg({}), agg({})).map((d) => d.label)).toEqual(["Bills", "Average bill", "Discount", "Margin after discount"])
  })

  it("an online brand with no unit costs: orders and average order, and no margin row", () => {
    expect(storeDrivers(agg({}), agg({}), { noStores: true, hasCosts: false }).map((d) => d.label)).toEqual([
      "Orders",
      "Average order",
      "Discount",
    ])
  })
})
