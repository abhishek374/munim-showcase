/**
 * "Add to a pulse…" on a multi-entity answer — the pulse host of the ONE
 * target list (PulsePickerDialog on TargetPicker; board-picker design §2.9),
 * replacing AnswerCard's hand-rolled dialog. The pulse the conversation came
 * from is suggested first with its reason; the pick confirms in place with
 * Undo (no navigation, no toast); "New pulse" is prefilled with the card title.
 */
import * as React from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router, useLocation } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { toast } from "sonner"
import type { AskAnswer, MsgContext } from "../api"
import { AnswerCard } from "./AnswerCard"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const CARD_TITLE = "Net sales by store"

const answer = {
  answer: "Indiranagar led the week.",
  answerType: "table",
  multiEntity: true,
  tableData: [
    { Store: "Indiranagar", "Net Sales": "₹44.1L" },
    { Store: "Whitefield", "Net Sales": "₹43.9L" },
  ],
  boardCard: { attachable: false, spec: { title: CARD_TITLE, sourceQuestion: "Net sales by store" } },
} as unknown as AskAnswer

const pulse = (id: string, name: string, cardIds: string[]) => ({
  id,
  name,
  sourceLabel: "Ask Munim",
  cards: cardIds.map((c) => ({ id: c, kind: "answer", title: c, reportType: null, cardSpec: null, subscriptionId: null, order: 0 })),
  recipients: [],
})

const PULSES = [pulse("p1", "Morning sales", ["c1"]), pulse("p2", "Stock watch", ["c2", "c3"])]

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

function stubFetch() {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = init?.method ?? "GET"
      calls.push({ url: u, init })
      if (u.includes("/api/boards?meta=1")) return json({ boards: [], pinnedCount: 0, totalCount: 0 })
      if (/\/api\/pulses\/p1\/cards$/.test(u) && method === "POST") return json({ ...PULSES[0], cards: [...PULSES[0]!.cards, { id: "new1", kind: "answer", title: CARD_TITLE }] }, 201)
      if (/\/api\/pulses\/p1\/cards\/new1$/.test(u) && method === "DELETE") return json(PULSES[0])
      if (/\/api\/pulses$/.test(u) && method === "POST") return json({ id: "p9", name: "x", cards: [] }, 201)
      if (u.includes("/api/pulses")) return json(PULSES)
      return json({})
    }),
  )
  return calls
}

function Where() {
  const [loc] = useLocation()
  return <span data-testid="where">{loc}</span>
}

function draw(threadContext: MsgContext | null = { kind: "pulse", ref: "p2", label: "Stock watch" }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <AnswerCard answer={answer} question="Net sales by store" threadContext={threadContext} />
        <Where />
      </Router>
    </QueryClientProvider>,
  )
}

async function openPicker() {
  const user = userEvent.setup()
  await user.click(screen.getByLabelText("Actions for this answer"))
  await user.click(await screen.findByText("Add to a pulse…"))
  return screen.findByRole("dialog", { name: "Add to a pulse" })
}

const find = (calls: { url: string; init?: RequestInit }[], method: string, re: RegExp) =>
  calls.find((c) => (c.init?.method ?? "GET") === method && re.test(c.url))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("AnswerCard — Add to a pulse…", () => {
  it("lists pulses as names, the origin pulse first and pre-highlighted with its reason", async () => {
    stubFetch()
    draw()
    const dialog = await openPicker()
    const origin = await within(dialog).findByTestId("pulse-picker-option-p2")
    const other = within(dialog).getByTestId("pulse-picker-option-p1")
    expect(origin.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(origin.textContent).toContain("the pulse you came from")
    expect(origin.getAttribute("aria-selected")).toBe("true")
    expect(other.textContent).toContain("Morning sales")
    expect(other.textContent).toContain("1 card")
    expect(within(dialog).getByTestId("target-create-row").textContent).toContain("New pulse")
  })

  it("a pick adds the card and confirms in place — Added to … · Open pulse · Undo — and Undo removes it", async () => {
    const calls = stubFetch()
    draw()
    const dialog = await openPicker()
    fireEvent.click(await within(dialog).findByTestId("pulse-picker-option-p1"))
    await waitFor(() => expect(find(calls, "POST", /\/api\/pulses\/p1\/cards$/)).toBeTruthy())
    const done = await screen.findByTestId("pulse-target-done")
    expect(done.textContent).toContain("Added to Morning sales")
    expect(within(done).getByRole("link", { name: "Open pulse" }).getAttribute("href")).toBe("/pulse?open=p1")
    expect(screen.getByTestId("where").textContent).toBe("/ask")
    expect(toast).not.toHaveBeenCalled()
    fireEvent.click(within(done).getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(find(calls, "DELETE", /\/api\/pulses\/p1\/cards\/new1$/)).toBeTruthy())
    await waitFor(() => expect(screen.queryByTestId("pulse-target-done")).toBeNull())
  })

  it("New pulse is prefilled with the card title and creates a draft pulse, confirmed in place", async () => {
    const calls = stubFetch()
    draw(null)
    const dialog = await openPicker()
    fireEvent.click(await within(dialog).findByTestId("target-create-row"))
    const name = within(dialog).getByLabelText("Pulse name") as HTMLInputElement
    expect(name.value).toBe(CARD_TITLE)
    fireEvent.click(within(dialog).getByRole("button", { name: "Create and add" }))
    await waitFor(() => expect(find(calls, "POST", /\/api\/pulses$/)).toBeTruthy())
    expect(JSON.parse(String(find(calls, "POST", /\/api\/pulses$/)!.init!.body))).toMatchObject({ name: CARD_TITLE, status: "draft" })
    const done = await screen.findByTestId("pulse-target-done")
    expect(done.textContent).toContain(`Created “${CARD_TITLE}” and added this`)
    expect(within(done).getByRole("link", { name: "Open pulse" }).getAttribute("href")).toBe("/pulse/new?open=p9")
    expect(screen.getByTestId("where").textContent).toBe("/ask")
  })
})
