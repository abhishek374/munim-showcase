/**
 * useTileVisible — progressive-loading helper for spec-driven boards.
 *
 * Returns a ref to attach to the tile's placeholder element and a boolean that
 * becomes true (and stays true) once the element approaches the viewport.
 * The first `eager` tiles (index < eagerCount) are considered visible
 * immediately so they mount without waiting for an intersection.
 *
 * Caller contract:
 *   - Attach `ref` to a stable container element (the skeleton wrapper).
 *   - Do not call the tile's data hook or render function until `visible` is true.
 *   - Once true, `visible` never reverts — the tile stays mounted.
 */
import { useEffect, useRef, useState } from "react"
import { PRINT_PREPARE_EVENT } from "@/lib/print-prepare"

interface Options {
  /** Index of this tile in the rendered list (0-based). */
  index: number
  /** How many tiles at the top should mount immediately (default 2). */
  eagerCount?: number
  /**
   * IntersectionObserver rootMargin — controls how far ahead of the viewport
   * the tile wakes up. A generous margin hides any loading flicker from users
   * who scroll at a normal pace.
   */
  rootMargin?: string
}

export function useTileVisible({
  index,
  eagerCount = 2,
  rootMargin = "400px 0px",
}: Options): { ref: React.RefObject<HTMLDivElement | null>; visible: boolean } {
  const isEager = index < eagerCount
  const [visible, setVisible] = useState(isEager)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    // Already visible (eager tile or previously activated) — nothing to do.
    if (visible) return
    const el = ref.current
    if (!el || typeof IntersectionObserver === "undefined") {
      // Fallback: activate immediately if the browser doesn't support IO.
      setVisible(true)
      return
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin },
    )

    observer.observe(el)
    // A print mounts every deferred tile at once — a skeleton must never
    // print (lib/print-prepare.ts dispatches this on beforeprint and from the
    // board menu's Print item, which then waits for the tiles to settle).
    const onPrintPrepare = () => {
      setVisible(true)
      observer.disconnect()
    }
    window.addEventListener(PRINT_PREPARE_EVENT, onPrintPrepare)
    return () => {
      observer.disconnect()
      window.removeEventListener(PRINT_PREPARE_EVENT, onPrintPrepare)
    }
    // `rootMargin` and `visible` are intentionally omitted from deps —
    // we only set up the observer once per mount and tear it down on activation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return { ref, visible }
}
