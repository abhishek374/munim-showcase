import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, afterEach, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { DigestCard } from "./DigestCard"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { DigestBoardCard } from "../api"

/** Cards mount the same way the digest mounts them — bare would test the
 *  harness rather than the card. The card's menu now also mounts an
 *  unsubscribe mutation, so it needs a query client too. */
function draw(card: DigestBoardCard, boardSlug: string | null = "sales-hourly") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <DigestCard card={card} pulseId="p1" boardSlug={boardSlug} />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

const base: DigestBoardCard = {
  id: "dc-1",
  cardId: "pc-1",
  title: "Every store · current status",
  subtitle: "worst-first",
  accent: "ink",
  index: 2,
  total: 2,
  // 16:00 IST — asserted through the IST formatter, not the browser's zone,
  // so the test does not pass only on a machine set to Asia/Kolkata.
  runAt: "2026-08-24T10:30:00.000Z",
  renderer: "live:every-store",
  model: { latest: "2026-08-24", cutoffHour: 16, stores: [] },
}

describe("DigestCard header", () => {
  /**
   * The header carries what the card cannot say about itself. "see card 2"
   * appears in a sibling card's own text, so the position has to be the real
   * one — this is the line that makes such a reference resolvable.
   */
  it("shows run time, subtitle and position as one meta line", () => {
    draw(base)
    expect(screen.getByText("by 16:00 · worst-first · 2 of 2")).toBeInTheDocument()
    expect(screen.getByText("Every store · current status")).toBeInTheDocument()
  })

  /** A card with no subtitle must not render a dangling separator. */
  it("omits the subtitle cleanly when there is none", () => {
    draw({ ...base, subtitle: null, index: 1, total: 2 })
    expect(screen.getByText("by 16:00 · 1 of 2")).toBeInTheDocument()
  })

  it("uses the shared red accent for the first heading and ink for the rest", () => {
    const { container, unmount } = draw({ ...base, index: 1, accent: "ink" })
    const primary = container.querySelector<HTMLElement>('[style*="var(--acc)"]')
    expect(primary, "the first card should paint its header with --acc").not.toBeNull()
    unmount()

    const { container: c2 } = draw({ ...base, index: 2, accent: "primary" })
    const ink = c2.querySelector<HTMLElement>('[style*="var(--ink)"]')
    expect(ink, "later cards should paint their header with --ink").not.toBeNull()
  })
})

describe("DigestCard body", () => {
  /**
   * The rule the registry exists to enforce: an unknown renderer draws NOTHING
   * and says so. Substituting another card is indistinguishable, afterwards,
   * from having meant to show that card.
   */
  it("refuses to substitute a different card for an unknown renderer", () => {
    draw({ ...base, renderer: "not:a-real-renderer" })
    expect(screen.getByText(/No rendition for "not:a-real-renderer"/)).toBeInTheDocument()
  })

  it("says so plainly when a card carries no renderer at all", () => {
    draw({ ...base, renderer: null })
    expect(screen.getByText("This card has no renderer.")).toBeInTheDocument()
  })

  /** A model the renderer cannot fully satisfy must degrade, not crash — the
   *  stored model may predate a change to the card. */
  it("survives an empty model", () => {
    expect(() => draw({ ...base, model: {} })).not.toThrow()
  })
})

describe("DigestCard actions", () => {
  it("stays shut until asked", () => {
    draw(base)
    expect(screen.queryByText("Edit this pulse")).not.toBeInTheDocument()
  })

  /**
   * A card is where a problem gets noticed, so the route to fixing it belongs
   * here as well as on the pulse header. Both open the register's OWN editor,
   * so a pulse's rules keep one home.
   */
  it("opens the pulse editor", async () => {
    const user = userEvent.setup()
    draw(base)
    await user.click(screen.getByLabelText("Card actions"))
    await user.click(screen.getByText("Edit this pulse"))
    expect(window.location.pathname + window.location.search).toBe("/pulse/new?open=p1")
  })

  it("withholds only the board action when there is no board", async () => {
    const user = userEvent.setup()
    draw({ ...base }, null)
    await user.click(screen.getByLabelText("Card actions"))
    expect(screen.getByText("Edit this pulse")).toBeInTheDocument()
    expect(screen.queryByText("Open the board")).not.toBeInTheDocument()
  })

  /**
   * The snooze control: it unsubscribes THIS user from the pulse's digest
   * feed without touching the pulse itself — the delete-or-nothing choice
   * the register forces is not the only way out from here.
   */
  it("removes the pulse from the digest without deleting it", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    const user = userEvent.setup()
    draw(base)

    await user.click(screen.getByLabelText("Card actions"))
    await user.click(screen.getByText("Remove from digest"))

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/pulses/p1/subscribe"),
        expect.objectContaining({ method: "DELETE" }),
      )
    })
  })
})
