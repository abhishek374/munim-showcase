/**
 * ActionItem — the ONE way a board exception is drawn.
 *
 * HANDOFF-actions-across-boards.md §2 (anatomy), §3 (flag state), §4 (expanded).
 *
 * Used in two places from the same source: the board's own "What needs you
 * today" tile, and the cross-board Actions pane. That is the point — the two
 * surfaces were visibly different components saying the same thing, and only
 * the digest could be expanded for the contribution analysis. Now one component
 * carries the expand, the WHAT MOVED IT panel and the action row everywhere.
 *
 * The action row is the same four icons, in the same order, at the same sizes
 * as a pulse card — shared component vocabulary, not a lookalike (§2.3).
 *
 * Expanding is a whole-card click rather than a chevron hunt, and the action
 * row rides with the expansion instead of sitting under every collapsed item —
 * four icons on every row read as chrome, not as things to do.
 *
 * EVERY item expands, including one the board gave no detail for: the action
 * row alone is enough to open into. Gating the chevron on detail instead would
 * leave a list where some rows carry icons and some do not, which reads as
 * broken rendering rather than as a difference that means something. Collapsed
 * is therefore identical for every row — title, body, action line — and what
 * opens is the detail first, where there is any, then the icons.
 */
import * as React from "react"
import { useLocation } from "wouter"
import { ChevronDown, ExternalLink, Flag, MoreHorizontal, TriangleAlert, VolumeX } from "lucide-react"
import { toast } from "sonner"
import { MunimGlyph } from "@/components/MunimGlyph"
import { WhatsAppMark } from "@/components/WhatsAppMark"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useMuteBoardActions } from "@/features/boards/api"
import { TOUR_TAP_EVENT } from "@/features/onboarding/events"
import { useTourStepTarget } from "@/features/onboarding/useTourStepTarget"
import { SEVERITY_BAR, type ActionInsightSource, type BoardActionItem, type ReviewVerdict } from "../types"
import { toggleFlag, useIsFlagged } from "../flag-store"
import { useExplainAction, useReviewAction } from "../ledger-api"
import { ActionsDockBus } from "./ActionsAskDock"

/** Provenance line under a ledger-fed panel (HANDOFF §17) — words, not a second visual treatment. */
const SOURCE_LABEL: Record<ActionInsightSource, string> = {
  "declarative-scan": "Investigated by Munim in the background",
  "holistic-scan": "Read across the whole board by Munim",
  // A look-back row is measured by code and then investigated by the same
  // background pass as a flagged item — the provenance that matters is the
  // investigation, so it reads as one.
  "lookback-scan": "Investigated by Munim in the background",
  "on-demand": "Investigated by Munim on request",
}

function whatsappHref(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`
}

/**
 * Shared style for the four action-row buttons.
 *
 * Kept as an object rather than the handoff's concatenated style string on
 * purpose: that note in §2.3 exists because `…justify-content:center` glued to
 * `color:#b3271b` yields one invalid declaration and silently drops both. A
 * React style object cannot be miscombined that way.
 */
const ACTION_BTN: React.CSSProperties = {
  width: 30,
  height: 28,
  borderRadius: 8,
  border: "1px solid var(--rule2)",
  background: "var(--surface)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  cursor: "pointer",
}

/**
 * A text control inside the expanded panel — Retry, Investigate again,
 * Correct / Not correct, Undo. Underlined accent text, never a boxed button:
 * these sit in the panel's small mono lines, not in the action row. Stops
 * propagation so using one never collapses the card.
 */
function PanelLink({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className="underline underline-offset-2"
      style={{ color: "var(--acc)" }}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
    >
      {children}
    </button>
  )
}

function ActionButton({
  label,
  color,
  onClick,
  children,
  tourTarget,
}: {
  label: string
  color: string
  onClick: (e: React.MouseEvent) => void
  children: React.ReactNode
  /** `data-tour` value — set only on the tour's spotlighted row's icon. */
  tourTarget?: string
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-tour={tourTarget}
      onClick={(e) => {
        e.stopPropagation()
        onClick(e)
      }}
      className="shrink-0 transition-colors"
      style={{ ...ACTION_BTN, color }}
      onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
      onMouseLeave={(e) => (e.currentTarget.style.background = "var(--surface)")}
    >
      {children}
    </button>
  )
}

export function ActionItem({
  item,
  showBoardChip = true,
  defaultExpanded = false,
  tourTarget,
  whatsappTourTarget,
  askTourTarget,
  bar = true,
  leading,
  tags,
  amount,
  clampBody = false,
}: {
  item: BoardActionItem
  /** The coloured severity bar. Off where the section already says the band (the owner's brief). */
  bar?: boolean
  /** Drawn before the text, outside the click-to-expand area (the brief's done checkbox). */
  leading?: React.ReactNode
  /** Extra chips beside the board chip (the brief's "Open 8 days"). */
  tags?: React.ReactNode
  /** A figure drawn right of the title (the brief's ₹ at stake). */
  amount?: string
  /** Two lines of body while collapsed; the whole of it once open. */
  clampBody?: boolean
  /**
   * The board chip is the click-through affordance to the source tile (§2.2).
   * Off inside the board's own tile, where the board is not in question.
   */
  showBoardChip?: boolean
  defaultExpanded?: boolean
  /** `data-tour` value — set by the caller on the single item the onboarding
   *  tour should spotlight (the first row of the first band). */
  tourTarget?: string
  /** `data-tour` value for this row's WhatsApp action icon — set only on the
   *  tour's spotlighted row. Only meaningful alongside `tourTarget`. */
  whatsappTourTarget?: string
  /** `data-tour` value for this row's Ask Munim action icon — set only on
   *  the tour's spotlighted row. Only meaningful alongside `tourTarget`. */
  askTourTarget?: string
}) {
  const [expanded, setExpanded] = React.useState(defaultExpanded)
  const [, navigate] = useLocation()
  const flagged = useIsFlagged(item)
  const muteBoard = useMuteBoardActions()

  // The tour's WhatsApp/Ask Munim steps spotlight icons that only exist once
  // this row is expanded — the action row renders solely under `expanded`
  // (§2.3 below). Rather than have the tour engine reach in and click things,
  // this row forces itself open the moment the tour arrives at ANY of its
  // three needs-you-first-* steps, exactly as if the user had tapped it.
  const activeTourTarget = useTourStepTarget()
  const isTourSpotlitRow =
    tourTarget != null &&
    activeTourTarget != null &&
    (activeTourTarget === tourTarget || activeTourTarget === whatsappTourTarget || activeTourTarget === askTourTarget)
  React.useEffect(() => {
    if (isTourSpotlitRow) setExpanded(true)
  }, [isTourSpotlitRow])

  /**
   * On-demand fallback (HANDOFF §17 item 4): the ledger knows this item but
   * nobody has investigated it yet. Opening THIS row asks for that one
   * investigation; the wait lives inside this panel and nowhere else. Once
   * the ledger answers, the provider re-renders the item with the RCA-fed
   * `why`/`drivers` and this state disappears. Attempted once per mount —
   * a failure shows a Retry rather than looping.
   */
  const explain = useExplainAction()
  const pendingInsight = Boolean(item.insight?.explainable && !item.insight.investigated)
  const attemptedRef = React.useRef(false)
  const { mutate: requestExplain } = explain
  React.useEffect(() => {
    if (!expanded || !pendingInsight || attemptedRef.current) return
    attemptedRef.current = true
    requestExplain({ boardSlug: item.boardSlug, itemId: item.id })
  }, [expanded, pendingInsight, requestExplain, item.boardSlug, item.id])

  /**
   * "Investigate again" (HANDOFF §20 — the human force of §17 item 4): a
   * person asking for a fresh read of a row that already holds a diagnosis,
   * or was resolved — the two states the background pass never re-runs on
   * its own. A second mutation instance, so its wait and failure copy is its
   * own and never confused with the automatic first-open investigation.
   */
  const reinvestigate = useExplainAction()
  const canReinvestigate = Boolean(item.insight?.reinvestigable && !pendingInsight)

  /**
   * The human review of the diagnosis (HANDOFF §16 item 5): a judgment on
   * what Munim concluded, distinct from flagging the item for follow-up.
   * Offered only where there is a diagnosis to judge — an investigated row,
   * holistic included. The ledger is the record; the server clears it when
   * the diagnosis it judged is replaced. Copy: ACTIONS-RENDERING-GUIDELINES §10.
   */
  const review = useReviewAction()
  const reviewVerdict: ReviewVerdict | null = review.isSuccess ? review.data.reviewVerdict : (item.insight?.reviewVerdict ?? null)
  const sendReview = (verdict: ReviewVerdict | null) => review.mutate({ boardSlug: item.boardSlug, itemId: item.id, verdict })
  const sendReinvestigate = () => reinvestigate.mutate({ boardSlug: item.boardSlug, itemId: item.id, force: true })

  const hasDetail = Boolean(
    item.contextLine || item.why || item.drivers?.length || pendingInsight || item.insight?.sharedWith.length || item.insight?.investigated || canReinvestigate,
  )

  /**
   * The whole card toggles. Every interactive child stops propagation, so the
   * action icons, the board chip and the mute menu still do their own job.
   *
   * Deliberately NOT role="button" on the container: it contains real buttons,
   * and nesting those inside a button role is invalid and reads worse to a
   * screen reader than what it replaces. The chevron stays as the labelled
   * control carrying aria-expanded — this is a pointer affordance layered on
   * top of it, not a substitute for it.
   */
  function toggle() {
    // A drag that happened to select text is not a click asking to collapse.
    if (window.getSelection()?.toString()) return
    setExpanded((v) => !v)
  }

  function openSourceTile(e: React.MouseEvent) {
    e.stopPropagation()
    // The board route reads `tile` and scrolls that tile into view; a board
    // that does not yet honour it still lands the user on the right board.
    navigate(`/boards/${item.boardSlug}?tile=${encodeURIComponent(item.sourceTileKey)}`)
  }

  // Inside the Actions page the Ask icon opens that page's dock with the
  // item in context (ActionsAskDock.tsx); anywhere else it still navigates
  // to /ask with the board as context, as it always has.
  const actionsDock = React.useContext(ActionsDockBus)
  function askMunim() {
    if (actionsDock) {
      actionsDock(item)
      // The dock path never navigates, so the tour's "needs-you-first-ask"
      // step (a 'tap' step) can't detect this the way it detects the OTHER
      // tap steps — via a route change. Confirm it directly instead, but
      // only when this exact row is the one the tour is currently
      // spotlighting (askTourTarget is only set on that row).
      if (askTourTarget && activeTourTarget === askTourTarget) {
        window.dispatchEvent(new CustomEvent(TOUR_TAP_EVENT, { detail: { target: askTourTarget } }))
      }
      return
    }
    navigate(
      `/ask?ctx=board&ref=${encodeURIComponent(item.boardSlug)}` +
        `&label=${encodeURIComponent(item.boardTitle)}` +
        `&q=${encodeURIComponent(item.title)}`,
    )
  }

  return (
    <div
      className="flex gap-3"
      data-tour={tourTarget}
      onClick={toggle}
      style={{
        cursor: "pointer",
        padding: flagged ? "10px 11px" : undefined,
        borderRadius: flagged ? 12 : undefined,
        background: flagged ? "var(--flag-bg)" : undefined,
        boxShadow: flagged ? "0 0 0 1.5px var(--flag-ring)" : undefined,
      }}
    >
      {leading}
      {bar && (
        <span
          className="w-[5px] rounded-[3px] shrink-0 self-stretch"
          style={{ background: SEVERITY_BAR[item.severity] }}
        />
      )}

      <div className="min-w-0 flex-1">
        {/* ── Provenance + state (§2.1, §3) ──────────────────────────────── */}
        {(showBoardChip || flagged || tags) && (
          <div className="flex items-center gap-[7px] flex-wrap mb-1">
            {showBoardChip && (
              <span
                className="num inline-flex items-center rounded-full text-[9.5px]"
                style={{ border: "1px solid var(--rule2)", color: "var(--mut)" }}
              >
                <button
                  type="button"
                  onClick={openSourceTile}
                  title={`Open ${item.boardTitle}`}
                  className="inline-flex items-center gap-1 rounded-l-full pl-2 pr-1.5 py-[1px] transition-colors"
                  onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
                  onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                >
                  {item.boardTitle}
                  <ExternalLink className="w-[9px] h-[9px]" />
                </button>
                {/* Muting lives on the chip because that is where the board is
                    named. The pane's footer lists what is muted and puts it
                    back — this half only takes things away. */}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={`Options for ${item.boardTitle}`}
                      title={`Options for ${item.boardTitle}`}
                      className="inline-flex items-center rounded-r-full pl-0.5 pr-1.5 py-[3px] transition-colors"
                      style={{ borderLeft: "1px solid var(--rule2)" }}
                      onClick={(e) => e.stopPropagation()}
                      onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
                      onMouseLeave={(e) => (e.currentTarget.style.background = "")}
                    >
                      <MoreHorizontal className="w-[10px] h-[10px]" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    className="w-60"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <DropdownMenuItem
                      onClick={() =>
                        muteBoard.mutate(
                          { slug: item.boardSlug, muted: true },
                          {
                            onSuccess: () =>
                              toast(`${item.boardTitle} muted here`, {
                                description:
                                  "Its own tile and its pulses are unaffected. Listed in the footer to put back.",
                              }),
                            onError: () => toast(`Couldn't mute ${item.boardTitle}`),
                          },
                        )
                      }
                    >
                      <VolumeX className="w-3.5 h-3.5" /> Mute {item.boardTitle} here
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            )}
            {flagged && (
              <span
                className="num inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-[9.5px]"
                style={{ background: "rgba(154,98,18,.13)", color: "var(--warn)" }}
              >
                <Flag className="w-[9px] h-[9px]" /> flagged
              </span>
            )}
            {tags}
          </div>
        )}

        {/* ── The exception, exactly as the board states it ───────────────── */}
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1 text-[13.5px] font-bold leading-[1.35]" style={{ color: "var(--ink)" }}>
                {item.title}
              </div>
              {amount && (
                <span className="num shrink-0 text-[12.5px] font-semibold pt-[1px]" style={{ color: "var(--ink)" }}>
                  {amount}
                </span>
              )}
            </div>
            <div
              className={`text-[12.5px] mt-[3px] leading-relaxed${clampBody && !expanded ? " line-clamp-2" : ""}`}
              style={{ color: "var(--mut)" }}
            >
              {item.body}
            </div>
            <div className="text-[12.5px] mt-[5px] font-semibold" style={{ color: "var(--acc)" }}>
              → {item.action}
            </div>
          </div>

          {/* Always drawn — every row opens into at least the action icons,
              and this is the labelled control carrying aria-expanded. */}
          <button
            type="button"
            aria-label={expanded ? "Collapse" : "Expand"}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation()
              setExpanded((v) => !v)
            }}
            data-no-print
            className="flex items-center justify-center shrink-0 rounded-[9px] transition-colors cursor-pointer"
            style={{ width: 30, height: 30, color: "var(--mut2)" }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "")}
          >
            <ChevronDown
              className="w-4 h-4 transition-transform"
              style={{ transform: expanded ? "rotate(180deg)" : "rotate(0deg)" }}
            />
          </button>
        </div>

        {/* ── Expanded: the contribution analysis (§4) ────────────────────── */}
        {/* hasDetail, not just `expanded` — an item the board gave no detail
            for would otherwise draw this wrapper empty and push the action
            row down by its margin for no reason. */}
        {expanded && hasDetail && (
          <div className="mt-2.5">
            {item.contextLine && (
              <div className="num text-[11px]" style={{ color: "var(--mut)" }}>
                {item.contextLine}
              </div>
            )}

            {item.why && (
              <p className="text-[12.5px] mt-2 leading-relaxed" style={{ color: "var(--ink)" }}>
                {item.why}
              </p>
            )}

            {/* The one-row investigation in flight — or its honest failure. */}
            {pendingInsight && (
              <div
                className="num text-[11px] mt-2 flex items-center gap-2"
                style={{ color: "var(--mut2)" }}
                role="status"
                aria-live="polite"
              >
                {explain.isError ? (
                  <>
                    <span>Couldn&rsquo;t investigate this one right now.</span>
                    <PanelLink onClick={() => requestExplain({ boardSlug: item.boardSlug, itemId: item.id })}>Retry</PanelLink>
                  </>
                ) : (
                  <span>Investigating — reading what moved it…</span>
                )}
              </div>
            )}

            {item.drivers && item.drivers.length > 0 && (
              <div
                className="rounded-[11px] border mt-2.5"
                style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
              >
                <div
                  className="num text-[10px] font-semibold tracking-[0.05em] px-3 pt-2.5"
                  style={{ color: "var(--mut2)" }}
                >
                  WHAT MOVED IT
                </div>
                <div className="px-3 pb-1.5">
                  {item.drivers.map((d, i) => (
                    <div
                      key={d.label}
                      className="flex items-center justify-between gap-3 py-[7px]"
                      style={{ borderTop: i > 0 ? "1px dotted var(--rule2)" : undefined }}
                    >
                      <span className="text-[12.5px]" style={{ color: "var(--ink)" }}>
                        {d.label}
                      </span>
                      <span className="num text-[12.5px] flex items-center gap-2 shrink-0">
                        <span style={{ color: "var(--ink)" }}>{d.value}</span>
                        {d.unit && <span style={{ color: "var(--mut2)" }}>{d.unit}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {item.insight?.investigated ? (
              <div className="num text-[10.5px] mt-1.5" style={{ color: "var(--mut2)" }}>
                {SOURCE_LABEL[item.insight.source]}
                {item.insight.sharedWith.length > 0 && ` · same investigation as ${item.insight.sharedWith.join(", ")}`}
                {/* A shared verified slice is a measured fact worth cross-referencing; it is
                    not narrated as a shared cause (ACTIONS-RENDERING-GUIDELINES §5.2, last row). */}
                {item.insight.relatedTo.length > 0 && ` · the same slice shows up on ${item.insight.relatedTo.join(", ")}`}
              </div>
            ) : (
              /* Not investigated yet, but the ledger already knows this is the
                 same real-world thing another rule noticed (HANDOFF §18.3) —
                 say so, since the cross-board pane shows the pair once. */
              item.insight && item.insight.sharedWith.length > 0 && (
                <div className="num text-[10.5px] mt-1.5" style={{ color: "var(--mut2)" }}>
                  Also flagged as {item.insight.sharedWith.join(", ")}
                </div>
              )
            )}

            {/* ── Panel controls (ACTIONS-RENDERING-GUIDELINES §10) ─────────
                The review of the diagnosis, then the re-run. Both are small
                mono lines under the provenance, never boxed buttons: a
                judgment on the reasoning belongs beside the reasoning, not
                in the action row, which is about the ITEM. Live-region roles
                only on the states that change without a click (saving, in
                flight, failure) — a prompt sitting still is not a status. */}
            {item.insight?.investigated && (
              <div className="num text-[11px] mt-1.5 flex items-center gap-2 flex-wrap" style={{ color: "var(--mut2)" }}>
                {review.isPending ? (
                  <span role="status" aria-live="polite">
                    Saving your review…
                  </span>
                ) : review.isError ? (
                  <>
                    <span role="status" aria-live="polite">
                      Couldn&rsquo;t save that review right now.
                    </span>
                    <PanelLink onClick={() => sendReview(review.variables?.verdict ?? null)}>Retry</PanelLink>
                  </>
                ) : reviewVerdict ? (
                  <>
                    <span>You marked this diagnosis {reviewVerdict === "correct" ? "correct" : "not correct"}.</span>
                    <PanelLink onClick={() => sendReview(null)}>Undo</PanelLink>
                  </>
                ) : (
                  <>
                    <span>Is this diagnosis correct?</span>
                    <PanelLink onClick={() => sendReview("correct")}>Correct</PanelLink>
                    <PanelLink onClick={() => sendReview("incorrect")}>Not correct</PanelLink>
                  </>
                )}
              </div>
            )}

            {canReinvestigate && (
              <div className="num text-[11px] mt-1.5 flex items-center gap-2 flex-wrap" style={{ color: "var(--mut2)" }}>
                {reinvestigate.isPending ? (
                  <span role="status" aria-live="polite">
                    Investigating again — reading what moved it…
                  </span>
                ) : reinvestigate.isError ? (
                  <>
                    <span role="status" aria-live="polite">
                      Couldn&rsquo;t investigate this one right now.
                    </span>
                    <PanelLink onClick={sendReinvestigate}>Retry</PanelLink>
                  </>
                ) : (
                  <PanelLink onClick={sendReinvestigate}>Investigate again</PanelLink>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── Action row (§2.3) — same icons, order and sizes as a pulse card.
            Last in the expansion, after the detail: opening a row answers
            "what happened" before it offers "what to do about it". */}
        {expanded && (
          <div className="flex items-center gap-1.5 mt-2">
            <ActionButton label="Ask Munim" color="var(--acc)" onClick={askMunim} tourTarget={askTourTarget}>
              <MunimGlyph size={14} />
            </ActionButton>
            <ActionButton
              label="Send on WhatsApp"
              color="var(--pos)"
              tourTarget={whatsappTourTarget}
              onClick={() => {
                window.open(
                  whatsappHref(`${item.title}\n${item.body}\n→ ${item.action}`),
                  "_blank",
                  "noopener,noreferrer",
                )
              }}
            >
              <WhatsAppMark size={13} />
            </ActionButton>
            <ActionButton
              label={flagged ? "Remove follow-up flag" : "Flag for follow-up"}
              color={flagged ? "var(--warn)" : "var(--mut2)"}
              onClick={() => toggleFlag(item)}
            >
              <Flag className="w-[13px] h-[13px]" strokeWidth={2} />
            </ActionButton>
            <ActionButton
              label="Report a data discrepancy"
              color="var(--warn)"
              onClick={() =>
                // The discrepancy logger is specified but not built. Kept in the
                // row because it is part of the shared vocabulary, and said
                // plainly rather than failing silently — same precedent as the
                // sidebar's "Comments aren't built yet".
                toast("The discrepancy logger isn't built yet", {
                  description: "Tell Munim what looks wrong in Ask for now.",
                })
              }
            >
              <TriangleAlert className="w-[13px] h-[13px]" strokeWidth={2} />
            </ActionButton>
          </div>
        )}
      </div>
    </div>
  )
}
