/**
 * BandColumnsChart — the ONE generic renderer for the `band_columns_chart`
 * component: an "is this inside normal?" read. One column per period against the
 * RANGE the forecast allows (a band, not a line), coloured ONLY when a bar
 * leaves the band — red below, green above, ink inside however far from centre.
 * A context line (7-day avg) is drawn --mut2, never a verdict colour. The hourly
 * `today-fill` tile is this, one panel per channel (Overall / Retail / Website).
 *
 * The design law lives in the marks: band = shaded area, avg = muted line, bars
 * coloured by band edge, and hours after `nowHour` show only the range. A tile
 * supplies the per-channel series; this renderer draws them identically.
 *
 * Brand freshness (d2c contract §1): an hour that has happened but is not in
 * the data yet (`unsynced`) is a grey "not synced yet" column the height of its
 * range — never an empty slot that reads as ₹0.
 */
import {
  Area,
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts"
import { inr, pct } from "@/features/boards/components/BoardChrome"
import { deltaToneColor } from "@/features/boards/lib/windows"

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--rule2)",
  borderRadius: 9,
  fontSize: 12,
  color: "var(--ink)",
}

export interface BandChannelHour {
  hour: number
  actual: number | null
  lo: number
  hi: number
  avg7: number | null
  /** Happened, but after the data's dataThrough (brand freshness only). */
  unsynced?: boolean
}

export interface BandChannel {
  label: string
  soldSoFar: number
  expectedByNow: number
  index: number | null
  plan: number
  projectedClose: number | null
  hours: BandChannelHour[]
}

function ChannelPanel({ ch, nowHour }: { ch: BandChannel; nowHour: number }) {
  const data = ch.hours.map((h) => ({
    hour: `${h.hour}`,
    actual: h.actual,
    band: [h.lo, h.hi] as [number, number],
    avg7: h.avg7,
    lo: h.lo,
    hi: h.hi,
    pending: h.unsynced ? h.hi : null,
  }))
  const unsyncedHours = ch.hours.filter((h) => h.unsynced).length
  const idxPct = ch.index == null ? null : (ch.index - 1) * 100
  return (
    <div className="rounded-[13px] border overflow-hidden" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
      <div className="flex items-start justify-between gap-3 px-3 pt-2.5 flex-wrap">
        <div>
          <span className="text-[13.5px] font-semibold">{ch.label}</span>
          <span className="text-[10.5px] ml-2" style={{ color: "var(--mut2)" }}>
            day so far {inr(ch.soldSoFar)} · expected {inr(ch.expectedByNow)}
          </span>
        </div>
        <span className="num text-[11.5px]" style={{ color: deltaToneColor(idxPct) }}>
          {idxPct == null ? "—" : `${pct(idxPct)} vs its shape`}
        </span>
      </div>
      <ResponsiveContainer width="100%" height={130}>
        <ComposedChart data={data} margin={{ top: 6, right: 10, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--rule)" vertical={false} />
          <XAxis dataKey="hour" tick={{ fontSize: 10, fill: "var(--mut2)" }} tickLine={false} axisLine={{ stroke: "var(--rule2)" }} interval={1} />
          <YAxis tickFormatter={(v: number) => inr(v)} tick={{ fontSize: 9.5, fill: "var(--mut2)" }} tickLine={false} axisLine={false} width={48} />
          <Tooltip
            contentStyle={tooltipStyle}
            formatter={(v: number | [number, number], name: string) => {
              if (name === "band") return [`${inr((v as [number, number])[0])} – ${inr((v as [number, number])[1])}`, "Range"]
              if (name === "pending") return ["not synced yet", "Actual"]
              return [inr(v as number), name === "actual" ? "Actual" : "7-day avg"]
            }}
            labelFormatter={(l) => `${l}:00`}
          />
          <Area dataKey="band" stroke="none" fill="var(--mut2)" fillOpacity={0.18} />
          <Line dataKey="avg7" stroke="var(--mut2)" strokeWidth={1.5} dot={false} />
          <Bar dataKey="actual" barSize={10}>
            {data.map((p, i) => (
              <Cell
                key={i}
                fill={p.actual == null ? "transparent" : p.actual < p.lo ? "var(--neg)" : p.actual > p.hi ? "var(--pos)" : "var(--s1)"}
              />
            ))}
          </Bar>
          {unsyncedHours > 0 && <Bar dataKey="pending" barSize={10} fill="var(--rule2)" fillOpacity={0.6} />}
        </ComposedChart>
      </ResponsiveContainer>
      <div className="flex justify-between items-baseline gap-3 px-3 py-2 border-t flex-wrap" style={{ borderColor: "var(--rule)" }}>
        <span className="text-[11.5px]" style={{ color: "var(--mut)" }}>
          projected close{" "}
          <b className="num" style={{ color: "var(--ink)" }}>
            {ch.projectedClose == null ? "—" : inr(ch.projectedClose)}
          </b>{" "}
          against a plan of <span className="num">{inr(ch.plan)}</span>
        </span>
        <span className="text-[10px]" style={{ color: "var(--mut2)" }}>
          {nowHour >= 24
            ? "the whole day is synced"
            : unsyncedHours > 0
              ? `grey hours have happened but are not synced yet; after ${nowHour}:00 only the range shows`
              : `hours after ${nowHour}:00 show only the range`}
        </span>
      </div>
    </div>
  )
}

export function BandColumnsChart({ channels, nowHour }: { channels: BandChannel[]; nowHour: number }) {
  return (
    <div className="flex flex-col gap-2.5 px-4 md:px-5 pb-4">
      {channels.map((ch) => (
        <ChannelPanel key={ch.label} ch={ch} nowHour={nowHour} />
      ))}
    </div>
  )
}
