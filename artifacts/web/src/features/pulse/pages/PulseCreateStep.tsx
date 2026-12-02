/**
 * Pulse create step — the confirm screen a draft passes through before it
 * becomes a real pulse, and (phase 3) the created-state screen a real pulse
 * lands on afterwards (HANDOFF-pulse-create-step.md §4A/§4D).
 *
 * Two entry params on the same route:
 *  - ?draft=<key>  → DraftView, rule 01: nothing exists server-side yet.
 *  - ?open=<id>    → CreatedView, for every pulse origin (phase 7 retired the
 *    old PulseComposer modal — Pulse.tsx now routes every row here). An
 *    ask-origin pulse never needs the layout selector or compare pane (rule
 *    12, waReady), so CreatedView renders those only for origins that do.
 */
import * as React from "react"
import { useSearch, useLocation, Link } from "wouter"
import { ArrowLeft, Eye, EyeOff, GripVertical, Lock, Plus, RefreshCw, Send, Trash2, X } from "lucide-react"

/** Person with an outward arrow — "hand this pulse to someone" (the mark the
 *  approved transfer mock used, 30-Aug). Lucide ships no user-share icon, so
 *  this draws one in lucide's stroke idiom; ⇄ read as swap/sync, not
 *  ownership. */
function UserShareIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="9" cy="8" r="3.5" />
      <path d="M4 20c0-3 2.2-5 5-5 1.1 0 2.1.3 2.9.8" />
      <path d="m14.5 9.5 5.5-5.5" />
      <path d="M16 4h4v4" />
    </svg>
  )
}
import { toast } from "sonner"
import { useAuth } from "@/context/AuthContext"
import { MunimGlyph } from "@/components/MunimGlyph"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  AnswerCardPreview,
  answerCardSummary,
  CardPreviewImage,
  WA,
  WaCardImage,
  WaVariantMock,
} from "../components/CardPreview"
import {
  AnswerChatCard,
  answerChatModelOf,
  DigestCardPreview,
  DraftTilePreview,
  rendererOf,
} from "../renderers/CardRenderers"
import { DigestCardShell } from "@/features/digest/components/DigestCardShell"
import { useWAStatus } from "@/features/whatsapp/hooks/useWAStatus"
import { PulseStudioFrame } from "../components/PulseStudioFrame"
import { PulseDock, cardNumber, type CardWrite } from "../components/PulseDock"
import { CardEditPreview } from "../components/CardEditPreview"
import { usePulseStudio, readStoredPreview, writeStoredPreview, pushUndo, type CardPreviewState, type PulseStudio } from "../studio"
import {
  clearDraft,
  loadDraft,
  saveDraft,
  updateDraft,
  type DraftCard,
  type PulseDraft,
} from "../draft"
import {
  DAYS,
  formatDays,
  parseDays,
  useAddPulseCard,
  useSetCardSections,
  useReorderCards,
  useRenameCard,
  useReplacePulseCard,
  usePublishPulse,
  useCardTypes,
  useChannels,
  useCreatePulseWithCards,
  useDeletePulse,
  useLiveAvailable,
  usePulses,
  useRemovePulseCard,
  useRequestLive,
  useSetRecipients,
  useSetWaState,
  useTestSendPulse,
  useRefreshPulse,
  useTransferPulse,
  useUpdatePulse,
  useWaAdapt,
  useWaRedraw,
  useWorkspaceUsers,
  type PulseCardView,
  type PulseView,
  type WaCardVariant,
} from "../pulses-api"

/** "11:42" in IST from an ISO timestamp — the digest's own clock. */
function istClock(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  })
}

/**
 * The "Pulse Digest View · <stamp>" header, with the on-demand refresh
 * beside it once the pulse is saved. The stamp is the state line: the static
 * cadence label until a refresh runs, "Refreshing…" while one does, then the
 * time the server reports.
 */
function DigestPaneHeader({
  stamp,
  onRefresh,
  refreshing = false,
}: {
  stamp: string
  onRefresh?: () => void
  refreshing?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
        Pulse Digest View
      </span>
      <span className="flex items-center gap-2">
        <span className="font-mono text-[10px]" style={{ color: "var(--mut2)" }}>
          {refreshing ? "Refreshing…" : stamp}
        </span>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1 text-[10.5px] font-medium rounded-md px-1.5 py-0.5 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: "var(--acc)" }}
          >
            <RefreshCw size={11} className={refreshing ? "animate-spin" : undefined} />
            Refresh now
          </button>
        )}
      </span>
    </div>
  )
}

function cardKindLabel(c: { reportType?: string | null }): string {
  return c.reportType ? "report" : "chat answer"
}

/**
 * The digest-pane fallback for one card. Answer cards get the CHAT rendition
 * (standing rule, 29-Aug: digest = what the chat showed) — the WhatsApp-styled
 * AnswerCardPreview stays only in the WA phone mock, where it belongs.
 */
function digestPaneFallback(c: { title: string; reportType?: string | null; cardSpec?: unknown }) {
  if (c.reportType) return <CardPreviewImage reportType={c.reportType} title={c.title} />
  // A DRAFT registry chip — renderer + sources, no saved row yet. Builds its
  // model via meta/preview-model so the pane renders BEFORE Create pulse
  // (30-Aug: these showed "nothing to render" until the pulse existed).
  if (rendererOf(c.cardSpec)) {
    return (
      <DraftTilePreview
        cardSpec={c.cardSpec}
        fallback={<AnswerCardPreview title={c.title} cardSpec={c.cardSpec} />}
      />
    )
  }
  const chatModel = answerChatModelOf(c.cardSpec)
  if (chatModel) return <AnswerChatCard model={chatModel} />
  return <AnswerCardPreview title={c.title} cardSpec={c.cardSpec} />
}

// ── Right pane (§4E) ──────────────────────────────────────────────────────────
// Exactly one of three states, in priority order: compare (board-origin,
// while the WA layout is picked/being redrawn) > WhatsApp preview (ask-origin
// "Show the card", or board-origin once adapted and not comparing) > digest
// (default, always returned to when neither is under discussion).

/**
 * The × in a card's header (founder, 24-Nov: "a cross button on top right of
 * the existing card" — a refined card arrives as a NEW card, and the old one
 * was removable only from the small list above). Two steps: the first click
 * turns it into "Remove?", the second removes; leaving it resets.
 */
export function RemoveCardButton({ title, onRemove }: { title: string; onRemove: () => void }) {
  const [armed, setArmed] = React.useState(false)
  return (
    <button
      type="button"
      onClick={() => (armed ? onRemove() : setArmed(true))}
      onBlur={() => setArmed(false)}
      onMouseLeave={() => setArmed(false)}
      aria-label={armed ? `Confirm: remove ${title} from this pulse` : `Remove ${title} from this pulse`}
      title={armed ? "Click again to remove" : "Remove this card"}
      data-testid="digest-card-remove"
      className="self-center shrink-0 flex items-center justify-center gap-1 rounded-full border text-[11px] font-semibold"
      style={{
        height: 26,
        minWidth: 26,
        padding: armed ? "0 9px" : 0,
        borderColor: "rgba(255,255,255,.35)",
        background: armed ? "#fff" : "rgba(255,255,255,.1)",
        color: armed ? "var(--acc)" : "#fff",
      }}
    >
      <X className="w-3.5 h-3.5" />
      {armed && "Remove?"}
    </button>
  )
}

function RightPane({
  cards,
  pulseId,
  mode,
  digestStamp,
  recipientLabel,
  sendTime,
  changes,
  studio,
  preview,
  applied,
  onAskCard,
  onAskWa,
  waBadge,
  waChoice,
  onRefresh,
  refreshing,
  onRemoveCard,
}: {
  cards: { id?: string; title: string; reportType?: string | null; cardSpec?: unknown; subscriptionId?: string | null }[]
  /** Set once the pulse is saved — the model endpoint needs it to render React. */
  pulseId?: string | null
  mode: "digest" | "wa" | "compare"
  digestStamp: string
  recipientLabel: string
  sendTime: string
  /** "What Munim changed" — only rendered in compare mode. */
  changes?: string[]
  // Pulse Studio (2-Sep): the dock's context (rings), the proposal being
  // previewed ON a card (or as a ghost at the end), applied-edit badges, the
  // header glyphs that open the dock, and the WhatsApp lane's badge + choice.
  studio?: PulseStudio
  preview?: CardPreviewState | null
  applied?: Record<string, number>
  onAskCard?: (cardId: string) => void
  onAskWa?: (cardId: string) => void
  waBadge?: { text: string; tone: "preview" | "applied" | "saved" } | null
  waChoice?: { onUse: () => void; onKeep: () => void; busy: boolean } | null
  /** Re-run the digest refresh for this pulse. Absent on drafts (no digest yet). */
  onRefresh?: () => void
  refreshing?: boolean
  /** Remove a saved card from the pulse (header ×). Absent: no × is drawn. */
  onRemoveCard?: (cardId: string) => void
}) {
  // The previewed card is where the decision happens — bring it on screen
  // the moment a proposal previews (Abhishek, 2-Sep: the ghost landed
  // below the fold and the "approve it there" pointer pointed at nothing).
  const previewTarget = preview ? (preview.cardId ? `pulse-card-${preview.cardId}` : "pulse-card-ghost") : null
  React.useEffect(() => {
    if (!previewTarget || typeof document === "undefined") return
    // "start", not "center": the card is usually taller than the viewport,
    // and centring left the approval banner below the fold (live test,
    // 2-Sep). scroll-margin keeps the header clear of the top bar.
    const el = document.getElementById(previewTarget)
    if (el) el.style.scrollMarginTop = "16px"
    el?.scrollIntoView?.({ behavior: "smooth", block: "start" })
  }, [previewTarget])
  const ringCard = studio?.dockOpen && studio.context.kind === "card" ? studio.context.cardId : null
  const ringWa = studio?.dockOpen && studio.context.kind === "wa" ? studio.context.cardId : null
  const ghost = preview && preview.cardId === null ? preview : null
  const total = cards.length + (ghost ? 1 : 0)
  // The digest's own chrome (red first card, ink rest) — what you approve
  // here is the frame the digest actually draws. A card under edit renders
  // the PROPOSED spec with the amber badge; an approved one the green badge.
  const digestCards = (
    <>
      {cards.map((c, i) => {
        const editing = preview && c.id && preview.cardId === c.id ? preview : null
        const n = c.id ? applied?.[c.id] : undefined
        // Every digest card carries the glyph — a fixed template card opens
        // the dock with an honest limit instead of a missing button (§4).
        const askable = Boolean(onAskCard && c.id)
        return (
          <DigestCardShell
            key={c.id ?? i}
            id={c.id ? `pulse-card-${c.id}` : undefined}
            first={i === 0}
            title={c.title}
            meta={`${i + 1} of ${total}`}
            onAsk={askable ? () => onAskCard!(c.id!) : undefined}
            // The same rule as the card list's ×: a card still delivering to a
            // subscription can't be removed (the API refuses, 409).
            actions={
              onRemoveCard && c.id && !c.subscriptionId && !editing ? (
                <RemoveCardButton title={c.title} onRemove={() => onRemoveCard(c.id!)} />
              ) : undefined
            }
            ring={Boolean(c.id && ringCard === c.id)}
            tone={editing ? "preview" : n ? "applied" : null}
            badge={
              editing
                ? { text: "Preview · not in the digest", tone: "preview" }
                : n
                  ? {
                      text: (
                        <>
                          Updated · <span style={{ textTransform: "none" }}>v{n + 1}</span>
                        </>
                      ),
                      tone: "applied",
                    }
                  : null
            }
          >
            {editing ? (
              <CardEditPreview preview={editing} sendTime={sendTime} />
            ) : (
              <DigestCardPreview pulseId={pulseId} cardId={c.id} cardSpec={c.cardSpec} fallback={digestPaneFallback(c)} />
            )}
          </DigestCardShell>
        )
      })}
      {ghost && (
        <DigestCardShell
          key="ghost"
          id="pulse-card-ghost"
          first={cards.length === 0}
          title={ghost.title}
          meta={`${total} of ${total} · not in the digest yet`}
          tone="ghost"
          badge={{ text: "Preview", tone: "preview" }}
        >
          <CardEditPreview preview={ghost} sendTime={sendTime} />
        </DigestCardShell>
      )}
    </>
  )

  if (mode === "compare") {
    return (
      // min-w-0 throughout: RightPane is a CSS-grid child (min-width:auto by
      // default), and the digest tables inside declare a 520px min width —
      // without it they blow the column out instead of scrolling in place.
      //
      // Stacked, not side-by-side (Abhishek, 2026-08-29): the old 50/50 grid
      // gave each rendition a quarter of the page and the digest tables were
      // unreadable at that width. The digest keeps the full pane width on
      // top; the WhatsApp version sits below it, so comparing is a scroll,
      // not a squint.
      <div className="min-w-0 flex flex-col gap-4">
        <div className="min-w-0">
          <DigestPaneHeader stamp={digestStamp} onRefresh={onRefresh} refreshing={refreshing} />
          <div className="mt-2 rounded-[12px] border p-3.5 flex flex-col gap-2.5" style={{ borderColor: "var(--rule)", background: "var(--bg)" }}>
            {digestCards}
          </div>
        </div>
        <div className="min-w-0">
          <div id="pulse-wa-compare" className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--acc)" }}>
              For WhatsApp · what the group receives
            </span>
            {waBadge && (
              <span
                data-testid="wa-pane-badge"
                className="rounded-full px-2 py-[3px] text-[10px] font-semibold uppercase"
                style={{
                  letterSpacing: ".06em",
                  background: waBadge.tone === "preview" ? "#f2d9a4" : waBadge.tone === "applied" ? "#128c5e" : "#f2eee7",
                  color: waBadge.tone === "preview" ? "#3a2c07" : waBadge.tone === "applied" ? "#fff" : "#6d6862",
                }}
              >
                {waBadge.text}
              </span>
            )}
          </div>
          <div className="mt-2 rounded-[12px] p-3.5" style={{ background: WA.panel }}>
            <div className="flex flex-col gap-2">
              {cards.map((c, i) => {
                const variant = (c.cardSpec as { waVariant?: WaCardVariant } | null)?.waVariant
                return variant ? (
                  <div
                    key={i}
                    className="relative"
                    style={{ borderRadius: 10, boxShadow: c.id && ringWa === c.id ? "0 0 0 2px rgba(179,39,27,.35)" : undefined }}
                  >
                    <WaVariantMock spec={variant.spec} />
                    {onAskWa && c.id && (
                      <button
                        onClick={() => onAskWa(c.id!)}
                        aria-label={`Refine the WhatsApp version of ${c.title} with Munim`}
                        title="Refine the WhatsApp version with Munim"
                        data-testid="wa-card-ask"
                        className="absolute top-2 right-2 flex items-center justify-center rounded-full border"
                        style={{ width: 24, height: 24, borderColor: "rgba(255,255,255,.35)", background: "rgba(255,255,255,.12)", color: "#fff" }}
                      >
                        <MunimGlyph size={12} />
                      </button>
                    )}
                  </div>
                ) : (
                  <div key={i} className="text-[10.5px] p-2" style={{ color: WA.meta }}>Not adapted yet</div>
                )
              })}
            </div>
          </div>
        </div>
        <div
          className="mt-3 rounded-[10px] border p-2.5"
          style={{ borderColor: "var(--rule)", background: "var(--bg)" }}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
            What Munim changed
          </div>
          <ul className="mt-1.5 pl-4 text-[11.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
            {(changes ?? []).length === 0 ? (
              <li>Regrouped for a phone</li>
            ) : (
              changes!.map((c, i) => <li key={i}>{c}</li>)
            )}
          </ul>
          {waChoice && (
            <>
              <div className="mt-2.5 border-t pt-2.5 text-[12px]" style={{ borderColor: "var(--rule)", color: "var(--ink)" }}>
                Use this layout for the {sendTime} send? The digest keeps its own view.
              </div>
              <div className="mt-2 flex items-center gap-2 flex-wrap">
                <button
                  onClick={waChoice.onUse}
                  disabled={waChoice.busy}
                  data-testid="wa-use"
                  className="rounded-[9px] px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
                  style={{ background: "#128c5e", color: "#fff" }}
                >
                  Use for WhatsApp
                </button>
                <button
                  onClick={waChoice.onKeep}
                  disabled={waChoice.busy}
                  data-testid="wa-keep"
                  className="rounded-[9px] border px-2.5 py-1.5 text-[12px] disabled:opacity-50"
                  style={{ borderColor: "var(--rule2)", color: "var(--mut)", background: "var(--surface)" }}
                >
                  Keep digest view
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  // The digest rendition — the default pane, and the TOP half whenever the
  // WhatsApp preview is open: "Show the card" ADDS the phone view below, it
  // never replaces the digest (Abhishek, 30-Aug — same stacked rule the
  // compare pane already follows).
  const digestSection = (
    <div className="min-w-0">
      <DigestPaneHeader stamp={digestStamp} onRefresh={onRefresh} refreshing={refreshing} />
      <div
        className="mt-2.5 rounded-[12px] border p-3.5 flex flex-col gap-2.5"
        style={{ borderColor: "var(--rule)", background: "var(--bg)", minHeight: 320 }}
      >
        {cards.length === 0 && !ghost ? (
          <div className="text-[12px] py-6 text-center" style={{ color: "var(--mut2)" }}>
            No cards yet.
          </div>
        ) : (
          digestCards
        )}
      </div>
    </div>
  )

  if (mode === "wa") {
    return (
      <div className="min-w-0 flex flex-col gap-4">
        {digestSection}
        <div className="min-w-0">
        <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
          Preview · on WhatsApp
        </div>
        <div className="mt-2.5 rounded-[12px] p-3.5" style={{ background: WA.panel, minHeight: 320 }}>
          <div className="flex items-center gap-2.5 pb-3">
            <span
              className="flex items-center justify-center w-7 h-7 rounded-full"
              style={{ background: WA.bubble, color: WA.text }}
            >
              <MunimGlyph size={14} />
            </span>
            <span>
              <span className="block text-[12.5px] font-medium" style={{ color: WA.text }}>
                Munim Reports
              </span>
              <span className="block text-[10.5px]" style={{ color: WA.meta }}>
                {recipientLabel}
              </span>
            </span>
          </div>
          <div className="flex flex-col gap-2">
            {/* Saved cards show the REAL send PNG (wa-preview — the same
                render the dispatch uses); only unsaved drafts fall back to
                the mocks, which have no endpoint to ask yet. */}
            {cards.map((c, i) =>
              pulseId && c.id ? (
                <WaCardImage
                  key={i}
                  pulseId={pulseId}
                  cardId={c.id}
                  title={c.title}
                  // Re-fetch when the copy's presentation changes (section
                  // toggles) — the URL is otherwise identical and the browser
                  // would keep serving the cached PNG.
                  version={JSON.stringify((c.cardSpec as { presentation?: unknown } | null)?.presentation ?? 0)}
                />
              ) : c.reportType ? (
                <CardPreviewImage key={i} reportType={c.reportType} title={c.title} />
              ) : (
                <AnswerCardPreview key={i} title={c.title} cardSpec={c.cardSpec} />
              ),
            )}
          </div>
          <div className="text-[9.5px] mt-2 text-right" style={{ color: WA.meta }}>
            {sendTime}
          </div>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed" style={{ color: "var(--mut2)" }}>
          This is the same card WhatsApp will deliver — rendered live from current data.
        </p>
        </div>
      </div>
    )
  }

  return digestSection
}

// ── Draft view (phase 2) ──────────────────────────────────────────────────────

function DraftView({ draftKey }: { draftKey: string }) {
  const [, navigate] = useLocation()
  const { user } = useAuth()
  const [draftState, setDraftState] = React.useState<PulseDraft | null>(() => loadDraft(draftKey))
  const [showAllChips, setShowAllChips] = React.useState(false)
  const { data: cardTypes } = useCardTypes()
  const { data: liveCheck } = useLiveAvailable(draftState?.cards ?? [])
  const createPulse = useCreatePulseWithCards()

  // A draft can vanish (new tab, sessionStorage cleared) — same "creates
  // nothing" fallback as the old seed-confirm dialog had. Narrowed into a
  // separate non-nullable binding — TS control-flow narrowing on `draftState`
  // itself doesn't reach the closures declared below (functions reset flow
  // analysis), but a value with a genuinely non-nullable static type does.
  if (!draftState) {
    return (
      <div className="px-6 md:px-8 py-10 max-w-[640px] mx-auto w-full animate-rise">
        <h1 className="text-lg font-semibold">This draft is gone</h1>
        <p className="mt-2 text-sm" style={{ color: "var(--mut)" }}>
          Nothing was created. Start again from Ask Munim or a board.
        </p>
        <button
          onClick={() => navigate("/pulse")}
          className="mt-4 rounded-[10px] px-4 py-2 text-[13px] font-medium"
          style={{ background: "var(--acc)", color: "#fff" }}
        >
          Back to pulses
        </button>
      </div>
    )
  }
  const draft: PulseDraft = draftState

  function persist(next: PulseDraft) {
    setDraftState(next)
    updateDraft(draftKey, () => next)
  }

  function removeCard(index: number) {
    persist({ ...draft, cards: draft.cards.filter((_, i) => i !== index) })
  }

  function addSuggestedCard(t: { title: string; kind?: string; reportType?: string | null; cardSpec?: unknown }) {
    const renderer = (t.cardSpec as { renderer?: string } | null)?.renderer
    if (
      draft.cards.some(
        (c) =>
          (t.reportType && c.reportType === t.reportType) ||
          (renderer && (c.cardSpec as { renderer?: string } | null)?.renderer === renderer),
      )
    )
      return
    persist({
      ...draft,
      cards: [
        ...draft.cards,
        {
          title: t.title,
          kind: (t.kind === "tile" || t.kind === "answer" ? t.kind : t.reportType ? "report" : "tile") as
            | "report"
            | "answer"
            | "tile",
          reportType: t.reportType ?? undefined,
          cardSpec: t.cardSpec,
        },
      ],
    })
  }

  function pickRefresh(mode: "daily" | "live") {
    if (mode === "live" && !liveAvailable) return
    persist({ ...draft, refreshMode: mode })
  }

  function askMunimToAdjust() {
    if (draft.origin === "ask") {
      // Ask-origin drafts belong to the conversation that created them. The
      // Ask page keeps that tab's thread selected, so this resumes the same
      // chat instead of opening a second context conversation.
      navigate("/ask")
      return
    }
    // Re-save under the same key (no-op if unchanged) so the round trip
    // always resumes from the latest edits on this screen. The Studio dock
    // is NOT mounted on this browser-local path: it cannot see the draft's
    // cards, and a dock that is blind on someone's first pulse teaches them
    // it is unreliable (design, OPEN-QUESTIONS 2-Sep). Row 249 moves these
    // drafts server-side; the dock follows then.
    updateDraft(draftKey, () => draft)
    const label = draft.name || "your pulse"
    navigate(
      `/ask?ctx=pulse-draft&ref=${encodeURIComponent(draftKey)}&label=${encodeURIComponent(label)}&returnTo=${encodeURIComponent(`/pulse/new?draft=${draftKey}`)}`,
    )
  }

  function create() {
    if (!draft.name.trim()) {
      toast("Give this pulse a name before creating it.")
      return
    }
    createPulse.mutate(
      {
        name: draft.name.trim(),
        sourceKind: draft.sourceKind,
        sourceRef: draft.sourceRef,
        sourceLabel: draft.sourceLabel,
        originThreadId: draft.threadId ?? null,
        refreshMode: draft.refreshMode,
        presentation: draft.presentation,
        cards: draft.cards,
      },
      {
        onSuccess: (p) => {
          clearDraft(draftKey)
          const created = p as { id: string }
          // The toast is the one moment the reader wants to SEE the result —
          // hand them the digest directly instead of describing it.
          toast(`Created “${draft.name}” — it's in your digest.`, {
            // ?pulse= scrolls the digest to THIS pulse's group — it sits at
            // the page's end, and landing at the top reads as "not there".
            action: { label: "See it in the digest", onClick: () => navigate(`/digest?pulse=${created.id}`) },
          })
          navigate(`/pulse?open=${created.id}`)
        },
        onError: (error) =>
          toast(error instanceof Error ? error.message : "Couldn't create that pulse"),
      },
    )
  }

  const returnsToAsk = draft.origin === "ask"
  const returnToOrigin = () => navigate(returnsToAsk ? "/ask" : "/pulse")
  const backLabel = returnsToAsk ? "Back to Ask Munim" : "Back to Pulse Config"
  const askActionLabel =
    draft.origin === "config" ? "Ask Munim to create one" : "Ask Munim to adjust"
  const liveAvailable = Boolean(liveCheck?.liveAvailable)
  const sourceLine = `From ${
    draft.sourceLabel ??
    (draft.origin === "ask"
      ? "Ask Munim"
      : draft.origin === "config"
        ? "Pulse Config"
        : "a board")
  }${
    user?.email ? ` · by ${user.email}` : ""
  }`
  const availableChips = (cardTypes ?? []).filter(
    (t) =>
      !draft.cards.some(
        (c) =>
          (t.reportType && c.reportType === t.reportType) ||
          (t.renderer && (c.cardSpec as { renderer?: string } | null)?.renderer === t.renderer),
      ),
  )

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 px-6 md:px-8 py-7 pb-16 max-w-[1100px] mx-auto w-full animate-rise">
      <div>
        <button
          onClick={returnToOrigin}
          className="mb-3 inline-flex items-center gap-1.5 text-[12px] font-medium"
          style={{ color: "var(--mut)" }}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          {backLabel}
        </button>
        <div className="flex items-center gap-3 flex-wrap">
          <span
            className="inline-flex items-center text-[11px] font-semibold rounded-full px-2.5 py-1"
            style={{ color: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)" }}
          >
            Pulse
          </span>
          <div className="min-w-0">
            <input
              aria-label="Pulse name"
              value={draft.name}
              onChange={(e) => persist({ ...draft, name: e.target.value })}
              className="block w-full min-w-[220px] rounded-[6px] border px-1.5 py-0.5 text-[14px] font-semibold outline-none"
              style={{ borderColor: "var(--rule2)", background: "var(--bg)" }}
            />
            <div className="text-[11px]" style={{ color: "var(--mut2)" }}>{sourceLine}</div>
          </div>
        </div>

        <div className="mt-6 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-baseline gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
              Cards · delivered together
            </span>
            <span className="text-[10.5px] font-mono" style={{ color: "var(--mut2)" }}>
              {draft.cards.length} card{draft.cards.length === 1 ? "" : "s"}
            </span>
          </div>
          {returnsToAsk && (
            <button
              onClick={askMunimToAdjust}
              className="flex items-center gap-1.5 rounded-[9px] border px-3 py-1.5 text-[12px] whitespace-nowrap"
              style={{ borderColor: "var(--rule)", color: "var(--ink)" }}
            >
              {askActionLabel}
            </button>
          )}
        </div>
        <div className="mt-2.5 flex flex-col gap-1.5">
          {draft.cards.length === 0 && (
            <>
              <div className="text-[12.5px] py-3" style={{ color: "var(--mut2)" }}>
                No cards yet — add one below{returnsToAsk ? " or ask Munim to adjust this pulse" : ""}.
              </div>
              {!returnsToAsk && (
                <button
                  onClick={askMunimToAdjust}
                  className="self-start flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] whitespace-nowrap"
                  style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
                >
                  Ask Munim to build one
                </button>
              )}
            </>
          )}
          {draft.cards.map((c, i) => (
            <div
              key={i}
              className="flex items-center gap-2.5 rounded-[10px] border px-3 py-2"
              style={{ borderColor: "var(--rule)", background: "var(--bg)" }}
            >
              <span className="font-mono text-[11px]" style={{ color: "var(--mut2)" }}>
                {String(i + 1).padStart(2, "0")}
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-[13px]">{c.title}</span>
                <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>{cardKindLabel(c)}</span>
              </span>
              <button
                onClick={() => removeCard(i)}
                aria-label="Remove card"
                className="text-[13px]"
                style={{ color: "var(--mut2)" }}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {(showAllChips ? availableChips : availableChips.slice(0, 8)).map((t) => (
            <button
              key={t.renderer ?? t.reportType ?? t.title}
              onClick={() => addSuggestedCard(t)}
              className="flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] whitespace-nowrap"
              style={{ borderColor: "var(--rule)", color: "var(--mut)" }}
            >
              <Plus className="w-3 h-3" /> {t.title}
            </button>
          ))}
          {availableChips.length > 8 && (
            <button
              onClick={() => setShowAllChips(!showAllChips)}
              className="rounded-full border border-dashed px-2.5 py-1 text-[11.5px] whitespace-nowrap"
              style={{ borderColor: "var(--rule2)", color: "var(--mut2)" }}
            >
              {showAllChips ? "Show fewer" : `Show all ${availableChips.length} cards`}
            </button>
          )}
          {draft.cards.length > 0 && (
            <button
              onClick={askMunimToAdjust}
              className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] whitespace-nowrap"
              style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
            >
              Ask Munim to create a card
            </button>
          )}
        </div>

        <div className="mt-6 text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
          Refresh
        </div>
        <div className="mt-2 flex items-center gap-1.5 flex-wrap">
          <button
            onClick={() => pickRefresh("daily")}
            className="rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border"
            style={
              draft.refreshMode === "daily"
                ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                : { borderColor: "var(--rule)", color: "var(--mut)" }
            }
          >
            Daily
          </button>
          <button
            onClick={() => pickRefresh("live")}
            disabled={!liveAvailable}
            className="flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border disabled:cursor-not-allowed"
            style={
              !liveAvailable
                ? { borderColor: "var(--rule)", color: "var(--mut2)" }
                : draft.refreshMode === "live"
                  ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                  : { borderColor: "var(--rule)", color: "var(--mut)" }
            }
          >
            {!liveAvailable && <Lock className="w-2.5 h-2.5" />}
            Live
          </button>
          <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
            {draft.refreshMode === "live" ? "Latest number on every open." : "One refresh before 06:00."}
          </span>
        </div>
        {!liveAvailable && (
          <div className="mt-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>
            Live needs every card to be a report or a re-runnable answer — add one of those to unlock it.
          </div>
        )}

        <div className="mt-6 text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
          Where it goes
        </div>
        <div className="mt-2 rounded-[10px] border px-3 py-2.5" style={{ borderColor: "var(--rule)", background: "var(--bg)" }}>
          <div className="text-[12.5px] font-medium">Your Pulse Digest</div>
          <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: "var(--mut2)" }}>
            Every pulse lands in the digest. You own this one.
          </div>
        </div>

        <div className="mt-5 flex items-center gap-2.5 flex-wrap">
          <button
            onClick={create}
            disabled={createPulse.isPending}
            className="rounded-[10px] px-4 py-2 text-[12.5px] font-medium"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {createPulse.isPending ? "Creating…" : "Create pulse"}
          </button>
          <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
            Nothing sends on WhatsApp until you add it.
          </span>
        </div>
      </div>

      <RightPane
        cards={draft.cards}
        mode="digest"
        digestStamp={draft.refreshMode === "live" ? "live" : "not created yet"}
        recipientLabel="No group picked yet"
        sendTime="07:30"
      />
    </div>
  )
}

// ── Created view (phase 3, ask-origin only) ──────────────────────────────────

/** A card seeded from pulse-registry.ts — reconciled back from the registry
 *  on every boot, so in-place edits to it do not survive a restart. */
function isRegistryCard(cardSpec: unknown): boolean {
  if (!cardSpec || typeof cardSpec !== "object") return false
  const id = (cardSpec as { registryCardId?: unknown }).registryCardId
  return typeof id === "string" && id.length > 0
}

/**
 * Template renderers whose PNG honors presentation.hideSections, and the
 * sections each one lets a card copy hide (30-Aug: "remove the bar charts,
 * keep the rest" on Live · Network now). Grows renderer by renderer — a
 * renderer absent here simply shows no toggles.
 */
const TEMPLATE_SECTIONS: Record<string, { id: string; label: string }[]> = {
  "live:network-now": [
    { id: "hourly", label: "Hourly bars" },
    { id: "notes", label: "Definitions" },
    { id: "alert", label: "Hand-off strip" },
  ],
}

function hiddenSectionsOf(cardSpec: unknown): string[] {
  const p = (cardSpec as { presentation?: { hideSections?: unknown } } | null)?.presentation
  return Array.isArray(p?.hideSections) ? p.hideSections.filter((s): s is string => typeof s === "string") : []
}

function CreatedView({ pulseId }: { pulseId: string }) {
  const [, navigate] = useLocation()
  const { user } = useAuth()
  const { data: pulses, isLoading } = usePulses()
  const foundPulse = pulses?.find((p) => p.id === pulseId)

  const updatePulse = useUpdatePulse()
  const deletePulse = useDeletePulse()
  const transferPulse = useTransferPulse()
  const { data: workspaceUsers } = useWorkspaceUsers()
  const setRecipients = useSetRecipients()
  const testSend = useTestSendPulse()
  const { data: channels } = useChannels()
  // Checked so the test-send button can say "WhatsApp isn't connected" up
  // front instead of only surfacing that after a click fails. Shares the
  // 'wa-status' cache key with the Channels page / ConnectionStatusPill.
  const { status: waStatus } = useWAStatus()
  const waConnected = waStatus?.status === "connected"
  const { data: cardTypes } = useCardTypes()
  const addCard = useAddPulseCard()
  const removeCard = useRemovePulseCard()
  const setCardSections = useSetCardSections()
  const publishPulse = usePublishPulse()
  const reorderCardsMut = useReorderCards()
  const renameCard = useRenameCard()
  const [dragCardId, setDragCardId] = React.useState<string | null>(null)
  // Drag arms from the GRIP only (Abhishek, 2-Sep: a row that is draggable
  // everywhere cannot have its title selected — Chrome starts a drag instead).
  const [dragArmed, setDragArmed] = React.useState<string | null>(null)
  const [cardTitleDraft, setCardTitleDraft] = React.useState<{ cardId: string; value: string } | null>(null)
  const waAdapt = useWaAdapt()
  const waRedraw = useWaRedraw()
  const setWaState = useSetWaState()
  const requestLive = useRequestLive()
  const replaceCard = useReplacePulseCard()
  // Pulse Studio: the dock, its context, the collapse rail and the on-card
  // preview state — the pulse page's half of the board DockFrame.
  const studio = usePulseStudio(pulseId)
  // WhatsApp lane: none → proposed (variant on screen, badge amber, choice
  // row) → current (waLayout flips) | declined (variant kept, not in use).
  const [waLane, setWaLane] = React.useState<"none" | "proposed" | "declined">("none")
  // The Layout radio's optimistic target while a wa-state PUT is out — see
  // switchWaLayout below. seq lets a newer click supersede an older one.
  const [waSwitch, setWaSwitch] = React.useState<{ to: "digest" | "wa"; seq: number } | null>(null)
  const waSwitchSeq = React.useRef(0)
  // The WhatsApp compare pane sits BELOW the digest view — bring it on screen
  // the moment a conversion previews, the same way a previewed card is
  // (Abhishek, 3-Sep: "Done — it's below the digest view" pointed off screen).
  React.useEffect(() => {
    if (waLane !== "proposed" || typeof document === "undefined") return
    const t = window.setTimeout(() => {
      const el = document.getElementById("pulse-wa-compare")
      if (el) el.style.scrollMarginTop = "16px"
      el?.scrollIntoView?.({ behavior: "smooth", block: "start" })
    }, 50)
    return () => window.clearTimeout(t)
  }, [waLane])
  // A proposal left previewing (refresh, navigated away) comes back on the
  // card it belongs to, with its Approve / Discard, until it is decided.
  const restoredRef = React.useRef(false)
  React.useEffect(() => {
    if (restoredRef.current || !foundPulse) return
    restoredRef.current = true
    const stored = readStoredPreview(pulseId)
    if (!stored) return
    if (stored.cardId && !foundPulse.cards.some((c) => c.id === stored.cardId)) {
      writeStoredPreview(pulseId, null)
      return
    }
    const clear = () => {
      writeStoredPreview(pulseId, null)
      studio.setPreview(null)
    }
    studio.setPreview({
      cardId: stored.cardId,
      title: stored.title,
      kind: stored.write.reportType ? "report" : "answer",
      reportType: stored.write.reportType ?? null,
      cardSpec: stored.write.cardSpec,
      currentAnswer: stored.currentAnswer,
      busy: false,
      onApprove: () => {
        studio.setPreview((p) => (p ? { ...p, busy: true } : p))
        const w = stored.write
        // The card as it is now — the undo snapshot, same as the dock's
        // approve records (live test, 3-Sep: this path recorded nothing, so
        // "undo that" right after it had nothing to undo).
        const replaced = stored.cardId ? foundPulse.cards.find((c) => c.id === stored.cardId) : undefined
        const run = stored.cardId
          ? replaceCard
              .mutateAsync({ id: pulseId, cardId: stored.cardId, title: w.title, kind: w.kind, reportType: w.reportType, cardSpec: w.cardSpec })
              .then(() => {
                if (replaced)
                  pushUndo(pulseId, {
                    cardId: replaced.id,
                    title: replaced.title,
                    card: { title: replaced.title, kind: replaced.kind, reportType: replaced.reportType, cardSpec: replaced.cardSpec },
                    at: new Date().toISOString(),
                  })
                studio.markApplied(stored.cardId!)
              })
          : addCard.mutateAsync({ id: pulseId, title: w.title, kind: w.kind, reportType: w.reportType ?? undefined, cardSpec: w.cardSpec }).then(() => undefined)
        run
          .then(() => {
            clear()
            toast(stored.cardId ? `Updated “${stored.title}” — say “undo that” in the dock to put the previous card back` : `Added “${stored.title}”`)
          })
          .catch((e) => {
            studio.setPreview((p) => (p ? { ...p, busy: false } : p))
            toast(e instanceof Error ? e.message : "Couldn't apply that change")
          })
      },
      onDiscard: clear,
    })
    // once per pulse load — the handlers close over stable mutation hooks
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foundPulse])
  const refreshPulse = useRefreshPulse()
  // The time the server reported for the last on-demand refresh — replaces
  // the static cadence stamp on the digest pane once one has run.
  const [refreshedAt, setRefreshedAt] = React.useState<string | null>(null)

  const [nameDraft, setNameDraft] = React.useState<string | null>(null)
  const [transferOpen, setTransferOpen] = React.useState(false)
  const [transferTo, setTransferTo] = React.useState("")
  const [waOpen, setWaOpen] = React.useState(false)
  const [groupQuery, setGroupQuery] = React.useState("")
  const [waSeen, setWaSeen] = React.useState(false)
  const [showAllChips, setShowAllChips] = React.useState(false)
  const [testSent, setTestSent] = React.useState(false)
  const [deleteOpen, setDeleteOpen] = React.useState(false)
  // The WhatsApp lane has no controls of its own any more (Abhishek, 3-Sep):
  // convert, update after a card is added, redraw one card — all of it is
  // said in the dock and approved in the compare pane. The old tweak box,
  // reference screenshot and undo stack went with the accordion UI.

  if (isLoading) return null
  if (!foundPulse) {
    return (
      <div className="px-6 md:px-8 py-10 max-w-[640px] mx-auto w-full animate-rise">
        <h1 className="text-lg font-semibold">Pulse not found</h1>
        <button
          onClick={() => navigate("/pulse")}
          className="mt-4 rounded-[10px] px-4 py-2 text-[13px] font-medium"
          style={{ background: "var(--acc)", color: "#fff" }}
        >
          Back to pulses
        </button>
      </div>
    )
  }
  // Narrowed into a genuinely non-nullable binding — see DraftView's comment
  // on the same pattern above; nested closures don't inherit control-flow
  // narrowing from the `if (!foundPulse)` check.
  const pulse: PulseView = foundPulse
  // What the page SHOWS for the WhatsApp layout: the click's target while a
  // switch is out, the server value otherwise (Abhishek, 3-Sep: "Pulse Digest
  // View" took 10–20s to take with nothing on screen saying anything was
  // happening — the radio drew from the server value and waited on the PUT
  // plus a full pulse-list refetch). Every read below goes through this.
  const waLayout = waSwitch?.to ?? pulse.waLayout

  function patch(body: Record<string, unknown>, failure: string) {
    updatePulse.mutate({ id: pulse.id, ...body }, { onError: () => toast(failure) })
  }

  const chosen = new Set(pulse.recipients.map((r) => r.channelId))
  function toggleRecipient(channelId: string) {
    const next = new Set(chosen)
    if (next.has(channelId)) next.delete(channelId)
    else next.add(channelId)
    setRecipients.mutate(
      { id: pulse.id, channelIds: [...next] },
      { onError: () => toast("Couldn't update recipients") },
    )
  }

  // Registry cards (reportType null, renderer key on the spec) are sendable
  // as-is — the scheduler renders them via renderPulseCard. Same three-way
  // predicate as the server's test-send gate.
  const hasRenderableCard = pulse.cards.some(
    (c: PulseCardView) => c.reportType || c.kind === "answer" || rendererOf(c.cardSpec) != null,
  )
  const canTest = pulse.deliveryEditable && pulse.recipients.length > 0 && hasRenderableCard
  // A separate reason from canTest's three (deliverable/recipients/card) —
  // this one is "the sender itself is down," known only once /whatsapp/status
  // has answered. Undefined status (still loading) doesn't block the button.
  const waBlockedTest = canTest && waStatus != null && !waConnected
  const selectedDays = parseDays(pulse.days)
  const isCustomSchedule = pulse.cadence === "weekly"

  // WA readiness (rule 12): ask-origin pulses are already phone-ready, no
  // second pass. Everything else (board/tile — phase 4) needs the layout
  // selector below.
  const waReady = pulse.sourceKind === "answer"

  // Same ownership check used for the Transfer button above — PATCH is
  // owner/admin-gated server-side (canEditPulse), so a non-owner flipping
  // refreshMode directly would just 403. They ask instead (request-live).
  const isOwner = user?.email === pulse.createdBy
  function pickRefreshMode(mode: "daily" | "live" | "off") {
    if (mode === "live" && !pulse.liveAvailable) return
    patch({ refreshMode: mode }, "Couldn't change the refresh mode")
  }

  const hasAnyVariant = pulse.cards.some((c) => (c.cardSpec as { waVariant?: WaCardVariant } | null)?.waVariant);

  // Every wa-state PUT on this page goes through here: the radio, badges
  // and pane flip on the click, "Switching…" shows on the target option
  // while the PUT is out, and a failure rolls back with a toast. The hook
  // patches the pulse cache from the PUT's response, so nothing waits on
  // the full pulse-list refetch any more.
  function switchWaLayout(to: "digest" | "wa", cb?: { onSuccess?: () => void; onError?: () => void }) {
    const seq = ++waSwitchSeq.current
    setWaSwitch({ to, seq })
    setWaState.mutate(
      { id: pulse.id, waLayout: to },
      {
        onSuccess: () => cb?.onSuccess?.(),
        onError: () => {
          toast("Couldn't switch layout")
          cb?.onError?.()
        },
        onSettled: () => setWaSwitch((cur) => (cur && cur.seq === seq ? null : cur)),
      },
    )
  }
  function pickDigestLayout() {
    if (waLayout !== "wa") return
    switchWaLayout("digest")
  }
  // Decisions 4/8: the Layout option opens the dock and Munim converts in
  // the chat; the compare pane shows the result and "Use for WhatsApp" is
  // the approve. Nothing flips waLayout until then.
  function pickWaLayout() {
    if (waLayout === "wa") return
    // Munim is already adapting or redrawing: show the chat where that is
    // happening rather than queue a second convert behind it.
    if (waAdapt.isPending || waRedraw.isPending) {
      studio.open({ kind: "pulse" })
      return
    }
    studio.open({ kind: "pulse" }, { send: "Convert this pulse for WhatsApp" })
  }
  async function convertForWhatsApp(description: string): Promise<string> {
    // wa-adapt keeps every card's accepted edits and adapts the cards that
    // have no phone variant yet — so this is also "update the layout" after
    // a card was added (the accordion button that used to do it is gone).
    const missing = pulse.cards.filter((c) => !(c.cardSpec as { waVariant?: WaCardVariant } | null)?.waVariant).length
    if (!hasAnyVariant || missing > 0) await waAdapt.mutateAsync(pulse.id)
    if (description) await waRedraw.mutateAsync({ id: pulse.id, instruction: description })
    if (waLayout === "wa" && !description) {
      setWaOpen(true)
      return missing > 0
        ? `Updated the WhatsApp layout — ${missing} card${missing === 1 ? "" : "s"} adapted for the phone; it's in the “For WhatsApp” pane below the digest and sends at ${pulse.sendTime}.`
        : `The WhatsApp layout already covers every card — nothing to update. It's in the “For WhatsApp” pane below the digest.`
    }
    setWaLane("proposed")
    setWaOpen(true)
    return `Done — it's below the digest view, exactly what the group would receive at ${pulse.sendTime}, with what I changed listed under it. Choose “Use for WhatsApp” there and the send switches to it; the digest keeps its wide view either way.`
  }
  async function redrawWaCard(cardId: string, instruction: string): Promise<string> {
    const idx = pulse.cards.findIndex((c) => c.id === cardId)
    await waRedraw.mutateAsync({ id: pulse.id, cardId, instruction })
    if (waLayout !== "wa") setWaLane("proposed")
    setWaOpen(true)
    // One line per redraw (design 2-Sep): what changed, then where it is.
    return `Redrew ${idx >= 0 ? cardNumber(idx).toLowerCase() : "the card"} · ${instruction}. It's in the “For WhatsApp” pane below the digest${
      waLayout === "wa" ? ` and sends at ${pulse.sendTime}` : ", not sending until you choose it there"
    }.`
  }
  function adoptWaLayout() {
    // The choice row goes and the badge reads "Sends at …" on the click; a
    // failed PUT brings the row back (the send is still on the digest).
    setWaLane("none")
    switchWaLayout("wa", {
      onSuccess: () => {
        // The prototype's applied line carries "Send a test" — wired to
        // the same test send as the accordion; it sends the layout that
        // is now current (design, OPEN-QUESTIONS §8).
        studio.handleRef.current?.postNote(`WhatsApp now sends the phone layout at ${pulse.sendTime}.`, {
          tone: "info",
          actions: canTest
            ? [
                {
                  label: "Send a test",
                  onClick: () =>
                    testSend.mutate(pulse.id, {
                      onSuccess: () => {
                        setTestSent(true)
                        studio.handleRef.current?.postNote(`Test sent to ${recipientLabel}.`, { tone: "info" })
                      },
                      onError: () => toast("Couldn't send the test"),
                    }),
                },
              ]
            : undefined,
        })
      },
      onError: () => setWaLane("proposed"),
    })
  }
  // Ask-origin pulses are already phone-fit (rule 12): the chip shows the
  // card WhatsApp will deliver instead of converting anything.
  async function showWhatsAppCard(): Promise<string> {
    setWaOpen(true)
    setWaSeen(true)
    return "Here's the card WhatsApp will deliver — below the digest view, rendered live from current data."
  }
  function keepDigestView() {
    setWaLane("declined")
  }
  function notifyCardAdded() {
    if (waLayout !== "wa") return
    studio.handleRef.current?.postNote(
      "1 card added since the phone layout was made — the WhatsApp view doesn't include it yet. Say “Update the WhatsApp layout” here and I'll adapt it.",
      { tone: "warn" },
    )
  }
  const totalEdits = pulse.cards.reduce(
    (n, c) => n + ((c.cardSpec as { waVariant?: WaCardVariant } | null)?.waVariant?.edits.length ?? 0),
    0,
  )
  const allChanges = pulse.cards.flatMap((c) => (c.cardSpec as { waVariant?: WaCardVariant } | null)?.waVariant?.changes ?? [])

  const compareVisible = !waReady && waOpen && (waLayout === "wa" || waLane === "proposed")
  const waPreviewVisible = waReady && waOpen && waSeen
  const rightMode: "digest" | "wa" | "compare" = compareVisible ? "compare" : waPreviewVisible ? "wa" : "digest"
  const recipientLabel = pulse.recipients.length
    ? pulse.recipients.map((r) => r.displayName).join(", ")
    : "No group picked yet"
  const switchingChip = (
    <span data-testid="wa-layout-switching" className="text-[10px] whitespace-nowrap" style={{ color: "var(--mut2)" }}>
      Switching…
    </span>
  )
  const waBadge =
    waLane === "proposed"
      ? { text: "Preview · not sending yet", tone: "preview" as const }
      : waLayout === "wa"
        ? { text: `Sends at ${pulse.sendTime}`, tone: "applied" as const }
        : hasAnyVariant
          ? { text: "Saved · not in use", tone: "saved" as const }
          : null
  // Fixed cards: registry/template cards reseed on boot and subscription-
  // wired cards cannot be replaced (the API 409s) — the dock offers a
  // rebuild as an answer card instead of an in-place edit.
  const dockCards = pulse.cards.map((c) => ({
    id: c.id,
    title: c.title,
    kind: c.kind,
    reportType: c.reportType,
    cardSpec: c.cardSpec,
    fixed: Boolean(c.subscriptionId) || isRegistryCard(c.cardSpec),
  }))
  const suggestedCard = (cardTypes ?? []).find(
    (t) =>
      !pulse.cards.some(
        (c) => (t.reportType && c.reportType === t.reportType) || (t.renderer && rendererOf(c.cardSpec) === t.renderer),
      ),
  )?.title
  // An approved Ask proposal carries its answer's askId — the server marks it
  // accepted (ask_llm_run.proposal_accepted).
  const replaceCardWrite = (cardId: string, card: CardWrite) =>
    replaceCard
      .mutateAsync({ id: pulse.id, cardId, title: card.title, kind: card.kind, reportType: card.reportType, cardSpec: card.cardSpec, ...(card.askId ? { askId: card.askId } : {}) })
      .then(() => undefined)
  const addCardWrite = (card: CardWrite) =>
    addCard
      .mutateAsync({ id: pulse.id, title: card.title, kind: card.kind, reportType: card.reportType ?? undefined, cardSpec: card.cardSpec, ...(card.askId ? { askId: card.askId } : {}) })
      .then(() => undefined)

  const configColumn = (
      <div>
        <div className="mb-3 flex flex-col items-start gap-1">
          {/* TWO destinations, TWO rows (Abhishek, 30-Aug: side by side the
              arrow and the Pulse-Config text read as ONE control, and the
              arrow — which goes wherever you came from, often the digest —
              looked like it led to Pulse Config). Row one: the generic back,
              arrow + its own label. Row two: a plain underlined link naming
              its destination, no arrow, so it reads as a link and nothing
              else. */}
          <button
            onClick={() => window.history.back()}
            aria-label="Back to the previous screen"
            className="inline-flex items-center gap-1.5 text-[12px] font-medium"
            style={{ color: "var(--mut)" }}
          >
            <span
              className="inline-flex items-center justify-center rounded-md border p-1.5"
              style={{ borderColor: "var(--rule2)" }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </span>
            Previous page
          </button>
          <button
            onClick={() => navigate("/pulse")}
            className="text-[12px] underline decoration-dotted underline-offset-4"
            style={{ color: "var(--mut)" }}
          >
            Pulse Config
          </button>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <span
            className="inline-flex items-center text-[11px] font-semibold rounded-full px-2.5 py-1"
            style={{ color: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)" }}
          >
            Pulse
          </span>
          {pulse.status === "draft" && (
            <span
              className="inline-flex items-center text-[11px] font-semibold rounded-full px-2.5 py-1"
              style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 10%, transparent)" }}
            >
              Draft
            </span>
          )}
          <span className="min-w-0">
            {nameDraft === null ? (
              <button
                onClick={() => setNameDraft(pulse.name)}
                title="Rename this pulse"
                className="block text-[14px] font-semibold truncate text-left hover:underline decoration-dotted underline-offset-4"
              >
                {pulse.name}
              </button>
            ) : (
              <input
                autoFocus
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => {
                  const next = nameDraft.trim()
                  if (next && next !== pulse.name) patch({ name: next }, "Couldn't rename the pulse")
                  setNameDraft(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur()
                  if (e.key === "Escape") setNameDraft(null)
                }}
                className="block text-[14px] font-semibold px-1.5 py-0.5 rounded-[6px] border outline-none min-w-[220px]"
                style={{ borderColor: "var(--rule2)", background: "var(--bg)" }}
              />
            )}
            <span className="block text-[11px]" style={{ color: "var(--mut2)" }}>
              {pulse.sourceLabel}
              {pulse.createdBy ? ` · by ${pulse.createdBy}` : ""}
            </span>
          </span>
          {/* Ownership icons only (30-Aug: "Ask Munim for a follow-up" moved
              to the digest's pulse menu, where the numbers raise the
              question; per-card refine glyphs cover targeted edits here).
              Ghost icons: muted at rest, tooltip on hover, the bin warms to
              red before its confirm dialog. */}
          <span className="ml-auto flex items-center gap-1.5 shrink-0">
            {user?.email === pulse.createdBy && (
              <button
                onClick={() => setTransferOpen(!transferOpen)}
                aria-label="Transfer ownership"
                title="Transfer ownership"
                className="flex items-center justify-center rounded-md transition-colors"
                style={{ width: 32, height: 32, color: "var(--mut2)" }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--hov)"
                  e.currentTarget.style.color = "var(--mut)"
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent"
                  e.currentTarget.style.color = "var(--mut2)"
                }}
              >
                <UserShareIcon className="w-4 h-4" />
              </button>
            )}
            <button
              onClick={() => setDeleteOpen(true)}
              disabled={deletePulse.isPending}
              aria-label="Delete pulse"
              title="Delete pulse"
              className="flex items-center justify-center rounded-md transition-colors disabled:opacity-50"
              style={{ width: 32, height: 32, color: "var(--mut2)" }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--hov)"
                e.currentTarget.style.color = "var(--neg)"
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent"
                e.currentTarget.style.color = "var(--mut2)"
              }}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </span>
        </div>

        {transferOpen && (
          <div
            className="mt-2 flex items-center gap-2 rounded-[10px] border px-3 py-2.5 flex-wrap"
            style={{ borderColor: "var(--rule)", background: "var(--bg)" }}
          >
            <span className="text-[12px]" style={{ color: "var(--mut)" }}>Transfer ownership to</span>
            <select
              value={transferTo}
              onChange={(e) => setTransferTo(e.target.value)}
              className="rounded-[8px] border px-2 py-1.5 text-[12px] outline-none"
              style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
            >
              <option value="">Choose a person…</option>
              {(workspaceUsers ?? [])
                .filter((u) => u.email !== pulse.createdBy)
                .map((u) => (
                  <option key={u.id} value={u.id}>{u.email}</option>
                ))}
            </select>
            <button
              onClick={() => {
                if (!transferTo) return
                transferPulse.mutate(
                  { id: pulse.id, toUserId: transferTo },
                  {
                    onSuccess: () => {
                      toast("Ownership transferred")
                      setTransferOpen(false)
                      setTransferTo("")
                    },
                    onError: () => toast("Couldn't transfer ownership"),
                  },
                )
              }}
              disabled={!transferTo || transferPulse.isPending}
              className="rounded-[8px] px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
              style={{ background: "var(--acc)", color: "#fff" }}
            >
              {transferPulse.isPending ? "Transferring…" : "Transfer"}
            </button>
            <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
              You'll stay subscribed — unsubscribe afterwards if you want off it entirely.
            </span>
          </div>
        )}

        {/* Cards stay editable after creation too (rule 13) — the confirm
            step's card list didn't disappear, it moved up here. */}
        <div className="mt-6 flex items-baseline gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
            Cards · delivered together
          </span>
          <span className="text-[10.5px] font-mono" style={{ color: "var(--mut2)" }}>
            {pulse.cards.length} card{pulse.cards.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="mt-2.5 flex flex-col gap-1.5">
          {pulse.cards.length === 0 && (
            <div className="text-[12.5px] py-3" style={{ color: "var(--mut2)" }}>
              No cards yet — add one below or ask Munim to build one.
            </div>
          )}
          {pulse.cards.map((c: PulseCardView, i: number) => (
            <div
              key={c.id}
              // Native HTML5 drag — reorder by grabbing the grip. The drop
              // persists the WHOLE sequence (digest, WhatsApp and this list
              // all read pulse_card.order, so one write moves every surface).
              draggable={pulse.cards.length > 1 && dragArmed === c.id}
              onMouseUp={() => setDragArmed(null)}
              onDragStart={(e) => {
                setDragCardId(c.id)
                e.dataTransfer.effectAllowed = "move"
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                const from = dragCardId
                setDragCardId(null)
                if (!from || from === c.id) return
                const ids = pulse.cards.map((x: PulseCardView) => x.id)
                const next = ids.filter((x: string) => x !== from)
                next.splice(next.indexOf(c.id) + (ids.indexOf(from) < ids.indexOf(c.id) ? 1 : 0), 0, from)
                reorderCardsMut.mutate(
                  { id: pulse.id, cardIds: next },
                  { onError: (err) => toast(err instanceof Error ? err.message : "Couldn't reorder the cards") },
                )
              }}
              onDragEnd={() => {
                setDragCardId(null)
                setDragArmed(null)
              }}
              className="flex items-center gap-2.5 rounded-[10px] border px-3 py-2"
              style={{
                borderColor: dragCardId === c.id || (studio.dockOpen && studio.contextCardId === c.id) ? "var(--acc)" : "var(--rule)",
                background: "var(--bg)",
                opacity: dragCardId === c.id ? 0.6 : 1,
                boxShadow: studio.dockOpen && studio.contextCardId === c.id ? "0 0 0 2px rgba(179,39,27,.35)" : undefined,
              }}
            >
              {pulse.cards.length > 1 && (
                <GripVertical
                  className="w-3.5 h-3.5 shrink-0 cursor-grab"
                  style={{ color: "var(--mut2)" }}
                  aria-label="Drag to reorder"
                  onMouseDown={() => setDragArmed(c.id)}
                />
              )}
              <span className="font-mono text-[11px]" style={{ color: "var(--mut2)" }}>
                {String(i + 1).padStart(2, "0")}
              </span>
              <span className="flex-1 min-w-0">
                {/* Click the title to rename this copy — same affordance as
                    the pulse name above. Seeded built-ins stay read-only
                    (the server 409s; the reseed would wipe the name). */}
                {cardTitleDraft?.cardId === c.id ? (
                  <input
                    autoFocus
                    value={cardTitleDraft.value}
                    onChange={(e) => setCardTitleDraft({ cardId: c.id, value: e.target.value })}
                    onBlur={() => {
                      const next = cardTitleDraft.value.trim()
                      if (next && next !== c.title) {
                        renameCard.mutate(
                          { id: pulse.id, cardId: c.id, title: next },
                          { onError: (err) => toast(err instanceof Error ? err.message : "Couldn't rename the card") },
                        )
                      }
                      setCardTitleDraft(null)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur()
                      if (e.key === "Escape") setCardTitleDraft(null)
                    }}
                    className="block w-full text-[13px] px-1 py-0.5 rounded-[6px] border outline-none"
                    style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
                  />
                ) : isRegistryCard(c.cardSpec) ? (
                  <span className="block text-[13px] truncate">{c.title}</span>
                ) : (
                  <button
                    onClick={() => setCardTitleDraft({ cardId: c.id, value: c.title })}
                    title="Rename this card"
                    className="block max-w-full text-[13px] truncate text-left hover:underline decoration-dotted underline-offset-4"
                  >
                    {c.title}
                  </button>
                )}
                <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                  {c.kind === "answer" ? answerCardSummary(c.cardSpec) : c.kind}
                </span>
                {/* Section toggles — only on template cards whose renderer
                    honors hideSections, and only on THIS pulse's own copy
                    (seeded built-ins reseed on boot; the server 409s them). */}
                {(() => {
                  const renderer = rendererOf(c.cardSpec)
                  const sections = renderer ? TEMPLATE_SECTIONS[renderer] : undefined
                  if (!sections || isRegistryCard(c.cardSpec)) return null
                  const hidden = hiddenSectionsOf(c.cardSpec)
                  return (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {sections.map((s) => {
                        const isHidden = hidden.includes(s.id)
                        return (
                          <button
                            key={s.id}
                            onClick={() =>
                              setCardSections.mutate(
                                {
                                  id: pulse.id,
                                  cardId: c.id,
                                  hideSections: isHidden ? hidden.filter((h) => h !== s.id) : [...hidden, s.id],
                                },
                                { onError: (err) => toast(err instanceof Error ? err.message : "Couldn't change that section") },
                              )
                            }
                            disabled={setCardSections.isPending}
                            title={isHidden ? `Show ${s.label} again` : `Hide ${s.label} on this card`}
                            className="inline-flex items-center gap-1 rounded-full border px-1.5 py-[2px] text-[10px]"
                            style={
                              isHidden
                                ? { borderColor: "var(--rule2)", color: "var(--mut2)", textDecoration: "line-through" }
                                : { borderColor: "var(--rule)", color: "var(--mut)" }
                            }
                          >
                            {isHidden ? <EyeOff className="w-2.5 h-2.5" /> : <Eye className="w-2.5 h-2.5" />}
                            {s.label}
                          </button>
                        )
                      })}
                    </span>
                  )
                })()}
              </span>
              {/* Subscription-backed (migrated) cards are wired to live
                  delivery — removing one would orphan a still-delivering
                  subscription, so the API refuses (409). Same rule as the
                  old composer. */}
              {/* Every card carries the glyph (founder, 24-Nov-2026: "only
                  new cards have it"). A built-in card used to be left out
                  because the registry reseeds it on boot; a Munim edit to one
                  now REPLACES it (swap + retire), so the work sticks. */}
              {/* Icon, not a labelled pill (30-Aug: "a little too verbose") —
                  the Munim glyph in the accent colour IS the label, the same
                  mark as everywhere Munim speaks. Tooltip carries the words. */}
              {!c.subscriptionId && (
                <button
                  onClick={() => studio.open({ kind: "card", cardId: c.id })}
                  title="Refine with Munim"
                  aria-label={`Refine ${c.title} with Munim`}
                  className="shrink-0 grid h-7 w-7 place-items-center rounded-full border cursor-pointer"
                  style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
                >
                  <MunimGlyph size={13} />
                </button>
              )}
              {c.subscriptionId ? (
                <span className="text-[10px]" style={{ color: "var(--mut2)" }}>live</span>
              ) : (
                <button
                  onClick={() =>
                    removeCard.mutate(
                      { id: pulse.id, cardId: c.id },
                      { onError: () => toast("Couldn't remove that card") },
                    )
                  }
                  aria-label={`Remove ${c.title}`}
                  style={{ color: "var(--mut2)" }}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {/* Ask Munim FIRST (Abhishek, 2-Sep): a new card is usually built in
              the dock, the registry chips are the ready-made fallbacks. Opens
              the dock in whole-pulse context with the composer pre-filled. */}
          <button
            onClick={() => studio.open({ kind: "pulse" }, { seed: "Add a card that " })}
            className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] whitespace-nowrap"
            style={{ borderColor: "var(--acc)", color: "var(--acc)" }}
          >
            <MunimGlyph size={12} />
            Ask Munim to create a new card
          </button>
          {/* LIVE registry cards (30-Aug) — the same tiles the catalogue
              pulses render today, not the stale R-type name list. A chip
              already on this pulse (same renderer/reportType) is hidden.
              First 8 shown; the rest fold behind "show all" — the whole
              catalogue is addable, not just the suggestions (30-Aug). */}
          {(() => {
            const chips = (cardTypes ?? []).filter(
              (t) =>
                !pulse.cards.some(
                  (c) =>
                    (t.reportType && c.reportType === t.reportType) ||
                    (t.renderer && rendererOf(c.cardSpec) === t.renderer),
                ),
            )
            const shown = showAllChips ? chips : chips.slice(0, 8)
            return (
              <>
                {shown.map((t) => (
                  <button
                    key={t.renderer ?? t.reportType ?? t.title}
                    onClick={() =>
                      addCard.mutate(
                        {
                          id: pulse.id,
                          title: t.title,
                          reportType: t.reportType ?? undefined,
                          kind: t.kind,
                          cardSpec: t.cardSpec,
                        },
                        { onSuccess: notifyCardAdded, onError: () => toast("Couldn't add that card") },
                      )
                    }
                    className="flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] whitespace-nowrap"
                    style={{ borderColor: "var(--rule)", color: "var(--mut)" }}
                  >
                    <Plus className="w-3 h-3" /> {t.title}
                  </button>
                ))}
                {chips.length > 8 && (
                  <button
                    onClick={() => setShowAllChips(!showAllChips)}
                    className="rounded-full border border-dashed px-2.5 py-1 text-[11.5px] whitespace-nowrap"
                    style={{ borderColor: "var(--rule2)", color: "var(--mut2)" }}
                  >
                    {showAllChips ? "Show fewer" : `Show all ${chips.length} cards`}
                  </button>
                )}
              </>
            )
          })()}
        </div>

        {/* Created confirmation (prototype's step: confirm → created) */}
        <div className="mt-6 rounded-[12px] border overflow-hidden animate-rise" style={{ borderColor: "var(--rule)" }}>
          {pulse.status === "draft" ? (
            /* DRAFT (30-Aug): a real pulse being composed — every card
               renders live, but nothing joins the digest until "Create
               pulse", which keeps its meaning: publish to your digest. */
            <div
              className="flex items-center gap-2.5 px-3 py-2.5 border-b flex-wrap"
              style={{ background: "color-mix(in srgb, var(--warn) 7%, transparent)", borderColor: "var(--rule)" }}
            >
              <span className="flex-1 min-w-0 text-[12.5px] font-medium">
                Draft · not in your digest yet — create it when it looks right
              </span>
              <button
                onClick={() =>
                  publishPulse.mutate(
                    { id: pulse.id },
                    {
                      onSuccess: () =>
                        toast(`Created “${pulse.name}” — it's in your digest.`, {
                          action: { label: "See it in the digest", onClick: () => navigate(`/digest?pulse=${pulse.id}`) },
                        }),
                      onError: (err) => toast(err instanceof Error ? err.message : "Couldn't create the pulse"),
                    },
                  )
                }
                disabled={publishPulse.isPending || pulse.cards.length === 0}
                className="shrink-0 rounded-[9px] px-3.5 py-1.5 text-[12.5px] font-medium disabled:opacity-50"
                style={{ background: "var(--acc)", color: "#fff" }}
              >
                {publishPulse.isPending ? "Creating…" : "Create pulse"}
              </button>
            </div>
          ) : (
            <div
              className="flex items-center gap-2 px-3 py-2.5 border-b"
              style={{ background: "var(--bg)", borderColor: "var(--rule)" }}
            >
              <span
                className="w-4 h-4 rounded-full flex items-center justify-center text-[10px]"
                style={{ background: "var(--pos)", color: "#fff" }}
              >
                ✓
              </span>
              <span className="text-[12.5px] font-medium">
                Pulse created · in your digest, refreshing {pulse.refreshMode === "live" ? "live" : "daily"}
              </span>
            </div>
          )}

          {/* DIGEST REFRESH sits at the TOP of this panel, above WhatsApp —
              the approved Option A order (30-Aug). It had shipped orphaned at
              the page's bottom, detached from the delivery config it belongs
              with. */}
          <div className="px-3 py-3 border-b" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
            <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
              Digest refresh
            </div>
            <div className="mt-2 flex items-center gap-1.5 flex-wrap">
              <button
                onClick={() => pickRefreshMode("daily")}
                disabled={updatePulse.isPending}
                className="rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border"
                style={
                  pulse.refreshMode === "daily"
                    ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                    : { borderColor: "var(--rule)", color: "var(--mut)" }
                }
              >
                Daily
              </button>
              {isOwner || pulse.refreshMode === "live" ? (
                <button
                  onClick={() => pickRefreshMode("live")}
                  disabled={!pulse.liveAvailable || updatePulse.isPending}
                  className="flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border disabled:cursor-not-allowed"
                  style={
                    !pulse.liveAvailable
                      ? { borderColor: "var(--rule)", color: "var(--mut2)" }
                      : pulse.refreshMode === "live"
                        ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                        : { borderColor: "var(--rule)", color: "var(--mut)" }
                  }
                >
                  {!pulse.liveAvailable && <Lock className="w-2.5 h-2.5" />}
                  Live
                </button>
              ) : (
                <button
                  onClick={() => {
                    if (!pulse.liveAvailable || pulse.liveRequestStatus === "pending") return
                    requestLive.mutate(pulse.id, { onError: () => toast("Couldn't send the request") })
                  }}
                  disabled={!pulse.liveAvailable || pulse.liveRequestStatus === "pending" || requestLive.isPending}
                  className="flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border disabled:cursor-not-allowed"
                  style={{ borderColor: "var(--rule)", color: pulse.liveAvailable ? "var(--mut)" : "var(--mut2)" }}
                >
                  <Lock className="w-2.5 h-2.5" />
                  Live
                </button>
              )}
              <button
                onClick={() => pickRefreshMode("off")}
                disabled={updatePulse.isPending}
                className="rounded-full px-3.5 py-1.5 text-[11.5px] font-medium border"
                style={
                  pulse.refreshMode === "off"
                    ? { borderColor: "var(--warn)", background: "color-mix(in srgb, var(--warn) 10%, transparent)", color: "var(--warn)" }
                    : { borderColor: "var(--rule)", color: "var(--mut)" }
                }
              >
                Off
              </button>
              <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
                {pulse.refreshMode === "live"
                  ? "Latest number on every open."
                  : pulse.refreshMode === "off"
                    ? "Refresh off — the card keeps its last numbers."
                    : "One refresh before 06:00."}
              </span>
            </div>
            {!isOwner && pulse.refreshMode !== "live" && (
              <div className="mt-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>
                {!pulse.liveAvailable
                  ? "Live needs every card to be a report or a re-runnable answer."
                  : pulse.liveRequestStatus === "pending"
                    ? "Live requested · pending. Stays daily meanwhile."
                    : "→ Ask the workspace owner to make it live."}
              </div>
            )}
            {isOwner && !pulse.liveAvailable && (
              <div className="mt-1.5 text-[11px]" style={{ color: "var(--mut2)" }}>
                Live needs every card to be a report or a re-runnable answer — add one of those to unlock it.
              </div>
            )}
          </div>

          <button
            onClick={() => setWaOpen(!waOpen)}
            className="w-full flex items-center gap-2.5 px-3 py-3 border-b text-left"
            style={{ borderColor: "var(--rule)", background: "var(--surface)" }}
          >
            <span
              className="w-[22px] h-[22px] rounded-[6px] flex items-center justify-center text-[10px] font-semibold shrink-0"
              style={{ background: WA.bubble, color: WA.text }}
            >
              WA
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[12.5px] font-medium">Also send to WhatsApp</span>
              <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                Optional · a group, a time, and a card that reads on a phone
              </span>
            </span>
            {!waReady && waLayout !== "wa" && (
              <span
                className="text-[10px] font-semibold rounded-full px-2 py-1 whitespace-nowrap"
                style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 12%, transparent)" }}
              >
                Needs a WhatsApp version
              </span>
            )}
            {!waReady && waLayout === "wa" && (
              <span
                className="text-[10px] font-semibold rounded-full px-2 py-1 whitespace-nowrap"
                style={{ color: "var(--pos)", background: "color-mix(in srgb, var(--pos) 12%, transparent)" }}
              >
                Phone layout · current
              </span>
            )}
            <span className="text-[11px]" style={{ color: "var(--mut2)" }}>{waOpen ? "▲" : "▼"}</span>
          </button>

          {waOpen && (
            <div className="p-3.5 flex flex-col gap-4 animate-rise">
              {waReady && (
                <div
                  className="flex items-center gap-2 rounded-[10px] border px-3 py-2.5"
                  style={{ borderColor: "var(--rule)", background: "var(--bg)" }}
                >
                  <span className="text-[11px]" style={{ color: "var(--pos)" }}>✓</span>
                  {/* Honest about the phone rendition: it is NOT the digest
                      card verbatim — the sender flattens to a simpler table
                      (2026-08-30: a 3-column card shipped as label + one
                      value, no summary). Claiming "no change" made that read
                      as a bug rather than an adaptation. */}
                  <span className="flex-1 text-[11.5px]" style={{ color: "var(--mut)" }}>
                    WhatsApp gets a phone-fit version — a simpler table, summary trimmed.
                  </span>
                  {/* A TOGGLE, not a one-way switch (Abhishek, 30-Aug: the
                      pane flipped to the WhatsApp render but the link still
                      said "Show the card", and the way back had vanished). */}
                  <button
                    onClick={() => setWaSeen(!waSeen)}
                    className="text-[11.5px]"
                    style={{ color: "var(--acc)" }}
                  >
                    {waSeen ? "Back to the digest view" : "Show the card"}
                  </button>
                </div>
              )}

              {!waReady && (
                <div>
                  <div className="flex items-baseline gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
                      Layout
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="Layout"
                    className="mt-2 rounded-[10px] border overflow-hidden"
                    style={{ borderColor: "var(--rule)" }}
                  >
                    <button
                      onClick={pickDigestLayout}
                      role="radio"
                      aria-checked={waLayout !== "wa"}
                      data-testid="wa-layout-digest"
                      className="w-full flex items-center gap-2.5 text-left border-b px-3 py-2.5"
                      style={{
                        borderColor: "var(--rule)",
                        background: waLayout !== "wa" ? "color-mix(in srgb, var(--acc) 5%, transparent)" : "var(--surface)",
                      }}
                    >
                      <span
                        className="w-[13px] h-[13px] rounded-full shrink-0"
                        style={{
                          border: `1.5px solid ${waLayout !== "wa" ? "var(--acc)" : "var(--rule2)"}`,
                          background: waLayout !== "wa" ? "var(--acc)" : "transparent",
                        }}
                      />
                      <span className="flex-1 min-w-0">
                        <span className="block text-[12.5px] font-medium">Pulse Digest View</span>
                        <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                          {waAdapt.isPending || waRedraw.isPending
                            ? "As built — switch back any time, even while Munim adapts"
                            : "As built — wide cards, full labels"}
                        </span>
                      </span>
                      {waSwitch?.to === "digest" && switchingChip}
                      {waLayout !== "wa" && (
                        <span
                          className="text-[10px] font-semibold rounded-full px-2 py-1 whitespace-nowrap"
                          style={{ color: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)" }}
                        >
                          Current
                        </span>
                      )}
                    </button>
                    <button
                      onClick={pickWaLayout}
                      role="radio"
                      aria-checked={waLayout === "wa"}
                      data-testid="wa-layout-wa"
                      className="w-full flex items-center gap-2.5 text-left px-3 py-2.5"
                      style={{ background: waLayout === "wa" ? "color-mix(in srgb, var(--acc) 5%, transparent)" : "var(--surface)" }}
                    >
                      <span
                        className="w-[13px] h-[13px] rounded-full shrink-0"
                        style={{
                          border: `1.5px solid ${waLayout === "wa" ? "var(--acc)" : "var(--rule2)"}`,
                          background: waLayout === "wa" ? "var(--acc)" : "transparent",
                        }}
                      />
                      <span className="flex-1 min-w-0">
                        <span className="block text-[12.5px] font-medium">Update Pulse Digest to fit WhatsApp</span>
                        <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                          {waAdapt.isPending
                            ? "Adapting…"
                            : waRedraw.isPending
                              ? "Redrawing…"
                              : waLane === "proposed"
                                ? "Previewing below the digest — choose there"
                                : totalEdits > 0
                                  ? `Regrouped for a phone · ${totalEdits} edit${totalEdits === 1 ? "" : "s"}${waLayout === "wa" ? "" : " · saved, not in use"}`
                                  : "Munim regroups the cards for a phone"}
                        </span>
                      </span>
                      {/* The way back into the chat for the WhatsApp layout
                          (Abhishek, 3-Sep): update after a card is added,
                          redraw, questions — all said in the dock. */}
                      <span
                        role="button"
                        tabIndex={0}
                        aria-label="Refine the WhatsApp layout with Munim"
                        title="Refine the WhatsApp layout with Munim"
                        data-testid="wa-layout-ask"
                        onClick={(e) => {
                          e.stopPropagation()
                          studio.open({ kind: "pulse" })
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault()
                            e.stopPropagation()
                            studio.open({ kind: "pulse" })
                          }
                        }}
                        className="shrink-0 inline-flex items-center justify-center rounded-full border"
                        style={{ width: 24, height: 24, borderColor: "var(--acc)", color: "var(--acc)", background: "var(--surface)" }}
                      >
                        <MunimGlyph size={12} />
                      </span>
                      {waSwitch?.to === "wa" && switchingChip}
                      {waLayout === "wa" && (
                        <span
                          className="text-[10px] font-semibold rounded-full px-2 py-1 whitespace-nowrap"
                          style={{ color: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)" }}
                        >
                          Current
                        </span>
                      )}
                    </button>
                  </div>
                  <div className="mt-1.5 text-[11px] leading-relaxed" style={{ color: "var(--mut2)" }}>
                    {waLayout === "wa"
                      ? "WhatsApp sends the phone layout. The digest itself keeps its own view."
                      : "Pick the second option and Munim redraws it for a phone in the chat — you approve before it sends."}
                  </div>

                </div>
              )}

              <div>
                {(() => {
                  // Built for 30–40 registered groups (Abhishek, 30-Aug):
                  // search filters, the list scrolls inside a bounded box,
                  // and SELECTED groups pin to the top so the chosen set is
                  // always visible without scrolling or clearing the query.
                  const active = (channels ?? []).filter((c) => c.active)
                  const q = groupQuery.trim().toLowerCase()
                  const visible = active
                    .filter((c) => !q || c.displayName.toLowerCase().includes(q))
                    .sort(
                      (a, b) =>
                        Number(chosen.has(b.id)) - Number(chosen.has(a.id)) ||
                        a.displayName.localeCompare(b.displayName),
                    )
                  return (
                    <>
                      <div className="flex items-baseline gap-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
                          Group
                        </div>
                        <span className="num text-[10.5px]" style={{ color: "var(--mut2)" }}>
                          {chosen.size} of {active.length} selected
                        </span>
                      </div>
                      {active.length > 6 && (
                        <input
                          value={groupQuery}
                          onChange={(e) => setGroupQuery(e.target.value)}
                          placeholder="Find a group…"
                          className="mt-2 w-full rounded-[9px] border px-3 py-1.5 text-[12px] outline-none"
                          style={{ borderColor: "var(--rule2)", background: "var(--bg)" }}
                        />
                      )}
                      <div className="mt-2 rounded-[10px] border overflow-hidden" style={{ borderColor: "var(--rule)" }}>
                        {active.length === 0 ? (
                          <p className="text-[12px] px-3 py-2.5" style={{ color: "var(--mut2)" }}>
                            No active channels registered yet.
                          </p>
                        ) : visible.length === 0 ? (
                          <p className="text-[12px] px-3 py-2.5" style={{ color: "var(--mut2)" }}>
                            No group matches “{groupQuery.trim()}”.
                          </p>
                        ) : (
                          <div className="max-h-[236px] overflow-y-auto">
                            {visible.map((c) => (
                              <label
                                key={c.id}
                                className="flex items-center gap-2.5 px-3 py-2 border-b cursor-pointer"
                                style={{ borderColor: "var(--rule)" }}
                              >
                                <input
                                  type="checkbox"
                                  checked={chosen.has(c.id)}
                                  disabled={setRecipients.isPending}
                                  onChange={() => toggleRecipient(c.id)}
                                  className="shrink-0 accent-[var(--acc)]"
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="block text-[12.5px] truncate">{c.displayName}</span>
                                  <span className="block text-[10.5px]" style={{ color: "var(--mut2)" }}>
                                    {c.waJid.endsWith("@g.us") ? "group" : `•••• ${c.waJid.replace(/\D/g, "").slice(-4)}`}
                                  </span>
                                </span>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )
                })()}
              </div>

              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: "var(--mut2)" }}>
                  Send
                </div>
                <div className="mt-2 flex items-center gap-1.5">
                  <button
                    onClick={() => patch({ cadence: "daily" }, "Couldn't change the schedule")}
                    className="rounded-full px-3 py-1.5 text-[11.5px] font-medium border"
                    style={
                      pulse.cadence !== "weekly"
                        ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                        : { borderColor: "var(--rule)", color: "var(--mut)" }
                    }
                  >
                    Daily
                  </button>
                  <button
                    onClick={() => {
                      if (pulse.cadence !== "weekly") {
                        patch({ cadence: "weekly", days: pulse.days === "*" ? "1" : pulse.days }, "Couldn't change the schedule")
                      }
                    }}
                    className="rounded-full px-3 py-1.5 text-[11.5px] font-medium border"
                    style={
                      isCustomSchedule
                        ? { borderColor: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)", color: "var(--acc)" }
                        : { borderColor: "var(--rule)", color: "var(--mut)" }
                    }
                  >
                    Custom
                  </button>
                </div>
                {isCustomSchedule && (
                  <div className="mt-2 flex gap-1.5">
                    {DAYS.map((d, i) => {
                      const on = selectedDays.has(d.key)
                      return (
                        <button
                          key={d.key}
                          aria-pressed={on}
                          aria-label={["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][i]}
                          onClick={() => {
                            const next = new Set(selectedDays)
                            if (next.has(d.key)) next.delete(d.key)
                            else next.add(d.key)
                            if (next.size === 0) return // never an empty schedule
                            patch({ days: formatDays(next) }, "Couldn't change the days")
                          }}
                          className="w-[26px] h-[26px] rounded-[8px] border text-[10.5px] font-medium"
                          style={{
                            borderColor: on ? "var(--acc)" : "var(--rule2)",
                            background: on ? "var(--acc-soft)" : "transparent",
                            color: on ? "var(--acc)" : "var(--mut2)",
                          }}
                        >
                          {d.label}
                        </button>
                      )
                    })}
                  </div>
                )}
                <div className="mt-2 flex items-center gap-2.5 flex-wrap">
                  <input
                    type="time"
                    defaultValue={pulse.sendTime}
                    key={pulse.sendTime}
                    onBlur={(e) => {
                      const v = e.target.value
                      if (v && v !== pulse.sendTime) patch({ sendTime: v }, "Couldn't change the send time")
                    }}
                    className="num rounded-[9px] border px-2.5 py-1.5 text-[12.5px] outline-none"
                    style={{ background: "var(--bg)", borderColor: "var(--rule2)", color: "var(--ink)" }}
                  />
                  <span className="text-[11px]" style={{ color: "var(--mut2)" }}>
                    {pulse.timezone} · the digest itself refreshes {pulse.refreshMode === "live" ? "live" : "before 06:00"}
                  </span>
                </div>
                {/* The sender by name, never a number — today there is one
                    (config · Channels); when multi-sender lands this line
                    becomes the dropdown. */}
                <div className="mt-2 text-[11px]" style={{ color: "var(--mut2)" }}>
                  Sends from <span style={{ color: "var(--mut)" }}>Munim Reports</span> · the default sender
                </div>
              </div>

              {/* Repeatable, deliberately (Abhishek, 30-Aug): the old success
                  state relabelled the button "Test sent", which read as spent
                  — edit, re-test, edit again is the whole loop. The button
                  stays actionable; the ✓ beside it carries the confirmation. */}
              <div className="flex items-center gap-2.5 flex-wrap pt-0.5">
                <button
                  onClick={() => {
                    if (!canTest || waBlockedTest) return
                    testSend.mutate(pulse.id, {
                      onSuccess: () => setTestSent(true),
                      onError: () => toast("Couldn't send the test"),
                    })
                  }}
                  disabled={!canTest || waBlockedTest || testSend.isPending}
                  className="flex items-center gap-1.5 rounded-[10px] border px-3.5 py-2 text-[12.5px] font-medium disabled:opacity-50"
                  style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                >
                  <Send className="w-3.5 h-3.5" />
                  {testSend.isPending ? "Sending…" : testSent ? "Send test again" : "Send test now"}
                </button>
                {testSent && !testSend.isPending && (
                  <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: "var(--pos)" }}>
                    ✓ Sent to {recipientLabel}
                  </span>
                )}
              </div>

              {/* The commitment is a TICK, deliberately unticked by default
                  (mock approved 30-Aug): configure, test, then tick to
                  schedule. Unticking = pause — schedule and group kept. */}
              <label
                className={`flex items-start gap-2.5 rounded-[10px] border px-3 py-2.5 ${
                  updatePulse.isPending || (!pulse.enabled && !canTest) ? "opacity-60" : "cursor-pointer"
                }`}
                style={{ borderColor: pulse.enabled ? "var(--acc)" : "var(--rule2)" }}
              >
                <input
                  type="checkbox"
                  checked={pulse.enabled}
                  disabled={updatePulse.isPending || (!pulse.enabled && !canTest)}
                  onChange={() => patch({ enabled: !pulse.enabled }, "Couldn't change WhatsApp delivery")}
                  className="mt-0.5 w-4 h-4 shrink-0 accent-[var(--acc)]"
                />
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-medium">Send on this schedule</span>
                  <span className="block text-[11px] mt-0.5" style={{ color: "var(--mut2)" }}>
                    {pulse.enabled
                      ? `Sending ${pulse.cadence === "weekly" ? "on custom days" : "daily"} at ${pulse.sendTime} to ${recipientLabel}. Untick to pause — everything stays saved.`
                      : "Unticked, nothing goes to WhatsApp — the schedule and group stay saved."}
                  </span>
                </span>
              </label>
              {testSent && (
                <div className="text-[11.5px]" style={{ color: "var(--mut)" }}>
                  Test sent to {recipientLabel}. Tell Munim what looked off and it will redraw the card.
                </div>
              )}
              {/* The buttons above grey out for exactly one reason at a time —
                  name THAT reason, not a catch-all. A disabled control with no
                  cause reads as broken (Abhishek, 2026-08-30). */}
              {!canTest && (
                <div className="text-[11px]" style={{ color: "var(--mut2)" }}>
                  {!pulse.deliveryEditable
                    ? "Delivery settings are locked while the old scheduler owns this pulse — nothing to fix here."
                    : pulse.recipients.length === 0
                      ? "Select a WhatsApp group above to send a test or tick the schedule on."
                      : "Add a report or answer card before sending to WhatsApp."}
                </div>
              )}
              {/* The sender itself isn't linked — checked via /whatsapp/status
                  up front, same signal the Channels page pill shows, so this
                  never only surfaces as a failure after the click. */}
              {waBlockedTest && (
                <div className="text-[11px]" style={{ color: "var(--warn)" }}>
                  WhatsApp isn&rsquo;t connected yet —{" "}
                  <Link href="/channels" style={{ color: "var(--warn)", textDecoration: "underline" }}>
                    connect it on the Channels page
                  </Link>{" "}
                  before sending a test.
                </div>
              )}
              {/* A picked group whose WhatsApp connection is down would accept
                  the click and then fail the send — warn before, not after. */}
              {canTest &&
                !waBlockedTest &&
                pulse.recipients.some((r) => channels?.find((c) => c.id === r.channelId)?.active === false) && (
                  <div className="text-[11px]" style={{ color: "var(--warn)" }}>
                    WhatsApp looks disconnected for a selected group — check the connection on the Channels page.
                  </div>
                )}

              <div className="border-t pt-2.5 text-[11px] leading-relaxed" style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}>
                Tip: say "for WhatsApp" when you ask Munim, and it designs the pulse for a phone from the start — no second pass.
              </div>
            </div>
          )}
        </div>


        {/* No status chip here any more (30-Aug): the WhatsApp state lives on
            the tick ("Send on this schedule") next to its own lever, and the
            digest's state is the Daily/Live/Off pills above. A label with no
            lever read as a broken button. */}

        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent
            className="sm:max-w-[440px]"
            style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-base">Delete pulse?</AlertDialogTitle>
              <AlertDialogDescription style={{ color: "var(--mut)" }}>
                This will permanently remove <span style={{ color: "var(--ink)" }}>“{pulse.name}”</span>
                {pulse.schedulable || pulse.recipients.length > 0
                  ? " and stop its WhatsApp schedule for every recipient."
                  : "."}
                {" "}This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel
                style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
              >
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={deletePulse.isPending}
                style={{ background: "var(--neg)", color: "#fff" }}
                onClick={() => {
                  deletePulse.mutate(
                    { id: pulse.id, confirmScheduleDelete: true },
                    {
                      onSuccess: () => {
                        toast(`Deleted ${pulse.name}`)
                        navigate("/pulse")
                      },
                      onError: (error) =>
                        toast(`Couldn't delete ${pulse.name}`, {
                          description: error instanceof Error ? error.message : undefined,
                        }),
                    },
                  )
                }}
              >
                {deletePulse.isPending ? "Deleting…" : "Delete pulse"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
  )

  return (
    <PulseStudioFrame
      studio={studio}
      pulseLabel={pulse.name}
      cardCount={pulse.cards.length}
      waCurrent={waLayout === "wa" || waReady}
      config={configColumn}
      preview={
        <RightPane
          cards={pulse.cards}
          pulseId={pulse.id}
          mode={rightMode}
          digestStamp={
            refreshedAt
              ? `refreshed ${istClock(refreshedAt)}`
              : pulse.status === "draft"
                ? "draft preview"
                : pulse.refreshMode === "live"
                  ? "live"
                  : "refreshed before 06:00"
          }
          recipientLabel={recipientLabel}
          sendTime={pulse.sendTime}
          changes={allChanges}
          refreshing={refreshPulse.isPending}
          onRemoveCard={(cardId) =>
            removeCard.mutate(
              { id: pulse.id, cardId },
              {
                onSuccess: () => toast.success("Card removed"),
                onError: () => toast("Couldn't remove that card"),
              },
            )
          }
          onRefresh={
            pulse.status === "draft"
              ? undefined
              : () =>
                  refreshPulse.mutate(pulse.id, {
                    onSuccess: (r) => {
                      if (r.pending) {
                        toast("Still refreshing — the cards update when the numbers land. Retry a card in a moment.")
                        return
                      }
                      if (r.refreshedAt) setRefreshedAt(r.refreshedAt)
                      toast.success(
                        r.refreshed
                          ? `Refreshed${r.refreshedAt ? ` · ${istClock(r.refreshedAt)}` : ""}`
                          : "Nothing to refresh — this pulse has no digest cards yet",
                      )
                    },
                    onError: (error) =>
                      toast(`Couldn't refresh ${pulse.name}`, {
                        description: error instanceof Error ? error.message : undefined,
                      }),
                  })
          }
          studio={studio}
          preview={studio.preview}
          applied={studio.applied}
          onAskCard={(cardId) => studio.open({ kind: "card", cardId })}
          onAskWa={(cardId) => studio.open({ kind: "wa", cardId })}
          waBadge={waBadge}
          waChoice={waLane === "proposed" ? { onUse: adoptWaLayout, onKeep: keepDigestView, busy: waSwitch != null || setWaState.isPending } : null}
        />
      }
      dock={
        <PulseDock
          pulseId={pulse.id}
          pulseName={pulse.name}
          cards={dockCards}
          studio={studio}
          open={studio.dockOpen}
          onOpenChange={(v) => {
            if (!v) studio.close()
          }}
          recipientLabel={recipientLabel}
          sendTime={pulse.sendTime}
          waLayout={waLayout}
          waProposed={waLane === "proposed"}
          waReady={waReady}
          suggestedCard={suggestedCard}
          onReplaceCard={replaceCardWrite}
          onAddCard={addCardWrite}
          onConvertForWhatsApp={convertForWhatsApp}
          onRedrawWa={redrawWaCard}
          onShowWhatsAppCard={showWhatsAppCard}
        />
      }
    />
  )
}

export default function PulseCreateStep() {
  const search = useSearch()
  const params = new URLSearchParams(search)
  const draftKey = params.get("draft")
  const openId = params.get("open")

  if (openId) return <CreatedView pulseId={openId} />
  if (draftKey) return <DraftView draftKey={draftKey} />

  // Neither param — nothing to show; same fallback DraftView renders for a
  // vanished draft.
  return <DraftView draftKey="" />
}
