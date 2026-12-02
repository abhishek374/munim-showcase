/**
 * The tour's state machine — deliberately free of DOM/router/localStorage
 * concerns so it can be exercised directly in a test (mock `route`/`navigate`
 * in, assert `step`/`active` out) instead of only through the rendered
 * overlay. TourRoot.tsx wires this to wouter and TourOverlay.tsx renders
 * whatever `step` currently is.
 */
import { useCallback, useEffect, useState } from "react"
import { TOUR_STEPS, type TourStep } from "./tour-steps"

export interface UseTourEngineOptions {
  /** Current route, e.g. from wouter's useLocation(). */
  route: string
  /** Push a route — same shape as wouter's navigate. */
  navigate: (path: string) => void
  /** Called whenever a sidebar-hosted step becomes current. */
  onOpenSidebar?: () => void
  /** Called when the Done card's Finish button fires. */
  onFinish?: () => void
  /** Called on Esc-skip (never on Finish). */
  onSkip?: () => void
  steps?: TourStep[]
}

export interface TourEngine {
  active: boolean
  stepIndex: number
  step: TourStep | null
  totalSteps: number
  isLast: boolean
  start: () => void
  next: () => void
  finish: () => void
  skip: () => void
  confirmTap: (target: string) => void
}

/** Strips a `?query` or `#hash` suffix so tap-detection compares pathnames
 *  only. wouter's own `useLocation()` already returns a bare pathname, but a
 *  step's `route` (e.g. "/ask") is compared against whatever the tour was
 *  handed — which the Ask Munim action-row button reaches via
 *  `/ask?ctx=board&ref=…&q=…` — so this stays defensive rather than trusting
 *  the caller to have stripped it already. */
function pathnameOnly(path: string): string {
  const cut = path.search(/[?#]/)
  return cut === -1 ? path : path.slice(0, cut)
}

function routeMatches(current: string, target: string): boolean {
  const c = pathnameOnly(current)
  const t = pathnameOnly(target)
  return c === t || c.startsWith(`${t}/`)
}

export function useTourEngine({
  route,
  navigate,
  onOpenSidebar,
  onFinish,
  onSkip,
  steps = TOUR_STEPS,
}: UseTourEngineOptions): TourEngine {
  const [active, setActive] = useState(false)
  const [stepIndex, setStepIndex] = useState(0)
  const step = active ? (steps[stepIndex] ?? null) : null

  const start = useCallback(() => {
    setStepIndex(0)
    setActive(true)
  }, [])

  // Only a 'next' step has a button that calls this — but guard it directly
  // too, since a 'tap' step's whole point is that only the app's own route
  // changing (handled below) is allowed to move it forward.
  const next = useCallback(() => {
    setStepIndex((i) => (steps[i]?.advance === "next" ? Math.min(i + 1, steps.length - 1) : i))
  }, [steps])

  const finish = useCallback(() => {
    setActive(false)
    onFinish?.()
  }, [onFinish])

  const skip = useCallback(() => {
    setActive(false)
    onSkip?.()
  }, [onSkip])

  // External confirmation that the current 'tap' step's real action just
  // happened, for a step whose action doesn't change the route — see
  // TOUR_TAP_EVENT. Ignored unless `target` is exactly the step that's
  // actually current, so a stray/late event can't skip the user ahead.
  const confirmTap = useCallback(
    (target: string) => {
      setStepIndex((i) => {
        const current = steps[i]
        if (!current || current.advance !== "tap" || current.target !== target) return i
        return Math.min(i + 1, steps.length - 1)
      })
    },
    [steps],
  )

  // Sidebar-hosted targets ("sidebar", "sidebar-digest", "sidebar-actions",
  // "sidebar-sales"): open the drawer every time such a step becomes current.
  // A route change since the last open (e.g. the Pulse Digest link itself
  // closes the mobile drawer on navigate) may have closed it again, so this
  // re-fires per step rather than once for the whole tour.
  useEffect(() => {
    if (!active || !step) return
    if (step.target.startsWith("sidebar")) onOpenSidebar?.()
  }, [active, step, onOpenSidebar])

  // 'tap' steps carry no Next button. The user's own click on the real UI is
  // what moves the route; once it reaches the step AFTER this one's declared
  // route, this step's job is done.
  useEffect(() => {
    if (!active || !step || step.advance !== "tap") return
    const nextStep = steps[stepIndex + 1]
    if (!nextStep?.route) return
    if (routeMatches(route, nextStep.route)) {
      setStepIndex((i) => Math.min(i + 1, steps.length - 1))
    }
  }, [active, step, stepIndex, route, steps])

  // 'next' steps that need a specific route (typically step one, landing
  // wherever "Start tour" was clicked): get there directly. Nothing for the
  // user to tap here — the step just isn't reachable without it.
  useEffect(() => {
    if (!active || !step || step.advance !== "next") return
    if (step.route && !routeMatches(route, step.route)) navigate(step.route)
  }, [active, step, route, navigate])

  return {
    active,
    stepIndex,
    step,
    totalSteps: steps.length,
    isLast: stepIndex === steps.length - 1,
    start,
    next,
    finish,
    skip,
    confirmTap,
  }
}
