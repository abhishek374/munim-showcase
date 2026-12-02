/**
 * "Move to another board…" tile-menu action (WIP-board feature, 5-Sep):
 * click the icon → the shared board picker opens → picking a board POSTs
 * .../cards/:cardId/move with { toBoardId }. Asserted on the component
 * (boards sit behind a login this suite cannot pass).
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MoveTileButton } from "./MoveTileButton"

afterEach(() => {
  vi.unstubAllGlobals()
})

const BOARDS_RESPONSE = {
  boards: [
    { id: "wip-id", slug: "wip", title: "WIP board", icon: "FlaskConical", description: "", section: "trading", source: "builtin", ownerLabel: "Built in", order: 6, isSystem: true, createdAt: "", cardCount: 0, isPinned: false, isActionsMuted: false },
    { id: "sales-id", slug: "network-pulse", title: "Sales Deep Dive", icon: "BarChart2", description: "", section: "trading", source: "builtin", ownerLabel: "Built in", order: 1, isSystem: true, createdAt: "", cardCount: 3, isPinned: false, isActionsMuted: false },
    // The tile's OWN board — must never appear as a move target.
    { id: "product-id", slug: "product-catalogue", title: "Product Catalogue", icon: "Package", description: "", section: "product", source: "builtin", ownerLabel: "Built in", order: 4, isSystem: true, createdAt: "", cardCount: 2, isPinned: false, isActionsMuted: false },
  ],
  pinnedCount: 0,
  totalCount: 3,
}

function renderButton() {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      if (String(url).includes("/api/boards?meta=1")) {
        return new Response(JSON.stringify(BOARDS_RESPONSE), { status: 200 })
      }
      if (String(url).includes("/move")) {
        return new Response(
          JSON.stringify({
            cardId: "card-1",
            from: { slug: "product-catalogue", cards: [] },
            to: { slug: "wip", cards: [] },
          }),
          { status: 200 },
        )
      }
      return new Response("{}", { status: 200 })
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MoveTileButton slug="product-catalogue" cardId="card-1" title="Top sellers" />
    </QueryClientProvider>,
  )
  return calls
}

describe("MoveTileButton", () => {
  it("opens the board picker and POSTs the move with toBoardId", async () => {
    const calls = renderButton()

    fireEvent.click(screen.getByLabelText("Move tile to another board"))
    // The picker excludes the tile's current board and sorts WIP first.
    const wipOption = await screen.findByTestId("board-picker-option-wip")
    fireEvent.click(wipOption)

    await waitFor(() => {
      const move = calls.find((c) => c.init?.method === "POST" && c.url.includes("/move"))
      expect(move).toBeTruthy()
      expect(move!.url).toContain("/api/boards/product-catalogue/cards/card-1/move")
      expect(JSON.parse(String(move!.init!.body))).toEqual({ toBoardId: "wip-id" })
    })
  })

  it("never offers the tile's current board as a move target", async () => {
    renderButton()
    fireEvent.click(screen.getByLabelText("Move tile to another board"))
    // Other boards show up in the picker (awaited: the board list loads async)...
    await screen.findByTestId("board-picker-option-network-pulse")
    // ...but the tile's own board (product-catalogue, passed as `slug`) does not.
    expect(screen.queryByTestId("board-picker-option-product-catalogue")).toBeNull()
  })

  it("is the same picker, titled 'Move to another board', with no create row and names only", async () => {
    renderButton()
    fireEvent.click(screen.getByLabelText("Move tile to another board"))
    const dialog = await screen.findByRole("dialog", { name: "Move to another board" })
    const row = await screen.findByTestId("board-picker-option-network-pulse")
    expect(row.textContent).toContain("Sales Deep Dive")
    expect(row.textContent).not.toMatch(/Add to|Default/)
    expect(dialog.querySelector('[data-testid="target-create-row"]')).toBeNull()
    expect(screen.queryByText(/New board/)).toBeNull()
  })
})
