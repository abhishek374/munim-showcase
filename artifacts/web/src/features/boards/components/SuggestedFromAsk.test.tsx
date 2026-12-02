/**
 * "Suggested from Ask" (T5): the section is invisible with nothing to
 * suggest, lists each gap as a draft with its ask-count line, and files a
 * pre-filled request carrying the gap key. Asserted on the component with
 * fetch stubbed (the Metrics page sits behind a login this suite cannot
 * pass).
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SuggestedFromAsk } from "./SuggestedFromAsk"

afterEach(() => {
  vi.unstubAllGlobals()
})

const item = (key: string, questions: number, over: Record<string, unknown> = {}) => ({
  key,
  table: "sales_sku_day",
  aggregation: "SUM",
  column: "discount_inr",
  questions,
  users: 2,
  uses: questions,
  firstSeen: "2026-09-01T00:00:00.000Z",
  lastSeen: "2026-09-20T00:00:00.000Z",
  exampleQuestion: "total discount last week",
  draft: {
    name: "total_discount_inr",
    displayName: `Draft ${key}`,
    formulaDescription: `SUM(discount_inr) on sales_sku_day [${key}]`,
    unit: "INR",
    kind: "simple",
    spec: { table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" },
  },
  alreadyRequested: false,
  ...over,
})

function renderWith(items: unknown[]) {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      const method = (init?.method ?? "GET").toUpperCase()
      const body = method === "POST" ? { id: "r1", status: "pending" } : { items }
      return new Response(JSON.stringify(body), { status: method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } })
    }),
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <SuggestedFromAsk />
    </QueryClientProvider>,
  )
  return calls
}

describe("SuggestedFromAsk", () => {
  it("renders nothing when there is nothing to suggest", async () => {
    const calls = renderWith([])
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    expect(calls[0]!.url).toContain("/api/semantic-layer/metric-requests/suggested")
    await waitFor(() => expect(screen.queryByTestId("suggested-from-ask")).toBeNull())
  })

  it("lists two suggestions in order with the draft name, formula, table and ask-count line", async () => {
    renderWith([item("A", 5), item("B", 2, { alreadyRequested: true, users: 1 })])
    const rows = await screen.findAllByTestId("suggested-metric")
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain("Draft A")
    expect(rows[0]!.textContent).toContain("SUM(discount_inr) on sales_sku_day [A]")
    expect(rows[0]!.textContent).toContain("sales_sku_day")
    expect(rows[0]!.textContent).toContain("asked 5 times by 2 people, last")
    expect(rows[0]!.textContent).toContain("total discount last week")
    expect(rows[1]!.textContent).toContain("asked 2 times by 1 person")
    const buttons = screen.getAllByTestId("request-suggested-metric")
    expect(buttons[0]!.textContent).toBe("Request this metric")
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(false)
    expect(buttons[1]!.textContent).toBe("Already requested")
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true)
  })

  it("Request this metric opens the pre-filled dialog and files the request with the gap key", async () => {
    const calls = renderWith([item("A", 5), item("B", 2)])
    const buttons = await screen.findAllByTestId("request-suggested-metric")
    fireEvent.click(buttons[0]!)

    const title = (await screen.findByLabelText("Metric")) as HTMLInputElement
    expect(title.value).toBe("Draft A")
    const description = screen.getByLabelText("What it should compute") as HTMLTextAreaElement
    expect(description.value).toContain("SUM(discount_inr) on sales_sku_day [A]")
    expect(description.value).toContain("Example question: total discount last week")

    fireEvent.click(screen.getByTestId("file-suggested-metric"))
    await waitFor(() => {
      const post = calls.find((c) => (c.init?.method ?? "GET").toUpperCase() === "POST")
      expect(post).toBeTruthy()
      expect(post!.url).toContain("/api/semantic-layer/metric-requests")
      const body = JSON.parse(String(post!.init!.body))
      expect(body).toMatchObject({
        metricName: "Draft A",
        tableName: "sales_sku_day",
        requestType: "add_metric",
        sourceGapKey: "A",
      })
      expect(body.description).toContain("[A]")
      expect(body.draft.name).toBe("total_discount_inr")
    })
  })
})
