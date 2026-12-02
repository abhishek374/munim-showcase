import { useEffect, useState } from "react"
import type { AskStageEvent } from "../api"

/** How long a stall must last before the nudge shows at all. */
const IDLE_GATE_MS = 30_000
/** Past this much TOTAL wait, the copy escalates to naming the model as busy. */
const BUSY_AT_MS = 120_000
const TICK_MS = 1_000

/** "45s" under a minute, "1m" / "1m 10s" at and past it. */
function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  if (m === 0) return `${s}s`
  if (s === 0) return `${m}m`
  return `${m}m ${s}s`
}

/** "3m" — rounds up so a 179999ms deadline still reads as the 3 minutes it is. */
function formatDeadline(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 60_000))}m`
}

/**
 * The waiting heartbeat (fix/ask-waiting-nudge, 16-Sep-2026).
 *
 * The server streams a stage at each node boundary, but a Gemini capacity
 * fallback walk or a node-level retry (lib/integrations-gemini-ai/src/policy.ts
 * sendWithPolicy, features/ask/graph.ts TRANSIENT_RETRY) can leave the stream
 * genuinely silent for minutes with nothing to show — a prod question once sat
 * silent for 391s with a frozen spinner and no explanation (and with
 * ASK_REQUEST_DEADLINE_MS now capping a request at 3 minutes of idleness, a
 * silent stretch can run the whole way to that ceiling). This row is the
 * client-side guarantee that SOMETHING moves even when the stream itself does
 * not: it appears once ~30s have passed with no new stage, ticks the total
 * elapsed wait, and escalates its wording once that wait passes ~2 minutes.
 * `deadlineMs` is ASK_REQUEST_DEADLINE_MS, read off the stream's own stage
 * events (routes/ask.ts stagePayload) — never a second, hand-set source of
 * truth; when a caller has not seen a stage carrying it yet, the busy copy
 * phrases itself with no hard number instead of guessing one.
 *
 * Clears the instant a real stage (or the answer) arrives, because the
 * caller only renders this while there IS no newer content to show instead —
 * see Ask.tsx and EditChatPanel.tsx, both gated on `ask.isPending` /
 * `askInThisThread` so it can never outlive the request.
 */
export function WaitingNudge({
  since,
  lastStageAt,
  deadlineMs,
}: {
  /** Date.now() when this ask was sent. */
  since: number
  /** The most recent stage event's own timestamp, or null before the first one. */
  lastStageAt: number | null
  /** ASK_REQUEST_DEADLINE_MS, when a stage event has carried it. */
  deadlineMs?: number
}) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(t)
  }, [])

  const idleSince = lastStageAt ?? since
  if (now - idleSince < IDLE_GATE_MS) return null

  const elapsed = now - since
  const busy = elapsed >= BUSY_AT_MS
  const text = busy
    ? deadlineMs
      ? `The model is busy — Munim will keep trying and offer a retry at ${formatDeadline(deadlineMs)} if nothing comes back.`
      : `The model is busy — Munim will keep trying for a bit longer, then offer a retry.`
    : `Still working — ${formatElapsed(elapsed)}`

  return (
    <div
      data-testid="waiting-nudge"
      className="flex items-start gap-2 text-[12px] leading-relaxed pt-1"
      style={{ color: "var(--mut2)" }}
    >
      <span className="mt-[5px] w-1.5 h-1.5 rounded-full shrink-0" style={{ background: "var(--rule)" }} />
      <span>{text}</span>
    </div>
  )
}

/** The latest `deadlineMs` any stage event in `steps` has carried, if any. */
export function deadlineFromSteps(steps: AskStageEvent[]): number | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const v = steps[i]?.deadlineMs
    if (typeof v === "number") return v
  }
  return undefined
}

/** The latest stage event's own timestamp, or null before the first one. */
export function lastStageAtOf(steps: AskStageEvent[]): number | null {
  return steps.length ? (steps[steps.length - 1]!.at ?? null) : null
}
