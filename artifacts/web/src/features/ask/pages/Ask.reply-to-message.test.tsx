/**
 * "Reply to this message" — the web half of whatsapp-ask-munim-plan §3.4
 * (direction item 8): a user can follow up on a SPECIFIC older message in a
 * long thread instead of always implicitly replying to the latest one.
 *
 * Drives the real Ask.tsx through a mocked HTTP boundary (same convention as
 * Ask.conversation-transition.test.tsx) rather than a hand-rolled replica —
 * only the component itself can prove the composer wiring is correct.
 */
import * as React from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { describe, it, expect, beforeEach, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import Ask from "./Ask"

const THREAD_ID = "11111111-1111-4111-8111-111111111111"
const OLDER_ANSWER_ID = "22222222-2222-4222-8222-222222222222"

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

/** A minimal fake backend — just enough for one open thread with one answered turn. */
function makeServer() {
  const state = {
    lastAskBody: null as Record<string, unknown> | null,
    askCalls: 0,
  }

  const conversationState = () => ({
    conversationId: "conv-1",
    activeThreadId: THREAD_ID,
    activeContext: null,
    messages: [
      {
        id: "m1",
        role: "user",
        text: "How did sales do last week?",
        context: null,
        answer: null,
        createdAt: "2026-09-04T10:00:00.000Z",
      },
      {
        id: OLDER_ANSWER_ID,
        role: "munim",
        text: "Sales rose 12% week on week.",
        context: null,
        answer: { answer: "Sales rose 12% week on week.", answerType: "prose" },
        createdAt: "2026-09-04T10:00:05.000Z",
      },
    ],
    threads: [
      {
        id: THREAD_ID,
        title: "Sales last week",
        summary: null,
        context: null,
        isActive: true,
        pinned: false,
        startedAt: "2026-09-04T10:00:00.000Z",
        lastMessageAt: "2026-09-04T10:00:05.000Z",
        messageCount: 2,
        preview: "Sales rose 12% week on week.",
      },
    ],
    threadsHasMore: false,
    threadsCursor: null,
  })

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const method = (init?.method ?? "GET").toUpperCase()

    if (method === "GET" && url.includes("/api/skills")) return json({ skills: [] })
    if (method === "GET" && url.includes("/api/conversation")) return json(conversationState())
    if (method === "POST" && url.includes("/api/ask")) {
      state.askCalls += 1
      state.lastAskBody = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null
      // Plain JSON (not SSE) — askStream() accepts this as the direct result.
      return json({
        answer: "Same 12% figure, broken out by store.",
        answerType: "prose",
        threadId: THREAD_ID,
      })
    }
    // AnswerCard eagerly queries boards/pulses for its "Add to a board" /
    // "Create a pulse" pickers even though this suite never opens them —
    // both need an empty-but-correctly-shaped body, or React throws while
    // constructing the (unopened) dialog's children during the normal render
    // pass. usePulses expects a bare array; useBoards expects `{ boards }`.
    if (method === "GET" && url.includes("/api/pulses")) return json([])
    if (method === "GET" && url.includes("/api/boards")) return json({ boards: [], pinnedCount: 0, totalCount: 0 })
    return json({}, 200)
  })

  return { state, fetchMock }
}

function renderAsk() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <Ask />
      </Router>
    </QueryClientProvider>,
  )
}

let server: ReturnType<typeof makeServer>

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  // Skip the first-visit landing screen — this suite is about the open
  // conversation's composer, not the empty-state treatment.
  sessionStorage.setItem("munim.ask.visited", "true")
  server = makeServer()
  vi.stubGlobal("fetch", server.fetchMock)
})

describe("reply to an older message", () => {
  it("shows a quote chip after Reply, sends replyToMessageId, and clears the chip", async () => {
    const user = userEvent.setup()
    renderAsk()

    await screen.findByText("Sales rose 12% week on week.")

    await user.click(screen.getByLabelText("Actions for this answer"))
    await user.click(screen.getByText("Reply to this message"))

    const chip = await screen.findByTestId("reply-chip")
    expect(chip).toHaveTextContent("Sales rose 12%")

    await user.type(screen.getByTestId("input-question"), "What about by store?")
    await user.click(screen.getByTestId("button-send"))

    await waitFor(() => expect(server.state.askCalls).toBe(1))
    expect(server.state.lastAskBody).toMatchObject({
      question: "What about by store?",
      replyToMessageId: OLDER_ANSWER_ID,
    })

    // Sending is composer state, same as clearing the text box.
    expect(screen.queryByTestId("reply-chip")).not.toBeInTheDocument()
  })

  it("lets the user cancel a reply without sending", async () => {
    const user = userEvent.setup()
    renderAsk()

    await screen.findByText("Sales rose 12% week on week.")
    await user.click(screen.getByLabelText("Actions for this answer"))
    await user.click(screen.getByText("Reply to this message"))
    await screen.findByTestId("reply-chip")

    await user.click(screen.getByLabelText("Cancel reply"))

    expect(screen.queryByTestId("reply-chip")).not.toBeInTheDocument()

    await user.type(screen.getByTestId("input-question"), "unrelated follow-up")
    await user.click(screen.getByTestId("button-send"))

    await waitFor(() => expect(server.state.askCalls).toBe(1))
    expect(server.state.lastAskBody).not.toHaveProperty("replyToMessageId", OLDER_ANSWER_ID)
  })
})
