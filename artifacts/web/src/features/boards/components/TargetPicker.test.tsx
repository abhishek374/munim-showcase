/**
 * TargetPicker — the ONE target list (board-picker design §2.9), rendered
 * directly (Radix popovers do not open from synthetic events in every jsdom
 * path; the hosts are covered by AnswerCard.proposal / MoveTileButton tests).
 * Plus the in-place confirmation's 30-second Undo.
 */
import * as React from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TargetPicker, matchTier, type TargetGroup } from "./TargetPicker"
import { TargetConfirmation, UNDO_WINDOW_MS } from "./TargetConfirmation"

const GROUPS: TargetGroup[] = [
  {
    id: "suggested",
    heading: "Suggested",
    items: [{ id: "network-pulse", label: "Sales Deep Dive", reason: "3 similar tiles", meta: "7 tiles", keywords: ["Trading", ""], testId: "opt-network-pulse" }],
  },
  {
    id: "pinned",
    heading: "Pinned",
    items: [
      { id: "inventory", label: "Inventory & Cash", meta: "9 tiles", keywords: ["Inventory", ""], testId: "opt-inventory" },
      { id: "festive", label: "Festive Hampers", private: true, meta: "3 tiles", keywords: ["Trading", "store ops for diwali"], testId: "opt-festive" },
    ],
  },
  {
    id: "all",
    heading: "All boards",
    showCount: true,
    items: [
      { id: "slow", label: "Slow Movers", subgroup: "Inventory", keywords: ["Inventory", "stores with slow stock"], testId: "opt-slow" },
      { id: "store-hsr", label: "Store Ops · HSR Layout", subgroup: "Trading", keywords: ["Trading", ""], testId: "opt-store-hsr" },
    ],
  },
]

const CARD_TITLE = "Net sales by store · 7 days"

function draw(over: Partial<React.ComponentProps<typeof TargetPicker>> = {}) {
  const onPick = vi.fn()
  const onCreate = vi.fn()
  render(
    <TargetPicker
      groups={GROUPS}
      highlightedId="network-pulse"
      searchable
      searchPlaceholder="Find a board…"
      listLabel="Boards"
      noun="board"
      footer="5 boards you can edit"
      onPick={onPick}
      create={{
        rowLabel: "New board",
        defaultName: CARD_TITLE,
        nameLabel: "Board name",
        submitLabel: "Create and add",
        privateLabel: "Only I can see this board",
        onCreate,
      }}
      {...over}
    />,
  )
  return { onPick, onCreate, search: () => screen.getByLabelText("Find a board…") as HTMLInputElement }
}

afterEach(() => vi.useRealTimers())

describe("TargetPicker", () => {
  it("rows carry the name only — the reason inside Suggested, a lock on private boards, counts in the heading", () => {
    draw()
    const row = screen.getByTestId("opt-network-pulse")
    expect(row.textContent).toContain("Sales Deep Dive")
    expect(row.textContent).toContain("3 similar tiles")
    expect(row.textContent).not.toMatch(/Add to/)
    expect(row.getAttribute("aria-label")).toBe("Sales Deep Dive, 3 similar tiles, 7 tiles")
    expect(screen.getByTestId("opt-festive").textContent).toContain("private")
    expect(screen.getByTestId("opt-inventory").textContent).not.toContain("private")
    expect(screen.getByText("Suggested")).toBeTruthy()
    expect(screen.getByText(/All boards/).textContent).toContain("· 2")
    expect(screen.getByText("5 boards you can edit")).toBeTruthy()
  })

  it("the suggestion is pre-highlighted: ↵ picks it, ↓ moves off it", () => {
    const { onPick, search } = draw()
    expect(screen.getByTestId("opt-network-pulse").getAttribute("aria-selected")).toBe("true")
    fireEvent.keyDown(search(), { key: "ArrowDown" })
    expect(screen.getByTestId("opt-inventory").getAttribute("aria-selected")).toBe("true")
    fireEvent.keyDown(search(), { key: "ArrowUp" })
    fireEvent.keyDown(search(), { key: "Enter" })
    expect(onPick).toHaveBeenCalledWith("network-pulse")
  })

  it("search filters with our ranking — a title match above a keyword match — and the New board row stays", () => {
    const { search } = draw()
    fireEvent.change(search(), { target: { value: "store" } })
    expect(screen.queryByTestId("opt-network-pulse")).toBeNull()
    expect(screen.queryByTestId("opt-inventory")).toBeNull()
    const hsr = screen.getByTestId("opt-store-hsr")
    const slow = screen.getByTestId("opt-slow")
    // "Slow Movers" came first in board order; the title match now leads.
    expect(hsr.compareDocumentPosition(slow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByTestId("target-create-row").textContent).toContain("Create “store”")
    expect(screen.getByText("3 of 5")).toBeTruthy()
  })

  it("no match: only the create row, and a line that says so", () => {
    const { search } = draw()
    fireEvent.change(search(), { target: { value: "zzz" } })
    expect(screen.getAllByRole("option")).toHaveLength(1)
    expect(screen.getByTestId("target-create-row")).toBeTruthy()
    expect(screen.getByText("No board called “zzz” — create it, or clear the search.")).toBeTruthy()
  })

  it("New board: the name is prefilled from the card title and selected; Esc goes back to the list", () => {
    draw()
    expect(screen.getByTestId("target-create-row").textContent).toContain(`New board“${CARD_TITLE}”`)
    fireEvent.click(screen.getByTestId("target-create-row"))
    const name = screen.getByLabelText("Board name") as HTMLInputElement
    expect(name.value).toBe(CARD_TITLE)
    expect(document.activeElement).toBe(name)
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, CARD_TITLE.length])
    expect((screen.getByLabelText("Only I can see this board") as HTMLInputElement).checked).toBe(false)
    fireEvent.keyDown(name, { key: "Escape" })
    expect(screen.queryByLabelText("Board name")).toBeNull()
    expect(screen.getByTestId("opt-network-pulse")).toBeTruthy()
  })

  it("a typed name that matches no board becomes the new board's name; the checkbox makes it private", () => {
    const { onCreate, search } = draw()
    fireEvent.change(search(), { target: { value: "festive hampers 2026" } })
    fireEvent.click(screen.getByTestId("target-create-row"))
    expect((screen.getByLabelText("Board name") as HTMLInputElement).value).toBe("festive hampers 2026")
    fireEvent.click(screen.getByLabelText("Only I can see this board"))
    fireEvent.click(screen.getByRole("button", { name: "Create and add" }))
    expect(onCreate).toHaveBeenCalledWith("festive hampers 2026", { private: true })
  })

  it("under 8 targets the search field is collapsed but mounted, so typing still filters", () => {
    const { search } = draw({ searchable: false })
    expect(search().closest("div")?.className).toContain("sr-only")
    fireEvent.change(search(), { target: { value: "slow" } })
    expect(screen.getByTestId("opt-slow")).toBeTruthy()
    expect(screen.queryByTestId("opt-inventory")).toBeNull()
  })

  it("no create config, no create row (Move)", () => {
    draw({ create: undefined })
    expect(screen.queryByTestId("target-create-row")).toBeNull()
  })

  it("matchTier: every query token must prefix a word; label beats keywords", () => {
    const it = { label: "Store Ops · HSR Layout", keywords: ["Trading", "daily store numbers"] }
    expect(matchTier(it, "sto op")).toBe(0)
    expect(matchTier(it, "trad")).toBe(1)
    expect(matchTier(it, "numb")).toBe(2)
    expect(matchTier(it, "ops trad")).toBe(2)
    expect(matchTier(it, "xyz")).toBeNull()
  })
})

describe("TargetConfirmation", () => {
  it("says 'Added to <board> · Open board · Undo', politely, and drops Undo after 30 s", () => {
    vi.useFakeTimers()
    const onUndo = vi.fn()
    const onOpen = vi.fn()
    render(
      <TargetConfirmation
        testId="done"
        done={{ kind: "added", name: "Sales Deep Dive", href: "/boards/network-pulse#card-k1" }}
        openLabel="Open board"
        onOpen={onOpen}
        onUndo={onUndo}
      />,
    )
    const done = screen.getByTestId("done")
    expect(done.getAttribute("aria-live")).toBe("polite")
    expect(done.textContent).toContain("Added to Sales Deep Dive")
    fireEvent.click(screen.getByRole("link", { name: "Open board" }))
    expect(onOpen).toHaveBeenCalledWith("/boards/network-pulse#card-k1")
    fireEvent.click(screen.getByRole("button", { name: "Undo" }))
    expect(onUndo).toHaveBeenCalledTimes(1)
    act(() => {
      vi.advanceTimersByTime(UNDO_WINDOW_MS + 1)
    })
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull()
    expect(screen.getByRole("link", { name: "Open board" })).toBeTruthy()
  })

  it("a created board confirms without Undo", () => {
    render(
      <TargetConfirmation testId="done" done={{ kind: "created", name: "Festive Hampers", href: "/boards/festive" }} openLabel="Open board" onOpen={vi.fn()} />,
    )
    expect(screen.getByTestId("done").textContent).toContain("Created “Festive Hampers” and added this")
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull()
  })
})
