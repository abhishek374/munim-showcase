/**
 * Board targets — the ranking, and just as much the WORDS it prints. A reason
 * is shown beside the primary button ("Add to Sales Deep Dive · <reason>") and
 * against each board in the picker, so every one of them has to read as an
 * answer to "why is this board the suggestion?".
 *
 * The recents reason did not (Abhishek, 16-Sep-2026): "added here today" reads
 * as though this card had already been added somewhere, when nothing is added
 * until the click and what happened today was a PREVIOUS card of yours going
 * onto that board. Until now nothing covered this file at all, which is how
 * user-facing copy drifted unnoticed — these tests pin the wording.
 */
import { describe, expect, it } from "vitest"
import type { BoardSummary } from "../api"
import { rankBoardTargets } from "./board-targets"

const DAY = 86_400_000
const NOW = Date.parse("2026-09-16T10:00:00.000Z")

function board(slug: string, title: string, extra: Partial<BoardSummary> = {}): BoardSummary {
  return {
    id: slug,
    slug,
    title,
    icon: "",
    description: "",
    section: "trading",
    source: "user",
    ownerLabel: "you",
    order: 0,
    isSystem: false,
    createdAt: "2026-09-01T00:00:00.000Z",
    cardCount: 2,
    isPinned: false,
    isActionsMuted: false,
    revision: 1,
    ownerUserId: "u1",
    ownerEmail: "owner@x.test",
    visibility: "public",
    canEdit: true,
    isOwner: true,
    ...extra,
  }
}

const boards = [
  board("sales-deep-dive", "Sales Deep Dive"),
  board("wip", "WIP"),
  board("inventory", "Inventory & Cash"),
]

const rank = (question: string, recents: { slug: string; at: number }[]) =>
  rankBoardTargets({ boards, question, recents, now: NOW })

describe("board target reasons", () => {
  it("the recents reason names what YOU did, never implies this card was added", () => {
    const ranked = rank("", [{ slug: "sales-deep-dive", at: NOW - 2 * 60 * 60 * 1000 }])

    expect(ranked[0].board.slug).toBe("sales-deep-dive")
    expect(ranked[0].reasonKind).toBe("recent")
    expect(ranked[0].reason).toBe("you added a card here today")
  })

  it("counts the days for older recents", () => {
    const reasonFor = (days: number) =>
      rank("", [{ slug: "wip", at: NOW - days * DAY - 60_000 }]).find((r) => r.board.slug === "wip")?.reason

    expect(reasonFor(1)).toBe("you added a card here yesterday")
    expect(reasonFor(3)).toBe("you added a card here 3 days ago")
  })

  it("a board named in the question outranks a recent one, and says why", () => {
    const ranked = rank("put this on Inventory & Cash", [{ slug: "wip", at: NOW }])

    expect(ranked[0].board.slug).toBe("inventory")
    expect(ranked[0].reason).toBe("named in your question")
  })

  it("the board the conversation came from beats similar-tile guesses", () => {
    const ranked = rankBoardTargets({
      boards,
      question: "",
      originSlug: "wip",
      similar: [{ slug: "sales-deep-dive", reasonKind: "similar", reason: "3 similar tiles" } as never],
      recents: [],
      now: NOW,
    })

    expect(ranked[0].board.slug).toBe("wip")
    expect(ranked[0].reason).toBe("you came from this board")
    expect(ranked[1].reason).toBe("3 similar tiles")
  })
})
