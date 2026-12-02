/**
 * useTileVisible defers a tile's body until it nears the viewport. A print
 * cannot wait for scrolling: the print preparation event wakes every
 * deferred tile so a skeleton never prints (16-Sep-2026).
 */
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PRINT_PREPARE_EVENT } from "@/lib/print-prepare"
import { useTileVisible } from "./useTileVisible"

/** An IntersectionObserver that never fires — the tile stays below the fold. */
class IdleObserver {
  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()
  takeRecords = vi.fn(() => [])
  root = null
  rootMargin = ""
  thresholds = []
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", IdleObserver)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Tile({ index }: { index: number }) {
  const { ref, visible } = useTileVisible({ index, eagerCount: 2 })
  return <div ref={ref}>{visible ? "body" : "skeleton"}</div>
}

describe("useTileVisible", () => {
  it("mounts the first tiles eagerly and defers the rest", () => {
    render(
      <>
        <Tile index={0} />
        <Tile index={5} />
      </>,
    )
    expect(screen.getAllByText("body")).toHaveLength(1)
    expect(screen.getAllByText("skeleton")).toHaveLength(1)
  })

  it("wakes a deferred tile on the print preparation event", () => {
    render(<Tile index={5} />)
    expect(screen.getByText("skeleton")).toBeTruthy()
    act(() => {
      window.dispatchEvent(new Event(PRINT_PREPARE_EVENT))
    })
    expect(screen.getByText("body")).toBeTruthy()
  })
})
