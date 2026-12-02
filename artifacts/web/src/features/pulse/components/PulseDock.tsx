/**
 * The pulse consumer of `EditChatPanel` — the board dock, hosted on Pulse
 * Config (docs/design/pulse-studio/README.md). One dock, two hosts: what
 * differs here is the context it passes, the default prompts, and where an
 * approve lands (the pulse's card endpoints, wa-adapt / wa-redraw).
 *
 * Lanes
 *  - card edit: a card-scoped answer becomes a proposal card (row diff) →
 *    "Verify & preview on card" publishes it to the digest pane → Approve
 *    there replaces the card in place (same id — digest history continues).
 *  - add: a whole-pulse answer (registry match or a table) previews as a
 *    ghost card at the end of the digest → "Add card".
 *  - WhatsApp: "Convert this pulse for WhatsApp" and every message in the
 *    WA-version context are handled in code (wa-adapt / wa-redraw), never
 *    sent to the model. The compare pane is where Use / Keep happens.
 *  - "undo that": no pulse spec versions yet — a snapshot of the replaced
 *    card is re-PATCHed (OPEN-QUESTIONS §7). The snapshots live in
 *    localStorage per pulse (`pulse-dock-undo:<pulseId>`, studio.ts) so an
 *    edit approved before a reload, or before the dock was closed, can still
 *    be undone.
 */
import { useRef, useState } from "react"
import { toast } from "sonner"
import type { AskAnswer, MsgContext } from "@/features/ask"
import { EditChatPanel, UNDO_COMMAND_RE, type PanelMessage, type ProposalSlotApi } from "@/features/ask/components/EditChatPanel"
import { diffCardAnswers } from "../lib/card-diff"
import { popUndo, pushUndo, writeStoredPreview, type PulseStudio, type CardPreviewState } from "../studio"
import { dockExampleHint, usePresetQuestions, type AskPresets } from "@/features/ask/presets"

export interface DockCard {
  id: string
  title: string
  kind: string
  reportType?: string | null
  cardSpec?: unknown
  /** A registry/template or delivery-wired card: cannot be edited in place
   *  (the API 409s) — the dock answers questions or rebuilds it as an answer
   *  card (OPEN-QUESTIONS §4, design 2-Sep). */
  fixed?: boolean
}

export interface CardWrite {
  title: string
  kind?: string
  reportType?: string | null
  cardSpec?: unknown
  /** The Ask answer whose proposal this write accepts — the host sends it with
   *  the write (ask_llm_run.proposal_accepted). Never part of the card. */
  askId?: string
}

/** The answer's askId on a write that approves its proposal. */
const withAskId = (write: CardWrite, a: AskAnswer): CardWrite => (a.askId ? { ...write, askId: a.askId } : write)

export const PULSE_HINTS = [
  "Describe a change to this pulse, or ask it anything…",
  'Name any card — "make the availability card top 5"',
  '"Convert this pulse for WhatsApp"',
  '"Add a card with …" — nothing changes until you approve',
  '"Why did days of cover drop?" — data questions work here too',
] as const
/**
 * A brand's pulse dock hints: the legacy card example ("the availability
 * card") and data example ("days of cover") are stock words an online-only
 * brand may not have, so they become a neutral card example and the brand's
 * own data-question example (presets.ts). Legacy keeps PULSE_HINTS.
 */
export const BRAND_CARD_HINT = 'Name any card — "make the net sales card weekly"'
export function pulseDockHints(presets: AskPresets | null | undefined): readonly string[] {
  if (!presets) return PULSE_HINTS
  return PULSE_HINTS.map((h, i) =>
    i === 1 ? BRAND_CARD_HINT : i === PULSE_HINTS.length - 1 ? dockExampleHint(presets, h) : h,
  )
}
export const CARD_HINTS = ['Describe a change to this card — "make it weekly", "drop a row"…'] as const
export const WA_HINTS = ["Describe a change to the WhatsApp version…"] as const

const CONVERT_RE = /^(?:please\s+)?convert\s+(?:this\s+)?pulse\s+for\s+whatsapp\b[\s.:—-]*(.*)$/i
/** "Update the WhatsApp layout" — adapt the cards added since the phone layout was made (same wa-adapt pass). */
const UPDATE_WA_RE = /^(?:please\s+)?(?:update|refresh|redo)\s+the\s+whatsapp\s+(?:layout|version|view)[.!]?$/i
/** A bare acknowledgement or discard (24-Nov-2026: "done" re-ran a five-metric
 *  answer, "discarded" a whole reply). Answered here, with no LLM call. */
export const ACK_RE = /^(?:ok(?:ay)?|done|thanks?|thank you|thx|cool|great|got it|noted|fine|sure|perfect|nice|looks good|lgtm)[.! ]*$/i
export const DISCARD_RE = /^(?:discard(?:ed)?|cancel(?:led)?|no(?:pe)?|never ?mind|leave it|skip(?: it)?|don'?t)[.! ]*$/i

export function cardNumber(idx: number): string {
  return `Card ${String(idx + 1).padStart(2, "0")}`
}

/** A title that reads as Munim narrating is not a name (same test AnswerCard
 *  applies — "I have drafted a proposal…", "This is a single report view…"). */
const NARRATION_RE = /^(i |i['’]|we |here['’]s |here is |this is |please |you can |choose |let me |(?:add|create|make|build|show|give|list)\s+(?:me\s+)?(?:a|an|the)?\s*(?:new\s+)?(?:card|tile|table|chart)\b)/i

/** A card title from the answer — the server's tile-spec title or headline
 *  when present, else the question with its "add a card that…" preamble
 *  stripped (Abhishek, 2-Sep: the raw question is not a card heading). */
export function cardTitleFor(a: AskAnswer, question: string): string {
  // The card contract is the first word (server-validated name).
  const contract = (a.card?.title ?? "").trim()
  if (contract && !NARRATION_RE.test(contract)) return contract.slice(0, 80)
  const spec = (a.boardCard?.spec?.title ?? "").trim()
  if (spec && !NARRATION_RE.test(spec)) return spec.slice(0, 80)
  // The model names every answer as a report (spec.name, e.g. "Store Sales
  // Breakdown") even when the card is not attachable — that name beats a
  // headline sentence and the question (Abhishek, 2-Sep).
  const specName = String((a as { spec?: { name?: unknown } }).spec?.name ?? "").trim()
  if (specName && !NARRATION_RE.test(specName)) return specName.slice(0, 80)
  const headline = typeof a.headline === "string" ? a.headline.trim() : ""
  if (headline && !NARRATION_RE.test(headline)) return headline.slice(0, 80)
  const q = question
    .replace(/^\s*(?:please\s+)?(?:add|create|make|build)\s+(?:me\s+)?(?:a|an|the)?\s*(?:new\s+)?card\s+(?:that\s+shows?|showing|that\s+lists?|listing|with|of|for)?\s*/i, "")
    .replace(/[.?!\s]+$/, "")
    .trim()
  const t = q || question
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 80)
}

/** Design-review findings that survived the revision pass ride along in
 *  boardCard.errors when the card is not attachable. The board path already
 *  respects them; the dock shows them on the proposal so nothing review
 *  flagged is approved unseen (Abhishek, 3-Sep). The "design review: N
 *  issue(s)…" header line is dropped — the findings are the message. */
export function reviewNotes(a: AskAnswer): string[] {
  const bc = a.boardCard as { attachable?: boolean; errors?: unknown } | undefined
  if (!bc || bc.attachable !== false || !Array.isArray(bc.errors)) return []
  const errs = bc.errors.filter((e): e is string => typeof e === "string")
  if (!errs.some((e) => /^design review:/i.test(e))) return []
  return errs.filter((e) => !/^(design review:|\d+ review-gate finding)/i.test(e)).slice(0, 3)
}

function cardSpecAnswer(cardSpec: unknown): unknown {
  return (cardSpec as { answer?: unknown } | null)?.answer
}

/** Default edits for a card in context — three generics safe for any table
 *  (design 2-Sep, OPEN-QUESTIONS §5); none for fixed template cards. */
export function cardChips(card: DockCard | undefined): string[] {
  if (!card || card.fixed) return []
  return ["Show only breaches", "Top 5 rows", "Add a total row"]
}

export function PulseDock({
  pulseId,
  pulseName,
  contextKind = "pulse",
  cards,
  studio,
  open,
  onOpenChange,
  recipientLabel,
  sendTime,
  waLayout,
  waProposed,
  waReady,
  suggestedCard,
  onReplaceCard,
  onAddCard,
  onConvertForWhatsApp,
  onRedrawWa,
  onShowWhatsAppCard,
  initialMessages,
}: {
  pulseId: string
  pulseName: string
  /** "pulse-draft" for the browser-local draft path (add lane only). */
  contextKind?: "pulse" | "pulse-draft"
  cards: DockCard[]
  studio: PulseStudio
  open: boolean
  onOpenChange: (v: boolean) => void
  recipientLabel: string
  sendTime: string
  waLayout: string
  /** The WhatsApp lane has a proposed variant on screen. */
  waProposed: boolean
  /** Ask-origin pulses are phone-ready; no convert lane. */
  waReady: boolean
  suggestedCard?: string
  onReplaceCard: (cardId: string, card: CardWrite) => Promise<void>
  onAddCard: (card: CardWrite) => Promise<void>
  /** Runs wa-adapt (+ a redraw when a description is given); resolves to Munim's reply. */
  onConvertForWhatsApp?: (description: string) => Promise<string>
  /** wa-redraw for ONE card; resolves to Munim's reply. */
  onRedrawWa?: (cardId: string, instruction: string) => Promise<string>
  /** Ask-origin (phone-ready) pulses: flips the right pane to the WhatsApp
   *  card instead of a convert lane; resolves to Munim's reply. */
  onShowWhatsAppCard?: () => Promise<string>
  /** Seed messages — thread rehydration and tests. */
  initialMessages?: PanelMessage[]
}) {
  const ctx = studio.context
  const ctxCard = ctx.kind === "pulse" ? undefined : cards.find((c) => c.id === ctx.cardId)
  const ctxIdx = ctxCard ? cards.indexOf(ctxCard) : -1
  const [busy, setBusy] = useState(false)
  /** Which message's proposal is currently previewing on the card. */
  const [previewingIdx, setPreviewingIdx] = useState<number | null>(null)
  /** Proposals already auto-previewed — each one lands on the card once,
   *  the moment it arrives (Abhishek, 2-Sep: the verify click was a step
   *  with no decision in it). Dismiss/Discard still put it away. */
  const autoPreviewed = useRef<Set<number>>(new Set())

  function autoPreview(idx: number, run: () => void) {
    if (autoPreviewed.current.has(idx) || studio.preview !== null) return
    autoPreviewed.current.add(idx)
    window.setTimeout(run, 0)
  }

  const msgContext: MsgContext =
    ctx.kind === "pulse" || !ctxCard
      ? { kind: contextKind, ref: pulseId, label: `Pulse · ${pulseName}` }
      : ctx.kind === "card"
        ? { kind: "pulse-card", ref: `${pulseId}:${ctxCard.id}`, label: `${cardNumber(ctxIdx)} · ${ctxCard.title}` }
        : { kind: "pulse-wa", ref: `${pulseId}:${ctxCard.id}`, label: `WhatsApp version · ${ctxCard.title}` }

  const contextLabel =
    ctx.kind === "pulse" || !ctxCard
      ? `Whole pulse · ${pulseName}`
      : ctx.kind === "card"
        ? `${cardNumber(ctxIdx)} · ${ctxCard.title}`
        : `WhatsApp version · ${ctxCard.title}`

  // A brand's example question names data it has (presets.ts); legacy keeps PULSE_HINTS.
  const presets = usePresetQuestions()
  const pulseHints = pulseDockHints(presets)
  const hints = ctx.kind === "card" ? CARD_HINTS : ctx.kind === "wa" ? WA_HINTS : pulseHints

  const promptChips =
    ctx.kind === "wa"
      ? ["Drop the delta column", "Bigger hero number", "One tile per line"]
      : ctx.kind === "card"
        ? cardChips(ctxCard)
        : [
            ...(waReady
              ? onShowWhatsAppCard
                ? ["Show the WhatsApp card"]
                : []
              : onConvertForWhatsApp
                ? [waLayout === "wa" ? "Update the WhatsApp layout" : "Convert this pulse for WhatsApp"]
                : []),
            `Add a ${suggestedCard ?? (presets ? "net sales by category" : "store scorecard")} card`,
            "Only send when something breaches",
          ]

  // Empty-state lines per context (design 2-Sep, OPEN-QUESTIONS "Copy").
  const emptyHint =
    ctx.kind === "card" && ctxCard && ctxCard.fixed ? (
      <>This card is a fixed template — I can answer questions about it or rebuild it as an answer card.</>
    ) : ctx.kind === "card" && ctxCard ? (
      <>
        Munim can see {cardNumber(ctxIdx).toLowerCase()} · {ctxCard.title} — its rows and its saved search, plus the
        rest of this pulse. Describe a change; nothing ships until you approve it on the card.
      </>
    ) : ctx.kind === "wa" && ctxCard ? (
      <>
        Munim can see the WhatsApp version of {ctxCard.title} and the digest card it was drawn from. Redraws save
        immediately; the {sendTime} send switches only when you choose &lsquo;Use for WhatsApp&rsquo;.
      </>
    ) : (
      <>
        Munim can see this pulse — its {cards.length} card{cards.length === 1 ? "" : "s"} and their saved searches, the
        daily refresh, and the WhatsApp send to {recipientLabel} at {sendTime}. Describe a change, or pick one below.
        Nothing changes until you approve it on the card.
      </>
    )

  function followThroughAfterEdit(idx: number, cardId: string) {
    if (!(waLayout === "wa" || waProposed)) return
    const h = studio.handleRef.current
    if (!h) return
    h.postNote(
      `The WhatsApp layout was drawn from the old ${cardNumber(idx).toLowerCase()}. I'll redraw it for the phone before ${sendTime} — or say "keep it" to hold today's.`,
      {
        tone: "warn",
        actions: [
          {
            label: `Redraw ${cardNumber(idx).toLowerCase()} now`,
            onClick: () => {
              if (!onRedrawWa) return
              onRedrawWa(cardId, "Redraw this card for the phone from its updated rows")
                .then((reply) => studio.handleRef.current?.postNote(reply, { tone: "info" }))
                .catch((e) => toast(e instanceof Error ? e.message : "Couldn't redraw that card"))
            },
          },
          { label: "Keep it", onClick: () => studio.handleRef.current?.postNote("Kept today's phone layout for this card.", { tone: "info" }) },
        ],
      },
    )
  }

  function interceptCommand(q: string): Promise<string> | null {
    const said = q.trim()
    if (DISCARD_RE.test(said)) {
      const pending = studio.preview
      if (pending) {
        pending.onDiscard()
        return Promise.resolve(`Discarded — “${pending.title}” is unchanged.`)
      }
      return Promise.resolve("Nothing is waiting for approval — the pulse is unchanged.")
    }
    if (ACK_RE.test(said)) {
      const pending = studio.preview
      return Promise.resolve(
        pending
          ? `The change to “${pending.title}” is still a preview — approve it on the card to apply it, or say “discard”.`
          : "Noted. Ask for the next change whenever you're ready.",
      )
    }
    // One card at a time: a pending preview must be approved or discarded
    // before the next change is asked for. Undo is allowed through.
    if (studio.preview && !UNDO_COMMAND_RE.test(q)) {
      const pending = studio.preview
      return Promise.resolve(
        `Approve or discard the change previewing on “${pending.title}” first — one card at a time. It's on the card in the digest view.`,
      )
    }
    if (UNDO_COMMAND_RE.test(q)) {
      return undoLast().then((restored) =>
        restored
          ? `Restored “${restored.title}” to the version before your last edit.`
          : "Nothing to undo on this pulse yet — undo puts back the card an approved edit replaced (the last few, kept in this browser).",
      )
    }
    const convert = CONVERT_RE.exec(q)
    if (convert && onConvertForWhatsApp && !waReady) {
      return onConvertForWhatsApp((convert[1] ?? "").trim())
    }
    if (UPDATE_WA_RE.test(q) && onConvertForWhatsApp && !waReady) {
      return onConvertForWhatsApp("")
    }
    if (/^show (?:me )?the whatsapp card[.!]?$/i.test(q) && onShowWhatsAppCard) {
      return onShowWhatsAppCard()
    }
    if (ctx.kind === "wa" && ctxCard && onRedrawWa) {
      return onRedrawWa(ctxCard.id, q)
    }
    return null
  }

  /** The user's question that produced message `idx` (the previous user turn). */
  function questionFor(all: PanelMessage[], idx: number): string {
    for (let i = idx - 1; i >= 0; i--) if (all[i]?.role === "user") return all[i]!.text
    return ""
  }

  /** Snapshot the card an approve is about to replace — the undo entry. */
  function snapshot(card: DockCard) {
    pushUndo(pulseId, {
      cardId: card.id,
      title: card.title,
      card: { title: card.title, kind: card.kind, reportType: card.reportType, cardSpec: card.cardSpec },
      at: new Date().toISOString(),
    })
  }

  /** Put back the newest snapshot whose card still exists; null = nothing to undo.
   *  Read from storage, not a ref, so it works with the dock freshly opened
   *  after a reload. */
  function undoLast(): Promise<{ cardId: string; title: string } | null> {
    const last = popUndo(
      pulseId,
      cards.map((c) => c.id),
    )
    if (!last) return Promise.resolve(null)
    return onReplaceCard(last.cardId, last.card).then(() => {
      studio.markRestored(last.cardId)
      return { cardId: last.cardId, title: last.title }
    })
  }

  function approveEdit(card: DockCard, idx: number, spec: unknown, api: ProposalSlotApi, askId?: string) {
    setBusy(true)
    const next: CardWrite = { title: card.title, kind: "answer", cardSpec: spec, ...(askId ? { askId } : {}) }
    studio.setPreview((p) => (p ? { ...p, busy: true } : p))
    onReplaceCard(card.id, next)
      .then(() => {
        snapshot(card)
        studio.markApplied(card.id)
        writeStoredPreview(pulseId, null)
        studio.setPreview(null)
        setPreviewingIdx(null)
        api.markApplied(`Updated “${card.title}” — say “undo that” to put the previous card back`, () => {
          undoLast().catch(() => toast("Couldn't undo that"))
        })
        followThroughAfterEdit(cards.indexOf(card), card.id)
      })
      .catch((e) => toast(e instanceof Error ? e.message : "Couldn't update that card"))
      .finally(() => setBusy(false))
  }

  function approveAdd(write: CardWrite, api: ProposalSlotApi) {
    setBusy(true)
    studio.setPreview((p) => (p ? { ...p, busy: true } : p))
    onAddCard(write)
      .then(() => {
        writeStoredPreview(pulseId, null)
        studio.setPreview(null)
        setPreviewingIdx(null)
        api.markApplied(`Added “${write.title}”`)
        if (waLayout === "wa") {
          studio.handleRef.current?.postNote(
            "1 card added since the phone layout was made — the WhatsApp view doesn't include it yet. Use “Update the WhatsApp layout” under Layout to redraw.",
            { tone: "warn" },
          )
        }
      })
      .catch((e) => toast(e instanceof Error ? e.message : "Couldn't add that card"))
      .finally(() => setBusy(false))
  }

  function previewEdit(card: DockCard, idx: number, all: PanelMessage[], answer: AskAnswer, api: ProposalSlotApi) {
    const spec = { kind: "answer", question: questionFor(all, idx), answer, entityRow: null }
    const state: CardPreviewState = {
      cardId: card.id,
      title: card.title,
      kind: "answer",
      cardSpec: spec,
      currentAnswer: cardSpecAnswer(card.cardSpec),
      busy: false,
      onApprove: () => approveEdit(card, idx, spec, api, answer.askId ?? undefined),
      onDiscard: () => {
        writeStoredPreview(pulseId, null)
        studio.setPreview(null)
        setPreviewingIdx(null)
      },
    }
    writeStoredPreview(pulseId, {
      cardId: card.id,
      title: card.title,
      write: { title: card.title, kind: "answer", cardSpec: spec },
      currentAnswer: cardSpecAnswer(card.cardSpec),
    })
    studio.setPreview(state)
    setPreviewingIdx(idx)
  }

  function previewAdd(write: CardWrite, idx: number, api: ProposalSlotApi, replaceId: string | null) {
    const state: CardPreviewState = {
      cardId: replaceId,
      title: write.title,
      kind: write.reportType ? "report" : "answer",
      reportType: write.reportType ?? null,
      cardSpec: write.cardSpec,
      currentAnswer: replaceId ? cardSpecAnswer(cards.find((c) => c.id === replaceId)?.cardSpec) : undefined,
      busy: false,
      onApprove: () => {
        if (replaceId) {
          setBusy(true)
          const replaced = cards.find((c) => c.id === replaceId)
          studio.setPreview((p) => (p ? { ...p, busy: true } : p))
          onReplaceCard(replaceId, write)
            .then(() => {
              writeStoredPreview(pulseId, null)
              studio.setPreview(null)
              setPreviewingIdx(null)
              // A fixed template is swapped server-side (new row, old one
              // retired), so there is no row left for undo to restore into.
              if (replaced?.fixed) {
                api.markApplied(`Replaced “${replaced.title}” with “${write.title}”.`)
                return
              }
              if (replaced) snapshot(replaced)
              studio.markApplied(replaceId)
              api.markApplied(`Replaced with “${write.title}” — say “undo that” to put the previous card back`, () => {
                undoLast().catch(() => toast("Couldn't undo that"))
              })
            })
            .catch((e) => toast(e instanceof Error ? e.message : "Couldn't replace that card"))
            .finally(() => setBusy(false))
        } else approveAdd(write, api)
      },
      onDiscard: () => {
        writeStoredPreview(pulseId, null)
        studio.setPreview(null)
        setPreviewingIdx(null)
      },
    }
    writeStoredPreview(pulseId, {
      cardId: replaceId,
      title: write.title,
      write,
      currentAnswer: state.currentAnswer,
    })
    studio.setPreview(state)
    setPreviewingIdx(idx)
  }

  return (
    <EditChatPanel
      variant="dock"
      context={msgContext}
      contextLabel={contextLabel}
      onWidenContext={ctx.kind === "pulse" ? undefined : studio.widen}
      widenLabel="whole pulse"
      hints={hints}
      promptChips={promptChips}
      historyRef={pulseId}
      threadKey={`pulse-dock:${pulseId}`}
      title="Ask Munim"
      description="Ask for a change — you'll get a preview on the digest card. Nothing touches the pulse until you approve it there."
      emptyHint={emptyHint}
      open={open}
      onOpenChange={onOpenChange}
      commandIntercept={interceptCommand}
      handleRef={studio.handleRef}
      initialMessages={initialMessages}
      proposalSlot={(m, i, api, all) => {
        if (m.role !== "munim" || !m.answer || m.note || m.restored) return null
        const a = m.answer
        const mctx = m.context ?? msgContext
        const scopedId = mctx.kind === "pulse-card" && mctx.ref ? mctx.ref.slice(mctx.ref.indexOf(":") + 1) : null
        const scoped = scopedId ? cards.find((c) => c.id === scopedId) : undefined
        const table = Array.isArray(a.tableData) ? (a.tableData as Record<string, unknown>[]) : []
        // A chart asked for by name is a card too (shape standard, 3-Sep) —
        // the lane used to key on a table alone, so "…as a line chart" got an
        // answer and no proposal.
        const points = Array.isArray(a.chartData) ? a.chartData.length : 0
        const hasData = table.length > 0 || points > 0
        const previewing = previewingIdx === i && studio.preview !== null

        // A fixed template card cannot be edited in place — the offer is an
        // answer card rebuilt from real data that REPLACES it at its position
        // (founder, 24-Nov-2026: "replace the existing card", not a new one at
        // the end). The server swaps a built-in card and retires it.
        if (scoped && scoped.fixed && table.length > 0) {
          const question = questionFor(all, i)
          const write: CardWrite = withAskId(
            {
              title: question ? cardTitleFor(a, question) : `${scoped.title} · rebuilt`,
              kind: "answer",
              cardSpec: { kind: "answer", question, answer: a, entityRow: null },
            },
            a,
          )
          if (!m.applied && !m.dismissed) autoPreview(i, () => previewAdd(write, i, api, scoped.id))
          return (
            <ProposalCard
              heading={`Replace ${cardNumber(cards.indexOf(scoped)).toLowerCase()} · ${scoped.title}`}
              notes={reviewNotes(a)}
              suggestions={a.card?.suggestions}
              chip="swap"
              lines={[["Replace", scoped.title], ["With", write.title], ["Rows", String(table.length)]]}
              applied={m.applied}
              dismissed={m.dismissed}
              previewing={previewing}
              busy={busy}
              verifyLabel="Verify & preview on card"
              appliedLabel="Replaced in the pulse."
              onVerify={() => previewAdd(write, i, api, scoped.id)}
              onDismiss={api.markDismissed}
            />
          )
        }

        // Card edit lane — a card-scoped answer with data IS the modified card.
        if (scoped && (hasData || a.pulseProposal?.action === "replace_card")) {
          if (a.pulseProposal?.action === "replace_card" && a.pulseProposal.reportType) {
            const write: CardWrite = withAskId({ title: a.pulseProposal.reportName, reportType: a.pulseProposal.reportType }, a)
            if (!m.applied && !m.dismissed) autoPreview(i, () => previewAdd(write, i, api, scoped.id))
            return (
              <ProposalCard
                heading={`Proposed edit · ${cardNumber(cards.indexOf(scoped)).toLowerCase()}`}
              notes={reviewNotes(a)}
              suggestions={a.card?.suggestions}
                chip="swap"
                lines={[["Replace", scoped.title], ["With", a.pulseProposal.reportName]]}
                appliedLabel="Replaced in the pulse."
                applied={m.applied}
                dismissed={m.dismissed}
                previewing={previewing}
                busy={busy}
                onVerify={() => previewAdd(write, i, api, scoped.id)}
                onDismiss={api.markDismissed}
              />
            )
          }
          const d = diffCardAnswers(cardSpecAnswer(scoped.cardSpec), a)
          // Only a keyed diff earns the rows / remove / add lines; an
          // unkeyable one says so instead of rendering a wrong diff.
          const lines: [string, string][] = d.confident ? [["Rows", `${d.before} → ${d.after}`]] : [["Change", "Card recomputed — compare on the preview"]]
          if (d.confident && (d.removedRows.length || d.removedColumns.length))
            lines.push(["Remove", [...d.removedRows, ...d.removedColumns.map((c) => `${c} column`)].join(" · ")])
          if (d.confident && (d.addedRows.length || d.addedColumns.length))
            lines.push(["Add", [...d.addedRows, ...d.addedColumns.map((c) => `${c} column`)].join(" · ")])
          if (!m.applied && !m.dismissed) autoPreview(i, () => previewEdit(scoped, i, all, a, api))
          return (
            <ProposalCard
              heading={`Proposed edit · ${cardNumber(cards.indexOf(scoped)).toLowerCase()}`}
              notes={reviewNotes(a)}
              suggestions={a.card?.suggestions}
              chip={d.confident && d.structural ? "structural" : "content"}
              lines={lines}
              appliedLabel="Applied. Say ‘undo that’ to put the previous card back — a snapshot kept in this browser, not a version history."
              applied={m.applied}
              dismissed={m.dismissed}
              previewing={previewing}
              busy={busy}
              onVerify={() => previewEdit(scoped, i, all, a, api)}
              onDismiss={api.markDismissed}
            />
          )
        }

        // Add lane — registry match on the whole pulse.
        const p = a.pulseProposal
        if (!scoped && p && p.action !== "already_present" && p.reportType) {
          const write: CardWrite = withAskId({ title: p.reportName, reportType: p.reportType }, a)
          const replaceId = p.action === "replace_card" ? p.targetCardId : null
          if (!m.applied && !m.dismissed) autoPreview(i, () => previewAdd(write, i, api, replaceId))
          return (
            <ProposalCard
              heading={replaceId ? `Proposed swap · ${p.targetTitle ?? ""}` : "Proposed card"}
              chip={replaceId ? "swap" : "add"}
              lines={replaceId ? [["Replace", p.targetTitle ?? ""], ["With", p.reportName]] : [["Add", p.reportName], ["Why", p.reason]]}
              applied={m.applied}
              dismissed={m.dismissed}
              previewing={previewing}
              busy={busy}
              verifyLabel={replaceId ? "Verify & preview on card" : "Preview in the digest"}
              appliedLabel={replaceId ? "Replaced in the pulse." : "Added to the pulse."}
              onVerify={() => previewAdd(write, i, api, replaceId)}
              onDismiss={api.markDismissed}
            />
          )
        }
        if (!scoped && p?.action === "already_present") {
          return (
            <div className="text-[11.5px] rounded-[10px] border px-3 py-2" style={{ borderColor: "var(--rule)", color: "var(--mut)" }}>
              This pulse already sends “{p.targetTitle}”.
            </div>
          )
        }

        // Add lane — a plain answer with data (a table, or the chart the user
        // asked for) becomes an answer card.
        if (!scoped && hasData) {
          const question = questionFor(all, i)
          const write: CardWrite = withAskId(
            {
              title: cardTitleFor(a, question || "Ask Munim card"),
              kind: "answer",
              cardSpec: { kind: "answer", question, answer: a, entityRow: null },
            },
            a,
          )
          if (!m.applied && !m.dismissed) autoPreview(i, () => previewAdd(write, i, api, null))
          return (
            <ProposalCard
              heading="Proposed card"
              notes={reviewNotes(a)}
              suggestions={a.card?.suggestions}
              chip="add"
              lines={[["Add", write.title], table.length > 0 ? ["Rows", String(table.length)] : ["Points", String(points)]]}
              applied={m.applied}
              dismissed={m.dismissed}
              previewing={previewing}
              busy={busy}
              verifyLabel="Preview in the digest"
              appliedLabel="Added to the pulse."
              onVerify={() => previewAdd(write, i, api, null)}
              onDismiss={api.markDismissed}
            />
          )
        }
        return null
      }}
    />
  )
}

/** The proposal card in the thread (README §E): header + kind chip, the
 *  Rows / Remove / Add lines, "Verify & preview on card" + Dismiss. */
function ProposalCard({
  heading,
  notes,
  suggestions,
  chip,
  lines,
  applied,
  dismissed,
  previewing,
  busy,
  verifyLabel = "Verify & preview on card",
  appliedLabel = "Applied to the pulse.",
  onVerify,
  onDismiss,
}: {
  heading: string
  /** Residual design-review findings — shown, never blocking. */
  notes?: string[]
  /** The card contract's suggestions — recommendations, never applied silently. */
  suggestions?: { kind: string; text: string }[]
  chip: string
  lines: [string, string][]
  applied?: boolean
  dismissed?: boolean
  previewing: boolean
  busy: boolean
  verifyLabel?: string
  /** What the footer says once applied — honest about undo (design 2-Sep). */
  appliedLabel?: string
  onVerify: () => void
  onDismiss: () => void
}) {
  return (
    <div
      className="rounded-[12px] border overflow-hidden"
      style={{ borderColor: applied ? "var(--pos)" : "var(--rule2)", background: "var(--surface)" }}
      data-testid="pulse-proposal-card"
    >
      <div className="px-3 pt-2.5 pb-2 flex items-center gap-2">
        <span className="text-[12.5px] font-semibold flex-1 min-w-0 truncate">{heading}</span>
        <span
          className="text-[10px] font-semibold rounded-full px-1.5 py-[2px]"
          style={{ color: "var(--warn)", background: "color-mix(in srgb, var(--warn) 10%, transparent)" }}
        >
          {chip}
        </span>
      </div>
      <div className="px-3 pb-2 flex flex-col gap-1">
        {lines.map(([k, v]) => (
          <div key={k} className="flex items-baseline gap-2 text-[11.5px]">
            <span className="w-14 shrink-0" style={{ color: "var(--mut2)" }}>
              {k}
            </span>
            <span
              className="min-w-0"
              style={{ color: k === "Remove" ? "var(--acc)" : k === "Add" || k === "With" ? "var(--pos)" : "var(--ink)" }}
            >
              {v}
            </span>
          </div>
        ))}
        {suggestions && suggestions.length > 0 && (
          <div data-testid="proposal-suggestions" className="mt-1 text-[11.5px]" style={{ color: "var(--mut)" }}>
            <div className="font-medium" style={{ color: "var(--ink)" }}>
              Suggested next
            </div>
            <ul className="mt-0.5 list-disc pl-4">
              {suggestions.slice(0, 5).map((s, i) => (
                <li key={i}>
                  <span className="uppercase text-[10px] mr-1" style={{ color: "var(--mut2)", letterSpacing: ".04em" }}>
                    {s.kind}
                  </span>
                  {s.text}
                </li>
              ))}
            </ul>
          </div>
        )}
        {notes && notes.length > 0 && (
          <div data-testid="proposal-review-notes" className="mt-1 rounded-[8px] px-2 py-1.5 text-[11.5px]" style={{ background: "color-mix(in srgb, var(--warn) 8%, transparent)", color: "var(--ink)" }}>
            <div className="font-medium" style={{ color: "var(--warn)" }}>
              Design review flagged
            </div>
            <ul className="mt-0.5 list-disc pl-4">
              {notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 px-3 py-2 border-t" style={{ borderColor: "var(--rule)", background: "var(--hov)" }}>
        {applied ? (
          <span className="text-[12px] font-medium" style={{ color: "var(--pos)" }}>
            ✓ {appliedLabel}
          </span>
        ) : dismissed ? (
          <span className="text-[12px]" style={{ color: "var(--mut2)" }}>
            Dismissed
          </span>
        ) : previewing ? (
          <span className="text-[12px]" style={{ color: "var(--warn)" }}>
            Previewing on the card in the digest view — approve it there.
          </span>
        ) : (
          <>
            <button
              onClick={onVerify}
              disabled={busy}
              className="rounded-[9px] px-3 py-1 text-[12px] font-medium disabled:opacity-50"
              style={{ background: "var(--acc)", color: "var(--surface)" }}
            >
              {verifyLabel}
            </button>
            <button
              onClick={onDismiss}
              disabled={busy}
              className="rounded-[9px] border px-2.5 py-1 text-[12px]"
              style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
            >
              Dismiss
            </button>
          </>
        )}
      </div>
    </div>
  )
}
