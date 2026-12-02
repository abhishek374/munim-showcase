/**
 * "Investigate again" (HANDOFF §20, copy ACTIONS-RENDERING-GUIDELINES §10.2)
 * — the human force of the one-row investigation: offered on a row the
 * ledger can re-run, posts `force: true`, waits in its own line, fails
 * honestly with a Retry, and never blanks the diagnosis already on screen.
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

const INVESTIGATED: BoardActionItem = {
  id: "stockout:Bottle Graphic is out at Malleshwaram",
  boardSlug: "inventory-aging",
  boardTitle: "Inventory & Cash",
  sourceTileKey: "inventory-aging:summary",
  severity: "act_today",
  impactRupees: 20_695,
  title: "Bottle Graphic is out at Malleshwaram",
  body: "₹20,695/day unserved at its own trailing rate.",
  action: "Transfer from a store holding idle cover, or raise a PO.",
  why: "Checked weekday; nothing there explained any of the move. Checked 4 things; none of them explains it.",
  drivers: [{ label: "Bills", value: "1,240", unit: "within normal range — ruled out" }],
  insight: {
    source: "declarative-scan",
    status: "ongoing",
    verdict: "inconclusive",
    investigated: true,
    explainable: false,
    investigatedAt: "2026-09-05T00:00:00Z",
    ledgerKey: "entity|sku|sku-candles-01",
    sharedWith: [],
    relatedTo: [],
    reinvestigable: true,
    reviewVerdict: null,
  },
}

const FRESH_ROW = {
  ledgerKey: "entity|sku|sku-candles-01",
  source: "on-demand",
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
  why: "fresh why",
  drivers: [],
  relatedKeys: [],
  investigatedAt: "2026-09-05T02:00:00Z",
  reviewVerdict: null,
  reviewedAt: null,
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

describe("ActionItem — Investigate again", () => {
  it("offers a re-run on an investigated row, posts force:true, and waits in its own line without blanking the panel", async () => {
    fetchMock.mockImplementation(() => new Promise(() => {})) // never resolves — the wait state
    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)
    expect(fetchMock).not.toHaveBeenCalled() // an investigated row never auto-fetches

    await userEvent.click(screen.getByRole("button", { name: "Investigate again" }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toMatch(/\/api\/actions\/insights\/explain$/)
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ boardSlug: INVESTIGATED.boardSlug, itemId: INVESTIGATED.id, force: true })
    expect(screen.getByRole("status")).toHaveTextContent("Investigating again — reading what moved it…")
    // The previous diagnosis stays on screen until the new one lands.
    expect(screen.getByText(INVESTIGATED.why!)).toBeInTheDocument()
    expect(screen.getByText("WHAT MOVED IT")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Investigate again" })).not.toBeInTheDocument()
  })

  it("fails honestly with a Retry, and the previous diagnosis is still there", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "The investigation could not run right now" }) })
    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)

    await userEvent.click(screen.getByRole("button", { name: "Investigate again" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Couldn’t investigate this one right now."))
    expect(screen.getByText(INVESTIGATED.why!)).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string).force).toBe(true)
  })

  it("returns to idle once the re-run lands — the fresh text arrives through the provider, not a line of its own", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ row: FRESH_ROW, ran: true }) })
    renderItem(<ActionItem item={INVESTIGATED} defaultExpanded />)

    await userEvent.click(screen.getByRole("button", { name: "Investigate again" }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument())
    expect(screen.getByRole("button", { name: "Investigate again" })).toBeInTheDocument()
  })

  it("is not offered on a holistic pattern, on a row with nothing to re-run, or while the first-open investigation is in flight", async () => {
    const holistic: BoardActionItem = { ...INVESTIGATED, insight: { ...INVESTIGATED.insight!, source: "holistic-scan", reinvestigable: false } }
    const { unmount } = renderItem(<ActionItem item={holistic} defaultExpanded />)
    expect(screen.queryByRole("button", { name: "Investigate again" })).not.toBeInTheDocument()
    unmount()

    const lifecycleOnly: BoardActionItem = { ...INVESTIGATED, why: undefined, drivers: [], insight: { ...INVESTIGATED.insight!, investigated: false, reinvestigable: false } }
    const second = renderItem(<ActionItem item={lifecycleOnly} defaultExpanded />)
    expect(screen.queryByRole("button", { name: "Investigate again" })).not.toBeInTheDocument()
    second.unmount()

    fetchMock.mockImplementation(() => new Promise(() => {}))
    const pending: BoardActionItem = { ...INVESTIGATED, why: undefined, drivers: [], insight: { ...INVESTIGATED.insight!, investigated: false, explainable: true } }
    renderItem(<ActionItem item={pending} defaultExpanded />)
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Investigating — reading what moved it…"))
    expect(screen.queryByRole("button", { name: "Investigate again" })).not.toBeInTheDocument()
  })

  it("offers a re-run on a resolved row, which the background pass would otherwise never touch again", () => {
    const resolved: BoardActionItem = { ...INVESTIGATED, insight: { ...INVESTIGATED.insight!, status: "resolved", explainable: false } }
    renderItem(<ActionItem item={resolved} defaultExpanded />)
    expect(screen.getByRole("button", { name: "Investigate again" })).toBeInTheDocument()
  })
})
