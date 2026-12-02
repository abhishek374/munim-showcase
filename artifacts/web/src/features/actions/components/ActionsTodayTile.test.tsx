/**
 * ActionsTodayTile — "What needs you today" as one standard tile (6-Sep).
 *
 *   single-board scope → only that board's provider hook runs, no board chips
 *   "all"              → every feed, mute honoured, board chips on, a failed
 *                        board named in the footnote rather than dropped
 *   explicit list      → a board with no feed is named, never silently empty
 *
 * Providers are mocked: under test is the scoping and assembly, not any
 * board's arithmetic.
 */
import { render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const SLUGS = vi.hoisted(() => ["network-pulse", "product-catalogue", "inventory-aging", "web-flow"] as const)
const mock = vi.hoisted(() => ({
  items: {} as Record<string, unknown[]>,
  errored: new Set<string>(),
  loading: new Set<string>(),
  singleCalls: [] as string[],
  allCalls: 0,
}))

vi.mock("../providers", () => {
  const result = (slug: string) => ({
    items: mock.errored.has(slug) ? [] : (mock.items[slug] ?? []),
    isLoading: mock.loading.has(slug),
    isError: mock.errored.has(slug),
    error: mock.errored.has(slug) ? new Error(`${slug} is down`) : undefined,
  })
  const hooks = Object.fromEntries(
    SLUGS.map((s) => [
      s,
      () => {
        mock.singleCalls.push(s)
        return result(s)
      },
    ]),
  )
  return {
    ACTION_PROVIDER_SLUGS: SLUGS,
    hasActionProvider: (slug: string) => (SLUGS as readonly string[]).includes(slug),
    PROVIDER_HOOKS: hooks,
    useAllBoardActions: () => {
      mock.allCalls += 1
      return Object.fromEntries(SLUGS.map((s) => [s, result(s)]))
    },
  }
})

const mockBoards = vi.hoisted(() => ({ value: [] as { slug: string; title: string; isActionsMuted: boolean }[] }))
vi.mock("@/features/boards/api", () => ({
  useBoards: () => ({ data: { boards: mockBoards.value }, isLoading: false }),
  useMuteBoardActions: () => ({ mutate: vi.fn() }),
}))

import { ActionsTodayTile, parseActionsScope } from "./ActionsTodayTile"
import type { BoardActionItem } from "../types"

function item(slug: string, title: string, impactRupees = 1000): BoardActionItem {
  return {
    id: title,
    boardSlug: slug,
    boardTitle: mockBoards.value.find((b) => b.slug === slug)?.title ?? slug,
    sourceTileKey: `${slug}:tile`,
    severity: "needs_look",
    impactRupees,
    title,
    body: "body",
    action: "act",
  }
}

function renderTile(props: Parameters<typeof ActionsTodayTile>[0]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/boards/x" }).hook}>
        <ActionsTodayTile {...props} />
      </Router>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  mock.items = {}
  mock.errored = new Set()
  mock.loading = new Set()
  mock.singleCalls = []
  mock.allCalls = 0
  mockBoards.value = [
    { slug: "network-pulse", title: "Sales Deep Dive", isActionsMuted: false },
    { slug: "product-catalogue", title: "Product Catalogue", isActionsMuted: false },
    { slug: "inventory-aging", title: "Inventory & Cash", isActionsMuted: false },
    { slug: "web-flow", title: "Web Flow", isActionsMuted: false },
    { slug: "customers", title: "Customers", isActionsMuted: false },
  ]
})

describe("parseActionsScope", () => {
  it("reads a spec param or a stored list", () => {
    expect(parseActionsScope(undefined)).toBe("all")
    expect(parseActionsScope("all")).toBe("all")
    expect(parseActionsScope("inventory-aging")).toEqual(["inventory-aging"])
    expect(parseActionsScope("web-flow, network-pulse")).toEqual(["web-flow", "network-pulse"])
    expect(parseActionsScope(["a", "b"])).toEqual(["a", "b"])
  })
})

describe("ActionsTodayTile", () => {
  it("a single-board scope runs only that board's hook and shows no board chip", () => {
    mock.items["inventory-aging"] = [item("inventory-aging", "Dead stock in Whitefield")]
    mock.items["web-flow"] = [item("web-flow", "Checkout is leaking")]
    renderTile({ scope: ["inventory-aging"] })
    expect(screen.getByText("Dead stock in Whitefield")).toBeInTheDocument()
    expect(screen.queryByText("Checkout is leaking")).toBeNull()
    expect(mock.singleCalls).toEqual(["inventory-aging"])
    expect(mock.allCalls).toBe(0)
    expect(screen.queryByText("Inventory & Cash")).toBeNull()
  })

  it("\"all\" merges every feed, honours mute, and shows board chips", () => {
    mock.items["inventory-aging"] = [item("inventory-aging", "Dead stock in Whitefield", 5000)]
    mock.items["web-flow"] = [item("web-flow", "Checkout is leaking", 9000)]
    mock.items["network-pulse"] = [item("network-pulse", "Yelahanka missed")]
    mockBoards.value = mockBoards.value.map((b) => (b.slug === "network-pulse" ? { ...b, isActionsMuted: true } : b))
    renderTile({ scope: "all" })
    expect(screen.getByText("Checkout is leaking")).toBeInTheDocument()
    expect(screen.getByText("Dead stock in Whitefield")).toBeInTheDocument()
    expect(screen.queryByText("Yelahanka missed")).toBeNull()
    expect(screen.getByText("Web Flow")).toBeInTheDocument()
    expect(screen.getByText("Inventory & Cash")).toBeInTheDocument()
    expect(mock.singleCalls).toEqual([])
  })

  it("names a failed board in the footnote instead of dropping it silently", () => {
    mock.items["inventory-aging"] = [item("inventory-aging", "Dead stock in Whitefield")]
    mock.errored = new Set(["web-flow"])
    renderTile({ scope: "all" })
    expect(screen.getByText("Dead stock in Whitefield")).toBeInTheDocument()
    expect(screen.getByTestId("actions-footnote").textContent).toContain("Couldn't read Web Flow")
  })

  it("an explicit list naming a board with no feed says so", () => {
    mock.items["web-flow"] = [item("web-flow", "Checkout is leaking")]
    renderTile({ scope: ["web-flow", "customers"] })
    expect(screen.getByText("Checkout is leaking")).toBeInTheDocument()
    expect(screen.getByTestId("actions-footnote").textContent).toContain("Customers has no")
  })

  it("is the error state only when every board in scope failed", () => {
    mock.errored = new Set(["web-flow", "inventory-aging"])
    renderTile({ scope: ["web-flow", "inventory-aging"] })
    expect(screen.queryByTestId("actions-footnote")).toBeNull()
    expect(screen.getByText(/web-flow is down/)).toBeInTheDocument()
  })
})
