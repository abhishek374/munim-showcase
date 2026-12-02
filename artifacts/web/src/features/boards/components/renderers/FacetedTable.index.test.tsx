/**
 * The attributes tile without reliable stock (PilotStore, 4-Oct-2026): the index
 * is sales share ÷ stock-value share, so with no stock it is blank on every
 * row. The column is not drawn — hidden, never a column of dashes — and the
 * shares around it still are.
 */
import { render, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { FacetedTable } from "./FacetedTable"

const DIM = {
  code: "__category__",
  label: "Category",
  nValues: 1,
  unitsTot: 6051,
  salesTot: 1486341,
  rows: [
    {
      value: "DIY kit", unitsYest: 236, shareYest: 77.12, share7: 75.75, share15: 77.68, share30: 73.87,
      units30: 4470, sales30: 948518, index: null, topSkus: [],
    },
  ],
}

const HEAD = (withIndex: boolean) => (
  <>
    <th>Value</th>
    <th>Units · yest</th>
    <th>Share · yest</th>
    <th>7d</th>
    <th>15d</th>
    <th>30d</th>
    <th>Units · 30d</th>
    <th>Sales · 30d</th>
    {withIndex && <th>Index</th>}
  </>
)

describe("FacetedTable index column", () => {
  it("draws no Index column without stock, and keeps the shares", () => {
    render(<FacetedTable mode="count" dims={[DIM] as never} head={HEAD(false)} showIndex={false} />)
    const row = screen.getByText("DIY kit").closest("tr")!
    const cells = within(row).getAllByRole("cell")
    expect(cells).toHaveLength(8)
    expect(cells.map((c) => c.textContent)).not.toContain("—")
    expect(within(row).getByText("73.9%")).toBeTruthy()
  })

  it("keeps the Index column by default (legacy)", () => {
    render(<FacetedTable mode="count" dims={[DIM] as never} head={HEAD(true)} />)
    const row = screen.getByText("DIY kit").closest("tr")!
    expect(within(row).getAllByRole("cell")).toHaveLength(9)
  })
})
