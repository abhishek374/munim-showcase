/**
 * Two small, additive affordances on an answer card (whatsapp-ask-munim-plan
 * §3.4, direction items 2 and 8):
 *
 *  - A hover-reveal Copy button — the SAME `copyAnswer()` handler the "Copy
 *    response" menu item already used, just reachable in one click instead
 *    of opening the ⋯ menu first. The menu item stays; this is additive.
 *  - A "Reply to this message" menu action that hands the message back to
 *    the caller (Ask.tsx wires it into the composer's quote chip + the
 *    outgoing `replyToMessageId`). Only offered when the caller wires
 *    `onReply` — AnswerCard has no opinion on the composer itself.
 */
import * as React from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi, afterEach } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import type { AskAnswer } from "../api"
import { AnswerCard } from "./AnswerCard"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const proseAnswer: AskAnswer = {
  answer: "Sales grew 12% last week versus the week before.",
  answerType: "prose",
}

function draw(props: Partial<React.ComponentProps<typeof AnswerCard>> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <AnswerCard answer={proseAnswer} question="How did sales trend last week?" {...props} />
      </Router>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("AnswerCard — hover copy", () => {
  it("copies the same text the menu's Copy response item would, in one click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    draw()

    // The button is revealed by CSS (group-hover:opacity-100), which jsdom
    // never applies — fireEvent.click targets the node directly rather than
    // going through userEvent's pointer-visibility heuristics.
    fireEvent.click(screen.getByTestId("answer-hover-copy"))
    await Promise.resolve()

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0]?.[0]).toContain("Sales grew 12%")
  })

  it("keeps Copy response in the ⋯ menu too — additive, not a replacement", async () => {
    const user = userEvent.setup()
    draw()

    await user.click(screen.getByLabelText("Actions for this answer"))

    expect(screen.getByText("Copy response")).toBeInTheDocument()
  })
})

describe("AnswerCard — reply action", () => {
  it("offers Reply to this message when the caller wires onReply, and reports the click", async () => {
    const onReply = vi.fn()
    const user = userEvent.setup()
    draw({ onReply })

    await user.click(screen.getByLabelText("Actions for this answer"))
    await user.click(screen.getByText("Reply to this message"))

    expect(onReply).toHaveBeenCalledTimes(1)
  })

  it("omits the action entirely when the caller doesn't wire onReply", async () => {
    const user = userEvent.setup()
    draw()

    await user.click(screen.getByLabelText("Actions for this answer"))

    expect(screen.queryByText("Reply to this message")).not.toBeInTheDocument()
  })
})

describe("AnswerCard — public demo (/demo)", () => {
  afterEach(() => window.history.pushState({}, "", "/"))

  it("offers only the actions that change nothing, and never reads /api/pulses", async () => {
    window.history.pushState({}, "", "/demo") // lib/demo-mode reads the path
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("[]", { status: 200 }))
    const user = userEvent.setup()
    draw({ onReply: vi.fn() })

    await user.click(screen.getByLabelText("Actions for this answer"))

    expect(screen.getByText("Copy response")).toBeInTheDocument()
    expect(screen.getByText("Download as PDF")).toBeInTheDocument()
    expect(screen.queryByText("Add to a board")).not.toBeInTheDocument()
    expect(screen.queryByText(/pulse/i)).not.toBeInTheDocument()
    expect(screen.queryByText("Reply to this message")).not.toBeInTheDocument()
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/api/pulses"))).toBe(false)
  })
})
