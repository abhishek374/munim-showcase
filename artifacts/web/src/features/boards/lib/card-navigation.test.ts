import { describe, expect, it } from "vitest"
import {
  boardCardAnchorId,
  boardCardIdFromHash,
  boardCardPath,
} from "./card-navigation"

describe("board card navigation", () => {
  const cardId = "70f19e37-7871-4471-9222-28424090c4a1"

  it("keeps the card identity in the board URL and DOM anchor", () => {
    expect(boardCardAnchorId(cardId)).toBe(`board-card-${cardId}`)
    expect(boardCardPath("network-pulse", cardId)).toBe(
      `/boards/network-pulse#board-card-${cardId}`,
    )
    expect(boardCardIdFromHash(`#board-card-${cardId}`)).toBe(cardId)
  })

  it("ignores unrelated or empty hashes", () => {
    expect(boardCardIdFromHash("")).toBeNull()
    expect(boardCardIdFromHash("#board-card-")).toBeNull()
    expect(boardCardIdFromHash("#other-card")).toBeNull()
  })
})