/**
 * The digest's React rendition of every registry card.
 *
 * Each one draws the SAME model its PNG draws — the model the server built via
 * adapt(raw). Nothing here fetches, derives, or recomputes a number: if a
 * figure is not on the model it is not shown, because the moment this file
 * starts calculating, the digest and the WhatsApp image can disagree.
 *
 * The model types below MIRROR the server's (features/pulse/cards/*.ts). They
 * are duplicated rather than imported because the client cannot import from
 * api-server. Every field is read defensively for that reason — a server-side
 * rename should degrade a cell to "—", never blank the card.
 *
 * Layout is free to differ from the PNG and should: the canvas is 600px and
 * cannot scroll, this is HTML that can. Same numbers, more room.
 */
import type { ReactElement, ReactNode } from "react"
import { DataTable, Th, Td, Tr, MetricCell, inr, num, pct } from "@/features/boards/components/BoardChrome"
import { deltaToneColor } from "@/features/boards/lib/windows"

// ── shared bits ──────────────────────────────────────────────────────────────

const money = (v: number | null | undefined): string => (v == null ? "—" : inr(v))
const count = (v: number | null | undefined): string => (v == null ? "—" : num(Math.round(v)))
const percent = (v: number | null | undefined): string => (v == null ? "—" : `${v.toFixed(1)}%`)
const signed = (v: number | null | undefined): string => (v == null ? "—" : pct(v))

/** A caption under the card — what window the numbers cover. */
function Note({ children }: { children: ReactNode }) {
  return (
    <div className="text-[11.5px] mt-2 leading-relaxed" style={{ color: "var(--mut)" }}>
      {children}
    </div>
  )
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <DataTable>
      <thead>
        <tr>
          {head.map((h, i) => (
            <Th key={h} align={i === 0 ? "left" : "right"} size="lg">
              {h}
            </Th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </DataTable>
  )
}

/** A value with its comparison beneath, toned by direction. */
function Delta({ main, delta, suffix }: { main: string; delta: number | null; suffix: string }) {
  return (
    <MetricCell
      size="lg"
      main={main}
      sub={delta == null ? null : `${pct(delta)} ${suffix}`}
      subColor={deltaToneColor(delta)}
    />
  )
}

// ── live:network-now ─────────────────────────────────────────────────────────

interface ChannelBar {
  hour: number
  value: number
  state: string
}
interface Channel {
  label: string
  sold: number
  vsFcst: number | null
  eodProj: number
  dayTarget: number
  gapToTarget: number
  bars?: ChannelBar[]
}
interface LiveNetworkModel {
  latest: string
  cutoffHour: number
  fromHour: number
  channels: Channel[]
}

/** "2026-11-19" → "19 Nov" — the owner's date, never the ISO key. */
const dayLabel = (iso: string | undefined): string => {
  if (!iso) return "—"
  const d = new Date(`${iso}T00:00:00`)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })
}
const clockOf = (h: number | undefined) => `${String(h ?? 0).padStart(2, "0")}:00`
/** The band's unit follows its own bars, not the day (20-Nov-2026): a ₹96k
 *  day is ~₹4k an hour, which "₹L per hour" printed as 0.0 on every bar. */
function hourUnit(peak: number): { label: string; fmt: (v: number) => string } {
  if (peak >= 100_000) return { label: "₹L per hour", fmt: (v) => (v / 100_000).toFixed(1) }
  if (peak >= 1_000) return { label: "₹k per hour", fmt: (v) => (v / 1_000).toFixed(v >= 10_000 ? 0 : 1) }
  return { label: "₹ per hour", fmt: (v) => String(Math.round(v)) }
}

/** One channel's hourly band — the same bars the WhatsApp PNG draws, as HTML.
 *  Heights scale to the channel's own peak; an out-of-range hour goes warn,
 *  matching the PNG's caret rule (colour is a verdict, never a series
 *  default). */
function HourBand({ c }: { c: Channel }): ReactElement | null {
  const bars = c.bars ?? []
  if (bars.length === 0) return null
  const peak = Math.max(...bars.map((b) => b.value), 0)
  const peakIdx = bars.findIndex((b) => b.value === peak)
  const unit = hourUnit(peak)
  return (
    <div className="mt-2">
      <div className="text-[12px]">
        <span className="font-semibold">{c.label}</span>{" "}
        <span style={{ color: "var(--mut)" }}>{money(c.sold)} today · {unit.label}</span>
      </div>
      {/* Phone: 24 labels in ~300px collide, so only the peak keeps its
          number and the caret marks out-of-range hours; every bar carries
          its value as a title (tap). md+: every bar labelled, as before. */}
      <div className="mt-1 flex items-end gap-[3px] md:gap-1.5">
        {bars.map((b, i) => (
          <div key={i} className="flex-1 min-w-0 text-center" title={`${clockOf(b.hour)} · ${money(b.value)}`}>
            <div className="num text-[10px] leading-tight" style={{ color: b.state !== "ok" ? "var(--warn)" : "var(--mut2)" }}>
              {b.state !== "ok" ? "▲" : ""}
              <span className={i === peakIdx ? undefined : "max-md:hidden"}>
                {b.state !== "ok" ? " " : ""}
                {unit.fmt(b.value)}
              </span>
            </div>
            <div
              className="rounded-[4px] w-full"
              style={{
                height: 8 + (peak ? (b.value / peak) * 28 : 0),
                background:
                  b.state !== "ok"
                    ? "var(--warn)"
                    : "color-mix(in srgb, var(--pos) 22%, transparent)",
              }}
            />
          </div>
        ))}
      </div>
      <div className="mt-0.5 flex justify-between num text-[10px]" style={{ color: "var(--mut2)" }}>
        <span>{clockOf(bars[0]?.hour)}</span>
        <span>{clockOf(bars[bars.length - 1]?.hour)}</span>
      </div>
    </div>
  )
}

function LiveNetworkNow({ m }: { m: LiveNetworkModel }): ReactElement {
  const channels = m.channels ?? []
  const hasBars = channels.some((c) => (c.bars?.length ?? 0) > 0)
  // Same verdict line the PNG computes — from the same model fields, so the
  // two renditions can't disagree.
  const behind = channels.filter((c) => c.label !== "Overall" && c.gapToTarget < 0).length
  const alert =
    behind > 0
      ? `${behind} channel${behind > 1 ? "s" : ""} projected below target — see card 2`
      : "Every channel is projected above its daily target — see card 2 for stores"
  return (
    <div>
      <Table head={["Channel", "Sold so far", "Projected close", "Day target", "Gap"]}>
        {channels.map((c) => (
          <Tr key={c.label}>
            <Td size="lg" emphasis>{c.label}</Td>
            <Td align="right" size="lg">
              <Delta main={money(c.sold)} delta={c.vsFcst} suffix="vs forecast" />
            </Td>
            <Td align="right" mono size="lg">{money(c.eodProj)}</Td>
            <Td align="right" mono size="lg">{money(c.dayTarget)}</Td>
            <Td align="right" size="lg">
              <MetricCell size="lg" main={money(c.gapToTarget)} subColor={deltaToneColor(c.gapToTarget)} />
            </Td>
          </Tr>
        ))}
      </Table>
      {/* The hourly bands — the digest used to show only the table while the
          WhatsApp PNG carried the bars (30-Aug: "which card do I select to
          get my old card back" — none; the rendition was the gap). Same
          model, both surfaces. */}
      {hasBars && (
        <div className="mt-3 rounded-[10px] border px-3 py-2.5" style={{ borderColor: "var(--rule)" }}>
          <div className="text-[10.5px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
            Hourly sales · caret = outside usual range
          </div>
          {channels.map((c) => (
            <HourBand key={c.label} c={c} />
          ))}
        </div>
      )}
      {channels.length > 0 && (
        <div
          className="mt-3 rounded-[10px] px-3 py-2 text-[12px] font-medium"
          style={{
            color: behind > 0 ? "var(--warn)" : "var(--pos)",
            background: `color-mix(in srgb, ${behind > 0 ? "var(--warn)" : "var(--pos)"} 9%, transparent)`,
          }}
        >
          {alert}
        </div>
      )}
      <Note>
        {m.cutoffHour >= 24
          ? `Through the whole of ${dayLabel(m.latest)}.`
          : `Through ${clockOf(m.cutoffHour)} on ${dayLabel(m.latest)}.`}{" "}
        Projected close is where
        the day lands if the rest of it follows the channel's own shape.
      </Note>
    </div>
  )
}

// ── live:every-store ─────────────────────────────────────────────────────────

interface StatusRow {
  name: string
  sold: number
  vsFcst: number | null
  eodProj: number
  gapToTarget: number
  dayTarget: number
}
interface EveryStoreStatusModel {
  latest: string
  cutoffHour: number
  rows: StatusRow[]
  average?: StatusRow
  total?: StatusRow
}

function statusRow(r: StatusRow, emphasis?: boolean) {
  return (
    <Tr key={r.name}>
      <Td size="lg" emphasis>{r.name}</Td>
      <Td align="right" size="lg">
        <Delta main={money(r.sold)} delta={r.vsFcst} suffix="vs forecast" />
      </Td>
      <Td align="right" mono size="lg">{money(r.eodProj)}</Td>
      <Td align="right" size="lg">
        <MetricCell size="lg" main={money(r.gapToTarget)} subColor={deltaToneColor(r.gapToTarget)} />
      </Td>
    </Tr>
  )
}

function EveryStoreStatus({ m }: { m: EveryStoreStatusModel }): ReactElement {
  return (
    <div>
      <Table head={["Store", "Sold so far", "Projected close", "Gap to target"]}>
        {(m.rows ?? []).map((r) => statusRow(r))}
        {m.average && statusRow({ ...m.average, name: m.average.name || "Average store" })}
        {m.total && statusRow({ ...m.total, name: m.total.name || "Network" })}
      </Table>
      <Note>
        Worst first, through {String(m.cutoffHour).padStart(2, "0")}:00 on {m.latest}.
      </Note>
    </div>
  )
}

// ── brief:scorecard ──────────────────────────────────────────────────────────

interface BriefStoreRow {
  name: string
  yest: number
  vsPrevDay: number | null
  mtd: number
  pctOfTarget: number | null
  vsTargetPct: number | null
  vsTargetRupees: number
}
interface MorningBriefScorecardModel {
  latest: string
  monthElapsedPct: number
  rows: BriefStoreRow[]
  average?: BriefStoreRow
  total?: BriefStoreRow
}

function scoreRow(r: BriefStoreRow) {
  return (
    <Tr key={r.name}>
      <Td size="lg" emphasis>{r.name}</Td>
      <Td align="right" size="lg">
        <Delta main={money(r.yest)} delta={r.vsPrevDay} suffix="vs prev day" />
      </Td>
      <Td align="right" mono size="lg">{money(r.mtd)}</Td>
      <Td align="right" mono size="lg">{percent(r.pctOfTarget)}</Td>
      <Td align="right" size="lg">
        <MetricCell
          size="lg"
          main={signed(r.vsTargetPct)}
          sub={money(r.vsTargetRupees)}
          subColor={deltaToneColor(r.vsTargetPct)}
        />
      </Td>
    </Tr>
  )
}

function BriefScorecard({ m }: { m: MorningBriefScorecardModel }): ReactElement {
  return (
    <div>
      <Table head={["Store", "Yesterday", "Month to date", "% of target", "vs target pace"]}>
        {(m.rows ?? []).map(scoreRow)}
        {m.average && scoreRow({ ...m.average, name: m.average.name || "Average store" })}
        {m.total && scoreRow({ ...m.total, name: m.total.name || "Network" })}
      </Table>
      <Note>
        Worst against target first, on {m.latest}. Target pace is what the forecast expects booked
        by today — {m.monthElapsedPct?.toFixed(0)}% of the month — never a flat share of the days.
      </Note>
    </div>
  )
}

// ── product family ───────────────────────────────────────────────────────────

interface HealthChannel {
  label: string
  sales: number
  vsForecast: number | null
  vsLastMonthDay: number | null
  pctCatalogueSold: number | null
  skusTo80: number
  newSkuYestPct: number | null
  newSku7dPct: number | null
}
interface MaturityRow {
  bucket: string
  note: string
  d0: number
  d5: number
  d15: number
  d30: number
  till: number
  webPct: number
  isWhole: boolean
}
interface ContribRow {
  sku: string
  name: string
  yest: number
  sharePct: number
  shr7Pct: number
  delta7Pct: number | null
  deltaRupees: number
  webYestPct: number
  stores: string
}
interface CategoryRow {
  name: string
  yest: number
  sharePct: number
  shr7Pct: number
  delta7Pct: number | null
  deltaRupees: number
  webYestPct: number
}
interface ProductModel {
  latest: string
  window7: [string, string] | null
  health: HealthChannel[]
  maturity: MaturityRow[]
  topContrib: ContribRow[]
  gainers: ContribRow[]
  decliners: ContribRow[]
  categories: CategoryRow[]
}

function windowNote(w: ProductModel["window7"]): string {
  return w ? `Seven days, ${w[0]} to ${w[1]}.` : ""
}

function ProductHealth({ m }: { m: ProductModel }): ReactElement {
  return (
    <div>
      <Table head={["Channel", "Sales", "% catalogue sold", "SKUs to 80%", "New SKU share"]}>
        {(m.health ?? []).map((c) => (
          <Tr key={c.label}>
            <Td size="lg" emphasis>{c.label}</Td>
            <Td align="right" size="lg">
              <Delta main={money(c.sales)} delta={c.vsForecast} suffix="vs forecast" />
            </Td>
            <Td align="right" mono size="lg">{percent(c.pctCatalogueSold)}</Td>
            <Td align="right" mono size="lg">{count(c.skusTo80)}</Td>
            <Td align="right" size="lg">
              <MetricCell
                size="lg"
                main={percent(c.newSkuYestPct)}
                sub={c.newSku7dPct == null ? null : `${percent(c.newSku7dPct)} over 7 days`}
              />
            </Td>
          </Tr>
        ))}
      </Table>
      <Note>{windowNote(m.window7)} Yesterday is {m.latest}.</Note>
    </div>
  )
}

function ProductMaturity({ m }: { m: ProductModel }): ReactElement {
  return (
    <div>
      <Table head={["Cohort", "Day 0", "Day 5", "Day 15", "Day 30", "To date", "Web"]}>
        {(m.maturity ?? []).map((r) => (
          <Tr key={r.bucket}>
            <Td size="lg" emphasis>
              {r.bucket}
              {r.note && (
                <div className="text-[10.5px] font-normal leading-none mt-0.5" style={{ color: "var(--mut2)" }}>
                  {r.note}
                </div>
              )}
            </Td>
            <Td align="right" mono size="lg">{percent(r.d0)}</Td>
            <Td align="right" mono size="lg">{percent(r.d5)}</Td>
            <Td align="right" mono size="lg">{percent(r.d15)}</Td>
            <Td align="right" mono size="lg">{percent(r.d30)}</Td>
            <Td align="right" mono size="lg">{percent(r.till)}</Td>
            <Td align="right" mono size="lg">{percent(r.webPct)}</Td>
          </Tr>
        ))}
      </Table>
      <Note>
        Sell-through by days since launch. Every cohort reads against the whole-catalogue row.
      </Note>
    </div>
  )
}

/** contributors / gainers / decliners — one shape, three slices. */
function ContribTable({ rows, note }: { rows: ContribRow[]; note: string }): ReactElement {
  return (
    <div>
      <Table head={["Product", "Yesterday", "Share", "7-day share", "Web"]}>
        {(rows ?? []).map((r) => (
          <Tr key={r.sku}>
            <Td size="lg" emphasis>
              {r.name}
              {r.stores && (
                <div className="text-[10.5px] font-normal leading-none mt-0.5" style={{ color: "var(--mut2)" }}>
                  {r.stores}
                </div>
              )}
            </Td>
            <Td align="right" size="lg">
              <MetricCell
                size="lg"
                main={money(r.yest)}
                sub={r.delta7Pct == null ? null : `${pct(r.delta7Pct)} vs 7-day`}
                subColor={deltaToneColor(r.delta7Pct)}
              />
            </Td>
            <Td align="right" mono size="lg">{percent(r.sharePct)}</Td>
            <Td align="right" mono size="lg">{percent(r.shr7Pct)}</Td>
            <Td align="right" mono size="lg">{percent(r.webYestPct)}</Td>
          </Tr>
        ))}
      </Table>
      <Note>{note}</Note>
    </div>
  )
}

function ProductCategory({ m }: { m: ProductModel }): ReactElement {
  return (
    <div>
      <Table head={["Category", "Yesterday", "Share", "7-day share", "Web"]}>
        {(m.categories ?? []).map((r) => (
          <Tr key={r.name}>
            <Td size="lg" emphasis>{r.name}</Td>
            <Td align="right" size="lg">
              <MetricCell
                size="lg"
                main={money(r.yest)}
                sub={r.delta7Pct == null ? null : `${pct(r.delta7Pct)} vs 7-day`}
                subColor={deltaToneColor(r.delta7Pct)}
              />
            </Td>
            <Td align="right" mono size="lg">{percent(r.sharePct)}</Td>
            <Td align="right" mono size="lg">{percent(r.shr7Pct)}</Td>
            <Td align="right" mono size="lg">{percent(r.webYestPct)}</Td>
          </Tr>
        ))}
      </Table>
      <Note>{windowNote(m.window7)}</Note>
    </div>
  )
}

// ── inventory family ─────────────────────────────────────────────────────────

interface WcMetric {
  metric: string
  yest: number | null
  avg7: number | null
  lastMo: number | null
  targetLabel: string
  fmt: "inr" | "pct" | "days" | "x"
  sub: string
}
interface InventoryModel {
  latest: string
  prevDay: string
  bandCaption?: string
  hero?: { rate: number; deltaPp: number; pairs: number; ranged: number; target: number }
  metrics: WcMetric[]
  misses: Array<{
    sku: string
    store: string
    status: string
    age: string
    demandPerDay: number
    exposure: number
    move: number
  }>
}

/** A metric prints by its own declared format — never guessed from the value. */
function byFmt(v: number | null | undefined, fmt: WcMetric["fmt"]): string {
  if (v == null) return "—"
  if (fmt === "inr") return inr(v)
  if (fmt === "pct") return `${v.toFixed(1)}%`
  if (fmt === "days") return `${Math.round(v)}d`
  return `${v.toFixed(2)}x`
}

function InventoryHealth({ m }: { m: InventoryModel }): ReactElement {
  return (
    <div>
      {m.hero && (
        <div className="mb-2.5 text-[12.5px]" style={{ color: "var(--ink)" }}>
          <span className="num font-semibold text-[15px]">{percent(m.hero.rate)}</span> in-stock —{" "}
          <span style={{ color: deltaToneColor(m.hero.deltaPp) }}>{pct(m.hero.deltaPp)}pp</span>, on{" "}
          {count(m.hero.pairs)} ranged pairs against a {percent(m.hero.target)} target.
        </div>
      )}
      <Table head={["Metric", "Yesterday", "7-day avg", "Last month", "Target"]}>
        {(m.metrics ?? []).map((k) => (
          <Tr key={k.metric}>
            <Td size="lg" emphasis>
              {k.metric}
              {k.sub && (
                <div className="text-[10.5px] font-normal leading-none mt-0.5" style={{ color: "var(--mut2)" }}>
                  {k.sub}
                </div>
              )}
            </Td>
            <Td align="right" mono size="lg">{byFmt(k.yest, k.fmt)}</Td>
            <Td align="right" mono size="lg">{byFmt(k.avg7, k.fmt)}</Td>
            <Td align="right" mono size="lg">{byFmt(k.lastMo, k.fmt)}</Td>
            <Td align="right" mono size="lg">{k.targetLabel}</Td>
          </Tr>
        ))}
      </Table>
      <Note>{m.bandCaption ?? `Against ${m.prevDay}.`}</Note>
    </div>
  )
}

function InventoryMisses({ m }: { m: InventoryModel }): ReactElement {
  return (
    <div>
      <Table head={["What's missing", "Status", "Age", "Demand / day", "Exposure"]}>
        {(m.misses ?? []).map((r, i) => (
          <Tr key={`${r.sku}-${r.store}-${i}`}>
            <Td size="lg" emphasis>
              {r.sku}
              <div className="text-[10.5px] font-normal leading-none mt-0.5" style={{ color: "var(--mut2)" }}>
                {r.store}
              </div>
            </Td>
            <Td align="right" mono size="lg">{r.status}</Td>
            <Td align="right" mono size="lg">{r.age}</Td>
            <Td align="right" mono size="lg">{count(r.demandPerDay)}</Td>
            <Td align="right" size="lg">
              <MetricCell
                size="lg"
                main={money(r.exposure)}
                sub={r.move ? `${count(r.move)} to move` : null}
              />
            </Td>
          </Tr>
        ))}
      </Table>
      <Note>Ranked by what the miss is costing, on {m.latest}.</Note>
    </div>
  )
}

// ── the registry slice ───────────────────────────────────────────────────────

type Card = (props: { model: unknown }) => ReactElement

export const REGISTRY_CARDS: Record<string, Card> = {
  "live:network-now": ({ model }) => <LiveNetworkNow m={model as LiveNetworkModel} />,
  "live:every-store": ({ model }) => <EveryStoreStatus m={model as EveryStoreStatusModel} />,
  "brief:scorecard": ({ model }) => <BriefScorecard m={model as MorningBriefScorecardModel} />,
  "product:health": ({ model }) => <ProductHealth m={model as ProductModel} />,
  "product:maturity": ({ model }) => <ProductMaturity m={model as ProductModel} />,
  "product:contributors": ({ model }) => (
    <ContribTable rows={(model as ProductModel).topContrib} note="Yesterday's biggest sellers." />
  ),
  "product:gainers": ({ model }) => (
    <ContribTable rows={(model as ProductModel).gainers} note="Biggest movers up against their own seven-day share." />
  ),
  "product:decliners": ({ model }) => (
    <ContribTable rows={(model as ProductModel).decliners} note="Biggest movers down against their own seven-day share." />
  ),
  "product:category": ({ model }) => <ProductCategory m={model as ProductModel} />,
  "inventory:health": ({ model }) => <InventoryHealth m={model as InventoryModel} />,
  "inventory:misses": ({ model }) => <InventoryMisses m={model as InventoryModel} />,
}
