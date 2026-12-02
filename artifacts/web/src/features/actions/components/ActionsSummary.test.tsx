/**
 * ActionsSummary — the summary that replaces the ranked list (20-Nov-2026).
 * A point opens the flagged items it covers; an item no point names is under
 * "Also open", never lost; the action line shows only when there is one.
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import { ActionsSummary } from "./ActionsSummary"
import type { BoardActionItem } from "../types"
import type { SummaryDto } from "../ledger-api"

function item(slug: string, id: string, title: string): BoardActionItem {
  return { id, boardSlug: slug, boardTitle: slug, sourceTileKey: `${slug}:exceptions`, severity: "needs_look", impactRupees: 1000, title, body: "body", action: "act" }
}

const SUMMARY: SummaryDto = {
  status: "ok",
  headline: "Sales are near target; Jigsaw demand is shifting to long-tail SKUs.",
  points: [
    { about: "Product Catalogue", severity: "needs_look", text: "Jigsaw share expands while core titles contract, ₹39.5k.", items: ["product-catalogue|holistic:jigsaw"] },
    { about: "Sales Live Tracking", severity: "worth_knowing", text: "₹71.1k, 1.9% under forecast.", items: [] },
  ],
  action: "Audit stock and marketing for long-tail Jigsaw SKUs.",
  dataVersion: "v1",
  at: "2026-11-20T00:00:00Z",
}

function renderSummary(summary: SummaryDto, items: BoardActionItem[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/actions" }).hook}>
        <ActionsSummary summary={summary} items={items} keyOf={(it) => `${it.boardSlug}|${it.id}`} showBoardChip />
      </Router>
    </QueryClientProvider>,
  )
}

describe("ActionsSummary", () => {
  it("shows the headline, every point and the action", () => {
    renderSummary(SUMMARY, [])
    expect(screen.getByText(SUMMARY.headline)).toBeTruthy()
    expect(screen.getByText(/Jigsaw share expands/)).toBeTruthy()
    expect(screen.getByText(/1.9% under forecast/)).toBeTruthy()
    expect(screen.getByTestId("actions-summary-action").textContent).toContain("Audit stock")
  })

  it("a point opens the items it covers; an unnamed item is under Also open", () => {
    renderSummary(SUMMARY, [
      item("product-catalogue", "holistic:jigsaw", "Jigsaw Puzzle category share expands"),
      item("product-catalogue", "occasion:Deepavali", "Deepavali is 31 days away"),
    ])
    expect(screen.queryByText("Jigsaw Puzzle category share expands")).toBeNull()
    fireEvent.click(screen.getByText("Open the item"))
    expect(screen.getByText("Jigsaw Puzzle category share expands")).toBeTruthy()
    fireEvent.click(screen.getByText(/Also open · 1/))
    expect(screen.getByText("Deepavali is 31 days away")).toBeTruthy()
  })

  it("no action, no action line", () => {
    renderSummary({ ...SUMMARY, action: null }, [])
    expect(screen.queryByTestId("actions-summary-action")).toBeNull()
  })

  it("on a board, a point with no item links to the tile it is about", async () => {
    const tile = document.createElement("section")
    tile.dataset.tileRef = "product-catalogue:top-sellers"
    tile.innerHTML = "<h2>Top sellers</h2>"
    tile.scrollIntoView = vi.fn()
    document.body.appendChild(tile)
    const { hook, history } = memoryLocation({ path: "/boards/product-catalogue", record: true })
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <Router hook={hook}>
          <ActionsSummary
            summary={{ ...SUMMARY, points: [
              { about: "Top sellers", severity: "worth_knowing", text: "DIY led top sellers.", items: [] },
              { about: "Open action items", severity: "worth_knowing", text: "Nothing to open.", items: [] },
            ] }}
            items={[]}
            keyOf={(it) => it.id}
            showBoardChip={false}
          />
        </Router>
      </QueryClientProvider>,
    )
    const links = await screen.findAllByTestId("summary-point-link")
    // No tile is titled "Open action items", so that point draws no link.
    expect(links.map((l) => l.textContent)).toEqual(["→ See Top sellers"])
    fireEvent.click(links[0]!)
    expect(tile.scrollIntoView).toHaveBeenCalled()
    expect(history.at(-1)).toBe("/boards/product-catalogue?tile=product-catalogue%3Atop-sellers")
    tile.remove()
  })
})
