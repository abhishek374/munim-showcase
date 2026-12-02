import { X } from "lucide-react"
import { Spinner } from "@/components/ui/spinner"
import type { TourStep } from "../tour-steps"
import { tourStepBody, usePresetQuestions } from "@/features/ask/presets"

/**
 * The coachmark's actual content — shared between the floating card (desktop),
 * the bottom sheet (phone), and the centered Done card, so all three carry the
 * same title/body/progress-dots/button furniture and only differ in how the
 * outer TourOverlay positions them.
 */
export function TourCard({
  step,
  stepIndex,
  totalSteps,
  isLast,
  onNext,
  onSkip,
  sheet = false,
  flush = true,
  primaryLabel,
}: {
  step: TourStep
  stepIndex: number
  totalSteps: number
  isLast: boolean
  onNext: () => void
  onSkip: () => void
  sheet?: boolean
  /** Sheet variant only: true when docked flush against the screen's bottom
   *  edge (the classic look). False when the sheet had to float above or
   *  below its target instead, to avoid burying it — full corner radius and
   *  a little breathing room from the screen edges in that case. */
  flush?: boolean
  /** Defaults to "Next" / "Finish" on the last step. Omit the button entirely
   *  for a 'tap' step — the real UI is what advances it. */
  primaryLabel?: string
}) {
  const showButton = step.advance === "next"
  // A brand's Ask example names its own data (presets.ts); legacy keeps the step's body.
  const body = tourStepBody(step.id, step.body, usePresetQuestions())

  return (
    <div
      className={
        sheet
          ? flush
            ? "rounded-t-2xl border-t px-5 pt-4 pb-6 shadow-lg"
            : "rounded-2xl border mx-4 px-5 pt-4 pb-5 shadow-lg"
          : "rounded-[14px] border px-4 pt-3.5 pb-4 shadow-lg"
      }
      style={{ background: "var(--surface)", borderColor: "var(--rule2)" }}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-bold leading-snug" style={{ color: "var(--ink)" }}>
            {step.title}
          </div>
          <p className="text-[12.5px] mt-1 leading-relaxed" style={{ color: "var(--mut)" }}>
            {body}
          </p>
        </div>
        <button
          type="button"
          aria-label="Skip the tour"
          title="Skip the tour"
          onClick={onSkip}
          className="shrink-0 flex items-center justify-center w-6 h-6 rounded-[7px]"
          style={{ color: "var(--mut2)" }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex items-center justify-between mt-3">
        {/* Progress dots */}
        <div className="flex items-center gap-1.5" aria-hidden>
          {Array.from({ length: totalSteps }).map((_, i) => (
            <span
              key={i}
              className="rounded-full"
              style={{
                width: i === stepIndex ? 14 : 5,
                height: 5,
                background: i === stepIndex ? "var(--acc)" : "var(--rule2)",
                transition: "width 160ms ease",
              }}
            />
          ))}
        </div>

        {showButton ? (
          <button
            type="button"
            onClick={onNext}
            className="rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {primaryLabel ?? (isLast ? "Finish" : "Next")}
          </button>
        ) : (
          <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
            Tap it to continue
          </span>
        )}
      </div>
    </div>
  )
}

/**
 * Shown instead of the real coachmark while the current step's target hasn't
 * mounted yet — usually a route just changed and the destination is still
 * loading its first data (BoardChrome's BoardLoadingStrip is the same signal,
 * board-side). Never an error and never a blank overlay: TourOverlay's own
 * rAF polling (useTourTargetRect) keeps looking every frame regardless of
 * which card is showing, and swaps this out for the real TourCard the
 * instant the target appears — this component does no polling of its own.
 */
export function TourLoadingCard({
  onSkip,
  label = "the page",
}: {
  onSkip: () => void
  /** What's loading, e.g. "the Pulse Digest" — see TourStep.loadingLabel. */
  label?: string
}) {
  return (
    <div
      className="rounded-[14px] border px-4 py-3.5 shadow-lg flex items-center gap-2.5"
      style={{ background: "var(--surface)", borderColor: "var(--rule2)" }}
    >
      <Spinner className="size-4 shrink-0" style={{ color: "var(--acc)" }} />
      <span className="text-[12.5px] flex-1" style={{ color: "var(--mut)" }}>
        Loading {label}&hellip;
      </span>
      <button
        type="button"
        aria-label="Skip the tour"
        title="Skip the tour"
        onClick={onSkip}
        className="shrink-0 flex items-center justify-center w-6 h-6 rounded-[7px]"
        style={{ color: "var(--mut2)" }}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
