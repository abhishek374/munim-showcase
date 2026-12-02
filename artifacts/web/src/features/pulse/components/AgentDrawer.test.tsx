/**
 * The report-draft drawer after the agent write-tools P3: one ReportDraft
 * shape (`name`, not `title`) from both ways in — a draft Ask's draft_pulse
 * made (previewed as is, real numbers, no prompt) and the typed-prompt
 * fallback through /pulse-agent.
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { GeneratedSpec } from "../types"
import { AgentDrawer } from "./AgentDrawer"

const draft: GeneratedSpec = {
  name: "Morning sales",
  shortDescription: "Net sales and bills for the day before",
  cadence: "daily",
  scheduleDescription: "Every morning, for the day before",
  triggerRule: "Always sends",
  fireCondition: "Always",
  metrics: [
    { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" },
    { table: "v4_trading_day", metricName: "bills", displayLabel: "Bills" },
  ],
  vizType: "table",
  grain: "network-day",
  previewData: [
    { Measure: "Net Sales (₹)", Value: "₹91.1L" },
    { Measure: "Bills", Value: "5,412" },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("AgentDrawer", () => {
  it("a draft from Ask previews as is — its real numbers, no prompt box — and Accept hands the spec back", () => {
    const onAccept = vi.fn()
    render(<AgentDrawer open onClose={() => {}} onAccept={onAccept} initialDraft={draft} acceptLabel="Accept — create the draft pulse" />)
    expect(screen.getByText("Pulse card draft")).toBeTruthy()
    expect(screen.getByText("Morning sales")).toBeTruthy()
    expect(screen.getByText("₹91.1L")).toBeTruthy()
    expect(screen.queryByPlaceholderText(/hourly pacing/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Accept — create the draft pulse/ }))
    expect(onAccept).toHaveBeenCalledWith(expect.objectContaining({ name: "Morning sales" }))
  })

  it("the typed-prompt fallback still asks /pulse-agent and shows the draft's name", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ spec: { ...draft, name: "Stockout Risk Monitor", previewData: null }, confidence: "high" }), { status: 200, headers: { "Content-Type": "application/json" } }))
    vi.stubGlobal("fetch", fetchMock)
    render(<AgentDrawer open onClose={() => {}} onAccept={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/hourly pacing/), { target: { value: "stock out risk" } })
    fireEvent.click(screen.getByRole("button", { name: /Generate/ }))
    expect(await screen.findByText("Stockout Risk Monitor")).toBeTruthy()
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/api/pulse-agent")
  })
})
