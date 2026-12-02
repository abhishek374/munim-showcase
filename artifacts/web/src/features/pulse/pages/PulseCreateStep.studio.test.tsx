/**
 * Pulse Studio — the board dock on Pulse Config (docs/design/pulse-studio).
 * Asserted on the page because it sits behind a login this suite cannot pass.
 *
 * Pinned:
 *  1. closed = today's capped grid + the launcher pill; open = the flex row
 *     with the dock aside and the "Whole pulse" context chip;
 *  2. every entry point opens the dock IN CONTEXT instead of navigating to
 *     /ask — card-row glyph, digest-card glyph, the "additional card" chip
 *     (pre-fills, does not send), the Layout option (sends the convert line);
 *  3. the "whole pulse" link widens context; the card in context is ringed;
 *  4. the collapse chevron folds config to the rail, persisted per pulse;
 *     closing the dock restores full config;
 *  5. the WhatsApp lane: convert shows the compare pane with the amber
 *     badge WITHOUT flipping waLayout; "Use for WhatsApp" PUTs wa-state;
 *  6. the Layout switch is optimistic: the radio, "Current" badge and the
 *     compare pane flip on the click with "Switching…" shown, and a failed
 *     wa-state PUT rolls them back with a toast (Abhishek, 3-Sep: the
 *     switch back to Pulse Digest View took 10–20s with nothing on screen).
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, it, expect, vi } from "vitest"

const PULSE = vi.hoisted(() => ({
  id: "p1",
  name: "Inventory & Cash",
  status: "active",
  sourceKind: "board",
  sourceRef: "board:inventory",
  sourceLabel: "From a board",
  originThreadId: null,
  cadence: "daily",
  sendTime: "07:00",
  days: "*",
  refreshMode: "daily",
  waLayout: "digest",
  timezone: "Asia/Kolkata",
  enabled: false,
  lastSentAt: null,
  createdBy: "founder@example.com",
  cards: [
    {
      id: "c1",
      kind: "answer",
      title: "Working-capital health",
      reportType: null,
      subscriptionId: null,
      order: 0,
      cardSpec: {
        kind: "answer",
        question: "How is working capital?",
        answer: {
          answer: "Stock value is up.",
          tableData: [
            { Metric: "Stock value", Value: "1.2 Cr" },
            { Metric: "GMROI", Value: "8.33x" },
          ],
        },
      },
    },
    {
      id: "c2",
      kind: "answer",
      title: "Availability misses",
      reportType: null,
      subscriptionId: null,
      order: 1,
      cardSpec: { kind: "answer", question: "Which SKUs missed?", answer: { answer: "Two misses.", tableData: [{ SKU: "A", Missed: 3 }] } },
    },
  ],
  recipients: [{ channelId: "ch1", displayName: "Whatsapp TG", waJid: "1@g.us" }],
  schedulable: true,
  blockers: [],
  deliveryEditable: true,
  liveAvailable: false,
  liveRequestStatus: null,
}))

const spies = vi.hoisted(() => ({
  waAdapt: vi.fn(async () => ({ pulse: null, results: [] })),
  setWaState: vi.fn(),
  replaceCard: vi.fn(async () => ({})),
  addCard: vi.fn(async () => ({})),
}))

vi.mock("../pulses-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pulses-api")>()
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(async () => ({})), isPending: false })
  return {
    ...actual,
    usePulses: () => ({ data: [PULSE], isLoading: false }),
    useCardTypes: () => ({ data: [{ title: "Store scorecard", reportType: "R9", kind: "report", renderer: null, cardSpec: null }] }),
    useChannels: () => ({ data: [{ id: "ch1", displayName: "Whatsapp TG", waJid: "1@g.us", active: true }] }),
    useLiveAvailable: () => ({ data: { liveAvailable: false } }),
    useWorkspaceUsers: () => ({ data: [] }),
    useAddPulseCard: () => ({ mutate: vi.fn(), mutateAsync: spies.addCard, isPending: false }),
    useReplacePulseCard: () => ({ mutate: vi.fn(), mutateAsync: spies.replaceCard, isPending: false }),
    useSetCardSections: mutation,
    useReorderCards: mutation,
    useRenameCard: mutation,
    useCreatePulseWithCards: mutation,
    useDeletePulse: mutation,
    useRemovePulseCard: mutation,
    useRequestLive: mutation,
    useSetRecipients: mutation,
    useSetWaState: () => ({ mutate: spies.setWaState, mutateAsync: vi.fn(), isPending: false }),
    useTestSendPulse: mutation,
    useTransferPulse: mutation,
    useUpdatePulse: mutation,
    useWaAdapt: () => ({ mutate: vi.fn(), mutateAsync: spies.waAdapt, isPending: false }),
    useWaRedraw: mutation,
    usePublishPulse: mutation,
  }
})

vi.mock("@/features/auth/context/AuthContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/auth/context/AuthContext")>()
  return { ...actual, useAuth: () => ({ user: { email: "founder@example.com" } }) }
})

// sonner's toast needs a mounted Toaster to reach the DOM — spy on it instead.
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>()
  return { ...actual, toast: vi.fn() }
})

import { toast } from "sonner"
import PulseCreateStep from "./PulseCreateStep"

function renderPage() {
  window.history.replaceState(null, "", "/pulse/new?open=p1")
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PulseCreateStep />
    </QueryClientProvider>,
  )
}

function openDock() {
  fireEvent.click(screen.getByTestId("ask-munim-pill"))
  return screen.getByTestId("board-dock")
}

beforeEach(() => {
  localStorage.clear()
  PULSE.waLayout = "digest"
  spies.waAdapt.mockClear()
  spies.setWaState.mockClear()
  vi.mocked(toast).mockClear()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ skills: [], threads: [] }), { status: 200, headers: { "Content-Type": "application/json" } })),
  )
})

describe("Pulse Studio · dock mount and reflow", () => {
  it("closed: the capped grid and the launcher pill; no /ask link anywhere", () => {
    renderPage()
    expect(screen.getByTestId("pulse-studio-closed")).toBeInTheDocument()
    expect(screen.getByTestId("ask-munim-pill")).toBeInTheDocument()
    expect(screen.queryByTestId("board-dock")).toBeNull()
    expect(document.querySelector('a[href*="/ask?ctx="]')).toBeNull()
  })

  it("open: the flex row, the dock aside, and the Whole pulse context chip", () => {
    renderPage()
    openDock()
    expect(screen.getByTestId("pulse-studio-open")).toBeInTheDocument()
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Whole pulse · Inventory & Cash")
    expect(screen.queryByTestId("ask-munim-pill")).toBeNull()
    // Default prompts for the whole pulse.
    const chips = screen.getByTestId("dock-prompt-chips")
    expect(within(chips).getByText("Convert this pulse for WhatsApp")).toBeInTheDocument()
    expect(within(chips).getByText("Add a Store scorecard card")).toBeInTheDocument()
  })

  it("the chevron folds config to the rail, persists per pulse, and close restores full config", () => {
    // jsdom's window is 1024px wide — below xl — so the dock opens with
    // config auto-collapsed for space until the user toggles it.
    renderPage()
    openDock()
    expect(screen.getByTestId("pulse-config-rail")).toBeInTheDocument()
    expect(screen.getByTestId("pulse-config-chevron").getAttribute("title")).toBe("Config collapsed for space")
    expect(localStorage.getItem("pulse-dock-config-collapsed:p1")).toBeNull()
    // The user's toggle is the persisted preference (expand → "0").
    fireEvent.click(screen.getByTestId("pulse-config-chevron"))
    expect(screen.queryByTestId("pulse-config-rail")).toBeNull()
    expect(localStorage.getItem("pulse-dock-config-collapsed:p1")).toBe("0")
    fireEvent.click(screen.getByTestId("pulse-config-chevron"))
    expect(screen.getByTestId("pulse-config-rail")).toBeInTheDocument()
    expect(screen.getByTestId("rail-wa-square").getAttribute("data-current")).toBe("0")
    expect(localStorage.getItem("pulse-dock-config-collapsed:p1")).toBe("1")
    // Close restores full config on screen and keeps the preference.
    fireEvent.click(screen.getByLabelText("Close the Munim panel"))
    expect(screen.getByTestId("pulse-studio-closed")).toBeInTheDocument()
    expect(localStorage.getItem("pulse-dock-config-collapsed:p1")).toBe("1")
  })
})

describe("Pulse Studio · entry points and context", () => {
  it("the card-row glyph opens the dock with that card in context and rings the digest card", () => {
    renderPage()
    fireEvent.click(screen.getByLabelText("Refine Availability misses with Munim"))
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Card 02 · Availability misses")
    const shells = screen.getAllByTestId("digest-card-shell")
    expect(shells[1]!.style.boxShadow).toContain("rgba(179,39,27,.35)")
    expect(shells[0]!.style.boxShadow).toBe("")
    // "whole pulse" widens the context without closing.
    fireEvent.click(screen.getByTestId("dock-widen-context"))
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Whole pulse · Inventory & Cash")
    expect(screen.getByTestId("board-dock")).toBeInTheDocument()
  })

  it("the digest card's header glyph is a second door to the same card context", () => {
    renderPage()
    const glyphs = screen.getAllByTestId("digest-card-ask")
    expect(glyphs).toHaveLength(2)
    fireEvent.click(glyphs[0]!)
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Card 01 · Working-capital health")
  })

  it("'Ask Munim to create a new card' pre-fills the composer and sends nothing", async () => {
    renderPage()
    fireEvent.click(screen.getByText("Ask Munim to create a new card"))
    const box = (await screen.findByLabelText("Describe the board change")) as HTMLTextAreaElement
    await waitFor(() => expect(box.value).toBe("Add a card that "))
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Whole pulse")
    expect(screen.queryByText(/Add a card that/, { selector: "div" })).toBeNull()
  })
})

describe("Pulse Studio · WhatsApp convert lane", () => {
  it("the Layout option sends the convert line; the compare pane previews without flipping waLayout; Use PUTs wa-state", async () => {
    // jsdom has no scrollIntoView — spy on it before the conversion runs.
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    HTMLElement.prototype.scrollIntoView = scrolled
    renderPage()
    fireEvent.click(screen.getByText("Also send to WhatsApp"))
    fireEvent.click(screen.getByText("Update Pulse Digest to fit WhatsApp"))
    // The dock opened and the line went in as a user message.
    expect(screen.getByTestId("board-dock")).toBeInTheDocument()
    // Not getByText: the same string is also a prompt chip and, since the
    // composer is empty, its ghost suggestion (SuggestableTextarea) — the
    // sent message is the one rendered as a dock-user-message bubble.
    await waitFor(() =>
      expect(screen.getByTestId("dock-user-message")).toHaveTextContent("Convert this pulse for WhatsApp"),
    )
    // Handled in code: wa-adapt ran, waLayout did NOT flip.
    await waitFor(() => expect(spies.waAdapt).toHaveBeenCalledWith("p1"))
    expect(spies.setWaState).not.toHaveBeenCalled()
    // The compare pane, amber badge, and the choice row — and the page
    // scrolls to the pane (it sits below the digest view).
    await screen.findByText("For WhatsApp · what the group receives")
    await waitFor(() => expect(scrolled).toHaveBeenCalled())
    expect(document.getElementById("pulse-wa-compare")).toBeInTheDocument()
    expect(screen.getByTestId("wa-pane-badge")).toHaveTextContent("Preview · not sending yet")
    expect(screen.getByText("Previewing below the digest — choose there")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("wa-use"))
    expect(spies.setWaState).toHaveBeenCalledWith(expect.objectContaining({ id: "p1", waLayout: "wa" }), expect.anything())
  })

  it("the Munim glyph next to the Layout option opens the dock in pulse context — no accordion controls remain", () => {
    renderPage()
    fireEvent.click(screen.getByText("Also send to WhatsApp"))
    expect(screen.queryByText("Update the WhatsApp layout")).toBeNull()
    expect(screen.queryByText("Redraw")).toBeNull()
    expect(screen.queryByLabelText("Attach a reference screenshot")).toBeNull()
    fireEvent.click(screen.getByTestId("wa-layout-ask"))
    expect(screen.getByTestId("board-dock")).toBeInTheDocument()
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Whole pulse · Inventory & Cash")
  })

  it("Keep digest view leaves waLayout alone and drops the choice row", async () => {
    renderPage()
    openDock()
    fireEvent.click(within(screen.getByTestId("dock-prompt-chips")).getByText("Convert this pulse for WhatsApp"))
    await screen.findByTestId("wa-keep")
    fireEvent.click(screen.getByTestId("wa-keep"))
    expect(spies.setWaState).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId("wa-keep")).toBeNull())
  })
})

describe("Pulse Studio · one card at a time", () => {
  const ghost = {
    cardId: null,
    title: "Restore check · ghost",
    write: {
      title: "Restore check · ghost",
      kind: "answer",
      cardSpec: { kind: "answer", question: "restore check", answer: { answer: "Restored.", tableData: [{ Store: "Koramangala", Sales: "₹16.0L" }] }, entityRow: null },
    },
  }

  it("a pending preview left in storage comes back on its card after a reload, and Add clears it", async () => {
    localStorage.setItem("pulse-dock-preview:p1", JSON.stringify(ghost))
    renderPage()
    // The ghost card renders at the end of the digest with its decision banner — dock closed.
    const add = await screen.findByRole("button", { name: "Add card" })
    expect(screen.getByText("Restore check · ghost")).toBeInTheDocument()
    fireEvent.click(add)
    await waitFor(() => expect(spies.addCard).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(localStorage.getItem("pulse-dock-preview:p1")).toBeNull())
  })

  it("approving a restored preview records the replaced card on the undo stack", async () => {
    localStorage.setItem("pulse-dock-preview:p1", JSON.stringify({ ...ghost, cardId: "c1", title: "Working-capital health" }))
    renderPage()
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }))
    await waitFor(() => expect(spies.replaceCard).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(localStorage.getItem("pulse-dock-undo:p1")).not.toBeNull())
    const stack = JSON.parse(localStorage.getItem("pulse-dock-undo:p1")!) as { cardId: string; title: string; card: { cardSpec: unknown }; at: string }[]
    expect(stack).toHaveLength(1)
    expect(stack[0]).toMatchObject({ cardId: "c1", title: "Working-capital health" })
    // The snapshot is the card as it was BEFORE the approve, not the proposal.
    expect(stack[0]!.card.cardSpec).toEqual(PULSE.cards[0]!.cardSpec)
    expect(localStorage.getItem("pulse-dock-preview:p1")).toBeNull()
  })

  it("while a preview is pending, another card's glyph does not switch context", async () => {
    localStorage.setItem("pulse-dock-preview:p1", JSON.stringify({ ...ghost, cardId: "c1", title: "Working-capital health" }))
    renderPage()
    await screen.findByRole("button", { name: "Approve" })
    fireEvent.click(screen.getByLabelText("Refine Availability misses with Munim"))
    // The dock opens, but the context stays where the decision is, not on card 02.
    expect(screen.getByTestId("board-dock")).toBeInTheDocument()
    expect(screen.getByTestId("dock-context-chip")).not.toHaveTextContent("Card 02")
    // Discard on the card releases the gate.
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    await waitFor(() => expect(localStorage.getItem("pulse-dock-preview:p1")).toBeNull())
    fireEvent.click(screen.getByLabelText("Refine Availability misses with Munim"))
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("Card 02 · Availability misses")
  })
})

describe("Pulse Studio · the Layout switch is optimistic", () => {
  // The mutate spy never calls back, so everything asserted here happens
  // BEFORE the PUT could have resolved.
  type MutateOpts = { onSuccess: () => void; onError: (e: Error) => void; onSettled: () => void }
  const lastOpts = () => spies.setWaState.mock.calls.at(-1)![1] as MutateOpts

  it("clicking Pulse Digest View flips the radio and the Current badge before the mutation resolves", () => {
    PULSE.waLayout = "wa"
    renderPage()
    fireEvent.click(screen.getByText("Also send to WhatsApp"))
    const digest = screen.getByTestId("wa-layout-digest")
    const wa = screen.getByTestId("wa-layout-wa")
    expect(wa).toHaveAttribute("aria-checked", "true")
    expect(within(wa).getByText("Current")).toBeInTheDocument()
    expect(screen.getByText("Phone layout · current")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("wa-layout-digest"))
    expect(spies.setWaState).toHaveBeenCalledWith({ id: "p1", waLayout: "digest" }, expect.anything())
    // Radio, Current badge, accordion header badge — all moved on the click.
    expect(digest).toHaveAttribute("aria-checked", "true")
    expect(wa).toHaveAttribute("aria-checked", "false")
    expect(within(digest).getByText("Current")).toBeInTheDocument()
    expect(within(wa).queryByText("Current")).toBeNull()
    expect(within(digest).getByTestId("wa-layout-switching")).toHaveTextContent("Switching…")
    expect(screen.getByText("Needs a WhatsApp version")).toBeInTheDocument()
    expect(screen.queryByText("Phone layout · current")).toBeNull()
    // Neither option is blocked while the switch is out.
    expect(digest).not.toBeDisabled()
    expect(wa).not.toBeDisabled()

    // The PUT lands: the indicator goes, no toast.
    act(() => {
      lastOpts().onSuccess()
      lastOpts().onSettled()
    })
    expect(screen.queryByTestId("wa-layout-switching")).toBeNull()
    expect(toast).not.toHaveBeenCalled()
  })

  it("a failed wa-state PUT rolls the radio back and says so", () => {
    PULSE.waLayout = "wa"
    renderPage()
    fireEvent.click(screen.getByText("Also send to WhatsApp"))
    fireEvent.click(screen.getByTestId("wa-layout-digest"))
    const digest = screen.getByTestId("wa-layout-digest")
    const wa = screen.getByTestId("wa-layout-wa")
    expect(digest).toHaveAttribute("aria-checked", "true")

    act(() => {
      lastOpts().onError(new Error("boom"))
      lastOpts().onSettled()
    })
    expect(digest).toHaveAttribute("aria-checked", "false")
    expect(wa).toHaveAttribute("aria-checked", "true")
    expect(within(wa).getByText("Current")).toBeInTheDocument()
    expect(within(digest).queryByText("Current")).toBeNull()
    expect(screen.queryByTestId("wa-layout-switching")).toBeNull()
    expect(screen.getByText("Phone layout · current")).toBeInTheDocument()
    expect(toast).toHaveBeenCalledWith("Couldn't switch layout")
  })

  it("clicking Pulse Digest View while it is already current does nothing", () => {
    renderPage()
    fireEvent.click(screen.getByText("Also send to WhatsApp"))
    fireEvent.click(screen.getByTestId("wa-layout-digest"))
    expect(spies.setWaState).not.toHaveBeenCalled()
    expect(screen.queryByTestId("wa-layout-switching")).toBeNull()
  })

  it("Use for WhatsApp applies on the click and a failed PUT brings the choice row back", async () => {
    renderPage()
    openDock()
    fireEvent.click(within(screen.getByTestId("dock-prompt-chips")).getByText("Convert this pulse for WhatsApp"))
    await screen.findByTestId("wa-use")
    expect(screen.getByTestId("wa-pane-badge")).toHaveTextContent("Preview · not sending yet")

    fireEvent.click(screen.getByTestId("wa-use"))
    expect(spies.setWaState).toHaveBeenCalledWith({ id: "p1", waLayout: "wa" }, expect.anything())
    // Applied on the click: the choice row is gone, the badge says it sends,
    // the Layout radio shows the phone layout as current with Switching….
    expect(screen.queryByTestId("wa-use")).toBeNull()
    expect(screen.getByTestId("wa-pane-badge")).toHaveTextContent("Sends at 07:00")
    expect(screen.getByTestId("wa-layout-wa")).toHaveAttribute("aria-checked", "true")
    expect(within(screen.getByTestId("wa-layout-wa")).getByTestId("wa-layout-switching")).toBeInTheDocument()

    act(() => {
      lastOpts().onError(new Error("boom"))
      lastOpts().onSettled()
    })
    expect(screen.getByTestId("wa-use")).toBeInTheDocument()
    expect(screen.getByTestId("wa-pane-badge")).toHaveTextContent("Preview · not sending yet")
    expect(screen.getByTestId("wa-layout-wa")).toHaveAttribute("aria-checked", "false")
    expect(toast).toHaveBeenCalledWith("Couldn't switch layout")
  })
})
