/**
 * Long-table rule (founder, 3-Oct-2026): a board table with more than 20 data
 * rows pages 10 at a time, after its header sort, with summary rows on every
 * page. Asserted on the shared DataTable, since every board table goes through
 * it (or one of the grouped renderers that reuse the same pager).
 */
import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { DataTable, Td, Th, Tr } from "./BoardChrome"
import { TileSortScope } from "./table-sort-grammar"
import { pageButtons, pageGroup } from "./TablePager"

const scope = { userId: null, tileRef: "test:long-table" }

function table(n: number, opts?: { total?: boolean; drillAfter?: number }) {
  return (
    <TileSortScope value={scope}>
      <DataTable>
        <thead>
          <tr>
            <Th>Category</Th>
            <Th align="right">Sales</Th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: n }, (_, i) => [
            <Tr key={`r${i}`}>
              <Td>{`Cat ${String(i + 1).padStart(3, "0")}`}</Td>
              <Td align="right">{`₹${(1000 - i).toString()}`}</Td>
            </Tr>,
            opts?.drillAfter === i ? (
              <tr key={`d${i}`}>
                <td colSpan={2}>drill for {i + 1}</td>
              </tr>
            ) : null,
          ])}
          {opts?.total && (
            <Tr emphasis>
              <Td emphasis>All categories</Td>
              <Td align="right">₹99k</Td>
            </Tr>
          )}
        </tbody>
      </DataTable>
    </TileSortScope>
  )
}

const labels = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).queryAllByRole("cell")[0]?.textContent ?? "")

describe("pageButtons", () => {
  it("lists every page up to seven, then first / last / around the current one", () => {
    expect(pageButtons(0, 3)).toEqual([0, 1, 2])
    expect(pageButtons(0, 18)).toEqual([0, 1, 2, 3, null, 17])
    expect(pageButtons(9, 18)).toEqual([0, null, 8, 9, 10, null, 17])
    expect(pageButtons(17, 18)).toEqual([0, null, 14, 15, 16, 17])
  })
})

describe("DataTable long-table rule", () => {
  it("leaves 20 rows alone", () => {
    render(table(20, { total: true }))
    expect(labels()).toHaveLength(21)
    expect(screen.queryByTestId("table-pager")).toBeNull()
  })

  it("pages 25 rows: the top 10, the summary row on every page, numbered controls", () => {
    render(table(25, { total: true }))
    expect(labels()).toEqual([...Array.from({ length: 10 }, (_, i) => `Cat ${String(i + 1).padStart(3, "0")}`), "All categories"])
    const pager = screen.getByTestId("table-pager")
    expect(within(pager).getByText("1–10 of 25 rows")).toBeTruthy()
    fireEvent.click(within(pager).getByRole("button", { name: "Page 3" }))
    expect(labels()).toEqual(["Cat 021", "Cat 022", "Cat 023", "Cat 024", "Cat 025", "All categories"])
  })

  it("keeps an open drill row with its row", () => {
    render(table(25, { drillAfter: 11 }))
    fireEvent.click(within(screen.getByTestId("table-pager")).getByRole("button", { name: "Page 2" }))
    expect(labels()).toContain("drill for 12")
    expect(labels()).toHaveLength(11)
  })

  it("does not page outside a tile (the Metrics page lists everything)", () => {
    render(
      <DataTable>
        <thead>
          <tr>
            <Th>A</Th>
            <Th>B</Th>
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: 30 }, (_, i) => (
            <Tr key={i}>
              <Td>{`r${i}`}</Td>
              <Td>{i}</Td>
            </Tr>
          ))}
        </tbody>
      </DataTable>,
    )
    expect(screen.queryByTestId("table-pager")).toBeNull()
    expect(labels()).toHaveLength(30)
  })
})

describe("pageGroup (sections, dimensions)", () => {
  it("pages the rows before the summary and keeps the summary rows", () => {
    const items = [...Array.from({ length: 23 }, (_, i) => i), 100]
    expect(pageGroup(items, 23, 2)).toEqual({ items: [20, 21, 22, 100], pageIdx: 2, pages: 3, total: 23, summaryAt: 3 })
    expect(pageGroup(items.slice(0, 20), -1, 0)).toBeNull()
  })
})
