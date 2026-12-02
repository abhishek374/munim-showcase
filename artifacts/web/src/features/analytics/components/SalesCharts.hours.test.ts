import { describe, expect, it, vi } from "vitest"

// SalesCharts pulls in the board chrome and API hooks; the panel maths is pure.
vi.mock("../api-v3", () => ({}))

import { hourPanelData } from "./SalesCharts"

describe("Sales through the day — hour panel maths", () => {
  it("averages each hour over the window's 7 calendar days, not only the days that sold in it", () => {
    // Hour 4 sold on 2 of the 7 days: ₹600 + ₹760 = ₹1,360 → ₹194/day, not ₹680.
    const rows = [
      { date: "2026-09-26", hour: 4, netSales: 600, bills: 1 },
      { date: "2026-09-29", hour: 4, netSales: 760, bills: 2 },
      { date: "2026-10-01", hour: 12, netSales: 7000, bills: 14 },
    ]
    const pts = hourPanelData(rows, "2026-10-01", true)
    expect(pts).toHaveLength(24)
    expect(pts[4]!.avg7).toBeCloseTo(1360 / 7, 6)
    expect(pts[4]!.yesterday).toBe(0)
    expect(pts[4]!.basket).toBeNull()
    expect(pts[12]!.yesterday).toBe(7000)
    expect(pts[12]!.avg7).toBeCloseTo(1000, 6)
    expect(pts[12]!.basket).toBe(500)
  })

  it("draws only the hours with rows when the panel is not on the full clock", () => {
    const pts = hourPanelData([{ date: "2026-10-01", hour: 11, netSales: 700, bills: 1 }], "2026-10-01", false)
    expect(pts.map((p) => p.hour)).toEqual(["11"])
  })
})
