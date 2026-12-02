/** The card sentences' change words (@workspace/board-grammar plain-words.ts, shared with the server scan). */
import { describe, expect, it } from "vitest"
import { changeWords, compareWords, upliftWords } from "@workspace/board-grammar"

export const CHANGE_TABLE: [number, number | null, string | null][] = [
  [31_075, 68_450, "less than half what it did"],
  [50, 100, "half what it did"],
  [34, 100, "a third of what it did"],
  [67, 100, "a third less than before"],
  [15, 100, "85% less than before"],
  [80, 100, "20% less than before"],
  [200, 100, "double what it did"],
  [120, 100, "20% more than before"],
  [10, null, null],
]

describe("plain words", () => {
  it.each(CHANGE_TABLE)("changeWords(%s, %s)", (now, before, want) => expect(changeWords(now, before)).toBe(want))
  it("compareWords and upliftWords", () => {
    expect(compareWords(-3.1)).toBe("about the same as")
    expect(compareWords(7)).toBe("7% more than")
    expect(upliftWords(116.1)).toBe("more than double a normal period")
    expect(upliftWords(59.4)).toBe("59% above a normal period")
  })
})
