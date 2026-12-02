/**
 * The review verdict (HANDOFF §16 item 5, copy ACTIONS-RENDERING-GUIDELINES
 * §10.1) — a person's judgment on the DIAGNOSIS, offered only where there is
 * one, saved to the ledger, undoable, and honest about failing to save.
 */
import * as React from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

import { ActionItem } from "./ActionItem"
import { __resetFlagStoreForTests } from "../flag-store"
import type { BoardActionItem, ReviewVerdict } from "../types"

const INVESTIGATED: BoardActionItem = {
  id: "store-vs-expected:s7",
  boardSlug: "network-pulse",
  boardTitle: "Sales Deep Dive",
  sourceTileKey: "network-pulse:needs-you",
  severity: "act_today",
  impactRupees: 40_000,
  title: "Yelahanka took −10.6% against expectation",
  body: "₹4.2L against ₹4.6L expected — and +5.8% against its own usual weekday.",
  action: "Ask the store lead what changed — stock, staffing or footfall",
  why: "Bills accounts for the whole move; Average Bill Value (₹) moved the other way (+1.5%). Ruled out: Average Bill Value (₹) and Stock-out Rate %.",
  drivers: [{ label: "Bills", value: "1,240", unit: "-12.0% vs its own baseline — contributes" }],
  insight: {
    source: "declarative-scan",
    status: "ongoing",
    verdict: "explained",
    investigated: true,
    explainable: false,
    investigatedAt: "2026-09-05T00:00:00Z",
    ledgerKey: "entity|store|s7",
    sharedWith: [],
    relatedTo: [],
    reinvestigable: true,
    reviewVerdict: null,
  },
}

const DECLARATIVE: BoardActionItem = {
  ...INVESTIGATED,
  why: "Yesterday is compared with what the demand forecast expected of Yelahanka on this weekday.",
  insight: undefined,
}

function rowWith(verdict: ReviewVerdict | null) {
  return {
    ledgerKey: "entity|store|s7",
    source: "declarative-scan",
    status: "ongoing",
    target: { table: "v4_trading_day" },
    itemRefs: [],
    severity: null,
    impactInr: null,
    title: null,
    body: null,
    action: null,
    contextLine: null,
    verdict: "explained",
    why: INVESTIGATED.why,
    drivers: INVESTIGATED.drivers,
    relatedKeys: [],
    investigatedAt: "2026-09-05T00:00:00Z",
    reviewVerdict: verdict,
    reviewedAt: verdict ? "2026-09-05T01:00:00Z" : null,
  }
}

function renderItem(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/boards/actions" }).hook}>{ui}</Router>
    </QueryClientProvider>,
  )
}

const fetchMock = vi.fn()

beforeEach(() => {
  __resetFlagStoreForTests()
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("ActionItem — review verdict on a diagnosis", () => {
  it("asks for a verdict only where there is a diagnosis to judge", () => {
    const { unmount } = renderItem(<ActionItem item={DECLARATIVE} defaultExpanded />)
    // A declarative panel states the comparison's basis, not a diagnosis — nothing to mark.
    expect(screen.queryByText("Is this diagnosis correct?")).not.toBeInTheDocument()
    unmount()

    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)
    expect(screen.getByText("Is this diagnosis correct?")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Correct" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Not correct" })).toBeInTheDocument()
    // Nothing was fetched just by rendering — the ledger row already carried the (absent) verdict.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("posts the verdict, says what was marked, and can undo it", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ row: rowWith("incorrect") }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ row: rowWith(null) }) })
    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)

    await userEvent.click(screen.getByRole("button", { name: "Not correct" }))

    await waitFor(() => expect(screen.getByText("You marked this diagnosis not correct.")).toBeInTheDocument())
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toMatch(/\/api\/actions\/insights\/review$/)
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ boardSlug: INVESTIGATED.boardSlug, itemId: INVESTIGATED.id, verdict: "incorrect" })
    // The prompt is gone while a verdict stands; the card stayed open.
    expect(screen.queryByText("Is this diagnosis correct?")).not.toBeInTheDocument()
    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Undo" }))

    await waitFor(() => expect(screen.getByText("Is this diagnosis correct?")).toBeInTheDocument())
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string)).toEqual({ boardSlug: INVESTIGATED.boardSlug, itemId: INVESTIGATED.id, verdict: null })
  })

  it("shows the save in progress, then an honest failure with a Retry that re-sends the same verdict", async () => {
    let settle: (v: unknown) => void = () => {}
    fetchMock
      .mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ row: rowWith("correct") }) })
    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)

    await userEvent.click(screen.getByRole("button", { name: "Correct" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saving your review…"))

    settle({ ok: false, json: async () => ({ error: "Could not save the review" }) })
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Couldn’t save that review right now."))

    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(screen.getByText("You marked this diagnosis correct.")).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string).verdict).toBe("correct")
  })

  it("renders a verdict the ledger already holds, with Undo, and no fetch", () => {
    const reviewed: BoardActionItem = { ...INVESTIGATED, insight: { ...INVESTIGATED.insight!, reviewVerdict: "correct" } }
    renderItem(<ActionItem item={reviewed} defaultExpanded />)
    expect(screen.getByText("You marked this diagnosis correct.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument()
    expect(screen.queryByText("Is this diagnosis correct?")).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("offers the verdict on a holistic pattern too — it is a diagnosis, read across the board", () => {
    const holistic: BoardActionItem = {
      ...INVESTIGATED,
      id: "holistic:plush_dead_stock_over_indexed",
      boardSlug: "product-catalogue",
      boardTitle: "Product Catalogue",
      sourceTileKey: "product-catalogue:exceptions",
      title: "Plushies & Soft Toys leads the 30-day decliners while its sales share is still rising",
      insight: { ...INVESTIGATED.insight!, source: "holistic-scan", reinvestigable: false },
    }
    renderItem(<ActionItem item={holistic} defaultExpanded />)
    expect(screen.getByText(/Read across the whole board by Munim/)).toBeInTheDocument()
    expect(screen.getByText("Is this diagnosis correct?")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Investigate again" })).not.toBeInTheDocument()
  })
})
