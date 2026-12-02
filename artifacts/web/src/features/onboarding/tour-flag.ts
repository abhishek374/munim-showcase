/**
 * Where the tour's "have they seen it" flag lives.
 *
 * There is no settings/preferences JSON column on `users` (lib/db/src/schema
 * — checked before writing this: just id/email/passwordHash/timestamps) and
 * no user-settings endpoint. Adding a Drizzle column here would be a silent
 * no-op in prod forever unless ensure-schema.ts and STARTUP_SCHEMA_VERSION
 * were also touched (munim-schema-change-ensure-schema standing rule) — not
 * worth it for a dismissible tour flag. So this is localStorage, keyed by
 * user id (`munim-tour:<userId>`) exactly as the handoff calls for: per
 * browser, not per account, which is the right scope for "have you clicked
 * through the tour on this device."
 */
export interface TourFlagState {
  completedAt?: string
  dismissedCount: number
  /** How many sessions the offer sheet has been shown on — a login that was walked away from counts, a decline does not need to. */
  offeredCount: number
}

/** "Not now" (or Esc) is offered again next session, but only up to this many times. */
export const MAX_TOUR_DISMISSALS = 2

/**
 * The offer is for someone new: it appears on their first few logins only.
 * A user who never clicks it — never declines, never takes it, just leaves
 * before the five-interaction auto-dismiss — would otherwise keep seeing it
 * forever, because nothing counted. After this many offered sessions with
 * no completion it stops for good (founder direction, 5-Sep-2026: "the
 * first 2–3 logins; if they haven't clicked it even once, never again").
 * "Replay the tour" in the sidebar footer stays available regardless.
 */
export const MAX_TOUR_OFFERS = 3

function storageKey(userId: string): string {
  return `munim-tour:${userId}`
}

const DEFAULT_STATE: TourFlagState = { dismissedCount: 0, offeredCount: 0 }

export function readTourFlag(userId: string): TourFlagState {
  try {
    const raw = window.localStorage.getItem(storageKey(userId))
    if (!raw) return { ...DEFAULT_STATE }
    const parsed = JSON.parse(raw) as Partial<TourFlagState>
    return {
      completedAt: typeof parsed.completedAt === "string" ? parsed.completedAt : undefined,
      dismissedCount: typeof parsed.dismissedCount === "number" ? parsed.dismissedCount : 0,
      offeredCount: typeof parsed.offeredCount === "number" ? parsed.offeredCount : 0,
    }
  } catch {
    // Private browsing / restricted storage / corrupt JSON — behave as if
    // the tour has never run rather than throwing on every page load.
    return { ...DEFAULT_STATE }
  }
}

function writeTourFlag(userId: string, state: TourFlagState) {
  try {
    window.localStorage.setItem(storageKey(userId), JSON.stringify(state))
  } catch {
    // Nothing to fall back to here — the tour just won't persist this run.
  }
}

/**
 * First-visit offer sheet: show it while nothing is completed, it hasn't been
 * declined twice, and it has been offered on fewer than MAX_TOUR_OFFERS
 * sessions — whichever cap is reached first ends the offers.
 */
export function shouldOfferTour(userId: string): boolean {
  const state = readTourFlag(userId)
  return !state.completedAt && state.dismissedCount < MAX_TOUR_DISMISSALS && state.offeredCount < MAX_TOUR_OFFERS
}

/** The offer sheet was shown this session — counts toward MAX_TOUR_OFFERS whether or not anything is clicked. */
export function markTourOffered(userId: string): TourFlagState {
  const state = readTourFlag(userId)
  const next = { ...state, offeredCount: state.offeredCount + 1 }
  writeTourFlag(userId, next)
  return next
}

/**
 * "Not now" on the offer sheet, or Esc mid-tour. Deliberately does NOT set
 * completedAt — declining isn't finishing — but it does count toward the
 * two-strikes cap on re-offering, or "max twice" has nothing to enforce it.
 */
export function markTourDismissed(userId: string): TourFlagState {
  const state = readTourFlag(userId)
  const next = { ...state, dismissedCount: state.dismissedCount + 1 }
  writeTourFlag(userId, next)
  return next
}

/** Only the Done card's Finish button calls this. */
export function markTourCompleted(userId: string): TourFlagState {
  const state = readTourFlag(userId)
  const next = { ...state, completedAt: new Date().toISOString() }
  writeTourFlag(userId, next)
  return next
}

/** "Replay the tour" (sidebar footer) — run it again without touching the dismiss count. */
export function clearTourCompletion(userId: string): TourFlagState {
  const state = readTourFlag(userId)
  const next = { ...state, completedAt: undefined }
  writeTourFlag(userId, next)
  return next
}
