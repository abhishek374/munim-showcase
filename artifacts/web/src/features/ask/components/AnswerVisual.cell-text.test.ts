/** 24-Nov-2026: an answer card showed ₹3,95,326.67 next to cards reading ₹1.3k. */
import { describe, expect, it } from "vitest"
import { cellText } from "./AnswerVisual"

describe("answer table rupee cells", () => {
  it.each([
    ["₹3,95,326.67", "₹4.0L"],
    ["₹60,401.70", "₹60.4k"],
    ["₹13,898.01", "₹13.9k"],
    ["₹450", "₹450"],
    ["₹1,20,00,000", "₹1.20Cr"],
    ["-₹71,000", "−₹71.0k"],
  ])("%s reads %s", (raw, shown) => {
    expect(cellText(raw)).toBe(shown)
  })

  it.each(["₹3.95L", "₹64.9K", "+3.6%", "DIY kit", "204"])("leaves %s as written", (v) => {
    expect(cellText(v)).toBe(v)
  })
})
