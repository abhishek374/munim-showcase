import * as React from "react"
import { TOUR_DONE_TARGET, type TourStep } from "../tour-steps"
import { TourCard, TourLoadingCard } from "./TourCard"

const SPOTLIGHT_PAD = 8
/** Coachmark width on desktop/tablet; phone uses a full-width bottom sheet instead. */
const CARD_WIDTH = 320

/** Below this the coachmark becomes a bottom sheet — same breakpoint the
 *  sidebar drawer itself switches on (components/layout/Sidebar.tsx). */
function useIsPhone(): boolean {
  const [isPhone, setIsPhone] = React.useState(
    () => typeof window !== "undefined" && !window.matchMedia("(min-width: 768px)").matches,
  )
  React.useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)")
    const onChange = () => setIsPhone(!mq.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])
  return isPhone
}

/**
 * Tracks the live bounding rect of `[data-tour="<target>"]`, re-measuring on
 * every animation frame so it follows scroll, resize, and layout shifts (a
 * route change mounting a slower tile, a tile flashing into view) without a
 * separate scroll/resize listener per case. Scrolls the target into view the
 * first time it is found so the tour never leaves it hidden off-screen — the
 * spotlight box itself is `pointer-events: none`, so this is the only place
 * the tour touches scrolling.
 */
function useTourTargetRect(target: string | null): DOMRect | null {
  const [rect, setRect] = React.useState<DOMRect | null>(null)

  React.useEffect(() => {
    if (!target) {
      setRect(null)
      return
    }
    let raf = 0
    let scrolled = false
    const tick = () => {
      const el = document.querySelector<HTMLElement>(`[data-tour="${target}"]`)
      if (el) {
        if (!scrolled) {
          el.scrollIntoView({ block: "center", behavior: "smooth" })
          scrolled = true
        }
        const next = el.getBoundingClientRect()
        setRect((prev) =>
          prev &&
          prev.top === next.top &&
          prev.left === next.left &&
          prev.width === next.width &&
          prev.height === next.height
            ? prev
            : next,
        )
      } else {
        scrolled = false
        setRect(null)
      }
      raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(raf)
  }, [target])

  return rect
}

export function TourOverlay({
  step,
  stepIndex,
  totalSteps,
  isLast,
  onNext,
  onFinish,
  onSkip,
}: {
  step: TourStep
  stepIndex: number
  totalSteps: number
  isLast: boolean
  onNext: () => void
  onFinish: () => void
  onSkip: () => void
}) {
  const isPhone = useIsPhone()
  const isDone = step.target === TOUR_DONE_TARGET
  const rect = useTourTargetRect(isDone ? null : step.target)
  const waitingForTarget = !isDone && !rect

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onSkip()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onSkip])

  const [viewport, setViewport] = React.useState(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 0,
    h: typeof window !== "undefined" ? window.innerHeight : 0,
  }))
  React.useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight })
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])

  const showSheet = !isDone && rect && isPhone
  const showFloating = !isDone && rect && !isPhone
  // Shared with the sheet's own isPanelSizedTarget below: a target this tall
  // (the sidebar/drawer <aside>, top 0 to viewport bottom) has no "space
  // above" or "space below" to dodge into — the below/above math further
  // down divides by zero space and pushes the card off-screen entirely.
  const isPanelSizedTarget = rect ? rect.height > viewport.h * 0.5 : false

  let floatingStyle: React.CSSProperties = {}
  if (showFloating && rect) {
    if (isPanelSizedTarget) {
      // Dock beside the panel instead of above/below it, vertically centered.
      floatingStyle = {
        top: "50%",
        transform: "translateY(-50%)",
        left: Math.min(rect.right + SPOTLIGHT_PAD + 10, Math.max(16, viewport.w - CARD_WIDTH - 16)),
        width: CARD_WIDTH,
      }
    } else {
      const spaceBelow = viewport.h - rect.bottom
      const below = spaceBelow > 220
      floatingStyle = {
        top: below ? rect.bottom + SPOTLIGHT_PAD + 10 : undefined,
        bottom: below ? undefined : viewport.h - rect.top + SPOTLIGHT_PAD + 10,
        left: Math.min(Math.max(rect.left, 16), Math.max(16, viewport.w - CARD_WIDTH - 16)),
        width: CARD_WIDTH,
      }
    }
  }

  // Phone sheet: normally pinned to the screen's bottom edge, EXCEPT that
  // must never be allowed to bury the very target it's introducing (the
  // composer sits right at the bottom of the screen it belongs to — a
  // sheet pinned under it there would cover it completely). For any target
  // that isn't itself a near-full-height panel (the sidebar/drawer, which a
  // sheet is expected to sit over), dodge to whichever side — below or
  // above — actually has room; only fall back to the flush bottom dock when
  // neither side does.
  const MIN_DODGE_SPACE = 170
  let sheetStyle: React.CSSProperties = { bottom: 0 }
  let sheetDocked = true
  if (showSheet && rect) {
    const spaceBelow = viewport.h - rect.bottom
    const spaceAbove = rect.top
    if (!isPanelSizedTarget && spaceBelow >= MIN_DODGE_SPACE) {
      sheetStyle = { top: rect.bottom + SPOTLIGHT_PAD }
      sheetDocked = false
    } else if (!isPanelSizedTarget && spaceAbove >= MIN_DODGE_SPACE) {
      sheetStyle = { bottom: Math.max(viewport.h - rect.top + SPOTLIGHT_PAD, 0) }
      sheetDocked = false
    }
  }

  return (
    <div
      className="fixed inset-0"
      style={{ zIndex: 200, pointerEvents: "none" }}
      role="dialog"
      aria-modal="true"
      aria-label={step.title}
    >
      {/* Spotlight cut-out: a box-shadow large enough to dim the rest of the
          viewport while leaving the target's own rect (plus padding) clear.
          Purely visual — pointer-events stay off so nothing under it, the
          target included, is ever blocked from a real click or scroll. */}
      {!isDone && rect && (
        <div
          aria-hidden
          style={{
            position: "fixed",
            top: rect.top - SPOTLIGHT_PAD,
            left: rect.left - SPOTLIGHT_PAD,
            width: rect.width + SPOTLIGHT_PAD * 2,
            height: rect.height + SPOTLIGHT_PAD * 2,
            borderRadius: 12,
            boxShadow: "0 0 0 9999px rgba(10,9,8,.62)",
          }}
        />
      )}
      {/* Full dim while the target hasn't mounted yet (route just changed and
          the page is still rendering) or for the closing Done card. */}
      {(isDone || waitingForTarget) && (
        <div aria-hidden style={{ position: "fixed", inset: 0, background: "rgba(10,9,8,.62)" }} />
      )}

      {isDone ? (
        <div className="fixed inset-0 flex items-center justify-center px-4" style={{ pointerEvents: "auto" }}>
          <div style={{ width: CARD_WIDTH, maxWidth: "calc(100vw - 32px)" }}>
            <TourCard
              step={step}
              stepIndex={stepIndex}
              totalSteps={totalSteps}
              isLast={isLast}
              onNext={onFinish}
              onSkip={onSkip}
            />
          </div>
        </div>
      ) : waitingForTarget ? (
        // The route just changed (or a slow board is still on its first
        // load) and this step's target hasn't mounted yet. Never an error,
        // never a blank dim screen: useTourTargetRect above keeps polling on
        // every animation frame regardless of which branch is rendering, so
        // this swaps out for the real spotlighted coachmark automatically
        // the moment the target appears.
        <div className="fixed inset-0 flex items-center justify-center px-4" style={{ pointerEvents: "auto" }}>
          <div style={{ width: CARD_WIDTH, maxWidth: "calc(100vw - 32px)" }}>
            <TourLoadingCard onSkip={onSkip} label={step.loadingLabel} />
          </div>
        </div>
      ) : showSheet ? (
        <div className="fixed inset-x-0" style={{ ...sheetStyle, pointerEvents: "auto" }}>
          <TourCard
            step={step}
            stepIndex={stepIndex}
            totalSteps={totalSteps}
            isLast={isLast}
            onNext={onNext}
            onSkip={onSkip}
            sheet
            flush={sheetDocked}
          />
        </div>
      ) : showFloating ? (
        <div className="fixed" style={{ ...floatingStyle, pointerEvents: "auto" }}>
          <TourCard
            step={step}
            stepIndex={stepIndex}
            totalSteps={totalSteps}
            isLast={isLast}
            onNext={onNext}
            onSkip={onSkip}
          />
        </div>
      ) : null}
    </div>
  )
}
