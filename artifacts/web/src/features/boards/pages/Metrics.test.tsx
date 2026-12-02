/**
 * Metric Dictionary — the Ask Munim dock and the browsing list, asserted on
 * the page because it sits behind a login this suite cannot pass.
 *
 * The contract under test (Abhishek, 6-Sep: "the way Ask Munim opens in the
 * dictionary is not the same as on a board or pulse"):
 *   1. closed = the bottom-right launcher pill, no sheet, no dock;
 *   2. the pill opens the DOCK (the same aside boards render) in
 *      whole-dictionary context with understanding-shaped chips;
 *   3. a row's Munim glyph opens the dock scoped to THAT metric, with the
 *      metric-shaped chips, and the dotted link widens back;
 *   4. closing the dock brings the pill back;
 *   5. browsing: opens on the metrics in use, grouped by domain; search
 *      covers everything; a row (or its name) opens the detail sheet with
 *      formula, splits, owner, where it is used and lineage.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}))

import { TooltipProvider } from "@/components/ui/tooltip"
import Metrics, { METRIC_CHIPS, NEW_METRIC_SEED } from "./Metrics"

const METRICS = [
  {
    id: "m1",
    name: "incremental_lift",
    table: "fact_campaign",
    label: "Incremental Lift (pp)",
    grain: "campaign",
    definition: "Treated purchase rate minus holdout purchase rate.",
    formula: "treated_purchase_rate - holdout_purchase_rate",
    unit: "pp",
    baselineRule: "",
    dimensions: ["campaign_id"],
    domain: "marketing",
    ownerLabel: "Marketing team",
    ownerUserId: null,
    status: "active",
    broken: false,
    tier: "L1",
    usage: {
      boards: [{ slug: "network-pulse", title: "Sales Deep Dive", tiles: [{ key: "network-pulse:snapshot", title: "Sales snapshot" }] }],
      pulses: [{ id: "p1", name: "Morning Network Pulse", status: "active", cards: ["Overall"], reportTypes: ["R1_MORNING"] }],
    },
    usedByBoards: 1,
  },
  {
    id: "m2",
    name: "drop_sell_through",
    table: "fact_drop",
    label: "Drop Sell-Through (%)",
    grain: "drop",
    definition: "Units sold over units received, per drop.",
    formula:
      "Board rule: on-hand value past its own ageing floor at the LATEST snapshot\n— evergreen 60d, occasion/perishable 30d.\nNot a plain SUM (that double-counts across snapshots).\nSUM(on_hand_value WHERE age_days > floor_days) at max(snapshot_date)",
    unit: "%",
    baselineRule: "",
    dimensions: ["drop_id"],
    domain: "product",
    ownerLabel: null,
    ownerUserId: null,
    status: "active",
    broken: false,
    tier: null,
    usage: { boards: [], pulses: [] },
    usedByBoards: 0,
  },
]

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/lineage"))
        return jsonResponse({
          metric: { table: "fact_campaign", name: "incremental_lift", label: "Incremental Lift (pp)" },
          explainedBy: [],
          explains: [],
          usedIn: METRICS[0].usage,
        })
      if (url.includes("/api/semantic-layer/dictionary")) return jsonResponse({ metrics: METRICS, domains: ["marketing", "product"] })
      if (url.includes("/api/conversation/threads")) return jsonResponse({ threads: [] })
      return jsonResponse({})
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

async function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const view = render(
    <QueryClientProvider client={qc}>
      <Router hook={memoryLocation({ path: "/metrics" }).hook}>
        <TooltipProvider>
          <Metrics />
        </TooltipProvider>
      </Router>
    </QueryClientProvider>,
  )
  await screen.findByText("Incremental Lift (pp)")
  return view
}

function chipTexts() {
  return within(screen.getByTestId("dock-prompt-chips"))
    .getAllByRole("button")
    .map((b) => b.textContent)
}

describe("Metric Dictionary · Ask Munim dock", () => {
  it("closed: the launcher pill, no dock and no sheet", async () => {
    await renderPage()
    expect(screen.getByTestId("ask-munim-pill")).toBeTruthy()
    expect(screen.queryByTestId("board-dock")).toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("the pill opens the dock in whole-dictionary context with understanding chips", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("ask-munim-pill"))

    const dock = await screen.findByTestId("board-dock")
    expect(within(dock).getByTestId("dock-context-chip").textContent).toContain("Whole dictionary")
    expect(within(dock).queryByTestId("dock-widen-context")).toBeNull()
    expect(chipTexts()).toEqual([
      "Which metric should I use for revenue?",
      "Which metrics have no owner?",
      "Which metrics are on no board?",
    ])
    // The pill is the closed state only.
    expect(screen.queryByTestId("ask-munim-pill")).toBeNull()
  })

  it("a row's glyph scopes the dock to that metric; the dotted link widens back", async () => {
    await renderPage()
    const glyph = screen.getByRole("button", { name: "Ask Munim about Incremental Lift (pp)" })
    fireEvent.click(glyph)

    const dock = await screen.findByTestId("board-dock")
    expect(within(dock).getByTestId("dock-context-chip").textContent).toContain("Incremental Lift (pp)")
    expect(chipTexts()).toEqual([...METRIC_CHIPS])
    expect(glyph.getAttribute("aria-pressed")).toBe("true")

    // Switching rows re-scopes the SAME dock — no second panel, no sheet.
    fireEvent.click(screen.getByTestId("scope-all"))
    fireEvent.click(screen.getByRole("button", { name: "Ask Munim about Drop Sell-Through (%)" }))
    expect(screen.getAllByTestId("board-dock")).toHaveLength(1)
    expect(within(dock).getByTestId("dock-context-chip").textContent).toContain("Drop Sell-Through (%)")
    // "All" re-renders the rows, so read the glyph afresh.
    expect(
      screen.getByRole("button", { name: "Ask Munim about Incremental Lift (pp)" }).getAttribute("aria-pressed"),
    ).toBe("false")

    fireEvent.click(within(dock).getByTestId("dock-widen-context"))
    await waitFor(() =>
      expect(within(dock).getByTestId("dock-context-chip").textContent).toContain("Whole dictionary"),
    )
  })

  it("closing the dock brings the pill back", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("ask-munim-pill"))
    const dock = await screen.findByTestId("board-dock")
    fireEvent.click(within(dock).getByRole("button", { name: "Close the Munim panel" }))
    await waitFor(() => expect(screen.queryByTestId("board-dock")).toBeNull())
    expect(screen.getByTestId("ask-munim-pill")).toBeTruthy()
  })
})

describe("Metric Dictionary · browsing", () => {
  it("opens on the metrics in use, with All one click away", async () => {
    await renderPage()
    expect(screen.getByTestId("scope-in-use").getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByTestId("scope-in-use").textContent).toBe("In use 1")
    expect(screen.queryByText("Drop Sell-Through (%)")).toBeNull()
    expect(screen.getByTestId("dictionary-summary").textContent).toBe(
      "1 metrics on a board or pulse · 1 more not used anywhere yet",
    )

    fireEvent.click(screen.getByTestId("scope-all"))
    expect(screen.getByText("Drop Sell-Through (%)")).toBeTruthy()
    expect(screen.getByTestId("dictionary-summary").textContent).toContain("2 of 2 metrics")
  })

  it("groups rows into one section per domain, outcomes and drivers first", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("scope-all"))
    const sections = screen.getAllByTestId("metric-section")
    expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual(["Marketing", "Product"])
    expect(screen.getAllByTestId("tier-badge").map((el) => el.getAttribute("data-tier"))).toEqual(["L1", "none"])
  })

  it("a search looks at every metric, not just the ones in use", async () => {
    await renderPage()
    fireEvent.change(screen.getByRole("textbox", { name: "Search metrics" }), { target: { value: "units sold" } })
    expect(screen.getByText("Drop Sell-Through (%)")).toBeTruthy()
    expect(screen.queryByText("Incremental Lift (pp)")).toBeNull()
    expect(screen.getByTestId("dictionary-summary").textContent).toContain("1 of 2 metrics match")
  })

  it("domain tabs narrow to one domain and carry counts", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("scope-all"))
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent)
    expect(tabs).toEqual(["All domains 2", "Marketing 1", "Product 1"])
    fireEvent.click(screen.getByRole("tab", { name: /Product/ }))
    expect(screen.queryByText("Incremental Lift (pp)")).toBeNull()
    expect(screen.getByText("Drop Sell-Through (%)")).toBeTruthy()
  })

  it("a domain section shows six rows behind Show all; picking that domain's tab shows them all", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...METRICS[1], id: `p${i}`, name: `p${i}`, label: `Product metric ${i}` }))
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("/api/semantic-layer/dictionary")
          ? jsonResponse({ metrics: [METRICS[0], ...many], domains: ["marketing", "product"] })
          : jsonResponse({ threads: [] }),
      ),
    )
    await renderPage()
    fireEvent.click(screen.getByTestId("scope-all"))
    const product = () => screen.getByRole("region", { name: "Product" })
    expect(within(product()).getAllByTestId("metric-row")).toHaveLength(6)
    expect(within(product()).getByTestId("section-toggle").textContent).toBe("Show all 8")

    fireEvent.click(screen.getByRole("tab", { name: /Product/ }))
    expect(within(product()).getAllByTestId("metric-row")).toHaveLength(8)
  })

  it("the row shows a one-line definition and where the metric is used, never the formula", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("scope-all"))
    expect(screen.queryByText("treated_purchase_rate - holdout_purchase_rate")).toBeNull()
    const def = screen.getAllByTestId("metric-definition")[0]
    expect(def.className).toContain("truncate")
    expect(def.textContent).toBe(METRICS[0].definition)
    expect(screen.getAllByTestId("used-in").map((el) => el.textContent)).toEqual(["1 board · 1 pulse", "Not used yet"])
  })

  it("clicking a row opens the detail sheet: formula, splits, owner, then where it is used", async () => {
    await renderPage()
    fireEvent.click(screen.getByText("Treated purchase rate minus holdout purchase rate."))
    const sheet = await screen.findByRole("dialog")
    const detail = within(sheet).getByTestId("metric-detail")
    expect(within(detail).getByTestId("formula-text").textContent).toBe(METRICS[0].formula)
    expect(within(detail).getByText("campaign_id")).toBeTruthy()
    expect(within(detail).getByText("Marketing team")).toBeTruthy()
    expect(await within(sheet).findByText("Sales Deep Dive")).toBeTruthy()
    expect(within(sheet).getByText("Sales snapshot")).toBeTruthy()
    expect(within(sheet).getByText("Morning Network Pulse")).toBeTruthy()
    expect(within(sheet).getByText("Overall")).toBeTruthy()
  })

  it("the metric name is a button that opens the same sheet", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("scope-all"))
    fireEvent.click(screen.getByRole("button", { name: "Open details for Drop Sell-Through (%)" }))
    const sheet = await screen.findByRole("dialog")
    expect(within(sheet).getByTestId("formula-text").textContent).toBe(METRICS[1].formula)
    expect(within(sheet).getByText("No owner set")).toBeTruthy()
  })

  it("a row's own button (the Munim glyph) does its job without also opening the detail sheet", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole("button", { name: "Ask Munim about Incremental Lift (pp)" }))
    await screen.findByTestId("board-dock")
    expect(screen.queryByTestId("metric-detail")).toBeNull()
  })
})

describe("Metric Dictionary · New metric", () => {
  it("+ New metric opens the dock in place and seeds the composer, instead of leaving for /ask", async () => {
    await renderPage()
    fireEvent.click(screen.getByTestId("new-metric"))
    const dock = await screen.findByTestId("board-dock")
    expect(within(dock).getByTestId("dock-context-chip").textContent).toContain("Whole dictionary")
    await waitFor(() => expect((within(dock).getByRole("textbox") as HTMLTextAreaElement).value).toBe(NEW_METRIC_SEED))
    // Still on the dictionary — the list is right there beside the dock.
    expect(screen.getByText("Incremental Lift (pp)")).toBeTruthy()
  })
})
