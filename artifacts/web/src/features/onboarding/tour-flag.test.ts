/**
 * The offer's two caps, pinned: two declines end it, and so do three offered
 * sessions with nothing clicked — whichever comes first. Finishing ends it
 * outright; "Replay" clears completion without touching either count.
 */
import { beforeEach, describe, expect, it } from "vitest"
import {
  clearTourCompletion,
  markTourCompleted,
  markTourDismissed,
  markTourOffered,
  MAX_TOUR_DISMISSALS,
  MAX_TOUR_OFFERS,
  readTourFlag,
  shouldOfferTour,
} from "./tour-flag"

const U = "user-1"

beforeEach(() => window.localStorage.clear())

describe("shouldOfferTour — a new user's first few logins only", () => {
  it("offers on a fresh device, and stops after MAX_TOUR_OFFERS sessions even if nothing was ever clicked", () => {
    expect(MAX_TOUR_OFFERS).toBe(3)
    for (let login = 1; login <= MAX_TOUR_OFFERS; login++) {
      expect(shouldOfferTour(U), `login ${login}`).toBe(true)
      markTourOffered(U) // shown; the user walks away before five clicks
    }
    expect(readTourFlag(U)).toEqual({ dismissedCount: 0, offeredCount: MAX_TOUR_OFFERS, completedAt: undefined })
    expect(shouldOfferTour(U)).toBe(false)
  })

  it("two declines end it before the offer cap does", () => {
    markTourOffered(U)
    markTourDismissed(U)
    expect(shouldOfferTour(U)).toBe(true)
    markTourOffered(U)
    markTourDismissed(U)
    expect(readTourFlag(U).dismissedCount).toBe(MAX_TOUR_DISMISSALS)
    expect(shouldOfferTour(U)).toBe(false)
  })

  it("finishing the tour ends the offers; Replay clears completion but keeps both counts", () => {
    markTourOffered(U)
    markTourCompleted(U)
    expect(shouldOfferTour(U)).toBe(false)
    clearTourCompletion(U)
    expect(readTourFlag(U)).toMatchObject({ completedAt: undefined, offeredCount: 1, dismissedCount: 0 })
    expect(shouldOfferTour(U)).toBe(true)
  })

  it("a flag written before offeredCount existed reads as never offered", () => {
    window.localStorage.setItem(`munim-tour:${U}`, JSON.stringify({ dismissedCount: 1 }))
    expect(readTourFlag(U)).toEqual({ dismissedCount: 1, offeredCount: 0, completedAt: undefined })
    expect(shouldOfferTour(U)).toBe(true)
  })
})
