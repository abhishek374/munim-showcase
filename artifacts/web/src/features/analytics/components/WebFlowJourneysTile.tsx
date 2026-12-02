/**
 * web-flow-journeys — the Journeys tile on the Web Flow board.
 *
 * Wired to /data/v3/web-flow/journeys (metrics/web_flow.py's journeys_payload,
 * the same frames the journey_* registry functions read for Ask Munim — one
 * computation, so the Sankey here and "what are the dominant journeys" in
 * chat cannot disagree).
 *
 * The interaction is segment-driven, Mixpanel-style:
 *   • SEGMENT — a compact dropdown (Popover + Command) picks 1–3 events (AND:
 *     sessions containing all of them) from the raw Pixel event names plus the
 *     column-derived ones the data-service exposes (search_suggestion_click,
 *     client_error, …), each row showing its session count; derived events
 *     carry their definition as a secondary line. The selection also renders
 *     as small removable chips next to the trigger — a chip wall of all ~13
 *     events read as too many, so only the chosen ones show as chips.
 *   • FREEZE — "Freeze funnel to this segment" recomputes the whole funnel
 *     (nodes, links, paths, hot SKUs, outcome) over cohort sessions only;
 *     off, the Sankey stays on everyone and only the event-stats panel is
 *     about the segment.
 *   • COMPARE — "Compare with everyone else" draws the segment's Sankey and
 *     the rest's, same window, with a compact comparison table (sample
 *     sizes, stage shares, purchase rate, ₹/session, Δ in pp).
 *   • EVENT STATS — reach, open → event, event → purchase, full-funnel
 *     conversion with vs without + lift ratio, ₹/session with vs without,
 *     the ordered STEP FUNNEL (open → [events] → cart → checkout → purchase)
 *     and the immediately-before / -after events of each chosen event.
 *   • BREAKDOWN — the scope's funnel by device_type / utm_source.
 *
 * The Sankey is drawn by hand in SVG (no chart library) — stage nodes in
 * ink, 'left' nodes in grey at the foot of the next column, ribbon width ∝
 * sessions, ONE accent hue on the single most common path, grey on every
 * exit ribbon, ink-tint on everything else. Drawn twice per guideline 5 — a
 * pane layout and a phone layout with their own viewBox, label density and
 * node width — never one drawing scaled across both.
 *
 * Controls: the 7D/14D/28D window and the breakdown pick sit in the card
 * header (TileControls → top-right slot, guideline 7); the segment chips and
 * the two toggles drive the body and sit inline above it.
 */
import { useMemo, useState } from "react"
import { ChevronDown, X } from "lucide-react"
import {
  DataTable,
  Th,
  Td,
  Tr,
  TileLoading,
  TileError,
  inr,
  num,
} from "@/features/boards/components/BoardChrome"
import { TileControls, Segmented, SkuCell } from "@/features/boards/components/TableGrammar"
import { useIsMobile } from "@/hooks/use-mobile"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Checkbox } from "@/components/ui/checkbox"
import {
  useV3WebFlowJourneys,
  type V3JourneyAround,
  type V3JourneyBreakdown,
  type V3JourneyEventStats,
  type V3JourneyFunnelBlock,
  type V3JourneyNeighbour,
  type V3JourneyStage,
  type V3JourneyWindow,
  type V3WebFlowJourneys,
} from "../api-v3"

const WINDOWS = [
  [7, "7D"],
  [14, "14D"],
  [28, "28D"],
] as const

const BREAKDOWNS = [
  ["", "No breakdown"],
  ["device_type", "By device"],
  ["utm_source", "By source"],
] as const

const MAX_SEGMENT_EVENTS = 3

const STAGE_LABEL: Record<string, string> = {
  land: "Land",
  search: "Search",
  product: "Product",
  cart: "Cart",
  checkout: "Checkout",
  purchase: "Purchase",
  exit: "left",
  open: "Open",
}

function stageLabel(s: string): string {
  return STAGE_LABEL[s] ?? s
}

function humanEvent(e: string): string {
  return e.replace(/_/g, " ")
}

function pctPlain(n: number | null | undefined, digits = 1): string {
  return n == null || !Number.isFinite(n) ? "—" : `${n.toFixed(digits)}%`
}

function ppDelta(a: number | null | undefined, b: number | null | undefined, digits = 1): string {
  if (a == null || b == null) return "—"
  const d = a - b
  return `${d > 0 ? "+" : ""}${d.toFixed(digits)}pp`
}

// ── Sankey layout (pure) ──────────────────────────────────────────────────────

interface SankeyOpts {
  width: number
  height: number
  nodeW: number
  padX: number
  padTop: number
  padBottom: number
  gap: number
}

interface LNode {
  id: string
  col: number
  kind: "stage" | "exit"
  label: string
  sessions: number
  sharePct: number | null
  value: number
  x: number
  y: number
  h: number
}

interface LLink {
  from: string
  to: string
  sessions: number
  d: string
  tone: "accent" | "flow" | "exit"
}

interface SankeyLayout {
  nodes: LNode[]
  links: LLink[]
  /** Sessions on backward (revisit) links the funnel drawing cannot show. */
  loopSessions: number
}

function layoutSankey(stages: V3JourneyStage[], b: V3JourneyFunnelBlock, o: SankeyOpts): SankeyLayout {
  const colOf = new Map<string, number>(stages.map((s, i) => [s, i]))
  const cols = stages.length
  const nodes = new Map<string, LNode>()
  for (const n of b.nodes) {
    const col = colOf.get(n.stage)
    if (col == null) continue
    nodes.set(n.stage, {
      id: n.stage, col, kind: "stage", label: stageLabel(n.stage),
      sessions: n.sessions, sharePct: n.sharePct, value: n.sessions, x: 0, y: 0, h: 0,
    })
  }

  const drawn: { from: string; to: string; sessions: number }[] = []
  let loopSessions = 0
  for (const l of b.links) {
    const fc = colOf.get(l.from)
    if (fc == null) continue
    if (l.to === "exit") {
      const id = `exit:${l.from}`
      // 'left' sits at the foot of the NEXT column — the shopper dropped out
      // on the way to whatever came next, not inside the stage they were on.
      const col = Math.min(fc + 1, cols - 1)
      nodes.set(id, {
        id, col, kind: "exit", label: "left", sessions: l.sessions, sharePct: null,
        value: l.sessions, x: 0, y: 0, h: 0,
      })
      drawn.push({ from: l.from, to: id, sessions: l.sessions })
      continue
    }
    const tc = colOf.get(l.to)
    if (tc == null) continue
    if (tc <= fc) {
      loopSessions += l.sessions
      continue
    }
    drawn.push({ from: l.from, to: l.to, sessions: l.sessions })
  }

  const inSum = new Map<string, number>()
  const outSum = new Map<string, number>()
  for (const l of drawn) {
    outSum.set(l.from, (outSum.get(l.from) ?? 0) + l.sessions)
    inSum.set(l.to, (inSum.get(l.to) ?? 0) + l.sessions)
  }
  for (const n of nodes.values()) {
    n.value = Math.max(n.value, inSum.get(n.id) ?? 0, outSum.get(n.id) ?? 0)
  }

  const byCol: LNode[][] = Array.from({ length: cols }, () => [])
  for (const n of nodes.values()) byCol[n.col].push(n)
  for (const list of byCol) list.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "stage" ? -1 : 1))

  const maxSum = Math.max(0, ...byCol.map((list) => list.reduce((s, n) => s + n.value, 0)))
  const maxCount = Math.max(1, ...byCol.map((list) => list.length))
  const usable = o.height - o.padTop - o.padBottom - o.gap * (maxCount - 1)
  const k = maxSum > 0 ? usable / maxSum : 0
  const span = o.width - 2 * o.padX - o.nodeW

  byCol.forEach((list, i) => {
    const x = o.padX + (cols > 1 ? (i * span) / (cols - 1) : 0)
    for (const n of list) {
      n.x = x
      n.h = n.value > 0 ? Math.max(n.value * k, 1.5) : 0
    }
    // Stage node hangs from the top band; the 'left' node is pinned to the
    // floor so every exit ribbon visibly drops away from the funnel.
    let y = o.padTop
    for (const n of list) {
      if (n.kind === "stage") {
        n.y = y
        y += n.h + o.gap
      } else {
        n.y = o.height - o.padBottom - n.h
      }
    }
  })

  const dominant = new Set<string>()
  const top = b.topPaths[0]?.path ?? []
  for (let i = 0; i + 1 < top.length; i++) {
    if (top[i + 1] !== "exit") dominant.add(`${top[i]}|${top[i + 1]}`)
  }

  const outOff = new Map<string, number>()
  const inOff = new Map<string, number>()
  const bySourceOrder = [...drawn].sort(
    (a, b) => nodes.get(a.to)!.y - nodes.get(b.to)!.y || b.sessions - a.sessions,
  )
  const sy = new Map<typeof drawn[number], number>()
  for (const l of bySourceOrder) {
    const n = nodes.get(l.from)!
    const off = outOff.get(l.from) ?? 0
    sy.set(l, n.y + off)
    outOff.set(l.from, off + l.sessions * k)
  }
  const byTargetOrder = [...drawn].sort(
    (a, b) => nodes.get(a.from)!.y - nodes.get(b.from)!.y || b.sessions - a.sessions,
  )
  const links: LLink[] = []
  for (const l of byTargetOrder) {
    const from = nodes.get(l.from)!
    const to = nodes.get(l.to)!
    const off = inOff.get(l.to) ?? 0
    const ty = to.y + off
    inOff.set(l.to, off + l.sessions * k)
    const y0 = sy.get(l)!
    const w = Math.max(l.sessions * k, 0.75)
    const x0 = from.x + o.nodeW
    const x1 = to.x
    const cx = (x0 + x1) / 2
    const dPath =
      `M${x0},${y0} C${cx},${y0} ${cx},${ty} ${x1},${ty} ` +
      `L${x1},${ty + w} C${cx},${ty + w} ${cx},${y0 + w} ${x0},${y0 + w} Z`
    const tone: LLink["tone"] =
      to.kind === "exit" ? "exit" : dominant.has(`${l.from}|${l.to}`) ? "accent" : "flow"
    links.push({ from: l.from, to: l.to, sessions: l.sessions, d: dPath, tone })
  }
  // Paint exits first, the accent last, so the path that matters sits on top.
  const rank = { exit: 0, flow: 1, accent: 2 }
  links.sort((a, b) => rank[a.tone] - rank[b.tone])

  return { nodes: [...nodes.values()], links, loopSessions }
}

const TONE_FILL: Record<LLink["tone"], { fill: string; opacity: number }> = {
  accent: { fill: "var(--acc)", opacity: 0.55 },
  flow: { fill: "var(--ink)", opacity: 0.14 },
  exit: { fill: "var(--mut2)", opacity: 0.32 },
}

function JourneySankey({ stages, block, phone }: { stages: V3JourneyStage[]; block: V3JourneyFunnelBlock; phone: boolean }) {
  // Two drawings, not one scaled: the phone box gets its own proportions,
  // thinner nodes and one-line labels so nothing renders at 2px.
  const o: SankeyOpts = phone
    ? { width: 360, height: 250, nodeW: 8, padX: 8, padTop: 30, padBottom: 28, gap: 10 }
    : { width: 760, height: 280, nodeW: 10, padX: 12, padTop: 34, padBottom: 18, gap: 14 }
  const L = useMemo(() => layoutSankey(stages, block, o), [stages, block, phone]) // eslint-disable-line react-hooks/exhaustive-deps
  const font = phone ? 9.5 : 11
  const cols = stages.length
  const anchor = (col: number) => (col === 0 ? "start" : col === cols - 1 ? "end" : "middle")
  const labelX = (n: LNode) => (n.col === 0 ? n.x : n.col === cols - 1 ? n.x + o.nodeW : n.x + o.nodeW / 2)

  return (
    <svg
      viewBox={`0 0 ${o.width} ${o.height}`}
      width="100%"
      style={{ display: "block", height: "auto" }}
      role="img"
      aria-label={`${block.label}: session journeys through the funnel stages, ribbon width proportional to sessions`}
    >
      {L.links.map((l) => (
        <path
          key={`${l.from}>${l.to}`}
          d={l.d}
          fill={TONE_FILL[l.tone].fill}
          fillOpacity={TONE_FILL[l.tone].opacity}
        >
          <title>{`${stageLabel(l.from)} → ${l.to.startsWith("exit:") ? "left" : stageLabel(l.to)} · ${num(l.sessions)} sessions`}</title>
        </path>
      ))}
      {L.loopSessions > 0 && (
        // A funnel drawing runs left to right; a sequenced Pixel would add
        // backward (revisit) links it cannot show — say so rather than drop
        // them silently.
        <text x={o.width - o.padX} y={o.height - 2} fontSize={font} textAnchor="end" fill="var(--mut2)">
          + {num(L.loopSessions)} sessions on revisit steps not drawn
        </text>
      )}
      {L.nodes.map((n) => (
        <g key={n.id}>
          <rect
            x={n.x}
            y={n.y}
            width={o.nodeW}
            height={n.h}
            rx={1.5}
            fill={n.kind === "stage" ? "var(--ink)" : "var(--mut2)"}
          >
            <title>{`${n.label} · ${num(n.sessions)} sessions${n.sharePct != null ? ` · ${pctPlain(n.sharePct)}` : ""}`}</title>
          </rect>
          {n.kind === "stage" ? (
            phone ? (
              // Six labels across 360 units collide on one row — stagger
              // odd columns onto a second row (checked at 390px, guideline 5).
              <text
                x={labelX(n)}
                y={n.col % 2 === 0 ? o.padTop - 16 : o.padTop - 5}
                fontSize={font}
                textAnchor={anchor(n.col)}
                fill="var(--ink)"
              >
                {n.label}
                <tspan fill="var(--mut)"> {n.sharePct != null ? Math.round(n.sharePct) + "%" : ""}</tspan>
              </text>
            ) : (
              <>
                <text x={labelX(n)} y={o.padTop - 20} fontSize={font} fontWeight={600} textAnchor={anchor(n.col)} fill="var(--ink)">
                  {n.label}
                </text>
                <text x={labelX(n)} y={o.padTop - 7} fontSize={font} textAnchor={anchor(n.col)} fill="var(--mut)">
                  {num(n.sessions)} · {pctPlain(n.sharePct, 0)}
                </text>
              </>
            )
          ) : (
            n.h > 0 && (
              <text
                x={labelX(n)}
                y={o.height - o.padBottom + font + 2 + (phone && n.col % 2 === 0 ? font + 1 : 0)}
                fontSize={font}
                textAnchor={anchor(n.col)}
                fill="var(--mut)"
              >
                {phone ? `↓${num(n.sessions)}` : `left · ${num(n.sessions)}`}
              </text>
            )
          )}
        </g>
      ))}
    </svg>
  )
}

// ── Segment chips + toggles ───────────────────────────────────────────────────

function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <label className="inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: disabled ? "var(--mut2)" : "var(--mut)" }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

/**
 * The segment picker itself — a Popover + Command dropdown (house style,
 * matching the shadcn primitives already vendored under components/ui) with
 * a searchable, checkbox list of every event. A chip wall of all ~13 events
 * read as too many to the founder; the trigger names what's picked and the
 * dropdown holds the rest, with only the SELECTED events (≤3) surfacing as
 * small removable chips beside it.
 */
function SegmentPicker({
  d, selected, onToggle,
}: {
  d: V3WebFlowJourneys
  selected: string[]
  onToggle: (e: string) => void
}) {
  const [open, setOpen] = useState(false)
  const full = selected.length >= MAX_SEGMENT_EVENTS
  const selectedSet = new Set(selected)
  const triggerLabel = selected.length ? selected.map(humanEvent).join(" + ") : "everyone"

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="text-[11.5px] pl-2.5 pr-2 h-[22px] rounded-[7px] border inline-flex items-center gap-1.5 max-w-[280px]"
            style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--mut)" }}
          >
            <span className="truncate">
              Segment: <span style={{ color: "var(--ink)" }}>{triggerLabel}</span>
            </span>
            <span className="shrink-0 num" style={{ color: "var(--mut2)" }}>
              ({selected.length}/{MAX_SEGMENT_EVENTS})
            </span>
            <ChevronDown className="h-3 w-3 shrink-0" style={{ color: "var(--mut2)" }} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 p-0">
          <Command>
            <div
              className="text-[10.5px] uppercase px-3 pt-2.5 pb-1.5"
              style={{ color: "var(--mut2)", letterSpacing: ".06em" }}
            >
              Segment · sessions containing all of {selected.length ? `(${selected.length}/${MAX_SEGMENT_EVENTS})` : "— pick up to 3"}
            </div>
            <CommandInput placeholder="Search events…" className="text-[12.5px]" />
            <CommandList>
              <CommandEmpty className="text-[12px]">No matching events.</CommandEmpty>
              <CommandGroup>
                {d.availableEvents.map((o) => {
                  const on = selectedSet.has(o.event)
                  const off = !on && full
                  return (
                    <CommandItem
                      key={o.event}
                      value={humanEvent(o.event)}
                      disabled={off}
                      onSelect={() => onToggle(o.event)}
                      className="text-[12.5px] items-start gap-2 py-1.5"
                    >
                      <Checkbox checked={on} disabled={off} className="mt-0.5 shrink-0" />
                      <span className="flex-1 min-w-0">
                        <span
                          className="block truncate"
                          style={{
                            color: off ? "var(--mut2)" : "var(--ink)",
                            textDecoration: o.derived ? "underline dotted" : undefined,
                            textUnderlineOffset: 3,
                          }}
                        >
                          {humanEvent(o.event)}
                        </span>
                        {o.derived && o.definition && (
                          <span className="block truncate text-[10.5px]" style={{ color: "var(--mut2)" }}>
                            {o.definition}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 num text-[11.5px]" style={{ color: off ? "var(--mut2)" : "var(--mut)" }}>
                        {num(o.sessions)}
                      </span>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>

      {selected.map((e) => (
        <button
          key={e}
          type="button"
          onClick={() => onToggle(e)}
          className="text-[11.5px] pl-2 pr-1.5 h-[22px] rounded-[7px] border inline-flex items-center gap-1"
          style={{ borderColor: "var(--ink)", background: "var(--ink)", color: "var(--bg)" }}
        >
          {humanEvent(e)}
          <X className="h-3 w-3" />
        </button>
      ))}
    </div>
  )
}

function SegmentBar({
  d, selected, onToggle, freeze, setFreeze, compare, setCompare,
}: {
  d: V3WebFlowJourneys
  selected: string[]
  onToggle: (e: string) => void
  freeze: boolean
  setFreeze: (v: boolean) => void
  compare: boolean
  setCompare: (v: boolean) => void
}) {
  return (
    <div className="px-4 md:px-5 pt-3 pb-1">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SegmentPicker d={d} selected={selected} onToggle={onToggle} />
        {selected.length > 0 && (
          <div className="flex flex-wrap gap-4">
            <Toggle checked={freeze} onChange={setFreeze} label="Freeze funnel to this segment" disabled={compare} />
            <Toggle checked={compare} onChange={setCompare} label="Compare with everyone else" />
          </div>
        )}
      </div>
    </div>
  )
}

// ── Tables ────────────────────────────────────────────────────────────────────

function PathText({ path }: { path: string[] }) {
  return (
    <span>
      {path.map((s, i) => (
        <span key={i}>
          {i > 0 && <span style={{ color: "var(--mut2)" }}> → </span>}
          <span style={{ color: s === "exit" ? "var(--mut)" : "var(--ink)" }}>{stageLabel(s)}</span>
        </span>
      ))}
    </span>
  )
}

function TopPathsTable({ b }: { b: V3JourneyFunnelBlock }) {
  return (
    <DataTable style={{ minWidth: undefined }}>
      <thead>
        <tr>
          <Th>Path</Th>
          <Th align="right">Sessions</Th>
          <Th align="right">Share</Th>
        </tr>
      </thead>
      <tbody>
        {b.topPaths.map((p, i) => (
          <Tr key={p.path.join(">")} emphasis={i === 0}>
            <Td>
              <PathText path={p.path} />
            </Td>
            {/* A five-stage path is long; the numbers must never be the thing that wraps or clips. */}
            <Td align="right" mono style={{ whiteSpace: "nowrap" }}>{num(p.sessions)}</Td>
            <Td align="right" mono emphasis={i === 0} style={{ whiteSpace: "nowrap" }}>{pctPlain(p.sharePct)}</Td>
          </Tr>
        ))}
      </tbody>
    </DataTable>
  )
}

function HotSkusTable({ b }: { b: V3JourneyFunnelBlock }) {
  if (!b.hotSkus.length) {
    return (
      <div className="text-[13px] py-3" style={{ color: "var(--mut)" }}>
        No cart-adds in this set of sessions.
      </div>
    )
  }
  return (
    <DataTable style={{ minWidth: undefined }}>
      <thead>
        <tr>
          <Th>Hot in carts</Th>
          <Th align="right" wrap>Cart sessions</Th>
          <Th align="right">Share</Th>
        </tr>
      </thead>
      <tbody>
        {b.hotSkus.map((s) => (
          <Tr key={s.skuId}>
            <Td>
              <SkuCell name={s.name} image={s.image} wrap />
            </Td>
            <Td align="right" mono>{num(s.cartSessions)}</Td>
            <Td align="right" mono>{pctPlain(s.sharePct)}</Td>
          </Tr>
        ))}
      </tbody>
    </DataTable>
  )
}

function CompareTable({ stages, a, b }: { stages: V3JourneyStage[]; a: V3JourneyFunnelBlock; b: V3JourneyFunnelBlock }) {
  const share = (blk: V3JourneyFunnelBlock, s: V3JourneyStage) => blk.nodes.find((n) => n.stage === s)?.sharePct ?? null
  return (
    <DataTable style={{ minWidth: undefined }}>
      <thead>
        <tr>
          <Th>Segment vs everyone else</Th>
          <Th align="right" wrap>{a.label} · n={num(a.sessions)}</Th>
          <Th align="right" wrap>{b.label} · n={num(b.sessions)}</Th>
          <Th align="right">Δ</Th>
        </tr>
      </thead>
      <tbody>
        {stages.filter((s) => s !== "land").map((s) => (
          <Tr key={s}>
            <Td>Reached {stageLabel(s).toLowerCase()}</Td>
            <Td align="right" mono>{pctPlain(share(a, s))}</Td>
            <Td align="right" mono>{pctPlain(share(b, s))}</Td>
            <Td align="right" mono emphasis>{ppDelta(share(a, s), share(b, s))}</Td>
          </Tr>
        ))}
        <Tr emphasis>
          <Td>Purchase rate</Td>
          <Td align="right" mono>{pctPlain(a.outcome.purchaseRatePct, 2)}</Td>
          <Td align="right" mono>{pctPlain(b.outcome.purchaseRatePct, 2)}</Td>
          <Td align="right" mono emphasis>{ppDelta(a.outcome.purchaseRatePct, b.outcome.purchaseRatePct, 2)}</Td>
        </Tr>
        <Tr>
          <Td>Net sales per session</Td>
          <Td align="right" mono>{inr(a.outcome.netSalesPerSessionInr)}</Td>
          <Td align="right" mono>{inr(b.outcome.netSalesPerSessionInr)}</Td>
          <Td align="right" mono>
            {a.outcome.netSalesPerSessionInr != null && b.outcome.netSalesPerSessionInr != null
              ? `${a.outcome.netSalesPerSessionInr - b.outcome.netSalesPerSessionInr >= 0 ? "+" : "−"}${inr(Math.abs(a.outcome.netSalesPerSessionInr - b.outcome.netSalesPerSessionInr))}`
              : "—"}
          </Td>
        </Tr>
      </tbody>
    </DataTable>
  )
}

function StepFunnelTable({ es }: { es: V3JourneyEventStats }) {
  return (
    <DataTable style={{ minWidth: undefined }}>
      <thead>
        <tr>
          <Th>Step funnel</Th>
          <Th align="right">Sessions</Th>
          <Th align="right" wrap>Step %</Th>
          <Th align="right" wrap>Of open</Th>
        </tr>
      </thead>
      <tbody>
        {es.stepFunnel.map((s) => (
          <Tr key={s.step} emphasis={s.kind === "event"}>
            <Td>
              {s.kind === "event" ? (
                <span style={{ color: "var(--acc)" }}>{humanEvent(s.label)}</span>
              ) : (
                stageLabel(s.label)
              )}
            </Td>
            <Td align="right" mono>{num(s.sessions)}</Td>
            <Td align="right" mono>{pctPlain(s.stepPct)}</Td>
            <Td align="right" mono>{pctPlain(s.ofOpenPct, 2)}</Td>
          </Tr>
        ))}
      </tbody>
    </DataTable>
  )
}

function NeighbourTable({ title, rows }: { title: string; rows: V3JourneyNeighbour[] }) {
  return (
    <DataTable style={{ minWidth: undefined }}>
      <thead>
        <tr>
          <Th>{title}</Th>
          <Th align="right">Sessions</Th>
        </tr>
      </thead>
      <tbody>
        {rows.length === 0 ? (
          <Tr>
            <Td style={{ color: "var(--mut)" }}>—</Td>
            <Td align="right" mono>—</Td>
          </Tr>
        ) : (
          rows.map((r) => (
            <Tr key={r.event}>
              <Td>
                <span style={{ color: r.stage ? "var(--ink)" : "var(--mut)" }}>{humanEvent(r.event)}</span>
                {r.stage && (
                  <span className="text-[11px]" style={{ color: "var(--mut2)" }}> · {stageLabel(r.stage)}</span>
                )}
              </Td>
              <Td align="right" mono>{num(r.sessions)}</Td>
            </Tr>
          ))
        )}
      </tbody>
    </DataTable>
  )
}

function AroundBlock({ a }: { a: V3JourneyAround }) {
  return (
    <div>
      <div className="text-[12px] mb-1" style={{ color: "var(--mut)" }}>
        Around <b style={{ color: "var(--ink)" }}>{humanEvent(a.event)}</b>
        {a.stage && <span> · {stageLabel(a.stage)} stage</span>} · in {num(a.sessions)} sessions ({pctPlain(a.sharePct)})
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <NeighbourTable title="Immediately before" rows={a.before} />
        <NeighbourTable title="Immediately after" rows={a.after} />
      </div>
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-[120px]">
      <div className="text-[10.5px] uppercase" style={{ color: "var(--mut2)", letterSpacing: ".06em" }}>{label}</div>
      <div className="text-[18px] leading-tight num" style={{ color: "var(--ink)" }}>{value}</div>
      {sub && <div className="text-[11px]" style={{ color: "var(--mut)" }}>{sub}</div>}
    </div>
  )
}

function EventStatsPanel({ es }: { es: V3JourneyEventStats }) {
  const lift = es.liftRatio
  return (
    <div
      className="mx-4 md:mx-5 mb-3 rounded-[10px] px-3 py-3"
      style={{ background: "color-mix(in srgb, var(--ink) 4%, transparent)" }}
    >
      <div className="text-[13px] mb-2" style={{ color: "var(--ink)" }}>
        Event stats · <b>{es.events.map(humanEvent).join(" + ")}</b>
        <span style={{ color: "var(--mut)" }}> · {num(es.sessions)} sessions contain {es.events.length > 1 ? "all of these" : "it"}</span>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-3 mb-3">
        <Stat label="Reach" value={pctPlain(es.reachPct)} sub="of all sessions in window" />
        <Stat label="Open → event" value={pctPlain(es.openToEventPct)} sub="of sessions that opened" />
        <Stat label="Event → purchase" value={pctPlain(es.eventToPurchasePct, 2)} sub="of sessions with the event" />
        <Stat
          label="Conversion with vs without"
          value={`${pctPlain(es.conversionWithPct, 2)} vs ${pctPlain(es.conversionWithoutPct, 2)}`}
          sub={lift != null ? `lift ×${lift.toFixed(2)} — an association, not a cause` : "—"}
        />
        <Stat
          label="₹ per session with vs without"
          value={`${inr(es.netSalesPerSessionWithInr)} vs ${inr(es.netSalesPerSessionWithoutInr)}`}
          sub="online net sales ÷ sessions"
        />
        <Stat
          label="Event → purchase time"
          value={es.medianMinutesToPurchase != null ? `${es.medianMinutesToPurchase.toFixed(0)} min` : "—"}
          sub={es.medianMinutesToPurchase == null ? es.timeToPurchaseNote ?? undefined : "median, sessions that bought"}
        />
      </div>
      <div className="grid gap-3 md:grid-cols-2 mb-3">
        <StepFunnelTable es={es} />
        <div className="text-[11.5px] leading-relaxed self-end" style={{ color: "var(--mut)" }}>
          A session counts at a step when it contains every earlier step — set containment, not clock order (this dataset's timestamps are not sequenced within a session). Stages at or before the deepest chosen event are folded into it.
        </div>
      </div>
      <div className="space-y-3">
        {es.around.map((a) => <AroundBlock key={a.event} a={a} />)}
      </div>
    </div>
  )
}

function BreakdownTable({ d }: { d: V3WebFlowJourneys }) {
  const bd = d.breakdown
  if (!bd) return null
  return (
    <div className="px-4 md:px-5 pb-3">
      <DataTable style={{ minWidth: undefined }}>
        <thead>
          <tr>
            <Th>{bd.property === "device_type" ? "Device" : "Source"}</Th>
            <Th align="right">Sessions</Th>
            {d.stages.filter((s) => s !== "land").map((s) => (
              <Th key={s} align="right" wrap>{stageLabel(s)}</Th>
            ))}
            <Th align="right" wrap>₹ / session</Th>
          </tr>
        </thead>
        <tbody>
          {bd.rows.map((r) => (
            <Tr key={r.value}>
              <Td>{r.value}</Td>
              <Td align="right" mono>{num(r.sessions)}</Td>
              {d.stages.filter((s) => s !== "land").map((s) => (
                <Td key={s} align="right" mono>{pctPlain(r.stageSharePct[s])}</Td>
              ))}
              <Td align="right" mono>{inr(r.netSalesPerSessionInr)}</Td>
            </Tr>
          ))}
        </tbody>
      </DataTable>
      <div className="pt-1 text-[11.5px]" style={{ color: "var(--mut)" }}>
        Share of the scope's sessions reaching each stage, by a session-constant property · the Purchase column is the purchase rate.
      </div>
    </div>
  )
}

function OutcomeLine({ d, b }: { d: V3WebFlowJourneys; b: V3JourneyFunnelBlock }) {
  const o = b.outcome
  const all = d.all.outcome
  const scoped = b !== d.all
  return (
    <div className="px-4 md:px-5 pt-2 pb-3 text-[11.5px]" style={{ color: "var(--mut)" }}>
      {scoped ? (
        <>
          <b style={{ color: "var(--ink)" }}>{b.label}</b>: {num(o.sessions)} of {num(all.sessions)} sessions ({pctPlain(b.shareOfAllPct)}) ·
          purchase rate {pctPlain(o.purchaseRatePct, 2)} vs {pctPlain(all.purchaseRatePct, 2)} everyone ·
          net sales {inr(o.netSalesInr)} of {inr(all.netSalesInr)}
        </>
      ) : (
        <>
          {num(o.sessions)} sessions · purchase rate {pctPlain(o.purchaseRatePct, 2)} ({num(o.purchaseSessions)} bought) ·
          net sales {inr(o.netSalesInr)}
        </>
      )}
      {d.windowStart && d.latestDate && (
        <span> · {d.windowStart} to {d.latestDate}</span>
      )}
    </div>
  )
}

// ── The tile ──────────────────────────────────────────────────────────────────

export function WebFlowJourneysTile() {
  const [days, setDays] = useState<V3JourneyWindow>(7)
  const [events, setEvents] = useState<string[]>([])
  const [freeze, setFreeze] = useState(true)
  const [compare, setCompare] = useState(false)
  const [breakdown, setBreakdown] = useState<V3JourneyBreakdown | "">("")
  const phone = useIsMobile()
  const q = useV3WebFlowJourneys({ days, events, compare, breakdown: breakdown || null })

  const toggleEvent = (e: string) =>
    setEvents((cur) => (cur.includes(e) ? cur.filter((x) => x !== e) : cur.length >= MAX_SEGMENT_EVENTS ? cur : [...cur, e]))

  const control = (
    <TileControls>
      <Segmented value={days} options={WINDOWS} onPick={(v) => setDays(v)} />
      <Segmented value={breakdown} options={BREAKDOWNS} onPick={(v) => setBreakdown(v)} />
    </TileControls>
  )

  if (q.isPending) return <>{control}<TileLoading rows={7} /></>
  if (q.isError) return <>{control}<TileError error={q.error} /></>
  const d = q.data!

  const segmentBar = (
    <SegmentBar
      d={d}
      selected={events}
      onToggle={toggleEvent}
      freeze={freeze}
      setFreeze={setFreeze}
      compare={compare}
      setCompare={setCompare}
    />
  )

  const showCompare = d.compare && d.segment && d.rest
  // Frozen (or compared) → the segment's funnel; otherwise everyone's.
  const shown: V3JourneyFunnelBlock = d.segment && (freeze || showCompare) ? d.segment : d.all

  if (!shown.sessions) {
    return (
      <>
        {control}
        {segmentBar}
        <div className="px-5 py-4 text-[13px]" style={{ color: "var(--mut)" }}>
          No sessions contain {events.map(humanEvent).join(" + ")} in the last {d.days} days.
        </div>
      </>
    )
  }

  return (
    <>
      {control}
      {segmentBar}
      {showCompare ? (
        <div className="grid gap-2 md:grid-cols-2 px-3 md:px-5 pt-3 pb-1">
          {[d.segment!, d.rest!].map((b) => (
            <div key={b.label}>
              <div className="text-[12px] px-1" style={{ color: "var(--ink)" }}>
                <b>{b.label}</b> <span style={{ color: "var(--mut)" }}>· {num(b.sessions)} sessions · {pctPlain(b.shareOfAllPct)} of window</span>
              </div>
              {/* Two side-by-side panes are each a phone-width box on a pane, so each gets the phone drawing. */}
              <JourneySankey stages={d.stages} block={b} phone={true} />
            </div>
          ))}
        </div>
      ) : (
        <div className="px-3 md:px-5 pt-3 pb-1">
          {shown !== d.all && (
            <div className="text-[12px] px-1 mb-1" style={{ color: "var(--ink)" }}>
              <b>Frozen to segment</b> <span style={{ color: "var(--mut)" }}>· {num(shown.sessions)} sessions · {pctPlain(shown.shareOfAllPct)} of window</span>
            </div>
          )}
          <JourneySankey stages={d.stages} block={shown} phone={phone} />
        </div>
      )}
      {showCompare && (
        <div className="px-4 md:px-5 pt-2">
          <CompareTable stages={d.stages} a={d.segment!} b={d.rest!} />
        </div>
      )}
      <div className="px-4 md:px-5 grid gap-4 md:grid-cols-2 pt-3">
        <TopPathsTable b={shown} />
        <HotSkusTable b={shown} />
      </div>
      <OutcomeLine d={d} b={shown} />
      {d.eventStats && <EventStatsPanel es={d.eventStats} />}
      <BreakdownTable d={d} />
    </>
  )
}
