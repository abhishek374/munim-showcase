/**
 * Decision 2 (Abhishek, 15-Sep): Ask's draft_pulse lands as a DRAFT pulse.
 * The answer card says what was drafted; "Open in Pulse Studio" previews it
 * in the report-draft drawer; Accept creates the draft pulse (POST /pulses,
 * status "draft", the draft's one card) carrying the answer's askId.
 */
import * as React from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import type { AskAnswer } from "../api"
import { AnswerCard } from "./AnswerCard"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const ASK_ID = "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e"

const card = {
  title: "Morning sales",
  kind: "answer" as const,
  cardSpec: { kind: "answer", question: "Send me net sales every morning", answer: { tableData: [{ Measure: "Net Sales (₹)", Value: "₹91.1L" }] }, entityRow: null },
}

const answer: AskAnswer = {
  answer: "Here is a draft of that card.",
  answerType: "prose",
  askId: ASK_ID,
  pulseDraft: {
    spec: {
      name: "Morning sales",
      shortDescription: "Net sales for the day before",
      cadence: "daily",
      scheduleDescription: "Every morning, for the day before",
      triggerRule: "Always sends",
      fireCondition: "Always",
      metrics: [{ table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" }],
      vizType: "table",
      grain: "network-day",
      previewData: [{ Measure: "Net Sales (₹)", Value: "₹91.1L" }],
    },
    registryId: null,
    reportType: null,
    card,
  },
} as AskAnswer

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

function stubFetch() {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      calls.push({ url: u, init })
      if (u.includes("/api/pulses") && init?.method === "POST") return json({ id: "p-new", name: "Morning sales", status: "draft", cards: [] }, 201)
      if (u.includes("/api/pulses")) return json([])
      if (u.includes("/api/boards")) return json({ boards: [] })
      return json({})
    }),
  )
  return calls
}

function draw(a: AskAnswer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <AnswerCard answer={a} question="Send me net sales every morning" />
      </Router>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("AnswerCard — a draft pulse (Decision 2)", () => {
  it("says what was drafted and that nothing is created yet", () => {
    stubFetch()
    draw(answer)
    const strip = screen.getByTestId("pulse-draft-strip")
    expect(strip.textContent).toContain("Munim drafted a pulse card — “Morning sales” · daily")
    expect(strip.textContent).toContain("Nothing is created until you accept it")
  })

  it("no strip without a draft", () => {
    stubFetch()
    draw({ ...answer, pulseDraft: null } as AskAnswer)
    expect(screen.queryByTestId("pulse-draft-strip")).toBeNull()
  })

  it("Open in Pulse Studio previews it in the drawer; Accept creates the DRAFT pulse with the card and the askId", async () => {
    const calls = stubFetch()
    draw(answer)
    fireEvent.click(screen.getByRole("button", { name: "Open in Pulse Studio" }))
    expect(await screen.findByText("Pulse card draft")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /Accept — create the draft pulse/ }))
    await waitFor(() => expect(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")).toBeTruthy())
    const body = JSON.parse(String(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")!.init!.body))
    expect(body).toMatchObject({ name: "Morning sales", status: "draft", sourceKind: "answer", askId: ASK_ID })
    expect(body.cards).toEqual([card])
    // No send time in the draft → none sent (the pulse keeps its default).
    expect(body).not.toHaveProperty("sendTime")
    // Never a Pulse Config tile.
    expect(calls.some((c) => c.url.includes("/api/pulse-config"))).toBe(false)
  })

  it("one click on 'Create draft pulse' creates it with the askId and confirms in place, with an 'Open in Pulse Studio' link — no navigation", async () => {
    const calls = stubFetch()
    draw(answer)
    fireEvent.click(screen.getByRole("button", { name: "Create draft pulse" }))
    await waitFor(() => expect(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")).toBeTruthy())
    const body = JSON.parse(String(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")!.init!.body))
    expect(body).toMatchObject({ status: "draft", askId: ASK_ID })
    const done = await screen.findByTestId("pulse-draft-done")
    expect(done.textContent).toContain("Draft pulse created")
    expect(done.querySelector("a")?.getAttribute("href")).toBe("/pulse/new?open=p-new")
    expect(screen.queryByTestId("pulse-draft-strip")).toBeNull()
  })

  it("a draft that names a send time creates the pulse with it (every morning at 9 → 09:00)", async () => {
    const calls = stubFetch()
    draw({ ...answer, pulseDraft: { ...answer.pulseDraft!, spec: { ...answer.pulseDraft!.spec, sendTime: "09:00" } } } as AskAnswer)
    fireEvent.click(screen.getByRole("button", { name: "Open in Pulse Studio" }))
    fireEvent.click(await screen.findByRole("button", { name: /Accept — create the draft pulse/ }))
    await waitFor(() => expect(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")).toBeTruthy())
    const body = JSON.parse(String(calls.find((c) => c.url.includes("/api/pulses") && c.init?.method === "POST")!.init!.body))
    expect(body.sendTime).toBe("09:00")
  })
})
