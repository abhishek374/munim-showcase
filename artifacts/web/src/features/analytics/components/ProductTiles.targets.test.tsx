/**
 * Product Catalogue for a brand with no catalogue targets of its own
 * (product/catalog `targets: null`, 4-Oct-2026): no "target ≥30%" line, no
 * verdict colour — the design partner's 11-store targets painted PilotStore red
 * every day. Day rows read "Thu 1 Oct", like every other tile.
 */
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const DAY = { label: "2026-10-01", note: "yesterday", perDay: false, isDay: true, isWeekend: false, sales: 75003, days: 1, active: 131, ranged: 2345, pctSold: 5.59, n80: 57, newSkuShare: 30.1, expected: 58518, vs: 28.2 }
const CATALOG = {
  latest: "2026-10-01",
  isWeekend: false,
  targets: null,
  statBand: {
    sales: { value: 75003, vs: 28.2, retail: 0, web: 75003 },
    pctSold: { value: 5.59, active: 131, ranged: 2345 },
    skusTo80: { value: 57 },
    newSkuShare: { value: 30.1, newestAgeDays: 2 },
  },
  pulse: { all: { daily: [DAY], aggregates: [] }, physical: { daily: [], aggregates: [] }, online: { daily: [DAY], aggregates: [] } },
}

vi.mock("../api-v3", () => ({ useV3ProductCatalog: () => ({ isLoading: false, isError: false, data: CATALOG }) }))
vi.mock("@/features/boards/capabilities", () => ({
  useHasPhysicalStores: () => false,
  useBrandCopyConditions: () => ({ noStores: true, noInventory: true }),
  useMetricAvailable: () => () => false,
}))
vi.mock("@/features/boards/channels", () => ({
  OverallNote: () => null,
  useMetaChannelModel: () => ({ channels: [{ key: "web", kind: "online", label: "Online store" }], breakdown: false, overallNote: "Overall = Online store (Shopify), the only channel connected" }),
}))

import { ProdCatalogPulseTile, ProdStatBandTile } from "./ProductTiles"

describe("Product Catalogue without catalogue targets", () => {
  it("states the stat band figures with no target line", () => {
    render(<ProdStatBandTile />)
    expect(screen.getByText("131 of 2,345 ranged")).toBeTruthy()
    expect(screen.queryByText(/target/)).toBeNull()
  })

  it("colours no catalog-pulse figure, and labels the day like the other tiles", () => {
    const { container } = render(<ProdCatalogPulseTile />)
    expect(screen.getByText("Thu 1 Oct")).toBeTruthy()
    expect(screen.queryByText("2026-10-01")).toBeNull()
    const coloured = [...container.querySelectorAll("td")].filter((td) => /var\(--(pos|neg|warn)\)/.test(td.getAttribute("style") ?? ""))
    expect(coloured).toHaveLength(0)
  })
})
