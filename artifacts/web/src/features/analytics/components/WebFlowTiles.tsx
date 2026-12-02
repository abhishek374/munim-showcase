/**
 * The Web Flow board's viz kinds — one renderer per TileSpec.vizKind.
 *
 * Three tiles, wired to the data service's /data/v3/web-flow/* endpoints
 * (metric_registry.run() under the hood — the same registered functions Ask
 * Munim's /data/metric executor calls, so a number here and the same number
 * asked in chat can never disagree):
 *
 *   web-flow-stat-band — the 5-KPI heartbeat strip, reusing the shared
 *     <StatBand> renderer (same component InvStatBandTile/ProdStatBandTile use).
 *   web-flow-summary   — "What needs you today", 3 items ranked by rupee
 *     impact, each with a coloured left bar (this board's version of
 *     inventory-aging:summary's SummaryQueue pattern).
 *   web-flow-rca       — the net-sales identity table + funnel-stage table,
 *     Yesterday and Last 7 days, laid out so their Baseline/Actual/Impact
 *     columns line up exactly between the two sub-tables (fixed <colgroup>
 *     widths shared by both — see RCA_COLS below).
 *   web-flow-mobile-experience — period-row table, 5 periods × 4 mobile
 *     technical-experience metrics (error rate, load speed, interaction
 *     latency, conversion cost).
 *   web-flow-site-health — 3 metric rows (site/checkout uptime, response p75
 *     by probe) × 4 window columns + target, from the independent uptime
 *     probe (fact_site_probe_minute), never the Pixel.
 *   web-flow-search     — ranked, problems-only per-query table with a
 *     tinted (not solid) red/green diagnosis badge (DiagnosisBadge below) —
 *     landed on this after two rounds of colour feedback, see its own doc
 *     comment.
 *   web-flow-payment-funnel — 7-stage checkout→payment→purchase funnel table,
 *     each row vs its own trailing 28-day baseline; the worst-performing row
 *     (most negative gap) gets a highlight when there is one.
 *   web-flow-product-opportunities — ranked SKU list, one row per SKU, with
 *     a real, multi-signal-corroborated mismatch: product thumbnail + name
 *     (SkuCell, same component ProductTiles.tsx uses, wrapped here), the 5
 *     per-signal indices as their own columns (not stacked chip-rows — see
 *     signalCell), a Yesterday/7D/30D period control and a ₹-impact/Type
 *     sort control (both in TileControls).
 */
import {
  Th,
  Td,
  Tr,
  DataTable,
  TileLoading,
  TileError,
  inr,
  num,
} from "@/features/boards/components/BoardChrome"
import { StatBand, type StatCard } from "@/features/boards/components/renderers/StatBand"
import { useState } from "react"
import {
  useV3WebFlowStatBand,
  useV3WebFlowRca,
  useV3WebFlowMobileExperience,
  useV3WebFlowSiteHealth,
  useV3WebFlowSearch,
  useV3WebFlowPaymentFunnel,
  useV3WebFlowProductOpportunities,
  type V3WebFlowIdentityRow,
  type V3WebFlowFunnelRow,
  type V3WebFlowSiteHealthWindowKey,
  type V3WebFlowSearchDiagnosis,
  type V3PaymentFunnelStage,
  type V3OpportunityLabel,
  type V3OpportunitySignalKey,
} from "../api-v3"
import { TileControls, Segmented, SkuCell } from "@/features/boards/components/TableGrammar"
import { StatusBadge, type StatusTone } from "@/features/boards/components/BoardChrome"

// ── shared formatting ──────────────────────────────────────────────────────────

/** Plain percentage — no leading "+", for a rate shown on its own (not a delta). */
function pctPlain(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—"
  return `${n.toFixed(digits)}%`
}

/** Signed percentage-point delta — "+2.1pp" / "-2.1pp". */
function ppDelta(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "—"
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}pp`
}

/** Relative % change of actual vs baseline. */
function relChange(actual: number | null, baseline: number | null): number | null {
  if (actual == null || baseline == null || baseline === 0) return null
  return ((actual - baseline) / baseline) * 100
}

// ── web-flow-stat-band ───────────────────────────────────────────────────────

type WebFlowKpiKey = "sessions" | "net_sales" | "orders" | "website_conversion_rate" | "online_aov"

const KPI_LABELS: Record<WebFlowKpiKey, string> = {
  sessions: "Sessions · today so far",
  net_sales: "Net sales · today so far",
  orders: "Orders · today so far",
  website_conversion_rate: "Website conversion · today so far",
  online_aov: "Avg order value · today so far",
}

export function WebFlowStatBandTile() {
  const q = useV3WebFlowStatBand()
  if (q.isPending) return <TileLoading rows={2} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  const hourLabel = (() => {
    const h = d.hour % 24
    const ampm = h >= 12 ? "pm" : "am"
    const h12 = h % 12 === 0 ? 12 : h % 12
    return `${h12}:00 ${ampm}`
  })()

  const site = d.siteHealth
  // A brand folder reads Shopify's own session counts: no probe to report on,
  // and the band says which days the sessions cover instead.
  const fromShopify = d.source === "shopify_sessions"
  const siteClause = fromShopify
    ? `Shopify sessions, ${d.coverage ? `${d.coverage.from} to ${d.coverage.to}` : "recent days only"}`
    : site == null
      ? "site status unavailable"
      : site.allUp
        ? "site up · latest probe ok"
        : `site issues · ${site.downProbes.join(", ") || "latest probe"} down`

  const order: WebFlowKpiKey[] = ["sessions", "net_sales", "orders", "website_conversion_rate", "online_aov"]
  const cards: StatCard[] = order.map((key) => {
    const m = d.metrics[key]
    if (m.error) {
      return {
        label: KPI_LABELS[key],
        value: "—",
        change: "not available yet",
        changeTone: "var(--mut)",
        foot: m.error,
      }
    }
    const delta = relChange(m.actual, m.baseline)
    const isConversion = key === "website_conversion_rate"
    const isAov = key === "online_aov"
    const value = key === "net_sales" || isAov ? inr(m.actual) : isConversion ? pctPlain(m.actual) : num(m.actual)
    const baselineValue = key === "net_sales" || isAov ? inr(m.baseline) : isConversion ? pctPlain(m.baseline) : num(m.baseline)
    const tone = isAov
      ? "var(--mut)" // AOV moves on volume mix more than health — muted, not a verdict colour
      : delta == null
        ? "var(--mut)"
        : (isConversion ? delta < 0 : delta < 0)
          ? "var(--neg)"
          : delta > 0
            ? "var(--pos)"
            : "var(--mut)"
    const foot =
      key === "sessions"
        ? `vs ${baselineValue} same-hour ${d.weekday}s`
        : isConversion
          ? `vs ${baselineValue} same-hour ${d.weekday}s · ${ppDelta(m.actual != null && m.baseline != null ? m.actual - m.baseline : null)}`
          : `vs ${baselineValue} same-hour ${d.weekday}s`
    return {
      label: KPI_LABELS[key],
      value,
      change: delta == null ? "—" : `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%`,
      changeTone: tone,
      foot,
    }
  })

  return (
    <div className="flex flex-col gap-2">
      <div className="px-1 text-[11.5px]" style={{ color: "var(--mut2)" }}>
        As of {hourLabel}, {d.weekday} · cumulative from midnight, against the same hours on past {d.weekday}s · {siteClause}
      </div>
      <StatBand cards={cards} />
    </div>
  )
}

// ── web-flow-summary (What needs you today) ─────────────────────────────────
//
// Same rows as the cross-board pane, through the same provider
// (`providers/web-flow.ts`) and the same <ActionItem>. This tile used to draw
// its own plain divs with a second copy of every sentence — that is why Web
// Flow's items expanded, flagged and asked nowhere on the board while the
// other three boards' did (5-Sep-2026). One provider, one row, one order.


// ── web-flow-rca ──────────────────────────────────────────────────────────────

// Shared colgroup — identical between the identity and funnel-stage tables so
// a user's eye can track straight down from one table's "Actual" column into
// the other's without them jogging sideways (the fix Abhishek asked for:
// table-layout:fixed + explicit, IDENTICAL widths on every non-first column).
function RcaColgroup() {
  return (
    <colgroup>
      <col />
      <col style={{ width: "21%" }} />
      <col style={{ width: "21%" }} />
      <col style={{ width: "23%" }} />
    </colgroup>
  )
}

const TERM_LABEL: Record<string, string> = {
  sessions: "Sessions",
  website_conversion_rate: "Website conversion rate",
  orders_per_purchasing_session: "Orders per purchasing session",
  online_aov: "Online AOV",
}
const STAGE_LABEL: Record<string, string> = {
  session_to_view: "Session → view",
  view_to_cart: "View → cart",
  cart_to_checkout: "Cart → checkout",
  checkout_to_purchase: "Checkout → purchase",
}

function formatTermValue(term: string, v: number): string {
  if (term === "sessions") return num(Math.round(v))
  // net_sales_identity's own actual/baseline is a RAW fraction (0.0676, not
  // 6.76) — required for its multiplicative identity math (sessions ×
  // conversion × orders/session × AOV = net sales) to hold, so the ×100 has
  // to happen here at display time, not upstream. Was missing this scaling
  // entirely (rendered "0.07%" instead of "6.76%") until caught 4-Sep — the
  // stat-band tile's OWN "Website conversion" KPI is a different endpoint
  // (_daily_kpi_series) that already returns percentage-scale, so it does
  // NOT go through this function and must not be double-scaled.
  if (term === "website_conversion_rate") return pctPlain(v * 100)
  if (term === "orders_per_purchasing_session") return v.toFixed(3)
  return inr(v) // online_aov
}

function RcaTable({
  caption,
  totalLabel,
  totalActual,
  totalBaseline,
  totalImpact,
  rows,
  rowLabel,
}: {
  caption: string
  totalLabel: string
  totalActual: string
  totalBaseline: string
  totalImpact: number
  rows: { key: string; label: string; baseline: string; actual: string; impact: number }[]
  rowLabel: string
}) {
  const impactTone = (v: number) => (v < 0 ? "var(--neg)" : v > 0 ? "var(--pos)" : "var(--mut2)")
  return (
    <div className="px-4 md:px-5 pb-3">
      <div className="text-[12px] font-semibold mb-1.5" style={{ color: "var(--ink)" }}>
        {caption}
      </div>
      <DataTable style={{ tableLayout: "fixed", minWidth: undefined }}>
        <RcaColgroup />
        <thead>
          <tr>
            <Th>{rowLabel}</Th>
            <Th align="right">Baseline</Th>
            <Th align="right">Actual</Th>
            <Th align="right">Impact (₹)</Th>
          </tr>
        </thead>
        <tbody>
          <tr style={{ borderTop: "1px solid var(--rule)", background: "var(--hov)" }}>
            <Td emphasis>{totalLabel}</Td>
            <Td align="right" mono emphasis>{totalBaseline}</Td>
            <Td align="right" mono emphasis>{totalActual}</Td>
            <Td align="right" mono emphasis style={{ color: impactTone(totalImpact) }}>
              {totalImpact >= 0 ? "+" : ""}
              {inr(totalImpact)}
            </Td>
          </tr>
          {rows.map((r) => (
            <tr key={r.key} style={{ borderTop: "1px solid var(--rule)" }}>
              <Td>{r.label}</Td>
              <Td align="right" mono style={{ color: "var(--mut2)" }}>{r.baseline}</Td>
              <Td align="right" mono>{r.actual}</Td>
              <Td align="right" mono style={{ color: impactTone(r.impact) }}>
                {r.impact === 0 ? "₹0" : `${r.impact >= 0 ? "+" : ""}${inr(r.impact)}`}
              </Td>
            </tr>
          ))}
        </tbody>
      </DataTable>
    </div>
  )
}

/** "Yesterday · 8 Oct" / "Last 7 days · 2–8 Oct" when the response names its window
 *  (brand mode: the last day the sessions cover, not the wall clock's yesterday). */
function windowLabel(label: string, w?: { start: string; end: string }): string {
  if (!w) return label
  const fmt = (iso: string) => {
    const d = new Date(`${iso}T00:00:00`)
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-IN", { day: "numeric", month: "short" })
  }
  return w.start === w.end ? `${label} · ${fmt(w.end)}` : `${label} · ${fmt(w.start)} – ${fmt(w.end)}`
}

function IdentityTable({ label, w }: { label: string; w: { totalActual: number; totalBaseline: number; gap: number; rows: V3WebFlowIdentityRow[] } }) {
  return (
    <RcaTable
      caption={`Net sales identity — ${label}`}
      rowLabel="Driver"
      totalLabel="Online net sales"
      totalActual={inr(w.totalActual)}
      totalBaseline={inr(w.totalBaseline)}
      totalImpact={w.gap}
      rows={w.rows.map((r) => ({
        key: r.term,
        label: TERM_LABEL[r.term] ?? r.term,
        baseline: formatTermValue(r.term, r.baseline),
        actual: formatTermValue(r.term, r.actual),
        impact: r.contributionInr,
      }))}
    />
  )
}

function FunnelTable({ label, rows }: { label: string; rows: V3WebFlowFunnelRow[] }) {
  const total = rows.reduce((s, r) => s + r.impactInr, 0)
  // The header total row for the funnel table has no single "actual"/"baseline"
  // reading of its own (each stage is its own ratio) — the checkout→purchase
  // row IS the deepest/most consequential stage, so it doubles as the anchor
  // row rather than inventing a synthetic total. Kept explicit here rather
  // than silently reusing the identity table's total, which is a different
  // number (₹ net sales, not a rate).
  const anchor = rows.find((r) => r.stage === "checkout_to_purchase") ?? rows[rows.length - 1]
  return (
    <RcaTable
      caption={`Funnel stage · ranked by impact — ${label}`}
      rowLabel="Funnel stage"
      totalLabel={STAGE_LABEL[anchor.stage] ?? anchor.stage}
      totalActual={pctPlain(anchor.actualRatePct)}
      totalBaseline={pctPlain(anchor.baselineRatePct)}
      totalImpact={anchor.impactInr}
      // The caption says "ranked by impact" — that used to only describe
      // checkout_to_purchase's fixed anchor position, while the remaining
      // rows rendered in plain funnel order regardless of their actual ₹
      // impact (caught 3-Sep reviewing a real render: cart_to_checkout sat
      // at -₹69.5k, well past session_to_view's -₹900, but rendered BELOW
      // it). Sorted here — worst (most negative) first — so the caption is
      // true for these rows too, not just the anchor's own fixed placement.
      rows={rows
        .filter((r) => r.stage !== anchor.stage)
        .sort((a, b) => a.impactInr - b.impactInr)
        .map((r) => ({
          key: r.stage,
          label: STAGE_LABEL[r.stage] ?? r.stage,
          baseline: pctPlain(r.baselineRatePct),
          actual: pctPlain(r.actualRatePct),
          impact: r.impactInr,
        }))}
    />
  )
}

export function WebFlowRcaTile() {
  const q = useV3WebFlowRca()
  if (q.isPending) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  return (
    <div>
      {/* A brand folder has no Pixel funnel (funnel: null) — the identity alone. */}
      <div className="grid gap-x-4" style={{ gridTemplateColumns: "1fr" }}>
        <IdentityTable label={windowLabel(d.yesterday.identity.window ? "Last day" : "Yesterday", d.yesterday.identity.window)} w={d.yesterday.identity} />
        {d.yesterday.funnel && <FunnelTable label="Yesterday" rows={d.yesterday.funnel.rows} />}
      </div>
      <div className="border-t mt-1" style={{ borderColor: "var(--rule2)" }} />
      <div className="grid gap-x-4 mt-3" style={{ gridTemplateColumns: "1fr" }}>
        <IdentityTable label={windowLabel("Last 7 days", d.last7.identity.window)} w={d.last7.identity} />
        {d.last7.funnel && <FunnelTable label="Last 7 days" rows={d.last7.funnel.rows} />}
      </div>
    </div>
  )
}

// ── web-flow-mobile-experience ───────────────────────────────────────────────

/** Percentage-point value with no leading "+" — a loss figure reads as its
 * own magnitude here, not as a delta against something else on the row. */
function ppPlain(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—"
  return `${n.toFixed(digits)}pp`
}

function msValue(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—"
  return `${Math.round(n).toLocaleString("en-IN")} ms`
}

// Fixed colgroup — every data cell here is a short number ("2.34%", "312 ms",
// "1.20pp"); the headers were what forced the wide auto-layout columns, so
// this pairs table-layout:fixed with Th's wrap so a label like "Interaction
// latency · median" folds onto two lines inside a column no wider than its
// numbers actually need (BOARD-DESIGN-GUIDELINES.md §4).
function MobileExperienceColgroup() {
  return (
    <colgroup>
      <col style={{ width: "24%" }} />
      <col style={{ width: "19%" }} />
      <col style={{ width: "19%" }} />
      <col style={{ width: "19%" }} />
      <col style={{ width: "19%" }} />
    </colgroup>
  )
}

export function WebFlowMobileExperienceTile() {
  const q = useV3WebFlowMobileExperience()
  if (q.isPending) return <TileLoading rows={5} />
  if (q.isError) return <TileError error={q.error} />
  const rows = q.data!.rows

  return (
    <DataTable style={{ tableLayout: "fixed", minWidth: undefined }}>
      <MobileExperienceColgroup />
      <thead>
        <tr>
          <Th>Period</Th>
          <Th align="right" wrap>Error-session rate</Th>
          <Th align="right" wrap>Page-load p75</Th>
          <Th align="right" wrap>Interaction latency, median</Th>
          <Th align="right" wrap>Conversion loss</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <Tr key={r.period}>
            <Td>{r.label}</Td>
            <Td align="right" mono>{pctPlain(r.errorSessionRatePct, 2)}</Td>
            <Td align="right" mono>{msValue(r.pageLoadP75Ms)}</Td>
            <Td align="right" mono>{msValue(r.interactionLatencyMedianMs)}</Td>
            <Td
              align="right"
              mono
              style={{ color: (r.conversionLossPp ?? 0) > 0 ? "var(--neg)" : "var(--mut2)" }}
            >
              {ppPlain(r.conversionLossPp)}
            </Td>
          </Tr>
        ))}
      </tbody>
    </DataTable>
  )
}

// ── web-flow-site-health ─────────────────────────────────────────────────────

const SITE_HEALTH_WINDOW_FALLBACK: { key: V3WebFlowSiteHealthWindowKey; label: string }[] = [
  { key: "toDate", label: "To date" },
  { key: "last7", label: "Last 7 days" },
  { key: "mtd", label: "Month to date" },
  { key: "priorMonth", label: "Prior month" },
]

function uptimeTone(v: number | null, target: number | null): string | undefined {
  if (v == null || target == null) return undefined
  return v < target ? "var(--neg)" : undefined
}

/** Single rounded number, not a range — see api-v3.ts's responseP75Ms doc:
 * the data-service already collapsed the 4 probes' min/max spread (1-2ms,
 * display jitter) down to one worst-case (max) figure per window. */
function p75Text(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—"
  return `${Math.round(ms)} ms`
}

// Fixed colgroup — every value here is a short number (a %, or now a single
// "343 ms" instead of a "341–343 ms" range), so the 4 window columns and the
// Target column need far less width than an auto layout hands them; give the
// spare width back to the Metric column's longest row label instead.
function SiteHealthColgroup({ windowCount }: { windowCount: number }) {
  const winPct = 60 / windowCount
  return (
    <colgroup>
      <col style={{ width: "28%" }} />
      {Array.from({ length: windowCount }, (_, i) => (
        <col key={i} style={{ width: `${winPct}%` }} />
      ))}
      <col style={{ width: "12%" }} />
    </colgroup>
  )
}

export function WebFlowSiteHealthTile() {
  const q = useV3WebFlowSiteHealth()
  if (q.isPending) return <TileLoading rows={3} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!
  const windows = d.windows.length ? d.windows : SITE_HEALTH_WINDOW_FALLBACK
  const targetText = d.targetUptimePct != null ? `≥ ${d.targetUptimePct}%` : "—"

  return (
    <DataTable style={{ tableLayout: "fixed", minWidth: undefined }}>
      <SiteHealthColgroup windowCount={windows.length} />
      <thead>
        <tr>
          <Th>Metric</Th>
          {windows.map((w) => (
            <Th key={w.key} align="right">{w.label}</Th>
          ))}
          <Th align="right">Target</Th>
        </tr>
      </thead>
      <tbody>
        <Tr>
          <Td>Site uptime</Td>
          {windows.map((w) => (
            <Td
              key={w.key}
              align="right"
              mono
              style={{ color: uptimeTone(d.siteUptimePct[w.key], d.targetUptimePct) }}
            >
              {pctPlain(d.siteUptimePct[w.key], 2)}
            </Td>
          ))}
          <Td align="right" mono style={{ color: "var(--mut2)" }}>{targetText}</Td>
        </Tr>
        <Tr>
          <Td>Checkout uptime</Td>
          {windows.map((w) => (
            <Td
              key={w.key}
              align="right"
              mono
              style={{ color: uptimeTone(d.checkoutUptimePct[w.key], d.targetUptimePct) }}
            >
              {pctPlain(d.checkoutUptimePct[w.key], 2)}
            </Td>
          ))}
          <Td align="right" mono style={{ color: "var(--mut2)" }}>{targetText}</Td>
        </Tr>
        <Tr>
          <Td>Response time · p75 by probe</Td>
          {windows.map((w) => (
            <Td key={w.key} align="right" mono>{p75Text(d.responseP75Ms[w.key])}</Td>
          ))}
          <Td align="right" mono style={{ color: "var(--mut2)" }}>—</Td>
        </Tr>
      </tbody>
    </DataTable>
  )
}

// ── web-flow-search ──────────────────────────────────────────────────────────

// Abhishek, 3-Sep: "suggestions relevance problem don't mean anything, what
// is the issue, what needs to be done" — the old labels named the category
// (correct, but a category name alone answers neither question). Every
// label below states the symptom AND the action in one short phrase, so
// the badge itself is the "what's wrong, what to do" — not a term the
// reader has to already know how to act on.
const DIAGNOSIS_LABEL: Record<V3WebFlowSearchDiagnosis, string> = {
  assortment_relevance_gap: "No good match — add matching products",
  suggestions_relevance_problem: "Autocomplete misses it — retune suggestions",
  product_pricing_proposition_problem: "Adds to cart, won't buy — check price/page",
  checkout_payment_problem: "Drops at checkout — see Payment Funnel",
  performing_well: "On track — no action",
}

/**
 * Bold-text, TINTED-fill diagnosis badge — a middle ground between the two
 * rounds of feedback on this exact tile. Round 1 (mockup): "the diagnosis can
 * be really bold, or red is red... the colour thing is too bland right now" —
 * so this stays deliberately louder than every other board tile's
 * <StatusBadge> (12% tint, medium weight). Round 2 (live build, 3-Sep): the
 * solid full-strength fill with white text that answered round 1 came back as
 * "everything is very bold red... you can use at least mild red." So: a
 * heavier 24% tint (vs StatusBadge's 12%) in the app's own --neg/--pos, bold
 * text in that same colour rather than white-on-solid — still reads as a
 * verdict, not a label, without being the loudest thing on the card.
 */
function DiagnosisBadge({ diagnosis }: { diagnosis: V3WebFlowSearchDiagnosis | null }) {
  if (!diagnosis) return <span style={{ color: "var(--mut)" }}>—</span>
  const good = diagnosis === "performing_well"
  const fg = good ? "var(--pos)" : "var(--neg)"
  return (
    <span
      // whitespace-normal (not nowrap): the longest labels ("Suggestions
      // relevance problem", "Pricing/proposition problem") don't fit the
      // Diagnosis column's tightened width on one line — a pill that wraps
      // to 2 lines is a working table; a pill forced onto 1 line overflowed
      // into the ₹ opportunity column next to it (found live, 3-Sep).
      className="inline-flex items-center rounded-full px-2 py-[2px] text-[11px] font-bold whitespace-normal text-center leading-[1.2]"
      style={{ background: `color-mix(in srgb, ${fg} 24%, transparent)`, color: fg }}
    >
      {DIAGNOSIS_LABEL[diagnosis] ?? diagnosis}
    </span>
  )
}

// Fixed colgroup so the 6 numeric/rate columns stop taking their cue from
// their own (longer than the data) headers — Query and Diagnosis are the
// only two columns with genuinely variable-width content, so they get the
// spare width; pairs with Th's wrap so "Suggestion CTR" etc. fold onto two
// lines instead of forcing the column wide (BOARD-DESIGN-GUIDELINES.md §4).
// Widths checked 3-Sep against the LIVE data's real longest values (e.g.
// "1,295" sessions, "43.5%" CTR, "Suggestions relevance problem") — the
// first cut was tighter than the content and caused cells to visually
// overlap (table-layout:fixed doesn't clip overflow on its own), not just
// scroll. Diagnosis widened 4-Sep (17%→20%, borrowed from Search→cart and
// ₹ opportunity) when its labels grew from category names to full issue+
// action phrases ("Autocomplete misses it — retune suggestions").
function SearchColgroup() {
  return (
    <colgroup>
      <col style={{ width: "12%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "7%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "10%" }} />
      <col style={{ width: "11%" }} />
      <col style={{ width: "20%" }} />
      <col style={{ width: "13%" }} />
    </colgroup>
  )
}

export function WebFlowSearchTile() {
  const q = useV3WebFlowSearch()
  if (q.isPending) return <TileLoading rows={8} />
  if (q.isError) return <TileError error={q.error} />
  const rows = q.data!.rows

  if (!rows.length) {
    return (
      <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
        No search query has both a diagnosed problem and a live ₹ gap right now.
      </div>
    )
  }

  // Long-table rule: DataTable pages these itself (over 20 rows, 10 a page),
  // AFTER its header sort — so a sort ranks the whole list, not one page.

  // Scoped, tighter row padding than Td's own "lg" default (4px) — the
  // Diagnosis badge's own pill padding stacked on top of Td's made this the
  // most visually "spaced out" table on the board (Abhishek, 3-Sep review).
  // Inline style beats the class, so this stays a per-table override rather
  // than a shared-component change.
  const rowY: React.CSSProperties = { paddingTop: 2, paddingBottom: 2 }
  // Query's own column shrank along with everything else — some queries
  // ("undated planner") don't fit it on one line either, so this cell wraps
  // too rather than overflowing into the Yesterday column next to it.
  const queryCellStyle: React.CSSProperties = { ...rowY, whiteSpace: "normal" }

  return (
    <>
      <DataTable style={{ tableLayout: "fixed", minWidth: undefined }}>
        <SearchColgroup />
        <thead>
          <tr>
            <Th align="center">Query</Th>
            <Th align="center" wrap>Yesterday</Th>
            <Th align="center">7D</Th>
            <Th align="center">30D</Th>
            <Th align="center" wrap>Sugg. CTR</Th>
            <Th align="center" wrap>Search → cart</Th>
            <Th align="center" wrap>Cart → purchase</Th>
            <Th align="center">Diagnosis</Th>
            <Th align="center" wrap>₹ opportunity</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Tr key={r.searchQuery}>
              <Td style={queryCellStyle}>{r.searchQuery}</Td>
              <Td align="right" mono style={rowY}>{num(r.yesterdaySessions)}</Td>
              <Td align="right" mono style={rowY}>{num(r.sessions7d)}</Td>
              <Td align="right" mono style={rowY}>{num(r.sessions30d)}</Td>
              <Td align="right" mono style={rowY}>{pctPlain(r.suggestionCtrPct, 1)}</Td>
              <Td align="right" mono style={rowY}>{pctPlain(r.searchToCartRatePct, 1)}</Td>
              <Td align="right" mono style={rowY}>{pctPlain(r.searchToPurchaseRatePct, 1)}</Td>
              <Td align="center" style={rowY}><DiagnosisBadge diagnosis={r.diagnosis} /></Td>
              <Td align="right" mono emphasis style={rowY}>{inr(r.opportunityInr)}</Td>
            </Tr>
          ))}
        </tbody>
      </DataTable>
    </>
  )
}

// ── web-flow-payment-funnel ──────────────────────────────────────────────────

/** Row background tint for the worst-performing stage — the "flag the one
 * row, don't blend it into a rate" ask this tile exists for. No tint at all
 * when worstStage is null (every stage at/above its own baseline this week —
 * a real "nothing on fire" reading, not a rendering gap). */
function funnelRowStyle(isWorst: boolean): React.CSSProperties | undefined {
  if (!isWorst) return undefined
  return { background: "color-mix(in srgb, var(--neg) 8%, transparent)" }
}

export function WebFlowPaymentFunnelTile() {
  const q = useV3WebFlowPaymentFunnel()
  if (q.isPending) return <TileLoading rows={7} />
  if (q.isError) return <TileError error={q.error} />
  const d = q.data!

  return (
    <div>
      <DataTable>
        <thead>
          <tr>
            <Th>Stage</Th>
            <Th align="right" wrap>Yesterday sessions</Th>
            <Th align="right" wrap>Yesterday rate</Th>
            <Th align="right" wrap>28D baseline</Th>
            <Th align="right" wrap>7D rate</Th>
            <Th align="right">Gap</Th>
          </tr>
        </thead>
        <tbody>
          {d.rows.map((r) => {
            const isWorst = r.stage === d.worstStage
            const gapTone = r.gapPp == null ? "var(--mut2)" : r.gapPp < 0 ? "var(--neg)" : r.gapPp > 0 ? "var(--pos)" : "var(--mut2)"
            return (
              <tr key={r.stage} style={{ borderTop: "1px solid var(--rule)", ...funnelRowStyle(isWorst) }}>
                <Td emphasis={isWorst}>
                  {r.label}
                  {isWorst && (
                    <span className="ml-2">
                      <StatusBadge tone="negative">worst this week</StatusBadge>
                    </span>
                  )}
                </Td>
                <Td align="right" mono>{num(r.yesterdaySessions != null ? Math.round(r.yesterdaySessions) : null)}</Td>
                <Td align="right" mono>{pctPlain(r.yesterdayRatePct)}</Td>
                <Td align="right" mono style={{ color: "var(--mut2)" }}>{pctPlain(r.baselineRatePct)}</Td>
                <Td align="right" mono style={{ color: "var(--mut2)" }}>{pctPlain(r.ratePct)}</Td>
                <Td align="right" mono style={{ color: gapTone }}>{ppDelta(r.gapPp)}</Td>
              </tr>
            )
          })}
        </tbody>
      </DataTable>
      <div className="px-4 md:px-5 pt-2 text-[11.5px]" style={{ color: "var(--mut)" }}>
        28D baseline and 7D rate are both against the trailing 28 days before the last 7-day window — Gap compares
        7D rate to that same baseline (unchanged by Yesterday's numbers).
      </div>
      {d.gatewayFailureRates.length > 0 && (
        <div className="px-4 md:px-5 pt-2 pb-3 text-[11.5px]" style={{ color: "var(--mut)" }}>
          By gateway (payment_failure_rate_by_segment, not a funnel column — see legend):{" "}
          {d.gatewayFailureRates.map((g, i) => (
            <span key={g.gateway}>
              {i > 0 ? " · " : ""}
              {g.gateway} <span className="num">{pctPlain(g.failureRatePct)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

// ── web-flow-product-opportunities ───────────────────────────────────────────

// Abhishek, 3-Sep: "Recover, promote, I don't understand" (while
// investigate_checkout_friction and improve_page_price_offer already read
// fine on their own). The two short ones now name what actually changed —
// recover's SKU got WORSE recently, promote's SKU is already fine and just
// needs more traffic — instead of a bare verb the row's numbers don't
// explain on their own. Kept short: badge width is real (BOARD-DESIGN-
// GUIDELINES.md §4), the full definition still lives in this tile's own
// legend for anyone who wants the precise rule.
const OPPORTUNITY_LABEL: Record<V3OpportunityLabel, string> = {
  replenish: "Replenish — out of stock",
  recover: "Recover — recent dip",
  investigate_checkout_friction: "Investigate checkout friction",
  improve_page_price_offer: "Improve page/price/offer",
  promote: "Promote — under-exposed",
}
const OPPORTUNITY_TONE: Record<V3OpportunityLabel, StatusTone> = {
  replenish: "negative",
  recover: "warning",
  investigate_checkout_friction: "warning",
  improve_page_price_offer: "warning",
  promote: "positive",
}

/** One signal's index as a short "0.65×" table value — below 1.0 reads as
 * the underperforming direction for every signal here, so a single
 * low/high rule is enough without per-signal sign logic. signals_bad_count
 * is the plain count (0-4), shown unitless rather than with the "×". Each
 * SKU used to stack these 5 as separate chip-rows under itself ("taking
 * too many rows of space... it can't take 5 rows" — Abhishek, 3-Sep); they
 * are columns now (see WebFlowProductOpportunitiesTile), so this only does
 * the number-and-colour formatting, not layout. */
function signalCell(signalKey: V3OpportunitySignalKey, value: number | undefined): { text: string; bad: boolean } {
  if (value == null) return { text: "—", bad: false }
  const isCount = signalKey === "signals_bad_count"
  const bad = isCount ? value >= 2 : value < 1
  return { text: isCount ? value.toFixed(0) : `${value.toFixed(2)}×`, bad }
}

const OPP_PERIODS = [
  [1, "Yesterday"],
  [7, "7D"],
  [30, "30D"],
] as const

// Sort changes ROW ORDER only (the already-fetched rows, client-side) — not
// which rows are shown or how they're computed — so it sits beside the
// period control rather than needing its own row (guideline 7). ₹ impact
// matches the backend's own ranking; "Type" groups by opportunity label
// (severity order below) so a reader who only cares about e.g. "replenish"
// rows can scan one block instead of hunting through a ₹-sorted list.
const OPPORTUNITY_SEVERITY: V3OpportunityLabel[] = [
  "replenish",
  "recover",
  "investigate_checkout_friction",
  "improve_page_price_offer",
  "promote",
]
const OPP_SORTS = [
  ["amount", "₹ impact"],
  ["opportunity", "Type"],
] as const

// One row per SKU now (was up to 6 — 1 for the SKU + 5 chip-stacked signal
// rows). SKU gets real width (its name is 2-line-clamped, not unbounded, but
// a too-narrow column clamps almost everything before the ellipsis even
// shows). Opportunity widened too, 3-Sep: its labels grew past one word
// ("Promote — under-exposed", "Investigate checkout friction") and the
// original 13% overflowed into the ₹ column next to it — same overlap
// failure mode as the header fix above, just triggered by a text change
// instead of a width change. The signal columns are short index numbers and
// don't need much (BOARD-DESIGN-GUIDELINES.md §4).
function OpportunitiesColgroup() {
  return (
    <colgroup>
      <col style={{ width: "21%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "9%" }} />
      <col style={{ width: "10%" }} />
      <col style={{ width: "6%" }} />
      <col style={{ width: "20%" }} />
      <col style={{ width: "16%" }} />
    </colgroup>
  )
}

export function WebFlowProductOpportunitiesTile() {
  const [days, setDays] = useState<1 | 7 | 30>(30)
  const [sortBy, setSortBy] = useState<"amount" | "opportunity">("amount")
  const q = useV3WebFlowProductOpportunities(days)

  const control = (
    <TileControls>
      <Segmented value={days} options={OPP_PERIODS} onPick={setDays} />
      <Segmented value={sortBy} options={OPP_SORTS} onPick={setSortBy} />
    </TileControls>
  )

  if (q.isPending) return <>{control}<TileLoading rows={8} /></>
  if (q.isError) return <>{control}<TileError error={q.error} /></>
  const d = q.data!

  if (!d.rows.length) {
    return (
      <>
        {control}
        <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
          No SKU has a multi-signal-corroborated mismatch in this window.
        </div>
      </>
    )
  }

  const rows = [...d.rows].sort((a, b) => {
    if (sortBy === "opportunity") {
      const sev = OPPORTUNITY_SEVERITY.indexOf(a.opportunity) - OPPORTUNITY_SEVERITY.indexOf(b.opportunity)
      if (sev !== 0) return sev
    }
    return b.opportunityInr - a.opportunityInr
  })
  // Long-table rule: DataTable pages these itself (over 20 rows, 10 a page),
  // AFTER its header sort — so a sort ranks the whole list, not one page.

  return (
    <>
      {control}
      <DataTable style={{ tableLayout: "fixed", minWidth: 520 }} pageKey={`${days}|${sortBy}`}>
        <OpportunitiesColgroup />
        <thead>
          <tr>
            <Th>SKU</Th>
            <Th align="right" wrap>Views trend</Th>
            <Th align="right" wrap>View → cart</Th>
            <Th align="right" wrap>Cart → purchase</Th>
            <Th align="right" wrap>Cart → purchase trend</Th>
            <Th align="right" wrap>Signals bad</Th>
            <Th>Opportunity</Th>
            <Th align="right">₹ opportunity</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const views = signalCell("views_trend", r.signals.views_trend)
            const v2c = signalCell("view_to_cart_level", r.signals.view_to_cart_level)
            const c2p = signalCell("cart_to_purchase_level", r.signals.cart_to_purchase_level)
            const c2pTrend = signalCell("cart_to_purchase_trend", r.signals.cart_to_purchase_trend)
            const badCount = signalCell("signals_bad_count", r.signals.signals_bad_count)
            return (
              <Tr key={r.skuId}>
                <Td>
                  <SkuCell name={r.name} image={r.image} subtitle={r.category} wrap />
                </Td>
                <Td align="right" mono style={{ color: views.bad ? "var(--neg)" : "var(--mut2)" }}>{views.text}</Td>
                <Td align="right" mono style={{ color: v2c.bad ? "var(--neg)" : "var(--mut2)" }}>{v2c.text}</Td>
                <Td align="right" mono style={{ color: c2p.bad ? "var(--neg)" : "var(--mut2)" }}>{c2p.text}</Td>
                <Td align="right" mono style={{ color: c2pTrend.bad ? "var(--neg)" : "var(--mut2)" }}>{c2pTrend.text}</Td>
                <Td align="right" mono style={{ color: badCount.bad ? "var(--neg)" : "var(--mut2)" }}>{badCount.text}</Td>
                <Td>
                  <StatusBadge tone={OPPORTUNITY_TONE[r.opportunity]} wrap>{OPPORTUNITY_LABEL[r.opportunity]}</StatusBadge>
                </Td>
                <Td align="right" mono emphasis>{inr(r.opportunityInr)}</Td>
              </Tr>
            )
          })}
        </tbody>
      </DataTable>
      <div className="px-4 md:px-5 pt-2 pb-3 text-[11.5px]" style={{ color: "var(--mut)" }}>
        {d.totalFlagged} flagged SKU{d.totalFlagged === 1 ? "" : "s"} by ₹, ranked · signal columns are each index vs its own
        benchmark (1.0 = at benchmark, below = underperforming) · {" "}
        {Object.entries(d.labelCounts)
          .map(([label, count]) => `${OPPORTUNITY_LABEL[label as V3OpportunityLabel]} ${count}`)
          .join(" · ")}
      </div>
    </>
  )
}
