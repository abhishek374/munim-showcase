/**
 * The dock's ⋮ menu (Board Studio, 31-Aug) — asserted on the component
 * because the board sits behind a login this suite cannot pass.
 *
 * The contract under test:
 *   1. the menu offers the four actions (instructions / summarize /
 *      transcript / versions), with thread-dependent items disabled when no
 *      conversation exists yet;
 *   2. "Instructions for this board" opens the panel and AUTO-DRAFTS from
 *      the board when none exist — the draft lands in the textarea with the
 *      "Drafted from this board" chip, and Save PATCHes the board;
 *   3. "Summarize and continue" POSTs the thread and switches the dock to
 *      the freshly seeded conversation;
 *   4. "Version history" opens the shared restore list.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import userEvent from "@testing-library/user-event"
import { BoardAskPanel } from "./BoardAskPanel"

// Radix menus in jsdom: stub pointer capture, open with user-event.
beforeEach(() => {
  Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture ?? (() => false)
  Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? (() => {})
  Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? (() => {})
})

async function openOverflow() {
  const user = userEvent.setup()
  await user.click(screen.getByTestId("dock-overflow"))
}

const THREAD_KEY = "board-edit-thread:funnel"

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

function renderDock() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BoardAskPanel
        variant="dock"
        slug="funnel"
        boardTitle="Web Funnel"
        open
        onOpenChange={() => {}}
        tileContext={null}
        initialMessages={[{ role: "user", text: "hi" }]}
      />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe("Dock ⋮ menu", () => {
  it("auto-drafts instructions from the board and saves them", async () => {
    const fetchSpy = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.includes("/api/boards/funnel/instructions/draft")) {
        return jsonResponse({ draft: "— This board is weekly grain" })
      }
      if (u.includes("/api/boards/funnel") && init?.method === "PATCH") {
        return jsonResponse({ slug: "funnel" })
      }
      return jsonResponse({ slug: "funnel", title: "Web Funnel", cards: [] })
    })
    vi.stubGlobal("fetch", fetchSpy)
    renderDock()

    await openOverflow()
    fireEvent.click(await screen.findByTestId("menu-instructions"))

    const box = (await screen.findByTestId("instructions-text")) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toContain("weekly grain"))
    expect(screen.getByTestId("instructions-drafted-chip")).toBeTruthy()

    fireEvent.click(screen.getByTestId("instructions-save"))
    await waitFor(() => {
      const patch = fetchSpy.mock.calls.find(
        ([u, init]) => String(u).endsWith("/api/boards/funnel") && (init as RequestInit)?.method === "PATCH",
      )
      expect(patch).toBeTruthy()
      const body = JSON.parse(String((patch![1] as RequestInit).body))
      expect(body.instructions).toContain("weekly grain")
      expect(body.instructionsSource).toBe("drafted")
    })
  })

  it("summarize & continue lands in the freshly seeded thread", async () => {
    localStorage.setItem(THREAD_KEY, "11111111-1111-4111-8111-111111111111")
    const fetchSpy = vi.fn(async (url: unknown) => {
      const u = String(url)
      if (u.includes("/api/conversation/summarize")) {
        return jsonResponse({ threadId: "22222222-2222-4222-8222-222222222222" })
      }
      if (u.includes("/api/conversation?threadId=")) {
        return jsonResponse({ messages: [{ role: "munim", text: "Where we left off: …" }] })
      }
      return jsonResponse({ slug: "funnel", title: "Web Funnel", cards: [] })
    })
    vi.stubGlobal("fetch", fetchSpy)
    renderDock()

    await openOverflow()
    fireEvent.click(await screen.findByTestId("menu-summarize"))

    await waitFor(() => {
      expect(localStorage.getItem(THREAD_KEY)).toBe("22222222-2222-4222-8222-222222222222")
    })
    expect(await screen.findByText(/Where we left off/)).toBeTruthy()
  })

  it("version history opens the shared restore list", async () => {
    const fetchSpy = vi.fn(async (url: unknown) => {
      const u = String(url)
      if (u.includes("/versions")) {
        return jsonResponse({ versions: [{ version: 2, label: "Added “Tile one”", createdAt: new Date().toISOString(), createdBy: "" }] })
      }
      return jsonResponse({ slug: "funnel", title: "Web Funnel", cards: [], specVersion: 2 })
    })
    vi.stubGlobal("fetch", fetchSpy)
    renderDock()

    await openOverflow()
    fireEvent.click(await screen.findByTestId("menu-versions"))

    expect(await screen.findByTestId("version-history-list")).toBeTruthy()
    await waitFor(() => expect(screen.getByText(/Added/)).toBeTruthy())
    // Back returns to the conversation.
    fireEvent.click(screen.getByTestId("dock-panel-back"))
    expect(screen.queryByTestId("dock-panel")).toBeNull()
  })
})
