/**
 * @-mentions: the @token detection, matching, and replacement that put a
 * skill's PROMPT into the composer. The transparency rule lives here — the
 * mention inserts text, it never sends.
 */
import { describe, expect, it } from "vitest"
import { applyMention, atTokenOf, matchSkills } from "./skill-mentions"
import type { UserSkill } from "./skills-api"

const skills: UserSkill[] = [
  { id: "1", name: "test", prompt: "Show net sales by store for the last 7 days as a chart.", scope: "user", own: true },
  { id: "2", name: "Weekly funnel", prompt: "Show the funnel weekly.", scope: "user", own: true },
  { id: "3", name: "Store scorecard", prompt: "Scorecard all stores.", scope: "global", own: false },
]

describe("atTokenOf", () => {
  it("detects a trailing @token at start or after a space", () => {
    expect(atTokenOf("@")).toBe("")
    expect(atTokenOf("@tes")).toBe("tes")
    expect(atTokenOf("run @wee")).toBe("wee")
  })
  it("ignores emails and mid-word @", () => {
    expect(atTokenOf("mail me at a@b.com")).toBeNull()
    expect(atTokenOf("a@b")).toBeNull()
    expect(atTokenOf("no token here")).toBeNull()
  })
})

describe("matchSkills", () => {
  it("prefix matches beat substring matches, case-insensitively", () => {
    const m = matchSkills(skills, "s")
    expect(m[0]!.name).toBe("Store scorecard")
    expect(m.map((x) => x.name)).toContain("test")
  })
  it("empty token lists everything (capped)", () => {
    expect(matchSkills(skills, "")).toHaveLength(3)
  })
})

describe("applyMention", () => {
  it("replaces the trailing @token with the skill's prompt", () => {
    expect(applyMention("@tes", skills[0]!)).toBe("Show net sales by store for the last 7 days as a chart.")
    expect(applyMention("please run @tes", skills[0]!)).toBe(
      "please run Show net sales by store for the last 7 days as a chart.",
    )
  })
})
