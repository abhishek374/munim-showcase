/**
 * The occasion note never prices a window the forecast does not reach
 * (PilotStore 4-Oct-2026: Deepavali's 21 Oct – 11 Nov window, forecast to 31 Oct).
 */
import { describe, expect, it } from "vitest"
import type { V3ExcItem } from "@/features/analytics/api-v3"
import { excDrivers, excText } from "./product-catalogue"

const occ = (over: Record<string, unknown> = {}) =>
  ({ tone: "pos", type: "opportunity", name: "Deepavali", daysOut: 38, windowDays: 22, fwdTotal: 640_000, fwdDays: 11, vsRecent: 3.1, up: 59.4, worked: "DIY kit +80%, Bottle +40%", ...over }) as unknown as V3ExcItem

describe("excText — occasion", () => {
  it("says how many of the window's days the forecast covers", () => {
    const t = excText(occ(), { noStores: true, noInventory: true })
    expect(t.headline).toBe("Deepavali is 38 days away")
    expect(t.detail).toBe("We forecast ₹6.4L for its first 11 days, about the same as the last 11 days (₹6.2L). Last year, sales during this occasion were 59% above a normal period, led by DIY kit +80%, Bottle +40%.")
    expect(excDrivers(occ())[0]).toMatchObject({ label: "Forecast, first 11 of 22 days" })
  })

  it("a fully covered window, or an older payload with no fwdDays, reads as the whole window", () => {
    expect(excText(occ({ fwdDays: 22 })).detail).toMatch(/^We forecast ₹6\.4L for its 22 days,/)
    expect(excText(occ({ fwdDays: undefined })).detail).toMatch(/^We forecast ₹6\.4L for its 22 days,/)
  })

  it("no category signal reads as a sentence, not 'led by no clear signal'", () => {
    expect(excText(occ({ fwdDays: 22, worked: "no clear signal" })).detail).toMatch(/above a normal period\.$/)
  })

  it("Secret Santa (prod 23-Nov-2026): more than double, no method words", () => {
    const t = excText(occ({ name: "Secret Santa / Christmas gifting", daysOut: 27, windowDays: 24, fwdTotal: 1_404_120, fwdDays: 16, vsRecent: -3.09, up: 116.1, worked: "Soft Toy +32%" }), { noStores: true, noInventory: true })
    expect(t.detail).toBe("We forecast ₹14.0L for its first 16 days, about the same as the last 16 days (₹14.5L). Last year, sales during this occasion were more than double a normal period, led by Soft Toy +32%.")
  })
})
