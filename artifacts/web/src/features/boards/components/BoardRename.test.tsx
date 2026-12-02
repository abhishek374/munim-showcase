/**
 * Inline board rename (31-Aug): chat refuses renames and points to "the
 * board's own controls" — this is that control. Pencil on the header title →
 * inline input → Enter PATCHes /api/boards/:slug. Asserted on the component
 * (boards sit behind a login this suite cannot pass).
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { BoardHeader } from "./BoardChrome"

afterEach(() => {
  vi.unstubAllGlobals()
})

function renderHeader() {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ boards: [] }), { status: 200 })
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <BoardHeader
          section="trading"
          slug="product-catalog"
          title="Product Catalogue"
          askRef="product-catalog"
          askLabel="Product Catalogue"
        />
      </TooltipProvider>
    </QueryClientProvider>,
  )
  return calls
}

describe("board rename", () => {
  it("pencil → inline input → Enter PATCHes the board title", async () => {
    const calls = renderHeader()

    fireEvent.click(screen.getByTestId("board-rename"))
    const input = screen.getByTestId("board-rename-input") as HTMLInputElement
    expect(input.value).toBe("Product Catalogue")

    fireEvent.change(input, { target: { value: "Product Lifecycle" } })
    fireEvent.keyDown(input, { key: "Enter" })

    await waitFor(() => {
      const patch = calls.find((c) => c.init?.method === "PATCH")
      expect(patch).toBeTruthy()
      expect(patch!.url).toContain("/api/boards/product-catalog")
      expect(JSON.parse(String(patch!.init!.body))).toEqual({ title: "Product Lifecycle" })
    })
  })

  it("Escape cancels without a write", () => {
    const calls = renderHeader()
    fireEvent.click(screen.getByTestId("board-rename"))
    const input = screen.getByTestId("board-rename-input")
    fireEvent.change(input, { target: { value: "Nope" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByTestId("board-rename-input")).toBeNull()
    expect(calls.filter((c) => (c.init?.method ?? "GET") !== "GET")).toEqual([])
  })
})
