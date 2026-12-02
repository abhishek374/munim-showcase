import { describe, expect, it } from "vitest"
import { diffCardAnswers } from "./card-diff"

const current = {
  tableData: [
    { Metric: "Stock value", Value: "₹1.2 Cr", Delta: "+3%" },
    { Metric: "GMROI", Value: "8.33x", Delta: "-1%" },
    { Metric: "Stock turns", Value: "4.1", Delta: "0%" },
    { Metric: "Days of cover", Value: "58", Delta: "-2d" },
  ],
}

describe("diffCardAnswers", () => {
  it("keys rows by the first column and tags removed / added rows", () => {
    const proposed = {
      tableData: [
        { Metric: "Stock value", Value: "₹1.2 Cr", Delta: "+3%" },
        { Metric: "Days of cover", Value: "58", Delta: "-2d" },
        { Metric: "Days of cover vs band", Value: "55–65d", Delta: "" },
      ],
    }
    const d = diffCardAnswers(current, proposed)
    expect(d.before).toBe(4)
    expect(d.after).toBe(3)
    expect(d.removedRows).toEqual(["GMROI", "Stock turns"])
    expect(d.addedRows).toEqual(["Days of cover vs band"])
    expect(d.rows.map((r) => r.status)).toEqual(["kept", "removed", "removed", "kept", "added"])
    expect(d.structural).toBe(true)
  })

  it("detects dropped and added columns", () => {
    const proposed = { tableData: current.tableData.map(({ Metric, Value }) => ({ Metric, Value, Target: "—" })) }
    const d = diffCardAnswers(current, proposed)
    expect(d.removedColumns).toEqual(["Delta"])
    expect(d.addedColumns).toEqual(["Target"])
    expect(d.columns).toEqual(["Metric", "Value", "Delta", "Target"])
    expect(d.removedRows).toEqual([])
    expect(d.structural).toBe(true)
  })

  it("a value-only change is not structural", () => {
    const proposed = { tableData: current.tableData.map((r) => ({ ...r, Delta: "+0%" })) }
    const d = diffCardAnswers(current, proposed)
    expect(d.structural).toBe(false)
    expect(d.rows.every((r) => r.status === "kept")).toBe(true)
  })

  it("tolerates prose answers with no table", () => {
    const d = diffCardAnswers({ answer: "Sales rose." }, { answer: "Sales rose 4%." })
    expect(d.rows).toEqual([])
    expect(d.structural).toBe(false)
    expect(d.confident).toBe(false)
  })

  it("is confident only when both sides are tables and a row key matched", () => {
    expect(diffCardAnswers(current, { tableData: [{ Metric: "Stock value", Value: "1" }] }).confident).toBe(true)
    // A recomputed card keyed on a different column shares no row keys.
    expect(diffCardAnswers(current, { tableData: [{ Store: "Koramangala", Sales: 1 }] }).confident).toBe(false)
    expect(diffCardAnswers({ answer: "prose" }, { tableData: [{ Metric: "x", Value: 1 }] }).confident).toBe(false)
  })
})
