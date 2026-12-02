/**
 * Board print (16-Sep-2026): the print-boundary listeners AppLayout mounts.
 *
 * beforeprint runs the synchronous print preparation — deferred tiles told
 * to mount, short tiles marked to print unbroken, lazy images switched to
 * eager — and afterprint undoes the marks. Both also dispatch one window
 * `resize`, which never loops back on itself. (The resize is NOT what fixes
 * charts — recharts 2.x has no window listener; see use-print-resize.ts.)
 */
import { render, cleanup } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { PRINT_PREPARE_EVENT } from "@/lib/print-prepare"
import { PRINT_MODE_BELT_MS, usePrintResize } from "./use-print-resize"

afterEach(() => {
  cleanup()
  document.body.innerHTML = ""
  document.documentElement.removeAttribute("data-printing")
  vi.useRealTimers()
})

function Probe() {
  usePrintResize()
  return null
}

describe("usePrintResize", () => {
  it("dispatches a window resize on beforeprint", () => {
    render(<Probe />)
    const onResize = vi.fn()
    window.addEventListener("resize", onResize)
    window.dispatchEvent(new Event("beforeprint"))
    expect(onResize).toHaveBeenCalledTimes(1)
    window.removeEventListener("resize", onResize)
  })

  it("dispatches a window resize on afterprint too, to restore screen geometry", () => {
    render(<Probe />)
    const onResize = vi.fn()
    window.addEventListener("resize", onResize)
    window.dispatchEvent(new Event("afterprint"))
    expect(onResize).toHaveBeenCalledTimes(1)
    window.removeEventListener("resize", onResize)
  })

  it("never loops: a resize event does not itself trigger another print-boundary event", () => {
    render(<Probe />)
    const onBeforePrint = vi.fn()
    const onAfterPrint = vi.fn()
    window.addEventListener("beforeprint", onBeforePrint)
    window.addEventListener("afterprint", onAfterPrint)
    window.dispatchEvent(new Event("resize"))
    expect(onBeforePrint).not.toHaveBeenCalled()
    expect(onAfterPrint).not.toHaveBeenCalled()
    window.removeEventListener("beforeprint", onBeforePrint)
    window.removeEventListener("afterprint", onAfterPrint)
  })

  it("cleans up its listeners on unmount", () => {
    const { unmount } = render(<Probe />)
    unmount()
    const onResize = vi.fn()
    window.addEventListener("resize", onResize)
    window.dispatchEvent(new Event("beforeprint"))
    expect(onResize).not.toHaveBeenCalled()
    window.removeEventListener("resize", onResize)
  })

  // The Ctrl+P path: no async preparation is possible, but everything that
  // can be done synchronously inside beforeprint is — SKU thumbnails were
  // missing from both PDFs of the second real print because they were still
  // `loading="lazy"` below the fold.
  it("beforeprint switches lazy images in the print root to eager and wakes deferred tiles", () => {
    document.body.innerHTML =
      '<div data-print-root><section data-print-tile></section><img src="sku.png" loading="lazy" data-testid="thumb"></div>'
    render(<Probe />)
    const woke = vi.fn()
    window.addEventListener(PRINT_PREPARE_EVENT, woke)
    window.dispatchEvent(new Event("beforeprint"))
    window.removeEventListener(PRINT_PREPARE_EVENT, woke)
    expect(woke).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-testid="thumb"]')!.getAttribute("loading")).toBe("eager")
  })

  it("beforeprint enters print mode; afterprint leaves it and clears every mark", () => {
    document.body.innerHTML =
      '<div data-print-root><section data-print-tile data-print-keep></section><table style="--print-table-zoom: 0.7"></table></div>'
    render(<Probe />)
    window.dispatchEvent(new Event("beforeprint"))
    expect(document.documentElement.hasAttribute("data-printing")).toBe(true)
    expect(document.documentElement.style.getPropertyValue("--print-content-width")).toMatch(/^\d+px$/)
    window.dispatchEvent(new Event("afterprint"))
    expect(document.querySelector("[data-print-keep]")).toBeNull()
    expect(document.querySelector("table")!.style.getPropertyValue("--print-table-zoom")).toBe("")
    expect(document.documentElement.hasAttribute("data-printing")).toBe(false)
    expect(document.documentElement.style.getPropertyValue("--print-content-width")).toBe("")
  })

  // A browser that never fires afterprint must not leave the screen in the
  // narrowed print layout: the belt leaves print mode on its own.
  it("leaves print mode by itself if afterprint never comes", () => {
    vi.useFakeTimers()
    render(<Probe />)
    window.dispatchEvent(new Event("beforeprint"))
    expect(document.documentElement.hasAttribute("data-printing")).toBe(true)
    vi.advanceTimersByTime(PRINT_MODE_BELT_MS + 1)
    expect(document.documentElement.hasAttribute("data-printing")).toBe(false)
  })
})
