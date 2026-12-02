/**
 * Actions across boards — the pane's own three jobs.
 *
 * 1. Ordering: severity band first, rupee impact within the band (handoff §5).
 * 2. Scope: every board contributes; a muted board does not.
 * 3. Coverage: the footer says what the pane is NOT telling you.
 *
 * (3) is the one that matters most and is easiest to regress. This surface's
 * whole promise is "if it isn't here, nothing is wrong" — so a board that is
 * silent because it has no exception rule, or because it was muted, has to be
 * named. Dropping it silently turns an absence of coverage into a clean bill
 * of health.
 *
 * The providers are mocked: what is under test is the pane's assembly of
 * items, not each board's arithmetic.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

const mockItems = vi.hoisted(() => ({
  "network-pulse": [] as unknown[],
  "product-catalogue": [] as unknown[],
  "inventory-aging": [] as unknown[],
}))
const mockErrored = vi.hoisted(() => ({ value: new Set<string>() }))

vi.mock("../providers", () => ({
  ACTION_PROVIDER_SLUGS: ["network-pulse", "product-catalogue", "inventory-aging"],
  hasActionProvider: (slug: string) =>
    ["network-pulse", "product-catalogue", "inventory-aging"].includes(slug),
  useAllBoardActions: () => {
    const result = (slug: keyof typeof mockItems) =>
      mockErrored.value.has(slug)
        ? { items: [], isLoading: false, isError: true }
        : { items: mockItems[slug], isLoading: false, isError: false }
    return {
      "network-pulse": result("network-pulse"),
      "product-catalogue": result("product-catalogue"),
      "inventory-aging": result("inventory-aging"),
    }
  },
}))

const mockBoards = vi.hoisted(() => ({ value: [] as unknown[] }))
const muteMutate = vi.hoisted(() => vi.fn())

vi.mock("@/features/boards/api", () => ({
  useBoards: () => ({ data: { boards: mockBoards.value }, isLoading: false }),
  useMuteBoardActions: () => ({ mutate: muteMutate }),
}))

vi.mock("@/features/analytics/api-v3", () => ({
  useV3TradingDay: () => ({ data: { latest: "2026-08-24" } }),
}))

import ActionsAcrossBoards from "./ActionsAcrossBoards"
import { __resetFlagStoreForTests } from "../flag-store"
import type { ActionSeverity, BoardActionItem } from "../types"

function item(
  slug: string,
  title: string,
  severity: ActionSeverity,
  impactRupees: number,
): BoardActionItem {
  return {
    id: title,
    boardSlug: slug,
    boardTitle: slug,
    sourceTileKey: `${slug}:tile`,
    severity,
    impactRupees,
    title,
    body: "body",
    action: "act",
  }
}

function board(slug: string, title: string, isActionsMuted = false) {
  return { id: slug, slug, title, isPinned: false, isActionsMuted }
}

function renderPane() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/boards/actions" }).hook}>
        <ActionsAcrossBoards />
      </Router>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  __resetFlagStoreForTests()
  muteMutate.mockClear()
  mockItems["network-pulse"] = []
  mockItems["product-catalogue"] = []
  mockItems["inventory-aging"] = []
  mockErrored.value = new Set()
  mockBoards.value = [
    board("network-pulse", "Sales Deep Dive"),
    board("product-catalogue", "Product Catalogue"),
    board("inventory-aging", "Inventory & Cash"),
  ]
})

describe("Actions across boards", () => {
  it("ranks by severity band first and rupee impact within the band", () => {
    // Deliberately seeded so that board order and rupee order both DISAGREE
    // with the correct answer — a pane that grouped by board, or sorted on
    // rupees alone, would fail this.
    mockItems["network-pulse"] = [item("network-pulse", "forecast note", "worth_knowing", 90_000_000)]
    mockItems["product-catalogue"] = [
      item("product-catalogue", "small look", "needs_look", 10_000),
      item("product-catalogue", "big look", "needs_look", 600_000),
    ]
    mockItems["inventory-aging"] = [item("inventory-aging", "stock-out", "act_today", 38_200)]

    renderPane()

    const body = document.body.textContent ?? ""
    const at = (s: string) => body.indexOf(s)

    // Bands in order…
    expect(at("stock-out")).toBeGreaterThan(-1)
    expect(at("stock-out")).toBeLessThan(at("big look"))
    expect(at("big look")).toBeLessThan(at("small look"))
    expect(at("small look")).toBeLessThan(at("forecast note"))

    // …and the ₹9Cr forecast note is LAST despite being the largest number,
    // because severity outranks rupees.
    expect(at("forecast note")).toBeGreaterThan(at("stock-out"))
  })

  it("shows ONE action when two boards flag the same SKU — the ledger merged them (§18.3)", () => {
    const shared = (it: BoardActionItem, sharedWith: string[]): BoardActionItem => ({
      ...it,
      insight: { source: "declarative-scan", status: "new", verdict: null, investigated: false, explainable: false, investigatedAt: null, ledgerKey: "entity|sku|sku-plush-09", sharedWith, relatedTo: [], reinvestigable: false, reviewVerdict: null },
    })
    const dead = "Soft Plush Panda at Koramangala is dead network-wide"
    const declining = "Soft Plush Panda is the biggest sales-at-risk mover today"
    mockItems["inventory-aging"] = [shared(item("inventory-aging", dead, "needs_look", 110_000), [declining])]
    mockItems["product-catalogue"] = [shared(item("product-catalogue", declining, "needs_look", 2_00_000), [dead])]
    renderPane()
    // The higher-impact item leads; the other does not get its own row.
    expect(screen.getByText(declining)).toBeInTheDocument()
    expect(screen.queryByText(dead)).not.toBeInTheDocument()
    expect(screen.getByText(/boards · 1 item$/)).toBeInTheDocument()
  })

  it("labels each band with its count", () => {
    mockItems["inventory-aging"] = [
      item("inventory-aging", "one", "act_today", 2),
      item("inventory-aging", "two", "act_today", 1),
    ]
    renderPane()
    expect(screen.getByText("Act today · 2")).toBeInTheDocument()
  })

  it("counts boards and items in the header", () => {
    mockItems["network-pulse"] = [item("network-pulse", "a", "act_today", 1)]
    renderPane()
    expect(screen.getByText(/3 boards · 1 item$/)).toBeInTheDocument()
  })

  it("drops a muted board's items and names it in the footer", () => {
    mockItems["network-pulse"] = [item("network-pulse", "sales item", "act_today", 1)]
    mockItems["inventory-aging"] = [item("inventory-aging", "stock item", "act_today", 2)]
    mockBoards.value = [
      board("network-pulse", "Sales Deep Dive", true), // muted
      board("product-catalogue", "Product Catalogue"),
      board("inventory-aging", "Inventory & Cash"),
    ]

    renderPane()

    expect(screen.queryByText("sales item")).not.toBeInTheDocument()
    expect(screen.getByText("stock item")).toBeInTheDocument()
    // Muting must not hide the fact that it is muted.
    expect(screen.getByText(/1 board muted/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Sales Deep Dive" })).toBeInTheDocument()
    // Scope count follows the mute.
    expect(screen.getByText(/2 boards · 1 item$/)).toBeInTheDocument()
  })

  it("puts a muted board back from the footer", async () => {
    mockBoards.value = [board("network-pulse", "Sales Deep Dive", true)]
    renderPane()

    screen.getByRole("button", { name: "Sales Deep Dive" }).click()

    await waitFor(() =>
      expect(muteMutate).toHaveBeenCalledWith(
        { slug: "network-pulse", muted: false },
        expect.anything(),
      ),
    )
  })

  it("names boards that are in scope but have no exception rule", () => {
    mockBoards.value = [
      board("network-pulse", "Sales Deep Dive"),
      board("sales-hourly", "Sales Live Tracking"), // no provider
      board("customers", "Customers"), // no provider
    ]
    renderPane()

    const footer = screen.getByText(/No exception rule yet/)
    expect(footer.textContent).toContain("Sales Live Tracking")
    expect(footer.textContent).toContain("Customers")
    // Sales Deep Dive HAS a rule, so it must not be listed as silent.
    expect(footer.textContent).not.toContain("Sales Deep Dive")
  })

  it("says nothing is out of range rather than going blank when all boards are quiet", () => {
    renderPane()
    expect(screen.getByText("Nothing is outside its normal range today.")).toBeInTheDocument()
  })

  it("renders a look-back row appended by applyInsights, uncollapsed, in the ACT TODAY band", () => {
    // A registry look-back row (HANDOFF §21.3) is server-authored — it never
    // came from a provider's own arithmetic, so applyInsights appends it as a
    // full BoardActionItem with insight.source "lookback-scan" rather than
    // matching it to one the client computed (with-insights.ts: isAuthored).
    const lookbackRow: BoardActionItem = {
      ...item(
        "inventory-aging",
        "Bags & Totes is -35.1% against its target band over the last 28 days",
        "act_today",
        14_825_026,
      ),
      boardTitle: "Inventory & Cash",
      insight: {
        source: "lookback-scan",
        status: "new",
        verdict: null,
        investigated: false,
        explainable: true,
        investigatedAt: null,
        ledgerKey: "lookback|inventory-aging|v4_inventory_snapshot.days_of_cover:Bags & Totes:28d",
        sharedWith: [],
        relatedTo: [],
        reinvestigable: false,
        reviewVerdict: null,
      },
    }
    mockItems["inventory-aging"] = [lookbackRow]

    renderPane()

    // In the ACT TODAY band, not folded away by collapseSharedRows (its
    // ledgerKey is unique this pass, so it is the first — and only — row
    // kept for that key).
    expect(screen.getByText("Act today · 1")).toBeInTheDocument()
    expect(
      screen.getByText("Bags & Totes is -35.1% against its target band over the last 28 days"),
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Inventory & Cash" })).toBeInTheDocument()
  })

  it("shows the boards that answered and names the one that could not be read", () => {
    // Observed 4-Sep: one board's /api/v3 query 503'd and the whole pane sat
    // on "Reading your boards…". An errored board must neither block the
    // others nor vanish silently.
    mockItems["inventory-aging"] = [item("inventory-aging", "stock item", "act_today", 2)]
    mockErrored.value = new Set(["network-pulse"])

    renderPane()

    expect(screen.queryByText("Reading your boards…")).not.toBeInTheDocument()
    expect(screen.getByText("stock item")).toBeInTheDocument()
    expect(screen.getByText(/Couldn’t read: Sales Deep Dive/)).toBeInTheDocument()
  })

  it("leaves out an item a person marked done", () => {
    const doneItem: BoardActionItem = {
      ...item("product-catalogue", "already handled", "needs_look", 5_000),
      insight: { source: "declarative-scan", status: "resolved", verdict: null, investigated: false, explainable: false, investigatedAt: null, ledgerKey: "k1", sharedWith: [], relatedTo: [], reinvestigable: false, reviewVerdict: null, resolvedAt: "2026-11-19T10:00:00.000Z" },
    }
    mockItems["product-catalogue"] = [doneItem, item("product-catalogue", "still open", "needs_look", 4_000)]
    renderPane()
    expect(screen.queryByText("already handled")).not.toBeInTheDocument()
    expect(screen.getByText("still open")).toBeInTheDocument()
    expect(screen.getByText("Needs a look · 1")).toBeInTheDocument()
  })

  it("sorts items into sections and states the verdict from the counts", () => {
    mockItems["product-catalogue"] = [
      item("product-catalogue", "look one", "needs_look", 2),
      item("product-catalogue", "plan one", "worth_knowing", 1),
    ]
    renderPane()
    expect(screen.getByTestId("brief-verdict").textContent).toContain("Nothing is urgent today. 1 item needs a look this week.")
    expect(within(screen.getByTestId("brief-needs_look")).getByText("look one")).toBeInTheDocument()
    expect(within(screen.getByTestId("brief-plan_ahead")).getByText("plan one")).toBeInTheDocument()
    // No act-today items: its count cannot be tapped.
    expect(screen.getByRole("button", { name: /^0\s*Act today/ })).toBeDisabled()
  })

  it("a tapped count brings its section into focus and fades the others; tapping again clears", () => {
    mockItems["product-catalogue"] = [
      item("product-catalogue", "look one", "needs_look", 2),
      item("product-catalogue", "plan one", "worth_knowing", 1),
    ]
    renderPane()
    const tile = screen.getByRole("button", { name: /^1\s*Plan ahead/ })
    fireEvent.click(tile)
    expect(tile).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("brief-plan_ahead").style.opacity).toBe("1")
    expect(screen.getByTestId("brief-needs_look").style.opacity).toBe("0.35")
    fireEvent.click(tile)
    expect(tile).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByTestId("brief-needs_look").style.opacity).toBe("1")
  })

  it("has no row of board buttons (founder, 24-Nov-2026: it repeated what the page already says)", () => {
    mockBoards.value = [board("network-pulse", "Sales Deep Dive"), board("product-catalogue", "Product Catalogue")]
    mockItems["product-catalogue"] = [item("product-catalogue", "look one", "needs_look", 2)]
    renderPane()
    expect(screen.queryByTestId("brief-boards")).toBeNull()
  })
})
