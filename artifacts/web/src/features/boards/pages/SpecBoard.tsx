/**
 * SpecBoard — renders a board from its SPEC, not from bespoke page code.
 *
 * The spec (served with the board detail, authored in the api-server's
 * board-specs.ts) is the single home of structure and copy: tile keys,
 * titles, questions, actions, legends, named gaps. This component holds NO
 * copy — it maps each tile's vizKind to a data renderer and wraps it in the
 * shared TileCard shell. A new board that composes existing viz kinds is a
 * new spec object and zero new page code, which is what keeps boards
 * recreatable and editable as data (and legible to Ask Munim, which reads
 * the same spec by tile key).
 *
 * Progressive loading: the first two tiles mount immediately (eager). All
 * later tiles render a stable skeleton placeholder and activate only when they
 * approach the viewport via IntersectionObserver. This eliminates the
 * remount/reconnect burst of firing every tile's data hook at once on
 * initial paint. Tile order, bare stat-band behaviour, named gaps, and all
 * copy/actions are fully preserved.
 */
import * as React from "react"
import { isDemoMode } from "@/lib/demo-mode"
import type { ReactNode } from "react"
import { BoardHeader, BoardLoadingStrip, TileCard, useAnyTileLoading } from "@/features/boards/components/BoardChrome"
import { SnapshotFreshness } from "@/features/analytics"
import {
  HourlyNowBandTile,
  StoresNowTile,
  TodayFillTile,
  WeekMonthTile,
  ProductStatusTile,
} from "@/features/analytics/components/HourlyTiles"
import {
  InvStatBandTile,
  InvScorecardTile,
  InvStockoutsTile,
  InvTransfersTile,
  InvCoverTile,
  InvDeadStockTile,
  InvReturnExposureTile,
  InvIndexTile,
  InvAgeingGmroiTile,
} from "@/features/analytics/components/InventoryTiles"
import {
  ProdStatBandTile,
  ProdCatalogPulseTile,
  ProdTopSellersTile,
  ProdWinnersLosersTile,
  ProdSkuMaturityTile,
  ProdAttributesTile,
  ProdCalendarAheadTile,
  ProdCalendarBehindTile,
} from "@/features/analytics/components/ProductTiles"
import {
  WebFlowStatBandTile,
  WebFlowRcaTile,
  WebFlowMobileExperienceTile,
  WebFlowSiteHealthTile,
  WebFlowSearchTile,
  WebFlowPaymentFunnelTile,
  WebFlowProductOpportunitiesTile,
} from "@/features/analytics/components/WebFlowTiles"
import { WebFlowJourneysTile } from "@/features/analytics/components/WebFlowJourneysTile"
import { InputScorecardTile, InputsVsTargetTile } from "@/features/analytics/components/InputMetricsTiles"
import { ActionsTodayTile, parseActionsScope } from "@/features/actions/components/ActionsTodayTile"
import { useSearch } from "wouter"
import { useTileVisible } from "@/features/boards/hooks/useTileVisible"

export interface TileSpecView {
  key: string
  title: string
  subtitle: string
  question: string
  vizKind: string
  action: string
  legend: string[]
  gaps?: string[]
  params?: Record<string, number | string>
  bare?: boolean
}

export interface BoardSpecView {
  slug: string
  title: string
  subtitle: string
  tiles: TileSpecView[]
}

/** vizKind → data renderer. New boards compose these; new kinds register here. */
const VIZ: Record<string, (t: TileSpecView) => ReactNode> = {
  "now-band": (t) => <HourlyNowBandTile nowHour={Number(t.params?.nowHour ?? 16)} />,
  "stores-now": (t) => <StoresNowTile nowHour={Number(t.params?.nowHour ?? 16)} />,
  "today-fill": (t) => <TodayFillTile nowHour={Number(t.params?.nowHour ?? 16)} />,
  "week-month": () => <WeekMonthTile />,
  "product-status": (t) => <ProductStatusTile nowHour={Number(t.params?.nowHour ?? 16)} />,
  "inv-stat-band": () => <InvStatBandTile />,
  "inv-scorecard": () => <InvScorecardTile />,
  "inv-stockouts": () => <InvStockoutsTile />,
  "inv-transfers": () => <InvTransfersTile />,
  "inv-cover": () => <InvCoverTile />,
  "inv-dead-stock": () => <InvDeadStockTile />,
  "inv-return-exposure": () => <InvReturnExposureTile />,
  "inv-index": () => <InvIndexTile />,
  "inv-ageing-gmroi": () => <InvAgeingGmroiTile />,
  "prod-stat-band": () => <ProdStatBandTile />,
  "prod-catalog-pulse": () => <ProdCatalogPulseTile />,
  "prod-top-sellers": () => <ProdTopSellersTile />,
  "prod-winners-losers": () => <ProdWinnersLosersTile />,
  "prod-sku-maturity": () => <ProdSkuMaturityTile />,
  "prod-attributes": () => <ProdAttributesTile />,
  "prod-calendar-ahead": () => <ProdCalendarAheadTile />,
  "prod-calendar-behind": () => <ProdCalendarBehindTile />,
  "web-flow-stat-band": () => <WebFlowStatBandTile />,
  "web-flow-rca": () => <WebFlowRcaTile />,
  "web-flow-mobile-experience": () => <WebFlowMobileExperienceTile />,
  "web-flow-site-health": () => <WebFlowSiteHealthTile />,
  "web-flow-search": () => <WebFlowSearchTile />,
  "web-flow-payment-funnel": () => <WebFlowPaymentFunnelTile />,
  "web-flow-product-opportunities": () => <WebFlowProductOpportunitiesTile />,
  "web-flow-journeys": () => <WebFlowJourneysTile />,
  // "What needs you today" — ONE tile for every board; params.boards scopes it
  // ("inventory-aging", "web-flow,network-pulse", or "all").
  "actions-today": (t) => (
    <ActionsTodayTile
      scope={parseActionsScope(t.params?.boards)}
      collapseAt={t.params?.collapseAt != null ? Number(t.params.collapseAt) : 4}
    />
  ),
  "input-scorecard": () => <InputScorecardTile />,
  "inputs-vs-target": () => <InputsVsTargetTile />,
}

function TileLegend({ t }: { t: TileSpecView }) {
  const [lead, ...rest] = t.legend
  return (
    <>
      {lead && <span>{lead}</span>}
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer" style={{ color: "var(--mut)" }}>
            How this is measured
          </summary>
          <div className="flex flex-col gap-1 mt-1">
            {rest.map((s, i) => (
              <span key={i}>{s}</span>
            ))}
          </div>
        </details>
      )}
    </>
  )
}

/**
 * Skeleton placeholder shown while a deferred tile has not yet entered the
 * viewport. It matches the typical card height so that scrollbar position and
 * layout shift are both minimised.
 *
 * The wrapper div is the element that useTileVisible observes, so it must
 * always be present in the DOM — it is the intersection target.
 */
function TileSkeleton({
  observerRef,
}: {
  observerRef: React.RefObject<HTMLDivElement | null>
}) {
  return (
    <div
      ref={observerRef}
      className="rounded-[14px] border overflow-hidden"
      style={{
        minHeight: 140,
        background: "var(--surface)",
        borderColor: "var(--rule)",
        boxShadow: "var(--shadow-sm)",
      }}
      aria-hidden="true"
    >
      {/* Three muted rows — enough shape to convey "content coming" without distraction */}
      <div className="px-4 md:px-5 pt-4 pb-3 space-y-2">
        <div
          className="h-3.5 w-2/5 rounded"
          style={{ background: "var(--rule2)" }}
        />
        <div
          className="h-2.5 w-3/5 rounded"
          style={{ background: "var(--rule)" }}
        />
      </div>
      <div className="px-4 md:px-5 pb-4 space-y-2">
        {[1, 2, 3].map((i) => (
          <div
            key={i}
            className="h-6 rounded"
            style={{ background: "var(--rule)", opacity: 1 - i * 0.2 }}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * A single tile with progressive activation.
 *
 * - index < 2  → mounts immediately (eager).
 * - index ≥ 2  → renders TileSkeleton until IntersectionObserver fires,
 *                then replaces it with the live tile. The hook/render
 *                function is not called until activation.
 */
function SpecTile({ t, index }: { t: TileSpecView; index: number }) {
  const { ref, visible } = useTileVisible({ index, eagerCount: 2, rootMargin: "400px 0px" })
  // A ?tile= click-through (Actions across boards) may point below the fold.
  // The target tile must exist to be scrolled to, so it skips deferral —
  // TileCard then owns the scroll-and-flash once it mounts.
  const search = useSearch()
  const isRouteTarget = React.useMemo(
    () => new URLSearchParams(search).get("tile") === t.key,
    [search, t.key],
  )
  const show = visible || isRouteTarget

  // Bare stat-band: a plain summary strip with no TileCard shell.
  // The observer ref is still attached to the outer div so deferred bare
  // tiles also benefit from progressive loading.
  if (t.bare) {
    if (!show) {
      return (
        <div
          ref={ref}
          style={{ minHeight: 56 }}
          aria-hidden="true"
        />
      )
    }
    const render = VIZ[t.vizKind]
    return (
      <div key={t.key}>
        {render ? render(t) : (
          <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
            This tile&rsquo;s viz kind &ldquo;{t.vizKind}&rdquo; has no renderer yet.
          </div>
        )}
      </div>
    )
  }

  // Deferred card tile — show skeleton until viewport approach.
  if (!show) {
    return (
      <TileSkeleton observerRef={ref} />
    )
  }

  const render = VIZ[t.vizKind]
  const body = render ? (
    render(t)
  ) : (
    <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
      This tile&rsquo;s viz kind &ldquo;{t.vizKind}&rdquo; has no renderer yet.
    </div>
  )

  return (
    <TileCard
      title={t.title}
      subtitle={t.subtitle}
      tileRef={t.key}
      legend={t.legend.length > 0 ? <TileLegend t={t} /> : undefined}
      action={t.action || undefined}
    >
      {body}
      {t.gaps && t.gaps.length > 0 && (
        // Named gaps stay on the tile (guideline 1.3) but folded: one line closed, the list on demand.
        <details className="mx-4 md:mx-5 mb-3 text-[11.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
          <summary className="cursor-pointer select-none" style={{ color: "var(--warn)" }}>
            {t.gaps.length === 1 ? "1 known gap" : `${t.gaps.length} known gaps`}
          </summary>
          <div className="flex flex-col gap-1 mt-1">
            {t.gaps.map((g, i) => (
              <span key={i}>{g}</span>
            ))}
          </div>
        </details>
      )}
    </TileCard>
  )
}

export function SpecBoard({
  spec,
  boardTitle,
  section,
}: {
  spec: BoardSpecView
  boardTitle: string
  section: string
}) {
  // SpecBoard composes arbitrary vizKind components, each owning its own
  // query — there is no single "is this board's data pending" boolean to
  // read the way SalesBoard reads its React Query states directly, so the
  // loading strip instead watches the DOM for the same TileLoading marker
  // every one of those tiles already renders while its own query is pending.
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const tilesLoading = useAnyTileLoading(containerRef)

  return (
    // data-print-page: print mode (lib/print-prepare.ts) caps this wrapper at
    // the printed column's width on screen so tables and tiles are measured
    // as they will print.
    <div ref={containerRef} className="px-6 md:px-8 py-6 pb-4 max-w-[1280px] mx-auto w-full animate-rise" data-print-page>
      <BoardHeader
        section={section}
        slug={spec.slug}
        title={boardTitle}
        subtitle={spec.subtitle}
        askRef={spec.slug}
        askLabel={boardTitle}
        freshness={isDemoMode() ? undefined : <SnapshotFreshness board={spec.slug} />}
      />
      <BoardLoadingStrip visible={tilesLoading} />
      <div className="mt-6 flex flex-col gap-3.5">
        {spec.tiles.map((t, index) => (
          // key on the outer element preserves tile order when the spec changes.
          <SpecTile key={t.key} t={t} index={index} />
        ))}
      </div>
    </div>
  )
}
