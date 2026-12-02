/**
 * Metric Dictionary · Drafts — the list of draft metrics saved from Ask, the
 * status filter, and the admin-only Approve / Reject that PATCHes the request.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))
const auth = vi.hoisted(() => ({ user: { id: "u1", isAdmin: true } as { id: string; isAdmin: boolean } | null }))
vi.mock("@/features/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: () => ({ user: auth.user }),
}))

import { getListMetricRequestsQueryKey } from "@workspace/api-client-react"
import { DraftMetrics } from "./DraftMetrics"

const draft = {
  name: "avg_discount_per_bill",
  displayName: "Avg Discount per Bill (INR)",
  formulaDescription:
    "SUM(discount_inr) ÷ SUM(bills) on agg_trading_day — custom formula composed in Ask over agg_trading_day (a derived query; its steps are in spec.derived.shape)",
  unit: "INR",
  kind: "ratio",
  spec: {},
}
const REQUESTS = [
  {
    id: "r1",
    metricName: "Avg Discount per Bill (INR)",
    tableName: "agg_trading_day",
    requestType: "add_metric",
    description: "Add a new metric: average discount per bill",
    sourceGapKey: "k1",
    submittedAt: "2026-10-05T07:00:00.000Z",
    status: "pending",
    draft,
    submittedBy: "u1",
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
  },
  {
    id: "r2",
    metricName: "Gift intensity",
    tableName: "fact_order_line",
    requestType: "add_metric",
    description: "units per order",
    sourceGapKey: "k2",
    submittedAt: "2026-10-01T07:00:00.000Z",
    status: "approved",
    draft: null,
    submittedBy: "u1",
    reviewedBy: "u1",
    reviewedAt: "2026-10-02T07:00:00.000Z",
    reviewNote: "ok",
  },
]

const calls: { url: string; method: string; body: unknown }[] = []
beforeEach(() => {
  calls.length = 0
  auth.user = { id: "u1", isAdmin: true }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const body = method === "PATCH" ? { ...REQUESTS[0], status: "approved" } : REQUESTS
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

function renderDrafts() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return { qc, ...renderWith(qc) }
}

function renderWith(qc: QueryClient) {
  return render(
    <QueryClientProvider client={qc}>
      <DraftMetrics />
    </QueryClientProvider>,
  )
}

describe("Metric Dictionary · Drafts", () => {
  it("lists drafts as one-line rows like the dictionary's metrics, and filters by status", async () => {
    renderDrafts()
    const row = await screen.findByTestId("draft-metric")
    expect(within(row).getByText("Avg Discount per Bill (INR)")).toBeTruthy()
    expect(within(row).getByText("draft")).toBeTruthy()
    expect(within(row).getByText("Pending review")).toBeTruthy()
    // The row carries the plain formula on one line, never the question or the review controls.
    expect(within(row).getByTestId("draft-formula").className).toContain("truncate")
    expect(within(row).getByTestId("draft-formula").textContent).toBe("SUM(discount_inr) ÷ SUM(bills) on agg_trading_day")
    expect(within(row).queryByText(/Add a new metric/)).toBeNull()
    expect(within(row).queryByRole("button", { name: /^Approve / })).toBeNull()
    expect(screen.getAllByTestId("draft-metric")).toHaveLength(1)

    fireEvent.click(screen.getByRole("button", { name: /Approved/ }))
    expect(screen.getAllByTestId("draft-metric")).toHaveLength(1)
    expect(screen.getByText("Gift intensity")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /^All/ }))
    expect(screen.getAllByTestId("draft-metric")).toHaveLength(2)
  })

  it("a row opens the draft's detail: formula, how it was asked, unit and suggested name", async () => {
    renderDrafts()
    fireEvent.click(await screen.findByTestId("draft-metric"))
    const detail = await screen.findByTestId("draft-detail")
    expect(within(detail).getByText(draft.formulaDescription)).toBeTruthy()
    expect(within(detail).getByText("Add a new metric: average discount per bill")).toBeTruthy()
    expect(within(detail).getByText("INR")).toBeTruthy()
    expect(within(detail).getByText("avg_discount_per_bill")).toBeTruthy()
  })

  it("an admin approves a pending draft from its detail — a PATCH with the note", async () => {
    renderDrafts()
    fireEvent.click(await screen.findByRole("button", { name: "Open draft Avg Discount per Bill (INR)" }))
    const detail = await screen.findByTestId("draft-detail")
    fireEvent.change(within(detail).getByRole("textbox", { name: /Review note/ }), { target: { value: "matches the POS report" } })
    fireEvent.click(within(detail).getByRole("button", { name: "Approve Avg Discount per Bill (INR)" }))
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true))
    const patch = calls.find((c) => c.method === "PATCH")!
    expect(patch.url).toContain("/semantic-layer/metric-requests/r1")
    expect(patch.body).toEqual({ status: "approved", note: "matches the POS report" })
  })

  it("someone who is not an admin sees the detail but no Approve / Reject", async () => {
    auth.user = { id: "u2", isAdmin: false }
    renderDrafts()
    fireEvent.click(await screen.findByTestId("draft-metric"))
    const detail = await screen.findByTestId("draft-detail")
    expect(within(detail).getByText("Waiting for an admin to review it.")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Approve / })).toBeNull()
    expect(screen.queryByRole("button", { name: /^Reject / })).toBeNull()
  })

  it("a failed background refresh keeps the drafts on screen instead of an error (dev, 5-Oct)", async () => {
    const { qc } = renderDrafts()
    await screen.findByTestId("draft-metric")
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("net::ERR_NETWORK_CHANGED") }))
    await qc.refetchQueries()
    expect(qc.getQueryState(getListMetricRequestsQueryKey())?.status).toBe("error")
    expect(screen.getAllByTestId("draft-metric")).toHaveLength(1)
    expect(screen.queryByText("Couldn’t load the drafts.")).toBeNull()
  })
})
