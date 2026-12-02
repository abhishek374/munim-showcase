/**
 * Reassurance pings for a slow answer, sent while `ask()` is still running.
 *
 * WhatsApp has no equivalent of a browser spinner: a user staring at an
 * unanswered chat with no signal at all reads it as broken, and a plain
 * question, an RCA-triggered investigation, and a chart/table render can
 * differ by tens of seconds. That spread is exactly why this schedules
 * generic, increasingly patient language on a fixed clock rather than a
 * computed ETA — a fabricated "about 40 seconds" would be wrong as often as
 * right, and a wrong number erodes trust faster than no number at all.
 *
 * Fire-and-forget by design: a failed progress ping must never affect the
 * real answer, which is already in flight on a separate call.
 */
import type { CloudSender } from "./cloud-client.js";

/**
 * Milliseconds from the start of `ask()` at which each message fires, in
 * order. Founder direction, 2026-09-06, after a ~2-minute answer produced
 * SIX pings (three messages, each doubled by a Meta webhook redelivery —
 * see routes.ts's `alreadyHandled` comment on why a redelivery landing mid-
 * turn is an accepted gap, not fixed here): most turns finish inside 2
 * minutes and should stay silent until then; a turn that runs past that
 * gets exactly one check-in per minute, not four messages in the first 2.5
 * minutes. Stops the moment `ask()` settles, whichever step it is on.
 */
const PROGRESS_SCHEDULE_MS = [120_000, 180_000, 240_000, 300_000];

const PROGRESS_MESSAGES = [
  "This is taking longer than expected — still working on it.",
  "Still on it — about a minute more.",
  "Still going, sorry for the wait — this one's a slow one.",
  "This is taking unusually long. I'll keep trying — send *new* if you'd rather start over.",
] as const;

export interface ProgressNotices {
  /** Cancel every not-yet-fired timer. Idempotent. */
  stop: () => void;
}

/**
 * Start the reassurance schedule for one outgoing question.
 *
 * Call right before the slow work begins, and always `stop()` in a
 * `finally` once it settles — a message must never arrive after the real
 * answer already has, which would read as the bot losing track of its own
 * reply.
 */
export function startProgressNotices(sender: CloudSender, to: string): ProgressNotices {
  const timers = PROGRESS_SCHEDULE_MS.map((delayMs, i) =>
    setTimeout(() => {
      void sender.sendText(to, PROGRESS_MESSAGES[i]!).catch(() => {
        // Best-effort only — the real answer is what matters, and it is
        // already on its own call.
      });
    }, delayMs),
  );

  return {
    stop: () => {
      for (const t of timers) clearTimeout(t);
    },
  };
}
