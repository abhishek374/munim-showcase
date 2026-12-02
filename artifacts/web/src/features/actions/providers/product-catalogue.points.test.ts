import { describe, expect, it, vi } from "vitest"

// The provider module also exports the React hook; only the prose is under test.
vi.mock("@/features/analytics/api-v3", () => ({}))
vi.mock("../ledger-api", () => ({}))

import { excText, points } from "./product-catalogue"

describe("Product Catalogue exception prose", () => {
  it("states a cohort's gap in percentage points, not percent", () => {
    const t = excText(
      { tone: "warn", type: "behindCohort", label: "26 Aug – 1 Sep 2026", note: "25 SKUs launched within 7 days of each other", n: 25, key: "d5", val: 4, base: 15.2, gap: -11.2 } as never,
      { noStores: true, noInventory: true },
    )
    expect(t.headline).toBe("Products launched 26 Aug – 1 Sep 2026 are slow to make their first sale")
    expect(t.detail).toBe("4% of these 25 products sold at least once within 5 days of launch. Usually 15% do, so they are 11.2 points behind.")
    expect(t.detail).not.toMatch(/−11\.2% behind|curve|cohort/)
  })

  it("formats points without a sign", () => {
    expect(points(-3.22)).toBe("3.2 points")
    expect(points(null)).toBe("—")
  })
})
