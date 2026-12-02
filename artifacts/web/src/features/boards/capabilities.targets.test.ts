/**
 * Config pages follow the brand's data (5-Oct-2026): no targets data, no
 * Targets entry in the sidebar or on the Config landing. Legacy (the demo,
 * view null) keeps every page.
 */
import { describe, expect, it } from "vitest"
import type { CapabilityView } from "@workspace/api-client-react"
import { visibleConfigItems } from "./capabilities"

const ITEMS = [
  { href: "/pulse", label: "Pulses" },
  { href: "/config/delivery-log", label: "Delivery Log" },
  { href: "/metrics", label: "Metric Dictionary" },
  { href: "/targets", label: "Targets" },
  { href: "/channels", label: "Channels" },
]

const view = (flags: Record<string, boolean>): CapabilityView => ({
  brandId: "t_pilot",
  flags,
  metrics: {},
  hiddenBoards: [],
  hiddenTiles: [],
})

describe("visibleConfigItems", () => {
  it("keeps every page in legacy mode", () => {
    expect(visibleConfigItems(ITEMS, null)).toEqual(ITEMS)
  })

  it("drops Targets for a brand with no targets data, and only Targets", () => {
    const hrefs = visibleConfigItems(ITEMS, view({ has_targets: false })).map((i) => i.href)
    expect(hrefs).toEqual(["/pulse", "/config/delivery-log", "/metrics", "/channels"])
  })

  it("drops Targets when the brand's file does not say it has targets", () => {
    expect(visibleConfigItems(ITEMS, view({})).map((i) => i.href)).not.toContain("/targets")
  })

  it("keeps Targets for a brand that has them", () => {
    expect(visibleConfigItems(ITEMS, view({ has_targets: true }))).toEqual(ITEMS)
  })
})
