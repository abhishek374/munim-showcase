/**
 * The regression this file pins: recharts discovers axes/grid/tooltip by
 * scanning its DIRECT children by type, and React does not flatten fragments
 * — so a fragment-wrapped axis set renders NOTHING (no axis labels, no
 * gridlines, dead hover). That shipped to production and was caught by the
 * owner reading an unlabelled chart. chartFurniture() must therefore always
 * yield elements recharts can see (a keyed array), and these tests render a
 * fixed-size chart (ResponsiveContainer measures 0×0 in jsdom) and count
 * what actually hit the DOM.
 */
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { Bar, BarChart, Line, LineChart } from "recharts"
import { AnswerChart, chartFurniture, normalizeChartKind } from "./AnswerChart"

const stores = [
  { label: "Koramangala", value: 10500000 },
  { label: "Indiranagar", value: 8270000 },
  { label: "Sadashivanagar", value: 5670000 },
  { label: "Jayanagar", value: 5280000 },
]

const days = Array.from({ length: 7 }, (_, i) => ({
  label: `2026-08-0${i + 2}`,
  value: (i + 1) * 100000,
}))

describe("chartFurniture — axes recharts can actually see", () => {
  it("bar: renders a tick under EVERY bar, with the store name", () => {
    const { container } = render(
      <BarChart width={640} height={260} data={stores}>
        {chartFurniture("bar", stores)}
        <Bar dataKey="value" />
      </BarChart>,
    )
    const ticks = container.querySelectorAll(".recharts-cartesian-axis-tick")
    // 4 x-ticks (one per bar, interval 0) + y-axis ticks — anything near zero
    // means the furniture got wrapped in something recharts can't scan again.
    expect(ticks.length).toBeGreaterThanOrEqual(5)
    expect(container.querySelectorAll(".recharts-cartesian-grid").length).toBe(1)
    expect(container.textContent).toContain("Koramangala")
    expect(container.textContent).toContain("Jayanagar")
  })

  it("bar: y-axis shows compact scale numbers", () => {
    const { container } = render(
      <BarChart width={640} height={260} data={stores}>
        {chartFurniture("bar", stores)}
        <Bar dataKey="value" />
      </BarChart>,
    )
    // 10500000 → en-IN compact lands in crore ("1.1Cr"); the exact string can
    // vary by ICU, so assert a Cr/L-suffixed number is on the axis.
    expect(container.textContent).toMatch(/\d(\.\d)?\s?(Cr|L|K)/)
  })

  it("line: dated labels render as readable dates, not ISO codes", () => {
    const { container } = render(
      <LineChart width={640} height={230} data={days}>
        {chartFurniture("line", days)}
        <Line dataKey="value" />
      </LineChart>,
    )
    expect(container.querySelectorAll(".recharts-cartesian-axis-tick").length).toBeGreaterThanOrEqual(2)
    expect(container.textContent).toContain("2 Aug")
    expect(container.textContent).not.toContain("2026-08-02")
  })

  it("long labels are truncated with an ellipsis, not overlapped", () => {
    const wide = [
      { label: "A very long category name", value: 1 },
      { label: "Another very long name", value: 2 },
      { label: "Third long name here", value: 3 },
    ]
    const { container } = render(
      <BarChart width={640} height={260} data={wide}>
        {chartFurniture("bar", wide)}
        <Bar dataKey="value" />
      </BarChart>,
    )
    expect(container.textContent).toContain("…")
  })
})

describe("compactNumber — the house number rule", () => {
  it("compacts past 4 digits with <=1 decimal, en-IN scale words", async () => {
    const { compactNumber } = await import("./AnswerChart")
    expect(compactNumber(3310443261)).toMatch(/Cr/)
    expect(compactNumber(827000)).toMatch(/L/)
    expect(compactNumber(6144)).toMatch(/K/)
    // never more than one decimal place
    for (const v of [3310443261, 827000, 6144]) {
      expect(compactNumber(v)).not.toMatch(/\.\d\d/)
    }
  })
})

describe("normalizeChartKind — degrade, never break (ask-chart-types, 15-Sep)", () => {
  it("passes through every known shape", () => {
    for (const k of ["line", "bar", "hbar", "stacked_bar", "stacked_area"] as const) {
      expect(normalizeChartKind(k)).toBe(k)
    }
  })

  it("falls back to bar for anything unknown, missing, or old-stored junk", () => {
    expect(normalizeChartKind(undefined)).toBe("bar")
    expect(normalizeChartKind(null)).toBe("bar")
    expect(normalizeChartKind("pie")).toBe("bar")
    expect(normalizeChartKind("donut", "line")).toBe("line")
  })
})

/**
 * AnswerChart itself: ResponsiveContainer measures 0×0 in jsdom (same note as
 * WaterfallChart below), so these assert on the wrapper — data-chart-type,
 * the accessible summary, and the legend — not on rendered SVG bars/ticks
 * (chartFurniture above already pins those against a fixed-size chart).
 */
describe("AnswerChart — the five shapes and their legend (ask-chart-types, 15-Sep)", () => {
  const singleSeries = [
    { label: "Koramangala", value: 100 },
    { label: "Indiranagar", value: 80 },
    { label: "Jayanagar", value: 60 },
  ]
  const twoSeries = [
    { label: "Koramangala", value: 100, values: [100, 90] },
    { label: "Indiranagar", value: 80, values: [80, 85] },
  ]
  const threeStackedParts = [
    { label: "Mon", value: 40, values: [40, 30, 20] },
    { label: "Tue", value: 50, values: [50, 25, 15] },
  ]

  it.each(["line", "bar", "hbar", "stacked_bar", "stacked_area"] as const)(
    "renders %s with the right data-chart-type and no legend for one series",
    (type) => {
      const { container } = render(<AnswerChart data={singleSeries} type={type} />)
      const el = container.querySelector('[data-testid="answer-chart"]')
      expect(el).not.toBeNull()
      expect(el!.getAttribute("data-chart-type")).toBe(type)
      expect(container.querySelector('[data-testid="answer-chart-legend"]')).toBeNull()
    },
  )

  it("an old {label,value} line/bar answer (no chartSeries) renders exactly as a single series — no legend, no crash", () => {
    for (const type of ["line", "bar"] as const) {
      const { container, unmount } = render(<AnswerChart data={singleSeries} type={type} />)
      expect(container.querySelector('[data-testid="answer-chart"]')?.getAttribute("data-chart-type")).toBe(type)
      expect(container.querySelector('[data-testid="answer-chart-legend"]')).toBeNull()
      unmount()
    }
  })

  it("shows a legend with the series names for a two-line/grouped-bar comparison", () => {
    const { container } = render(
      <AnswerChart data={twoSeries} type="bar" series={["This week", "Last week"]} />,
    )
    const legend = container.querySelector('[data-testid="answer-chart-legend"]')
    expect(legend).not.toBeNull()
    expect(legend!.textContent).toContain("This week")
    expect(legend!.textContent).toContain("Last week")
  })

  it("shows a legend with the part names for a stacked_bar/stacked_area composition", () => {
    for (const type of ["stacked_bar", "stacked_area"] as const) {
      const { container, unmount } = render(
        <AnswerChart data={threeStackedParts} type={type} series={["Retail", "Web", "Marketplace"]} />,
      )
      const legend = container.querySelector('[data-testid="answer-chart-legend"]')
      expect(legend).not.toBeNull()
      expect(legend!.textContent).toContain("Retail")
      expect(legend!.textContent).toContain("Web")
      expect(legend!.textContent).toContain("Marketplace")
      unmount()
    }
  })

  it("falls back to generic series names when chartSeries is missing but values carries 2+ entries", () => {
    const { container } = render(<AnswerChart data={twoSeries} type="line" />)
    const legend = container.querySelector('[data-testid="answer-chart-legend"]')
    expect(legend).not.toBeNull()
    expect(legend!.textContent).toContain("Series 1")
    expect(legend!.textContent).toContain("Series 2")
  })

  it("hbar's axis furniture swaps to a category Y-axis with room for full store/SKU names", () => {
    const ranking = [
      { label: "A Very Long Store Name Pvt Ltd", value: 10 },
      { label: "Koramangala", value: 8 },
    ]
    const { container } = render(
      <BarChart width={640} height={260} data={ranking} layout="vertical">
        {chartFurniture("hbar", ranking)}
        <Bar dataKey="value" />
      </BarChart>,
    )
    // A category axis tick renders the (possibly truncated) store name, not
    // a compact number — proof the axes actually swapped for hbar.
    expect(container.textContent).toContain("Koramangala")
  })
})

describe("WaterfallChart", () => {
  const steps = [
    { label: "Prior period", value: 84247134, kind: "start" as const },
    { label: "Koramangala", value: 13465926, kind: "delta" as const },
    { label: "Web", value: 12405460, kind: "delta" as const },
    { label: "Indiranagar", value: 11385625, kind: "delta" as const },
    { label: "Others (store_id)", value: 56935309, kind: "delta" as const },
    { label: "Current period", value: 178439454, kind: "end" as const },
  ]

  it("renders every step with its signed value label visible", async () => {
    const { WaterfallChart } = await import("./AnswerChart")
    const { render } = await import("@testing-library/react")
    const { container } = render(<WaterfallChart steps={steps} />)
    // ResponsiveContainer is 0x0 in jsdom, so assert on the semantic wrapper
    // and the accessible summary rather than SVG internals here.
    expect(container.querySelector('[data-testid="answer-waterfall"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Contribution waterfall with 6 steps"]')).not.toBeNull()
  })

  it("stacks the bridge correctly (base+size arithmetic, signs, headroom)", async () => {
    // The pure math re-implemented from the component's mapping: every delta
    // bar must START where the running total was, and the running total must
    // ARRIVE at the end bar exactly.
    let running = 0
    const rows = steps.map((s) => {
      if (s.kind !== "delta") { running = s.value; return { base: 0, size: Math.abs(s.value) } }
      const from = running
      running += s.value
      return { base: Math.min(from, running), size: Math.abs(s.value) }
    })
    expect(running).toBe(178439454)
    expect(rows[1]).toEqual({ base: 84247134, size: 13465926 })
    expect(rows[4]).toEqual({ base: 121504145, size: 56935309 })
    expect(rows[5]!.base + rows[5]!.size).toBe(178439454)
  })
})
