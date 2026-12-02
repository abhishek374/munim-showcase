/**
 * Web Flow → BoardActionItem translation — pure, no query client.
 *
 * The fixture is a real `/data/v3/web-flow/summary` payload captured from the
 * data service on 2026-09-05 (a week where checkout → purchase sat AT its own
 * baseline, so the payment item carries ₹0 exposure). What is under test is
 * the contract the pane relies on: stable ids, severity that mirrors the
 * tile's own bar colours, per-kind click-through tiles, and the §5 ordering.
 */
import { describe, expect, it } from "vitest"
import type { V3WebFlowSummaryItem } from "@/features/analytics/api-v3"
import { compareActions } from "../types"
import { translateWebFlowItem, translateWebFlowSummary } from "./web-flow"

const REAL_SAMPLE: V3WebFlowSummaryItem[] = [
  {
    kind: "payment",
    totalExposureInr: 0.0,
    paymentExposureInr: 0.0,
    gateways: {
      CCAvenue: 32.814927857097175,
      PayU: 28.649017816096467,
      Razorpay: 25.029497840271457,
      Stripe: 23.08552927415042,
    },
  },
  {
    kind: "mobile",
    conversionLossPp: { yesterday: 3.241568075128951, last7dAvg: 2.9202549942171174, last30dAvg: 2.971542221140599 },
    errorSessionRatePct: { yesterday: 9.625567322239032, last30dAvg: 9.24150584346329 },
    pageLoadP75Ms7d: 1626.0,
    interactionLatencyMedianMs7d: 122.0,
  },
  {
    kind: "product",
    sku: "sku-cards-08",
    views30d: 3641.0,
    viewToCartPct: 1.9500137324910738,
    categoryViewToCartPct: 14.138008541245222,
    cartToPurchasePct: 32.3943661971831,
    cartToPurchaseGapPp: -4.964124368854627,
    opportunityInr: 346841.72347796103,
    searchQuery: "bin",
    searchRevenueExposureInr: 31516.09906983563,
    searchToCartPct: 9.883720930232558,
    searchSuggestionCtrPct: 43.506493506493506,
  },
]

describe("translateWebFlowSummary", () => {
  it("derives ids from the item's own identity, not its position", () => {
    const forward = translateWebFlowSummary(REAL_SAMPLE).map((i) => i.id)
    const reversed = translateWebFlowSummary([...REAL_SAMPLE].reverse()).map((i) => i.id)
    expect(forward).toEqual(["payment", "mobile", "product:sku-cards-08"])
    expect([...reversed].reverse()).toEqual(forward)
    // Every item carries the board's provenance.
    for (const item of translateWebFlowSummary(REAL_SAMPLE)) {
      expect(item.boardSlug).toBe("web-flow")
      expect(item.boardTitle).toBe("Web Flow")
    }
  })

  it("points each item at the tile that holds its detail", () => {
    const byId = new Map(translateWebFlowSummary(REAL_SAMPLE).map((i) => [i.id, i.sourceTileKey]))
    expect(byId.get("payment")).toBe("web-flow:payment-funnel")
    expect(byId.get("mobile")).toBe("web-flow:mobile-experience")
    expect(byId.get("product:sku-cards-08")).toBe("web-flow:product-opportunities")
  })

  it("mirrors the tile's bar colours as severity", () => {
    const [payment, mobile, product] = translateWebFlowSummary(REAL_SAMPLE)
    // ₹0 exposure: the copy says "nothing on fire", so the band says so too.
    expect(payment.severity).toBe("worth_knowing")
    expect(payment.impactRupees).toBe(0)
    expect(mobile.severity).toBe("needs_look")
    expect(product.severity).toBe("needs_look")
    expect(product.impactRupees).toBeCloseTo(346841.72, 1)

    // Material exposure: --neg → act_today, ranked by the rupee figure.
    const leaking = translateWebFlowItem({ ...REAL_SAMPLE[0], totalExposureInr: 84_000, paymentExposureInr: 61_000 } as V3WebFlowSummaryItem)
    expect(leaking.severity).toBe("act_today")
    expect(leaking.impactRupees).toBe(84_000)
    expect(leaking.title).toContain("CCAvenue fails 32.81%")

    // Just under the ₹500 materiality floor still reads as healthy-this-week.
    const trace = translateWebFlowItem({ ...REAL_SAMPLE[0], totalExposureInr: 499 } as V3WebFlowSummaryItem)
    expect(trace.severity).toBe("worth_knowing")
  })

  it("orders by severity band first, then rupees within the band", () => {
    const leaking = { ...REAL_SAMPLE[0], totalExposureInr: 1_200, paymentExposureInr: 900 } as V3WebFlowSummaryItem
    const sorted = translateWebFlowSummary([REAL_SAMPLE[2], REAL_SAMPLE[1], leaking]).sort(compareActions)
    // ₹1.2k act_today outranks the ₹3.47L needs_look product item; within
    // needs_look the product item's rupees put it ahead of mobile's 0.
    expect(sorted.map((i) => i.id)).toEqual(["payment", "product:sku-cards-08", "mobile"])
  })

  it("carries the expanded trio from numbers the item already holds", () => {
    const [payment, mobile, product] = translateWebFlowSummary(REAL_SAMPLE)
    for (const item of [payment, mobile, product]) {
      expect(item.contextLine).toBeTruthy()
      expect(item.why).toBeTruthy()
      expect(item.drivers?.length).toBeGreaterThan(0)
    }
    // Gateways come through worst-first.
    expect(payment.drivers?.slice(2).map((d) => d.label)).toEqual(["CCAvenue", "PayU", "Razorpay", "Stripe"])
    expect(product.drivers?.find((d) => d.label === "Views")?.value).toBe("3,641")
    expect(mobile.drivers?.find((d) => d.label === "Page load time (slowest quarter)")?.value).toBe("1,626 ms")
  })

  it("returns nothing for a missing payload", () => {
    expect(translateWebFlowSummary(undefined)).toEqual([])
  })
})
