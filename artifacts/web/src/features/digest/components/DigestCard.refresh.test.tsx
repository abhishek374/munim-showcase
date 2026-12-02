/**
 * "Refresh now" in the digest board's card menu (3-Sep) — the same per-pulse
 * refresh Pulse Config offers, reachable from the card whose numbers look
 * wrong. Pinned: the entry exists, and choosing it POSTs
 * /api/pulses/:pulseId/refresh for the card's pulse.
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, afterEach, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { DigestCard } from "./DigestCard"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { DigestBoardCard } from "../api"

const card: DigestBoardCard = {
  id: "dc-1",
  cardId: "pc-1",
  title: "Every store · current status",
  subtitle: "worst-first",
  accent: "ink",
  index: 2,
  total: 2,
  runAt: "2026-09-03T05:00:00.000Z",
  renderer: "live:every-store",
  model: { latest: "2026-09-03", cutoffHour: 10, rows: [] },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("DigestCard · Refresh now", () => {
  it("asks the API to refresh this card's pulse", async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, pending: false, refreshed: true, refreshedAt: "2026-09-03T05:30:00.000Z" }),
      }) as unknown as Response,
    )
    vi.stubGlobal("fetch", fetchFn)

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <DigestCard card={card} pulseId="p1" pulseName="Sales · Live" boardSlug={null} />
        </TooltipProvider>
      </QueryClientProvider>,
    )

    const user = userEvent.setup()
    await user.click(screen.getByLabelText("Card actions"))
    await user.click(screen.getByText("Refresh now"))

    await waitFor(() => expect(fetchFn).toHaveBeenCalled())
    const [url, init] = fetchFn.mock.calls[0]!
    expect(String(url)).toMatch(/\/api\/pulses\/p1\/refresh$/)
    expect(init?.method).toBe("POST")
  })
})
