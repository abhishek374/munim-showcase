/**
 * The REAL Ask page on a fresh visit (founder, 5-Oct-2026, first prod sign-in
 * as PilotStore):
 *   - a brand's landing cards and ghost text come from GET /api/ask/presets,
 *     never the retail chain's "network" / "stores" / "ageing stock" set;
 *   - legacy (presets null) keeps the built-in starters;
 *   - the conversations rail starts open at desktop widths.
 */
import * as React from "react"
import { render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { TooltipProvider } from "@/components/ui/tooltip"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import Ask from "./Ask"
import { SUGGESTIONS } from "../api"

const BRAND_PRESETS = {
  landing: [
    "What is the repeat customer share for the last 30 days?",
    "Which categories led net sales over the last two weeks?",
    "What were the top 10 products by net sales this month?",
    "How has the average order value moved over the last 8 weeks?",
  ],
  board: [],
  tile: [],
  pulse: [],
  newBoard: [],
  boardEdit: [],
  actions: [],
  tour: [],
  dockExample: [],
  whatsapp: [],
}

const EMPTY_CONVERSATION = {
  conversationId: "conv-1",
  activeThreadId: null,
  activeContext: null,
  messages: [],
  threads: [],
  threadsHasMore: false,
  threadsCursor: null,
}

function stubServer(presets: unknown) {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.includes("/api/ask/presets")) return json({ presets })
      if (url.includes("/api/conversation/threads")) return json({ threads: [], hasMore: false, nextCursor: null })
      if (url.includes("/api/conversation")) return json(EMPTY_CONVERSATION)
      return json({ error: `unexpected ${url}` }, 500)
    }),
  )
}

function renderAsk() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Router hook={hook}>
          <Ask />
        </Router>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const RETAIL = /\b(?:network|stores?|ageing stock|floor space)\b/i

describe("Ask landing — preset questions", () => {
  it("a brand sees its own starters, none about stores, network or stock", async () => {
    stubServer(BRAND_PRESETS)
    renderAsk()
    for (const q of BRAND_PRESETS.landing) expect(await screen.findByRole("button", { name: q })).toBeInTheDocument()
    expect(screen.queryByText(SUGGESTIONS.none![0]!)).toBeNull()
    for (const b of screen.getAllByRole("button")) expect(b.textContent ?? "").not.toMatch(RETAIL)
    // The composer's ghost suggestion is the brand's first starter.
    await waitFor(() => expect(screen.getByTestId("suggestion-ghost")).toHaveTextContent(BRAND_PRESETS.landing[0]!))
    expect(screen.getByTestId("input-question")).not.toHaveAttribute("placeholder", expect.stringMatching(/inventory|campaign/i))
  })

  it("legacy (presets null) keeps the built-in starters", async () => {
    stubServer(null)
    renderAsk()
    expect(await screen.findByRole("button", { name: SUGGESTIONS.none![0]! })).toBeInTheDocument()
  })
})

describe("Ask landing — the conversations rail", () => {
  it("starts open at desktop widths", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("1024") || query.includes("768"),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        }) as unknown as MediaQueryList,
    )
    stubServer(null)
    renderAsk()
    expect(await screen.findByRole("button", { name: /collapse conversations/i })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /show conversations/i })).toBeNull()
  })

  it("starts collapsed on a phone", async () => {
    stubServer(null)
    renderAsk()
    expect(await screen.findByRole("button", { name: /show conversations/i })).toBeInTheDocument()
  })
})
