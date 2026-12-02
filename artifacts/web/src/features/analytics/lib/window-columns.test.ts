import { describe, expect, it } from "vitest"
import { priorWindowHeader, windowGroups, windowsWithData } from "./window-columns"

const WINS = [
  { key: "today", grp: "Single day", from: "2026-10-02", to: "2026-10-02" },
  { key: "yday", grp: "Single day", from: "2026-10-01", to: "2026-10-01" },
  { key: "l7", grp: "Average per day", from: "2026-09-25", to: "2026-10-01" },
  { key: "julT", grp: "Total", from: "2026-09-01", to: "2026-09-30" },
]

describe("window columns", () => {
  it("drops Today when the data stops at its latest day (a brand synced through yesterday)", () => {
    const rows = [{ date: "2026-10-01" }, { date: "2026-09-15" }]
    const wins = windowsWithData(WINS, rows)
    expect(wins.map((w) => w.key)).toEqual(["yday", "l7", "julT"])
    expect(windowGroups(wins)).toEqual([
      { label: "Single day", span: 1 },
      { label: "Average per day", span: 1 },
      { label: "Total", span: 1 },
    ])
  })

  it("keeps Today when a row reaches it (legacy part day)", () => {
    const wins = windowsWithData(WINS, [{ date: "2026-10-02" }, { date: "2026-10-01" }, { date: "2026-09-10" }])
    expect(wins.map((w) => w.key)).toEqual(["today", "yday", "l7", "julT"])
    expect(windowGroups(wins)[0]).toEqual({ label: "Single day", span: 2 })
  })
})

describe("the Before column of Best and worst products", () => {
  it("names the window the lists are ranked against", () => {
    expect(priorWindowHeader(30, { from: "2026-08-03", to: "2026-09-01" })).toEqual({ label: "Prior 30 days", note: "3 Aug – 1 Sept" })
    expect(priorWindowHeader(1, { from: "2026-09-30", to: "2026-09-30" })).toEqual({ label: "Day before", note: "30 Sept" })
  })
})
