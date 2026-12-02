/**
 * Next 12 months — the current year by month and the 12 months after this
 * one, expected net sales (actual to date + forecast) with an 80% range.
 *
 * Every figure comes from GET /api/v3/forecast/monthly, which reads the same
 * published table as Ask's registry metrics (data-service
 * metrics/forecast_month.py: forecast_month_net_sales, forecast_month_lower_80,
 * forecast_month_upper_80, forecast_year_net_sales,
 * forecast_month_backtest_wape). Nothing is computed here but labels and the
 * chart's split of a month into its actual and forecast parts.
 *
 * The first 30 days are the daily forecast itself (the "What is coming" tile);
 * after that the month figures are a projection of its level with the
 * festival calendar added back (forecast_monthly.py).
 */
import { useState } from "react"
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import { TileCard, TileLoading, TileError, DataTable, Th, Td, Tr, MetricCell, inr } from "@/features/boards/components/BoardChrome"
import { Segmented, TileControls } from "@/features/boards/components/TableGrammar"
import { useV3ForecastMonthly, type V3ForecastMonthly, type V3ForecastMonthRow } from "../api-v3"

const SERIES_LABEL: Record<string, string> = { network: "Overall", stores: "Retail stores", web: "Website" }

/** Days in the same month a year before `month` ("2027-02" → 28 for Feb 2026). */
export function lastYearMonthDays(month: string): number {
  const [y, m] = month.split("-").map(Number)
  return new Date(y! - 1, m!, 0).getDate()
}

function monLabel(m: string, withYear = false): string {
  const [y, mo] = m.split("-").map(Number)
  const s = new Date(y, mo - 1, 1).toLocaleDateString("en-IN", { month: "short" })
  return withYear ? `${s} ${String(y).slice(2)}` : s
}

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--rule2)",
  borderRadius: 9,
  fontSize: 12,
  color: "var(--ink)",
}

function range(lo: number | null, hi: number | null): string {
  return lo == null || hi == null ? "–" : `${inr(lo)} – ${inr(hi)}`
}

function actionLine(d: V3ForecastMonthly, s: V3ForecastMonthly["series"][number]): string {
  const next = s.rows.find((r) => r.monthsAhead === 1)
  if (d.shortHistory) {
    return `Plan the next month on ${inr(next?.expected ?? null)}, and treat the months after as a floor that assumes today's level holds — this history is too short to read a seasonal pattern, so re-check the plan every month.`
  }
  const peak = [...s.rows].filter((r) => r.monthsAhead >= 1).sort((a, b) => (b.expected ?? 0) - (a.expected ?? 0))[0]
  return peak
    ? `${monLabel(peak.month)} is the biggest month ahead (${inr(peak.expected)}) — book stock and staff for it from the low end of its range, ${inr(peak.lower)}.`
    : "Plan stock and staff on the expected figures; size commitments to the low end of each month's range."
}

export function ForecastMonthsCard({ slug }: { slug: string }) {
  const q = useV3ForecastMonthly()
  const [series, setSeries] = useState<string>("network")
  const [open, setOpen] = useState(false)
  const d = q.data
  const options = (d?.series ?? []).map((s) => [s.series, SERIES_LABEL[s.series] ?? s.series] as const)
  // One channel = Overall alone (the channel IS the network)
  const multi = options.length > 2
  const s = d?.series.find((x) => x.series === (multi ? series : "network")) ?? d?.series[0]
  const data = (s?.rows ?? []).map((r: V3ForecastMonthRow) => ({
    month: r.month,
    label: monLabel(r.month, r.monthsAhead === 0 || r.month.endsWith("-01")),
    actual: r.actual ?? 0,
    forecast: r.forecast ?? 0,
    lo: r.kind === "actual" ? null : r.lower,
    hi: r.kind === "actual" ? null : r.upper,
    row: r,
  }))
  const bt1 = d?.backtest.find((b) => b.monthsAhead === 1)
  const bt3 = d?.backtest.find((b) => b.monthsAhead === 3)

  return (
    <TileCard
      title="Next 12 months"
      subtitle={`The rest of ${d?.year ?? "the year"} by month and the 12 months after this one: actual sales so far plus the forecast, with an 80% range.`}
      tileRef={`${slug}:forecast-months`}
      legend={
        <>
          <span>
            Solid: sales already made. Light: the forecast. Dashed: the 80% range of each month still to come. The first
            30 days are the daily forecast (What is coming); after that the forecast keeps its level and adds the festival
            calendar back.
          </span>
          {d?.shortHistory && (
            <span>
              Only {s?.materialMonths ?? "a few"} months of sales at anything like today&rsquo;s level: there is no
              month-of-year pattern to read yet, so the range is set wide, and the months ahead carry no further growth —
              a step-up like the last one would land above the range.
            </span>
          )}
          {d?.calendarFrom && (
            <span>
              The festival calendar is published up to {monLabel(d.calendarFrom)}; months after that use the average
              festival effect of their calendar month until the dates are added.
            </span>
          )}
          {bt1?.wape != null && (
            <span>
              Checked on the last {bt1.origins} month-ends: one month ahead the forecast missed by {bt1.wape.toFixed(1)}%
              {bt1.runRateWape != null ? ` (the run rate: ${bt1.runRateWape.toFixed(1)}%)` : ""}
              {bt3?.wape != null ? `; three months ahead by ${bt3.wape.toFixed(1)}%` : ""}.
            </span>
          )}
        </>
      }
      action={d && s ? actionLine(d, s) : undefined}
    >
      {multi && (
        <TileControls label="Channel">
          <Segmented value={series} options={options} onPick={setSeries} />
        </TileControls>
      )}
      {q.isLoading ? (
        <TileLoading rows={5} />
      ) : q.error ? (
        <TileError error={q.error} />
      ) : !d || !s ? (
        <div className="p-5 text-[13px]" style={{ color: "var(--mut)" }}>
          The monthly forecast has not been built for this data yet.
        </div>
      ) : (
        <div className="px-4 md:px-5 pb-4 pt-1">
          <div className="grid grid-cols-2 gap-3 pb-2">
            <div>
              <div className="text-[11.5px]" style={{ color: "var(--mut)" }}>
                {d.year} in all
              </div>
              <div className="num text-[17px] leading-tight">{inr(s.year.expected)}</div>
              <div className="text-[11px]" style={{ color: "var(--mut2)" }}>
                {inr(s.year.actual)} made · range {range(s.year.lower, s.year.upper)}
              </div>
            </div>
            <div>
              <div className="text-[11.5px]" style={{ color: "var(--mut)" }}>
                Next 12 months
              </div>
              <div className="num text-[17px] leading-tight">{inr(s.next12.expected)}</div>
              <div className="text-[11px]" style={{ color: "var(--mut2)" }}>
                range {range(s.next12.lower, s.next12.upper)}
              </div>
            </div>
          </div>
          <ResponsiveContainer width="100%" height={170}>
            <ComposedChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }} barCategoryGap="16%">
              <CartesianGrid stroke="var(--rule)" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={{ stroke: "var(--rule2)" }} interval="preserveStartEnd" minTickGap={6} />
              <YAxis tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={52} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number, name: string) => [
                  inr(v),
                  name === "actual" ? "Sales made" : name === "forecast" ? "Forecast" : name === "hi" ? "80% range, high" : "80% range, low",
                ]}
                labelFormatter={(_l, p) => {
                  const r = (p?.[0]?.payload as { row?: V3ForecastMonthRow } | undefined)?.row
                  return r ? `${monLabel(r.month, true)}${r.kind === "partial" ? ` · ${r.daysActual} of ${r.daysInMonth} days in` : ""}` : ""
                }}
              />
              <Bar dataKey="actual" stackId="m" fill="var(--s1)" stroke="var(--surface)" strokeWidth={1} />
              <Bar dataKey="forecast" stackId="m" fill="var(--s1)" fillOpacity={0.32} stroke="var(--surface)" strokeWidth={1} radius={[3, 3, 0, 0]} />
              <Line dataKey="hi" type="linear" stroke="var(--mut2)" strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls={false} />
              <Line dataKey="lo" type="linear" stroke="var(--mut2)" strokeWidth={1.25} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls={false} />
            </ComposedChart>
          </ResponsiveContainer>

          <button
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="mt-2 flex items-center gap-2 text-[12px] font-semibold"
            data-no-print
          >
            <span
              className="num flex items-center justify-center w-[15px] h-[15px] rounded-[3px] border text-[11px] leading-none"
              style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
            >
              {open ? "−" : "+"}
            </span>
            {open ? "Hide the months" : "Show the months"}
          </button>
          {open && (
            <div className="mt-2 -mx-4 md:-mx-5">
              <DataTable sortable={false}>
                <thead>
                  <tr>
                    <Th>Month</Th>
                    <Th align="right">Expected</Th>
                    <Th align="right">80% range</Th>
                    <Th align="right">Same month last year</Th>
                  </tr>
                </thead>
                <tbody>
                  {s.rows
                    .filter((r) => r.monthsAhead >= 0)
                    .map((r) => (
                      <Tr key={r.month} emphasis={r.monthsAhead === 0}>
                        <Td>
                          <div className="leading-tight">{monLabel(r.month, true)}</div>
                          <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>
                            {r.kind === "partial" ? `${r.daysActual} of ${r.daysInMonth} days in` : `${r.monthsAhead} month${r.monthsAhead === 1 ? "" : "s"} ahead`}
                            {r.calendarCovered ? "" : " · calendar estimated"}
                          </div>
                        </Td>
                        <Td align="right">
                          <MetricCell main={inr(r.expected)} sub={r.kind === "partial" ? `${inr(r.actual)} made` : null} />
                        </Td>
                        <Td align="right" mono>
                          {range(r.lower, r.upper)}
                        </Td>
                        <Td align="right">
                          {/* A part month (the data starts or ends inside it) is marked as
                              one, never read as a whole month beside a whole-month forecast. */}
                          <MetricCell
                            main={inr(r.lastYear)}
                            sub={r.lastYearPartial ? `part month · ${r.lastYearDays ?? 0} of ${lastYearMonthDays(r.month)} days` : null}
                          />
                        </Td>
                      </Tr>
                    ))}
                </tbody>
              </DataTable>
            </div>
          )}
        </div>
      )}
    </TileCard>
  )
}
