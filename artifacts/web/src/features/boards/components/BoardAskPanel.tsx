/**
 * Edit-with-Munim — in-place editing chat panels.
 *
 * `EditChatPanel` is the shared shell: one conversation per entity (thread id
 * persisted per key), a slide-over ON the page being edited, answers rendered
 * with an inline proposal slot. Nothing mutates until the user approves — the
 * consumers wire Approve to the ordinary REST endpoints.
 *
 * `BoardAskPanel` is the board consumer (tile previews, replace-first).
 * The pulse consumer (PulseAskPanel.tsx) was retired with PulseComposer in
 * the create-step redesign's phase 7 — pulses now use the "Ask Munim for a
 * follow-up" navigate-to-Ask pattern instead of an in-place chat panel.
 */
import { useContext, useEffect, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Clock, Eraser, MessageSquarePlus, MoreVertical, X } from "lucide-react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { AutoGrowTextarea } from "@/components/ui/auto-grow-textarea"
import { MunimGlyph } from "@/components/MunimGlyph"
import { AnswerVisual, ThinkingSteps, useAsk, AskError, type AskAnswer, type AskStageEvent, type MsgContext } from "@/features/ask"
import { ComposerPlusMenu } from "@/features/ask/components/ComposerPlusMenu"
import {
  attachmentRejection,
  uploadAttachments,
  MAX_ATTACHMENTS,
  type AttachmentMeta,
} from "@/features/ask/api"
import { useSkills, useSkillify, useDeleteSkill } from "@/features/ask/skills-api"
import { applyMention, atTokenOf, matchSkills } from "@/features/ask/skill-mentions"
import {
  useAddCardToBoard,
  useUpdateBoardCard,
  useRemoveCardFromBoard,
  useReorderBoardCards,
  useUndoBoard,
  useBoard,
  useDraftBoardInstructions,
  useUpdateBoard,
  type BoardDetail,
} from "@/features/boards/api"
import { VersionHistoryList } from "./VersionHistoryList"
import { canRenderBoardTile, normalizeBoardTileAnswer, resolveBoardTileViz } from "@/features/boards/lib/tile-answer"
import { presentationShortcut, shortcutReply } from "@/features/boards/lib/presentation-shortcut"
import { StudioBus } from "@/features/boards/dock-bus"
import { boardCardAnchorId } from "@/features/boards/api"
import { HINT_ROTATE_MS } from "@/features/ask/composer-hints"
import { dockExampleHint, tryHint, usePresetQuestions, type AskPresets } from "@/features/ask/presets"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

// The shared shell now lives in features/ask; boards keep re-exporting it so
// existing imports and tests stay put.
export {
  EditChatPanel,
  DockHistoryControls,
  UNDO_COMMAND_RE,
  type PanelMessage,
  type ProposalSlotApi,
  type EditChatPanelHandle,
} from "@/features/ask/components/EditChatPanel"
import { EditChatPanel, UNDO_COMMAND_RE, type PanelMessage, type ProposalSlotApi } from "@/features/ask/components/EditChatPanel"

// ── Board consumer ────────────────────────────────────────────────────────────

/** The dock's teaching placeholders — board-change words, not data-question words. */
const DOCK_HINTS = [
  "Describe a change to this board, or ask it anything…",
  'Name any tile — "make the funnel tile weekly"',
  '"Add a tile with this week’s top categories"',
  '"Remove the discount tile" — nothing changes until you approve',
  '"Why did sales drop?" — data questions work here too',
] as const

/**
 * A brand's dock hints: its `boardEdit` presets in place of the funnel-tile
 * example (a brand without sessions has no funnel) and its own data-question
 * example. Legacy keeps DOCK_HINTS.
 */
export function boardDockHints(presets: AskPresets | null | undefined): readonly string[] {
  if (!presets) return DOCK_HINTS
  const edits = presets.boardEdit.map((q) => `"${q.charAt(0).toUpperCase()}${q.slice(1)}"`)
  return [DOCK_HINTS[0], ...edits.slice(0, 2), DOCK_HINTS[3], dockExampleHint(presets, DOCK_HINTS[4])]
}

/**
 * Focus-lite (B5): the tile is where judgment happens, so an applied edit
 * scrolls its tile into view. Full Focus mode (thumbnail rail) comes later.
 */
function scrollToCard(cardId: string | null | undefined) {
  if (!cardId || typeof document === "undefined") return
  document.getElementById(boardCardAnchorId(cardId))?.scrollIntoView({ behavior: "smooth", block: "center" })
}

export function BoardAskPanel({
  slug,
  boardTitle,
  open,
  onOpenChange,
  variant = "sheet",
  tileContext,
  initialMessages,
}: {
  slug: string
  boardTitle: string
  open: boolean
  onOpenChange: (v: boolean) => void
  variant?: "sheet" | "dock"
  /** Set when the dock was opened from a tile's Munim icon — scopes the chat. */
  tileContext?: { ref: string; label: string } | null
  /** Seed messages — thread rehydration and tests. */
  initialMessages?: PanelMessage[]
}) {
  const updateCard = useUpdateBoardCard()
  const addCard = useAddCardToBoard()
  const removeCard = useRemoveCardFromBoard()
  const reorderCards = useReorderBoardCards()
  const undoBoard = useUndoBoard()
  const { data: board } = useBoard(slug)
  const presets = usePresetQuestions()

  /** The clickable face of "undo that" (Abhishek 31-Aug): same version-move
   *  endpoint, offered on the approve toast and the applied chips. Labeled
   *  "last change" because that is what it honestly does — pressed after a
   *  later edit, it reverts THAT one. */
  function undoLastChange() {
    undoBoard.mutate(
      { slug },
      {
        onSuccess: (r) => toast(`Rolled the board back to v${r.rolledBackTo}`),
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't undo that"),
      },
    )
  }

  /** "Undo that" is a spec-version move, never a model turn (design ruling
   *  §4): the board rolls back to the previous version's card set, and the
   *  rollback itself becomes a new version — so it can be undone too. */
  /**
   * Decision 3 (15-Sep): an exact view toggle the tile already supports
   * ("make it a bar chart", "as a table", "kpi") is applied here, before Ask,
   * through the tile's own PATCH — the write its view toggle makes — and the
   * server logs it (`shortcut`). Anything fuzzier, or a view the tile has no
   * data for, returns null and goes to Ask, where propose_card handles it.
   */
  function viewShortcut(q: string): Promise<string> | null {
    if (!tileContext) return null
    const s = presentationShortcut(q)
    if (!s) return null
    const cardId = tileContext.ref.slice(tileContext.ref.indexOf(":") + 1)
    const card = board?.cards?.find((c) => c.cardId === cardId)
    if (!card || !canRenderBoardTile(card.answer, s.vizType)) return null
    const answer =
      s.chartType && card.answer && typeof card.answer === "object"
        ? { ...(card.answer as Record<string, unknown>), answerType: "chart", chartType: s.chartType }
        : undefined
    return updateCard
      .mutateAsync({ slug, cardId, vizType: s.vizType, ...(answer ? { answer } : {}), shortcut: s.phrase })
      .then(() => shortcutReply(s, tileContext.label))
  }

  function interceptCommand(q: string): Promise<string> | null {
    const shortcut = viewShortcut(q)
    if (shortcut) return shortcut
    if (!UNDO_COMMAND_RE.test(q)) return null
    return undoBoard
      .mutateAsync({ slug })
      .then(
        (r) =>
          `Rolled the board back to v${r.rolledBackTo} — the log is now at spec v${r.version}. Say “undo that” again to go one version further, or check the version history on the board header.`,
      )
      .catch((e) => {
        throw new Error(
          e instanceof Error && /Nothing to undo/i.test(e.message)
            ? "Nothing to undo on this board yet — versions start with the first edit."
            : "Couldn't roll the board back — try again.",
        )
      })
  }

  function approveStructural(a: AskAnswer, api: ProposalSlotApi) {
    const p = a.boardProposal
    if (!p?.targetCardId) return
    if (p.action === "remove") {
      removeCard.mutate(
        { slug, cardId: p.targetCardId, askId: a.askId },
        {
          onSuccess: () => api.markApplied(`Removed “${p.targetTitle}”`, undoLastChange),
          onError: () => toast("Couldn't remove that tile"),
        },
      )
      return
    }
    // Move: the reorder endpoint replaces the FULL order, so build it from
    // the board's complete card list with the target shifted.
    const ids = (board?.cards ?? [])
      .map((c) => (c as { cardId?: string }).cardId)
      .filter((id): id is string => Boolean(id))
    const i = ids.indexOf(p.targetCardId)
    if (i === -1) {
      toast("That tile isn't on the board any more")
      return
    }
    ids.splice(i, 1)
    const j =
      p.direction === "top" ? 0 : p.direction === "bottom" ? ids.length : p.direction === "up" ? Math.max(i - 1, 0) : Math.min(i + 1, ids.length)
    ids.splice(j, 0, p.targetCardId)
    reorderCards.mutate(
      { slug, cardIds: ids, askId: a.askId },
      {
        onSuccess: () => {
          api.markApplied(`Moved “${p.targetTitle}” ${p.direction === "up" || p.direction === "down" ? p.direction : `to the ${p.direction}`}`, undoLastChange)
          scrollToCard(p.targetCardId)
        },
        onError: () => toast("Couldn't reorder the tiles"),
      },
    )
  }

  function approve(a: AskAnswer, api: ProposalSlotApi, variant: TileVariant) {
    const p = a.boardProposal
    if (!p) return
    // The spec is the best title source but not a requirement — a tile-scoped
    // edit keeps the tile's own title when the model omitted the spec.
    const spec = a.boardCard?.spec
    const title = spec?.title ?? a.headline ?? p.targetTitle ?? a.answer?.slice(0, 80) ?? "Untitled"
    // Apply the CHOSEN variant, not the raw answer — same numbers, the
    // presentation the user picked from the A/B/C previews.
    const applied = applyVariant(a, variant)
    const vizType = resolveBoardTileViz(applied)
    if (p.action === "replace" && p.targetCardId) {
      updateCard.mutate(
        { slug, cardId: p.targetCardId, title, vizType, answer: applied, askId: a.askId },
        {
          onSuccess: () => {
            api.markApplied(`Replaced “${p.targetTitle}”`, undoLastChange)
            scrollToCard(p.targetCardId)
          },
          onError: () => toast("Couldn't update that tile"),
        },
      )
    } else {
      addCard.mutate(
        {
          slug,
          title,
          askId: a.askId,
          card: {
            id: `ask-${Date.now()}`,
            title,
            description: spec?.sourceQuestion ?? "",
            metricIds: [],
            scope: "network",
            vizType,
            answer: applied,
          },
        },
        {
          onSuccess: (res) => {
            api.markApplied("Added to the board", undoLastChange)
            // New tiles land at the bottom of the board — off-screen. Set the
            // card's deep-link hash so TileGrid's anchor effect scrolls to it
            // and flashes the focus ring once the refetched board renders it
            // (the tile doesn't exist in the DOM yet at this point, so a
            // direct scrollToCard here would find nothing).
            if (res.cardId) window.location.hash = boardCardAnchorId(res.cardId)
          },
          onError: () => toast("Couldn't add that tile"),
        },
      )
    }
  }

  const busy = updateCard.isPending || addCard.isPending

  return (
    <EditChatPanel
      variant={variant}
      context={
        tileContext
          ? { kind: "tile", ref: tileContext.ref, label: tileContext.label }
          : { kind: "board", ref: slug, label: boardTitle }
      }
      contextLabel={tileContext?.label ?? "Whole board"}
      hints={boardDockHints(presets)}
      initialMessages={initialMessages}
      historyRef={slug}
      threadKey={`board-edit-thread:${slug}`}
      title={variant === "dock" ? "Ask Munim" : `Edit “${boardTitle}” with Munim`}
      description="Ask for a change — you'll get a preview here. Nothing touches the board until you approve it. Similar tiles are replaced; new views are added."
      emptyHint={
        presets?.boardEdit.length ? (
          <>{tryHint(presets.boardEdit)}</>
        ) : (
          <>
            Try: &ldquo;show only the bottom 5 stores vs baseline&rdquo;, &ldquo;add a tile with this
            week&rsquo;s top categories by units&rdquo;, or &ldquo;turn the sales-per-sqft tile into a
            chart&rdquo;.
          </>
        )
      }
      open={open}
      onOpenChange={onOpenChange}
      commandIntercept={interceptCommand}
      overflowMenu={({ threadId: tid, pickThread }) => (
        <DockOverflowMenu slug={slug} board={board} threadId={tid} pickThread={pickThread} />
      )}
      proposalSlot={(m, i, api, all) => {
        const p = m.answer?.boardProposal
        if (!p) return null
        if (p.action === "remove" || p.action === "move") {
          return (
            <StructuralPreview
              proposal={p}
              applied={m.applied}
              dismissed={m.dismissed}
              busy={busy}
              onApprove={() => approveStructural(m.answer!, api)}
              onDismiss={api.markDismissed}
              onUndo={undoLastChange}
            />
          )
        }
        if (!m.answer?.boardCard?.attachable) return null
        // Dock (Studio): the verified tile previews ON the board in Focus,
        // chat keeps a compact chip. Sheet keeps the in-panel preview.
        const PreviewFace = variant === "dock" ? DockTilePreview : TilePreview
        return (
          <PreviewFace
            answer={m.answer!}
            variants={variantsToOffer(m.answer!, i, all)}
            applied={m.applied}
            dismissed={m.dismissed}
            busy={busy}
            onApprove={(v) => approve(m.answer!, api, v)}
            onDismiss={api.markDismissed}
            onUndo={undoLastChange}
          />
        )
      }}
    />
  )
}

/** The persistent clickable face of "undo that" on an applied chip — one
 * spec version back. Kept as understated text: the chip already tells the
 * story, the button is just the handle. */
function UndoInline({ onUndo }: { onUndo: () => void }) {
  return (
    <button
      data-testid="undo-last-change"
      onClick={onUndo}
      className="text-[11.5px] font-medium underline underline-offset-2"
      style={{ color: "var(--ink)" }}
    >
      Undo last change
    </button>
  )
}

/** Approval card for a structural change — remove or move. No data preview;
 * the whole decision is the action line. */
function StructuralPreview({
  proposal: p,
  applied,
  dismissed,
  busy,
  onApprove,
  onDismiss,
  onUndo,
}: {
  proposal: NonNullable<AskAnswer["boardProposal"]>
  applied?: boolean
  dismissed?: boolean
  busy: boolean
  onApprove: () => void
  onDismiss: () => void
  onUndo?: () => void
}) {
  const line =
    p.action === "remove"
      ? `Will remove “${p.targetTitle}” from this board`
      : `Will move “${p.targetTitle}” ${p.direction === "up" || p.direction === "down" ? p.direction : `to the ${p.direction}`}`
  return (
    <div
      className="rounded-[12px] border overflow-hidden"
      style={{ borderColor: applied ? "var(--pos)" : "var(--rule2)", background: "var(--surface)" }}
    >
      <div className="px-3 pt-2.5 pb-2">
        <div className="text-[12.5px] font-semibold">{p.targetTitle}</div>
        <div className="text-[10.5px] mt-0.5" style={{ color: p.action === "remove" ? "var(--neg)" : "var(--warn)" }}>
          {line}
        </div>
      </div>
      <div className="flex items-center gap-2 px-3 py-2 border-t" style={{ borderColor: "var(--rule)", background: "var(--hov)" }}>
        {applied ? (
          <>
            <span className="text-[12px] font-medium flex-1" style={{ color: "var(--pos)" }}>
              ✓ Applied to the board
            </span>
            {onUndo && <UndoInline onUndo={onUndo} />}
          </>
        ) : dismissed ? (
          <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
            Dismissed
          </span>
        ) : (
          <>
            <button
              onClick={onApprove}
              disabled={busy}
              className="rounded-[9px] px-3 py-1 text-[12px] font-medium disabled:opacity-50"
              style={{ background: "var(--acc)", color: "var(--surface)" }}
            >
              {p.action === "remove" ? "Approve — remove tile" : "Approve — move tile"}
            </button>
            <button onClick={onDismiss} disabled={busy} className="rounded-[9px] px-2.5 py-1 text-[12px]" style={{ color: "var(--mut)" }}>
              Dismiss
            </button>
          </>
        )}
      </div>
    </div>
  )
}

// ── Variants ──────────────────────────────────────────────────────────────────

export type TileVariant = "table" | "chart" | "top5"

/**
 * Derive presentation variants from ONE answer — same numbers, different
 * design, so trying A/B/C costs nothing and can never drift the data.
 * Chart data comes from the answer's own chartData, or is derived from the
 * first label-ish + first numeric column of the table.
 */
function deriveChartData(a: AskAnswer): { label: string; value: number }[] {
  if (a.chartData?.length) return a.chartData
  const rows = a.tableData ?? []
  if (!rows.length) return []
  const keys = Object.keys(rows[0]!)
  const labelKey = keys.find((k) => isNaN(Number(String(rows[0]![k]).replace(/[₹,%L KkCr]/g, "")))) ?? keys[0]!
  const valueKey = keys.find((k) => k !== labelKey && !isNaN(numOf(rows[0]![k])))
  if (!valueKey) return []
  return rows.slice(0, 10).map((r) => ({ label: String(r[labelKey]), value: numOf(r[valueKey]) }))
}

/** Parse "₹1.2L", "1,234", "12%" into a number for chart bars. */
function numOf(v: unknown): number {
  if (typeof v === "number") return v
  const s = String(v).replace(/[₹,%\s]/g, "")
  const m = s.match(/^(-?[\d.]+)(Cr|L|k|K)?$/)
  if (!m) return NaN
  const n = parseFloat(m[1]!)
  return m[2] === "Cr" ? n * 1_00_00_000 : m[2] === "L" ? n * 1_00_000 : m[2]?.toLowerCase() === "k" ? n * 1_000 : n
}

export function availableVariants(a: AskAnswer): TileVariant[] {
  const out: TileVariant[] = []
  if (a.tableData?.length) out.push("table")
  if (deriveChartData(a).length >= 2) out.push("chart")
  if ((a.tableData?.length ?? 0) > 5) out.push("top5")
  return out.length ? out : ["table"]
}

/**
 * How many designs to offer is decided by the conversation, not fixed:
 * - the question names a presentation ("as a chart", "as a table") → just
 *   that one, locked to what was asked;
 * - first pass at a tile → ONE variant, the answer's natural form — no chip
 *   noise for a one-shot edit;
 * - iterating on the same target (a loop) → the full A/B/C set, because the
 *   user is now comparing designs, not asking a question.
 */
function variantsToOffer(a: AskAnswer, idx: number, all: PanelMessage[]): TileVariant[] {
  const avail = availableVariants(a)
  const question = all[idx - 1]?.role === "user" ? all[idx - 1]!.text : ""
  if (/\b(chart|graph|plot|bars?)\b/i.test(question)) return avail.includes("chart") ? ["chart"] : avail.slice(0, 1)
  if (/\btable\b/i.test(question)) return avail.includes("table") ? ["table"] : avail.slice(0, 1)

  const p = a.boardProposal
  const sameTarget = (q?: AskAnswer | null) => {
    const pp = q?.boardProposal
    if (!pp || !p) return false
    if (p.action === "replace" && pp.action === "replace") return pp.targetCardId === p.targetCardId
    return (q?.boardCard?.spec?.title ?? "") === (a.boardCard?.spec?.title ?? "")
  }
  const looping = all.slice(0, idx).some((m) => m.role === "munim" && sameTarget(m.answer))
  if (looping) return avail

  const natural: TileVariant = a.answerType === "chart" && avail.includes("chart") ? "chart" : avail[0]!
  return [natural]
}

/** The answer object actually persisted for the chosen variant. */
function applyVariant(a: AskAnswer, variant: TileVariant): AskAnswer {
  if (variant === "chart") {
    return normalizeBoardTileAnswer({ ...a, chartData: deriveChartData(a) }, "chart")
  }
  if (variant === "top5") {
    return normalizeBoardTileAnswer({ ...a, tableData: (a.tableData ?? []).slice(0, 5) }, "table")
  }
  return normalizeBoardTileAnswer(a, "table")
}

const VARIANT_LABEL: Record<TileVariant, string> = {
  table: "A · Table",
  chart: "B · Chart",
  top5: "C · Top 5",
}

/** Inline preview of the proposed tile — enough to approve on sight. */
/**
 * Dock-side face of an on-tile preview (design ruling §3): the verified tile
 * renders ON THE BOARD in Focus with the approve banner; the chat shows only
 * this compact chip — status plus the variant picker. Publishing goes through
 * StudioBus's stable setter so the effect can't feedback-loop. Falls back to
 * the full in-dock TilePreview when no StudioBus is mounted (sheet variant).
 */
function DockTilePreview({
  answer,
  variants,
  applied,
  dismissed,
  busy,
  onApprove,
  onDismiss,
  onUndo,
}: {
  answer: AskAnswer
  variants: TileVariant[]
  applied?: boolean
  dismissed?: boolean
  busy: boolean
  onApprove: (variant: TileVariant) => void
  onDismiss: () => void
  onUndo?: () => void
}) {
  const studio = useContext(StudioBus)
  const setPreview = studio?.setPreview
  const [variant, setVariant] = useState<TileVariant>(variants[0] ?? "table")
  const p = answer.boardProposal
  const targetCardId = p?.action === "replace" ? (p.targetCardId ?? null) : null
  const active = !applied && !dismissed

  useEffect(() => {
    if (!setPreview || !active || !p) return
    const spec = answer.boardCard?.spec
    setPreview({
      cardId: targetCardId,
      title: spec?.title ?? answer.headline ?? p.targetTitle ?? "New tile",
      answer: applyVariant(answer, variant),
      busy,
      onApprove: () => onApprove(variant),
      onDiscard: onDismiss,
    })
    return () => setPreview(null)
    // answer/p are per-message constants; callbacks close over live state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setPreview, active, busy, variant])

  if (!studio) {
    return (
      <TilePreview
        answer={answer}
        variants={variants}
        applied={applied}
        dismissed={dismissed}
        busy={busy}
        onApprove={onApprove}
        onDismiss={onDismiss}
        onUndo={onUndo}
      />
    )
  }
  if (applied) {
    return (
      <div className="rounded-[12px] border px-3 py-2 flex items-center gap-2 flex-wrap" style={{ borderColor: "var(--pos)", background: "var(--surface)" }}>
        <span className="text-[12px] font-medium flex-1" style={{ color: "var(--pos)" }}>
          ✓ Applied to the board.
        </span>
        {onUndo && <UndoInline onUndo={onUndo} />}
      </div>
    )
  }
  if (dismissed) {
    return (
      <div className="rounded-[12px] border px-3 py-2 text-[12px]" style={{ borderColor: "var(--rule2)", color: "var(--mut2)", background: "var(--surface)" }}>
        Discarded — nothing touched the board.
      </div>
    )
  }
  return (
    <div
      data-testid="dock-preview-chip"
      className="rounded-[12px] border px-3 py-2.5"
      style={{
        borderColor: "color-mix(in srgb, var(--warn) 30%, transparent)",
        background: "color-mix(in srgb, var(--warn) 6%, transparent)",
      }}
    >
      <div className="text-[12px] font-medium">✓ Verified — previewing on the tile.</div>
      <div className="text-[11px] mt-0.5" style={{ color: "var(--mut)" }}>
        {targetCardId
          ? "The board shows the proposed tile in place. Approve or discard it there."
          : "Previewing as a new tile in Focus. Approve or discard it on the board."}
      </div>
      {variants.length > 1 && (
        <div className="flex rounded-[9px] border p-[2px] mt-2 w-fit" style={{ borderColor: "var(--rule2)" }} role="radiogroup" aria-label="Tile design variant">
          {variants.map((v) => (
            <button
              key={v}
              role="radio"
              aria-checked={variant === v}
              onClick={() => setVariant(v)}
              className="rounded-[7px] px-2 py-0.5 text-[11px]"
              style={variant === v ? { background: "var(--ink)", color: "var(--bg)" } : { color: "var(--mut)" }}
            >
              {VARIANT_LABEL[v]}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function TilePreview({
  answer,
  variants,
  applied,
  dismissed,
  busy,
  onApprove,
  onDismiss,
  onUndo,
}: {
  answer: AskAnswer
  /** The designs on offer for THIS proposal — one on a first pass, the full
   * set when the conversation is iterating on the same tile. */
  variants: TileVariant[]
  applied?: boolean
  dismissed?: boolean
  busy: boolean
  onApprove: (variant: TileVariant) => void
  onDismiss: () => void
  onUndo?: () => void
}) {
  const p = answer.boardProposal!
  const title = answer.boardCard?.spec?.title ?? "New tile"
  const [variant, setVariant] = useState<TileVariant>(variants[0]!)

  const shown = applyVariant(answer, variant)

  return (
    <div
      className="rounded-[12px] border overflow-hidden"
      style={{ borderColor: applied ? "var(--pos)" : "var(--rule2)", background: "var(--surface)" }}
    >
      <div className="px-3 pt-2.5 pb-1.5">
        <div className="text-[12.5px] font-semibold">{title}</div>
        <div className="text-[10.5px] mt-0.5" style={{ color: p.action === "replace" ? "var(--warn)" : "var(--pos)" }}>
          {p.action === "replace" ? `Will replace “${p.targetTitle}” — ${p.reason}` : `Will be added as a new tile — ${p.reason}`}
        </div>
      </div>
      <div className="px-3 pb-3">
        <AnswerVisual answer={shown} fallbackTitle={title} />
      </div>
      <div className="flex items-center gap-2 flex-wrap px-3 py-2 border-t" style={{ borderColor: "var(--rule)", background: "var(--hov)" }}>
        {applied ? (
          <>
            <span className="text-[12px] font-medium flex-1" style={{ color: "var(--pos)" }}>
              ✓ Applied to the board ({VARIANT_LABEL[variant]})
            </span>
            {onUndo && <UndoInline onUndo={onUndo} />}
          </>
        ) : dismissed ? (
          <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
            Dismissed
          </span>
        ) : (
          <>
            {variants.length > 1 && (
              <span
                className="flex rounded-[9px] border p-[2px]"
                style={{ borderColor: "var(--rule2)" }}
                role="radiogroup"
                aria-label="Tile design variant"
              >
                {variants.map((v) => (
                  <button
                    key={v}
                    role="radio"
                    aria-checked={variant === v}
                    onClick={() => setVariant(v)}
                    className="rounded-[7px] px-2 py-0.5 text-[11px]"
                    style={
                      variant === v
                        ? { background: "var(--ink)", color: "var(--bg)" }
                        : { color: "var(--mut)" }
                    }
                  >
                    {VARIANT_LABEL[v]}
                  </button>
                ))}
              </span>
            )}
            <button
              onClick={() => onApprove(variant)}
              disabled={busy}
              className="rounded-[9px] px-3 py-1 text-[12px] font-medium disabled:opacity-50"
              style={{ background: "var(--acc)", color: "var(--surface)" }}
            >
              {p.action === "replace" ? "Approve — replace tile" : "Approve — add tile"}
            </button>
            <button
              onClick={onDismiss}
              disabled={busy}
              className="rounded-[9px] px-2.5 py-1 text-[12px]"
              style={{ color: "var(--mut)" }}
            >
              Dismiss
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * The dock header's history + ⋮ controls (31-Aug, the Claude-plugin
 * pattern): the clock lists this board's past conversations straight from
 * the server (threads whose context ref is the board or one of its tiles),
 * newest first — click one to resume it. The ⋮ menu starts a fresh
 * conversation; the old one stays in history, nothing is deleted.
 */
/**
 * The dock header's ⋮ menu (Board Studio, 31-Aug): the longer-tail actions
 * that don't earn their own icon. Clear-context and history stay as the
 * eraser/clock; auth never appears here (design ruling: the dock carries no
 * account actions).
 */
function DockOverflowMenu({
  slug,
  board,
  threadId,
  pickThread,
  defaultOpen,
}: {
  slug: string
  board: BoardDetail | undefined
  threadId: string | null
  pickThread: (id: string) => Promise<void>
  /** Test hook: Radix menus don't open from synthetic clicks in jsdom. */
  defaultOpen?: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(Boolean(defaultOpen))
  const [panel, setPanel] = useState<null | "instructions" | "versions">(null)

  // Summarize & continue: fold this thread into a summary, land in the fresh
  // thread the server seeded with it. The old thread stays under the clock.
  const summarize = useMutation({
    mutationFn: async (tid: string): Promise<{ threadId: string }> => {
      const r = await fetch(`${BASE}/api/conversation/summarize`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: tid }),
      })
      const body = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error((body as { error?: string }).error ?? "Couldn't summarize")
      return body as { threadId: string }
    },
    onSuccess: async (res) => {
      await pickThread(res.threadId)
      toast("Summarized — fresh conversation, context kept. The old one stays under the clock.")
    },
    onError: (e) => toast(e instanceof Error ? e.message : "Couldn't summarize this conversation"),
  })

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            aria-label="More options"
            data-testid="dock-overflow"
            className="rounded-[8px] p-1.5"
            style={{ color: "var(--mut2)" }}
          >
            <MoreVertical className="w-3.5 h-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[240px]">
          <DropdownMenuItem data-testid="menu-instructions" onClick={() => setPanel("instructions")}>
            Instructions for this board…
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="menu-summarize"
            disabled={!threadId || summarize.isPending}
            onClick={() => threadId && summarize.mutate(threadId)}
          >
            {summarize.isPending ? "Summarizing…" : "Summarize and continue"}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="menu-transcript"
            disabled={!threadId}
            onClick={() => threadId && window.open(`${BASE}/api/conversation/${threadId}/export`, "_blank")}
          >
            Download transcript
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="menu-versions" onClick={() => setPanel("versions")}>
            Version history
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {panel === "instructions" && (
        <BoardInstructionsPanel slug={slug} board={board} onClose={() => setPanel(null)} />
      )}
      {panel === "versions" && (
        <DockPanelShell title="Version history" subtitle="Restoring never deletes — it appends" onClose={() => setPanel(null)}>
          <VersionHistoryList
            slug={slug}
            currentVersion={board?.specVersion ?? 0}
            enabled
            onRestored={() => setPanel(null)}
          />
        </DockPanelShell>
      )}
    </>
  )
}

/** Full-dock overlay panel — anchors to the dock card (relative parent). */
function DockPanelShell({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
}) {
  return (
    <div
      className="absolute inset-0 z-20 flex flex-col"
      style={{ background: "var(--bg)" }}
      data-testid="dock-panel"
    >
      <div className="px-4 py-3 border-b flex items-center gap-2" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
        <button
          onClick={onClose}
          aria-label="Back to the conversation"
          data-testid="dock-panel-back"
          className="rounded-[8px] p-1.5"
          style={{ color: "var(--mut2)" }}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
        </button>
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-semibold truncate">{title}</div>
          {subtitle && (
            <div className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
              {subtitle}
            </div>
          )}
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
    </div>
  )
}

/**
 * "Instructions for this board" — standing owner guidance Munim reads on
 * every question in this dock. Empty boards get an AUTO-DRAFT written from
 * the board's own tiles/grain (marked "Drafted from this board" until the
 * user edits — their words win). Redraft asks before replacing edited text.
 */
function BoardInstructionsPanel({
  slug,
  board,
  onClose,
}: {
  slug: string
  board: BoardDetail | undefined
  onClose: () => void
}) {
  const draftMut = useDraftBoardInstructions()
  const update = useUpdateBoard()
  const [text, setText] = useState(board?.instructions ?? "")
  const [lastDraft, setLastDraft] = useState<string | null>(
    board?.instructionsSource === "drafted" ? (board?.instructions ?? null) : null,
  )

  // First open on a board with no instructions: draft immediately, so the
  // textarea arrives filled rather than blank (Abhishek, 31-Aug).
  useEffect(() => {
    if ((board?.instructions ?? "").trim()) return
    draftMut.mutate(
      { slug },
      { onSuccess: (r) => { setText(r.draft); setLastDraft(r.draft) } },
    )
    // mount-only by design
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const source: "" | "drafted" | "edited" =
    text.trim() === "" ? "" : text === lastDraft ? "drafted" : "edited"

  function redraft() {
    if (source === "edited" && !window.confirm("Replace your edited instructions with a fresh draft from the board?")) return
    draftMut.mutate(
      { slug },
      {
        onSuccess: (r) => { setText(r.draft); setLastDraft(r.draft) },
        onError: (e) => toast(e instanceof Error ? e.message : "Couldn't draft from this board"),
      },
    )
  }

  function save() {
    update.mutate(
      { slug, instructions: text, instructionsSource: source === "drafted" ? "drafted" : "edited" },
      {
        onSuccess: () => {
          toast("Instructions saved — Munim reads them on every question here.")
          onClose()
        },
        onError: () => toast("Couldn't save the instructions"),
      },
    )
  }

  return (
    <DockPanelShell
      title="Instructions for this board"
      subtitle="Standing rules Munim follows on every question in this dock"
      onClose={onClose}
    >
      <div className="p-3 flex flex-col gap-2 h-full">
        <div className="flex items-center gap-1.5">
          {source === "drafted" && (
            <span
              data-testid="instructions-drafted-chip"
              className="text-[10.5px] px-2 py-0.5 rounded-full"
              style={{ background: "var(--hov)", color: "var(--mut)" }}
            >
              Drafted from this board
            </span>
          )}
          {source === "edited" && (
            <span className="text-[10.5px] px-2 py-0.5 rounded-full" style={{ background: "var(--hov)", color: "var(--mut)" }}>
              Edited by you
            </span>
          )}
          <span className="text-[10.5px]" style={{ color: "var(--mut2)" }}>
            {draftMut.isPending ? "Drafting from the board…" : "edit anything — your words win"}
          </span>
        </div>
        <textarea
          data-testid="instructions-text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={12}
          className="w-full flex-1 rounded-[10px] border px-3 py-2 text-[12.5px] leading-relaxed resize-none"
          style={{ borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--ink)" }}
          placeholder="What should Munim always do on this board?"
        />
        <p className="text-[10.5px] m-0" style={{ color: "var(--mut2)" }}>
          Travels with the board — anyone who opens this dock inherits it. It survives Clear context and new conversations.
        </p>
        <div className="flex items-center gap-2">
          <button
            data-testid="instructions-redraft"
            onClick={redraft}
            disabled={draftMut.isPending}
            className="rounded-[9px] border px-2.5 py-1 text-[11.5px] disabled:opacity-50"
            style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
          >
            Redraft from board
          </button>
          <span className="flex-1" />
          <button onClick={onClose} className="rounded-[9px] px-2.5 py-1 text-[11.5px]" style={{ color: "var(--mut)" }}>
            Cancel
          </button>
          <button
            data-testid="instructions-save"
            onClick={save}
            disabled={update.isPending || draftMut.isPending}
            className="rounded-[9px] px-3 py-1 text-[11.5px] font-medium disabled:opacity-50"
            style={{ background: "var(--acc)", color: "var(--surface)" }}
          >
            Save instructions
          </button>
        </div>
      </div>
    </DockPanelShell>
  )
}

