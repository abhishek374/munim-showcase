/**
 * Founder phone review (20-Nov-2026): subscribing from an empty digest flipped
 * the page to the cards on the FIRST subscribe — no second pick, no Done, no
 * way back. The page now stays in picking mode until Done, a subscribed row
 * turns into "✓ Subscribed" in place, and a digest with subscriptions ends
 * with "Add more pulses".
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import Digest from "./Digest"
import type { DigestBoard, PulseCatalogueEntry } from "../api"

vi.mock("wouter", () => ({ useSearch: () => "" }))
vi.mock("../components/DigestCard", () => ({ DigestCard: () => <div data-testid="digest-card" /> }))
vi.mock("../components/PulseMenu", () => ({ PulseMenu: () => null }))

const state = vi.hoisted(() => ({
  subs: new Set<string>(),
  rerender: () => {},
}))

const PULSES = ["Sales · Morning Brief", "Web Live Watch", "Actions across boards"]

function catalogue(): { pulses: PulseCatalogueEntry[] } {
  return {
    pulses: PULSES.map((name, i) => ({
      id: `p${i}`,
      name,
      functionLabel: "",
      cadenceLabel: "Daily · 08:00",
      sourceBoardSlug: null,
      sourceLabel: "Board",
      sendsTo: [],
      subscribed: state.subs.has(`p${i}`),
      suggested: true,
    })),
  }
}

function board(): DigestBoard {
  return {
    businessDate: "2026-11-20",
    dates: ["2026-11-20"],
    latestRunAt: null,
    subscriptions: state.subs.size,
    groups: [],
  } as unknown as DigestBoard
}

vi.mock("../api", () => ({
  useDigestBoard: () => ({ data: board(), isLoading: false, isError: false }),
  usePulseCatalogue: () => ({ data: catalogue(), isLoading: false }),
  useRefreshDigest: () => ({ mutate: vi.fn(), isPending: false }),
  useSubscribeSuggested: () => ({ mutate: vi.fn(), isPending: false }),
  useSubscribePulse: () => ({
    mutate: (id: string) => {
      state.subs.add(id)
      state.rerender()
    },
    isPending: false,
  }),
  useUnsubscribePulse: () => ({
    mutate: (id: string) => {
      state.subs.delete(id)
      state.rerender()
    },
    isPending: false,
  }),
}))

function draw() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = () => (
    <QueryClientProvider client={qc}>
      <Digest />
    </QueryClientProvider>
  )
  const r = render(ui())
  state.rerender = () => act(() => r.rerender(ui()))
  return r
}

describe("Digest pulse picker", () => {
  beforeEach(() => {
    state.subs = new Set()
  })

  it("stays in picking mode after the first subscribe, with the row turned to Subscribed", () => {
    draw()
    expect(screen.getByTestId("pulse-picker")).toBeTruthy()
    fireEvent.click(screen.getAllByRole("button", { name: "Subscribe" })[0]!)
    // Still picking: every row is still there, and the second can be picked.
    expect(screen.getByTestId("pulse-picker")).toBeTruthy()
    expect(screen.getAllByTestId("pulse-picker-row")).toHaveLength(3)
    expect(screen.getAllByRole("button", { name: /Subscribed/ })).toHaveLength(1)
    fireEvent.click(screen.getAllByRole("button", { name: "Subscribe" })[0]!)
    expect(screen.getByTestId("pulse-picker-bar").textContent).toContain("2 subscribed")
  })

  it("Done leaves picking and the digest ends with Add more pulses", () => {
    draw()
    const done = screen.getByRole("button", { name: "Done" }) as HTMLButtonElement
    expect(done.disabled).toBe(true)
    fireEvent.click(screen.getAllByRole("button", { name: "Subscribe" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "Done" }))
    expect(screen.queryByTestId("pulse-picker")).toBeNull()
    expect(screen.getByTestId("add-more-pulses")).toBeTruthy()
  })

  it("Add more pulses lists the ones not followed, and keeps a row after subscribing it", () => {
    state.subs = new Set(["p0"])
    draw()
    fireEvent.click(screen.getByRole("button", { name: /Add more pulses/ }))
    expect(screen.getAllByTestId("pulse-picker-row")).toHaveLength(2)
    fireEvent.click(screen.getAllByRole("button", { name: "Subscribe" })[0]!)
    expect(screen.getAllByTestId("pulse-picker-row")).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: /Subscribed/ })).toHaveLength(1)
  })
})
