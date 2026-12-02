/**
 * Products & Drops (Product Catalogue) board — vizKind renderers.
 *
 * Faithful port of the signed-off mockup (scripts/build_board_product.py →
 * board_product_2.html). Every number comes from the v3 universe via
 * /api/v3/product/* (api-v3.ts hooks) — the SAME universe as the Sales board,
 * never the flat-CSV one. Design law: docs/BOARD-DESIGN-GUIDELINES.md and the
 * component vocabulary (stat_band, sectioned_table, …). Numbers follow the
 * founder grammar: Indian ₹ format, ≤2 decimals, colour only past a threshold.
 *
 * Cards are added one at a time as their endpoint lands. Live:
 *   - prod-stat-band     → ProdStatBandTile   (component: stat_band)
 *   - prod-catalog-pulse → ProdCatalogPulseTile (component: sectioned_table)
 */
import { useState } from "react"
import { dayRowLabel } from "../lib/dates"
import type { ReactNode } from "react"
import {
  DataTable,
  Th,
  Td,
  Tr,
  TileLoading,
  TileError,
  StatusBadge,
  inr,
  num,
  pct,
  type StatusTone,
} from "@/features/boards/components/BoardChrome"
import {
  useV3ProductCatalog,
  useV3ProductTopSellers,
  useV3ProductWinnersLosers,
  useV3ProductSkuMaturity,
  useV3ProductAttributes,
  useV3ProductDemandCalendar,
  type V3PulseRow,
  type V3CatalogTargets,
  type V3TopSellerRow,
  type V3WinnerRow,
  type V3Quad,
  type V3CohortRow,
  type V3AgeRow,
  type V3AttrTable,
  type V3OccDrill,
  type V3CalAheadRow,
  type V3CalBehindRow,
} from "../api-v3"
import {
  TileControls,
  Segmented,
  SkuCell,
  bandColor,
  floorColor,
} from "@/features/boards/components/TableGrammar"
import { RankedActionList } from "@/features/boards/components/renderers/RankedActionList"
import { StatBand } from "@/features/boards/components/renderers/StatBand"
import { SummaryQueue } from "@/features/boards/components/renderers/SummaryQueue"
import { RowDrillPanel } from "@/features/boards/components/renderers/RowDrillPanel"
import { DualTable } from "@/features/boards/components/renderers/DualTable"
import { markPlainRow } from "@/features/boards/components/table-sort-grammar"
import { SectionedTable, type TableSection } from "@/features/boards/components/renderers/SectionedTable"
import { FacetedTable } from "@/features/boards/components/renderers/FacetedTable"
import { useBrandCopyConditions, useHasPhysicalStores, useMetricAvailable } from "@/features/boards/capabilities"
import { OverallNote, useMetaChannelModel, type SalesChannelModel } from "@/features/boards/channels"

/**
 * A channel picker's options as this brand sees them (channel model,
 * docs/features/boards.md "Channels"): all three in legacy mode; no "Retail"
 * for a brand with no physical stores (hidden, never a ₹0 pane); and for a
 * ONE-channel brand only Overall — the tile then draws no switch at all
 * (`chanOpts.length < 2`) and shows the model's note naming the channel.
 */
function useChannelOptions<T extends readonly (readonly [string, string])[]>(
  opts: T,
): { opts: T; model: SalesChannelModel } {
  const hasStores = useHasPhysicalStores()
  const model = useMetaChannelModel()
  const online = model.channels.filter((c) => c.kind === "online")
  let out = hasStores ? [...opts] : opts.filter(([k]) => k !== "physical")
  if (model.overallNote) out = out.slice(0, 1)
  else if (online.length > 1) out = out.map(([k, l]) => [k, k === "online" ? "All online" : l] as const)
  return { opts: out as unknown as T, model }
}

// Colour only past a threshold (guideline A3 / build_board_product.dcls):
// amber ≤ −3%, red ≤ −8%, green ≥ +5%, else ink.
function deltaColor(v?: number | null): string | undefined {
  if (v == null) return undefined
  if (v <= -8) return "var(--neg)"
  if (v <= -3) return "var(--warn)"
  if (v >= 5) return "var(--pos)"
  return undefined
}
function fixed(v: unknown, digits: number): string {
  const number = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(number) ? number.toFixed(digits) : "—"
}
function signed(v: unknown, d = 1): string {
  const text = fixed(v, d)
  if (text === "—") return text
  const number = typeof v === "number" ? v : Number(v)
  // A real minus sign (U+2212), as pct() and every other tile writes it.
  return `${number >= 0 ? "+" : ""}${text.replace("-", "−")}%`
}
function fixedPct(v: unknown, digits: number): string {
  const text = fixed(v, digits)
  return text === "—" ? text : `${text}%`
}

// ── prod-stat-band (component: stat_band) ───────────────────────────────────────

export function ProdStatBandTile() {
  const hasStores = useHasPhysicalStores()
  const q = useV3ProductCatalog()
  if (q.isLoading) return <TileLoading rows={2} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!
  const sb = d.statBand
  // A brand has no catalogue targets of its own (targets null): the figures
  // stand without a verdict colour or a "target" line — never the design
  // partner's 11-store numbers.
  const t = d.targets
  const tgtPct = t ? (d.isWeekend ? t.pctSoldWeekend : t.pctSoldWeekday) : null
  const pctSold = sb.pctSold.value
  const pctTone =
    pctSold == null || tgtPct == null ? undefined : pctSold >= tgtPct ? "var(--pos)" : pctSold >= tgtPct - 5 ? "var(--warn)" : "var(--neg)"
  const n80 = sb.skusTo80.value
  const n80Tone = !t ? undefined : n80 >= t.skusTo80 ? "var(--pos)" : n80 >= 45 ? "var(--warn)" : "var(--neg)"
  const ns = sb.newSkuShare.value
  const nsTone = !t ? undefined : ns >= t.newSkuShare[0] && ns <= t.newSkuShare[1] ? "var(--pos)" : "var(--warn)"

  return (
    <StatBand
      cards={[
        {
          label: "Sales · yesterday",
          value: inr(sb.sales.value),
          change: sb.sales.vs == null ? "no forecast for this day" : `${signed(sb.sales.vs)} vs expected`,
          changeTone: deltaColor(sb.sales.vs) ?? "var(--mut)",
          foot: hasStores ? `retail ${inr(sb.sales.retail)} · web ${inr(sb.sales.web)}` : undefined,
          valueTone: deltaColor(sb.sales.vs),
        },
        {
          label: "% of catalog sold",
          value: pctSold == null ? "—" : pct(pctSold, 0).replace("+", ""),
          change: `${num(sb.pctSold.active)} of ${num(sb.pctSold.ranged)} ranged${tgtPct != null ? ` · target ≥${tgtPct}% on a ${d.isWeekend ? "weekend" : "weekday"}` : ""}`,
          changeTone: "var(--mut)",
          valueTone: pctTone,
        },
        {
          label: "SKUs to 80%",
          value: num(n80),
          change: `SKUs carrying 80% of sales${t ? ` · target ≥${t.skusTo80}` : ""}`,
          changeTone: "var(--mut)",
          valueTone: n80Tone,
        },
        {
          label: "New-SKU share",
          value: pct(ns, 0).replace("+", ""),
          change: `of sales, ≤30d-old SKUs${t ? ` · target ${t.newSkuShare[0]}–${t.newSkuShare[1]}%` : ""}`,
          changeTone: "var(--mut)",
          foot: ns === 0 ? `newest SKU is ${sb.newSkuShare.newestAgeDays}d old — genuinely, not missing` : undefined,
          valueTone: nsTone,
        },
      ]}
    />
  )
}

// ── prod-catalog-pulse (component: sectioned_table) ─────────────────────────────

const PULSE_CHANNELS = [
  ["all", "Overall"],
  ["physical", "Retail"],
  ["online", "Website"],
] as const

/**
 * One pulse row. Colour is a verdict against the board's own targets, the same
 * numbers the Catalogue-health pulse card judges against (product-health.ts).
 *
 * It is only applied where the target's DEFINITION holds. "≥30% of ranged SKUs
 * sold" is a per-DAY expectation, and % sold / SKUs-to-80 both climb mechanically
 * with window length — over 30 days almost everything sells at least once, so a
 * 30-day row reads ~100% and would paint green on every board forever. Judging a
 * window figure against a daily target is a false verdict, so aggregate rows
 * leave those two uncoloured. New-SKU share is a share OF SALES, window-independent,
 * so it is judged on every row.
 */
function PulseRow({ r, t }: { r: V3PulseRow; t: V3CatalogTargets | null }) {
  const sales = r.perDay && r.days ? r.sales / r.days : r.sales
  return (
    <Tr>
      <Td>
        {dayRowLabel(r.label)}
        {r.note && <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>{r.note}</div>}
      </Td>
      <Td align="right">
        <div className="num text-[13px] leading-tight">
          {inr(sales)}
          {r.perDay ? "/d" : ""}
        </div>
        <div className="text-[10.5px] leading-snug" style={{ color: deltaColor(r.vs) ?? "var(--mut2)" }}>
          {r.vs == null ? "—" : `${signed(r.vs)} vs expected`}
        </div>
      </Td>
      <Td align="right" mono>{num(r.active)}</Td>
      <Td align="right" mono style={{ color: t && r.isDay ? floorColor(r.pctSold, r.isWeekend ? t.pctSoldWeekend : t.pctSoldWeekday) : undefined }}>
        {r.pctSold == null ? "—" : pct(r.pctSold, 0).replace("+", "")}
      </Td>
      <Td align="right" mono style={{ color: t && r.isDay ? floorColor(r.n80, t.skusTo80) : undefined }}>
        {num(r.n80)}
      </Td>
      <Td align="right" mono style={{ color: t ? bandColor(r.newSkuShare, t.newSkuShare[0], t.newSkuShare[1]) : undefined }}>
        {pct(r.newSkuShare, 0).replace("+", "")}
      </Td>
    </Tr>
  )
}
// Hook-free, returns one row — lets the table grammar read its cells for header sort.
markPlainRow(PulseRow)

export function ProdCatalogPulseTile() {
  const [chan, setChan] = useState<"all" | "physical" | "online">("all")
  const { opts: chanOpts, model: chanModel } = useChannelOptions(PULSE_CHANNELS)
  const q = useV3ProductCatalog()
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const pane = q.data!.pulse[chan]
  const t = q.data!.targets

  return (
    <SectionedTable
      colSpan={6}
      control={
        chanOpts.length > 1 ? (
          <TileControls label="Channel">
            <Segmented value={chan} options={chanOpts} onPick={setChan} />
          </TileControls>
        ) : (
          <OverallNote model={chanModel} className="px-4 md:px-5 pt-2 pb-1 text-[11px]" />
        )
      }
      head={
        <>
          <Th>Window</Th>
          <Th align="right">Sales</Th>
          <Th align="right">Active SKUs</Th>
          <Th align="right">% sold / ranged</Th>
          <Th align="right">SKUs to 80%</Th>
          <Th align="right">New-SKU share</Th>
        </>
      }
      rows={pane.daily}
      renderRow={(r) => <PulseRow key={r.label} r={r} t={t} />}
      sections={[
        {
          id: "agg",
          defaultOpen: true,
          collapsible: false,
          plainHeader: true,
          title: "Averages & totals",
          rows: pane.aggregates,
          renderRow: (r) => <PulseRow key={r.label} r={r} t={t} />,
        },
      ]}
    />
  )
}

// ── prod-top-sellers (component: ranked_action_list) ────────────────────────────

const TS_RANKS = [
  ["yday", "Yesterday"],
  ["d7", "7d"],
  ["d30", "30d"],
] as const
const TS_CHANS = [
  ["all", "All"],
  ["physical", "Retail"],
  ["online", "Website"],
] as const
const TS_PAGE = 10

export function ProdTopSellersTile() {
  const [rank, setRank] = useState<"yday" | "d7" | "d30">("yday")
  const [chan, setChan] = useState<"all" | "physical" | "online">("all")
  const { opts: chanOpts, model: chanModel } = useChannelOptions(TS_CHANS)
  // One-channel brand: web share is 100% on every row — not drawn.
  const showWeb = !chanModel.overallNote
  const q = useV3ProductTopSellers()
  if (q.isLoading) return <TileLoading rows={10} />
  if (q.isError) return <TileError error={q.error} />
  const pane = q.data!.panes[`${rank}|${chan}`]

  const row = (r: V3TopSellerRow) => (
    <Tr key={r.rank}>
      <Td><span className="num" style={{ color: "var(--mut2)" }}>{r.rank}</span></Td>
      <Td>
        <SkuCell name={r.name} image={r.image} subtitle={r.cat} />
      </Td>
      <Td align="right" mono>{num(r.unitsYest)}</Td>
      <Td align="right" mono>{pct(r.pctUnits, 2).replace("+", "")}</Td>
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{num(r.u7)}</Td>
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{num(r.u30)}</Td>
      {showWeb && <Td align="right" mono>{r.webShare == null ? "—" : pct(r.webShare, 0).replace("+", "")}</Td>}
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.price == null ? "—" : inr(r.price)}</Td>
    </Tr>
  )

  return (
    <RankedActionList
      key={`${rank}|${chan}`}
      rows={pane.rows}
      renderRow={row}
      control={
        <>
          <TileControls>
            <Segmented value={rank} options={TS_RANKS} onPick={setRank} />
            {chanOpts.length > 1 && <Segmented value={chan} options={chanOpts} onPick={setChan} />}
          </TileControls>
          <OverallNote model={chanModel} className="px-4 md:px-5 pt-2 pb-1 text-[11px]" />
        </>
      }
      head={
        <>
          <Th align="left">#</Th>
          <Th>SKU</Th>
          <Th align="right">Units · yest</Th>
          <Th align="right">% of units</Th>
          <Th align="right">7d</Th>
          <Th align="right">30d</Th>
          {showWeb && <Th align="right">Web share</Th>}
          <Th align="right">Unit price</Th>
        </>
      }
      paging={{ perPage: TS_PAGE, total: pane.nSelling }}
      totalRow={
        <tr style={{ borderTop: "2px solid var(--rule2)" }}>
          <td />
          <td className="text-[13px] font-semibold px-3 py-[9px] first:pl-5">
            Average per selling SKU
            <div className="text-[10.5px] font-normal" style={{ color: "var(--mut2)" }}>across all {pane.nSelling} SKUs active in this window</div>
          </td>
          <td className="num text-[13px] font-semibold text-right px-3 py-[9px]">{fixed(pane.average.unitsYest, 1)}</td>
          <td className="num text-[13px] font-semibold text-right px-3 py-[9px]">{fixedPct(pane.average.pctUnits, 2)}</td>
          <td className="num text-[13px] font-semibold text-right px-3 py-[9px]">{fixed(pane.average.u7, 1)}</td>
          <td className="num text-[13px] font-semibold text-right px-3 py-[9px]">{fixed(pane.average.u30, 1)}</td>
          {showWeb && <td className="num text-[13px] font-semibold text-right px-3 py-[9px]">{pct(pane.average.webShare, 0).replace("+", "")}</td>}
          <td className="num text-[13px] font-semibold text-right px-3 py-[9px] last:pr-5">{inr(pane.average.price)}*</td>
        </tr>
      }
    />
  )
}

// ── prod-winners-losers (component: sectioned_table, band / quad modes) ──────────

const QUAD_TONE: Record<V3Quad, StatusTone> = {
  Winner: "positive",
  Emerging: "positive",
  Protect: "warning",
  "Exit?": "negative",
  Steady: "neutral",
  Dormant: "negative",
}
const QUAD_NOTE: Record<V3Quad, string> = {
  Winner: "high contribution + accelerating",
  Protect: "high contribution + declining — investigate before touching price",
  Emerging: "low contribution + accelerating",
  "Exit?": "low contribution + declining",
  Steady: "inside their band — the quiet majority",
  Dormant: "0 sales for 30d+ while ranged — chronic non-sellers",
}
const WL_QUADS: V3Quad[] = ["Winner", "Protect", "Emerging", "Exit?", "Steady", "Dormant"]
const WL_WINDOWS = [
  ["yday", "Yesterday"],
  ["d7", "7d"],
  ["d30", "30d"],
] as const

function WlRow({ r, win, split = true, gm = true }: { r: V3WinnerRow; win: "yday" | "d7" | "d30"; split?: boolean; gm?: boolean }) {
  const v = r.vel[win]
  return (
    <tr style={{ borderTop: "1px solid var(--rule)" }}>
      <Td>
        <SkuCell name={r.name} image={r.image} subtitle={r.cat} />
      </Td>
      <Td><StatusBadge tone={QUAD_TONE[r.quad]}>{r.quad}</StatusBadge></Td>
      <Td align="right" mono style={{ color: v == null ? "var(--mut2)" : v > 0 ? "var(--pos)" : v < 0 ? "var(--neg)" : undefined }}>
        {signed(v)}
      </Td>
      <Td align="right" mono>{inr(r.s30)}</Td>
      {split && <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.split}</Td>}
      <Td align="right" mono>{pct(r.contrib, 1).replace("+", "")}</Td>
      {gm && <Td align="right" mono>{pct(r.gmContrib, 1).replace("+", "")}</Td>}
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.price == null ? "—" : inr(r.price)}</Td>
    </tr>
  )
}
// Hook-free, returns one row — lets the table grammar read its cells for header sort.
markPlainRow(WlRow)

export function ProdWinnersLosersTile() {
  // No "Retail / web" split for a brand with no physical stores — every row
  // would read 0 / 100.
  const split = useHasPhysicalStores()
  // GM contribution needs unit costs: without them gross profit IS sales and
  // the column repeats Contrib under a margin label (PilotStore, 4-Oct-2026).
  const gm = useMetricAvailable()("v4_trading_day.gross_margin_pct")
  const [quadSel, setQuadSel] = useState<"band" | V3Quad>("band")
  const [win, setWin] = useState<"yday" | "d7" | "d30">("yday")
  const q = useV3ProductWinnersLosers()
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const rows = q.data!.rows
  const byQuad = (quad: V3Quad) => rows.filter((r) => r.quad === quad).sort((a, b) => b.s30 - a.s30)
  const accel = [...byQuad("Winner"), ...byQuad("Emerging")].sort((a, b) => b.s30 - a.s30)
  const decl = [...byQuad("Protect"), ...byQuad("Exit?")].sort((a, b) => b.s30 - a.s30)

  const quadOpts: [("band" | V3Quad), string][] = [
    ["band", `Band-breakers · ${accel.length + decl.length}`],
    ...WL_QUADS.map((k) => [k, `${k} · ${byQuad(k).length}`] as ["band" | V3Quad, string]),
  ]

  // Band mode = two collapsible sections (accel / decl); a quad mode = one fixed
  // section of that quadrant. Both draw through the generic SectionedTable.
  const sections: TableSection<V3WinnerRow>[] =
    quadSel === "band"
      ? [
          {
            id: "accel",
            defaultOpen: false,
            collapsible: accel.length > 5,
            title: `Accelerating · ${accel.length} SKUs rising past their forecast band`,
            noteText: `top 5 shown · + for all ${accel.length}`,
            rows: accel,
            renderRow: (r) => <WlRow key={r.sku} r={r} win={win} split={split} gm={gm} />,
          },
          {
            id: "decl",
            defaultOpen: false,
            collapsible: decl.length > 5,
            title: `Declining · ${decl.length} SKUs falling past their forecast band`,
            noteText: `top 5 shown · + for all ${decl.length}`,
            rows: decl,
            renderRow: (r) => <WlRow key={r.sku} r={r} win={win} split={split} gm={gm} />,
          },
        ]
      : [
          {
            id: "quad",
            defaultOpen: true,
            collapsible: false,
            title: `${quadSel} · ${byQuad(quadSel).length}`,
            noteText: QUAD_NOTE[quadSel],
            rows: byQuad(quadSel),
            renderRow: (r) => <WlRow key={r.sku} r={r} win="d30" split={split} gm={gm} />,
          },
        ]

  return (
    <SectionedTable
      colSpan={6 + (split ? 1 : 0) + (gm ? 1 : 0)}
      control={
        <TileControls>
          <Segmented value={quadSel} options={quadOpts} onPick={setQuadSel} />
          {quadSel === "band" && <Segmented value={win} options={WL_WINDOWS} onPick={setWin} />}
        </TileControls>
      }
      head={
        <>
          <Th>SKU</Th>
          <Th>Quadrant</Th>
          <Th align="right">Δ velocity</Th>
          <Th align="right">Sales 30d</Th>
          {split && <Th align="right">Retail / web</Th>}
          <Th align="right">Contrib</Th>
          {gm && <Th align="right">GM contrib</Th>}
          <Th align="right">Unit price</Th>
        </>
      }
      sections={sections}
    />
  )
}

// ── prod-sku-maturity (component: dual_table) ───────────────────────────────────

const AGE_BUCKETS: [string, string][] = [
  ["d1", "<1 day"],
  ["new", "1–7 days"],
  ["m1", "8–15 days"],
  ["m2", "16–30 days"],
  ["old", "Over 30 days"],
]
const MAT_CHANS = [
  ["all", "Overall"],
  ["physical", "Retail"],
  ["online", "Website"],
] as const

function mp(v: number | null | undefined): string {
  return v == null ? "—" : pct(v, 0).replace("+", "")
}

function CohortRow({ r, whole, web = true }: { r: V3CohortRow; whole?: boolean; web?: boolean }) {
  return (
    <tr style={whole ? { borderTop: "1px solid var(--rule2)", background: "var(--hov)" } : { borderTop: "1px solid var(--rule)" }}>
      <Td style={whole ? { fontWeight: 600 } : undefined}>
        {r.label}
        <div className="text-[10.5px] font-normal" style={{ color: "var(--mut2)" }}>{r.note}</div>
      </Td>
      <Td align="right" mono style={whole ? { fontWeight: 600 } : undefined}>{num(r.n)}</Td>
      <Td align="right" mono>{mp(r.d0)}</Td>
      <Td align="right" mono>{mp(r.d5)}</Td>
      <Td align="right" mono>{mp(r.d15)}</Td>
      <Td align="right" mono>{mp(r.d30)}</Td>
      <Td align="right" mono>{mp(r.till)}</Td>
      {web && <Td align="right" mono>{mp(r.web)}</Td>}
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.price == null ? "—" : inr(r.price)}</Td>
      <Td style={{ color: "var(--mut)", whiteSpace: "normal", fontSize: 11.5, minWidth: 150 }}>{r.read ?? ""}</Td>
    </tr>
  )
}
// Hook-free, returns one row — lets the table grammar read its cells for header sort.
markPlainRow(CohortRow)

function AgeRow({ r, web = true }: { r: V3AgeRow; web?: boolean }) {
  return (
    <Tr>
      <Td>
        {dayRowLabel(r.win)}
        {r.note && <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>{r.note}</div>}
      </Td>
      {AGE_BUCKETS.map(([key]) => (
        <Td key={key} align="right" mono>{mp(r.buckets[key])}</Td>
      ))}
      {web && <Td align="right" mono style={{ color: "var(--mut2)" }}>{mp(r.webShare)}</Td>}
    </Tr>
  )
}
// Hook-free, returns one row — lets the table grammar read its cells for header sort.
markPlainRow(AgeRow)

export function ProdSkuMaturityTile() {
  const [chan, setChan] = useState<"all" | "physical" | "online">("all")
  const { opts: chanOpts, model: chanModel } = useChannelOptions(MAT_CHANS)
  const showWeb = !chanModel.overallNote
  const q = useV3ProductSkuMaturity()
  if (q.isLoading) return <TileLoading rows={6} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!
  const pane = d.panes[chan]

  return (
    <DualTable
      control={
        chanOpts.length > 1 ? (
          <TileControls label="Channel">
            <Segmented value={chan} options={chanOpts} onPick={setChan} />
          </TileControls>
        ) : (
          <OverallNote model={chanModel} className="px-4 md:px-5 pt-2 pb-1 text-[11px]" />
        )
      }
      tables={[
        {
          head: (
            <>
              <Th>Launch cohort</Th>
              <Th align="right">SKUs</Th>
              <Th align="right">Sold by D0</Th>
              <Th align="right">D5</Th>
              <Th align="right">D15</Th>
              <Th align="right">D30</Th>
              <Th align="right">Till date</Th>
              {showWeb && <Th align="right">Web share</Th>}
              <Th align="right">Avg unit price</Th>
              <Th>Read</Th>
            </>
          ),
          body: (
            <>
              <CohortRow r={pane.whole} whole web={showWeb} />
              {pane.cohorts.map((r) => <CohortRow key={r.label} r={r} web={showWeb} />)}
            </>
          ),
        },
        {
          caption: (
            <div className="px-4 md:px-5 pt-3.5 pb-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>
              New-SKU contribution by age · share of that window&rsquo;s units from SKUs of that age, then web&rsquo;s share of the same window
            </div>
          ),
          head: (
            <>
              <Th>Window</Th>
              {AGE_BUCKETS.map(([key, label]) => (
                <Th key={key} align="right">{label}</Th>
              ))}
              {showWeb && <Th align="right">Web share</Th>}
            </>
          ),
          body: <>{pane.ageRows.map((r) => <AgeRow key={r.win} r={r} web={showWeb} />)}</>,
        },
      ]}
    />
  )
}

// ── prod-attributes (component: sectioned_table, faceted per dimension) ─────────

const ATTR_CHANS = [
  ["count", "Count"],
  ["value", "Value"],
] as const

export function ProdAttributesTile() {
  const [mode, setMode] = useState<"count" | "value">("count")
  // No Inventory & Cash = no reliable stock: the index (sales share ÷ stock
  // share) is blank on every row, so its column is not drawn.
  const showIndex = !useBrandCopyConditions().noInventory
  const q = useV3ProductAttributes()
  if (q.isLoading) return <TileLoading rows={10} />
  if (q.isError) return <TileError error={q.error} />
  const tables = q.data!.dims[mode]

  return (
    <FacetedTable
      mode={mode}
      dims={tables}
      showIndex={showIndex}
      control={
        <TileControls>
          <Segmented value={mode} options={ATTR_CHANS} onPick={setMode} />
        </TileControls>
      }
      head={
        <>
          <Th>Value</Th>
          <Th align="right">Units · yest</Th>
          <Th align="right">Share · yest</Th>
          <Th align="right">7d</Th>
          <Th align="right">15d</Th>
          <Th align="right">30d</Th>
          <Th align="right">Units · 30d</Th>
          <Th align="right">Sales · 30d</Th>
          {showIndex && <Th align="right">Index</Th>}
        </>
      }
    />
  )
}

// ── prod-calendar-ahead / prod-calendar-behind (component: row_drill_panel) ──────

const TONE_MAP: Record<string, StatusTone> = { neg: "negative", warn: "warning", mut: "neutral" }
const sgn = (v: number | null | undefined, d = 0) => signed(v, d)

function DetailBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-[10px] p-3" style={{ background: "var(--bg)", border: "1px solid var(--rule)" }}>
      <div className="text-[11px] font-semibold mb-2" style={{ color: "var(--mut2)" }}>{title}</div>
      {children}
    </div>
  )
}

function OccDrill({ drill, workedTitle }: { drill: V3OccDrill; workedTitle: string }) {
  if (drill.cohort) {
    const c = drill.cohort
    return (
      <div className="p-3.5">
        <DetailBlock title="Cohort">
          <div className="flex justify-between text-[12px] py-0.5"><span>SKUs in drop</span><span className="num">{num(c.skus)}</span></div>
          <div className="flex justify-between text-[12px] py-0.5"><span>Units planned (drop buy)</span><span className="num">{num(c.planned)}</span></div>
          <div className="flex justify-between text-[12px] py-0.5"><span>Units sold, network-wide</span><span className="num">{num(c.sold)}</span></div>
          <div className="text-[10.5px] mt-1.5" style={{ color: "var(--mut2)" }}>These SKUs pre-date the drop and keep selling through normal channels — the ratio is not a sell-through rate.</div>
        </DetailBlock>
      </div>
    )
  }
  const cats = drill.cats ?? []
  const bars = drill.rampBars ?? []
  return (
    <div className="p-3.5 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(200px, 100%), 1fr))" }}>
      <DetailBlock title={workedTitle}>
        {cats.map((c) => (
          <div key={c.name} className="flex justify-between text-[12px] py-0.5">
            <span>{c.name}</span>
            <span className="num" style={{ color: c.uplift >= 0 ? "var(--pos)" : "var(--neg)" }}>{sgn(c.uplift)}</span>
          </div>
        ))}
      </DetailBlock>
      <DetailBlock title="What worked · top SKUs">
        {(drill.topSkus ?? []).map((s) => (
          <div key={s.name} className="flex justify-between text-[12px] py-0.5"><span>{s.name}</span><span className="num" style={{ color: "var(--pos)" }}>{num(s.units)} units</span></div>
        ))}
      </DetailBlock>
      <DetailBlock title="Demand ramp · uplift vs baseline by T-day">
        <div className="flex items-end gap-2.5" style={{ height: 68 }}>
          {bars.map((b) => (
            <div key={b.t} className="flex flex-col items-center gap-1 justify-end">
              <span className="text-[9px] num" style={{ color: b.v >= 0 ? "var(--pos)" : "var(--mut2)" }}>{sgn(b.v)}</span>
              <div style={{ width: 20, height: Math.max(4, b.h), background: "var(--s1)", borderRadius: 3 }} />
              <span className="text-[9px]" style={{ color: "var(--mut2)" }}>{b.t}</span>
            </div>
          ))}
        </div>
        <div className="text-[10.5px] mt-2" style={{ color: "var(--mut2)" }}>Baseline = average daily sales in the 14 days before the window opened.</div>
      </DetailBlock>
      {drill.prepare?.leadCat && (
        <DetailBlock title="Prepare this year">
          <div className="text-[12px] leading-relaxed">
            <span style={{ color: "var(--acc)" }}>→ </span>
            Lead weighting with {drill.prepare.leadCat} ({sgn(drill.prepare.leadUplift)} last time) — check current stock ahead of the ramp.
          </div>
        </DetailBlock>
      )}
    </div>
  )
}

export function ProdCalendarAheadTile() {
  const q = useV3ProductDemandCalendar()
  if (q.isLoading) return <TileLoading rows={6} />
  if (q.isError) return <TileError error={q.error} />
  const rows = q.data!.ahead
  return (
    <RowDrillPanel
      colSpan={6}
      rows={rows}
      canDrill={(r: V3CalAheadRow) => !!r.drill}
      head={
        <>
          <Th>In</Th>
          <Th>Occasion</Th>
          <Th>Ramp starts</Th>
          <Th>Last comparable</Th>
          <Th>What worked</Th>
          <Th>Signal</Th>
        </>
      }
      renderRow={(r: V3CalAheadRow) => (
        <>
          <Td mono>{r.daysOut}d</Td>
          <Td>{r.name}<div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>peak {r.peak}</div></Td>
          <Td mono>{r.rampStarts}</Td>
          <Td style={{ color: "var(--mut2)" }}>{r.lastComparable}</Td>
          <Td style={{ whiteSpace: "normal", minWidth: 170, fontSize: 12 }}>{r.whatWorked}</Td>
          <Td><StatusBadge tone={TONE_MAP[r.signalTone]}>{r.signal}</StatusBadge></Td>
        </>
      )}
      renderDrill={(r: V3CalAheadRow) => <OccDrill drill={r.drill!} workedTitle="What worked · categories" />}
    />
  )
}

export function ProdCalendarBehindTile() {
  const q = useV3ProductDemandCalendar()
  if (q.isLoading) return <TileLoading rows={5} />
  if (q.isError) return <TileError error={q.error} />
  const rows = q.data!.behind
  return (
    <RowDrillPanel
      colSpan={6}
      rows={rows}
      head={
        <>
          <Th>Ended</Th>
          <Th>Event</Th>
          <Th>Type</Th>
          <Th>Demand window</Th>
          <Th>Headline</Th>
          <Th>Status</Th>
        </>
      }
      renderRow={(r: V3CalBehindRow) => (
        <>
          <Td mono>{r.labelWhen}</Td>
          <Td>{r.name}</Td>
          <Td style={{ color: "var(--mut2)" }}>{r.type}</Td>
          <Td mono style={{ fontSize: 12 }}>{r.window}</Td>
          <Td style={{ whiteSpace: "normal", minWidth: 170, fontSize: 12 }}>{r.headline}</Td>
          <Td><StatusBadge tone={TONE_MAP[r.statusTone]}>{r.status}</StatusBadge></Td>
        </>
      )}
      renderDrill={(r: V3CalBehindRow) => <OccDrill drill={r.drill} workedTitle="What actually happened · categories" />}
    />
  )
}

// ── prod-exceptions ("What needs you today", component: summary_queue) ──────────

