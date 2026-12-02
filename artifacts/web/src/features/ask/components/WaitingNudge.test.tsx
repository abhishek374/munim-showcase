/**
 * The waiting heartbeat (fix/ask-waiting-nudge): silent for the first 30s of
 * idleness, then a row that ticks the elapsed wait and escalates its wording
 * past ~2 minutes — the client-side guarantee that something visibly moves
 * even when the server's stage stream itself goes quiet (a Gemini capacity
 * fallback walk or a node retry, both silent to the client otherwise).
 */
import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WaitingNudge, deadlineFromSteps, lastStageAtOf } from "./WaitingNudge"
import type { AskStageEvent } from "../api"

afterEach(() => vi.useRealTimers())

describe("WaitingNudge", () => {
  it("renders nothing for the first ~30s of idleness", () => {
    vi.useFakeTimers()
    const since = Date.now()
    render(<WaitingNudge since={since} lastStageAt={null} />)
    expect(screen.queryByTestId("waiting-nudge")).toBeNull()
    act(() => {
      vi.advanceTimersByTime(29_000)
    })
    expect(screen.queryByTestId("waiting-nudge")).toBeNull()
  })

  it("appears at 30s idle, showing the elapsed wait", () => {
    vi.useFakeTimers()
    const since = Date.now()
    render(<WaitingNudge since={since} lastStageAt={null} />)
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(screen.getByTestId("waiting-nudge").textContent).toBe("Still working — 30s")
  })

  it("keeps ticking past a minute", () => {
    vi.useFakeTimers()
    const since = Date.now()
    render(<WaitingNudge since={since} lastStageAt={null} />)
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.getByTestId("waiting-nudge").textContent).toBe("Still working — 1m")
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(screen.getByTestId("waiting-nudge").textContent).toBe("Still working — 1m 10s")
  })

  it("escalates to the busy copy at 2 minutes, naming the deadline when the stream has carried one", () => {
    vi.useFakeTimers()
    const since = Date.now()
    render(<WaitingNudge since={since} lastStageAt={null} deadlineMs={180_000} />)
    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    expect(screen.getByTestId("waiting-nudge").textContent).toBe(
      "The model is busy — Munim will keep trying and offer a retry at 3m if nothing comes back.",
    )
  })

  it("phrases the busy copy with no hard number when no stage has carried the deadline yet", () => {
    vi.useFakeTimers()
    const since = Date.now()
    render(<WaitingNudge since={since} lastStageAt={null} />)
    act(() => {
      vi.advanceTimersByTime(120_000)
    })
    expect(screen.getByTestId("waiting-nudge").textContent).toBe(
      "The model is busy — Munim will keep trying for a bit longer, then offer a retry.",
    )
  })

  it("clears the moment a real stage arrives, then needs a fresh 30s of silence to reappear", () => {
    vi.useFakeTimers()
    const since = Date.now()
    const { rerender } = render(<WaitingNudge since={since} lastStageAt={null} />)
    act(() => {
      vi.advanceTimersByTime(40_000)
    })
    expect(screen.getByTestId("waiting-nudge")).toBeTruthy()

    // A real stage just landed — the caller re-renders with its timestamp.
    rerender(<WaitingNudge since={since} lastStageAt={Date.now()} />)
    expect(screen.queryByTestId("waiting-nudge")).toBeNull()

    act(() => {
      vi.advanceTimersByTime(29_000)
    })
    expect(screen.queryByTestId("waiting-nudge")).toBeNull()
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(screen.getByTestId("waiting-nudge")).toBeTruthy()
  })

  it("callers gate it on ask.isPending — unmounting it (the answer arrived) leaves nothing behind", () => {
    vi.useFakeTimers()
    const since = Date.now()
    const { unmount } = render(<WaitingNudge since={since} lastStageAt={null} />)
    act(() => {
      vi.advanceTimersByTime(40_000)
    })
    expect(screen.getByTestId("waiting-nudge")).toBeTruthy()
    unmount()
    expect(screen.queryByTestId("waiting-nudge")).toBeNull()
  })
})

describe("deadlineFromSteps / lastStageAtOf", () => {
  it("reads the latest deadlineMs any stage event carried", () => {
    const steps: AskStageEvent[] = [
      { stage: "reading history", at: 1, deadlineMs: 180_000 },
      { stage: "planning", at: 2 },
    ]
    expect(deadlineFromSteps(steps)).toBe(180_000)
  })

  it("is undefined when nothing carried one, and for an empty list", () => {
    expect(deadlineFromSteps([{ stage: "planning", at: 2 }])).toBeUndefined()
    expect(deadlineFromSteps([])).toBeUndefined()
  })

  it("lastStageAtOf reads the latest stage's own timestamp, null before the first one", () => {
    expect(
      lastStageAtOf([
        { stage: "a", at: 1 },
        { stage: "b", at: 42 },
      ]),
    ).toBe(42)
    expect(lastStageAtOf([])).toBeNull()
  })
})
