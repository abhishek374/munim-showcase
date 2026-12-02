import { render, screen } from "@testing-library/react"
import { describe, it, expect, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import Digest from "./Digest"
import type { DigestBoard, DigestBoardCard } from "../api"

vi.mock("wouter", () => ({ useSearch: () => "" }))

// Stubbed so the test doesn't also need TooltipProvider —
// this test is about which wrapper div gets data-tour, not the card itself.
vi.mock("../components/DigestCard", () => ({
  DigestCard: ({ card }: { card: DigestBoardCard }) => (
    <div data-testid={`card-${card.id}`}>{card.title}</div>
  ),
}))
vi.mock("../components/PulseMenu", () => ({ PulseMenu: () => null }))

const mocks = vi.hoisted(() => ({ useDigestBoard: vi.fn() }))
vi.mock("../api", () => ({
  useDigestBoard: mocks.useDigestBoard,
  usePulseCatalogue: () => ({ data: undefined }),
  useRefreshDigest: () => ({ mutate: vi.fn(), isPending: false }),
  useSubscribePulse: () => ({ mutate: vi.fn(), isPending: false }),
  useSubscribeSuggested: () => ({ mutate: vi.fn(), isPending: false }),
}))

function card(id: string, title: string): DigestBoardCard {
  return {
    id,
    cardId: null,
    title,
    subtitle: null,
    accent: "ink",
    index: 1,
    total: 1,
    runAt: "2026-09-08T02:30:00.000Z",
    renderer: null,
    model: null,
  }
}

function draw(board: DigestBoard) {
  mocks.useDigestBoard.mockReturnValue({ data: board, isLoading: false, isError: false })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Digest />
    </QueryClientProvider>,
  )
}

/**
 * The tour's "one glance" step polls for an element carrying
 * data-tour="digest-first-card". If the FIRST pulse group (by declaration
 * order) hasn't produced a card yet today, it renders zero cards — a target
 * hardcoded to "group 0's card 0" would never mount, and the tour would sit
 * on "Loading this part of the board…" forever (Abhishek, 8-Sep: reported
 * stuck on the digest page with the first group awaiting its first refresh).
 */
describe("Digest tour target", () => {
  it("marks the first card of the first NON-EMPTY group, not group 0 unconditionally", () => {
    const board: DigestBoard = {
      businessDate: "2026-09-08",
      dates: ["2026-09-08"],
      latestRunAt: "2026-09-08T02:30:00.000Z",
      subscriptions: 2,
      groups: [
        {
          pulseId: "p-empty",
          pulseName: "Sales · Live",
          cadence: "hourly",
          boardSlug: "sales-hourly",
          originThreadId: null,
          order: 0,
          cards: [],
          awaitingFirstRefresh: true,
        },
        {
          pulseId: "p-ready",
          pulseName: "Sales · Morning Brief",
          cadence: "daily",
          boardSlug: "sales-morning",
          originThreadId: null,
          order: 1,
          cards: [card("card-1", "Morning Brief · Overall"), card("card-2", "Store scorecard")],
        },
      ],
    }

    draw(board)

    expect(screen.getByTestId("card-card-1").parentElement).toHaveAttribute(
      "data-tour",
      "digest-first-card",
    )
    expect(screen.getByTestId("card-card-2").parentElement).not.toHaveAttribute("data-tour")
  })

  it("marks group 0's card when it does have one, same as before", () => {
    const board: DigestBoard = {
      businessDate: "2026-09-08",
      dates: ["2026-09-08"],
      latestRunAt: "2026-09-08T02:30:00.000Z",
      subscriptions: 1,
      groups: [
        {
          pulseId: "p-ready",
          pulseName: "Sales · Morning Brief",
          cadence: "daily",
          boardSlug: "sales-morning",
          originThreadId: null,
          order: 0,
          cards: [card("card-1", "Morning Brief · Overall")],
        },
      ],
    }

    draw(board)

    expect(screen.getByTestId("card-card-1").parentElement).toHaveAttribute(
      "data-tour",
      "digest-first-card",
    )
  })
})
