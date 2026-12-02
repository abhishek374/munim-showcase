/**
 * Header sort on the board grammar (BOARD-DESIGN-GUIDELINES §16): a
 * spec-authored tile gets it with no work because the grammar reads cell text
 * out of the tile's own <tr> elements. The rules are asserted on the shared
 * components, since the boards sit behind a login this suite cannot pass.
 */
import { fireEvent, render, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import { DataTable, MetricCell, Td, Th, Tr } from "./BoardChrome"
import { SectionedTable } from "./renderers/SectionedTable"
import { SkuCell } from "./TableGrammar"
import { TileSortScope, cellSortValue, leafTexts, markPlainRow, planFlatTable, rowLeaves } from "./table-sort-grammar"

const STORES = [
  { store: "Jayanagar", sales: 950000, change: "+3.2%" },
  { store: "Whitefield", sales: 4802000, change: "−1.0%" },
  { store: "HSR", sales: 11000000, change: "+12.5%" },
  { store: "Indiranagar", sales: 12400, change: "▼20%" },
]
const inr = (n: number) => (n >= 1e7 ? `₹${(n / 1e7).toFixed(2)}Cr` : n >= 1e5 ? `₹${(n / 1e5).toFixed(1)}L` : `₹${(n / 1e3).toFixed(1)}k`)

function storeRow(r: (typeof STORES)[number], extra?: { total?: boolean }) {
  return (
    <Tr key={r.store}>
      <Td>{extra?.total ? "All stores" : r.store}</Td>
      <Td align="right">
        <MetricCell main={inr(r.sales)} sub="vs baseline" />
      </Td>
      <Td align="right">{r.change}</Td>
    </Tr>
  )
}

function firstCells(table: HTMLElement): string[] {
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .filter((r) => !r.hasAttribute("data-summary-divider") && r.closest("tfoot") === null)
    .map((r) => within(r).getAllByRole("cell")[0]!.textContent ?? "")
}

describe("reading cells out of elements", () => {
  it("collects the visible text runs, preferring a MetricCell's main and a SkuCell's name", () => {
    expect(leafTexts(<MetricCell main="₹18.6L" sub="▲3% vs baseline" />)).toEqual(["₹18.6L", "▲3% vs baseline"])
    expect(leafTexts(<SkuCell name="Belly Pot Candle" subtitle="SKU 4411" />)).toEqual(["Belly Pot Candle", "SKU 4411"])
    expect(leafTexts(<span>2026-08{true && <em>MTD</em>}</span>)).toEqual(["2026-08", "MTD"])
    // Lone punctuation (an outline toggle's "+") is not text.
    expect(leafTexts(<><button>+</button>Candles</>)).toEqual(["Candles"])
  })
  it("sorts a number column on the first run that reads as a number, not the sub-line", () => {
    expect(cellSortValue(["₹18.6L", "▲3% vs baseline"], "number")).toBe(1860000)
    expect(cellSortValue(["—"], "number")).toBeNull()
    expect(cellSortValue(["Belly Pot", "SKU 4411"], "text")).toBe("Belly Pot SKU 4411")
  })
  it("reads a plain <tr>, a <Tr>, and a marked hook-free row component — nothing else", () => {
    const Row = markPlainRow(({ r }: { r: (typeof STORES)[number] }) => storeRow(r))
    const raw = (
      <tr>
        <td>HSR</td>
        <td>₹1.1Cr</td>
        <td>+12.5%</td>
      </tr>
    )
    expect(rowLeaves(raw, 3, [Tr])?.map((c) => c[0])).toEqual(["HSR", "₹1.1Cr", "+12.5%"])
    expect(rowLeaves(storeRow(STORES[0]!), 3, [Tr])?.map((c) => c[0])).toEqual(["Jayanagar", "₹9.5L", "+3.2%"])
    expect(rowLeaves(<Row r={STORES[2]!} />, 3, [Tr])?.map((c) => c[0])).toEqual(["HSR", "₹1.10Cr", "+12.5%"])
    const Unmarked = ({ r }: { r: (typeof STORES)[number] }) => storeRow(r)
    expect(rowLeaves(<Unmarked r={STORES[2]!} />, 3, [Tr])).toBeNull()
    // Wrong cell count or a colSpan cell: not a data row.
    expect(rowLeaves(storeRow(STORES[0]!), 4, [Tr])).toBeNull()
    expect(
      rowLeaves(
        <tr>
          <td colSpan={3}>Section</td>
        </tr>,
        3,
        [Tr],
      ),
    ).toBeNull()
  })
  it("plans a flat table, opening a body Fragment, and refuses one with drill rows", () => {
    const head = (
      <thead>
        <tr>
          <Th>Store</Th>
          <Th align="right">Sales</Th>
          <Th align="right">Change</Th>
        </tr>
      </thead>
    )
    const flat = planFlatTable(head, <tbody>{STORES.map((r) => storeRow(r))}</tbody>, [Tr])
    expect(flat?.labels).toEqual(["Store", "Sales", "Change"])
    expect(flat?.kinds).toEqual(["text", "number", "number"])
    const fragmentBody = planFlatTable(head, <tbody><>{STORES.map((r) => storeRow(r))}</></tbody>, [Tr])
    expect(fragmentBody?.rows.length).toBe(4)
    const withDrill = planFlatTable(
      head,
      <tbody>
        {STORES.map((r) => (
          <>
            {storeRow(r)}
            <tr>
              <td colSpan={3}>drill</td>
            </tr>
          </>
        ))}
      </tbody>,
      [Tr],
    )
    expect(withDrill).toBeNull()
  })
})

describe("DataTable — a flat spec-tile table sorts by header", () => {
  beforeEach(() => window.localStorage.clear())

  function Tile({ scope }: { scope?: string }) {
    const table = (
      <DataTable>
        <thead>
          <tr>
            <Th>Store</Th>
            <Th align="right">Sales</Th>
            <Th align="right">Change</Th>
          </tr>
        </thead>
        <tbody>
          {STORES.map((r) => storeRow(r))}
          {storeRow({ store: "", sales: STORES.reduce((a, r) => a + r.sales, 0), change: "" }, { total: true })}
        </tbody>
      </DataTable>
    )
    return scope ? <TileSortScope value={{ userId: "u1", tileRef: scope }}>{table}</TileSortScope> : table
  }

  it("starts in engine order, sorts a formatted money column largest-first, cycles back", () => {
    render(<Tile />)
    const table = screen.getByRole("table")
    expect(firstCells(table)).toEqual(["Jayanagar", "Whitefield", "HSR", "Indiranagar", "All stores"])
    const sales = screen.getByRole("button", { name: "Sort by Sales" })
    fireEvent.click(sales)
    expect(firstCells(table)).toEqual(["HSR", "Whitefield", "Jayanagar", "Indiranagar", "All stores"])
    expect(screen.getByTestId("table-sort-note").textContent).toContain("Sorted by Sales, largest first")
    expect(screen.getByRole("columnheader", { name: /Sales/ })).toHaveAttribute("aria-sort", "descending")
    fireEvent.click(sales)
    expect(firstCells(table)).toEqual(["Indiranagar", "Jayanagar", "Whitefield", "HSR", "All stores"])
    fireEvent.click(sales)
    expect(firstCells(table)).toEqual(["Jayanagar", "Whitefield", "HSR", "Indiranagar", "All stores"])
    expect(screen.queryByTestId("table-sort-note")).toBeNull()
  })

  it("pins the All-stores total under a divider and reads ▼ / unicode minus as falls", () => {
    render(<Tile />)
    const table = screen.getByRole("table")
    fireEvent.click(screen.getByRole("button", { name: "Sort by Change" }))
    expect(firstCells(table)).toEqual(["HSR", "Jayanagar", "Whitefield", "Indiranagar", "All stores"])
    // The divider row is aria-hidden (decoration), so query it directly.
    const divider = table.querySelector("tr[data-summary-divider]")
    expect(divider).not.toBeNull()
    const next = divider!.nextElementSibling as HTMLElement
    expect(within(next).getAllByRole("cell")[0]!.textContent).toBe("All stores")
  })

  it("remembers per person per tile inside a TileCard scope, and resets", () => {
    const { unmount } = render(<Tile scope="inventory-aging:stockouts" />)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    const keys = Object.keys(window.localStorage).filter((k) => k.startsWith("munim-table-sort:u1:inventory-aging:stockouts:"))
    expect(keys).toHaveLength(1)
    unmount()
    render(<Tile scope="inventory-aging:stockouts" />)
    expect(firstCells(screen.getByRole("table"))).toEqual(["HSR", "Whitefield", "Jayanagar", "Indiranagar", "All stores"])
    fireEvent.click(screen.getByTestId("reset-sort"))
    expect(firstCells(screen.getByRole("table"))).toEqual(["Jayanagar", "Whitefield", "HSR", "Indiranagar", "All stores"])
    expect(window.localStorage.getItem(keys[0]!)).toBeNull()
  })

  it("does not remember outside a tile, and sortable={false} leaves the header plain", () => {
    render(<Tile />)
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    expect(window.localStorage.length).toBe(0)
    render(
      <DataTable sortable={false}>
        <thead>
          <tr>
            <Th>Metric</Th>
            <Th>Aug</Th>
          </tr>
        </thead>
        <tbody>
          <Tr>
            <Td>Turns</Td>
            <Td>3.1</Td>
          </Tr>
          <Tr>
            <Td>GMROI</Td>
            <Td>2.0</Td>
          </Tr>
        </tbody>
      </DataTable>,
    )
    expect(screen.queryByRole("button", { name: "Sort by Aug" })).toBeNull()
  })
})

describe("SectionedTable — sorts inside each section", () => {
  beforeEach(() => window.localStorage.clear())

  it("keeps section headers in place, orders rows within each, and the fold shows the top N by the sort", () => {
    const a = STORES.slice(0, 3)
    const b = [STORES[3]!, { store: "BTM", sales: 200000, change: "+1%" }, { store: "Koramangala", sales: 700000, change: "+2%" }]
    render(
      <SectionedTable
        colSpan={3}
        head={
          <>
            <Th>Store</Th>
            <Th align="right">Sales</Th>
            <Th align="right">Change</Th>
          </>
        }
        sections={[
          { id: "a", title: "South", defaultOpen: true, notePrefix: "n", unit: "stores", rows: a, renderRow: (r) => storeRow(r) },
          { id: "b", title: "East", defaultOpen: false, topN: 2, notePrefix: "n", unit: "stores", rows: b, renderRow: (r) => storeRow(r) },
        ]}
      />,
    )
    const table = screen.getByRole("table")
    const labels = () =>
      within(table)
        .getAllByRole("row")
        .slice(1)
        .filter((r) => r.closest("tfoot") === null && !r.hasAttribute("data-summary-divider"))
        // A section header cell reads "−South n · showing…": drop the outline
        // glyph and the fold note, keep the title.
        .map((r) => (within(r).getAllByRole("cell")[0]!.textContent ?? "").replace(/^[+−]\s*/, "").replace(/n · .*$/, "").trim())
    // Engine order; the closed East section folds to its top 2.
    expect(labels()).toEqual(["South", "Jayanagar", "Whitefield", "HSR", "East", "Indiranagar", "BTM"])
    fireEvent.click(screen.getByRole("button", { name: "Sort by Sales" }))
    // Sorted within each section; East's fold now shows its two biggest.
    expect(labels()).toEqual(["South", "HSR", "Whitefield", "Jayanagar", "East", "Koramangala", "BTM"])
    expect(screen.getByTestId("table-sort-note").textContent).toContain("Sorted by Sales, largest first")
  })
})
