/**
 * The Studio dock (B5, slices 1–2) — asserted on the component because the
 * board sits behind a login this suite cannot pass.
 *
 * The contract under test:
 *   1. dock variant renders a docked aside (not the Sheet overlay) with the
 *      "In context" chip — Whole board by default, the tile when scoped;
 *   2. Clear agent context (Abhishek 29-Aug) wipes the thread — messages,
 *      thread id, localStorage — without touching the board;
 *   3. the edit loop: a Munim answer carrying a replace proposal renders an
 *      approvable preview, Approve PATCHes the real card endpoint, and the
 *      message flips to applied;
 *   4. closing the dock unmounts it.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import userEvent from "@testing-library/user-event"
import type { AskAnswer } from "@/features/ask"
import { BoardAskPanel, DockHistoryControls, type PanelMessage } from "./BoardAskPanel"

const THREAD_KEY = "board-edit-thread:funnel"

function renderDock(opts: {
  tileContext?: { ref: string; label: string } | null
  initialMessages?: PanelMessage[]
  onOpenChange?: (v: boolean) => void
} = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BoardAskPanel
        variant="dock"
        slug="funnel"
        boardTitle="Web Funnel"
        open
        onOpenChange={opts.onOpenChange ?? (() => {})}
        tileContext={opts.tileContext ?? null}
        initialMessages={opts.initialMessages}
      />
    </QueryClientProvider>,
  )
}

const proposalAnswer: AskAnswer = {
  answer: "Here's the funnel tile as weekly.",
  answerType: "table",
  tableData: [
    { Week: "W1", Orders: 120 },
    { Week: "W2", Orders: 140 },
  ],
  boardProposal: {
    action: "replace",
    boardSlug: "funnel",
    targetCardId: "c1",
    targetTitle: "Funnel · reach → orders",
    similarity: 0.9,
    reason: "same metric, new grain",
  },
  boardCard: {
    attachable: true,
    spec: { title: "Funnel · weekly", sourceQuestion: "make the funnel tile weekly" },
  },
} as unknown as AskAnswer

const seededThread: PanelMessage[] = [
  { role: "user", text: "make the funnel tile weekly" },
  { role: "munim", text: "Here's the funnel tile as weekly.", answer: proposalAnswer },
]

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("dock shell", () => {
  it("renders as a docked aside with the Whole board context chip", () => {
    renderDock()
    expect(screen.getByTestId("board-dock")).toBeTruthy()
    expect(screen.getByTestId("dock-context-chip").textContent).toContain("Whole board")
    // The dock is not the Sheet overlay — no dialog role in the tree.
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("scopes the context chip to the tile it was opened from", () => {
    renderDock({ tileContext: { ref: "funnel:c1", label: "Funnel · reach → orders" } })
    expect(screen.getByTestId("dock-context-chip").textContent).toContain("Funnel · reach → orders")
  })

  it("closes through the header ✕", () => {
    const onOpenChange = vi.fn()
    renderDock({ onOpenChange })
    fireEvent.click(screen.getByLabelText("Close the Munim panel"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe("clear agent context", () => {
  it("wipes messages and the persisted thread id, leaving the board alone", () => {
    localStorage.setItem(THREAD_KEY, "thread-123")
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ cards: [] }), { status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)
    renderDock({ initialMessages: seededThread })

    expect(screen.getByText("make the funnel tile weekly")).toBeTruthy()
    // "Start a new conversation" (the Claude-plugin header) is the same
    // clear-context action — the old thread stays under the history clock.
    fireEvent.click(screen.getByTestId("dock-new-conversation"))

    expect(localStorage.getItem(THREAD_KEY)).toBeNull()
    expect(screen.queryByText("make the funnel tile weekly")).toBeNull()
    // Clearing chat context fires no board WRITE — the board query's GET is fine.
    const writes = fetchSpy.mock.calls.filter(
      (c) => (((c as unknown[])[1] as RequestInit | undefined)?.method ?? "GET") !== "GET",
    )
    expect(writes).toEqual([])
  })
})

describe("conversation history (the clock)", () => {
  it("lists this board's server threads and resumes the picked one", async () => {
    const user = userEvent.setup()
    Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture ?? (() => false)
    Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? (() => {})
    Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? (() => {})
    const seen: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen.push(String(url))
        if (String(url).includes("/api/conversation/threads")) {
          return new Response(
            JSON.stringify({
              threads: [
                {
                  id: "0b4f2c1e-0000-4000-8000-00000000000a",
                  title: "Funnel tile edits",
                  preview: "Applied the weekly view.",
                  lastMessageAt: new Date().toISOString(),
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200 })
      }),
    )
    const onPick = vi.fn()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <DockHistoryControls historyRef="funnel" currentThreadId={null} onPick={onPick} defaultOpen />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(screen.getByText("Funnel tile edits")).toBeTruthy())
    // scoped to THIS board's ref on the server, not filtered client-side
    expect(seen.some((u) => u.includes("threads?ref=funnel"))).toBe(true)

    await user.click(screen.getByTestId("dock-thread-0b4f2c1e-0000-4000-8000-00000000000a"))
    expect(onPick).toHaveBeenCalledWith("0b4f2c1e-0000-4000-8000-00000000000a")
  })
})

describe("thread rehydration", () => {
  it("restores the server thread's messages after a refresh, without live proposals", async () => {
    localStorage.setItem(THREAD_KEY, "0b4f2c1e-0000-4000-8000-000000000001")
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/conversation?threadId=")) {
          return new Response(
            JSON.stringify({
              messages: [
                { role: "user", text: "make the funnel tile weekly" },
                { role: "munim", text: "Here's the funnel tile as weekly.", answer: proposalAnswer },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200 })
      }),
    )
    renderDock()

    await waitFor(() => expect(screen.getByText("make the funnel tile weekly")).toBeTruthy())
    expect(screen.getByText("Here's the funnel tile as weekly.")).toBeTruthy()
    // Restored history is readable but not re-approvable — the board may
    // have changed since, so the stale proposal renders no Approve control.
    expect(screen.queryByText(/Approve/)).toBeNull()
  })

  it("clears a dead thread id so the next ask starts fresh", async () => {
    localStorage.setItem(THREAD_KEY, "0b4f2c1e-0000-4000-8000-000000000002")
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/api/conversation?threadId=")) {
          return new Response(JSON.stringify({ error: "gone" }), { status: 404 })
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200 })
      }),
    )
    renderDock()
    await waitFor(() => expect(localStorage.getItem(THREAD_KEY)).toBeNull())
  })
})

describe("the edit loop", () => {
  it("previews the proposal, PATCHes the card on approve, and marks it applied", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init })
        if (String(url).includes("/cards/c1") && init?.method === "PATCH") {
          return new Response(
            JSON.stringify({ cards: [{ cardId: "c1", answer: proposalAnswer }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        }
        // board query and anything else
        return new Response(JSON.stringify({ cards: [] }), { status: 200, headers: { "Content-Type": "application/json" } })
      }),
    )
    renderDock({ initialMessages: seededThread })

    // The proposal renders an approvable preview naming the target tile.
    const approve = await screen.findByRole("button", { name: /approve/i })
    fireEvent.click(approve)

    await waitFor(() => {
      const patch = calls.find((c) => c.init?.method === "PATCH")
      expect(patch?.url).toContain("/api/boards/funnel/cards/c1")
    })
    await waitFor(() => {
      expect(screen.getByText(/applied to the board/i)).toBeTruthy()
    })
  })
})
