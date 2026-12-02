/**
 * The on-demand fallback (HANDOFF §17 item 4) — the wait and the failure live
 * inside the expanded row's own panel; nothing fires until the row is opened.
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
import type { BoardActionItem } from "../types"

const PENDING: BoardActionItem = {
  id: "stockout:Bottle Graphic is out at Malleshwaram",
  boardSlug: "inventory-aging",
  boardTitle: "Inventory & Cash",
  sourceTileKey: "inventory-aging:summary",
  severity: "act_today",
  impactRupees: 20_695,
  title: "Bottle Graphic is out at Malleshwaram",
  body: "₹20,695/day unserved at its own trailing rate.",
  action: "Transfer from a store holding idle cover, or raise a PO.",
  contextLine: "Demand unserved every day until refilled · ₹20.7k at stake",
  why: "Flagged only where this store has zero units on hand but the SKU still has a live trailing demand rate.",
  insight: { source: "declarative-scan", status: "new", verdict: null, investigated: false, explainable: true, investigatedAt: null, ledgerKey: "entity|sku|sku-plush-09", sharedWith: [], relatedTo: [], reinvestigable: true, reviewVerdict: null },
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

describe("ActionItem — on-demand investigation", () => {
  it("does nothing while collapsed, then asks for exactly one investigation on expand and shows the wait in its own panel", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {})) // never resolves — the wait state
    renderItem(<ActionItem item={PENDING} />)
    expect(fetchMock).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", { name: "Expand" }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toMatch(/\/api\/actions\/insights\/explain$/)
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ boardSlug: PENDING.boardSlug, itemId: PENDING.id })
    expect(screen.getByRole("status")).toHaveTextContent("Investigating — reading what moved it…")
    // The declarative why is still there underneath — nothing was blanked while waiting.
    expect(screen.getByText(PENDING.why!)).toBeInTheDocument()
  })

  it("shows an honest failure with a Retry inside the panel", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "The investigation could not run right now" }) })
    renderItem(<ActionItem item={PENDING} />)
    await userEvent.click(screen.getByRole("button", { name: "Expand" }))

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Couldn’t investigate this one right now."))
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it("renders a ledger-fed item with its provenance line and no fetch", async () => {
    const filled: BoardActionItem = {
      ...PENDING,
      why: "This is within Malleshwaram's normal range against its weekday-matched baseline — no cause to name.",
      drivers: [{ label: "Observed", value: "₹4.4L", unit: "last 7 days" }],
      insight: { ...PENDING.insight!, investigated: true, explainable: false, verdict: "not-an-anomaly", sharedWith: ["Soft Plush Panda at Malleshwaram is dead network-wide"] },
    }
    renderItem(<ActionItem item={filled} defaultExpanded />)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByText(/Investigated by Munim in the background/)).toHaveTextContent(
      "same investigation as Soft Plush Panda at Malleshwaram is dead network-wide",
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})
