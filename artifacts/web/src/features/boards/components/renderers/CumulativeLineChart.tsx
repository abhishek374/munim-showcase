/**
 * CumulativeLineChart — the ONE generic renderer for the `cumulative_line_chart`
 * component: where a period will land. One cumulative line per channel, SOLID
 * through the last complete day then DASHED as forecast; today is never plotted
 * as a completed actual (no invented right-hand slump). One honest shared scale.
 * The hourly `week-month` tile is this — a current-week panel and a current-
 * month panel side by side.
 *
 * The tile shapes the data (actual/forecast maps, the date ranges); this
 * renderer owns the marks + the solid/dashed split so the law can't drift.
 */
import {
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { inr } from "@/features/boards/components/BoardChrome"

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--rule2)",
  borderRadius: 9,
  fontSize: 12,
  color: "var(--ink)",
}

/** "all" | "stores" | "web", or an online store's id (channel model). */
export type ChannelKey = string
export interface CumulativeChannel {
  key: ChannelKey
  label: string
  hue: string
}
export type ByDate = Record<ChannelKey, Map<string, number>>

export interface CumulativePanelSpec {
  title: string
  note: string
  from: string
  to: string
  /** X-axis tick interval in days (1 for a week, 5 for a month). */
  tickEvery: number
}

/** ISO date + n days, local-time safe (matches the bespoke tile's helper). */
export function isoAddDays(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number)
  const x = new Date(y, m - 1, day + n)
  const p = (v: number) => String(v).padStart(2, "0")
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`
}

function CumulativePanel({
  spec,
  latest,
  channels,
  actualByDate,
  forecastByDate,
}: {
  spec: CumulativePanelSpec
  latest: string
  channels: CumulativeChannel[]
  actualByDate: ByDate
  forecastByDate: ByDate
}) {
  const days: string[] = []
  for (let d = spec.from; d <= spec.to; d = isoAddDays(d, 1)) days.push(d)
  const keys = channels.map((c) => c.key)
  const cum: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]))
  const fcum: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]))
  const data = days.map((d) => {
    const done = d <= latest
    const p: Record<string, number | string | null> = { date: d, label: d.slice(8) }
    for (const k of keys) {
      if (done) cum[k] = (cum[k] ?? 0) + (actualByDate[k]?.get(d) ?? 0)
      fcum[k] = (fcum[k] ?? 0) + (forecastByDate[k]?.get(d) ?? 0)
      p[`${k}A`] = done ? cum[k] : null
      p[`${k}F`] = fcum[k]
    }
    return p
  })
  return (
    <div>
      <div className="flex items-baseline gap-2 pb-1">
        <span className="text-[12.5px] font-semibold">{spec.title}</span>
        <span className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
          {spec.note}
        </span>
      </div>
      <ResponsiveContainer width="100%" height={160}>
        <ComposedChart data={data} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--rule)" vertical={false} />
          <XAxis dataKey="label" tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={{ stroke: "var(--rule2)" }} interval={spec.tickEvery - 1} />
          <YAxis tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 9.5, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={52} />
          <Tooltip
            contentStyle={tooltipStyle}
            formatter={(v: number, name: string) => {
              const lab = name.endsWith("A") ? "actual" : "forecast"
              const ent = channels.find((c) => name.slice(0, -1) === c.key)?.label ?? name
              return [inr(v), `${ent} — ${lab}`]
            }}
          />
          {channels.map(({ key, hue }) => (
            <Line key={`${key}F`} dataKey={`${key}F`} stroke={hue} strokeWidth={1.5} strokeDasharray="5 4" dot={false} strokeOpacity={0.7} />
          ))}
          {channels.map(({ key, hue }) => (
            <Line key={`${key}A`} dataKey={`${key}A`} stroke={hue} strokeWidth={2.2} dot={false} />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}

export function CumulativeLineChart({
  channels,
  panels,
  latest,
  actualByDate,
  forecastByDate,
}: {
  channels: CumulativeChannel[]
  panels: CumulativePanelSpec[]
  latest: string
  actualByDate: ByDate
  forecastByDate: ByDate
}) {
  return (
    <div className="px-4 md:px-5 pb-4">
      <div className="flex gap-4 pb-1.5">
        {channels.map(({ key, label, hue }) => (
          <span key={key} className="inline-flex items-center gap-1.5 text-[11px]" style={{ color: "var(--mut)" }}>
            <span className="inline-block w-[14px] rounded-full" style={{ height: 2.5, background: hue }} />
            {label}
          </span>
        ))}
        <span className="text-[10.5px] self-center" style={{ color: "var(--mut2)" }}>
          solid = complete days · dashed = the plan / forecast
        </span>
      </div>
      <div className="grid gap-4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(300px, 100%), 1fr))" }} data-print-stack>
        {panels.map((spec) => (
          <CumulativePanel
            key={spec.title}
            spec={spec}
            latest={latest}
            channels={channels}
            actualByDate={actualByDate}
            forecastByDate={forecastByDate}
          />
        ))}
      </div>
    </div>
  )
}
