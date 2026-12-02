/**
 * Decision 3's vocabulary: exact view toggles are short-circuited before Ask;
 * anything with more in it goes to Ask (the agent's propose_card).
 */
import { describe, expect, it } from "vitest"
import { presentationShortcut, shortcutReply } from "./presentation-shortcut"

describe("presentationShortcut", () => {
  it.each([
    ["table", { vizType: "table" }],
    ["As a table", { vizType: "table" }],
    ["show it as a table.", { vizType: "table" }],
    ["switch to table", { vizType: "table" }],
    ["Make it a chart", { vizType: "chart" }],
    ["turn this into a chart", { vizType: "chart" }],
    ["Make it a bar chart", { vizType: "chart", chartType: "bar" }],
    ["make it a bar chart instead.", { vizType: "chart", chartType: "bar" }],
    ["as a line chart", { vizType: "chart", chartType: "line" }],
    ["make it a KPI", { vizType: "kpi" }],
    ["  show   the tile as a table  ", { vizType: "table" }],
    // ask-chart-types (15-Sep): the other three shapes.
    ["stacked bar", { vizType: "chart", chartType: "stacked_bar" }],
    ["make it a stacked bar chart", { vizType: "chart", chartType: "stacked_bar" }],
    ["horizontal bar", { vizType: "chart", chartType: "hbar" }],
    ["turn this into a horizontal bar chart", { vizType: "chart", chartType: "hbar" }],
    ["area chart", { vizType: "chart", chartType: "stacked_area" }],
    ["as a stacked area", { vizType: "chart", chartType: "stacked_area" }],
  ])("%s → a toggle", (msg, expected) => {
    expect(presentationShortcut(msg)).toMatchObject(expected)
  })

  it.each([
    "make it a bar chart of weekly sales",
    "show sales as a chart",
    "a table of the top 5 stores",
    "make it weekly",
    "swap the baseline to last month",
    "remove the stock tile",
    "why did sales drop?",
    "chart the last 14 days",
  ])("%s → Ask", (msg) => {
    expect(presentationShortcut(msg)).toBeNull()
  })

  it("keeps the phrase for the server log and replies with how to undo", () => {
    const s = presentationShortcut("Make it a bar chart")!
    expect(s.phrase).toBe("Make it a bar chart")
    expect(shortcutReply(s, "Funnel")).toMatch(/Switched “Funnel” to a bar chart .* “undo that”/)
  })

  it("names the new shapes in the reply too, with correct grammar", () => {
    expect(shortcutReply(presentationShortcut("stacked bar")!, "Funnel")).toContain("a stacked bar chart")
    expect(shortcutReply(presentationShortcut("horizontal bar")!, "Funnel")).toContain("a horizontal bar chart")
    expect(shortcutReply(presentationShortcut("area chart")!, "Funnel")).toContain("an area chart")
  })
})
