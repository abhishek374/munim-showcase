import * as React from "react"
import { useLocation } from "wouter"
import { useAuth } from "@/context/AuthContext"
import { useTourEngine } from "./tour-engine"
import { TourOverlay } from "./components/TourOverlay"
import { TourOfferSheet } from "./components/TourOfferSheet"
import { TOUR_OPEN_SIDEBAR_EVENT, TOUR_REPLAY_EVENT, TOUR_STEP_EVENT, TOUR_TAP_EVENT } from "./events"
import { clearTourCompletion, markTourCompleted, markTourDismissed, markTourOffered, shouldOfferTour } from "./tour-flag"

/**
 * Mounted once, inside AppLayout, alongside every protected route. Owns:
 *  - deciding whether to show the "take the tour?" offer sheet on this load
 *  - the running tour overlay once started (from the sheet, or "Replay the
 *    tour" in the sidebar footer)
 *  - persisting the flag (tour-flag.ts) at the two points that matter:
 *    Finish (completed) and Not-now/Esc (dismissed, counts toward the cap)
 */
export function TourRoot() {
  const { user } = useAuth()
  const [location, navigate] = useLocation()
  const [offerVisible, setOfferVisible] = React.useState(false)
  // "next session" reads as "next time the app loads" here — this component
  // mounts once per app load (it lives above the router's Switch), so a ref
  // that's decided once per mount is exactly a once-per-session offer.
  const decidedRef = React.useRef(false)
  const userId = user?.id

  React.useEffect(() => {
    if (!user || decidedRef.current) return
    decidedRef.current = true
    if (shouldOfferTour(user.id)) {
      // Counted the moment it is shown: a login that is walked away from
      // still used one of the offers (tour-flag.ts MAX_TOUR_OFFERS).
      markTourOffered(user.id)
      setOfferVisible(true)
    }
  }, [user])

  /**
   * The offer is a landing-page thing, not a banner that follows you around:
   * it only renders on Ask, and if it is ignored for OFFER_INTERACTION_BUDGET
   * clicks or page changes it dismisses itself (counting as one "Not now", so
   * the two-strikes cap still ends the offers after the second login).
   */
  const OFFER_INTERACTION_BUDGET = 5
  const interactionsRef = React.useRef(0)
  const lastLocationRef = React.useRef(location)
  const autoDismiss = React.useCallback(() => {
    setOfferVisible(false)
    if (userId) markTourDismissed(userId)
  }, [userId])
  React.useEffect(() => {
    if (!offerVisible) return
    if (location !== lastLocationRef.current) {
      lastLocationRef.current = location
      interactionsRef.current += 1
      if (interactionsRef.current >= OFFER_INTERACTION_BUDGET) autoDismiss()
    }
  }, [location, offerVisible, autoDismiss])
  React.useEffect(() => {
    if (!offerVisible) return
    function onClick(e: MouseEvent) {
      // Clicks inside the sheet itself are answers, not ignoring it.
      if ((e.target as HTMLElement | null)?.closest?.("[data-tour-offer]")) return
      interactionsRef.current += 1
      if (interactionsRef.current >= OFFER_INTERACTION_BUDGET) autoDismiss()
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [offerVisible, autoDismiss])
  const onAskPage = location === "/ask" || location.startsWith("/ask?") || location.startsWith("/ask/")

  // Stable identities across renders. useTourEngine's own effects key off
  // these (alongside the step itself) to decide when to re-fire a side
  // effect — an inline arrow here would change reference on every TourRoot
  // render (e.g. every route change from useLocation), which reruns those
  // effects even when the step hasn't actually changed. That reopened the
  // drawer a beat after the sidebar's own Link had just closed it — the
  // "sidebar" step's onOpenSidebar firing again on the render right after
  // navigation, before the tap-advance effect had moved past it.
  const onOpenSidebar = React.useCallback(() => {
    window.dispatchEvent(new CustomEvent(TOUR_OPEN_SIDEBAR_EVENT))
  }, [])
  const onFinish = React.useCallback(() => {
    if (userId) markTourCompleted(userId)
  }, [userId])
  const onSkip = React.useCallback(() => {
    if (userId) markTourDismissed(userId)
  }, [userId])

  const engine = useTourEngine({
    route: location,
    navigate,
    onOpenSidebar,
    onFinish,
    onSkip,
  })

  // Broadcasts the active step's target so far-away components (ActionItem,
  // via useTourStepTarget) can react — currently only to force-expand the
  // "What needs you today" row the tour is about to spotlight the WhatsApp/
  // Ask Munim icons on, since those icons don't exist in the DOM until the
  // row is expanded.
  const activeTarget = engine.active ? (engine.step?.target ?? null) : null
  React.useEffect(() => {
    window.dispatchEvent(new CustomEvent(TOUR_STEP_EVENT, { detail: { target: activeTarget } }))
  }, [activeTarget])

  // "Replay the tour" (sidebar footer) — force-start regardless of the
  // completed/dismissed flag, without touching the dismiss count.
  React.useEffect(() => {
    function onReplay() {
      if (user) clearTourCompletion(user.id)
      setOfferVisible(false)
      engine.start()
    }
    window.addEventListener(TOUR_REPLAY_EVENT, onReplay)
    return () => window.removeEventListener(TOUR_REPLAY_EVENT, onReplay)
    // engine.start is stable (useCallback with no deps in tour-engine.ts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user])

  // A 'tap' step whose real action doesn't change the route (e.g. Ask
  // Munim's dock-everywhere behavior) confirms itself explicitly instead —
  // see TOUR_TAP_EVENT.
  React.useEffect(() => {
    function onTap(e: Event) {
      engine.confirmTap((e as CustomEvent<{ target: string }>).detail.target)
    }
    window.addEventListener(TOUR_TAP_EVENT, onTap)
    return () => window.removeEventListener(TOUR_TAP_EVENT, onTap)
    // engine.confirmTap is stable (useCallback keyed only on `steps`, which
    // is the TOUR_STEPS module constant by default)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!user) return null

  if (engine.active && engine.step) {
    return (
      <TourOverlay
        step={engine.step}
        stepIndex={engine.stepIndex}
        totalSteps={engine.totalSteps}
        isLast={engine.isLast}
        onNext={engine.next}
        onFinish={engine.finish}
        onSkip={engine.skip}
      />
    )
  }

  if (offerVisible && onAskPage) {
    return (
      <TourOfferSheet
        onStart={() => {
          setOfferVisible(false)
          engine.start()
        }}
        onDismiss={() => {
          setOfferVisible(false)
          markTourDismissed(user.id)
        }}
      />
    )
  }

  return null
}
