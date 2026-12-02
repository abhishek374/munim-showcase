/**
 * The sort rules behind every answer table (boards, chat, pulse previews):
 * engine order is the default and is never stored; number columns sort
 * largest-first on the first click, text A→Z; the third click returns to
 * default; blanks sink in both directions; the per-person memory survives a
 * round trip and shrugs off garbage.
 */
import { beforeEach, describe, expect, it } from "vitest"
import {
  columnKind,
  isSummaryLabel,
  labelColumnOf,
  nextTableSort,
  summaryDetector,
  parseCellNumber,
  readTableSort,
  sortDirLabel,
  sortRows,
  tableSortStorageKey,
  writeTableSort,
} from "./table-sort"

const rows = [
  { Store: "Jayanagar", Sales: "₹9.5L", Change: "▲12%", Note: "" },
  { Store: "Whitefield", Sales: "₹48.02L", Change: "▼3%", Note: "x" },
  { Store: "HSR", Sales: "—", Change: "▲1.5%", Note: "y" },
  { Store: "Indiranagar", Sales: "₹1.1Cr", Change: "0%", Note: "z" },
  { Store: "Koramangala", Sales: "12,400", Change: "▼20%", Note: "w" },
]

describe("parseCellNumber", () => {
  it("reads Indian money, counts, percentages and unit suffixes", () => {
    expect(parseCellNumber("₹48.02L")).toBe(4802000)
    expect(parseCellNumber("₹1.1Cr")).toBe(11000000)
    expect(parseCellNumber("1,627")).toBe(1627)
    expect(parseCellNumber("36.8%")).toBe(36.8)
    expect(parseCellNumber("40.4 days")).toBe(40.4)
    expect(parseCellNumber(12)).toBe(12)
  })
  it("refuses structured strings and blanks", () => {
    expect(parseCellNumber("₹1.2K/sqft")).toBeNull()
    expect(parseCellNumber("Jayanagar")).toBeNull()
    expect(parseCellNumber("—")).toBeNull()
    expect(parseCellNumber(null)).toBeNull()
  })
})

describe("columnKind", () => {
  it("calls a column numeric when half its filled cells parse, text otherwise", () => {
    expect(columnKind(rows, "Sales")).toBe("number")
    expect(columnKind(rows, "Change")).toBe("number")
    expect(columnKind(rows, "Store")).toBe("text")
    expect(columnKind(rows, "Note")).toBe("text")
    expect(columnKind([], "Sales")).toBe("text")
  })
})

describe("nextTableSort — the header-click cycle", () => {
  it("number column: largest first → smallest first → default", () => {
    const first = nextTableSort(null, "Sales", "number")
    expect(first).toEqual({ column: "Sales", dir: "desc" })
    const second = nextTableSort(first, "Sales", "number")
    expect(second).toEqual({ column: "Sales", dir: "asc" })
    expect(nextTableSort(second, "Sales", "number")).toBeNull()
  })
  it("text column: A to Z → Z to A → default", () => {
    const first = nextTableSort(null, "Store", "text")
    expect(first).toEqual({ column: "Store", dir: "asc" })
    const second = nextTableSort(first, "Store", "text")
    expect(second).toEqual({ column: "Store", dir: "desc" })
    expect(nextTableSort(second, "Store", "text")).toBeNull()
  })
  it("clicking a different column starts that column's cycle fresh", () => {
    const sales = { column: "Sales", dir: "asc" as const }
    expect(nextTableSort(sales, "Store", "text")).toEqual({ column: "Store", dir: "asc" })
  })
  it("labels read like a person would say them", () => {
    expect(sortDirLabel("desc", "number")).toBe("largest first")
    expect(sortDirLabel("asc", "number")).toBe("smallest first")
    expect(sortDirLabel("asc", "text")).toBe("A to Z")
    expect(sortDirLabel("desc", "text")).toBe("Z to A")
  })
})

describe("sortRows", () => {
  const stores = (r: Record<string, unknown>[]) => r.map((x) => x.Store)

  it("returns the engine order untouched when there is no sort", () => {
    expect(sortRows(rows, null, "text")).toBe(rows)
  })
  it("sorts formatted money numerically, not alphabetically, with blanks last both ways", () => {
    expect(stores(sortRows(rows, { column: "Sales", dir: "desc" }, "number"))).toEqual([
      "Indiranagar", // ₹1.1Cr
      "Whitefield", // ₹48.02L
      "Jayanagar", // ₹9.5L
      "Koramangala", // 12,400
      "HSR", // —
    ])
    expect(stores(sortRows(rows, { column: "Sales", dir: "asc" }, "number"))).toEqual([
      "Koramangala",
      "Jayanagar",
      "Whitefield",
      "Indiranagar",
      "HSR",
    ])
  })
  it("reads ▼ as a fall when sorting a change column", () => {
    expect(stores(sortRows(rows, { column: "Change", dir: "desc" }, "number"))).toEqual([
      "Jayanagar", // ▲12
      "HSR", // ▲1.5
      "Indiranagar", // 0
      "Whitefield", // ▼3
      "Koramangala", // ▼20
    ])
  })
  it("sorts text with a locale collator and keeps blanks at the bottom", () => {
    expect(stores(sortRows(rows, { column: "Note", dir: "asc" }, "text"))).toEqual([
      "Koramangala", // w
      "Whitefield", // x
      "HSR", // y
      "Indiranagar", // z
      "Jayanagar", // blank note
    ])
    expect(stores(sortRows(rows, { column: "Note", dir: "desc" }, "text"))).toEqual([
      "Indiranagar",
      "HSR",
      "Whitefield",
      "Koramangala",
      "Jayanagar",
    ])
  })
  it("pins Total / Average summary rows to the bottom in both directions, in their own order", () => {
    const monthly = [
      { Month: "2026-08 (MTD)", Sales: "1,24,95,449" },
      { Month: "2026-07", Sales: "2,87,75,871" },
      { Month: "2026-06", Sales: "3,26,95,037" },
      { Month: "L12M Total", Sales: "34,95,70,110" },
      { Month: "L12M Monthly Average", Sales: "2,68,90,008" },
    ]
    const months = (r: Record<string, unknown>[]) => r.map((x) => x.Month)
    expect(months(sortRows(monthly, { column: "Sales", dir: "desc" }, "number"))).toEqual([
      "2026-06",
      "2026-07",
      "2026-08 (MTD)",
      "L12M Total",
      "L12M Monthly Average",
    ])
    expect(months(sortRows(monthly, { column: "Sales", dir: "asc" }, "number"))).toEqual([
      "2026-08 (MTD)",
      "2026-07",
      "2026-06",
      "L12M Total",
      "L12M Monthly Average",
    ])
  })
  it("recognises summary labels by whole word, and catch-all buckets only as the whole label", () => {
    for (const ok of ["Total", "Grand Total", "L12M Total", "Sub-total", "Daily average", "Avg / day", "Mean", "Overall", "Network", "Others", "All stores", "Everything else"]) {
      expect(isSummaryLabel(ok), ok).toBe(true)
    }
    for (const no of ["Totalgaon Road", "Jayanagar", "Restaurant Row", "Allahabad", "Network Mall", "2026-08 (MTD)", "", null, 12]) {
      expect(isSummaryLabel(no), String(no)).toBe(false)
    }
  })
  it("finds the label column even when the table leads with a rank or a date", () => {
    expect(labelColumnOf([{ "#": 1, Store: "HSR", Sales: "₹1L" }, { "#": 2, Store: "BTM", Sales: "₹2L" }])).toBe("Store")
    expect(labelColumnOf([{ Store: "HSR", Sales: "₹1L" }])).toBe("Store")
    expect(labelColumnOf([{ _image: "x", Store: "HSR" }])).toBe("Store")
    expect(labelColumnOf([])).toBeUndefined()
  })
  it("pins a total row by structure when its label says nothing, and never a peer", () => {
    const fy = [
      { Period: "Q1", Sales: "1,000" },
      { Period: "Q2", Sales: "1,500" },
      { Period: "Q3", Sales: "2,000" },
      { Period: "Q4", Sales: "2,500" },
      { Period: "FY25-26", Sales: "7,000" },
    ]
    const periods = (r: Record<string, unknown>[]) => r.map((x) => x.Period)
    expect(periods(sortRows(fy, { column: "Sales", dir: "desc" }, "number"))).toEqual(["Q4", "Q3", "Q2", "Q1", "FY25-26"])
    expect(periods(sortRows(fy, { column: "Sales", dir: "asc" }, "number"))).toEqual(["Q1", "Q2", "Q3", "Q4", "FY25-26"])
    const isSummary = summaryDetector(fy, "Sales", "number")
    expect(fy.map(isSummary)).toEqual([false, false, false, false, true])
    // Two rows only: nothing is "the sum of the rest".
    expect(summaryDetector(fy.slice(0, 2), "Sales", "number")(fy[1]!)).toBe(false)
    // A row that merely equals the mean stays a peer.
    const mean = [
      { Store: "A", Sales: "100" },
      { Store: "B", Sales: "200" },
      { Store: "C", Sales: "300" },
      { Store: "D", Sales: "200" },
    ]
    expect(summaryDetector(mean, "Sales", "number")(mean[3]!)).toBe(false)
  })
  it("is stable: ties keep engine order", () => {
    const tied = [
      { k: "a", v: 1 },
      { k: "b", v: 1 },
      { k: "c", v: 1 },
    ]
    expect(sortRows(tied, { column: "v", dir: "desc" }, "number").map((r) => r.k)).toEqual(["a", "b", "c"])
  })
})

describe("per-person memory", () => {
  beforeEach(() => window.localStorage.clear())

  it("keys on user, board and tile so nobody else's view moves", () => {
    expect(tableSortStorageKey("u1", "sales-board", "card-9")).toBe("munim-table-sort:u1:sales-board:card-9")
    expect(tableSortStorageKey("u2", "sales-board", "card-9")).not.toBe(tableSortStorageKey("u1", "sales-board", "card-9"))
  })
  it("round-trips a sort and forgets it on reset", () => {
    const key = tableSortStorageKey("u1", "b", "c")
    expect(readTableSort(key)).toBeNull()
    writeTableSort(key, { column: "Sales", dir: "desc" })
    expect(readTableSort(key)).toEqual({ column: "Sales", dir: "desc" })
    writeTableSort(key, null)
    expect(readTableSort(key)).toBeNull()
    expect(window.localStorage.getItem(key)).toBeNull()
  })
  it("treats corrupt or half-formed entries as no preference", () => {
    const key = tableSortStorageKey("u1", "b", "c")
    window.localStorage.setItem(key, "{not json")
    expect(readTableSort(key)).toBeNull()
    window.localStorage.setItem(key, JSON.stringify({ column: "Sales", dir: "sideways" }))
    expect(readTableSort(key)).toBeNull()
  })
})
