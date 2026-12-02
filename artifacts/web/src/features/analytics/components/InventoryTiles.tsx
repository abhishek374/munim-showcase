/**
 * The Inventory & Cash board's viz kinds — one renderer per TileSpec.vizKind.
 *
 * Faithful port of the signed-off mockup `Inventory Board.dc.html`
 * (claude/inventory-board-handoff.md). The mockup's ONE standard, applied on
 * every multi-section card so the board reads as one system:
 *
 *   - A card with sections is ONE <table> with section-header rows, never two
 *     stacked tables. Two tables auto-size their columns independently and
 *     drift out of alignment; one table with <SectionRow> keeps every column
 *     lined up top to bottom. (This is the stock-outs alignment fix.)
 *   - The one collapse affordance is the 15px square +/− outline toggle
 *     (<OutlineToggle>) on the section row — never a "show all" text button.
 *     Collapsed shows the top N; the note says "+ for all M".
 *   - Data cells are NOT bold. Only section rows and the Target row are bold.
 *     The first column carries no special weight anywhere.
 *   - A verdict/recommendation column carries a badge + a short action phrase.
 */
import { useState } from "react"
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
  OutlineToggle,
  IndentTd,
  SkuCell,
  bandColor,
  ceilingColor,
  floorColor,
  TileControls,
  Segmented,
  useSectionDensity,
} from "@/features/boards/components/TableGrammar"
import { SectionedTable, type TableSection } from "@/features/boards/components/renderers/SectionedTable"
import { RankedActionList } from "@/features/boards/components/renderers/RankedActionList"
import { StatBand } from "@/features/boards/components/renderers/StatBand"
import { SummaryQueue } from "@/features/boards/components/renderers/SummaryQueue"
import { ScorecardTable, type ScoreColumn, type ScoreRow } from "@/features/boards/components/renderers/ScorecardTable"
import { MonthlySnapshot, type SnapshotMetric } from "@/features/boards/components/renderers/MonthlySnapshot"
import {
  useV3Meta,
  useV3InventoryStatBand,
  useV3InventoryScorecard,
  useV3InventoryStockouts,
  useV3InventoryTransfers,
  useV3InventoryCover,
  useV3InventoryDeadStock,
  useV3InventoryReturnExposure,
  useV3InventoryIndex,
  useV3InventoryAgeingGmroi,
  type V3InventoryScorecardRow,
  type V3DeadStockRow,
  type V3ReturnExposureRow,
  type V3CoverRow,
} from "../api-v3"

// The table grammar (OutlineToggle, IndentTd, sectionNote, the section machinery,
// and the band/ceiling/floor colour helpers) now lives in the shared
// TableGrammar module + the generic SectionedTable renderer, so every board's
// tiles enforce the same law. The only thing still local is this board's store
// selector, shared by the cover + dead-stock cards.

/** The Store control on the cover / dead-stock cards — physical stores only. */
function StoreSelect({
  storeId,
  onChange,
  stores,
}: {
  storeId: string | undefined
  onChange: (id: string | undefined) => void
  stores: { storeId: string; storeName: string; storeType: string }[]
}) {
  return (
    <TileControls label="Store">
      <select
        value={storeId ?? ""}
        onChange={(e) => onChange(e.target.value || undefined)}
        className="rounded-[9px] border text-[11.5px] px-2 h-[26px]"
        style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
      >
        <option value="">All stores</option>
        {stores.filter((s) => s.storeType === "physical").map((s) => (
          <option key={s.storeId} value={s.storeId}>{s.storeName}</option>
        ))}
      </select>
    </TileControls>
  )
}

// ── inv-stat-band ──────────────────────────────────────────────────────────────

export function InvStatBandTile() {
  const q = useV3InventoryStatBand()
  if (q.isLoading) return <TileLoading rows={2} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const [lo, hi] = d.capitalInStock.targetBand
  const overCover = d.capitalInStock.daysCover != null && d.capitalInStock.daysCover > hi
  const frozenOver = (d.frozenCapital.pctOfStock ?? 0) > d.frozenCapital.target
  const stockoutTone = d.stockoutsOnSellers.count > 0 ? "var(--neg)" : "var(--pos)"
  const ageOver = d.stockAge.avgDays != null && d.stockAge.avgDays > d.stockAge.evergreenTargetDays

  return (
    <StatBand
      cards={[
        {
          label: "Capital in stock · at cost",
          value: inr(d.capitalInStock.value),
          change: d.capitalInStock.daysCover != null ? `${Math.round(d.capitalInStock.daysCover)} days of cover` : "—",
          changeTone: "var(--mut)",
          foot: `target ${lo}–${hi} days${overCover ? " — running heavy" : ""}`,
        },
        {
          label: "Frozen capital",
          value: inr(d.frozenCapital.value),
          change: `${pct(d.frozenCapital.pctOfStock ?? 0, 0).replace("+", "")} of stock · dead + excess`,
          changeTone: frozenOver ? "var(--neg)" : "var(--pos)",
          foot: `perishable ${inr(d.frozenCapital.perishable)} · evergreen ${inr(d.frozenCapital.evergreen)}`,
          valueTone: frozenOver ? "var(--neg)" : undefined,
        },
        {
          label: "Stock age · avg",
          value: d.stockAge.avgDays != null ? `${Math.round(d.stockAge.avgDays)}d` : "—",
          change: `refresh target ${d.stockAge.evergreenTargetDays}d`,
          changeTone: ageOver ? "var(--neg)" : "var(--pos)",
          foot: `evergreen ${d.stockAge.evergreenAvgDays != null ? `${Math.round(d.stockAge.evergreenAvgDays)}d` : "—"} · perishable ${d.stockAge.perishableAvgDays != null ? `${Math.round(d.stockAge.perishableAvgDays)}d` : "—"} (target ${d.stockAge.perishableTargetDays}d)`,
          valueTone: ageOver ? "var(--neg)" : undefined,
        },
        {
          label: "Stock-outs on sellers",
          value: String(d.stockoutsOnSellers.count),
          change: `${inr(d.stockoutsOnSellers.riskPerDay)}/day unserved`,
          changeTone: stockoutTone,
          foot: "SKU×store pairs · 7-day velocity > 0",
          valueTone: stockoutTone,
        },
        {
          label: "Freeable by transfer",
          value: inr(d.freeableByTransfer.value),
          change: `${d.freeableByTransfer.moves} moves · no new spend`,
          changeTone: "var(--pos)",
          foot: "rupees released, ranked below",
          valueTone: "var(--pos)",
        },
      ]}
    />
  )
}

// ── What needs you today: vizKind "actions-today" → ActionsTodayTile (features/actions) ──

// ── inv-scorecard ──────────────────────────────────────────────────────────────

export function InvScorecardTile() {
  const q = useV3InventoryScorecard()
  if (q.isLoading) return <TileLoading rows={6} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!
  const t = d.targets
  const lastMonthIdx = d.months.length - 1

  // Colour thresholds are the design's fixed bars (2 / 8 / 10 / 55–65 / 2.0);
  // the target ROW prints whatever the data carries — kept exactly as the
  // bespoke tile had them.
  const columns: ScoreColumn<V3InventoryScorecardRow>[] = [
    { label: "Stock-out rate", value: (r) => (r.stockoutRatePct == null ? "—" : pct(r.stockoutRatePct)), color: (r, run) => ceilingColor(r.stockoutRatePct, 2, run), target: `≤ ${t.stockoutRatePct}%` },
    { label: "Frozen capital", value: (r) => (r.frozenCapitalPct == null ? "—" : pct(r.frozenCapitalPct)), color: (r, run) => ceilingColor(r.frozenCapitalPct, 8, run), target: `≤ ${t.frozenCapitalPct}%` },
    { label: "Aged %", value: (r) => (r.agedPct == null ? "—" : pct(r.agedPct)), color: (r, run) => ceilingColor(r.agedPct, 10, run), target: `≤ ${t.agedPct}%` },
    { label: "Days of cover", value: (r) => (r.daysCover == null ? "—" : Math.round(r.daysCover)), color: (r, run) => bandColor(r.daysCover, 55, 65, run), target: `${t.daysCover[0]}–${t.daysCover[1]}` },
    { label: "Avg stock age", value: (r) => (r.avgStockAgeDays == null ? "—" : Math.round(r.avgStockAgeDays)), color: (r, run) => ceilingColor(r.avgStockAgeDays, t.avgStockAgeDays, run), target: `≤ ${t.avgStockAgeDays}` },
    { label: "GMROI", value: (r) => (r.gmroi == null ? "—" : r.gmroi.toFixed(1)), color: (r, run) => floorColor(r.gmroi, 2, run), target: `≥ ${t.gmroi.toFixed(1)}` },
  ]

  const rows: ScoreRow<V3InventoryScorecardRow>[] = [
    ...d.weeks.map((r, i) => ({ key: `w${i}`, label: r.label, running: false, data: r })),
    ...d.months.map((r, i) => ({ key: `m${i}`, label: r.label, running: i === lastMonthIdx, data: r })),
  ]

  return <ScorecardTable firstColLabel="Week / month" columns={columns} rows={rows} />
}

// ── inv-stockouts ──────────────────────────────────────────────────────────────

export function InvStockoutsTile() {
  const q = useV3InventoryStockouts("all")
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  type Row = NonNullable<typeof d.out>[number]
  const dataRow = (r: Row, isOut: boolean) => (
    <tr key={`${r.skuId}-${r.storeId}`} style={{ borderTop: "1px solid var(--rule)" }}>
      <IndentTd>
        <SkuCell name={r.name} image={r.image} subtitle={<>{r.category} · {r.storeName}</>} />
      </IndentTd>
      <Td align="right" mono style={{ color: isOut ? "var(--neg)" : undefined }}>{num(r.onHand)}</Td>
      <Td align="right" mono>{r.vel7.toFixed(1)}</Td>
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.vel15.toFixed(1)}</Td>
      <Td align="right" mono style={{ color: isOut ? "var(--neg)" : "var(--warn)" }}>
        {r.cover15 == null ? "0" : r.cover15.toFixed(1)}
      </Td>
      <Td align="right" mono style={{ color: isOut ? "var(--neg)" : "var(--warn)" }}>
        {isOut ? inr(r.riskPerDayInr) : "—"}
      </Td>
      <Td>
        <span className="text-[11.5px]">
          <StatusBadge tone={r.move === "Transfer" ? "positive" : "warning"}>{r.move}</StatusBadge>
          {r.move === "Refill" && r.supplierLeadDays != null ? ` · ${r.supplierLeadDays}d lead` : ""}
        </span>
      </Td>
    </tr>
  )

  const sections: TableSection<Row>[] = [
    {
      id: "out",
      defaultOpen: false,
      rows: d.out ?? [],
      unit: "pairs",
      title: `Out of stock now · ${d.outCount} pairs`,
      notePrefix: `selling SKUs at 0 units in a store · ${inr(d.outTotalRiskPerDayInr)}/day unserved`,
      renderRow: (r) => dataRow(r, true),
    },
    {
      id: "thin",
      defaultOpen: false,
      rows: d.thin ?? [],
      unit: "pairs",
      title: `Thin cover · ${d.thinCount} pairs`,
      notePrefix: `still stocked, under 7 days of cover at 15-day velocity`,
      renderRow: (r) => dataRow(r, false),
    },
  ]

  return (
    <SectionedTable
      colSpan={7}
      head={
        <>
          <Th>SKU · store</Th>
          <Th align="right">On-hand</Th>
          <Th align="right">7d vel</Th>
          <Th align="right">15d vel</Th>
          <Th align="right">Cover</Th>
          <Th align="right">At risk</Th>
          <Th>Move</Th>
        </>
      }
      sections={sections}
    />
  )
}

// ── inv-transfers ──────────────────────────────────────────────────────────────

const TRANSFER_THRESHOLD = 10_000 // moves freeing ≥ this show by default

export function InvTransfersTile() {
  // One big page; the threshold, not a pager, decides what shows first.
  const q = useV3InventoryTransfers(1, 200)
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const row = (r: (typeof d.rows)[number], i: number) => (
    <Tr key={i}>
      <Td><span className="num" style={{ color: "var(--mut2)" }}>{i + 1}</span></Td>
      <Td>
        <SkuCell name={r.name} image={r.image} subtitle={r.category} />
      </Td>
      <Td>{r.fromStoreName} → {r.toStoreName}</Td>
      <Td align="right" mono>{num(r.units)}</Td>
      <Td align="right" mono style={{ color: "var(--warn)" }}>
        {r.srcCoverBefore == null ? "idle" : r.srcCoverBefore.toFixed(0)} → {r.srcCoverAfter == null ? "idle" : r.srcCoverAfter.toFixed(0)}
      </Td>
      <Td align="right" mono>
        {r.dstCoverBefore == null ? "—" : r.dstCoverBefore.toFixed(0)} → {r.dstCoverAfter == null ? "—" : r.dstCoverAfter.toFixed(0)}
      </Td>
      <Td align="right" mono>{r.dstVel15.toFixed(1)}</Td>
      <Td align="right" mono emphasis style={{ color: "var(--pos)" }}>{inr(r.valueReleasedInr)}</Td>
    </Tr>
  )

  return (
    <RankedActionList
      rows={d.rows}
      renderRow={row}
      head={
        <>
          <Th align="left">#</Th>
          <Th>SKU</Th>
          <Th>Move</Th>
          <Th align="right">Units</Th>
          <Th align="right">Source cover</Th>
          <Th align="right">Dest cover</Th>
          <Th align="right">Dest 15d vel</Th>
          <Th align="right">GP freed</Th>
        </>
      }
      fold={{
        measure: (r) => r.valueReleasedInr,
        threshold: TRANSFER_THRESHOLD,
        expandedLabel: `− hide moves under ${inr(TRANSFER_THRESHOLD)}`,
        collapsedLabel: (n) => `+ show ${n} more under ${inr(TRANSFER_THRESHOLD)}`,
      }}
      totalRow={
        <tr style={{ borderTop: "2px solid var(--rule2)", background: "var(--acc-soft, rgba(179,39,27,.09))" }}>
          <td className="text-[13px] font-semibold px-3 py-[9px] first:pl-5" colSpan={7}>
            {d.total} moves · total gross profit recoverable
          </td>
          <td className="text-[13px] whitespace-nowrap px-3 py-[9px] last:pr-5 num font-semibold text-right" style={{ color: "var(--pos)" }}>
            {inr(d.totalValueReleasedInr)}
          </td>
        </tr>
      }
    />
  )
}

// ── inv-cover ──────────────────────────────────────────────────────────────────

const BAND_TONE: Record<string, StatusTone> = { short: "negative", healthy: "neutral", surplus: "warning", aged: "negative" }
const BAND_NOTE: Record<string, string> = {
  short: "below target cover — buy or transfer in",
  healthy: "within the target band",
  surplus: "above target — reduce or transfer out",
  aged: "no recent sale — see dead stock for the verdict",
}
const BAND_ORDER = ["short", "healthy", "surplus", "aged"] as const
function recFromBand(band: string, vel30: number): string {
  if (band === "aged") return "clear"
  if (band === "short") return vel30 > 0 ? "buy" : "hold"
  if (band === "surplus") return "reduce"
  return "hold"
}
const REC_COLOR: Record<string, string> = { buy: "var(--neg)", reduce: "var(--warn)", clear: "var(--neg)", hold: "var(--mut2)" }

type V3CoverRowView = Omit<V3CoverRow, "recommendation" | "gap">

export function InvCoverTile() {
  const meta = useV3Meta()
  const [storeId, setStoreId] = useState<string | undefined>(undefined)
  const q = useV3InventoryCover(storeId)
  if (q.isLoading) return <TileLoading rows={10} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  // Store selector switches to that store's per-SKU rows (the drill); "All
  // stores" is the network roll-up. Same columns either way, so alignment holds.
  const rows: V3CoverRowView[] = storeId && d.storeDrill ? d.storeDrill.rows : d.rows

  const dataRow = (r: V3CoverRowView, band: string) => {
    const rec = ("recommendation" in r ? (r as { recommendation: string }).recommendation : recFromBand(r.band, r.vel30))
    const gap = "gap" in r ? (r as { gap: number }).gap : null
    return (
      <tr key={`${band}-${r.skuId}`} style={{ borderTop: "1px solid var(--rule)" }}>
        <IndentTd>
          <SkuCell name={r.name} image={r.image} subtitle={r.category} />
        </IndentTd>
        <Td align="right" mono>{num(r.onHand)}</Td>
        <Td align="right" mono style={{ color: "var(--mut2)" }}>{inr(r.invValue)}</Td>
        <Td align="right" mono>{r.vel7.toFixed(1)}</Td>
        <Td align="right" mono>{r.vel30.toFixed(1)}</Td>
        <Td align="right" mono>{r.cover == null || !Number.isFinite(r.cover) ? "—" : r.cover.toFixed(0)}</Td>
        <Td align="right" mono style={{ color: "var(--mut2)" }}>{Math.round(r.target)}</Td>
        <Td align="right" mono style={{ color: gap != null && gap < 0 ? "var(--neg)" : "var(--mut)" }}>
          {gap == null ? "—" : `${gap >= 0 ? "+" : ""}${Math.round(gap)}`}
        </Td>
        <Td>
          <span className="text-[11.5px] font-medium" style={{ color: REC_COLOR[rec] }}>{rec}</span>
        </Td>
      </tr>
    )
  }

  // Bands in fixed order, empty bands dropped; short + aged open by default.
  const sections: TableSection<V3CoverRowView>[] = BAND_ORDER.map((band) => ({
    band,
    bandRows: rows.filter((r) => r.band === band),
  }))
    .filter((b) => b.bandRows.length > 0)
    .map(({ band, bandRows }) => ({
      id: band,
      defaultOpen: band === "short" || band === "aged",
      rows: bandRows,
      unit: "SKUs",
      badge: { tone: BAND_TONE[band], label: band[0].toUpperCase() + band.slice(1) },
      count: bandRows.length,
      notePrefix: BAND_NOTE[band],
      renderRow: (r: V3CoverRowView) => dataRow(r, band),
    }))

  return (
    <SectionedTable
      colSpan={9}
      control={
        <StoreSelect storeId={storeId} onChange={setStoreId} stores={meta.data?.stores ?? []} />
      }
      head={
        <>
          <Th>SKU</Th>
          <Th align="right">On-hand</Th>
          <Th align="right">Inv value</Th>
          <Th align="right">7d vel</Th>
          <Th align="right">30d vel</Th>
          <Th align="right">Cover</Th>
          <Th align="right">Target</Th>
          <Th align="right">Gap</Th>
          <Th>Recommendation</Th>
        </>
      }
      sections={sections}
    />
  )
}

// ── inv-dead-stock ─────────────────────────────────────────────────────────────

export function InvDeadStockTile() {
  const meta = useV3Meta()
  const [storeId, setStoreId] = useState<string | undefined>(undefined)
  const q = useV3InventoryDeadStock(storeId)
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const dataRow = (r: V3DeadStockRow, kind: "store" | "net") => (
    <tr key={`${r.skuId}-${r.storeId}`} style={{ borderTop: "1px solid var(--rule)" }}>
      <IndentTd>
        <SkuCell
          name={r.name}
          image={r.image}
          subtitle={<>{r.category} · {r.storeName}{r.isPerishable ? " · perishable" : ""}</>}
        />
      </IndentTd>
      <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.daysOnShelf}</Td>
      <Td align="right" mono>{num(r.onHand)} · {inr(r.invValue)}</Td>
      <Td align="right" mono style={{ color: "var(--neg)" }}>{r.storeVel30.toFixed(1)}/d</Td>
      <Td align="right" mono style={{ color: kind === "store" ? "var(--pos)" : "var(--neg)" }}>{r.networkVel30.toFixed(1)}/d</Td>
      <Td>
        <span className="text-[11.5px]">
          {kind === "store"
            ? <><StatusBadge tone="positive">transfer</StatusBadge> to a store that sells it</>
            : <><StatusBadge tone="negative">markdown</StatusBadge> then stop reorder</>}
        </span>
      </Td>
    </tr>
  )

  const sections: TableSection<V3DeadStockRow>[] = [
    {
      id: "store",
      defaultOpen: false,
      rows: d.storeDead.rows,
      unit: "pairs",
      title: `Store-dead · works elsewhere · ${d.storeDead.rows.length} pairs`,
      notePrefix: `flat here, healthy on the network — a placement problem · ${inr(d.storeDead.value)} frozen`,
      renderRow: (r) => dataRow(r, "store"),
    },
    {
      id: "net",
      defaultOpen: false,
      rows: d.networkDead.rows,
      unit: "SKUs",
      title: `Network-dead · weak everywhere · ${d.networkDead.rows.length} SKUs · ${inr(d.networkDead.value)}`,
      notePrefix: `low velocity across almost all stores despite stock — a product verdict`,
      renderRow: (r) => dataRow(r, "net"),
    },
  ]

  return (
    <SectionedTable
      colSpan={6}
      control={
        <StoreSelect storeId={storeId} onChange={setStoreId} stores={meta.data?.stores ?? []} />
      }
      head={
        <>
          <Th>SKU · store</Th>
          <Th align="right">Days on shelf</Th>
          <Th align="right">On-hand / value</Th>
          <Th align="right">Store vel</Th>
          <Th align="right">Network vel</Th>
          <Th>Verdict</Th>
        </>
      }
      sections={sections}
    />
  )
}

// ── inv-return-exposure ──────────────────────────────────────────────────────

const RETURN_EXPOSURE_THRESHOLD = 10_000 // matches the transfer card's own bar — moves/exposure ≥ this show by default

export function InvReturnExposureTile() {
  const q = useV3InventoryReturnExposure()
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const row = (r: V3ReturnExposureRow, i: number) => (
    <Tr key={r.skuId}>
      <Td><span className="num" style={{ color: "var(--mut2)" }}>{i + 1}</span></Td>
      <Td>
        <SkuCell name={r.name} image={r.image} subtitle={r.category} />
      </Td>
      <Td align="right" mono>{r.returnRatePct == null ? "—" : pct(r.returnRatePct, 1).replace("+", "")}</Td>
      <Td align="right" mono style={{ color: r.stuck ? "var(--neg)" : "var(--mut2)" }}>{r.restockRatePct.toFixed(0)}%</Td>
      <Td align="right" mono>{inr(r.refundValueInr)}</Td>
      <Td align="right" mono>{inr(r.restockValueInr)}</Td>
      <Td>
        {r.stuck
          ? <StatusBadge tone="negative">stuck</StatusBadge>
          : <StatusBadge tone="neutral">high returns</StatusBadge>}
      </Td>
      <Td align="right" mono emphasis style={{ color: "var(--neg)" }}>{inr(r.exposureInr)}</Td>
    </Tr>
  )

  return (
    <RankedActionList
      rows={d.rows}
      renderRow={row}
      head={
        <>
          <Th align="left">#</Th>
          <Th>SKU</Th>
          <Th align="right">Return rate</Th>
          <Th align="right">Restock rate</Th>
          <Th align="right">Refund value</Th>
          <Th align="right">Restock value</Th>
          <Th>Type</Th>
          <Th align="right">Exposure</Th>
        </>
      }
      fold={{
        measure: (r) => r.exposureInr,
        threshold: RETURN_EXPOSURE_THRESHOLD,
        expandedLabel: `− hide SKUs under ${inr(RETURN_EXPOSURE_THRESHOLD)}`,
        collapsedLabel: (n) => `+ show ${n} more under ${inr(RETURN_EXPOSURE_THRESHOLD)}`,
      }}
      totalRow={
        <tr style={{ borderTop: "2px solid var(--rule2)", background: "var(--acc-soft, rgba(179,39,27,.09))" }}>
          <td className="text-[13px] font-semibold px-3 py-[9px] first:pl-5" colSpan={7}>
            {d.total} SKUs, trailing {d.windowDays} days · total exposure
          </td>
          <td className="text-[13px] whitespace-nowrap px-3 py-[9px] last:pr-5 num font-semibold text-right" style={{ color: "var(--neg)" }}>
            {inr(d.totalExposureInr)}
          </td>
        </tr>
      }
    />
  )
}

// ── inv-index ──────────────────────────────────────────────────────────────────

const VERDICT_TONE: Record<string, StatusTone> = { "over-stocked": "warning", "under-stocked": "negative", "in line": "neutral" }
const VERDICT_READ: Record<string, string> = {
  "over-stocked": "set buy weight down next drop",
  "under-stocked": "replenish or extend the range",
  "in line": "balanced — no action",
}

const INV_INDEX_WINDOWS: readonly (readonly [7 | 15 | 30, string])[] = [
  [7, "7d"],
  [15, "15d"],
  [30, "30d"],
]

export function InvIndexTile() {
  const [win, setWin] = useState<7 | 15 | 30>(7)
  const q = useV3InventoryIndex(win)
  if (q.isLoading) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  return (
    <SectionedTable
      colSpan={6}
      control={
        <TileControls label="Sales window">
          <Segmented value={win} options={INV_INDEX_WINDOWS} onPick={setWin} />
        </TileControls>
      }
      head={
        <>
          <Th>Category</Th>
          <Th align="right">Inv share</Th>
          <Th align="right">Sales share</Th>
          <Th align="right">Index</Th>
          <Th align="right">Days cover</Th>
          <Th>Read</Th>
        </>
      }
      rows={d.rows}
      renderRow={(r) => (
        <Tr key={r.category}>
          <Td>{r.category}</Td>
          <Td align="right" mono>{pct(r.invSharePct, 1).replace("+", "")}</Td>
          <Td align="right" mono>{pct(r.salesSharePct, 1).replace("+", "")}</Td>
          <Td align="right" mono emphasis style={{ color: r.verdict !== "in line" ? "var(--warn)" : "var(--ink)" }}>
            {r.index == null ? "—" : Math.round(r.index)}
          </Td>
          <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.daysCover == null ? "—" : Math.round(r.daysCover)}</Td>
          <Td>
            <span className="text-[11.5px]">
              <StatusBadge tone={VERDICT_TONE[r.verdict]}>{r.verdict}</StatusBadge> {VERDICT_READ[r.verdict]}
            </span>
          </Td>
        </Tr>
      )}
    />
  )
}

// ── inv-ageing-gmroi ───────────────────────────────────────────────────────────

export function InvAgeingGmroiTile() {
  const q = useV3InventoryAgeingGmroi()
  // Category breakdown open by default (mockup), defaulting to the running
  // (current) month.
  const { isOpen, toggle } = useSectionDensity()
  const catOpen = isOpen("category-breakdown", true)
  const [catMonth, setCatMonth] = useState<string | null>(null)
  if (q.isLoading) return <TileLoading rows={6} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  // Month label helper (2026-07 → "Jul").
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  const label = (mo: string) => {
    const [, mm] = mo.split("-")
    return MONTHS[Number(mm) - 1] ?? mo
  }
  const runningMonth = d.months.find((m) => m.running)?.month
  const activeMonth = catMonth ?? runningMonth ?? d.months[0]?.month
  const catRows = activeMonth ? (d.categoriesByMonth[activeMonth] ?? []) : []
  const t = d.targets

  type M = (typeof d.months)[number]
  const metrics: SnapshotMetric<M>[] = [
    { label: "Inventory at cost", sub: "month-end value", value: (m) => inr(m.inventoryInr), target: "—" },
    {
      label: "Days of cover",
      value: (m) => (m.daysCover == null ? "—" : Math.round(m.daysCover)),
      color: (m) => bandColor(m.daysCover, t.daysCover[0], t.daysCover[1], m.running),
      target: `${t.daysCover[0]}–${t.daysCover[1]}`,
      mtdInline: true,
    },
    {
      label: "Aged %",
      sub: "value >60d ÷ total",
      value: (m) => (m.agedPct == null ? "—" : pct(m.agedPct).replace("+", "")),
      color: (m) => ceilingColor(m.agedPct, t.agedPct, m.running),
      target: `≤ ${t.agedPct}%`,
    },
    { label: "Aged value", sub: ">60 days", value: (m) => inr(m.agedValueInr), target: "—" },
    {
      label: "Turns",
      sub: "annualised",
      value: (m) => (m.turns == null ? "—" : `${m.turns.toFixed(1)}×`),
      color: (m) => floorColor(m.turns, t.turns, m.running),
      target: `≥ ${t.turns.toFixed(1)}`,
    },
    {
      label: "GMROI",
      sub: "margin ₹ / stock ₹",
      value: (m) => (m.gmroi == null ? "—" : m.gmroi.toFixed(1)),
      color: (m) => floorColor(m.gmroi, t.gmroi, m.running),
      target: `≥ ${t.gmroi.toFixed(1)}`,
    },
  ]

  const breakdown = (
    // Category breakdown — open by default (mockup)
    <div className="border-t" style={{ borderColor: "var(--rule)" }}>
        <div
          className="flex items-start gap-2.5 px-4 md:px-5 py-2.5"
          style={{ background: "var(--hov)" }}
        >
          <OutlineToggle open={catOpen} onClick={() => toggle("category-breakdown", catOpen)} />
          <div>
            <span className="text-[12px] font-semibold">Category breakdown · {activeMonth ? label(activeMonth) : "—"}</span>
            <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>per-category detail for the selected month · {catOpen ? "− to close" : "+ to open"}</div>
          </div>
        </div>
        {catOpen && (
          <div>
            <TileControls label="Month" inline>
              <Segmented
                value={activeMonth ?? ""}
                options={d.months.map((m) => [m.month, label(m.month)] as const)}
                onPick={setCatMonth}
              />
            </TileControls>
            <DataTable>
              <thead>
                <tr>
                  <Th>Category</Th>
                  <Th align="right">Avg inventory</Th>
                  <Th align="right">Turns</Th>
                  <Th align="right">GMROI</Th>
                  <Th align="right">Days cover</Th>
                  <Th align="right">Aged %</Th>
                </tr>
              </thead>
              <tbody>
                {catRows.map((r) => (
                  <Tr key={r.category}>
                    <Td>{r.category}</Td>
                    <Td align="right" mono style={{ color: "var(--mut2)" }}>{inr(r.inventoryInr)}</Td>
                    <Td align="right" mono style={{ color: floorColor(r.turns, t.turns) }}>{r.turns == null ? "—" : `${r.turns.toFixed(1)}×`}</Td>
                    <Td align="right" mono style={{ color: floorColor(r.gmroi, t.gmroi) }}>{r.gmroi == null ? "—" : r.gmroi.toFixed(1)}</Td>
                    <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.daysCover == null ? "—" : Math.round(r.daysCover)}</Td>
                    <Td align="right" mono style={{ color: ceilingColor(r.agedPct, t.agedPct) }}>{r.agedPct == null ? "—" : pct(r.agedPct).replace("+", "")}</Td>
                  </Tr>
                ))}
              </tbody>
            </DataTable>
          </div>
        )}
      </div>
  )

  return (
    <MonthlySnapshot
      months={d.months}
      monthHeader={(m) => (
        <>
          {label(m.month)}
          <div className="text-[9.5px] font-normal" style={{ color: "var(--mut2)" }}>{m.running ? "running · MTD" : "closed"}</div>
        </>
      )}
      metrics={metrics}
      breakdown={breakdown}
    />
  )
}
