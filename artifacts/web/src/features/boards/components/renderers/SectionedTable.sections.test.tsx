/**
 * Section open state on a grouped tile (useSectionDensity): a section opens
 * the way its spec says (`defaultOpen`) and a ± click moves that one section
 * on that one tile. This file used to assert the board-wide Open / Collapsed
 * control moved every grouped tile at once; that control and its
 * SectionsContext were removed 16-Sep-2026, and what is left is the rule that
 * survives without it — the design default, and the hand toggle over it.
 */
import { render, screen, fireEvent, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { SectionedTable } from "./SectionedTable"

const ROWS = Array.from({ length: 8 }, (_, i) => ({ id: `r${i}` }))

function Tile({ testId, defaultOpen }: { testId: string; defaultOpen: boolean }) {
  return (
    <div data-testid={testId}>
      <SectionedTable
        colSpan={1}
        head={<th>SKU</th>}
        sections={[
          {
            id: `${testId}-sec`,
            title: "Group",
            defaultOpen,
            notePrefix: "note",
            unit: "rows",
            rows: ROWS,
            renderRow: (r) => (
              <tr key={r.id}>
                <td>{r.id}</td>
              </tr>
            ),
          },
        ]}
      />
    </div>
  )
}

const dataRows = (testId: string) =>
  within(screen.getByTestId(testId)).getAllByRole("row").length - 2 // thead + section header

describe("grouped tile sections", () => {
  it("opens each section the way its spec says, with no app-wide preference in the way", () => {
    render(
      <>
        <Tile testId="open" defaultOpen />
        <Tile testId="folded" defaultOpen={false} />
      </>,
    )
    expect(dataRows("open")).toBe(8)
    expect(dataRows("folded")).toBe(5)
  })

  it("a hand toggle moves that section on that tile alone", () => {
    render(
      <>
        <Tile testId="a" defaultOpen />
        <Tile testId="b" defaultOpen />
      </>,
    )
    fireEvent.click(within(screen.getByTestId("a")).getByRole("button"))
    expect(dataRows("a")).toBe(5)
    expect(dataRows("b")).toBe(8)

    fireEvent.click(within(screen.getByTestId("a")).getByRole("button"))
    expect(dataRows("a")).toBe(8)
  })
})
