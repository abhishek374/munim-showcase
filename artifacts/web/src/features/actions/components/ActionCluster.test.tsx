/**
 * Root and symptoms (T4): the fold shows "+N more, same cause" and expands
 * to the children; `groupByCluster` folds only children whose root is in
 * view.
 */
import * as React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

import { ClusterChildren } from "./ActionCluster"
import { groupByCluster, clusterLine } from "../cluster-view"
import type { BoardActionItem } from "../types"

const LABEL = "HSR Layout · 7 days to 8 Aug — 8 items share this cause"

function sku(i: number, role: "root" | "child"): BoardActionItem {
  return {
    id: `dead-stock:sku-${i}`,
    boardSlug: "inventory-aging",
    boardTitle: "Inventory & Cash",
    sourceTileKey: "inventory-aging:needs-you",
    severity: "needs_look",
    impactRupees: 1000 * i,
    title: `SKU ${i} at HSR Layout is dead`,
    body: `₹${i}k frozen.`,
    action: "Transfer",
    cluster: { rootKey: "entity|sku|sku-8", role, size: 8, label: LABEL },
  }
}

const root = sku(8, "root")
const children = Array.from({ length: 7 }, (_, i) => sku(i + 1, "child"))

function renderUi(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/boards/actions" }).hook}>{ui}</Router>
    </QueryClientProvider>,
  )
}

describe("ClusterChildren", () => {
  it("shows '+7 more, same cause' collapsed and expands to the seven children", async () => {
    renderUi(<ClusterChildren>{children}</ClusterChildren>)
    const toggle = screen.getByRole("button", { name: "+7 more, same cause" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("SKU 1 at HSR Layout is dead")).toBeNull()

    await userEvent.click(toggle)
    expect(screen.getByRole("button", { name: "Hide 7 more" })).toHaveAttribute("aria-expanded", "true")
    for (let i = 1; i <= 7; i++) expect(screen.getByText(`SKU ${i} at HSR Layout is dead`)).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "Hide 7 more" }))
    expect(screen.queryByText("SKU 1 at HSR Layout is dead")).toBeNull()
  })

  it("renders nothing for an empty fold", () => {
    renderUi(<ClusterChildren>{[]}</ClusterChildren>)
    expect(screen.queryByTestId("cluster-children")).toBeNull()
  })
})

describe("groupByCluster", () => {
  it("folds children under a root that is in view and keeps the root's position", () => {
    const single: BoardActionItem = { ...sku(99, "child"), cluster: undefined, id: "single" }
    const rows = groupByCluster([children[0]!, single, root, ...children.slice(1)])
    expect(rows.map((r) => r.item.id)).toEqual(["single", "dead-stock:sku-8"])
    expect(rows[1]!.children.map((c) => c.id)).toEqual(children.map((c) => c.id))
    // Folded together, the root and its children say so; the single does not.
    expect(rows[1]!.item.body).toBe(`₹8k frozen. ${LABEL}.`)
    expect(rows[1]!.children[0]!.body).toBe(`₹1k frozen. part of: ${LABEL}.`)
    expect(rows[0]!.item.body).toBe("₹99k frozen.")
  })

  it("a child whose root is not in the list stays an ordinary row", () => {
    const rows = groupByCluster([children[0]!, children[1]!])
    expect(rows.map((r) => r.item.id)).toEqual([children[0]!.id, children[1]!.id])
    expect(rows.every((r) => r.children.length === 0)).toBe(true)
    // …and never says "part of" a root the reader cannot see.
    expect(rows.map((r) => r.item.body)).toEqual(["₹1k frozen.", "₹2k frozen."])
    // A root shown without its children is a plain row too.
    expect(groupByCluster([root])[0]!.item.body).toBe("₹8k frozen.")
  })

  it("clusterLine: the label for a root, 'part of' for a child", () => {
    expect(clusterLine(root.cluster!)).toBe(LABEL)
    expect(clusterLine(children[0]!.cluster!)).toBe(`part of: ${LABEL}`)
  })
})
