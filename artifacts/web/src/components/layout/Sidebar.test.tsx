/**
 * Phone drawer layout (founder, 18-Nov-2026): Config starts collapsed so the
 * boards get the room, opens by itself on a Config page, and the drawer is
 * one scroll area that does not pass a swipe through to the board behind.
 * Data hooks are mocked; jsdom has no layout, so scrolling itself is checked
 * through the classes that drive it.
 */
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"

vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: null, logout: vi.fn() }) }))
vi.mock("@/features/auth", () => ({ BrandSwitcher: () => null }))
vi.mock("@/features/boards/api", () => ({
  useBoards: () => ({
    data: {
      boards: [
        { id: "b1", slug: "sales", title: "Sales", isPinned: false },
        { id: "b2", slug: "inventory", title: "Inventory", isPinned: false },
      ],
      pinnedCount: 0,
      totalCount: 2,
    },
    isLoading: false,
  }),
  useDeleteBoard: () => ({ mutate: vi.fn() }),
  usePinBoard: () => ({ mutate: vi.fn() }),
}))
vi.mock("@/features/actions/providers", () => ({ useAllBoardActions: () => ({}), ACTION_PROVIDER_SLUGS: [] }))
vi.mock("@/features/ask/presets", () => ({ usePresetQuestions: () => [], firstPreset: (_p: unknown, _k: string, d: string) => d }))
vi.mock("@/lib/brand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/brand")>()),
  useBrand: () => ({ data: null }),
  useControlPlaneUrl: () => null,
}))
vi.mock("@/features/boards/capabilities", () => ({ useCapabilities: () => ({}), visibleConfigItems: <T,>(items: T[]) => items }))

vi.mock("@/components/MunimLogo", () => ({ MunimLogo: () => null }))

import { Sidebar } from "./Sidebar"

// jsdom has no matchMedia: a phone-width window.
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as never

function renderAt(path: string) {
  const { hook } = memoryLocation({ path })
  return render(
    <Router hook={hook}>
      <Sidebar isOpen onClose={vi.fn()} collapsed={false} onToggleCollapse={vi.fn()} />
    </Router>,
  )
}

describe("Sidebar — boards first, Config folded", () => {
  it("on a board page Config is collapsed and the boards are listed", () => {
    renderAt("/boards/sales")
    expect(screen.getByText("Config")).toBeInTheDocument()
    expect(screen.queryByText("Delivery Log")).toBeNull()
    expect(screen.getByRole("button", { name: "Expand config list" })).toBeInTheDocument()
    expect(screen.getByText("Add a new board")).toBeInTheDocument()
  })

  it("the chevron opens and closes the Config list", () => {
    renderAt("/boards/sales")
    fireEvent.click(screen.getByRole("button", { name: "Expand config list" }))
    expect(screen.getByText("Delivery Log")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Collapse config list" }))
    expect(screen.queryByText("Delivery Log")).toBeNull()
  })

  it("on a Config page the list is open, so the current page shows", () => {
    renderAt("/config/delivery-log")
    expect(screen.getByText("Delivery Log")).toBeInTheDocument()
  })

  it("the drawer scrolls as one area and keeps the swipe to itself", () => {
    const { container } = renderAt("/boards/sales")
    const aside = container.querySelector("aside")!
    expect(aside.className).toContain("overflow-y-auto")
    expect(aside.className).toContain("overscroll-contain")
  })
})
