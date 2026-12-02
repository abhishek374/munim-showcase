/**
 * Sales snapshot words (5-Oct-2026): a brand with no physical stores (an
 * online D2C brand, PilotStore) reads Orders / AOV / All channels; the demo
 * (legacy — no capabilities) keeps the retail chain's Bills / Avg bill /
 * Network, exactly as before.
 */
import { render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildSnapshotModel, type TradingRow } from "@workspace/board-grammar"
import { TooltipProvider } from "@/components/ui/tooltip"

const brand = { noStores: false, oneChannel: false }

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))
vi.mock("@/features/boards/capabilities", async () => {
  const { salesVocabulary } = await import("@workspace/board-grammar")
  return {
    useHasPhysicalStores: () => !brand.noStores,
    useBrandCopyConditions: () => ({ noStores: brand.noStores, noInventory: brand.noStores }),
    useSalesVocabulary: () => salesVocabulary(brand.noStores),
  }
})
vi.mock("@/features/boards/channels", () => ({
  useMetaChannelModel: () =>
    brand.oneChannel
      ? {
          channels: [{ key: "web", kind: "online", label: "Online store" }],
          breakdown: false,
          overallNote: "Overall = Online store (Shopify), the only channel connected",
        }
      : { channels: [], breakdown: true, overallNote: null },
}))

import { SalesSnapshotTile } from "./SalesSnapshotTile"

function row(date: string, storeId: string, netSales: number, bills: number): TradingRow {
  return { date, storeId, netSales, grossSales: netSales, discount: 0, cogs: 0, units: bills * 2, bills, forecastNetSales: netSales, baseline: null, grossProfit: netSales, baselineProfit: null }
}
const DAYS = ["2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01"]
const NET = DAYS.map((d) => row(d, "network", 70_000, 100))
const WEB = DAYS.map((d) => row(d, "web", 70_000, 100))
const MODEL = buildSnapshotModel("2026-10-01", NET, [], WEB)

const headers = (c: HTMLElement) => [...c.querySelectorAll("th")].map((th) => th.textContent?.trim())

describe("Sales snapshot wording", () => {
  beforeEach(() => {
    brand.noStores = false
    brand.oneChannel = false
  })

  it("an online brand with one channel reads Orders / AOV / All channels — no Bills, no Network", () => {
    brand.noStores = true
    brand.oneChannel = true
    const { container } = render(<TooltipProvider><SalesSnapshotTile model={MODEL} tileRef="network-pulse:snapshot" /></TooltipProvider>)
    const th = headers(container)
    expect(th).toEqual(expect.arrayContaining(["All channels", "Orders", "AOV"]))
    expect(th).not.toContain("Network")
    expect(th).not.toContain("Bills")
    expect(th).not.toContain("Avg bill")
    expect(th).not.toContain("Website")
    const text = container.textContent ?? ""
    expect(text).not.toMatch(/\bNetwork\b/)
    expect(text).not.toMatch(/avg bill/i)
    expect(text).toContain("All channels = Online store (Shopify), the only channel connected")
    expect(screen.getAllByText(/AOV \(average order value\)/).length).toBeGreaterThan(0)
  })

  it("the demo (legacy) keeps the chain's Bills / Avg bill / Network and its Retail and Website groups", () => {
    const { container } = render(<TooltipProvider><SalesSnapshotTile model={MODEL} tileRef="network-pulse:snapshot" /></TooltipProvider>)
    const th = headers(container)
    expect(th).toEqual(expect.arrayContaining(["Network", "Retail stores", "Website", "Bills", "Avg bill"]))
    expect(th).not.toContain("Orders")
    expect(th).not.toContain("AOV")
    expect(container.textContent).toContain("Network is the whole business")
  })
})
