/**
 * The tour's state machine, exercised directly (no overlay/DOM spotlighting
 * involved — that's TourOverlay's job) against a small three-step fixture:
 *   a (route "/ask", advance next) -> b (no route, advance tap) -> c (route
 *   "/digest", advance next)
 *
 * The router is mocked (a controlled `route` string plus a spy `navigate`,
 * not a real wouter Router) and the flag store is the real tour-flag.ts
 * backed by jsdom's real localStorage — cheap enough to exercise for real
 * rather than mock, and it proves finish()/skip() actually persist rather
 * than just calling a spy.
 */
import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as React from "react"
import { useTourEngine } from "./tour-engine"
import { TOUR_DONE_TARGET, TOUR_STEPS, type TourStep } from "./tour-steps"
import { markTourCompleted, markTourDismissed, readTourFlag } from "./tour-flag"

const USER_ID = "test-user-1"

const STEPS: TourStep[] = [
  { id: "a", route: "/ask", target: "target-a", title: "A", body: "a", advance: "next" },
  { id: "b", target: "target-b", title: "B", body: "b", advance: "tap" },
  { id: "c", route: "/digest", target: "target-c", title: "C", body: "c", advance: "next" },
]

/** A minimal stand-in for wouter's [location, navigate] — a mocked router,
 *  not the real thing, so the engine's own logic is what's under test. */
function useHarness(initialRoute: string) {
  const [route, setRoute] = React.useState(initialRoute)
  const navigate = React.useRef(vi.fn((path: string) => setRoute(path))).current
  const engine = useTourEngine({
    route,
    navigate,
    steps: STEPS,
    onFinish: () => markTourCompleted(USER_ID),
    onSkip: () => markTourDismissed(USER_ID),
  })
  return { engine, route, navigate }
}

describe("useTourEngine", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("navigates to the first step's own route on start, then advances on next()", () => {
    const { result } = renderHook(() => useHarness("/somewhere-else"))

    act(() => result.current.engine.start())
    expect(result.current.navigate).toHaveBeenCalledWith("/ask")
    expect(result.current.route).toBe("/ask")
    expect(result.current.engine.step?.id).toBe("a")

    act(() => result.current.engine.next())
    expect(result.current.engine.step?.id).toBe("b")
  })

  it("does not need a route to enter a step that doesn't declare one", () => {
    // Step b has no `route` — the engine must never try to navigate for it.
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.next())
    expect(result.current.engine.step?.id).toBe("b")
    expect(result.current.navigate).toHaveBeenCalledTimes(0)
  })

  it("waits for the route on a 'tap' step instead of advancing on next()", () => {
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.next()) // -> step b, advance: 'tap'
    expect(result.current.engine.step?.id).toBe("b")

    // Calling next() directly must NOT move a 'tap' step — only the app's
    // own route changing (simulating the user's real click elsewhere) does.
    act(() => result.current.engine.next())
    expect(result.current.engine.step?.id).toBe("b")

    act(() => result.current.navigate("/digest"))
    expect(result.current.engine.step?.id).toBe("c")
  })

  it("marks the tour completed only once finish() is called", () => {
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    expect(readTourFlag(USER_ID).completedAt).toBeUndefined()

    act(() => result.current.engine.finish())
    expect(result.current.engine.active).toBe(false)
    expect(readTourFlag(USER_ID).completedAt).toBeDefined()
  })

  it("skip() dismisses (counts toward the cap) without completing", () => {
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.skip())

    const flag = readTourFlag(USER_ID)
    expect(result.current.engine.active).toBe(false)
    expect(flag.completedAt).toBeUndefined()
    expect(flag.dismissedCount).toBe(1)
  })

  // ── confirmTap: a 'tap' step whose action doesn't change the route ─────
  // Some real UI actions a tap step spotlights don't navigate anywhere (e.g.
  // Ask Munim's dock/sheet, which opens in place — see ActionItem.tsx and
  // TOUR_TAP_EVENT). Those confirm themselves directly instead of via route
  // arrival.
  it("confirmTap advances a 'tap' step matching its own target", () => {
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.next()) // -> step b, advance: 'tap'
    expect(result.current.engine.step?.id).toBe("b")

    // Advances straight from b to c without step b ever needing (or getting)
    // a route to arrive at — landing on c separately triggers its own
    // route-forcing effect (already covered by the "navigates … on start"
    // test above), which is unrelated to what confirmTap itself needed.
    act(() => result.current.engine.confirmTap("target-b"))
    expect(result.current.engine.step?.id).toBe("c")
  })

  it("confirmTap ignores a target that isn't the step actually current", () => {
    const { result } = renderHook(() => useHarness("/ask"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.next()) // -> step b, advance: 'tap'

    // A stray/late event naming some other target, or the current step's own
    // target while it's a 'next' step (not 'tap'), must not skip anyone ahead.
    act(() => result.current.engine.confirmTap("target-a"))
    act(() => result.current.engine.confirmTap("some-other-target"))
    expect(result.current.engine.step?.id).toBe("b")
  })

  // ── /ask-with-query tap detection ──────────────────────────────────────
  // Several real Ask-Munim entry points elsewhere in the app (Sidebar,
  // BoardChrome, PulseMenu, …) still navigate to `/ask?ctx=…&ref=…`, not bare
  // `/ask` — none of them are tour steps today, but the engine's route
  // matching has to tolerate a query string regardless of which real click
  // eventually relies on it.
  const QUERY_STEPS: TourStep[] = [
    { id: "row", target: "row", title: "Row", body: "row", advance: "next" },
    { id: "ask-icon", target: "ask-icon", title: "Ask", body: "ask", advance: "tap" },
    { id: "done", route: "/ask", target: TOUR_DONE_TARGET, title: "Done", body: "done", advance: "next" },
  ]

  function useQueryHarness(initialRoute: string) {
    const [route, setRoute] = React.useState(initialRoute)
    // Real wouter's own navigate ultimately drives window.location via
    // history.pushState and useLocation() reads back location.pathname only
    // (query stripped) — but this mock, deliberately, passes the FULL string
    // straight through unmodified, so the engine's own pathname stripping
    // (not wouter's) is what this test actually exercises.
    const navigate = React.useRef(vi.fn((path: string) => setRoute(path))).current
    const engine = useTourEngine({ route, navigate, steps: QUERY_STEPS })
    return { engine, route, navigate }
  }

  it("detects a 'tap' step's route arrival even carrying a query string", () => {
    const { result } = renderHook(() => useQueryHarness("/boards/network-pulse"))
    act(() => result.current.engine.start())
    act(() => result.current.engine.next()) // -> "ask-icon", advance: 'tap'
    expect(result.current.engine.step?.id).toBe("ask-icon")

    // The real click's own navigation, query string and all.
    act(() => result.current.navigate("/ask?ctx=board&ref=network-pulse&q=Why+is+Store+3+down%3F"))

    expect(result.current.engine.step?.id).toBe("done")
  })

  // ── The shipped step list ────────────────────────────────────────────────
  describe("TOUR_STEPS", () => {
    it("holds 12 steps with 4 tap-advanced steps, ending on the Done sentinel", () => {
      expect(TOUR_STEPS).toHaveLength(12)
      expect(TOUR_STEPS.filter((s) => s.advance === "tap")).toHaveLength(4)
      expect(TOUR_STEPS.at(-1)?.target).toBe(TOUR_DONE_TARGET)
    })

    // Every step that crosses a real page navigation names what's loading,
    // so TourLoadingCard's brief flash mid-navigation says "Loading the
    // Pulse Digest…" rather than a generic "this part of the board" that
    // reads oddly for a page that isn't a board at all.
    it("names a loadingLabel on every step that declares its own route", () => {
      const routedSteps = TOUR_STEPS.filter((s) => s.route && s.target !== TOUR_DONE_TARGET)
      expect(routedSteps.length).toBeGreaterThan(0)
      for (const s of routedSteps) {
        expect(s.loadingLabel, `step "${s.id}" has a route but no loadingLabel`).toBeTruthy()
      }
    })

    it("spotlights the Sales board's first action row after stat-band, ending with Ask Munim's tap", () => {
      const ids = TOUR_STEPS.map((s) => s.id)
      const statBandIdx = ids.indexOf("stat-band")
      expect(ids.slice(statBandIdx + 1, statBandIdx + 4)).toEqual([
        "needs-you-first-item",
        "needs-you-first-whatsapp",
        "needs-you-first-ask",
      ])
      const askStep = TOUR_STEPS.find((s) => s.id === "needs-you-first-ask")
      expect(askStep?.advance).toBe("tap")
      // Deliberately no route on either: Ask Munim opens its dock/sheet in
      // place, so this tap confirms via TOUR_TAP_EVENT (see the regression
      // test below) rather than the engine waiting for a route that would
      // never arrive — and the Done card must not declare one either, or it
      // would force-navigate the user away from wherever they tapped Ask
      // Munim just to show a closing card.
      expect(askStep?.route).toBeUndefined()
      expect(TOUR_STEPS.at(-1)?.route).toBeUndefined()
    })

    // Regression: the shipped tour actually hung here (Abhishek, 8-Sep). Ask
    // Munim's row action used to navigate to /ask, which this step detected
    // via route arrival; it was changed to open an in-place dock/sheet on
    // every page (ActionsAskDock.tsx, "item rows open the reading dock
    // everywhere"), the route stopped changing, and the tap step's spotlight
    // sat on "Tap it to continue" forever even though the user's tap had
    // already done exactly what it promised.
    it("completes needs-you-first-ask via confirmTap without navigating away from the board", () => {
      // The real step definitions, isolated to just these two — start() always
      // resets to index 0, so this reaches the step under test directly rather
      // than replaying the other ten steps first.
      const askStep = TOUR_STEPS.find((s) => s.id === "needs-you-first-ask")!
      const doneStep = TOUR_STEPS.at(-1)!
      const { result } = renderHook(() => useAskStepHarness("/boards/network-pulse", [askStep, doneStep]))

      act(() => result.current.engine.start())
      expect(result.current.engine.step?.id).toBe("needs-you-first-ask")

      // The real dock/sheet opens in place — the board's own route never
      // changes, unlike every other tap step in this tour.
      act(() => result.current.engine.confirmTap("needs-you-first-ask"))
      expect(result.current.engine.step?.id).toBe("done")
      expect(result.current.route).toBe("/boards/network-pulse")
      expect(result.current.navigate).toHaveBeenCalledTimes(0)
    })
  })
})

function useAskStepHarness(initialRoute: string, steps: TourStep[]) {
  const [route, setRoute] = React.useState(initialRoute)
  const navigate = React.useRef(vi.fn((path: string) => setRoute(path))).current
  const engine = useTourEngine({ route, navigate, steps })
  return { engine, route, navigate }
}
