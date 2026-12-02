/**
 * The pulse-level menu on a digest section header.
 *
 * The digest is where someone notices a pulse is wrong — a card sends too
 * early, a column is missing, the whole thing should be paused. Without this
 * they have to remember the pulse's name, leave for Config, and find it again,
 * which is enough friction that the noticing usually goes nowhere.
 *
 * It routes to the SAME editor the register opens (/pulse/new?open=<id>) rather
 * than a digest-specific edit screen. One editor means one place where a pulse's
 * rules live, and no second surface to keep in step with it.
 */
import { useEffect, useRef, useState } from "react"
import { MoreHorizontal, Pencil, LayoutDashboard, EyeOff } from "lucide-react"
import { useLocation } from "wouter"
import { toast } from "sonner"
import { MunimGlyph } from "@/components/MunimGlyph"
import { useUnsubscribePulse } from "../api"

export function PulseMenu({
  pulseId,
  pulseName,
  boardSlug,
  originThreadId,
}: {
  pulseId: string
  pulseName: string
  boardSlug: string | null
  /** Set for ask-origin pulses — the follow-up resumes that conversation. */
  originThreadId?: string | null
}) {
  const [, navigate] = useLocation()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const unsubscribe = useUnsubscribePulse()

  // Dismiss on an outside click. Without it the menu survives navigation
  // within the page and hangs over whatever the reader looks at next.
  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onDown)
    return () => document.removeEventListener("mousedown", onDown)
  }, [open])

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        aria-label={`Actions for ${pulseName}`}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center justify-center rounded-md cursor-pointer transition-colors"
        style={{ width: 26, height: 26, color: "var(--mut2)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
      >
        <MoreHorizontal size={16} />
      </button>

      {open && (
        <div
          className="absolute left-0 top-[30px] z-30 rounded-lg py-1 min-w-[210px]"
          style={{
            background: "var(--surface)",
            border: "1px solid var(--rule2)",
            boxShadow: "0 6px 24px rgba(0,0,0,.14)",
          }}
        >
          {/* Moved here from the pulse-config header (30-Aug): the digest is
              where the numbers raise the question, so the conversation starts
              from here. Resumes the creating conversation when the pulse
              records one; otherwise opens a fresh chat carrying the pulse
              as context. */}
          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
            style={{ color: "var(--ink)" }}
            onClick={() => {
              setOpen(false)
              navigate(
                originThreadId
                  ? `/ask?thread=${encodeURIComponent(originThreadId)}`
                  : `/ask?ctx=pulse&ref=${encodeURIComponent(pulseId)}&label=${encodeURIComponent(`Pulse · ${pulseName}`)}`,
              )
            }}
          >
            <MunimGlyph size={14} />
            Ask Munim for a follow-up
          </button>

          <button
            type="button"
            className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
            style={{ color: "var(--ink)" }}
            onClick={() => {
              setOpen(false)
              navigate(`/pulse/new?open=${pulseId}`)
            }}
          >
            <Pencil size={14} />
            Edit this pulse
          </button>

          {/* Offered only when the pulse records a board — otherwise the action
              would route nowhere, which reads as a broken link rather than as
              "this pulse has no board". */}
          {boardSlug && (
            <button
              type="button"
              className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer"
              style={{ color: "var(--ink)" }}
              onClick={() => {
                setOpen(false)
                navigate(`/boards/${boardSlug}`)
              }}
            >
              <LayoutDashboard size={14} />
              Open the board
            </button>
          )}

          {/* Snoozes the pulse out of THIS digest without touching the pulse
              itself — unsubscribe, not delete. The pulse keeps running and
              stays editable; it just stops landing here until re-subscribed
              from Your Pulses. The server refuses this for a pulse this user
              owns (transfer ownership first, so a pulse never goes unwatched
              silently) — that surfaces as the mutation's own error toast. */}
          <button
            type="button"
            disabled={unsubscribe.isPending}
            className="w-full flex items-center gap-2 px-3 py-2 text-[13px] whitespace-nowrap cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            style={{ color: "var(--ink)" }}
            onClick={() => {
              setOpen(false)
              unsubscribe.mutate(pulseId, {
                onSuccess: () => toast.success(`Removed "${pulseName}" from your digest`),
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
}
