/**
 * ActionItem — the shared board-action renderer.
 *
 * These drive the REAL component, not a replica. The claim this file exists to
 * prove is the one the whole refactor rests on: the board tile and the
 * cross-board pane are ONE component over ONE flag record, so flagging in one
 * place shows up in the other without a refetch. A hand-written stand-in would
 * pass whether or not that were true.
 */
import * as React from "react"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

import { ActionItem } from "./ActionItem"
import { ActionsDockBus } from "./ActionsAskDock"
import { TOUR_STEP_EVENT, TOUR_TAP_EVENT } from "@/features/onboarding/events"
import { __resetFlagStoreForTests } from "../flag-store"
import type { BoardActionItem } from "../types"

const ITEM: BoardActionItem = {
  id: "store-vs-expected:yelahanka",
  boardSlug: "network-pulse",
  boardTitle: "Sales Deep Dive",
  sourceTileKey: "network-pulse:needs-you",
  severity: "act_today",
  impactRupees: 40_000,
  title: "Yelahanka took −10.6% against expectation",
  body: "₹4.2L against ₹4.6L expected — and +5.8% against its own usual weekday.",
  action: "Ask the store lead what changed — stock, staffing or footfall",
  contextLine: "₹40.0k short on the day · expectation is the demand forecast, not last year",
  why: "Yesterday is compared with what the demand forecast expected of Yelahanka on this weekday.",
  drivers: [
    { label: "Bills", value: "1,240", unit: "−6.2% vs 7-day avg" },
    { label: "Average bill", value: "₹339", unit: "−4.1% vs 7-day avg" },
  ],
}

function renderItem(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/boards/actions" }).hook}>{ui}</Router>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  __resetFlagStoreForTests()
})

describe("ActionItem", () => {
  const ACTION_ROW = [
    "Ask Munim",
    "Send on WhatsApp",
    "Flag for follow-up",
    "Report a data discrepancy",
  ]

  it("states the exception exactly as the board does, with the action line", () => {
    renderItem(<ActionItem item={ITEM} />)

    expect(screen.getByText(ITEM.title)).toBeInTheDocument()
    expect(screen.getByText(ITEM.body)).toBeInTheDocument()
    // The arrow is drawn by the component, so the action text carries no "→".
    expect(screen.getByText(`→ ${ITEM.action}`)).toBeInTheDocument()
  })

  it("keeps the contribution analysis behind the chevron until asked", async () => {
    const user = userEvent.setup()
    renderItem(<ActionItem item={ITEM} />)

    // Collapsed: no drivers panel.
    expect(screen.queryByText("WHAT MOVED IT")).not.toBeInTheDocument()
    expect(screen.queryByText("Bills")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Expand" }))

    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()
    expect(screen.getByText(ITEM.contextLine!)).toBeInTheDocument()
    expect(screen.getByText(ITEM.why!)).toBeInTheDocument()
    expect(screen.getByText("Bills")).toBeInTheDocument()
    expect(screen.getByText("−6.2% vs 7-day avg")).toBeInTheDocument()
  })

  it("offers the chevron on every item, detail or not", () => {
    const bare: BoardActionItem = { ...ITEM, contextLine: undefined, why: undefined, drivers: [] }
    renderItem(<ActionItem item={bare} />)

    // Every row opens into at least the action icons, so every row gets the
    // control — and it is what carries aria-expanded for a screen reader.
    expect(screen.getByRole("button", { name: "Expand" })).toBeInTheDocument()
    expect(screen.getByText(bare.title)).toBeInTheDocument()
  })

  it("hides the board chip on the board's own tile and shows it in the roll-up", () => {
    const { unmount } = renderItem(<ActionItem item={ITEM} showBoardChip={false} />)
    expect(screen.queryByRole("button", { name: ITEM.boardTitle })).not.toBeInTheDocument()
    unmount()

    renderItem(<ActionItem item={ITEM} />)
    expect(screen.getByRole("button", { name: ITEM.boardTitle })).toBeInTheDocument()
  })

  it("brings the action row out with the detail, not before it", async () => {
    const user = userEvent.setup()
    renderItem(<ActionItem item={ITEM} />)

    // Collapsed: four icons under every row read as chrome, so none are drawn.
    for (const label of ACTION_ROW) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument()
    }

    await user.click(screen.getByText(ITEM.title))

    for (const label of ACTION_ROW) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
    }

    // Detail first, then the icons — the row answers "what happened" before
    // it offers "what to do about it".
    const detail = screen.getByText("WHAT MOVED IT")
    const firstIcon = screen.getByRole("button", { name: "Ask Munim" })
    expect(detail.compareDocumentPosition(firstIcon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("opens an item with no detail into its action row, like any other", async () => {
    const user = userEvent.setup()
    const bare: BoardActionItem = { ...ITEM, contextLine: undefined, why: undefined, drivers: [] }
    renderItem(<ActionItem item={bare} />)

    // Collapsed reads identically to a detailed row — that uniformity is the
    // point, a list where only some rows carry icons reads as broken render.
    for (const label of ACTION_ROW) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument()
    }

    await user.click(screen.getByText(bare.title))

    for (const label of ACTION_ROW) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
    }
    // Nothing to say about what moved it, so it says nothing.
    expect(screen.queryByText("WHAT MOVED IT")).not.toBeInTheDocument()
  })

  it("toggles from a click anywhere on the card, and back again", async () => {
    const user = userEvent.setup()
    renderItem(<ActionItem item={ITEM} />)

    expect(screen.queryByText("WHAT MOVED IT")).not.toBeInTheDocument()

    await user.click(screen.getByText(ITEM.body))
    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()

    await user.click(screen.getByText(ITEM.body))
    expect(screen.queryByText("WHAT MOVED IT")).not.toBeInTheDocument()
  })

  it("does not collapse when an action icon inside it is used", async () => {
    const user = userEvent.setup()
    renderItem(<ActionItem item={ITEM} />)

    await user.click(screen.getByText(ITEM.title))
    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Flag for follow-up" }))

    // The flag took, and the card the user was reading is still open.
    expect(screen.getByText("flagged")).toBeInTheDocument()
    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()
  })

  /**
   * The load-bearing test. Two ActionItems for the SAME item stand in for the
   * board tile and the cross-board pane. Flagging one must light up the other,
   * because they read one record rather than each holding their own useState.
   */
  it("shares one flag record across every surface showing the item", async () => {
    const user = userEvent.setup()
    renderItem(
      <>
        <div data-testid="board-tile">
          <ActionItem item={ITEM} showBoardChip={false} />
        </div>
        <div data-testid="actions-pane">
          <ActionItem item={ITEM} />
        </div>
      </>,
    )

    const tile = within(screen.getByTestId("board-tile"))
    const pane = within(screen.getByTestId("actions-pane"))

    expect(tile.queryByText("flagged")).not.toBeInTheDocument()
    expect(pane.queryByText("flagged")).not.toBeInTheDocument()

    // The action row rides with the detail, so open both surfaces first.
    await user.click(tile.getByText(ITEM.title))
    await user.click(pane.getByText(ITEM.title))

    // Flag from the board tile…
    await user.click(tile.getByRole("button", { name: "Flag for follow-up" }))

    // …and the pane knows, with no refetch and no shared parent state.
    expect(tile.getByText("flagged")).toBeInTheDocument()
    expect(pane.getByText("flagged")).toBeInTheDocument()

    // Un-flagging from the OTHER surface clears both — "acted upon" is the
    // same affordance, cleared by un-flagging (handoff §3).
    await user.click(pane.getByRole("button", { name: "Remove follow-up flag" }))

    expect(tile.queryByText("flagged")).not.toBeInTheDocument()
    expect(pane.queryByText("flagged")).not.toBeInTheDocument()
  })

  it("keys the flag by board + tile + item, so a different item is unaffected", async () => {
    const user = userEvent.setup()
    const other: BoardActionItem = { ...ITEM, id: "forward-28", title: "Next 28 days" }

    renderItem(
      <>
        <div data-testid="a">
          <ActionItem item={ITEM} />
        </div>
        <div data-testid="b">
          <ActionItem item={other} />
        </div>
      </>,
    )

    await user.click(within(screen.getByTestId("a")).getByText(ITEM.title))
    await user.click(within(screen.getByTestId("a")).getByRole("button", { name: "Flag for follow-up" }))

    expect(within(screen.getByTestId("a")).getByText("flagged")).toBeInTheDocument()
    expect(within(screen.getByTestId("b")).queryByText("flagged")).not.toBeInTheDocument()
  })

  it("links the board chip to the source tile, not just the board", async () => {
    const user = userEvent.setup()
    const loc = memoryLocation({ path: "/boards/actions", record: true })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <Router hook={loc.hook}>
          <ActionItem item={ITEM} />
        </Router>
      </QueryClientProvider>,
    )

    await user.click(screen.getByRole("button", { name: ITEM.boardTitle }))

    expect(loc.history.at(-1)).toBe(
      `/boards/${ITEM.boardSlug}?tile=${encodeURIComponent(ITEM.sourceTileKey)}`,
    )
  })
})

describe("ActionItem — Ask Munim inside the Actions page's dock (6-Sep)", () => {
  it("opens the page's dock with the item instead of navigating away when a dock bus is provided", async () => {
    const user = userEvent.setup()
    const open = vi.fn()
    renderItem(
      <ActionsDockBus.Provider value={open}>
        <ActionItem item={ITEM} />
      </ActionsDockBus.Provider>,
    )
    await user.click(screen.getByText(ITEM.title))
    await user.click(screen.getByRole("button", { name: "Ask Munim" }))
    expect(open).toHaveBeenCalledWith(ITEM)
  })
})

describe("ActionItem — tour tap confirmation (regression, 8-Sep)", () => {
  /**
   * The dock path never navigates, so the onboarding tour's
   * "needs-you-first-ask" step (a 'tap' step that used to detect completion
   * via a route change to /ask) can no longer see the click that way — it
   * used to hang on "Loading this part of the board…" forever. The row must
   * confirm the tap itself, but ONLY when it is actually the row the tour is
   * currently spotlighting.
   */
  it("fires TOUR_TAP_EVENT when this row is the tour's active target", async () => {
    const user = userEvent.setup()
    const onTap = vi.fn()
    window.addEventListener(TOUR_TAP_EVENT, onTap)
    try {
      renderItem(
        <ActionsDockBus.Provider value={vi.fn()}>
          <ActionItem item={ITEM} askTourTarget="needs-you-first-ask" defaultExpanded />
        </ActionsDockBus.Provider>,
      )
      // useTourStepTarget() only knows the active target via this event —
      // simulating what TourRoot broadcasts once the tour reaches this step.
      window.dispatchEvent(new CustomEvent(TOUR_STEP_EVENT, { detail: { target: "needs-you-first-ask" } }))

      await user.click(screen.getByRole("button", { name: "Ask Munim" }))

      expect(onTap).toHaveBeenCalledTimes(1)
      expect((onTap.mock.calls[0][0] as CustomEvent<{ target: string }>).detail.target).toBe(
        "needs-you-first-ask",
      )
    } finally {
      window.removeEventListener(TOUR_TAP_EVENT, onTap)
    }
  })

  it("does not fire TOUR_TAP_EVENT for a row the tour isn't currently spotlighting", async () => {
    const user = userEvent.setup()
    const onTap = vi.fn()
    window.addEventListener(TOUR_TAP_EVENT, onTap)
    try {
      renderItem(
        <ActionsDockBus.Provider value={vi.fn()}>
          <ActionItem item={ITEM} defaultExpanded />
        </ActionsDockBus.Provider>,
      )
      await user.click(screen.getByRole("button", { name: "Ask Munim" }))
      expect(onTap).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(TOUR_TAP_EVENT, onTap)
    }
  })
})
