/**
 * One card in the digest, with its header chrome.
 *
 * The chrome carries what the card itself cannot say: which pulse run produced
 * it ("by 16:00"), where it sits in that pulse ("2 of 2"), and how it is
 * ordered ("worst-first"). A card's own text refers to its siblings — "see card
 * 2" — so the position has to be shown, and has to be the real one rather than
 * a render-order accident.
 *
 * Its menu opens the pulse's editor — the same one the register and the
 * section header open. A card is where a problem is noticed, so the route to
 * fixing it belongs on the card as well as on the pulse above it.
 *
 * The card body is the SAME React rendition the pulse editor mounts, drawn from
 * the model stored on the day it ran. It is not re-derived on read: the digest
 * is a record, and recomputing would quietly rewrite history whenever the
 * underlying data moved.
 */
import { useEffect, useRef, useState } from "react"
import { MoreHorizontal, ExternalLink, Pencil, EyeOff, RefreshCw } from "lucide-react"
import { MunimGlyph } from "@/components/MunimGlyph"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { CardIdentityContext, CardRender, hasReactRendition } from "@/features/pulse/renderers/CardRenderers"
import { useRefreshPulse } from "@/features/pulse/pulses-api"
import { DigestCardShell } from "./DigestCardShell"
import { useUnsubscribePulse } from "../api"
import type { DigestBoardCard } from "../api"

/** "16:00" in IST, from the run's timestamp. */
function runHour(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  })
}

export function DigestCard({
  card,
  pulseId,
  pulseName,
  boardSlug,
  originThreadId,
}: {
  card: DigestBoardCard
  pulseId: string
  pulseName?: string
  boardSlug: string | null
  /** Ask-origin pulses record their creating conversation — the card menu's
   *  follow-up resumes it (null: fresh chat with the pulse as context). */
  originThreadId?: string | null
}) {
  const [, navigate] = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const unsubscribe = useUnsubscribePulse()
  const refreshPulse = useRefreshPulse()

  // Dismiss on an outside click — same rule as PulseMenu. Without it this
  // menu only closed on a second ellipsis click (30-Aug), hanging over
  // whatever the reader looked at next.
  useEffect(() => {
    if (!menuOpen) return
    function onDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    return () => document.removeEventListener("mousedown", onDown)
  }, [menuOpen])

  // The meta line: "by 16:00 · worst-first · 2 of 2". Assembled from the parts
  // that exist rather than a template with holes, so a card without a subtitle
  // does not render a stray separator.
  const meta = [`by ${runHour(card.runAt)}`, card.subtitle, `${card.index} of ${card.total}`]
    .filter(Boolean)
    .join(" · ")

  // The chrome (glyph, red-first/ink-rest header, body scroller) is
  // DigestCardShell — shared with the pulse editor's preview pane so what
  // you approve at create time is the frame the digest actually draws. The
  // server's accent field stays available for API compatibility, but the
  // colour rule is positional: first card red, rest ink.
  const actions = (
    <div ref={menuRef} className="contents">
      <button
          type="button"
          aria-label="Card actions"
          onClick={() => setMenuOpen((v) => !v)}
          className="rounded-md flex items-center justify-center shrink-0 cursor-pointer transition-colors"
          style={{ width: 30, height: 30, background: "rgba(255,255,255,.14)", color: "#fff" }}
        >
          <MoreHorizontal size={16} />
        </button>

        {menuOpen && (
          <div
            className="absolute right-3 top-[46px] z-20 rounded-lg py-1 min-w-[210px]"
            style={{
              background: "var(--surface)",
              border: "1px solid var(--rule2)",
              boxShadow: "0 6px 24px rgba(0,0,0,.14)",
            }}
          >
            {/* Card-level entry too (30-Aug: "can it be added to both?") —
                the question usually starts at a specific card. Same journey
                as the pulse menu: resume the creating conversation, else a
                ctx chat naming the card the reader was looking at. */}
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
              style={{ color: "var(--ink)" }}
              onClick={() => {
                setMenuOpen(false)
                navigate(
                  originThreadId
                    ? `/ask?thread=${encodeURIComponent(originThreadId)}`
                    : `/ask?ctx=pulse&ref=${encodeURIComponent(pulseId)}&label=${encodeURIComponent(`Pulse · ${pulseName ?? card.title}`)}`,
                )
              }}
            >
              <MunimGlyph size={14} />
              Ask Munim for a follow-up
            </button>

            {/* Only offered when the pulse records a board. A card whose source
                board is unknown would otherwise present a dead action. */}
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
              style={{ color: "var(--ink)" }}
              onClick={() => {
                setMenuOpen(false)
                navigate(`/pulse/new?open=${pulseId}`)
              }}
            >
              <Pencil size={14} />
              Edit this pulse
            </button>

            {/* Offered only when the pulse records a board — otherwise the
                action routes nowhere, which reads as a broken link rather than
                as "this pulse has no board". */}
            {boardSlug && (
              <button
                type="button"
                className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
                style={{ color: "var(--ink)" }}
                onClick={() => {
                  setMenuOpen(false)
                  navigate(`/boards/${boardSlug}`)
                }}
              >
                <ExternalLink size={14} />
                Open the board
              </button>
            )}

            {/* Re-run this pulse's digest refresh now — the same rebuild the
                header's "Refresh now" fans out over every pulse, scoped to the
                one whose numbers look wrong. The hook refetches the board when
                the server answers, so the card updates in place. */}
            <button
              type="button"
              disabled={refreshPulse.isPending}
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              style={{ color: "var(--ink)" }}
              onClick={() => {
                setMenuOpen(false)
                refreshPulse.mutate(pulseId, {
                  onSuccess: (r) => {
                    if (r.pending) {
                      toast("Still refreshing — the card updates when the numbers land")
                    } else if (r.refreshed) {
                      toast.success(`Refreshed ${pulseName ?? card.title}${r.refreshedAt ? ` · by ${runHour(r.refreshedAt)}` : ""}`)
                    } else {
                      toast("Nothing to refresh — this pulse has no digest-capable cards")
                    }
                  },
                  onError: (err) =>
                    toast.error(err instanceof Error ? err.message : "Couldn't refresh this pulse — try again"),
                })
              }}
            >
              <RefreshCw size={14} className={refreshPulse.isPending ? "animate-spin" : undefined} />
              {refreshPulse.isPending ? "Refreshing…" : "Refresh now"}
            </button>

            {/* Snoozes the whole pulse out of THIS digest — unsubscribe, not
                delete. The pulse and its cards are untouched; re-subscribing
                from Your Pulses brings it back. The server refuses this for a
                pulse this user owns, which surfaces as the error toast. */}
            <button
              type="button"
              disabled={unsubscribe.isPending}
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              style={{ color: "var(--ink)" }}
              onClick={() => {
                setMenuOpen(false)
                unsubscribe.mutate(pulseId, {
                  onSuccess: () => toast.success("Removed from your digest"),
                })
              }}
            >
              <EyeOff size={14} />
              Remove from digest
            </button>
          </div>
        )}
    </div>
  )

  return (
    <DigestCardShell first={card.index === 1} title={card.title} meta={meta} actions={actions}>
      {card.renderer && hasReactRendition(card.renderer) ? (
        // Identity lets the answer card's chart↔table toggle persist its
        // choice back onto the pulse card — the digest is where the toggling
        // happens, so the digest provides the address.
        <CardIdentityContext.Provider value={{ pulseId, cardId: card.cardId }}>
          <CardRender renderer={card.renderer} model={card.model} />
        </CardIdentityContext.Provider>
      ) : (
        <div className="text-[13px] py-6 text-center" style={{ color: "var(--mut2)" }}>
          {/* Never substituted with another card: showing a different card is
              indistinguishable, afterwards, from having meant to. */}
          {card.renderer
            ? `No rendition for "${card.renderer}" in this build.`
            : "This card has no renderer."}
        </div>
      )}
    </DigestCardShell>
  )
}
