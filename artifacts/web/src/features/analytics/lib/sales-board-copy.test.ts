import { describe, expect, it } from "vitest"
import { categoriesCopy, productsCopy } from "./sales-board-copy"

const LEGACY = { margin: true, channelSwitch: true, drops: true }
const ONLINE_NO_COSTS = { margin: false, channelSwitch: false, drops: false }

describe("Sales board copy", () => {
  it("reads exactly as before when everything is available (legacy)", () => {
    expect(categoriesCopy(LEGACY)).toEqual({
      subtitle:
        "Biggest first, over the same windows as every other card. Pick the metrics and the channel — margin varies a lot between categories, so a mix shift moves the blended margin on its own.",
      action:
        "Watch share, not just sales: a category that loses share two weeks running needs its drop calendar checked before its pricing.",
    })
    expect(productsCopy(LEGACY)).toEqual({
      subtitle:
        "Lists over one set of columns. The window they are ranked on is a switch, not a fixed choice — yesterday for a reaction, 30 days for a decision. Pick the metrics and the channel too.",
      action:
        "A faller with healthy margin is usually availability. A faller with collapsing margin is already being marked down — check which before you reorder.",
    })
  })

  it("never mentions margin, a channel switch or drops the brand cannot see", () => {
    const all = [categoriesCopy(ONLINE_NO_COSTS), productsCopy(ONLINE_NO_COSTS)].flatMap((c) => [c.subtitle, c.action]).join(" ")
    expect(all).not.toMatch(/margin/i)
    expect(all).not.toMatch(/channel/i)
    expect(all).not.toMatch(/drop calendar/i)
  })
})
