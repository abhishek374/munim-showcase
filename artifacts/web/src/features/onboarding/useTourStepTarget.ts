import * as React from "react"
import { TOUR_STEP_EVENT } from "./events"

/**
 * The onboarding tour's currently spotlighted `data-tour` target, or null
 * when the tour isn't active. Event-bus, not context (same reasoning as
 * TOUR_OPEN_SIDEBAR_EVENT): the components that need this — e.g. ActionItem,
 * rendered on every board far from TourRoot — would otherwise need a
 * provider threaded through the whole app just for a handful of tour steps.
 */
export function useTourStepTarget(): string | null {
  const [target, setTarget] = React.useState<string | null>(null)

  React.useEffect(() => {
    function onStep(e: Event) {
      setTarget((e as CustomEvent<{ target: string | null }>).detail.target)
    }
    window.addEventListener(TOUR_STEP_EVENT, onStep)
    return () => window.removeEventListener(TOUR_STEP_EVENT, onStep)
  }, [])

  return target
}
