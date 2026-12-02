/**
 * ActionsSummary — the summary that replaces the ranked list (founder,
 * 20-Nov-2026): on "Actions across boards" the summary across boards, on a
 * board's "What needs you today" tile that board's summary.
 *
 * The flagged items are still the substance: a board's rules found a metric
 * outside its range, the root-cause engine investigated it, the item carries
 * the verdict and the action. A summary point that covers items opens them
 * here — the same <ActionItem> rows, with their investigation, Ask Munim,
 * WhatsApp, flag and review. An item no point names is never lost: it is
 * listed under "Also open". A point with no item is context (fine / worth
 * knowing), never something to act on (the server caps it) — but it still
 * goes somewhere (founder, 20-Nov-2026): on a board it scrolls to the tile it
 * is about, across boards it opens that board. Every point reads the same.
 */
import { useEffect, useState } from "react"
import { useLocation } from "wouter"
import { ChevronDown } from "lucide-react"
import { useBoards } from "@/features/boards/api"
import { ActionItem } from "./ActionItem"
import { compareActions, type BoardActionItem } from "../types"
import type { SummaryDto, SummarySeverity } from "../ledger-api"

const LABEL: Record<SummarySeverity, string> = {
  act_today: "Act today",
  needs_look: "Needs a look",
  worth_knowing: "Worth knowing",
  fine: "Fine",
}

const COLOR: Record<SummarySeverity, string> = {
  act_today: "var(--neg)",
  needs_look: "var(--warn)",
  worth_knowing: "var(--mut)",
  fine: "var(--pos)",
}

export function ActionsSummary({
  summary,
  items,
  keyOf,
  showBoardChip,
  boardTitleOf,
}: {
  summary: SummaryDto
  /** The flagged items in scope (the providers' rows). */
  items: BoardActionItem[]
  /** How a point's item reference reads for one of `items`: "id" on a board, "slug|id" across boards. */
  keyOf: (it: BoardActionItem) => string
  /** Across boards: the point's `about` is a board title. */
  showBoardChip: boolean
  boardTitleOf?: (about: string) => string
}) {
  const byKey = new Map(items.map((it) => [keyOf(it), it] as const))
  const named = new Set(summary.points.flatMap((p) => p.items))
  const others = items.filter((it) => !named.has(keyOf(it))).sort(compareActions)
  // Phone (BOARD-DESIGN-GUIDELINES §9.1): the brief must not fill the first
  // screen. Points to act on stay; context points (worth knowing / fine) fold
  // behind one tap. Desktop shows every point as before.
  const [contextOpen, setContextOpen] = useState(false)
  const isContext = (s: SummarySeverity) => s === "worth_knowing" || s === "fine"
  const contextCount = summary.points.filter((p) => isContext(p.severity)).length

  return (
    <div className="px-4 md:px-5 pb-3 pt-2" data-testid="actions-summary">
      <p className="text-[13.5px] font-semibold leading-snug" style={{ color: "var(--ink)" }}>
        {summary.headline}
      </p>
      <div className="mt-3 max-md:mt-1 flex flex-col">
        {summary.points.map((p, i) => (
          <div key={`${p.about}|${i}`} className={isContext(p.severity) && !contextOpen ? "gg-phone-hide" : undefined}>
            <SummaryPoint
              point={p}
              rows={p.items.map((k) => byKey.get(k)).filter((x): x is BoardActionItem => Boolean(x))}
              chip={showBoardChip ? (boardTitleOf?.(p.about) ?? p.about) : p.about}
              showBoardChip={showBoardChip}
            />
          </div>
        ))}
      </div>
      {contextCount > 0 && !contextOpen && (
        <button
          type="button"
          onClick={() => setContextOpen(true)}
          className="gg-phone-only mt-1 text-[12px] font-medium"
          style={{ color: "var(--mut)" }}
        >
          + {contextCount} more {contextCount === 1 ? "note" : "notes"}
        </button>
      )}
      {summary.action && (
        <div className="mt-3 text-[12.5px] font-semibold" style={{ color: "var(--acc)" }} data-testid="actions-summary-action">
          → {summary.action}
        </div>
      )}
      {others.length > 0 && <AlsoOpen rows={others} showBoardChip={showBoardChip} />}
      <p className="num mt-3 text-[10.5px] gg-phone-hide" style={{ color: "var(--mut2)" }}>
        Written after the last sync from every tile with figures.
      </p>
    </div>
  )
}

function SummaryPoint({
  point,
  rows,
  chip,
  showBoardChip,
}: {
  point: SummaryDto["points"][number]
  rows: BoardActionItem[]
  chip: string
  showBoardChip: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="py-2.5 border-t first:border-t-0" style={{ borderColor: "var(--rule)" }}>
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="num text-[10px] font-semibold uppercase tracking-[0.08em]" style={{ color: COLOR[point.severity] }}>
          {LABEL[point.severity]}
        </span>
        <span className="text-[11px] rounded-full px-2 py-[1px]" style={{ border: "1px solid var(--rule2)", color: "var(--mut)" }}>
          {chip}
        </span>
      </div>
      <p className="text-[13px] mt-1 leading-relaxed" style={{ color: "var(--ink)" }}>
        {point.text}
      </p>
      {rows.length === 0 && <PointLink about={point.about} acrossBoards={showBoardChip} />}
      {rows.length > 0 && (
        <>
          <button
            onClick={() => setOpen((v) => !v)}
            className="mt-1 inline-flex items-center gap-1 text-[12px] font-semibold"
            style={{ color: "var(--acc)" }}
            aria-expanded={open}
          >
            <ChevronDown className="w-3 h-3 transition-transform" style={{ transform: open ? "rotate(0deg)" : "rotate(-90deg)" }} />
            {open ? "Hide" : rows.length === 1 ? "Open the item" : `Open the ${rows.length} items`}
          </button>
          {open && (
            <div className="mt-2 flex flex-col gap-3">
              {rows.map((it) => (
                <ActionItem key={`${it.boardSlug}|${it.sourceTileKey}|${it.id}`} item={it} showBoardChip={showBoardChip} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function AlsoOpen({ rows, showBoardChip }: { rows: BoardActionItem[]; showBoardChip: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-3 pt-2 border-t" style={{ borderColor: "var(--rule)" }}>
      <button onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-[12px]" style={{ color: "var(--mut)" }} aria-expanded={open}>
        <ChevronDown className="w-3 h-3 transition-transform" style={{ transform: open ? "rotate(0deg)" : "rotate(-90deg)" }} />
        Also open · {rows.length}
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-3">
          {rows.map((it) => (
            <ActionItem key={`${it.boardSlug}|${it.sourceTileKey}|${it.id}`} item={it} showBoardChip={showBoardChip} />
          ))}
        </div>
      )}
    </div>
  )
}

const norm = (t: string | null | undefined) => (t ?? "").trim().toLowerCase()

/** The tile on this page whose title is `about`, once it has rendered. */
function findTile(about: string): HTMLElement | null {
  const want = norm(about)
  if (!want) return null
  for (const el of document.querySelectorAll<HTMLElement>("section[data-tile-ref]")) {
    if (norm(el.querySelector("h2")?.textContent) === want) return el
  }
  return null
}

/**
 * Where a point with no item goes: on a board, the tile it is about (the
 * board's own ?tile= scroll-and-flash); across boards, the board it names.
 * Nothing is drawn when there is nowhere to go, so a link never dead-ends.
 */
function PointLink({ about, acrossBoards }: { about: string; acrossBoards: boolean }) {
  const [location, navigate] = useLocation()
  const { data } = useBoards()
  const [tileRef, setTileRef] = useState<string | null>(null)

  useEffect(() => {
    if (acrossBoards) return
    const look = () => setTileRef(findTile(about)?.dataset.tileRef ?? null)
    look()
    // Deferred tiles below may mount after this panel.
    const t = window.setTimeout(look, 1500)
    return () => window.clearTimeout(t)
  }, [about, acrossBoards])

  const board = acrossBoards ? (data?.boards ?? []).find((b) => norm(b.title) === norm(about)) : undefined
  if (acrossBoards ? !board : !tileRef) return null

  const go = () => {
    if (board) return navigate(`/boards/${board.slug}`)
    const el = tileRef ? document.querySelector<HTMLElement>(`section[data-tile-ref="${CSS.escape(tileRef)}"]`) : null
    el?.scrollIntoView({ behavior: "smooth", block: "start" })
    navigate(`${location.split("?")[0]}?tile=${encodeURIComponent(tileRef!)}`, { replace: true })
  }
  return (
    <button
      onClick={go}
      className="mt-1 inline-flex items-center gap-1 text-[12px] font-semibold"
      style={{ color: "var(--acc)" }}
      data-testid="summary-point-link"
    >
      → {board ? `Open ${board.title}` : `See ${about}`}
    </button>
  )
}
