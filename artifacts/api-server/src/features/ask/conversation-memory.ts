/**
 * Ask Munim — rolling conversation summary.
 *
 * The sliding window (last HISTORY_WINDOW messages) keeps recent turns
 * verbatim. Once a thread grows past that window, older turns would just be
 * dropped — this folds them into a running prose summary instead, so a long
 * conversation doesn't lose "what we already covered" once it scrolls out of
 * the window. Same mechanism as context compaction in any long-running chat
 * product: recent turns exact, older turns compressed.
 *
 * BATCHED, not per-turn (5-Sep). The first version fired one Gemini call on
 * EVERY turn past the window: each turn aged exactly one exchange out of the
 * verbatim window, and each of those triggered its own fold-in — an extra LLM
 * round trip per turn, forever, for any long conversation. Now aged-out
 * messages accumulate until SUMMARY_BATCH_SIZE of them are pending, and only
 * then is one call made for the whole batch. In between, the pending messages
 * are still sent to the model VERBATIM (the effective window is temporarily
 * widened by up to SUMMARY_BATCH_SIZE - 1 messages) — nothing is ever dropped
 * or left in a gap between "no longer verbatim" and "not yet summarised". The
 * model only ever sees slightly MORE history while a batch accumulates, never
 * less.
 *
 * One implementation for both surfaces: routes/ask.ts (web) and
 * whatsapp-cloud/dm-handler.ts (DM) call rollConversationMemory below rather
 * than each carrying their own copy of the window arithmetic — the two had
 * already drifted into separate copies once and were only kept equal by a
 * comment asking them to be.
 */
import { logger } from "../../lib/logger.js";
import { cutShort, generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import type { ConversationTurn } from "./planner.js";
import { GEMINI_MODEL } from "./config.js";

/** Prior turns kept verbatim in the prompt once the thread is fully folded. */
export const HISTORY_WINDOW = 8;

/**
 * How many aged-out messages must be pending before they are folded into the
 * summary in ONE call.
 *
 * 9 (founder direction, 2026-09-05, widened from an initial 4). Messages are
 * persisted in pairs (the question, then the answer), so past the window
 * each turn ages TWO messages out — the fold-in fires once 9 have
 * accumulated, roughly every 4-5th turn instead of every turn, at the cost
 * of the prompt carrying up to 8 extra verbatim messages while a batch fills
 * (~a few hundred tokens against a ~6k-token fixed prompt). Change it here
 * only — both surfaces read this.
 */
export const SUMMARY_BATCH_SIZE = 9;

/**
 * A stored message as far as the window arithmetic cares: role + text. The
 * generic lets callers keep their own richer message type (StoredMessage
 * carries attachments the web route replays) without a conversion.
 */
export interface MemoryMessage {
  role: string;
  text: string;
}

export interface HistoryWindowPlan<M> {
  /**
   * Messages to send verbatim this turn. The strict last-HISTORY_WINDOW slice
   * when nothing is pending or a fold fires; widened to include every pending
   * (aged-out, not yet folded) message otherwise.
   */
  verbatim: M[];
  /** Messages to fold into the summary NOW. Empty until a full batch is pending. */
  toFold: M[];
  /** Value of conversationThread.summarizedMessageCount after this turn. */
  summarizedMessageCount: number;
}

/**
 * Pure window arithmetic — which prior messages go verbatim, which get folded.
 *
 * `summarizedMessageCount` is how many of `prior` (oldest first) the stored
 * summary already covers. Messages between that count and the start of the
 * strict window are "pending": aged out, not yet folded. They stay verbatim
 * until SUMMARY_BATCH_SIZE of them exist, then fold together.
 *
 * Invariant: summary-covered ∪ verbatim = every prior message, always.
 */
export function planHistoryWindow<M extends MemoryMessage>(
  prior: M[],
  summarizedMessageCount: number,
): HistoryWindowPlan<M> {
  const windowStart = Math.max(0, prior.length - HISTORY_WINDOW);
  // Defensive: the count can never legitimately exceed windowStart (it only
  // ever advances TO windowStart), but a hand-edited row must not produce a
  // negative slice.
  const covered = Math.min(Math.max(0, summarizedMessageCount), windowStart);
  const pending = prior.slice(covered, windowStart);

  if (pending.length >= SUMMARY_BATCH_SIZE) {
    return {
      verbatim: prior.slice(windowStart),
      toFold: pending,
      summarizedMessageCount: windowStart,
    };
  }
  return {
    verbatim: prior.slice(covered),
    toFold: [],
    summarizedMessageCount: covered,
  };
}

export interface RollingMemoryInput<M> {
  thread: { id: string; summary: string | null; summarizedMessageCount: number };
  /** Prior turns, oldest first, EXCLUDING the question being asked now. */
  prior: M[];
  /** Fired only when a fold-in call is actually about to run (SSE stage on the web). */
  onSummarizing?: () => void;
  /** Injection points for tests; defaults are the real Gemini call and the store write. */
  summarize?: typeof summarizeOlderMessages;
  persist?: (threadId: string, summary: string, summarizedMessageCount: number) => Promise<void>;
}

export interface RollingMemoryResult<M> {
  /** What to send the model verbatim (see planHistoryWindow). */
  verbatim: M[];
  /** The summary to send alongside — refreshed if a batch folded, else the stored one. */
  summary: string | undefined;
}

/**
 * The one shared "rolling summary" step both surfaces run before asking.
 *
 * Best-effort by contract: a fold-in that fails (Gemini hiccup, store write)
 * leaves the stored summary and count untouched, and — because the count did
 * not advance — the same messages are still sent verbatim this turn and
 * retried as a batch next turn. Continuity is never lost to a failed call.
 */
export async function rollConversationMemory<M extends MemoryMessage>(
  input: RollingMemoryInput<M>,
): Promise<RollingMemoryResult<M>> {
  const { thread, prior } = input;
  const plan = planHistoryWindow(prior, thread.summarizedMessageCount);
  const stored = thread.summary ?? undefined;

  if (plan.toFold.length === 0) return { verbatim: plan.verbatim, summary: stored };

  try {
    input.onSummarizing?.();
    const summarize = input.summarize ?? summarizeOlderMessages;
    const summary = await summarize(thread.summary, plan.toFold.map(toTurn));
    // summarizeOlderMessages swallows a Gemini failure and hands back the OLD
    // summary. Advancing the count on that would drop the whole batch — not
    // in the summary, no longer verbatim. An unchanged summary is therefore
    // treated as "did not fold": keep the count, keep the batch verbatim.
    if (!summary || summary === (thread.summary ?? "")) {
      throw new Error("summary unchanged — fold-in did not take");
    }
    const persist = input.persist ?? (await defaultPersist());
    await persist(thread.id, summary, plan.summarizedMessageCount);
    return { verbatim: plan.verbatim, summary };
  } catch (err) {
    logger.warn({ err, threadId: thread.id }, "conversation-memory: fold-in failed — keeping the prior summary and the pending messages verbatim");
    // The count did not advance, so the widened window is the correct one.
    return { verbatim: prior.slice(Math.min(Math.max(0, thread.summarizedMessageCount), prior.length)), summary: stored };
  }
}

const toTurn = (m: MemoryMessage): ConversationTurn => ({
  role: m.role === "user" ? "user" : "munim",
  text: m.text,
});

/**
 * Lazy: conversation-store imports @workspace/db, which throws at import time
 * without DATABASE_URL. Loading it on first un-injected use keeps this module
 * importable from pure tests (worktree rule) — same pattern as card-numbers.ts.
 */
async function defaultPersist(): Promise<NonNullable<RollingMemoryInput<MemoryMessage>["persist"]>> {
  const { updateThreadSummary } = await import("./conversation-store.js");
  return updateThreadSummary;
}

/**
 * 4-6 sentences is a few hundred tokens, but the cap counts thought tokens
 * (lib/gemini-reply.ts) and a prose call still thinks at thinkingLevel LOW:
 * measured 27-Sep-2026 on gemini-3.6-flash, 877 thought + 232 output tokens
 * (1,402 + 212 with no thinking setting, against the old 2,048). 512
 * "truncated mid-sentence" and 2,048 only made that rarer; 8,192 is a cap the
 * call cannot reach.
 */
const SUMMARY_MAX_OUTPUT_TOKENS = 8192;

/**
 * Fold `newMessages` (the turns that just aged out of the verbatim window)
 * into `existingSummary`, returning the replacement summary.
 *
 * Incremental by design — the caller only passes messages not already
 * covered by `existingSummary` (tracked via
 * conversationThread.summarizedMessageCount), so a long thread isn't
 * re-summarized from scratch on every turn.
 */
export async function summarizeOlderMessages(
  existingSummary: string | null | undefined,
  newMessages: ConversationTurn[],
): Promise<string> {
  if (newMessages.length === 0) return existingSummary ?? "";

  try {
    const response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: [
                existingSummary ? `EXISTING SUMMARY:\n${existingSummary}` : "No existing summary yet.",
                "",
                "NEW MESSAGES TO FOLD IN (oldest first):",
                ...newMessages.map((m) => `${m.role === "user" ? "User" : "Munim"}: ${m.text}`),
                "",
                "Write an updated summary of this conversation so far — what was asked, what was" +
                  " answered (name the actual stores/metrics/figures involved), in 4-6 sentences." +
                  " This REPLACES the existing summary entirely; fold it in rather than appending." +
                  " Plain prose, no preamble, no markdown.",
              ].join("\n"),
            },
          ],
        },
      ],
      config: { maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS },
    });
    const summary = response.text?.trim();
    // A reply cut short is a fragment, or the tail of the model's thinking —
    // stored, it would REPLACE the summary and be replayed on every later
    // turn. The old summary is handed back, which rollConversationMemory
    // reads as "did not fold": the batch stays verbatim and is retried.
    if (!summary || cutShort(response)) {
      logger.warn(
        { ...replyDiagnostics(response), maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS, chars: summary?.length ?? 0 },
        "conversation-memory: the summary reply was empty or cut short — keeping prior summary",
      );
      return existingSummary ?? "";
    }
    return summary;
  } catch (err) {
    // A stale summary is fine to keep serving; losing recent context because
    // this call hiccuped is worse than the summary being one round behind.
    logger.warn({ err }, "conversation-memory: summarization failed, keeping prior summary");
    return existingSummary ?? "";
  }
}
