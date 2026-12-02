import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SnapshotFreshness } from "./SnapshotFreshness"

vi.mock("../api-v3", () => ({
  useV3SnapshotStatus: () => ({
    data: {
      board: "sales-deep-dive",
      currentDataVersion: "2026-08-26",
      currentBusinessDate: "2026-08-26",
      lastRefreshedAt: "2026-08-26T08:30:00.000Z",
      endpoints: [],
      summary: {
        total: 1,
        current: 1,
        stale: 0,
        missing: 0,
        computing: 0,
      },
    },
  }),
  useRefreshV3Snapshots: () => ({
    isPending: false,
    isError: false,
    mutate: () => undefined,
  }),
}))

describe("SnapshotFreshness", () => {
  // One line, one fact (16-Sep-2026): the freshness block answers "how old is
  // this?" and nothing else. Cache state, the data date, the next tick and the
  // build progress live in the tooltip now, so this asserts what a reader sees.
  it("says when the data was last updated, and nothing else", () => {
    render(<SnapshotFreshness board="sales-deep-dive" />)

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("Latest data updated on")
    expect(status).not.toHaveTextContent("Showing cached data")
    expect(status).not.toHaveTextContent("Next refresh")
    expect(screen.queryByText(/Last refreshed/)).toBeNull()
    expect(screen.getByRole("button", { name: "Force refresh" })).toBeEnabled()
  })
})