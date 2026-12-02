/**
 * The pulse dock's card edit lane (Pulse Studio, Decision 7): a card-scoped
 * answer becomes a proposal card with the row diff → "Verify & preview on
 * card" publishes the proposed spec to the page's preview state → Approve on
 * the card calls the host's replace → the message flips to applied and the
 * card gets its UPDATED count. Plus "undo that" as a snapshot re-PATCH, and
 * the WhatsApp-version context routing to wa-redraw instead of the model.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AskAnswer } from "@/features/ask"
import type { PanelMessage } from "@/features/ask/components/EditChatPanel"
import { ACK_RE, DISCARD_RE, PulseDock, cardTitleFor, reviewNotes, type CardWrite } from "./PulseDock"
import { CardEditPreview } from "./CardEditPreview"
import { usePulseStudio, type PulseDockContext } from "../studio"

const CARDS = [
  {
    id: "c1",
    kind: "answer",
    title: "Working-capital health",
    cardSpec: {
      kind: "answer",
      question: "How is working capital?",
      answer: {
        answer: "Three metrics.",
        tableData: [
          { Metric: "Stock value", Value: "1.2 Cr" },
          { Metric: "GMROI", Value: "8.33x" },
          { Metric: "Stock turns", Value: "4.1" },
        ],
      },
    },
  },
]

const editedAnswer = {
  answer: "Two metrics plus cover.",
  answerType: "table",
  tableData: [
    { Metric: "Stock value", Value: "1.2 Cr" },
    { Metric: "Days of cover vs band", Value: "58 / 55–65" },
  ],
} as unknown as AskAnswer

function seeded(): PanelMessage[] {
  return [
    { role: "user", text: "Drop GMROI and stock turns, show days of cover against the band" },
    { role: "munim", text: "Here is the card with days of cover.", answer: editedAnswer, context: { kind: "pulse-card", ref: "p1:c1" } },
  ]
}

function Harness({
  initialContext,
  onReplaceCard,
  onRedrawWa,
  initialMessages,
}: {
  initialContext: PulseDockContext
  onReplaceCard: (cardId: string, card: CardWrite) => Promise<void>
  onRedrawWa?: (cardId: string, instruction: string) => Promise<string>
  initialMessages?: PanelMessage[]
}) {
  const studio = usePulseStudio("p1")
  // Open in the requested context once (an entry point would do this).
  if (!studio.dockOpen) studio.open(initialContext)
  return (
    <div>
      <div data-testid="preview-slot">
        {studio.preview && <CardEditPreview preview={studio.preview} sendTime="07:00" />}
      </div>
      <div data-testid="applied-count">{studio.applied["c1"] ?? 0}</div>
      <PulseDock
        pulseId="p1"
        pulseName="Inventory & Cash"
        cards={CARDS}
        studio={studio}
        open={studio.dockOpen}
        onOpenChange={(v) => !v && studio.close()}
        recipientLabel="Whatsapp TG"
        sendTime="07:00"
        waLayout="digest"
        waProposed={false}
        waReady={false}
        onReplaceCard={onReplaceCard}
        onAddCard={async () => {}}
        onRedrawWa={onRedrawWa}
        initialMessages={initialMessages}
      />
    </div>
  )
}

/** A registry/template card in context — the dock's honest-limit path. */
function FixedHarness({ onReplaceCard, seeded = true }: { onReplaceCard: (cardId: string, card: CardWrite) => Promise<void>; seeded?: boolean }) {
  const studio = usePulseStudio("p2")
  if (!studio.dockOpen) studio.open({ kind: "card", cardId: "t1" })
  const rebuilt = {
    answer: "Rebuilt from real data.",
    answerType: "table",
    tableData: [{ Store: "Koramangala", Sales: 1200 }],
  } as unknown as AskAnswer
  return (
    <div>
      <div data-testid="preview-slot">
        {studio.preview && <CardEditPreview preview={studio.preview} sendTime="07:00" />}
      </div>
      <PulseDock
        pulseId="p2"
        pulseName="Sales · Live"
        cards={[{ id: "t1", title: "Live · Network now", kind: "tile", cardSpec: { renderer: "live:network-now", registryCardId: "r1" }, fixed: true }]}
        studio={studio}
        open={studio.dockOpen}
        onOpenChange={(v) => !v && studio.close()}
        recipientLabel="Whatsapp TG"
        sendTime="07:00"
        waLayout="digest"
        waProposed={false}
        waReady
        onReplaceCard={onReplaceCard}
        onAddCard={async () => {}}
        initialMessages={
          seeded
            ? [
                { role: "user", text: "Rebuild this without the bar charts" },
                { role: "munim", text: "Here it is as a table.", answer: rebuilt, context: { kind: "pulse-card", ref: "p2:t1" } },
              ]
            : undefined
        }
      />
    </div>
  )
}

function renderDock(props: Omit<Parameters<typeof Harness>[0], "onReplaceCard"> & { onReplaceCard?: Parameters<typeof Harness>[0]["onReplaceCard"] }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Harness onReplaceCard={props.onReplaceCard ?? (async () => {})} {...props} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ skills: [], threads: [] }), { status: 200, headers: { "Content-Type": "application/json" } })),
  )
})

describe("card edit lane", () => {
  it("shows the row diff, previews on verify, replaces on approve, and marks applied", async () => {
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded(), onReplaceCard: replace })

    const card = await screen.findByTestId("pulse-proposal-card")
    expect(card).toHaveTextContent("Proposed edit · card 01")
    expect(card).toHaveTextContent("structural")
    expect(card).toHaveTextContent("3 → 2")
    expect(card).toHaveTextContent("GMROI · Stock turns")
    expect(card).toHaveTextContent("Days of cover vs band")

    // The proposal previews on the card by itself the moment it arrives
    // (Abhishek, 2-Sep) — preview is page state, nothing written yet.
    const preview = await screen.findByTestId("card-edit-preview")
    expect(replace).not.toHaveBeenCalled()
    expect(preview.querySelectorAll('tr[data-status="removed"]')).toHaveLength(2)
    expect(preview.querySelectorAll('tr[data-status="added"]')).toHaveLength(1)
    expect(card).toHaveTextContent("Previewing on the card in the digest view")

    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))
    const [cardId, write] = replace.mock.calls[0] as unknown as [string, CardWrite]
    expect(cardId).toBe("c1")
    expect(write.title).toBe("Working-capital health")
    expect((write.cardSpec as { answer: AskAnswer }).answer).toBe(editedAnswer)
    await waitFor(() => expect(screen.getByTestId("applied-count")).toHaveTextContent("1"))
    expect(screen.getByTestId("preview-slot")).toBeEmptyDOMElement()
    // Honest about undo — a snapshot kept in the browser, not a version history (design 2-Sep; persisted 3-Sep).
    expect(card).toHaveTextContent("Applied. Say ‘undo that’ to put the previous card back — a snapshot kept in this browser, not a version history.")
  })

  it("approve sends the answer's askId with the write, so the ledger marks the proposal accepted (live test 15-Sep)", async () => {
    const replace = vi.fn(async () => {})
    const ASK_ID = "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e"
    const withId = { ...editedAnswer, askId: ASK_ID } as unknown as AskAnswer
    renderDock({
      initialContext: { kind: "card", cardId: "c1" },
      initialMessages: [
        { role: "user", text: "Add units sold as a column" },
        { role: "munim", text: "Here is the card with units.", answer: withId, context: { kind: "pulse-card", ref: "p1:c1" } },
      ],
      onReplaceCard: replace,
    })
    await screen.findByTestId("card-edit-preview")
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))
    const [, write] = replace.mock.calls[0] as unknown as [string, CardWrite]
    expect(write.askId).toBe(ASK_ID)
    // the askId rides beside the card, never inside it
    expect(write.cardSpec).not.toHaveProperty("askId")
  })

  it("a fixed template card in context is REPLACED by the rebuilt answer card, at its position", async () => {
    // 24-Nov-2026: "replace the existing card" used to add a new card at the
    // end and leave the template in place. The server swaps a built-in.
    const replace = vi.fn(async () => {})
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <FixedHarness onReplaceCard={replace} />
      </QueryClientProvider>,
    )
    expect(screen.queryByTestId("dock-prompt-chips")).toBeNull()
    const card = await screen.findByTestId("pulse-proposal-card")
    expect(card).toHaveTextContent("Replace card 01 · Live · Network now")
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }))
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))
    const [cardId, write] = replace.mock.calls[0] as unknown as [string, CardWrite]
    expect(cardId).toBe("t1")
    expect(write.kind).toBe("answer")
  })

  it("a fixed template card's empty state names the limit honestly", () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <FixedHarness onReplaceCard={async () => {}} seeded={false} />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId("board-dock")).toHaveTextContent(
      "This card is a fixed template — I can answer questions about it or rebuild it as an answer card.",
    )
  })

  it("Discard on the card returns to the proposal; Dismiss retires it", async () => {
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded() })
    await screen.findByTestId("card-edit-preview")
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }))
    expect(screen.getByTestId("preview-slot")).toBeEmptyDOMElement()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.getByTestId("pulse-proposal-card")).toHaveTextContent("Dismissed")
  })

  it('"undo that" re-PATCHes the snapshot taken at approve, never the model', async () => {
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded(), onReplaceCard: replace })
    await screen.findByTestId("card-edit-preview")
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }))
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))

    const box = screen.getByLabelText("Describe the board change")
    fireEvent.change(box, { target: { value: "undo that" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(2))
    const [, restored] = replace.mock.calls[1] as unknown as [string, CardWrite]
    // A storage copy now (persisted undo, 3-Sep) — equal, not the same object.
    expect(restored.cardSpec).toEqual(CARDS[0]!.cardSpec)
    await screen.findByText(/Restored “Working-capital health”/)
    // The UPDATED badge steps back with the card.
    await waitFor(() => expect(screen.getByTestId("applied-count")).toHaveTextContent("0"))
  })
})

describe("undo survives a reload", () => {
  const UNDO_KEY = "pulse-dock-undo:p1"

  it("approve writes the replaced card to the per-pulse undo stack", async () => {
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded(), onReplaceCard: replace })
    await screen.findByTestId("card-edit-preview")
    expect(localStorage.getItem(UNDO_KEY)).toBeNull()
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }))
    await waitFor(() => expect(localStorage.getItem(UNDO_KEY)).not.toBeNull())
    const stack = JSON.parse(localStorage.getItem(UNDO_KEY)!) as { cardId: string; title: string; card: CardWrite; at: string }[]
    expect(stack).toHaveLength(1)
    expect(stack[0]).toMatchObject({ cardId: "c1", title: "Working-capital health", card: { title: "Working-capital health", kind: "answer" } })
    expect(stack[0]!.card.cardSpec).toEqual(CARDS[0]!.cardSpec)
    expect(typeof stack[0]!.at).toBe("string")
  })

  it('"undo that" on a freshly mounted dock re-PATCHes the stored snapshot and pops it', async () => {
    // An edit approved before a reload: only the storage entry remains.
    const before: CardWrite = { title: "Working-capital health", kind: "answer", reportType: null, cardSpec: CARDS[0]!.cardSpec }
    localStorage.setItem(UNDO_KEY, JSON.stringify([{ cardId: "c1", title: "Working-capital health", card: before, at: "2026-09-03T07:00:00.000Z" }]))
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, onReplaceCard: replace })

    const box = screen.getByLabelText("Describe the board change")
    fireEvent.change(box, { target: { value: "undo that" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1))
    const [cardId, restored] = replace.mock.calls[0] as unknown as [string, CardWrite]
    expect(cardId).toBe("c1")
    expect(restored).toEqual(before)
    await screen.findByText(/Restored “Working-capital health”/)
    expect(localStorage.getItem(UNDO_KEY)).toBeNull()
  })

  it("says there is nothing to undo when the stack is empty, and ignores entries for cards that no longer exist", async () => {
    localStorage.setItem(
      UNDO_KEY,
      JSON.stringify([{ cardId: "gone", title: "Deleted card", card: { title: "Deleted card", kind: "answer" }, at: "2026-09-03T07:00:00.000Z" }]),
    )
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "pulse" }, onReplaceCard: replace })
    const box = screen.getByLabelText("Describe the board change")
    fireEvent.change(box, { target: { value: "undo that" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await screen.findByText(/Nothing to undo on this pulse yet/)
    expect(replace).not.toHaveBeenCalled()
    // The dead entry was dropped on the way.
    expect(localStorage.getItem(UNDO_KEY)).toBeNull()
  })
})

describe("WhatsApp-version context", () => {
  it("routes the message to wa-redraw for that card and posts the reply", async () => {
    const redraw = vi.fn(async (cardId: string, instruction: string) => `Redrew ${cardId}: ${instruction}`)
    renderDock({ initialContext: { kind: "wa", cardId: "c1" }, onRedrawWa: redraw })
    expect(screen.getByTestId("dock-context-chip")).toHaveTextContent("WhatsApp version · Working-capital health")
    // A button, not getByText: the same string is also the composer's ghost
    // suggestion (SuggestableTextarea) while the input is empty.
    fireEvent.click(screen.getByRole("button", { name: "Drop the delta column" }))
    await waitFor(() => expect(redraw).toHaveBeenCalledWith("c1", "Drop the delta column"))
    await screen.findByText("Redrew c1: Drop the delta column")
  })
})

describe("one card at a time", () => {
  it("persists the pending preview per pulse and clears it on approve", async () => {
    const replace = vi.fn(async () => {})
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded(), onReplaceCard: replace })
    await screen.findByTestId("card-edit-preview")
    const stored = JSON.parse(localStorage.getItem("pulse-dock-preview:p1") ?? "null")
    expect(stored).toMatchObject({ cardId: "c1", title: "Working-capital health", write: { kind: "answer" } })
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(localStorage.getItem("pulse-dock-preview:p1")).toBeNull())
  })

  it("refuses a new ask while a preview is pending, and names the card", async () => {
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: seeded() })
    await screen.findByTestId("card-edit-preview")
    const box = screen.getByLabelText("Describe the board change")
    fireEvent.change(box, { target: { value: "now make it weekly" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await screen.findByText(/Approve or discard the change previewing on “Working-capital health” first/)
    // Still previewing — nothing was discarded by the refusal.
    expect(screen.getByTestId("card-edit-preview")).toBeInTheDocument()
  })
})

describe("add lane — a chart the user asked for", () => {
  it("proposes a chart answer as a new card (points, not rows)", async () => {
    const chart = {
      answer: "Sales peaked on the 2nd.",
      answerType: "chart",
      chartType: "line",
      chartData: [{ label: "1 Aug", value: 1 }, { label: "2 Aug", value: 3 }, { label: "3 Aug", value: 2 }],
    } as unknown as AskAnswer
    const msgs: PanelMessage[] = [
      { role: "user", text: "Add a card showing the network net sales trend for the last 14 days as a line chart" },
      { role: "munim", text: "Here is the trend.", answer: chart, context: { kind: "pulse", ref: "p1" } },
    ]
    renderDock({ initialContext: { kind: "pulse" }, initialMessages: msgs })
    const card = await screen.findByTestId("pulse-proposal-card")
    expect(card).toHaveTextContent("Proposed card")
    expect(card).toHaveTextContent("Points")
    expect(card).toHaveTextContent("3")
  })
})

describe("WhatsApp lane — update after a card is added", () => {
  it("'Update the WhatsApp layout' is a chip when the phone layout is in use, and is handled in code", async () => {
    const convert = vi.fn(async () => "Updated the WhatsApp layout — 1 card adapted.")
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    function H() {
      const studio = usePulseStudio("p3")
      if (!studio.dockOpen) studio.open({ kind: "pulse" })
      return (
        <PulseDock
          pulseId="p3"
          pulseName="Sales · Live"
          cards={CARDS}
          studio={studio}
          open={studio.dockOpen}
          onOpenChange={() => {}}
          recipientLabel="Whatsapp TG"
          sendTime="10:00"
          waLayout="wa"
          waProposed={false}
          waReady={false}
          onReplaceCard={async () => {}}
          onAddCard={async () => {}}
          onConvertForWhatsApp={convert}
        />
      )
    }
    render(
      <QueryClientProvider client={qc}>
        <H />
      </QueryClientProvider>,
    )
    const chips = screen.getByTestId("dock-prompt-chips")
    expect(chips).toHaveTextContent("Update the WhatsApp layout")
    expect(chips).not.toHaveTextContent("Convert this pulse for WhatsApp")
    // A button, not getByText: the same string is also the composer's ghost
    // suggestion (SuggestableTextarea) while the input is empty.
    fireEvent.click(screen.getByRole("button", { name: "Update the WhatsApp layout" }))
    await waitFor(() => expect(convert).toHaveBeenCalledWith(""))
    await screen.findByText(/Updated the WhatsApp layout/)
  })
})

describe("card contract suggestions", () => {
  it("show under the proposal as recommendations", async () => {
    const withCard = {
      ...editedAnswer,
      card: { title: "Working capital · cover", headline: "Cover sits inside the band.", suggestions: [{ kind: "baseline", text: "Compare against last week's cover" }, { kind: "formatting", text: "Mark days of cover outside 55–65" }] },
    } as unknown as AskAnswer
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: [seeded()[0]!, { ...seeded()[1]!, answer: withCard }] })
    const box = await screen.findByTestId("proposal-suggestions")
    expect(box).toHaveTextContent("Suggested next")
    expect(box).toHaveTextContent("Compare against last week's cover")
    expect(box).toHaveTextContent("Mark days of cover outside 55–65")
  })
})

describe("reviewNotes", () => {
  it("lists residual design-review findings and drops the header line; attachable answers have none", () => {
    const a = {
      boardCard: {
        attachable: false,
        errors: ["design review: 2 issue(s) found — not shipping into an attachable card", "The table has no baseline or comparison point.", "The title lacks a date scope."],
      },
    } as unknown as AskAnswer
    expect(reviewNotes(a)).toEqual(["The table has no baseline or comparison point.", "The title lacks a date scope."])
    expect(reviewNotes({ boardCard: { attachable: true, errors: [] } } as unknown as AskAnswer)).toEqual([])
    expect(reviewNotes({ boardCard: { attachable: false, errors: ["no valid dictionary metric refs in spec.metrics"] } } as unknown as AskAnswer)).toEqual([])
  })

  it("shows on the proposal card without blocking approve", async () => {
    const flagged = { ...editedAnswer, boardCard: { attachable: false, errors: ["design review: 1 issue(s) found", "No baseline present."] } } as unknown as AskAnswer
    const msgs: PanelMessage[] = [
      { role: "user", text: "Drop GMROI and stock turns" },
      { role: "munim", text: "Here it is.", answer: flagged, context: { kind: "pulse-card", ref: "p1:c1" } },
    ]
    renderDock({ initialContext: { kind: "card", cardId: "c1" }, initialMessages: msgs })
    const notes = await screen.findByTestId("proposal-review-notes")
    expect(notes).toHaveTextContent("Design review flagged")
    expect(notes).toHaveTextContent("No baseline present.")
    await screen.findByRole("button", { name: "Approve" })
  })
})

describe("cardTitleFor", () => {
  it("the card contract's title comes first", () => {
    const q = "Add a card that shows yesterday's sales by store as a table"
    expect(cardTitleFor({ card: { title: "Store sales · yesterday" }, boardCard: { spec: { title: "Other" } } } as unknown as AskAnswer, q)).toBe(
      "Store sales · yesterday",
    )
  })

  it("prefers the answer's spec title, then the headline, then the question minus its preamble", () => {
    const q = "Add a card that shows yesterday's sales by store as a table"
    expect(cardTitleFor({ boardCard: { spec: { title: "Store sales · yesterday" } } } as unknown as AskAnswer, q)).toBe(
      "Store sales · yesterday",
    )
    expect(cardTitleFor({ spec: { name: "Store Sales Breakdown" } } as unknown as AskAnswer, q)).toBe("Store Sales Breakdown")
    expect(cardTitleFor({ headline: "Yesterday by store" } as unknown as AskAnswer, q)).toBe("Yesterday by store")
    // Narration is never a name.
    expect(cardTitleFor({ headline: "This is a single report view because pulses are fixed" } as unknown as AskAnswer, q)).toBe(
      "Yesterday's sales by store as a table",
    )
    expect(cardTitleFor({} as AskAnswer, q)).toBe("Yesterday's sales by store as a table")
    expect(cardTitleFor({} as AskAnswer, "Top 5 stores by sales yesterday?")).toBe("Top 5 stores by sales yesterday")
    // The model sometimes puts the ask itself into the spec name — an imperative is not a name either.
    expect(
      cardTitleFor(
        { boardCard: { spec: { title: "Add a card with net sales by store for each of the last 7 days" } } } as unknown as AskAnswer,
        "Add a card with net sales by store for each of the last 7 days",
      ),
    ).toBe("Net sales by store for each of the last 7 days")
  })
})

describe("short replies in the dock (no LLM call)", () => {
  it.each(["done", "Done.", "ok", "okay!", "thanks", "got it", "looks good"])("%s is an acknowledgement", (q) => {
    expect(ACK_RE.test(q)).toBe(true)
  })
  it.each(["discarded", "discard", "cancel", "no", "never mind"])("%s is a discard", (q) => {
    expect(DISCARD_RE.test(q)).toBe(true)
  })
  it.each(["done — now make it weekly", "no zero rows please", "ok show only non-zero categories", "discard the zero rows"])(
    "%s is a real request, not a short reply",
    (q) => {
      expect(ACK_RE.test(q)).toBe(false)
      expect(DISCARD_RE.test(q)).toBe(false)
    },
  )
})
