import { describe, expect, it } from "vitest"
import { DOOR_URL } from "./config"

describe("the demo's check-up door", () => {
  it("opens the website's request form, never WhatsApp or a phone number", () => {
    const url = new URL(DOOR_URL)
    expect(url.hash).toBe("#request")
    expect(url.host).not.toBe("wa.me")
    expect(DOOR_URL).not.toContain("88001")
  })
})
