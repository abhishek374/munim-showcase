import { describe, expect, it } from "vitest"
import { ageTag, buildBrief, doneEntries, verdictLine } from "./brief"
import type { ActionInsight, ActionSeverity, BoardActionItem } from "./types"

const NOW = Date.parse("2026-11-20T12:00:00Z")
const DAY = 24 * 3600 * 1000

function insight(over: Partial<ActionInsight> = {}): ActionInsight {
  return { source: "declarative-scan", status: "ongoing", verdict: null, investigated: false, explainable: false, investigatedAt: null, ledgerKey: "k", sharedWith: [], relatedTo: [], reinvestigable: false, reviewVerdict: null, ...over }
}

function item(title: string, severity: ActionSeverity, ins?: Partial<ActionInsight>): BoardActionItem {
  return { id: title, boardSlug: "b", boardTitle: "B", sourceTileKey: "b:t", severity, impactRupees: 1, title, body: "", action: "", ...(ins ? { insight: insight(ins) } : {}) }
}

describe("buildBrief", () => {
  it("puts items in sections by band and leaves out done ones", () => {
    const b = buildBrief([item("a", "act_today"), item("l", "needs_look"), item("p", "worth_knowing"), item("d", "needs_look", { status: "resolved" })], null)
    expect(b.act_today.map((r) => r.item.title)).toEqual(["a"])
    expect(b.needs_look.map((r) => r.item.title)).toEqual(["l"])
    expect(b.plan_ahead.map((r) => r.item.title)).toEqual(["p"])
  })

  it("keeps only the summary's fine points, and never a board with no figures", () => {
    const b = buildBrief([], {
      points: [
        { about: "Sales Live Tracking", severity: "fine", text: "Sales today ₹93.9k", items: [] },
        { about: "Web Flow", severity: "fine", text: "Web Flow has no server-side figures available yet.", items: [] },
        { about: "WIP board", severity: "fine", text: "Nothing to read.", items: [] },
        { about: "Product Catalogue", severity: "worth_knowing", text: "Secret Santa is 32 days away", items: [] },
      ],
    }, new Set(["WIP board"]))
    expect(b.onTrack).toEqual([{ about: "Sales Live Tracking", text: "Sales today ₹93.9k" }])
  })
})

describe("verdictLine", () => {
  const rows = (n: number) => buildBrief(Array.from({ length: n }, (_, i) => item(String(i), "needs_look")), null).needs_look
  it("says nothing is urgent when nothing is act-today", () => {
    expect(verdictLine({ act_today: [], needs_look: rows(2), plan_ahead: [] })).toBe("Nothing is urgent today. 2 items need a look this week.")
    expect(verdictLine({ act_today: [], needs_look: [], plan_ahead: [] })).toBe("Nothing is urgent today. Every board is within its normal range.")
  })
  it("leads with the act-today count", () => {
    expect(verdictLine({ act_today: rows(1), needs_look: [], plan_ahead: [] })).toBe("1 thing needs you today.")
  })
})

describe("ageTag", () => {
  it("is New on its first day and Open N days after", () => {
    expect(ageTag(item("x", "needs_look", { firstSeenAt: new Date(NOW - 0.5 * DAY).toISOString() }), NOW)?.label).toBe("New")
    expect(ageTag(item("x", "needs_look", { firstSeenAt: new Date(NOW - 8.2 * DAY).toISOString() }), NOW)?.label).toBe("Open 8 days")
  })
  it("says Back again when a done item reopened", () => {
    const tag = ageTag(item("x", "needs_look", { firstSeenAt: "2026-11-10T00:00:00Z", resolvedAt: "2026-11-14T06:00:00Z", status: "ongoing" }), NOW)
    expect(tag).toEqual({ label: "Back again · done 14 Nov", tone: "back" })
  })
  it("is nothing for an item the ledger has not seen", () => {
    expect(ageTag(item("x", "needs_look"), NOW)).toBeNull()
  })
})

describe("doneEntries", () => {
  const ref = { boardSlug: "b", itemId: "i", title: "Batman set slowing" }
  it("reads recovered, still off and plain done", () => {
    const out = doneEntries([
      { ledgerKey: "1", status: "recovered", title: null, itemRefs: [ref], resolvedAt: "2026-11-14T06:00:00Z" },
      { ledgerKey: "2", status: "resolved", title: null, itemRefs: [ref], resolvedAt: "2026-11-17T06:00:00Z", lastSeenAt: "2026-11-19T06:00:00Z" },
      { ledgerKey: "3", status: "resolved", title: "Own title", itemRefs: [ref], resolvedAt: "2026-11-19T06:00:00Z", lastSeenAt: "2026-11-18T06:00:00Z" },
    ])
    expect(out.map((e) => e.outcome)).toEqual(["recovered", "still_off", "done"])
    expect(out[0]!.doneOn).toBe("14 Nov")
    expect(out[2]!.title).toBe("Own title")
  })
})
