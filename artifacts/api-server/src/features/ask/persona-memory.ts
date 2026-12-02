/**
 * Durable cross-thread memory ("persona") — the I/O half.
 *
 * Two entry points, both shared by the web route and the WhatsApp DM
 * handler (one mechanism, not two — the same discipline as the rolling
 * summary in conversation-memory.ts):
 *
 *   foldThreadIntoUserMemory(userId, threadId)
 *     Runs ONCE per CLOSED thread, at the moment a thread is being LEFT
 *     BEHIND for a new one — the DM idle timeout / "new" command
 *     (dm-handler.ts, on the decideThread transition that already exists for
 *     routing), and the web's new-thread / resume transitions
 *     (routes/ask.ts, routes/conversation.ts). Never per turn, never on a
 *     poll. It makes at most ONE Gemini call: the thread's already-compressed
 *     digest (rolling summary + the short un-summarised tail) and the
 *     existing persona go in, the merged persona and the thread's one-line
 *     intent come out. Trivial threads (persona-memory-core's
 *     shouldFoldThread) make zero calls.
 *
 *   loadDurableMemoryBlock(userId)
 *     One cheap row read per ask, rendered into AskOptions.durableMemory —
 *     the slot the plan reserved in AssembledContext (§3.1 durableMemoryBlock).
 *
 * Both never throw: memory is a nice-to-have riding alongside a question,
 * and nothing about it may fail the question. Dependencies are injectable
 * for tests; the defaults lazy-load the stores so this module stays
 * importable without a database (worktree rule).
 */
import { logger } from "../../lib/logger.js";
import { demoGuestScope } from "../../lib/demo-guest-scope.js";
import { generateLowThinking, replyDiagnostics, type GenResponse } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "./config.js";
import { businessSubject } from "./business-context.js";
import {
  applyPersonaUpdate,
  buildThreadDigest,
  emptyPersona,
  renderDurableMemoryBlock,
  shouldFoldThread,
  type FoldableMessage,
  type PersonaUpdate,
  type UserPersona,
} from "./persona-memory-core.js";

// ── Dependencies ──────────────────────────────────────────────────────────────

interface FoldableThread {
  id: string;
  summary: string | null;
  summarizedMessageCount: number;
  memoryFoldedMessageCount: number;
  contextLabel: string | null;
}

export interface PersonaMemoryDeps {
  getOwnedThread?: (userId: string, threadId: string) => Promise<FoldableThread | undefined>;
  getMessages?: (threadId: string) => Promise<FoldableMessage[]>;
  getUserMemory?: (userId: string) => Promise<{ persona: UserPersona } | null>;
  saveUserMemory?: (userId: string, persona: UserPersona, countThread: boolean) => Promise<void>;
  markThreadMemoryFolded?: (threadId: string, messageCount: number) => Promise<void>;
  /** The one LLM call. Returns null when the model's output is unusable. */
  extract?: (existing: UserPersona, digest: string) => Promise<PersonaUpdate | null>;
  now?: () => Date;
}

type StoreDeps = Required<Omit<PersonaMemoryDeps, "extract" | "now">>;

/**
 * Fill in whatever the caller did not inject, loading a store module only if
 * one of its functions is actually needed — so a fully-injected call (every
 * test) never touches @workspace/db.
 */
async function resolveDeps(deps: PersonaMemoryDeps): Promise<StoreDeps> {
  const needStore = !deps.getOwnedThread || !deps.getMessages;
  const needMemory = !deps.getUserMemory || !deps.saveUserMemory || !deps.markThreadMemoryFolded;
  const store = needStore ? await import("./conversation-store.js") : undefined;
  const memory = needMemory ? await import("./user-memory-store.js") : undefined;
  return {
    getOwnedThread: deps.getOwnedThread ?? store!.getOwnedThread,
    getMessages: deps.getMessages ?? store!.getMessages,
    getUserMemory: deps.getUserMemory ?? memory!.getUserMemory,
    saveUserMemory: deps.saveUserMemory ?? memory!.saveUserMemory,
    markThreadMemoryFolded: deps.markThreadMemoryFolded ?? memory!.markThreadMemoryFolded,
  };
}

// ── Fold a closed thread ──────────────────────────────────────────────────────

export type FoldOutcome =
  | { kind: "folded"; intent: string | undefined }
  | { kind: "skipped"; reason: "no-thread" | "trivial" | "extraction-failed" }
  | { kind: "failed"; reason: string };

/**
 * Merge one closed thread into the user's persona. See the module comment
 * for when this runs. Idempotent per thread: the fold marker on the thread
 * means calling this twice for the same closed thread costs one row read
 * and no LLM call the second time.
 */
export async function foldThreadIntoUserMemory(
  userId: string,
  threadId: string,
  deps: PersonaMemoryDeps = {},
): Promise<FoldOutcome> {
  try {
    const d = await resolveDeps(deps);
    const now = deps.now ?? (() => new Date());

    // Ownership check first — a thread id is not a capability.
    const thread = await d.getOwnedThread(userId, threadId);
    if (!thread) return { kind: "skipped", reason: "no-thread" };

    const messages = await d.getMessages(threadId);
    if (!shouldFoldThread(messages, thread.memoryFoldedMessageCount)) {
      return { kind: "skipped", reason: "trivial" };
    }

    const digest = buildThreadDigest({
      summary: thread.summary,
      summarizedMessageCount: thread.summarizedMessageCount,
      messages,
      contextLabel: thread.contextLabel,
    });
    const existing = (await d.getUserMemory(userId))?.persona ?? emptyPersona();

    const update = await (deps.extract ?? extractPersonaUpdate)(existing, digest);
    if (!update) return { kind: "skipped", reason: "extraction-failed" };

    const merged = applyPersonaUpdate(existing, update, now());
    await d.saveUserMemory(userId, merged, true);
    // Marked only after a successful write, so a failed fold can be retried
    // if the thread is ever left behind again.
    await d.markThreadMemoryFolded(threadId, messages.length);

    logger.info(
      { userId, threadId, messages: messages.length, intent: merged.recentIntents[0]?.intent },
      "persona-memory: folded a closed thread into the user's durable memory",
    );
    return { kind: "folded", intent: merged.recentIntents[0]?.intent };
  } catch (err) {
    logger.warn({ err, userId, threadId }, "persona-memory: fold failed — memory left as it was");
    return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Fire-and-forget wrapper for the transition points. The user is being moved
 * to a new thread right now; the old one's fold-in can finish in the
 * background and must never delay or fail that move.
 */
export function scheduleThreadMemoryFold(userId: string, threadId: string, deps?: PersonaMemoryDeps): void {
  // A visitor-demo guest is a throwaway account: no durable persona, no spend on one.
  if (demoGuestScope()) return;
  void foldThreadIntoUserMemory(userId, threadId, deps).catch(() => {
    /* foldThreadIntoUserMemory already never throws; belt and braces */
  });
}

// ── Load for an ask ───────────────────────────────────────────────────────────

/** The rendered durableMemory block for this user, or undefined (no memory / any failure). */
export async function loadDurableMemoryBlock(
  userId: string | undefined,
  deps: Pick<PersonaMemoryDeps, "getUserMemory"> = {},
): Promise<string | undefined> {
  if (!userId) return undefined;
  try {
    const getUserMemory = deps.getUserMemory ?? (await import("./user-memory-store.js")).getUserMemory;
    const stored = await getUserMemory(userId);
    return stored ? renderDurableMemoryBlock(stored.persona) : undefined;
  } catch (err) {
    logger.warn({ err, userId }, "persona-memory: could not load durable memory — asking without it");
    return undefined;
  }
}

// ── The extraction call ───────────────────────────────────────────────────────

const stringList = { type: "array", items: { type: "string" } };

const PERSONA_UPDATE_SCHEMA = {
  type: "object",
  properties: {
    role: { type: "string", nullable: true },
    focusStores: stringList,
    focusTopics: stringList,
    preferences: stringList,
    notes: stringList,
    intent: { type: "string" },
  },
  required: ["role", "focusStores", "focusTopics", "preferences", "notes", "intent"],
};

/**
 * Five short lists and a line: under a thousand tokens at the prompt's own
 * limits (6 items × 100 characters each). 4,096 is a cap that cannot be
 * reached. The cap counts thought tokens (lib/gemini-reply.ts): measured
 * 27-Sep-2026 on gemini-3.6-flash, the old 1,024 with no thinking setting went
 * 950 on thinking and finished MAX_TOKENS with the JSON cut; the fold then
 * read "extraction-failed" and the user's memory was not written.
 */
const PERSONA_MAX_OUTPUT_TOKENS = 4096;

/**
 * Existing persona + thread digest → merged persona fields + the thread's
 * intent. One small call: both inputs are already compact, and the output
 * is a few short lists. The prompt asks for a MERGE — carry forward what
 * still holds, add what this thread showed, drop only what is contradicted
 * — and is explicit that a single question is not a durable fact.
 */
export async function extractPersonaUpdate(existing: UserPersona, digest: string): Promise<PersonaUpdate | null> {
  const prompt = [
    "You maintain a short, durable profile of ONE user of Munim, a retail-analytics assistant",
    `for ${businessSubject("an 11-store gifting chain in Bangalore")}. A conversation of theirs has just ended.`,
    "",
    "EXISTING PROFILE (JSON, may be empty):",
    JSON.stringify(
      {
        role: existing.role ?? null,
        focusStores: existing.focusStores,
        focusTopics: existing.focusTopics,
        preferences: existing.preferences,
        notes: existing.notes,
      },
      null,
      0,
    ),
    "",
    "THE CONVERSATION THAT JUST ENDED:",
    digest,
    "",
    "Return the UPDATED profile as JSON with exactly these keys:",
    '{"role": string|null, "focusStores": string[], "focusTopics": string[], "preferences": string[], "notes": string[], "intent": string}',
    "",
    "Rules:",
    "- MERGE, do not rebuild: keep every existing item that still holds; add only what this",
    "  conversation showed; remove an item only if this conversation contradicts it.",
    "- Durable facts only. One question about a store is not a focus store; asking about it",
    "  repeatedly, or saying it is theirs, is. A stated role or a stated preference counts once.",
    "- focusStores: store NAMES only (e.g. \"HSR Layout\"). focusTopics: metrics or themes",
    "  (e.g. \"dead stock\", \"revenue vs target\"). preferences: how they like numbers cut",
    "  (\"compares to same day last week\", \"wants weekly, not daily\").",
    "- Never record numbers, figures, or answers — only who the user is and how they ask.",
    "- intent: ONE line, what THIS conversation was for, in the past tense",
    "  (\"was checking HSR's weekend revenue against target\").",
    "- Keep every string under 100 characters; keep lists short (at most 6 items each).",
    "- Output the JSON only.",
  ].join("\n");

  // Kept for the catch: a reply that does not parse is logged with its finish
  // reason and thought tokens, which is what tells truncation from bad JSON.
  let response: GenResponse | undefined;
  try {
    response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: PERSONA_UPDATE_SCHEMA,
        maxOutputTokens: PERSONA_MAX_OUTPUT_TOKENS,
      },
    });
    const text = response.text?.trim();
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      logger.warn(
        { ...replyDiagnostics(response), maxOutputTokens: PERSONA_MAX_OUTPUT_TOKENS },
        "persona-memory: the reply was not a profile — memory left as it was",
      );
      return null;
    }
    const p = parsed as Record<string, unknown>;
    const list = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null);
    return {
      role: typeof p["role"] === "string" ? p["role"] : null,
      focusStores: list(p["focusStores"]),
      focusTopics: list(p["focusTopics"]),
      preferences: list(p["preferences"]),
      notes: list(p["notes"]),
      intent: typeof p["intent"] === "string" ? p["intent"] : null,
    };
  } catch (err) {
    logger.warn(
      { err, ...replyDiagnostics(response) },
      response ? "persona-memory: the reply was not JSON — memory left as it was" : "persona-memory: extraction call failed",
    );
    return null;
  }
}
