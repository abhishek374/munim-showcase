/**
 * "Why net sales moved" on a Shopify brand (20-Nov-2026): web-flow/rca serves the
 * three-driver identity (sessions × orders ÷ sessions × AOV) with `funnel: null`.
 * The payload below is the data service's real response for PilotStore's brand
 * folder (sessions and orders through 8 Oct 2026), so the figures are PilotStore's.
 */
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const RCA = {
  "yesterday": {
    "identity": {
      "totalActual": 71088.44999999998,
      "totalBaseline": 57271.75142857138,
      "gap": 13816.698571428606,
      "rows": [
        {
          "term": "sessions",
          "actual": 6618.0,
          "baseline": 7012.678571428572,
          "contributionInr": -3703.327277033292
        },
        {
          "term": "website_conversion_rate",
          "actual": 0.023874282260501662,
          "baseline": 0.018604058974816023,
          "contributionInr": 15945.914935751549
        },
        {
          "term": "online_aov",
          "actual": 449.9268987341771,
          "baseline": 438.9841335888307,
          "contributionInr": 1574.1109127103362
        }
      ],
      "window": {
        "start": "2026-10-08",
        "end": "2026-10-08",
        "baselineStart": "2026-09-10",
        "baselineEnd": "2026-10-07",
        "baselineDays": 28
      },
      "source": "shopify_sessions"
    },
    "funnel": null
  },
  "last7": {
    "identity": {
      "totalActual": 513489.3699999994,
      "totalBaseline": 345498.6824999996,
      "gap": 167990.68749999983,
      "rows": [
        {
          "term": "sessions",
          "actual": 49637.0,
          "baseline": 46226.75,
          "contributionInr": 30176.679267984848
        },
        {
          "term": "website_conversion_rate",
          "actual": 0.023309224973306203,
          "baseline": 0.01665161405463287,
          "contributionInr": 142596.05665238213
        },
        {
          "term": "online_aov",
          "actual": 443.8110371650816,
          "baseline": 448.8453166612531,
          "contributionInr": -4782.048420367142
        }
      ],
      "window": {
        "start": "2026-10-02",
        "end": "2026-10-08",
        "baselineStart": "2026-09-04",
        "baselineEnd": "2026-10-01",
        "baselineDays": 28
      },
      "source": "shopify_sessions"
    },
    "funnel": null
  },
  "source": "shopify_sessions"
}

vi.mock("../api-v3", () => ({ useV3WebFlowRca: () => ({ isPending: false, isError: false, data: RCA }) }))

import { WebFlowRcaTile } from "./WebFlowTiles"

describe("Why net sales moved on a Shopify brand", () => {
  it("draws the identity for both windows with three drivers and no funnel table", () => {
    const { container } = render(<WebFlowRcaTile />)
    expect(screen.getByText(/Net sales identity — Last day · 8 Oct/)).toBeTruthy()
    expect(screen.getByText(/Net sales identity — Last 7 days · 2 Oct – 8 Oct/)).toBeTruthy()
    expect(screen.queryByText(/Funnel stage/)).toBeNull()
    expect(screen.queryByText("Orders per purchasing session")).toBeNull()
    expect(screen.getAllByText("Sessions")).toHaveLength(2)
    expect(screen.getAllByText("Website conversion rate")).toHaveLength(2)
    expect(screen.getAllByText("Online AOV")).toHaveLength(2)
    expect(container.querySelectorAll("tbody tr")).toHaveLength(8) // 2 windows × (total + 3 drivers)
  })

  it("shows conversion as a percentage of the raw fraction", () => {
    render(<WebFlowRcaTile />)
    expect(screen.getByText("2.39%")).toBeTruthy() // last day: 158 orders ÷ 6,618 sessions
    expect(screen.getByText("2.33%")).toBeTruthy() // last 7 days
  })
})
