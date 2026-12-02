/**
 * Dynamic Board page — renders a board's content based on its slug.
 * System boards delegate to their existing page component.
 * User-created boards show a composed card grid.
 */
import { useLocation, useParams } from "wouter"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { PageHeader } from "@/components/PageHeader"
import { MunimGlyph } from "@/components/MunimGlyph"
import { AnswerVisual, tableSortStorageKey, type AskAnswer } from "@/features/ask"
import { useAuthUserId } from "@/features/auth"
import { StatusBadge } from "@/features/boards/components/BoardChrome"
import {
  boardCardAnchorId,
  boardCardIdFromHash,
  handleBoardError,
  useAddCardToBoard,
  useBoards,
  useRefreshBoardCard,
  useRemoveCardFromBoard,
  useReorderBoardCards,
  useUpdateBoardCard,
} from "@/features/boards/api"
import {
  BarChart2,
  Store,
  Package,
  Layers,
  Megaphone,
  LayoutDashboard,
  FlaskConical,
  X,
  ChevronUp,
  ChevronDown,
  RefreshCw,
  Pencil,
  Table2,
  BarChart3,
} from "lucide-react"
import { lazy, Suspense, useCallback, useContext, useEffect, useState, type ReactNode } from "react"
import { BoardAskPanel } from "../components/BoardAskPanel"
import { AskMunimPill } from "@/features/ask/components/AskMunimPill"
import { DockBus, StudioBus, type TilePreviewState } from "../dock-bus"
import { VersionHistoryList } from "../components/VersionHistoryList"
import { SendTileToWhatsApp } from "../components/SendTileToWhatsApp"
import { MoveTileButton } from "../components/MoveTileButton"
import { TileHistoryButton } from "../components/TileHistoryButton"
import { BoardOwnership } from "../components/BoardOwnership"
import { BoardConflictDialog } from "../components/BoardConflictDialog"
import { templateBody } from "../template-bodies"
import { SpecBoard, type BoardSpecView } from "./SpecBoard"

// Sales Deep Dive (network-pulse) is still a bespoke page; every other built-in
// board is spec-driven (SpecBoard) or was retired in the four-board
// consolidation, so no other page delegates are needed here.
const SalesBoard = lazy(() => import("@/features/analytics/pages/SalesBoard"))

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

interface CardSpec {
  id: string
  /** DB row id from board_card — present on cards returned by the API. */
  cardId?: string
  /** Set by the refresh endpoint — when this tile's answer was last re-run. */
  refreshedAt?: string
  title: string
  description?: string
  metricIds: string[]
  scope: string
  vizType: string
  /**
   * The full answer payload, when this card came from Ask.
   *
   * AnswerCard has always stored it (see cardSpec() there) — the board just
   * never rendered it, so pinning an answer produced a card showing metric
   * chips and a scope label instead of the chart or table the user had just
   * been looking at.
   */
  answer?: AskAnswer | null
}

interface BoardData {
  id: string
  slug: string
  title: string
  icon: string
  description: string
  isSystem: boolean
  cards: CardSpec[]
  /** Present on spec-driven boards — structure and copy as data. */
  spec?: BoardSpecView
  section?: string
  /** Current spec version (board_version log); 0/absent = never edited. */
  specVersion?: number
  /** Multi-user fields (5-Sep): who owns it, who may edit, who may see. */
  revision?: number
  ownerEmail?: string | null
  visibility?: "public" | "private"
  canEdit?: boolean
  isOwner?: boolean
  viewerIsAdmin?: boolean
}

class BoardRequestError extends Error {
  constructor(
    readonly status: number,
    boardId: string,
  ) {
    super(`Board ${boardId}: ${status}`)
  }
}

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  BarChart2,
  Store,
  Package,
  Layers,
  Megaphone,
  LayoutDashboard,
  FlaskConical,
}

// Map board slug → system page component. Only Sales Deep Dive remains bespoke;
// spec-driven boards render via SpecBoard (the `board.spec` branch below).
const SYSTEM_BOARD_COMPONENTS: Record<string, React.ComponentType> = {
  "network-pulse": SalesBoard,
}

/**
 * A tile on a generated board.
 *
 * Renders the answer the card was created from — headline, callout stats, and
 * the chart or table — rather than the card's metadata. Falls back to the
 * metadata view only when there is no stored answer, which is the case for
 * cards added from the library rather than from Ask.
 *
 * Follows docs/design-guidelines.md: small label, then the figures, then
 * supporting context; tonal not solid; the numbers carry the emphasis.
 */
function AnswerTile({
  card,
  slug,
  onRemove,
  onMoveUp,
  onMoveDown,
  onRefresh,
  refreshing,
  onRename,
  onToggleViz,
  onAskEdit,
  focused,
  editable = true,
}: {
  card: CardSpec
  /** Board slug — needed only to address the send-to-WhatsApp endpoint.
   *  Omitted for ghost/preview tiles, which never have a cardId anyway. */
  slug?: string
  /** False on a board the viewer may only read: move/rename/remove hide. */
  editable?: boolean
  onRemove?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  onRefresh?: () => void
  refreshing?: boolean
  onRename?: (title: string) => void
  onToggleViz?: () => void
  onAskEdit?: () => void
  focused?: boolean
}) {
  const a = card.answer
  const userId = useAuthUserId()
  const showChart = card.vizType === "chart" && (a?.chartData?.length ?? 0) > 0
  // A library template with a live body (template-bodies.tsx) — the same
  // component the built-in boards draw — instead of the metadata chips.
  const TemplateBody = !a ? templateBody(card) : null
  const [draftTitle, setDraftTitle] = useState<string | null>(null)

  function commitRename() {
    const next = draftTitle?.trim()
    setDraftTitle(null)
    if (next && next !== card.title && onRename) onRename(next)
  }
  // Older ask cards stored the answer prose as both title and description —
  // don't render the same sentence three times on one tile.
  const answerBody = a?.summary ?? a?.answer
  const description = card.description !== card.title && card.description !== answerBody
    ? card.description
    : undefined

  return (
    <section
      id={card.cardId ? boardCardAnchorId(card.cardId) : undefined}
      tabIndex={focused ? -1 : undefined}
      data-focused-card={focused ? "true" : undefined}
      // Print (16-Sep-2026): the same fragmentation contract as TileCard —
      // overflow-hidden is lifted so a long answer table flows across sheets
      // instead of being clipped at the card's bottom edge (the second real
      // print lost the last rows of a 13-row table this way).
      data-print-tile
      className="rounded-[14px] border overflow-hidden flex flex-col outline-none transition-[border-color,box-shadow] duration-500"
      style={{
        background: "var(--surface)",
        borderColor: focused ? "var(--acc)" : "var(--rule)",
        boxShadow: focused
          ? "0 0 0 4px color-mix(in srgb, var(--acc) 18%, transparent), var(--shadow-sm)"
          : "var(--shadow-sm)",
      }}
    >
      {/* No border under the header — TileCard (the built-in tiles' shell)
          runs header into body, and ask tiles should read as the same kit. */}
      <div className="px-4 md:px-5 pt-4 pb-3 flex items-start gap-2">
        <div className="flex-1 min-w-0">
          {draftTitle !== null ? (
            <input
              autoFocus
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename()
                if (e.key === "Escape") setDraftTitle(null)
              }}
              className="w-full text-sm font-semibold px-1.5 py-0.5 rounded-[6px] border outline-none"
              style={{ borderColor: "var(--acc)", background: "var(--bg)" }}
            />
          ) : (
            <h2 className="text-sm font-semibold">{card.title}</h2>
          )}
          {description && (
            <p className="text-[11.5px] mt-0.5" style={{ color: "var(--mut2)" }}>
              {description}
            </p>
          )}
        </div>
        {/* Controls are chrome and never print — the same rule TileCard's
            icon row follows (BoardChrome.tsx); this row was the one place
            that missed it, so every ask card printed its WhatsApp/history/
            move/edit/rename/toggle/refresh/remove icons (16-Sep-2026). */}
        <span className="shrink-0 flex items-center gap-0.5" data-no-print>
          {slug && card.cardId && a && <SendTileToWhatsApp slug={slug} cardId={card.cardId} />}
          {slug && card.cardId && <TileHistoryButton slug={slug} cardId={card.cardId} />}
          {slug && card.cardId && editable && (
            <MoveTileButton slug={slug} cardId={card.cardId} title={card.title} />
          )}
          {onAskEdit && (
            <button
              aria-label="Edit with Ask Munim"
              title="Edit this tile or ask a follow-up with Ask Munim"
              onClick={onAskEdit}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--acc)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <MunimGlyph size={13} />
            </button>
          )}
          {onRename && (
            <button
              aria-label="Rename tile"
              title="Rename this tile"
              onClick={() => setDraftTitle(card.title)}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
          {onToggleViz && (
            <button
              aria-label={showChart ? "Show as table" : "Show as chart"}
              title={showChart ? "Show as table" : "Show as chart"}
              onClick={onToggleViz}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              {showChart ? <Table2 className="w-3.5 h-3.5" /> : <BarChart3 className="w-3.5 h-3.5" />}
            </button>
          )}
          {onRefresh && (
            <button
              aria-label="Refresh tile"
              title={
                card.refreshedAt
                  ? `Re-run this tile's question · last refreshed ${new Date(card.refreshedAt).toLocaleString("en-IN")}`
                  : "Re-run this tile's question on live data"
              }
              onClick={onRefresh}
              disabled={refreshing}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: refreshing ? "var(--acc)" : "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          )}
          {onMoveUp && (
            <button
              aria-label="Move tile up"
              onClick={onMoveUp}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
          )}
          {onMoveDown && (
            <button
              aria-label="Move tile down"
              onClick={onMoveDown}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          )}
          {onRemove && (
            <button
              aria-label="Remove tile"
              onClick={onRemove}
              className="rounded-[6px] p-1 transition-colors"
              style={{ color: "var(--mut2)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </span>
      </div>

      {TemplateBody ? (
        <div className="flex-1" data-testid="template-body">
          <TemplateBody card={card} />
        </div>
      ) : (
      <div className="px-4 md:px-5 py-4 flex-1">
        {!a ? (
          // Library card with no stored answer — the old metadata view, kept so
          // those cards still say something rather than rendering blank.
          <div className="flex flex-wrap gap-1.5">
            {card.metricIds.length === 0 ? (
              <span className="text-[12.5px]" style={{ color: "var(--mut2)" }}>
                No data captured for this card.
              </span>
            ) : (
              card.metricIds.map((m) => <StatusBadge key={m}>{m}</StatusBadge>)
            )}
          </div>
        ) : (
          <AnswerVisual
            answer={a}
            fallbackTitle={card.title}
            surface="tile"
            // Column sort is remembered per person per tile — never on the
            // board record, so it can't change what anyone else sees.
            tableSortKey={userId && slug && card.cardId ? tableSortStorageKey(userId, slug, card.cardId) : undefined}
          />
        )}
      </div>
      )}
    </section>
  )
}

/**
 * Card grid with per-tile removal and reordering — shared by user boards and
 * the ask-section on system boards. Removal is immediate with an Undo toast
 * (the tile spec is still in memory, so undo is just re-adding it); no confirm
 * dialog in the way. Only cards with a DB row id (cardId) get controls.
 *
 * `allCards` is the board's FULL card list when `cards` is a rendered subset
 * (system boards render only ask cards) — the reorder endpoint replaces the
 * whole order, so hidden template cards must keep their positions.
 */
export function TileGrid({
  slug,
  cards,
  allCards,
}: {
  slug: string
  cards: CardSpec[]
  allCards?: CardSpec[]
}) {
  const removeCard = useRemoveCardFromBoard()
  const addCard = useAddCardToBoard()
  const reorder = useReorderBoardCards()
  const refresh = useRefreshBoardCard()
  const update = useUpdateBoardCard()
  const [, navigate] = useLocation()
  // Edit rights come from the boards list (cached, one request per session):
  // owner or admin. Unknown (list not loaded yet) errs on editable — the
  // server refuses with a clear 403 either way.
  const { data: boardsList } = useBoards()
  const canEdit = boardsList?.boards.find((b) => b.slug === slug)?.canEdit ?? true
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  const [focusedCardId, setFocusedCardId] = useState<string | null>(null)
  const full = allCards ?? cards
  const movable = cards.filter((c) => c.cardId)

  useEffect(() => {
    const cardId = boardCardIdFromHash(window.location.hash)
    if (!cardId || !cards.some((card) => card.cardId === cardId)) return

    setFocusedCardId(cardId)
    const frame = window.requestAnimationFrame(() => {
      const element = document.getElementById(boardCardAnchorId(cardId))
      element?.scrollIntoView({ behavior: "smooth", block: "center" })
      element?.focus({ preventScroll: true })
    })
    const timer = window.setTimeout(() => setFocusedCardId(null), 2_400)
    return () => {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [cards])

  const openDockForTile = useContext(DockBus)
  const studio = useContext(StudioBus)

  function askEdit(card: CardSpec) {
    if (!card.cardId) return
    // B5: the tile's Munim icon opens the docked panel IN PLACE with the tile
    // in context — leaving the board to edit the board was the old flow.
    if (openDockForTile) {
      openDockForTile({ ref: `${slug}:${card.cardId}`, label: card.title })
      return
    }
    navigate(
      `/ask?ctx=tile&ref=${encodeURIComponent(`${slug}:${card.cardId}`)}&label=${encodeURIComponent(card.title)}`,
    )
  }

  function rename(card: CardSpec, title: string) {
    if (!card.cardId) return
    update.mutate(
      { slug, cardId: card.cardId, title },
      {
        onSuccess: () => toast("Tile renamed"),
        onError: (e) => {
          if (!handleBoardError(e, () => toast("Tile renamed"))) toast(e instanceof Error ? e.message : "Couldn't rename the tile")
        },
      },
    )
  }

  function toggleViz(card: CardSpec) {
    if (!card.cardId) return
    const showingChart = (card.answer?.chartData?.length ?? 0) > 0 && card.vizType !== "table"
    update.mutate(
      { slug, cardId: card.cardId, vizType: showingChart ? "table" : "chart" },
      {
        onError: (e) => {
          if (!handleBoardError(e)) toast(e instanceof Error ? e.message : "Couldn't switch the view")
        },
      },
    )
  }

  function refreshTile(card: CardSpec) {
    if (!card.cardId || refreshingId) return
    setRefreshingId(card.cardId)
    refresh.mutate(
      { slug, cardId: card.cardId },
      {
        onSuccess: () => toast("Tile refreshed with live data"),
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't refresh the tile"),
        onSettled: () => setRefreshingId(null),
      },
    )
  }

  function removeWithUndo(card: CardSpec) {
    if (!card.cardId) return
    removeCard.mutate(
      { slug, cardId: card.cardId },
      {
        onSuccess: () => {
          // Strip the dead row id — the spec goes back verbatim otherwise, and
          // a re-added tile gets a fresh row (at the end of the board).
          const { cardId: _removed, ...spec } = card
          toast("Tile removed", {
            action: {
              label: "Undo",
              onClick: () =>
                addCard.mutate(
                  { slug, card: spec, title: card.title },
                  {
                    onSuccess: () => toast("Tile restored"),
                    onError: () => toast("Couldn't restore the tile"),
                  },
                ),
            },
          })
        },
        onError: (e) => {
          if (!handleBoardError(e, () => toast("Tile removed"))) toast(e instanceof Error ? e.message : "Couldn't remove that tile")
        },
      },
    )
  }

  /** Swap this tile with its rendered neighbor, preserving hidden cards' slots. */
  function move(card: CardSpec, dir: -1 | 1) {
    if (!card.cardId) return
    const vi = movable.findIndex((c) => c.cardId === card.cardId)
    const neighbor = movable[vi + dir]
    if (!neighbor?.cardId) return
    const ids = full.filter((c) => c.cardId).map((c) => c.cardId as string)
    const a = ids.indexOf(card.cardId)
    const b = ids.indexOf(neighbor.cardId)
    if (a < 0 || b < 0) return
    ;[ids[a], ids[b]] = [ids[b] as string, ids[a] as string]
    reorder.mutate(
      { slug, cardIds: ids },
      {
        onError: (e) => {
          if (!handleBoardError(e)) toast(e instanceof Error ? e.message : "Couldn't reorder the tiles")
        },
      },
    )
  }

  const renderTile = (card: CardSpec) => (
    <AnswerTile
      key={card.cardId ?? card.id}
      card={card}
      slug={slug}
      focused={card.cardId === focusedCardId}
      editable={canEdit}
      onAskEdit={canEdit && card.cardId && card.answer ? () => askEdit(card) : undefined}
      onRename={canEdit && card.cardId ? (title) => rename(card, title) : undefined}
      onToggleViz={
        canEdit && card.cardId && (card.answer?.chartData?.length ?? 0) > 0 && (card.answer?.tableData?.length ?? 0) > 0
          ? () => toggleViz(card)
          : undefined
      }
      onRefresh={canEdit && card.cardId && card.answer ? () => refreshTile(card) : undefined}
      refreshing={refreshingId === card.cardId}
      onRemove={canEdit && card.cardId ? () => removeWithUndo(card) : undefined}
      onMoveUp={
        canEdit && card.cardId && movable.findIndex((c) => c.cardId === card.cardId) > 0 && !reorder.isPending
          ? () => move(card, -1)
          : undefined
      }
      onMoveDown={
        canEdit &&
        card.cardId &&
        movable.findIndex((c) => c.cardId === card.cardId) < movable.length - 1 &&
        !reorder.isPending
          ? () => move(card, 1)
          : undefined
      }
    />
  )

  // ── Focus mode (design ruling §2) ──────────────────────────────────────────
  // Auto-entered when the dock's context is one of THIS grid's tiles, or a
  // verified preview is pointed at one (or at a brand-new ghost tile). The
  // rest of the board collapses to a left thumbnail rail; "← Back to board"
  // is always visible — Focus must never be a dead end.
  const preview = studio?.preview ?? null
  const previewHere = preview !== null && (preview.cardId === null || cards.some((c) => c.cardId === preview.cardId))
  const ctxFocusId =
    studio?.focusCardId && cards.some((c) => c.cardId === studio.focusCardId) ? studio.focusCardId : null
  const focusId = previewHere ? preview!.cardId : ctxFocusId

  if (studio && (previewHere || ctxFocusId)) {
    const focusCard = focusId ? cards.find((c) => c.cardId === focusId) ?? null : null
    const rail = cards.filter((c) => c !== focusCard)
    return (
      <div className="flex gap-4 items-start" data-testid="focus-mode">
        <div className="w-[112px] shrink-0 flex flex-col gap-2">
          <button
            data-testid="back-to-board"
            onClick={() => {
              // Leaving Focus abandons any un-approved preview — the pending
              // card stays in the dock, the board never saw a thing.
              if (previewHere) preview!.onDiscard()
              studio.clearFocus()
            }}
            className="rounded-[9px] px-2 py-1.5 text-[11px] font-medium text-left"
            style={{ background: "var(--ink)", color: "var(--bg)" }}
          >
            ← Back to board
          </button>
          {rail.map((c) => (
            <button
              key={c.cardId ?? c.id}
              onClick={() => c.cardId && studio.focusTile({ ref: `${slug}:${c.cardId}`, label: c.title })}
              className="rounded-[9px] border px-2 py-2 text-left"
              style={{ borderColor: "var(--rule)", background: "var(--surface)" }}
              title={c.title}
            >
              <span className="block text-[10.5px] leading-tight truncate">{c.title}</span>
              <span className="block h-1.5 mt-1.5 rounded-full" style={{ background: "var(--rule)" }} />
            </button>
          ))}
        </div>
        <div className="flex-1 min-w-0">
          {previewHere ? (
            <PreviewOnTile preview={preview!} base={focusCard} />
          ) : (
            focusCard && renderTile(focusCard)
          )}
        </div>
      </div>
    )
  }

  // auto-fit (design ruling 1): with the dock open the grid steps 2->1
  // columns on its own; tiles never squash below 330px. Print stacks it to
  // one column (data-print-stack, index.css): two 330px cards side by side
  // on a portrait sheet would squeeze every answer table off its card.
  return (
    <div className="grid gap-4" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(330px, 100%), 1fr))" }} data-print-stack>
      {cards.map(renderTile)}
    </div>
  )
}

/**
 * The verified proposal rendered IN PLACE on the tile (design ruling §3):
 * amber "preview, not on the board" badge above, the recomputed tile itself,
 * and the approval banner below — approve/discard live here, on the thing
 * being judged, not in chat.
 */
function PreviewOnTile({ preview, base }: { preview: TilePreviewState; base: CardSpec | null }) {
  const answer = preview.answer as AskAnswer
  const card: CardSpec = {
    ...(base ?? { id: "preview-ghost", description: "", metricIds: [], scope: "network", vizType: "table" }),
    title: preview.title,
    vizType: (answer.chartData?.length ?? 0) > 0 && answer.answerType === "chart" ? "chart" : (answer.tableData?.length ?? 0) > 0 ? "table" : "kpi",
    answer,
  }
  return (
    <div data-testid="tile-preview-on-board">
      <div
        className="inline-block rounded-t-[8px] px-2.5 py-1 text-[10px] font-semibold uppercase"
        style={{ letterSpacing: "0.08em", background: "color-mix(in srgb, var(--warn) 14%, transparent)", color: "var(--warn)" }}
      >
        Preview · not on the board yet
      </div>
      <div className="rounded-[14px]" style={{ boxShadow: "0 0 0 2px color-mix(in srgb, var(--warn) 45%, transparent)" }}>
        <AnswerTile card={card} focused />
      </div>
      <div
        className="mt-2 rounded-[10px] border px-3 py-2.5 flex items-center gap-3 flex-wrap"
        style={{
          borderColor: "color-mix(in srgb, var(--warn) 28%, transparent)",
          background: "color-mix(in srgb, var(--warn) 7%, transparent)",
        }}
      >
        <span className="text-[12px] flex-1 min-w-[180px]">
          Verified — these numbers were re-executed by the metric engine, not transcribed. Looks correct?
        </span>
        <button
          data-testid="approve-on-tile"
          onClick={preview.onApprove}
          disabled={preview.busy}
          className="rounded-[9px] px-3.5 py-1.5 text-[12px] font-semibold disabled:opacity-60"
          style={{ background: "var(--pos)", color: "#fff" }}
        >
          {preview.busy ? "Applying…" : "Approve"}
        </button>
        <button
          data-testid="discard-on-tile"
          onClick={preview.onDiscard}
          className="rounded-[9px] border px-3 py-1.5 text-[12px]"
          style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
        >
          Discard
        </button>
      </div>
    </div>
  )
}

/**
 * "spec v5" chip beside the board header — the version log made visible.
 * Opens the history: one row per version with its label, newest first;
 * Restore brings that card set back as a new version (never a rewrite).
 */
function BoardVersionChip({ slug, version }: { slug: string; version: number }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative inline-block">
      <button
        data-testid="spec-version-chip"
        onClick={() => setOpen((v) => !v)}
        className="rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
        style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--surface)", fontVariantNumeric: "tabular-nums" }}
      >
        spec v{version}
      </button>
      {open && (
        <div
          className="absolute z-40 mt-1.5 w-[290px] rounded-[12px] border shadow-lg overflow-hidden"
          style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
          data-testid="version-history"
        >
          <div className="px-3 py-2 text-[11px] font-semibold border-b" style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}>
            Version history — restoring never deletes, it appends
          </div>
          <VersionHistoryList slug={slug} currentVersion={version} enabled={open} onRestored={() => setOpen(false)} />
        </div>
      )}
    </div>
  )
}

function UserBoardView({ board }: { board: BoardData }) {
  const IconComp = ICON_MAP[board.icon] ?? LayoutDashboard

  return (
    <div className="p-8 max-w-7xl mx-auto w-full space-y-8" data-print-page>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <PageHeader
          index={board.slug.slice(0, 2).toUpperCase()}
          section="Custom Board"
          title={board.title}
          subtitle={board.description || "A custom board composed from the card library."}
        />
        <div className="flex flex-col items-end gap-2">
          <BoardOwnership board={board} />
          {(board.specVersion ?? 0) > 0 && <BoardVersionChip slug={board.slug} version={board.specVersion!} />}
        </div>
      </div>

      {board.cards.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 text-muted-foreground border-2 border-dashed border-border rounded-xl gap-4">
          <IconComp className="w-10 h-10 opacity-30" />
          <div className="text-center">
            <p className="font-medium">This board has no cards yet.</p>
            <p className="text-sm mt-1">Edit the board to add cards from the library.</p>
          </div>
        </div>
      ) : (
        <TileGrid slug={board.slug} cards={board.cards} />
      )}
    </div>
  )
}

/**
 * The "Added from Ask Munim" section under built-in board content — and,
 * critically, the board's PREVIEW/FOCUS SURFACE. It must mount whenever a
 * verified proposal is being previewed, even on a board with no ask tiles
 * yet: the first-ever proposal on Sales Deep Dive published its preview to
 * the bus while `askCards.length > 0` kept this section unmounted — the
 * dock said "previewing on the tile" and nothing anywhere showed it
 * (Abhishek, 31-Aug).
 */
export function AskCardsSection({ slug, cards, allCards }: { slug: string; cards: CardSpec[]; allCards: CardSpec[] }) {
  const studio = useContext(StudioBus)
  const previewHere =
    studio?.preview != null &&
    (studio.preview.cardId === null || cards.some((c) => c.cardId === studio.preview!.cardId))
  const focusHere = Boolean(studio?.focusCardId && cards.some((c) => c.cardId === studio.focusCardId))
  if (cards.length === 0 && !previewHere && !focusHere) return null
  return (
    <div className="p-8 pt-0 max-w-7xl mx-auto w-full space-y-4" data-testid="ask-cards-section" data-print-page>
      {/* data-print-heading: the section title never ends a printed sheet
          with its first card on the next. */}
      <div data-print-heading>
        <h2 className="text-sm font-semibold">
          {cards.length > 0 ? "Added from Ask Munim" : "Proposed from Ask Munim"}
        </h2>
        <p className="text-[11.5px] mt-0.5" style={{ color: "var(--mut2)" }}>
          {cards.length > 0
            ? "Answers pinned to this board."
            : "Nothing is on the board yet — approve or discard the preview below."}
        </p>
      </div>
      <TileGrid slug={slug} cards={cards} allCards={allCards} />
    </div>
  )
}

export default function Board() {
  const params = useParams<{ id: string }>()
  const boardId = params.id ?? ""

  const {
    data: board,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery<BoardData, BoardRequestError>({
    queryKey: ["board", boardId],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/boards/${boardId}`, {
        credentials: "include",
        cache: "no-store",
      })
      // Without this check a 404 body would flow through as "data" and crash
      // the renderer instead of showing the not-found state.
      if (!r.ok) throw new BoardRequestError(r.status, boardId)
      return r.json()
    },
    enabled: !!boardId,
    staleTime: 5 * 60_000,
    retry: (failureCount, requestError) =>
      ![401, 403, 404].includes(requestError.status) && failureCount < 2,
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2_000),
    refetchOnMount: "always",
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
  })

  if (isLoading) {
    return (
      <div className="p-8 max-w-7xl mx-auto w-full space-y-6">
        <Skeleton className="h-20 w-full" />
        <div className="grid grid-cols-3 gap-4">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  // React Query retains last-good data when a background refetch fails. Do not
  // replace a valid dashboard with a false "not found" screen in that state.
  if (!board) {
    const notFound = error?.status === 404
    return (
      <div className="p-8 max-w-7xl mx-auto w-full">
        <div className="flex flex-col items-center justify-center py-24 text-muted-foreground border-2 border-dashed border-border rounded-xl">
          <p className="font-medium">
            {notFound ? "Board not found." : "Board temporarily unavailable."}
          </p>
          <p className="text-sm mt-1">
            {notFound
              ? "This board may have been deleted or the URL is incorrect."
              : "Munim could not reach the board service. Your board has not been deleted."}
          </p>
          {!notFound && (
            <button
              type="button"
              className="mt-4 inline-flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-60"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
              {isFetching ? "Retrying…" : "Try again"}
            </button>
          )}
        </div>
      </div>
    )
  }

  // Spec-driven boards render generically from their served spec — no bespoke
  // page. Ask-added cards still show below, same as system boards.
  if (board.spec) {
    const askCards = board.cards.filter((c) => c.answer)
    return (
      <DockFrame board={board}>
        <SpecBoard spec={board.spec} boardTitle={board.title} section={board.section ?? "trading"} />
        <AskCardsSection slug={board.slug} cards={askCards} allCards={board.cards} />
      </DockFrame>
    )
  }

  // System boards delegate to their existing page component. Cards added from
  // Ask still live in board_card for these boards, so they render in a section
  // below the built-in content — without this they are written but never shown.
  if (board.isSystem) {
    const PageComponent = SYSTEM_BOARD_COMPONENTS[board.slug]
    if (PageComponent) {
      const askCards = board.cards.filter((c) => c.answer)
      return (
        <Suspense
          fallback={
            <div className="p-8 max-w-7xl mx-auto w-full space-y-6">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-64 w-full" />
            </div>
          }
        >
          <DockFrame board={board}>
            <PageComponent />
            <AskCardsSection slug={board.slug} cards={askCards} allCards={board.cards} />
          </DockFrame>
        </Suspense>
      )
    }
  }

  // User-created boards render a composed card grid
  return (
    <DockFrame board={board}>
      <UserBoardView board={board} />
    </DockFrame>
  )
}

/**
 * The Studio frame (B5): board content on the left, Ask Munim docked on the
 * right as a 380px rail the grid REFLOWS around — not an overlay. One
 * conversation per board (thread persisted per slug); the launcher pill is
 * the closed state, bottom-right. On small screens the same dock renders as
 * a full-height overlay (design ruling: overlay is small-screen behavior).
 */
function DockFrame({ board, children }: { board: BoardData; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [tile, setTile] = useState<{ ref: string; label: string } | null>(null)
  const [preview, setPreview] = useState<TilePreviewState | null>(null)

  const openForTile = useCallback((t: { ref: string; label: string } | null) => {
    setTile(t)
    setOpen(true)
  }, [])

  // Focus mode keys off the dock's tile context: `slug:cardId` refs focus
  // that card in the grid (spec-tile refs don't parse — no Focus for tiles
  // that can't take an approve anyway).
  const focusCardId = (() => {
    if (!open || !tile?.ref.startsWith(`${board.slug}:`)) return null
    const id = tile.ref.slice(board.slug.length + 1)
    return id || null
  })()

  const studio = {
    preview,
    setPreview,
    focusCardId,
    clearFocus: () => setTile(null),
    focusTile: openForTile,
  }

  return (
    <DockBus.Provider value={openForTile}>
    <StudioBus.Provider value={studio}>
      <BoardConflictDialog />
      <div className="flex items-start">
        <div className="flex-1 min-w-0" style={{ transition: "padding .28s ease" }}>
          {children}
        </div>
        <BoardAskPanel
          variant="dock"
          slug={board.slug}
          boardTitle={board.title}
          open={open}
          onOpenChange={(v) => {
            setOpen(v)
            if (!v) setTile(null)
          }}
          tileContext={tile}
        />
      </div>
      {!open && (
        <AskMunimPill
          onClick={() => {
            setTile(null)
            setOpen(true)
          }}
          ariaLabel={`Edit ${board.title} with Munim`}
        />
      )}
    </StudioBus.Provider>
    </DockBus.Provider>
  )
}
