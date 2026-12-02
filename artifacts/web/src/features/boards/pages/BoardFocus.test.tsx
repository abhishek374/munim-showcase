/**
 * Focus mode + on-tile approval + "undo that" (Board Studio B5, design
 * rulings §2–§4) — asserted on the components because the board sits behind
 * a login this suite cannot pass.
 *
 * The contract under test:
 *   1. UNDO_COMMAND_RE catches version-move commands and nothing else — a
 *      specific edit request must still reach the model;
 *   2. tile-scoped dock context collapses the grid to Focus (thumbnail rail
 *      + the focused tile), and "← Back to board" exits via clearFocus;
 *   3. an active preview renders ON the tile — amber badge, approve/discard
 *      on the board, not in chat;
 *   4. the dock's DockTilePreview publishes the preview to the StudioBus and
 *      keeps only a compact chip in the thread.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { AskAnswer } from "@/features/ask"
import { StudioBus, type TilePreviewState } from "../dock-bus"
import { UNDO_COMMAND_RE, BoardAskPanel, type PanelMessage } from "../components/BoardAskPanel"
import { AskCardsSection, TileGrid } from "./Board"

const answer: AskAnswer = {
  answer: "Net sales by store, last 7 days.",
  answerType: "table",
  tableData: [
    { Store: "Jayanagar", Sales: 120 },
    { Store: "Indiranagar", Sales: 90 },
  ],
} as AskAnswer

const cards = [
  { id: "a", cardId: "c1", title: "Sales by store", description: "", metricIds: [], scope: "network", vizType: "table", answer },
  { id: "b", cardId: "c2", title: "Orders by day", description: "", metricIds: [], scope: "network", vizType: "table", answer },
]

function studioValue(overrides: Partial<React.ContextType<typeof StudioBus> & object> = {}) {
  return {
    preview: null as TilePreviewState | null,
    setPreview: vi.fn(),
    focusCardId: null as string | null,
    clearFocus: vi.fn(),
    focusTile: vi.fn(),
    ...overrides,
  }
}

function renderGrid(studio: ReturnType<typeof studioValue>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <StudioBus.Provider value={studio}>
        <TileGrid slug="funnel" cards={cards} />
      </StudioBus.Provider>
    </QueryClientProvider>,
  )
}

describe("UNDO_COMMAND_RE", () => {
  it.each(["undo that", "undo", "Undo this", "revert that", "roll back", "rollback", "please undo that."])(
    "matches %j",
    (q) => expect(UNDO_COMMAND_RE.test(q)).toBe(true),
  )
  it.each([
    "undo the filter change on the funnel tile",
    "how do I undo?",
    "revert the tile to a chart",
    "can you roll back the window to 30 days",
  ])("lets %j reach the model", (q) => expect(UNDO_COMMAND_RE.test(q)).toBe(false))
})

describe("Focus mode", () => {
  it("collapses to the rail + focused tile when the dock context is a tile", () => {
    const studio = studioValue({ focusCardId: "c2" })
    renderGrid(studio)

    expect(screen.getByTestId("focus-mode")).toBeTruthy()
    // The other tile lives on the rail as a thumbnail…
    expect(screen.getByTitle("Sales by store")).toBeTruthy()
    // …and Back to board exits via the bus.
    fireEvent.click(screen.getByTestId("back-to-board"))
    expect(studio.clearFocus).toHaveBeenCalled()
  })

  it("stays a plain grid when the focused card isn't in this grid", () => {
    renderGrid(studioValue({ focusCardId: "elsewhere" }))
    expect(screen.queryByTestId("focus-mode")).toBeNull()
  })
})

describe("On-tile preview", () => {
  function previewState(overrides: Partial<TilePreviewState> = {}): TilePreviewState {
    return {
      cardId: "c1",
      title: "Sales by store — weekly",
      answer,
      busy: false,
      onApprove: vi.fn(),
      onDiscard: vi.fn(),
      ...overrides,
    }
  }

  it("renders the proposed tile in place with approve/discard ON the board", () => {
    const preview = previewState()
    renderGrid(studioValue({ preview }))

    expect(screen.getByTestId("tile-preview-on-board")).toBeTruthy()
    expect(screen.getByText(/Preview · not on the board yet/i)).toBeTruthy()
    fireEvent.click(screen.getByTestId("approve-on-tile"))
    expect(preview.onApprove).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("discard-on-tile"))
    expect(preview.onDiscard).toHaveBeenCalled()
  })

  it("previews a brand-new tile as a ghost in Focus", () => {
    renderGrid(studioValue({ preview: previewState({ cardId: null }) }))
    expect(screen.getByTestId("focus-mode")).toBeTruthy()
    expect(screen.getByTestId("tile-preview-on-board")).toBeTruthy()
  })

  it("leaving Focus discards an un-approved preview", () => {
    const preview = previewState()
    const studio = studioValue({ preview })
    renderGrid(studio)
    fireEvent.click(screen.getByTestId("back-to-board"))
    expect(preview.onDiscard).toHaveBeenCalled()
    expect(studio.clearFocus).toHaveBeenCalled()
  })
})

describe("AskCardsSection as the preview surface", () => {
  it("stays unmounted with no cards and no preview", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { container } = render(
      <QueryClientProvider client={qc}>
        <StudioBus.Provider value={studioValue()}>
          <AskCardsSection slug="network-pulse" cards={[]} allCards={[]} />
        </StudioBus.Provider>
      </QueryClientProvider>,
    )
    expect(container.querySelector('[data-testid="ask-cards-section"]')).toBeNull()
  })

  it("mounts for a brand-new-tile preview on a board with ZERO ask tiles (31-Aug bug)", () => {
    const preview = {
      cardId: null,
      title: "12-month scorecard",
      answer,
      busy: false,
      onApprove: vi.fn(),
      onDiscard: vi.fn(),
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <StudioBus.Provider value={studioValue({ preview })}>
          <AskCardsSection slug="network-pulse" cards={[]} allCards={[]} />
        </StudioBus.Provider>
      </QueryClientProvider>,
    )
    expect(screen.getByTestId("ask-cards-section")).toBeTruthy()
    expect(screen.getByText("Proposed from Ask Munim")).toBeTruthy()
    expect(screen.getByTestId("tile-preview-on-board")).toBeTruthy()
    expect(screen.getByTestId("approve-on-tile")).toBeTruthy()
  })
})

describe("DockTilePreview publisher", () => {
  const proposalMessage: PanelMessage = {
    role: "munim",
    text: "Here it is as weekly.",
    answer: {
      ...answer,
      boardProposal: {
        action: "replace",
        boardSlug: "funnel",
        targetCardId: "c1",
        targetTitle: "Sales by store",
        similarity: 0.9,
        reason: "same metric, new grain",
      },
      boardCard: { attachable: true, spec: { title: "Sales by store — weekly" } },
    } as AskAnswer,
  }

  it("publishes the preview to the bus and keeps a compact chip in chat", async () => {
    const studio = studioValue()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <StudioBus.Provider value={studio}>
          <BoardAskPanel
            variant="dock"
            slug="funnel"
            boardTitle="Web Funnel"
            open
            onOpenChange={() => {}}
            tileContext={{ ref: "funnel:c1", label: "Sales by store" }}
            initialMessages={[{ role: "user", text: "make it weekly" }, proposalMessage]}
          />
        </StudioBus.Provider>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(studio.setPreview).toHaveBeenCalled())
    const published = (studio.setPreview as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as TilePreviewState
    expect(published.cardId).toBe("c1")
    expect(published.title).toBe("Sales by store — weekly")
    expect(screen.getByTestId("dock-preview-chip")).toBeTruthy()
    // The full tile preview lives on the BOARD now, not in the dock.
    expect(screen.queryByTestId("answer-table")).toBeNull()
  })

  it("an applied chip carries a clickable Undo that POSTs the version move", async () => {
    const fetchSpy = vi.fn(async (..._args: unknown[]) =>
      new Response(JSON.stringify({ rolledBackTo: 3, version: 5 }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchSpy)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <StudioBus.Provider value={studioValue()}>
          <BoardAskPanel
            variant="dock"
            slug="funnel"
            boardTitle="Web Funnel"
            open
            onOpenChange={() => {}}
            tileContext={null}
            initialMessages={[{ role: "user", text: "make it weekly" }, { ...proposalMessage, applied: true }]}
          />
        </StudioBus.Provider>
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByTestId("undo-last-change"))
    await waitFor(() => {
      const undoCall = fetchSpy.mock.calls.find(([url]) => String(url).includes("/api/boards/funnel/undo"))
      expect(undoCall).toBeTruthy()
    })
    vi.unstubAllGlobals()
  })
})
