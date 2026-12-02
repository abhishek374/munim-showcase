/**
 * The chat timestamp's one rule: shortest string that still answers "when".
 * Today → time only; this year → day + month; older → year too. Invalid or
 * missing input renders nothing rather than "Invalid Date".
 */
import { describe, expect, it } from "vitest"
import { messageTimestamp } from "./message-time"

// A fixed "now" so the sameness checks are deterministic: 27 Aug 2026, 18:00 IST.
const NOW = new Date(2026, 7, 27, 18, 0, 0)

describe("messageTimestamp", () => {
  it("shows only the time for a message from today", () => {
    const stamp = messageTimestamp(new Date(2026, 7, 27, 14, 32).toISOString(), NOW)!
    expect(stamp.short).toBe("2:32 pm")
  })

  it("adds day and month within the year", () => {
    const stamp = messageTimestamp(new Date(2026, 7, 22, 9, 5).toISOString(), NOW)!
    expect(stamp.short).toBe("22 Aug, 9:05 am")
  })

  it("adds the year for older conversations", () => {
    const stamp = messageTimestamp(new Date(2025, 11, 31, 23, 59).toISOString(), NOW)!
    expect(stamp.short).toBe("31 Dec 2025, 11:59 pm")
  })

  it("always carries the full date-time for the tooltip", () => {
    const stamp = messageTimestamp(new Date(2026, 7, 27, 14, 32).toISOString(), NOW)!
    expect(stamp.full).toContain("27 Aug 2026")
    expect(stamp.full).toContain("2:32 pm")
  })

  it("returns null for missing or unparseable input", () => {
    expect(messageTimestamp(null, NOW)).toBeNull()
    expect(messageTimestamp(undefined, NOW)).toBeNull()
    expect(messageTimestamp("not-a-date", NOW)).toBeNull()
  })
})
