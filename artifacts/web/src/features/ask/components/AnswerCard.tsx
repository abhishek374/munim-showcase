/**
 * Answer card — rendered inline in the message flow.
 *
 * The prototype replaced a single answer card each time; the handoff calls that
 * out as a bug to fix, because the user must be able to scroll back through
 * every previous answer. Each answer therefore renders with its own message.
 */
import * as React from "react"
import { useLocation } from "wouter"
import { Activity, CornerUpLeft, Copy, Download, FileSpreadsheet, MoreHorizontal, Plus, Printer, RefreshCw } from "lucide-react"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  useAddCardToBoard,
  useCreateBoard,
  useRemoveCardFromBoard,
  useSuggestBoardTargets,
  useUpdateBoardCard,
  boardCardPath,
  normalizeBoardTileAnswer,
  resolveBoardTileViz,
  type BoardSummary,
} from "@/features/boards/api"
import { BoardPickerDialog } from "@/features/boards/components/BoardPickerDialog"
import type { BoardCreateOptions } from "@/features/boards/components/BoardTargetPicker"
import { TargetConfirmation, type TargetDone } from "@/features/boards/components/TargetConfirmation"
import { originBoardSlug, recordBoardTarget } from "@/features/boards/lib/board-targets"
import { useAuthUserId } from "@/features/auth/context/AuthContext"
import { InlineBoardTarget } from "./InlineBoardTarget"
import { AgentDrawer } from "@/features/pulse/components/AgentDrawer"
import { PulsePickerDialog } from "@/features/pulse/components/PulsePickerDialog"
import type { GeneratedSpec } from "@/features/pulse/types"
import {
  useAddPulseCard,
  useCreatePulseWithCards,
  usePulses,
  useRemovePulseCard,
  type PulseView,
} from "@/features/pulse/pulses-api"
import { saveDraft, type DraftCard } from "@/features/pulse/draft"
import { tabThread } from "../api"
import type { AskAnswer, MsgContext } from "../api"
import { answerCsv } from "../answer-csv"
import { isDemoMode } from "@/lib/demo-mode"
import { AnswerVisual, answerVisualModel } from "./AnswerVisual"
import { AnswerWorking } from "./AnswerWorking"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * What an answer can become.
 *
 * Kept as data rather than as four buttons written inline, because the
 * intended end state is that Munim decides which of these an answer is
 * actually worth — a trend worth watching suggests a pulse, a comparison
 * suggests a board. Filtering this list is then the whole change; nothing
 * about the rendering has to move. Until that judgement exists, one primary
 * action stays visible and the rest collapse into the ⋯ menu, so an ordinary
 * answer doesn't carry a row of four competing buttons.
 */
interface AnswerAction {
  id: string
  label: string
  icon: React.ComponentType<{ className?: string }>
  run: () => void
  pending?: boolean
}

function answerScopeLabel(answer: AskAnswer): string {
  const scope = (answer.grain ?? answer.answerType ?? "").trim().toLowerCase()
  switch (scope) {
    case "store":
      return "By store"
    case "network":
      return "Network-wide"
    case "category":
      return "By category"
    case "sku":
    case "product":
      return "By product"
    default:
      // An engine grain ("network-day", "store×day") is not words an owner
      // reads (founder, 20-Nov-2026: the "network-day" chip).
      if (/^network\b/.test(scope)) return "Whole business"
      if (/[-×_]/.test(scope)) return "Answer"
      return answer.grain ?? answer.answerType ?? "Answer"
  }
}

/** The answer actions that change nothing — all the public demo offers. */
const READ_ONLY_ACTIONS = new Set(["copy", "pdf", "csv", "export"])

export function AnswerCard({
  answer,
  question,
  threadContext,
  onRetry,
  onReply,
}: {
  answer: AskAnswer
  question: string
  /** The open conversation's context — set when the user arrived from a tile/board/pulse. */
  threadContext?: MsgContext | null
  /** Offered only for the latest completed response by the conversation page. */
  onRetry?: () => void
  /**
   * "Reply to this message" (whatsapp-ask-munim-plan §3.4 direction item 8):
   * puts THIS answer into the composer's quote chip so the next question
   * carries `replyToMessageId`, and the server tells the model the question
   * is about this specific older answer, not the most recent one. Omitted by
   * callers that don't wire the composer (e.g. standalone/board rendering).
   */
  onReply?: () => void
}) {
  const cardRef = React.useRef<HTMLDivElement>(null)
  const [pickerOpen, setPickerOpen] = React.useState(false)
  // Ask's draft_pulse, previewed in the report-draft drawer before it becomes a draft pulse.
  const [draftOpen, setDraftOpen] = React.useState(false)
  // A card this answer put on a board — by the strip, the "…" dialog or a new
  // board: ONE in-place confirmation (board picker §2.7), never a toast and
  // never a navigation. slug + cardId are what Undo removes.
  const [boardDone, setBoardDone] = React.useState<(TargetDone & { slug: string; cardId: string | null }) | null>(null)
  const [pulseDraftDone, setPulseDraftDone] = React.useState<{ href: string } | null>(null)
  const [pulsePickerOpen, setPulsePickerOpen] = React.useState(false)
  // The same confirmation for "Add to a pulse…"; cardIds are the rows Undo removes.
  const [pulseDone, setPulseDone] = React.useState<(TargetDone & { pulseId: string; cardIds: string[] }) | null>(null)
  // The answer's shape decides what a pulse gets (30-Aug, no chooser): a
  // multi-card answer adds its enumerated cards as-is; anything else adds
  // ONE combined card. The old per-entity split made N identical copies.
  const cardSet = answer.cards ?? []
  // The chart↔table toggle's current position, reported up by AnswerVisual —
  // saved onto the card spec so the pulse opens in the view the reader chose.
  const [vizPref, setVizPref] = React.useState<"chart" | "table" | null>(null)
  const [, navigate] = useLocation()
  const userId = useAuthUserId()
  const createBoard = useCreateBoard()
  const addCard = useAddCardToBoard()
  const removeCard = useRemoveCardFromBoard()
  const addPulseCard = useAddPulseCard()
  const removePulseCard = useRemovePulseCard()
  const createDraftPulse = useCreatePulseWithCards()
  const { data: pulses } = usePulses()
  // The public demo (/demo): the same card, read-only. Only the actions that write nothing stay
  // (copy and the downloads); board and pulse proposals are hidden.
  const demo = isDemoMode()

  // Arrived via "Ask Munim for a follow-up" on a pulse — that pulse is where
  // this card almost certainly belongs, so the picker suggests it first and
  // says why (Abhishek, 2026-08-29).
  const originPulseId = threadContext?.kind === "pulse" ? (threadContext.ref ?? null) : null
  // Arrived from a board or one of its tiles — that board ranks right after
  // one named in the question (board picker §2.2).
  const originSlug = originBoardSlug(threadContext)

  const tileVizType = resolveBoardTileViz(answer)
  const tileAnswer = normalizeBoardTileAnswer(answer, tileVizType)

  // The `question` prop is the munim message's own text (the answer prose) —
  // the user's actual question survives in the server's boardCard spec. Prefer
  // it so tiles and board names aren't headed by truncated answer prose.
  const sourceQuestion = answer.boardCard?.spec?.sourceQuestion ?? question
  // A spec title that reads as Munim NARRATING ("I have drafted a proposal
  // for this aggregated card…") is not a name — fall through to the question
  // (30-Aug: one became a card title, a pulse name and a digest header). The
  // server gates stored titles the same way; this keeps the UI honest before
  // anything is saved.
  // spec.name is the model's own report name for the answer ("Store Sales
  // Breakdown") and exists even when the card is not attachable — it beats
  // the question as a name (Abhishek, 2-Sep).
  const specName = String((answer as { spec?: { name?: unknown } }).spec?.name ?? "").trim() || null
  const rawTitle = answer.boardCard?.spec?.title ?? specName ?? answer.matchedReportName ?? sourceQuestion
  const titleIsNarration =
    /^(i |i['’]|we |here['’]s |here is |this is |please |you can |choose |let me |(?:add|create|make|build|show|give|list)\s+(?:me\s+)?(?:a|an|the)?\s*(?:new\s+)?(?:card|tile|table|chart)\b)/i.test(rawTitle.trim()) ||
    /drafted a proposal|approve (?:the proposal|on )/i.test(rawTitle)
  const tileTitle = (titleIsNarration ? sourceQuestion : rawTitle).slice(0, 80)

  // Arrived from a board tile ("Edit with Ask Munim") — the answer can go
  // straight back onto that tile. Only ask-created tiles carry a row uuid;
  // template-tile refs (e.g. "network-pulse:stores") stay read-only here.
  const updateCard = useUpdateBoardCard()
  const tileOrigin = React.useMemo(() => {
    if (threadContext?.kind !== "tile" || !threadContext.ref) return null
    const sep = threadContext.ref.indexOf(":")
    if (sep <= 0) return null
    const slug = threadContext.ref.slice(0, sep)
    const cardId = threadContext.ref.slice(sep + 1)
    if (!UUID_RE.test(cardId)) return null
    return { slug, cardId, label: threadContext.label ?? "this tile" }
  }, [threadContext])
  const canUpdateTile = Boolean(
    tileOrigin && ((answer.tableData?.length ?? 0) > 0 || (answer.chartData?.length ?? 0) > 0),
  )
  // Any answer that can be applied to a board is reviewed in its durable,
  // normalized form. The same object is then persisted and rendered on-board.
  const reviewedAnswer = answer.boardCard?.attachable || tileOrigin ? tileAnswer : answer
  const {
    title,
    body,
    chartPoints: rows,
    stats,
  } = answerVisualModel(reviewedAnswer, question)

  function updateTile() {
    if (!tileOrigin) return
    updateCard.mutate(
      {
        slug: tileOrigin.slug,
        cardId: tileOrigin.cardId,
        answer: tileAnswer,
        vizType: tileVizType,
      },
      {
        onSuccess: () =>
          toast(`Updated “${tileOrigin.label}”`, {
            action: {
              label: "View board",
              onClick: () => navigate(boardCardPath(tileOrigin.slug, tileOrigin.cardId)),
            },
          }),
        onError: () => toast("Couldn't update the tile"),
      },
    )
  }

  /** Turn this answer into a tile spec a board can hold. */
  function cardSpec() {
    return {
      id: `ask-${Date.now()}`,
      title: tileTitle,
      description: sourceQuestion,
      metricIds: [],
      scope: "network",
      vizType: tileVizType,
      answer: tileAnswer,
    }
  }

  // An answer that carries a board proposal (the agent's propose_card on a
  // plain Ask turn) sends its askId with the write that accepts it, so the
  // ledger can count acceptances (ask_llm_run.proposal_accepted).
  const proposalAskId = answer.boardProposal ? answer.askId : undefined

  // "…" → Add to a board: ask the server which boards this card fits, as this
  // user, only once the picker opens (the strip has them on the proposal).
  const suggestInput = React.useMemo(
    () => ({
      cardSpec: { title: tileTitle, sourceQuestion, tableData: answer.tableData?.slice(0, 1) ?? null },
      question: sourceQuestion,
      context: threadContext ? { kind: threadContext.kind, ref: threadContext.ref ?? null } : null,
    }),
    [tileTitle, sourceQuestion, answer.tableData, threadContext],
  )
  const { data: suggested } = useSuggestBoardTargets(suggestInput, pickerOpen)

  /**
   * Every board add from this answer — the strip's primary, a picker row, the
   * "…" dialog — with the answer's askId when it carries a proposal, confirmed
   * in place (board picker §2.7). The chat stays; "Open board" is the next click.
   */
  function addToBoard(b: BoardSummary) {
    addCard.mutate(
      { slug: b.slug, card: cardSpec(), title: tileTitle, ...(proposalAskId ? { askId: proposalAskId } : {}) },
      {
        onSuccess: (added) => {
          setPickerOpen(false)
          recordBoardTarget(userId, b.slug)
          setBoardDone({
            kind: "added",
            name: b.title,
            slug: b.slug,
            cardId: added.cardId ?? null,
            href: added.cardId ? boardCardPath(b.slug, added.cardId) : `/boards/${b.slug}`,
          })
        },
        onError: () => toast("Couldn't add that tile"),
      },
    )
  }

  function createNewBoardWithCard(titleDraft: string, opts: BoardCreateOptions = { private: false }) {
    // A new board is named after the card when the user types nothing — never
    // after the question, which on a command turn is the command itself.
    const boardTitle = titleDraft.trim() || tileTitle.slice(0, 60)
    createBoard.mutate(
      {
        title: boardTitle,
        description: sourceQuestion,
        source: "generated",
        // Beside the suggested board when there is one; shared unless asked.
        section: opts.section ?? "trading",
        ...(opts.private ? { visibility: "private" as const } : {}),
        cards: [cardSpec()],
        ...(proposalAskId ? { askId: proposalAskId } : {}),
      },
      {
        onSuccess: (b) => {
          setPickerOpen(false)
          recordBoardTarget(userId, b.slug)
          const createdCardId = b.cards.find((card) => card.cardId)?.cardId
          setBoardDone({
            kind: "created",
            name: b.title,
            slug: b.slug,
            cardId: null,
            href: createdCardId ? boardCardPath(b.slug, createdCardId) : `/boards/${b.slug}`,
          })
        },
        onError: () => toast("Couldn't create that board"),
      },
    )
  }

  /** Undo an add: the existing remove-card call; the strip comes back with the same suggestion. */
  function undoBoardAdd() {
    if (!boardDone?.cardId) return
    removeCard.mutate(
      { slug: boardDone.slug, cardId: boardDone.cardId },
      {
        onSuccess: () => setBoardDone(null),
        onError: () => toast("Couldn't undo — open the board to remove the tile"),
      },
    )
  }

  /**
   * A pulse card can only be one of the pre-registered report types — the
   * WhatsApp renderer draws from a fixed registry, not an arbitrary spec (see
   * report-renderer.ts). matchedReportType is the planner's validated match
   * for THIS question; when it's null, nothing registered fits yet, and
   * saying so beats silently doing nothing (the old behaviour: this button
   * navigated to /pulse?from=answer, which no-op'd).
   */
  function createPulseFromAnswer() {
    if (!answer.matchedReportType) {
      toast("No existing pulse card matches this question yet — try a specific store, drop, or trend question.")
      return
    }
    // Dedupe-and-open-existing removed on Abhishek's call (2026-08-25).
    // Creation is a step, not a side effect (rule 01): this only builds a
    // draft and lands on the create step — nothing exists server-side yet,
    // so no separate confirm dialog is needed before it.
    doCreatePulse(answer.matchedReportType)
  }

  function doCreatePulse(reportType: string) {
    const name = answer.matchedReportName ?? tileTitle.slice(0, 60)
    // A real DRAFT pulse from the first click (30-Aug): the composer then
    // renders every card with live data, and "Create pulse" there means
    // publish-to-digest. Nothing joins the digest until then.
    createDraftPulse.mutate(
      {
        name,
        sourceKind: "answer",
        sourceRef: reportType,
        sourceLabel: "Ask Munim",
        refreshMode: "daily",
        status: "draft",
        // This tab's conversation — stamped onto the pulse so follow-ups
        // resume THIS chat, not whichever was last active.
        originThreadId: tabThread.get(),
        cards: [{ title: name, kind: "report", reportType }],
      },
      {
        onSuccess: (p) => navigate(`/pulse/new?open=${(p as { id: string }).id}`),
        onError: (err) => toast(err instanceof Error ? err.message : "Couldn't start that pulse"),
      },
    )
  }

  /**
   * A multi-entity answer (e.g. all 11 stores) has one row per entity
   * already — that's what a dimension-scoped breakdown call returns, so
   * tableData rows ARE the entities, no grouping needed.
   */
  function entityLabel(row: Record<string, unknown>): string {
    const dim = answer.entityDimension
    if (dim && row[dim] != null) return String(row[dim])
    const firstString = Object.values(row).find((v) => typeof v === "string")
    return firstString ? String(firstString) : "—"
  }

  function pulseCardSpec(entityRow?: Record<string, unknown>) {
    return {
      kind: "answer" as const,
      question,
      // The stored copy remembers the view the reader had on screen when
      // they saved — a card saved as a table opens as a table, everywhere.
      answer: vizPref ? { ...answer, preferredViz: vizPref } : answer,
      entityRow: entityRow ?? null,
    }
  }

  /**
   * One pulse card per entry of the user's enumerated set. Each spec carries
   * a self-contained mini-answer, so every surface (digest answer:chat, WA
   * snapshot render, previews) treats it like any other answer card. A card
   * with stats but no table gets a Metric/Value table synthesized — the
   * digest and WhatsApp builders require tableData to consider a card
   * buildable, and a stats-only card is still real data.
   */
  function specifiedPulseCards(): DraftCard[] {
    return cardSet.map((c) => ({
      title: c.title.slice(0, 80),
      kind: "answer" as const,
      cardSpec: {
        kind: "answer" as const,
        question,
        answer: {
          headline: c.title,
          answer: c.answer,
          stats: c.stats ?? undefined,
          tableData:
            c.tableData ?? (c.stats?.length ? c.stats.map((s) => ({ Metric: s.label, Value: s.value })) : undefined),
          chartData: c.chartData ?? undefined,
          chartType: c.chartType ?? undefined,
          chartSeries: c.chartSeries ?? undefined,
        },
        entityRow: null,
      },
    }))
  }

  /** The answer's shape decides (30-Aug, no chooser): a multi-card answer
   *  adds its enumerated cards as-is, anything else ONE combined card. */
  /**
   * "Add to a pulse…" → a pulse: the card(s) land and the answer confirms in
   * place — "Added to <pulse> · Open pulse · Undo" — the same strip the board
   * paths end in, not a toast and not a navigation (board picker §2.7).
   */
  async function addPulseCardsToTarget(pulse: PulseView) {
    const before = new Set(pulse.cards.map((c) => c.id))
    let after: PulseView | undefined
    try {
      if (cardSet.length >= 2) {
        for (const c of specifiedPulseCards()) {
          after = (await addPulseCard.mutateAsync({
            id: pulse.id,
            title: c.title,
            kind: "answer",
            cardSpec: c.cardSpec,
          })) as PulseView
        }
      } else {
        after = (await addPulseCard.mutateAsync({
          id: pulse.id,
          // tileTitle, not the answer prose: the card's title is chrome the
          // digest header repeats daily — a NAME, never a sentence fragment.
          title: tileTitle,
          kind: "answer",
          cardSpec: pulseCardSpec(),
        })) as PulseView
      }
      setPulsePickerOpen(false)
      setPulseDone({
        kind: "added",
        name: pulse.name,
        href: `/pulse?open=${pulse.id}`,
        pulseId: pulse.id,
        cardIds: (after?.cards ?? []).map((c) => c.id).filter((id) => !before.has(id)),
      })
    } catch {
      toast("Couldn't add every card — open the pulse to check what made it in.")
    }
  }

  /** Undo a pulse add: remove exactly the cards that add created. */
  function undoPulseAdd() {
    const done = pulseDone
    if (!done?.cardIds.length) return
    Promise.all(done.cardIds.map((cardId) => removePulseCard.mutateAsync({ id: done.pulseId, cardId })))
      .then(() => setPulseDone(null))
      .catch(() => toast("Couldn't undo — open the pulse to remove the card"))
  }

  function createNewPulseWithCards(typedName: string) {
    const name = typedName.trim() || tileTitle.slice(0, 60)
    const cards: DraftCard[] =
      cardSet.length >= 2
        ? specifiedPulseCards()
        : [{ title: tileTitle, kind: "answer", cardSpec: pulseCardSpec() }]
    // A real DRAFT pulse immediately (30-Aug) — the composer renders every
    // card with live data; "Create pulse" there publishes to the digest.
    createDraftPulse.mutate(
      {
        name,
        sourceKind: "answer",
        sourceRef: null,
        sourceLabel: "Ask Munim",
        refreshMode: "daily",
        status: "draft",
        originThreadId: tabThread.get(),
        cards,
      },
      {
        // Confirmed in place like every other add; the draft opens in the
        // composer on "Open pulse" — the user's next click.
        onSuccess: (p) => {
          const id = (p as { id: string }).id
          setPulsePickerOpen(false)
          setPulseDone({ kind: "created", name, href: `/pulse/new?open=${id}`, pulseId: id, cardIds: [] })
        },
        onError: (err) => toast(err instanceof Error ? err.message : "Couldn't start that pulse"),
      },
    )
  }

  /** The response as readable text — headline, summary, stats and breakdown. */
  function answerAsText(): string {
    const lines: string[] = [title]
    if (body) lines.push("", body)
    if (stats.length) {
      lines.push("", ...stats.map((s) => `${s.label}: ${s.value}`))
    }
    if (rows.length) {
      lines.push("", ...rows.map((r) => `${r.label}: ${(r.value ?? 0).toLocaleString("en-IN")}`))
    }
    return lines.join("\n")
  }

  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(answerAsText())
      toast("Copied the response")
    } catch {
      toast("Couldn't copy — your browser blocked clipboard access")
    }
  }

  /**
   * Print/PDF export: clone the already-rendered card (charts are plain SVG,
   * so they survive cloning) into a print window that carries the app's own
   * stylesheets, and hand it to the browser's print dialog — "Save as PDF"
   * is built into every browser, so this needs no library and no server
   * round-trip. Controls are stripped via [data-no-print].
   */
  function downloadPdf() {
    const node = cardRef.current
    if (!node) return
    const w = window.open("", "_blank", "width=900,height=1200")
    if (!w) {
      toast("Couldn't open the print view — allow pop-ups for this site")
      return
    }
    const styles = Array.from(document.querySelectorAll('style, link[rel="stylesheet"]'))
      .map((el) => el.outerHTML)
      .join("\n")
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    const theme = document.documentElement.getAttribute("data-theme")
    const stamp = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })
    w.document.write(
      `<!doctype html><html${theme ? ` data-theme="${esc(theme)}"` : ""}><head>` +
        `<meta charset="utf-8"><title>${esc(sourceQuestion)}</title>${styles}` +
        `<style>` +
        `body{margin:24px;background:var(--bg,#fff)}` +
        `[data-no-print]{display:none !important}` +
        `@media print{body{margin:0}}` +
        `</style></head><body>` +
        `<div style="font-size:12px;color:var(--mut2,#888);margin-bottom:8px">` +
        `Ask Munim · ${esc(sourceQuestion)} · ${esc(stamp)}</div>` +
        node.outerHTML +
        `</body></html>`,
    )
    w.document.close()
    // Let the copied stylesheets apply before the dialog freezes the page.
    setTimeout(() => {
      w.focus()
      w.print()
    }, 350)
  }

  function exportAnswer() {
    const blob = new Blob([JSON.stringify({ question, answer }, null, 2)], {
      type: "application/json",
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = "munim-answer.json"
    a.click()
    URL.revokeObjectURL(url)
  }

  // Null for prose-only answers, so the menu never offers an empty file.
  const csvExport = answerCsv(answer, question)

  function downloadCsv() {
    if (!csvExport) return
    const blob = new Blob([csvExport.content], { type: "text/csv;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = csvExport.filename
    a.click()
    URL.revokeObjectURL(url)
  }

  // "Pin as its own board" was dropped deliberately: a one-tile board is a
  // worse "Add to a board", and it cluttered the menu (owner feedback).
  const allActions: AnswerAction[] = [
    {
      id: "copy",
      label: "Copy response",
      icon: Copy,
      run: () => void copyAnswer(),
    },
    ...(onReply
      ? [{ id: "reply", label: "Reply to this message", icon: CornerUpLeft, run: onReply } satisfies AnswerAction]
      : []),
    {
      id: "add-to-board",
      label: "Add to a board",
      icon: Plus,
      run: () => setPickerOpen(true),
    },
    {
      id: "create-pulse",
      label: answer.multiEntity
        ? "Add to a pulse…"
        : answer.matchedReportType
          ? "Create a pulse from this"
          : "Create a pulse from this…",
      icon: Activity,
      run: () => (answer.multiEntity ? setPulsePickerOpen(true) : createPulseFromAnswer()),
      pending: addPulseCard.isPending,
    },
    { id: "pdf", label: "Download as PDF", icon: Printer, run: downloadPdf },
    ...(csvExport
      ? [{ id: "csv", label: "Download data as CSV", icon: FileSpreadsheet, run: downloadCsv } satisfies AnswerAction]
      : []),
    { id: "export", label: "Download as JSON", icon: Download, run: exportAnswer },
  ]
  const actions = demo ? allActions.filter((a) => READ_ONLY_ACTIONS.has(a.id)) : allActions

  /**
   * Decision 2 (15-Sep): Ask's draft_pulse lands as a DRAFT pulse — never a
   * Pulse Config tile. Accepting the drawer's preview creates it (POST /pulses,
   * status "draft", with the draft's one card) and opens it in Pulse Studio,
   * where it is edited, scheduled and published like any other draft.
   */
  function acceptPulseDraft() {
    const d = answer.pulseDraft
    if (!d) return
    createDraftPulse.mutate(
      {
        name: d.spec.name,
        sourceKind: "answer",
        sourceRef: d.reportType ?? null,
        sourceLabel: "Ask Munim",
        refreshMode: "daily",
        status: "draft",
        originThreadId: tabThread.get(),
        cards: [d.card],
        ...(answer.askId ? { askId: answer.askId } : {}),
        // The time the ask named ("every morning at 9" → 09:00) — never a default guessed here.
        ...(d.spec.sendTime ? { sendTime: d.spec.sendTime } : {}),
      },
      {
        // Stay in the chat (15-Sep): the draft is confirmed in place, and
        // opening it in Pulse Studio is the user's next click.
        onSuccess: (p) => {
          setDraftOpen(false)
          setPulseDraftDone({ href: `/pulse/new?open=${(p as { id: string }).id}` })
        },
        onError: (err) => toast(err instanceof Error ? err.message : "Couldn't create that draft pulse"),
      },
    )
  }

  // Decision 1 (15-Sep): on a plain Ask turn the agent proposes the CARD,
  // never the board — the strip suggests one board (with its reason) and the
  // user's click is the pick; "Change board" holds the rest and New board.
  const showBoardProposal =
    !demo &&
    answer.boardProposal?.action === "add" && !answer.boardProposal.boardSlug && Boolean(answer.boardCard?.attachable)

  return (
    <div
      ref={cardRef}
      className="group mt-3 rounded-[14px] border overflow-hidden animate-rise"
      style={{
        background: "var(--surface)",
        borderColor: "var(--rule)",
        boxShadow: "var(--shadow-sm)",
      }}
    >
      <div
        className="flex items-center gap-2.5 px-4 md:px-5 py-2.5 border-b flex-wrap"
        style={{ borderColor: "var(--rule)" }}
      >
        <span
          className="kicker"
          title={answer.grain === "store" ? "This answer is grouped by store." : undefined}
        >
          {answerScopeLabel(answer)}
        </span>
        {canUpdateTile && (
          <span className="ml-auto" data-no-print>
            <button
              onClick={updateTile}
              disabled={updateCard.isPending}
              title={`Replace the tile “${tileOrigin?.label}” with this answer`}
              className="text-[12px] font-medium px-2.5 py-1 rounded-[8px]"
              style={{ background: "var(--acc)", color: "#fff" }}
            >
              {updateCard.isPending ? "Updating…" : "Update tile"}
            </button>
          </span>
        )}
      </div>

      <div className="px-4 md:px-5 py-3.5">
        <AnswerVisual answer={reviewedAnswer} fallbackTitle={question} onVizChange={setVizPref} />
      </div>

      {/* The working drawer reads the ORIGINAL answer, not the board-
          normalized copy — normalization is about tile rendering and must
          never hide how the numbers were computed. */}
      <AnswerWorking entries={answer.workingDetail ?? []} />

      <div
        data-no-print
        className="flex items-center justify-end gap-2 px-4 md:px-5 py-2 border-t"
        style={{ borderColor: "var(--rule)" }}
      >
        {/*
         * Fast hover affordance for "Copy response" — the SAME handler as the
         * menu item above, just discoverable in one click instead of two.
         * "Copy response" stays in the ⋯ menu too (touch devices, keyboard
         * users, and anyone who doesn't happen to be hovering).
         */}
        <button
          onClick={() => void copyAnswer()}
          aria-label="Copy response"
          title="Copy response"
          data-testid="answer-hover-copy"
          className="flex items-center justify-center w-[28px] h-[28px] rounded-[9px] border opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
        >
          <Copy className="w-3.5 h-3.5" />
        </button>
        {onRetry && (
          <button
            onClick={onRetry}
            aria-label="Try again"
            title="Try again"
            className="flex items-center justify-center w-[28px] h-[28px] rounded-[9px] border"
            style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              aria-label="Actions for this answer"
              title="Answer actions"
              className="flex items-center justify-center w-[28px] h-[28px] rounded-[9px] border"
              style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {actions.map((a) => (
              <DropdownMenuItem key={a.id} onClick={a.run} disabled={a.pending}>
                <a.icon className="w-3.5 h-3.5" />
                {a.pending ? "Working…" : a.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {!demo && answer.pulseDraft && pulseDraftDone && (
        <div
          data-testid="pulse-draft-done"
          data-no-print
          className="flex items-center gap-2 flex-wrap px-4 md:px-5 py-2.5 border-t"
          style={{ borderColor: "var(--rule)", background: "var(--hov)" }}
        >
          <span className="text-[12px]" style={{ color: "var(--mut)" }}>
            Draft pulse created — “{answer.pulseDraft.spec.name}” ·{" "}
            <a
              href={pulseDraftDone.href}
              onClick={(e) => {
                e.preventDefault()
                navigate(pulseDraftDone.href)
              }}
              className="font-medium underline"
              style={{ color: "var(--acc)" }}
            >
              Open in Pulse Studio
            </a>
          </span>
        </div>
      )}
      {!demo && answer.pulseDraft && !pulseDraftDone && (
        <div
          data-testid="pulse-draft-strip"
          data-no-print
          className="flex items-center gap-2 flex-wrap px-4 md:px-5 py-2.5 border-t"
          style={{ borderColor: "var(--rule)", background: "var(--hov)" }}
        >
          <span className="text-[12px] flex-1 min-w-0" style={{ color: "var(--mut)" }}>
            Munim drafted a pulse card — “{answer.pulseDraft.spec.name}” · {answer.pulseDraft.spec.cadence}
            {answer.pulseDraft.spec.sendTime ? ` at ${answer.pulseDraft.spec.sendTime}` : ""}
            {answer.pulseDraft.registryId ? ` · the registered ${answer.pulseDraft.card.title} report` : ""}. Nothing is created until you accept it.
          </span>
          <button
            onClick={() => acceptPulseDraft()}
            disabled={createDraftPulse.isPending}
            className="text-[12px] font-medium px-2.5 py-1 rounded-[8px]"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {createDraftPulse.isPending ? "Creating…" : "Create draft pulse"}
          </button>
          <button
            onClick={() => setDraftOpen(true)}
            disabled={createDraftPulse.isPending}
            className="text-[12px] font-medium px-2.5 py-1 rounded-[8px] border"
            style={{ borderColor: "var(--rule)", background: "var(--surface)" }}
          >
            Open in Pulse Studio
          </button>
        </div>
      )}
      {!demo && answer.pulseDraft && (
        <AgentDrawer
          open={draftOpen}
          onClose={() => setDraftOpen(false)}
          initialDraft={answer.pulseDraft.spec as GeneratedSpec}
          acceptLabel="Accept — create the draft pulse"
          onAccept={() => acceptPulseDraft()}
        />
      )}

      {/* Plain Ask (15-Sep, board picker): the strip suggests ONE board —
          "Add to <board>", its reason, "Change board" — for a card proposal
          only. Every board add from this answer (strip or "…") ends in the
          SAME in-place confirmation, which replaces the strip; Undo brings
          the strip back with the same suggestion. */}
      {boardDone ? (
        <TargetConfirmation
          testId="board-proposal-done"
          done={boardDone}
          openLabel="Open board"
          onOpen={(href) => navigate(href)}
          onUndo={boardDone.kind === "added" && boardDone.cardId ? undoBoardAdd : undefined}
          undoBusy={removeCard.isPending}
        />
      ) : (
        showBoardProposal && (
          <InlineBoardTarget
            cardTitle={tileTitle}
            question={question}
            originSlug={originSlug}
            candidates={answer.boardProposal?.candidates}
            busy={addCard.isPending || createBoard.isPending}
            onAdd={(b) => addToBoard(b)}
            onCreate={createNewBoardWithCard}
          />
        )
      )}
      {pulseDone && (
        <TargetConfirmation
          testId="pulse-target-done"
          done={pulseDone}
          openLabel="Open pulse"
          onOpen={(href) => navigate(href)}
          onUndo={pulseDone.kind === "added" && pulseDone.cardIds.length ? undoPulseAdd : undefined}
          undoBusy={removePulseCard.isPending}
        />
      )}

      {/* "…" → Add to a board: the same board list as the strip's "Change
          board" (BoardPickerDialog → TargetPicker), shared with the tile
          menu's "Move to another board…". */}
      <BoardPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title="Add to a board"
        onPick={addToBoard}
        pickBusy={addCard.isPending}
        onCreate={createNewBoardWithCard}
        createBusy={createBoard.isPending}
        defaultName={tileTitle.slice(0, 60)}
        question={question}
        originSlug={originSlug}
        similar={suggested}
      />

      {/* "Add to a pulse…" — the same list, pulses as rows. No mode chooser
          (30-Aug): the answer's own shape decides — a multi-card answer adds
          its cards as-is, anything else adds one combined card. */}
      <PulsePickerDialog
        open={pulsePickerOpen}
        onOpenChange={setPulsePickerOpen}
        pulses={pulses ?? []}
        originPulseId={originPulseId}
        defaultName={tileTitle.slice(0, 60)}
        busy={addPulseCard.isPending}
        createBusy={createDraftPulse.isPending}
        onPick={(p) => void addPulseCardsToTarget(p)}
        onCreate={createNewPulseWithCards}
        note={
          cardSet.length >= 2 ? (
            <div className="px-4 pb-3 max-h-[120px] overflow-y-auto flex flex-col gap-1">
              <span className="text-[10.5px]" style={{ color: "var(--mut)" }}>
                This answer adds {cardSet.length} cards, as it specified:
              </span>
              {cardSet.map((c, i) => (
                <span key={i} className="text-[12px]" style={{ color: "var(--ink)" }}>
                  {i + 1}. {c.title}
                </span>
              ))}
            </div>
          ) : undefined
        }
      />
    </div>
  )
}
