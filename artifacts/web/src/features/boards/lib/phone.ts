/**
 * Phone rules every board chart and table follows — one place, so a new tile
 * gets them by calling these, not by re-deciding them
 * (BOARD-DESIGN-GUIDELINES §9, phone review 20-Nov-2026).
 */
import { useIsMobile } from "@/hooks/use-mobile"

/** True below the md breakpoint (768px) — the same line Tailwind's `md:` draws. */
export const usePhone = useIsMobile

/**
 * Most value labels a phone chart prints on its marks. Past this, ~300px of
 * plot gives each label under 36px and they overlap each other and the bars
 * (the weekday chart printed 21 labels; the live band 24). The values stay one
 * tap away in the tooltip.
 */
export const PHONE_MAX_MARK_LABELS = 8

/** Whether a chart with `marks` labelled marks should print them. */
export function useMarkLabels(marks: number): boolean {
  const phone = usePhone()
  return !phone || marks <= PHONE_MAX_MARK_LABELS
}

/** Plot height: a phone chart gets more height, since it has less width. */
export function usePlotHeight(desktop: number, phone = Math.round(desktop * 1.25)): number {
  return usePhone() ? phone : desktop
}
