/**
 * The answer's board strip and the "…" → Add to a board path (board-picker
 * design, approved 15-Sep). Decision 1 still holds: on a plain Ask turn the
 * tool proposes the CARD, never the board, and nothing is added until a click.
 *
 *   BOARD CARD  <card title>
 *   [ Add to <suggested board> ]  <reason>          Change board ▾
 *
 * "Change board" opens the ONE board list (search, New board row, names only);
 * every add ends in the same in-place confirmation with Undo. The write that
 * accepts the proposal carries the answer's askId (proposal_accepted).
 */
import * as React from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Router, useLocation } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { toast } from "sonner"
import type { AskAnswer } from "../api"
import { AnswerCard } from "./AnswerCard"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const ASK_ID = "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e"
const CARD_TITLE = "Net sales by store · 7 days"

const SIMILAR = { boardId: "b-sales", slug: "network-pulse", name: "Sales Deep Dive", reasonKind: "similar", reason: "3 similar tiles", score: 0.71 } as const

const proposed = (over: Partial<AskAnswer> = {}): AskAnswer =>
  ({
    answer: "Indiranagar led the week.",
    answerType: "table",
    tableData: [
      { Store: "Indiranagar", "Net Sales": "₹44.1L" },
      { Store: "Whitefield", "Net Sales": "₹43.9L" },
    ],
    askId: ASK_ID,
    boardCard: { attachable: true, spec: { title: CARD_TITLE, sourceQuestion: "Net sales by store, last 7 days" } },
    boardProposal: {
      action: "add",
      boardSlug: null,
      targetCardId: null,
      targetTitle: null,
      similarity: null,
      reason: "Pin the store ranking",
      candidates: [SIMILAR],
    },
    ...over,
  }) as AskAnswer

const board = (slug: string, title: string, over: Record<string, unknown> = {}) => ({
  id: `b-${slug}`,
  slug,
  title,
  icon: "",
  description: "",
  section: "trading",
  source: "user",
  ownerLabel: "",
  order: 0,
  isSystem: false,
  createdAt: "",
  cardCount: 3,
  isPinned: false,
  isActionsMuted: false,
  revision: 1,
  ownerUserId: null,
  ownerEmail: null,
  visibility: "public",
  canEdit: true,
  isOwner: true,
  ...over,
})

const BOARDS = [
  board("wip", "WIP", { cardCount: 0 }),
  board("network-pulse", "Sales Deep Dive", { cardCount: 7 }),
  board("inventory", "Inventory & Cash", { section: "inventory", isPinned: true }),
  board("festive", "Festive Hampers", { visibility: "private" }),
  // Shared, but the viewer cannot edit it: never a target.
  board("corporate", "Corporate Orders", { canEdit: false, isOwner: false }),
]

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

function stubFetch(boards: unknown[] = BOARDS) {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      const method = init?.method ?? "GET"
      calls.push({ url: u, init })
      if (u.includes("/api/boards?meta=1")) return json({ boards, pinnedCount: 1, totalCount: boards.length })
      if (u.endsWith("/api/boards/suggest") && method === "POST") return json({ suggestions: [SIMILAR] })
      if (u.endsWith("/api/boards") && method === "POST") return json({ slug: "net-sales", title: CARD_TITLE, cards: [{ cardId: "n1" }] }, 201)
      const cards = /\/api\/boards\/([^/]+)\/cards(?:\/([^/?]+))?/.exec(u)
      if (cards && method === "POST") return json({ cardId: "k1", board: { slug: cards[1], cards: [] } }, 201)
      if (cards && method === "DELETE") return json({ slug: cards[1], cards: [] })
      if (u.includes("/api/pulses")) return json([])
      return json({})
    }),
  )
  return calls
}

function Where() {
  const [loc] = useLocation()
  return <span data-testid="where">{loc}</span>
}

function draw(answer: AskAnswer, question = "Net sales by store, last 7 days") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const { hook } = memoryLocation({ path: "/ask", static: false })
  return render(
    <QueryClientProvider client={qc}>
      <Router hook={hook}>
        <AnswerCard answer={answer} question={question} />
        <Where />
      </Router>
    </QueryClientProvider>,
  )
}

const bodyOf = (c?: { init?: RequestInit }) => JSON.parse(String(c?.init?.body ?? "{}")) as Record<string, unknown>
const find = (calls: { url: string; init?: RequestInit }[], method: string, re: RegExp) =>
  calls.find((c) => (c.init?.method ?? "GET") === method && re.test(c.url))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("AnswerCard — the board strip (a card proposal only)", () => {
  it("suggests ONE board with its reason and a Change board trigger — no pill row, no sentence, no red create button", async () => {
    stubFetch()
    draw(proposed())
    const strip = screen.getByTestId("board-proposal-strip")
    expect(strip.getAttribute("role")).toBe("group")
    expect(strip.textContent).toContain("Board card")
    expect(strip.textContent).toContain(CARD_TITLE)
    const add = await within(strip).findByRole("button", { name: "Add to Sales Deep Dive" })
    expect(add).toBeTruthy()
    expect(within(strip).getByTestId("board-proposal-reason").textContent).toBe("3 similar tiles")
    const change = within(strip).getByRole("button", { name: "Change board" })
    expect(change.getAttribute("aria-haspopup")).toBe("listbox")
    expect(change.getAttribute("aria-expanded")).toBe("false")
    expect(strip.textContent).not.toContain("Munim proposes")
    expect(strip.textContent).not.toContain("Nothing is added until")
    expect(within(strip).queryByRole("button", { name: /Create a new board/ })).toBeNull()
    expect(screen.queryByTestId(/^board-proposal-option-/)).toBeNull()
  })

  it("shows no strip without a proposal, for a proposal that names a board, or for a card that is not attachable", () => {
    stubFetch()
    const { unmount } = draw(proposed({ boardProposal: null }))
    expect(screen.queryByTestId("board-proposal-strip")).toBeNull()
    unmount()
    const withBoard = draw(proposed({ boardProposal: { action: "add", boardSlug: "wip", targetCardId: null, targetTitle: null, similarity: null, reason: "r" } }))
    expect(screen.queryByTestId("board-proposal-strip")).toBeNull()
    withBoard.unmount()
    draw(proposed({ boardCard: { attachable: false, errors: ["no metric"] } }))
    expect(screen.queryByTestId("board-proposal-strip")).toBeNull()
  })

  it("a board named in the question beats the similar-tiles guess", async () => {
    stubFetch()
    draw(proposed(), "Add this to WIP")
    expect(await screen.findByRole("button", { name: "Add to WIP" })).toBeTruthy()
    expect(screen.getByTestId("board-proposal-reason").textContent).toBe("named in your question")
  })

  it("one click adds the card with the askId and confirms in place — Added to … · Open board · Undo — and the chat stays", async () => {
    const calls = stubFetch()
    draw(proposed())
    fireEvent.click(await screen.findByRole("button", { name: "Add to Sales Deep Dive" }))
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards\/network-pulse\/cards$/)).toBeTruthy())
    expect(bodyOf(find(calls, "POST", /\/api\/boards\/network-pulse\/cards$/))).toMatchObject({ askId: ASK_ID, title: CARD_TITLE })
    const done = await screen.findByTestId("board-proposal-done")
    expect(done.getAttribute("aria-live")).toBe("polite")
    expect(done.textContent).toContain("Added to Sales Deep Dive")
    expect(within(done).getByRole("button", { name: "Undo" })).toBeTruthy()
    expect(screen.queryByTestId("board-proposal-strip")).toBeNull()
    expect(screen.getByTestId("where").textContent).toBe("/ask")
    expect(toast).not.toHaveBeenCalled()
    fireEvent.click(within(done).getByRole("link", { name: "Open board" }))
    expect(screen.getByTestId("where").textContent).toMatch(/^\/boards\/network-pulse/)
  })

  it("Undo removes the card with the existing remove-card call and restores the strip with the same suggestion", async () => {
    const calls = stubFetch()
    draw(proposed())
    fireEvent.click(await screen.findByRole("button", { name: "Add to Sales Deep Dive" }))
    const done = await screen.findByTestId("board-proposal-done")
    fireEvent.click(within(done).getByRole("button", { name: "Undo" }))
    await waitFor(() => expect(find(calls, "DELETE", /\/api\/boards\/network-pulse\/cards\/k1$/)).toBeTruthy())
    expect(await screen.findByRole("button", { name: "Add to Sales Deep Dive" })).toBeTruthy()
    expect(screen.queryByTestId("board-proposal-done")).toBeNull()
  })

  it("Change board opens the list: board names only, editable boards only, search filters and the New board row stays", async () => {
    const calls = stubFetch()
    draw(proposed())
    fireEvent.click(await screen.findByRole("button", { name: "Change board" }))
    const suggested = await screen.findByTestId("board-proposal-option-network-pulse")
    expect(suggested.getAttribute("aria-selected")).toBe("true")
    for (const slug of ["wip", "inventory", "festive"]) {
      const row = screen.getByTestId(`board-proposal-option-${slug}`)
      expect(row.textContent).not.toMatch(/^Add to/)
    }
    expect(screen.getByTestId("board-proposal-option-festive").textContent).toContain("private")
    expect(screen.queryByTestId("board-proposal-option-corporate")).toBeNull()
    // Under 8 boards the search field is collapsed, but typing still filters.
    fireEvent.change(screen.getByLabelText("Find a board…"), { target: { value: "inv" } })
    expect(screen.getByTestId("board-proposal-option-inventory")).toBeTruthy()
    expect(screen.queryByTestId("board-proposal-option-wip")).toBeNull()
    expect(screen.getByTestId("target-create-row")).toBeTruthy()
    // Picking a row commits at once, with the askId.
    fireEvent.click(screen.getByTestId("board-proposal-option-inventory"))
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards\/inventory\/cards$/)).toBeTruthy())
    expect(bodyOf(find(calls, "POST", /\/api\/boards\/inventory\/cards$/))).toMatchObject({ askId: ASK_ID })
    expect((await screen.findByTestId("board-proposal-done")).textContent).toContain("Added to Inventory & Cash")
  })

  it("New board: the name is prefilled from the CARD TITLE; Create and add makes a private board with the card and the askId", async () => {
    const calls = stubFetch()
    draw(proposed({ boardCard: { attachable: true, spec: { title: CARD_TITLE, sourceQuestion: "Add this to my board." } } } as Partial<AskAnswer>))
    fireEvent.click(await screen.findByRole("button", { name: "Change board" }))
    fireEvent.click(await screen.findByTestId("target-create-row"))
    expect((screen.getByLabelText("Board name") as HTMLInputElement).value).toBe(CARD_TITLE)
    fireEvent.click(screen.getByLabelText("Only I can see this board"))
    fireEvent.click(screen.getByRole("button", { name: "Create and add" }))
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards$/)).toBeTruthy())
    const body = bodyOf(find(calls, "POST", /\/api\/boards$/))
    expect(body).toMatchObject({ askId: ASK_ID, source: "generated", title: CARD_TITLE, visibility: "private", section: "trading" })
    expect((body["cards"] as { title: string }[])[0]!.title).toBe(CARD_TITLE)
    const done = await screen.findByTestId("board-proposal-done")
    expect(done.textContent).toContain(`Created “${CARD_TITLE}” and added this`)
    expect(within(done).queryByRole("button", { name: "Undo" })).toBeNull()
    expect(screen.getByTestId("where").textContent).toBe("/ask")
  })

  it("with no board the user can edit, creating one is the primary action, named after the card", async () => {
    const calls = stubFetch([board("corporate", "Corporate Orders", { canEdit: false })])
    draw(proposed())
    const create = await screen.findByRole("button", { name: "Create a board with this card" })
    expect((screen.getByLabelText("New board name") as HTMLInputElement).value).toBe(CARD_TITLE)
    expect(screen.queryByRole("button", { name: "Change board" })).toBeNull()
    fireEvent.click(create)
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards$/)).toBeTruthy())
    expect(bodyOf(find(calls, "POST", /\/api\/boards$/))).not.toHaveProperty("visibility")
  })
})

describe("AnswerCard — '…' → Add to a board", () => {
  it("opens the same picker, fetches suggestions for the card, and confirms in place (no toast, no askId)", async () => {
    const calls = stubFetch()
    const user = userEvent.setup()
    draw(proposed({ boardProposal: null }))
    // Radix opens the ⋯ menu on pointer events — userEvent, as AnswerCard.test does.
    await user.click(screen.getByLabelText("Actions for this answer"))
    await user.click(await screen.findByText("Add to a board"))
    const dialog = await screen.findByRole("dialog", { name: "Add to a board" })
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards\/suggest$/)).toBeTruthy())
    expect(bodyOf(find(calls, "POST", /\/api\/boards\/suggest$/))).toMatchObject({ cardSpec: { title: CARD_TITLE } })
    // The server's similar-tiles suggestion arrives with its reason.
    await waitFor(() => expect(within(dialog).getByTestId("board-picker-option-network-pulse").textContent).toContain("3 similar tiles"))
    expect(within(dialog).getByTestId("target-create-row")).toBeTruthy()
    fireEvent.click(within(dialog).getByTestId("board-picker-option-wip"))
    await waitFor(() => expect(find(calls, "POST", /\/api\/boards\/wip\/cards$/)).toBeTruthy())
    expect(bodyOf(find(calls, "POST", /\/api\/boards\/wip\/cards$/))).not.toHaveProperty("askId")
    expect((await screen.findByTestId("board-proposal-done")).textContent).toContain("Added to WIP")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(toast).not.toHaveBeenCalled()
  })
})
