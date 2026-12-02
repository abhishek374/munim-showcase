/**
 * Sales snapshot — the full row-grammar tile.
 *
 * Extracted VERBATIM from SalesBoard.tsx so the board and the pulse digest
 * render the SAME component rather than two implementations that drift apart.
 * The board passes live v3 rows; the digest passes rows resolved from a saved
 * card spec. Nothing in here knows which caller it has, which is the point.
 *
 * Everything it needs was already shared (boards/lib/windows, BoardChrome), so
 * this move introduced no new logic — only a prop boundary where the page's
 * `net` query used to be read directly.
 */
import { useState } from "react"
import {
  TileCard,
  TileLoading,
  TileError,
  DataTable,
  Th,
  Td,
  Tr,
  MetricCell,
  inr,
  num,
  pct,
} from "@/features/boards/components/BoardChrome"
import { deltaToneColor, type SnapshotModel } from "@/features/boards/lib/windows"

/** One channel's figures for a window — null when that channel has no data. */
type ChannelAgg = SnapshotModel["sections"][number]["windows"][number]["network"]
import { useIsMobile } from "@/hooks/use-mobile"
import { useHasPhysicalStores, useSalesVocabulary } from "@/features/boards/capabilities"
import { useMetaChannelModel } from "@/features/boards/channels"

export function SalesSnapshotTile({
  model,
  presentation,
  isLoading = false,
  error = null,
  tileRef,
}: {
  /** The aggregated grid. Built by @workspace/board-grammar — by the board in
   *  the browser, by the pulse adapter on the server. One builder, so the tile
   *  and the card it becomes cannot show different numbers. */
  model: SnapshotModel | null
  /** What a reader had collapsed when they made a pulse from this tile. */
  presentation?: { collapsed?: string[] } | null
  isLoading?: boolean
  error?: Error | null
  /** TileCard drives "Ask about this" and "Create a pulse from this" off it.
   *  Required: the digest card knows the tile it was created from and passes
   *  the same ref, so both affordances keep working there. */
  tileRef: string
}) {
  const isMobile = useIsMobile()
  // No physical stores (capability gating): no Retail column — hidden, never a
  // column of dashes. Network and Website remain. Always shown in legacy mode.
  const hasStores = useHasPhysicalStores()
  // Channel model: a one-channel brand's Website columns repeat Network's, so
  // they are not drawn; a note names what Network is. Legacy: unchanged.
  const channelModel = useMetaChannelModel()
  const showWeb = channelModel.breakdown
  // The words: Bills / Avg bill / Network for the chain (legacy, the demo);
  // Orders / AOV / All channels for a brand with no physical stores.
  const v = useSalesVocabulary()
  const groups = [
    v.total,
    ...(hasStores ? (["Retail stores"] as const) : []),
    ...(showWeb ? (["Website"] as const) : []),
  ] as const
  // Seeded from the pulse's stored presentation so a card opens the way the
  // table did when someone clicked it; the board passes none and starts fresh
  // with every section open (the board-wide Collapsed control that used to
  // seed this went with SectionsContext, 16-Sep-2026).
  const [closed, setClosed] = useState<Record<string, boolean>>(() =>
    Object.fromEntries((presentation?.collapsed ?? []).map((label) => [label, true])),
  )
  const sections = model?.sections ?? []

  // What "create a pulse from this" should carry: the sections shut right now.
  const collapsedNow = sections.map((s) => s.label).filter((label) => closed[label] === true)

  return (
    <TileCard
      title="Sales snapshot"
      subtitle={
        "Each of the last ten days — so the previous Saturday, Friday and Thursday sit next to yesterday's — then averages, then totals." +
        // Only name the split the tile draws: one channel draws the total alone.
        (hasStores && showWeb
          ? ` ${v.total} first, then the retail-store and website split side by side.`
          : showWeb
            ? ` ${v.total} first, then the website beside it.`
            : "")
      }
      tileRef={tileRef}
      presentation={{ collapsed: collapsedNow }}
      legend={
        <>
          <span>
            Rows are grouped: <b>Each day</b> is that day alone, <b>Average per day</b> divides the window by its
            days, <b>Total</b> is the window added up. A running month is only ever compared with finished ones as
            an average.
          </span>
          <span>
            <b>Expected</b> = the demand forecast — a model that knows the festival calendar and the day of week.
            It is not last week and not an average.
          </span>
          {hasStores ? (
            <span>
              <b>{v.total}</b> is the whole business; <b>Retail stores</b> and <b>Website</b> are the two channels that
              make it up — so their Sales add to {v.total}'s. <b>{v.avgOrderTerm}</b> is a ratio, never averaged or totalled.
            </span>
          ) : (
            <span>
              <b>{v.total}</b> is the whole business{showWeb ? <>; <b>Website</b> is the channel it sells through</> : ""}. <b>{v.avgOrderTerm}</b> is
              a ratio, never averaged or totalled.
            </span>
          )}
          {channelModel.overallNote && <span>{channelModel.overallNote.replace(/^Overall/, v.total)}.</span>}
        </>
      }
      action="Read the ten days first, comparing like weekday with like weekday: one bad Saturday is weather, two in a row is a problem. Then check the running month against the two finished ones."
    >
      {isLoading ? (
        <TileLoading rows={10} />
      ) : error != null ? (
        <TileError error={error} />
      ) : isMobile ? (
        /* Narrow layout: rows become cards. A six-column table at 390px is
           unreadable; each window becomes a card with a key-value grid —
           the mockup's PHONE_JS pattern, expressed as a renderer. */
        <div>
          {sections.map((sec) => {
            const isClosed = closed[sec.label] === true
            const drawn = sec.windows
              .map((w) => ({ w, agg: w.network, sto: w.retail, web: w.web }))
            const visible = isClosed ? drawn.slice(0, 1) : drawn
            return (
              <div key={sec.label}>
                <button
                  onClick={() => setClosed((c) => ({ ...c, [sec.label]: c[sec.label] !== true }))}
                  aria-expanded={!isClosed}
                  className="w-full flex items-center gap-2 px-4 py-2 text-[12px] font-semibold border-t"
                  style={{ background: "var(--hov)", borderColor: "var(--rule)" }}
                >
                  <span
                    className="num flex items-center justify-center w-[15px] h-[15px] rounded-[3px] border text-[11px] leading-none"
                    style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                  >
                    {isClosed ? "+" : "−"}
                  </span>
                  {sec.label}
                </button>
                {visible.map(({ w, agg, sto, web }) => (
                  <div key={w.key} className="px-4 py-2.5 border-t" style={{ borderColor: "var(--rule)" }}>
                    <div className="flex items-baseline gap-2 mb-1.5">
                      <span className="text-[12.5px] font-semibold">{w.label}</span>
                      {w.note && (
                        <span className="text-[9.5px]" style={{ color: "var(--mut2)" }}>
                          {w.note}
                        </span>
                      )}
                    </div>
                    {/* Three a row at 375px (Sales · Orders · AOV): at a 96px floor only two
                        fit and AOV sat alone on a second row (20-Nov-2026). */}
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(76px,1fr))" }}>
                      {[
                        ["Sales", inr(agg!.sales), agg!.vsExpectedPct == null ? null : `${pct(agg!.vsExpectedPct)} vs expected`, deltaToneColor(agg!.vsExpectedPct)],
                        [v.orders, num(Math.round(agg!.bills)), null, undefined],
                        [v.avgOrder, agg!.avgBill == null ? "—" : `₹${Math.round(agg!.avgBill).toLocaleString("en-IN")}`, null, undefined],
                        ...(hasStores
                          ? [["Retail sales", sto == null ? "—" : inr(sto.sales), sto == null ? null : `${num(Math.round(sto.bills))} ${v.ordersLower} · ₹${Math.round(sto.avgBill ?? 0).toLocaleString("en-IN")}`, undefined]]
                          : []),
                        ...(showWeb
                          ? [["Web sales", web == null ? "—" : inr(web.sales), web == null ? null : `${num(Math.round(web.bills))} ${v.ordersLower} · ₹${Math.round(web.avgBill ?? 0).toLocaleString("en-IN")}`, undefined]]
                          : []),
                      ].map(([k, v, s, sc]) => (
                        <div key={k as string} className="flex flex-col">
                          <span className="text-[9.5px] leading-tight" style={{ color: "var(--mut2)" }}>
                            {k}
                          </span>
                          <span className="num text-[13px] font-semibold leading-tight">{v}</span>
                          {s && (
                            <span className="text-[9px] leading-tight" style={{ color: (sc as string) ?? "var(--mut2)" }}>
                              {s}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )
          })}
        </div>
      ) : (
        <DataTable>
          <thead>
            <tr>
              <th
                rowSpan={2}
                className="text-[12.5px] font-bold whitespace-nowrap px-2 pb-1 pl-2.5 align-bottom"
                style={{ color: "var(--mut2)", textAlign: "left" }}
              >
                Window
              </th>
              {groups.map((g, i) => (
                <th
                  key={g}
                  colSpan={3}
                  className={`text-[12.5px] font-bold whitespace-nowrap px-2 pb-[3px] text-center${i === groups.length - 1 ? " pr-3" : ""}`}
                  style={{ color: "var(--mut)", borderLeft: "1px solid var(--rule)" }}
                >
                  {g}
                </th>
              ))}
            </tr>
            <tr>
              {groups.map((_, g) => g).flatMap((g) => [
                <Th key={`s${g}`} align="right">Sales</Th>,
                <Th key={`b${g}`} align="right">{v.orders}</Th>,
                <Th key={`a${g}`} align="right">{v.avgOrder}</Th>,
              ])}
            </tr>
          </thead>
          <tbody>
            {sections.map((sec) => {
              const isClosed = closed[sec.label] === true
              const drawn = sec.windows
                .map((w) => ({ w, agg: w.network, sto: w.retail, web: w.web }))
              const visible = isClosed ? drawn.slice(0, 1) : drawn
              const chanTriple = (a: ChannelAgg, keyBase: string) =>
                a == null
                  ? [
                      <Td key={`${keyBase}-s`} align="right" mono><span style={{ color: "var(--mut2)" }}>—</span></Td>,
                      <Td key={`${keyBase}-b`} align="right" mono><span style={{ color: "var(--mut2)" }}>—</span></Td>,
                      <Td key={`${keyBase}-a`} align="right" mono><span style={{ color: "var(--mut2)" }}>—</span></Td>,
                    ]
                  : [
                      <Td key={`${keyBase}-s`} align="right" mono>{inr(a.sales)}</Td>,
                      <Td key={`${keyBase}-b`} align="right" mono>{num(Math.round(a.bills))}</Td>,
                      <Td key={`${keyBase}-a`} align="right" mono>{a.avgBill == null ? "—" : `₹${Math.round(a.avgBill).toLocaleString("en-IN")}`}</Td>,
                    ]
              return [
                <tr key={sec.label} style={{ background: "var(--hov)" }} data-print-section-head>
                  <td colSpan={1 + groups.length * 3} className="px-2.5 py-[3px]">
                    <button
                      onClick={() => setClosed((c) => ({ ...c, [sec.label]: c[sec.label] !== true }))}
                      aria-expanded={!isClosed}
                      className="flex items-center gap-2 text-[13px] font-bold"
                    >
                      {/* The ± box is chrome and stays off the print; the
                          label and note beside it are content and stay. */}
                      <span
                        className="num flex items-center justify-center w-[15px] h-[15px] rounded-[3px] border text-[11px] leading-none"
                        style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                        data-no-print
                      >
                        {isClosed ? "+" : "−"}
                      </span>
                      {sec.label}
                      <span className="font-normal text-[10.5px]" style={{ color: "var(--mut2)" }}>
                        {sec.note}
                      </span>
                    </button>
                  </td>
                </tr>,
                ...visible.map(({ w, agg, sto, web }) => (
                  <Tr key={w.key}>
                    <Td emphasis>
                      {w.label}
                      {w.note && (
                        <div className="text-[10.5px] font-normal leading-none mt-0.5" style={{ color: "var(--mut2)" }}>
                          {w.note}
                        </div>
                      )}
                    </Td>
                    <Td align="right">
                      <MetricCell
                        main={inr(agg!.sales)}
                        sub={agg!.vsExpectedPct == null ? null : `${pct(agg!.vsExpectedPct)} vs expected`}
                        subColor={deltaToneColor(agg!.vsExpectedPct)}
                      />
                    </Td>
                    <Td align="right" mono>{num(Math.round(agg!.bills))}</Td>
                    <Td align="right" mono>
                      {agg!.avgBill == null ? "—" : `₹${Math.round(agg!.avgBill).toLocaleString("en-IN")}`}
                    </Td>
                    {hasStores && chanTriple(sto, `${w.key}-sto`)}
                    {showWeb && chanTriple(web, `${w.key}-web`)}
                  </Tr>
                )),
              ]
            })}
          </tbody>
        </DataTable>
      )}
    </TileCard>
  )
}
