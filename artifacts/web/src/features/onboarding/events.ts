/**
 * Cross-component signals the tour needs but shouldn't reach for via prop
 * drilling — same pattern as BoardBrowser's OPEN_EVENT (fired by the sidebar
 * search icon, handled in BoardBrowser.tsx).
 */

/** Fired by the tour engine when a step's target is inside the sidebar/drawer.
 *  AppLayout listens and calls the exact same handler its own hamburger uses,
 *  so the tour never reimplements "how the drawer opens." */
export const TOUR_OPEN_SIDEBAR_EVENT = "munim:tour-open-sidebar"

/** Fired by "Replay the tour" in the sidebar footer. TourRoot listens and
 *  force-starts the engine regardless of the completed/dismissed flag. */
export const TOUR_REPLAY_EVENT = "munim:tour-replay"

/** Fired by TourRoot whenever the active step's target changes (including to
 *  null, when the tour isn't running). Lets a component far from the tour's
 *  own tree — e.g. the first "What needs you today" row, which must force
 *  itself open so the WhatsApp/Ask Munim icons the next two steps spotlight
 *  actually exist — react to "the tour is pointing at me right now" without
 *  prop-drilling tour state through the whole render tree. See
 *  useTourStepTarget.ts. */
export const TOUR_STEP_EVENT = "munim:tour-step"

/**
 * Fired by a real UI action that completes the CURRENT 'tap' step when that
 * action doesn't produce a route change for tour-engine.ts's usual
 * route-matching to detect. The Ask Munim action-row button is the case that
 * needed this: it used to navigate to `/ask?ctx=board&…`, which the tour's
 * "needs-you-first-ask" step detected via route match, but it now opens an
 * in-place dock/sheet everywhere (ActionsAskDock.tsx) and the route never
 * changes — so the tap was undetectable and the tour hung on that step
 * forever (Abhishek, 8-Sep). TourRoot listens and calls
 * engine.confirmTap(target), which is a no-op unless `target` matches the
 * step actually current, so this is safe to fire even outside a tour. */
export const TOUR_TAP_EVENT = "munim:tour-tap"
