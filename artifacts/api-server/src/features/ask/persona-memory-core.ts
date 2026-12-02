/**
 * Durable cross-thread memory ("persona") — the pure half.
 *
 * Everything here is data in, data out: the persona shape, the trivial-thread
 * rule, the digest handed to the extraction call, the code-side merge, and
 * the two renderings (one for the model, one for the user). No database, no
 * Gemini, so it is testable from a worktree with neither. The I/O half is
 * persona-memory.ts.
 *
 * What this is for (whatsapp-ask-munim-plan §7.1, D10): everything else Ask
 * remembers is per-thread. A user who asks about HSR Layout every day has to
 * say "HSR" every day, and a fresh thread starts cold. This is the one thing
 * that survives a thread ending — who the user is, what they keep asking
 * about, how they like their numbers cut, and what their last few
 * conversations were for.
 *
 * What it must NOT become: an assumption engine. The block rendered for the
 * model is explicitly scoped to resolving ambiguity ("my store", "the usual
 * comparison"), never to narrowing a question the user asked plainly. That
 * instruction is part of this module's contract, not prompt decoration — the
 * plan's own worry was "an eval showing it helps the planner rather than
 * biasing it".
 */

// ── Shape ─────────────────────────────────────────────────────────────────────

export interface RecentIntent {
  /** ISO timestamp of when the thread was folded (≈ when it ended). */
  at: string;
  /** One line: what that conversation was for. */
  intent: string;
}

export interface UserPersona {
  /** Stated or strongly implied role ("founder", "HSR Layout store manager"). */
  role?: string;
  /** Stores the user keeps coming back to. */
  focusStores: string[];
  /** Metrics / categories / questions they keep asking about. */
  focusTopics: string[];
  /** How they like numbers cut: date ranges, comparison windows, units. */
  preferences: string[];
  /** Other durable facts worth carrying ("prefers Hindi numerals in lakhs"). */
  notes: string[];
  /** Conversation-level persona: the last few threads' purposes, newest first. */
  recentIntents: RecentIntent[];
}

/** What the extraction call returns — the persona fields plus this thread's intent. */
export interface PersonaUpdate {
  role?: string | null;
  focusStores?: string[] | null;
  focusTopics?: string[] | null;
  preferences?: string[] | null;
  notes?: string[] | null;
  /** One line describing what the thread that just closed was for. */
  intent?: string | null;
}

// ── Limits ────────────────────────────────────────────────────────────────────
// The persona is rendered into EVERY ask, so it is capped hard: a block that
// grows without bound would quietly become the planner's biggest input.

export const PERSONA_LIMITS = {
  role: 120,
  item: 120,
  focusStores: 6,
  focusTopics: 8,
  preferences: 6,
  notes: 6,
  recentIntents: 3,
  intent: 160,
} as const;

/**
 * The trivial-thread threshold. A thread contributes to memory only if, since
 * it was last folded, it gained at least this many messages AND at least one
 * of them is a Munim turn carrying a real answer payload — i.e. the planner
 * actually ran. 4 = two full question/answer exchanges: the smallest thread
 * that can show a pattern rather than a one-off. Greeting/help/new replies
 * never create a DM thread at all (they are answered in code before any
 * thread exists), and a failed ask is never persisted as a Munim turn, so
 * both are excluded by construction rather than by special-casing.
 */
export const MEMORY_MIN_NEW_MESSAGES = 4;

/** How much of each message the digest keeps when a thread has no summary yet. */
const DIGEST_USER_CHARS = 300;
const DIGEST_MUNIM_CHARS = 200;
const DIGEST_MAX_TAIL = 12;

// ── Helpers ───────────────────────────────────────────────────────────────────

export function emptyPersona(): UserPersona {
  return { focusStores: [], focusTopics: [], preferences: [], notes: [], recentIntents: [] };
}

const clean = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
};

/** Trim, cap length, drop blanks, dedupe case-insensitively, cap count. Order preserved. */
function cleanList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of v) {
    const s = clean(item, PERSONA_LIMITS.item);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/** Coerce whatever is in the jsonb column into a well-formed persona. */
export function normalizePersona(raw: unknown): UserPersona {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const intents = Array.isArray(r["recentIntents"]) ? r["recentIntents"] : [];
  return {
    ...(clean(r["role"], PERSONA_LIMITS.role) ? { role: clean(r["role"], PERSONA_LIMITS.role) } : {}),
    focusStores: cleanList(r["focusStores"], PERSONA_LIMITS.focusStores),
    focusTopics: cleanList(r["focusTopics"], PERSONA_LIMITS.focusTopics),
    preferences: cleanList(r["preferences"], PERSONA_LIMITS.preferences),
    notes: cleanList(r["notes"], PERSONA_LIMITS.notes),
    recentIntents: intents
      .map((i) => {
        const o = (i && typeof i === "object" ? i : {}) as Record<string, unknown>;
        const intent = clean(o["intent"], PERSONA_LIMITS.intent);
        const at = typeof o["at"] === "string" && !Number.isNaN(Date.parse(o["at"])) ? o["at"] : undefined;
        return intent && at ? { at, intent } : null;
      })
      .filter((i): i is RecentIntent => i !== null)
      .slice(0, PERSONA_LIMITS.recentIntents),
  };
}

export function isEmptyPersona(p: UserPersona): boolean {
  return (
    !p.role &&
    p.focusStores.length === 0 &&
    p.focusTopics.length === 0 &&
    p.preferences.length === 0 &&
    p.notes.length === 0 &&
    p.recentIntents.length === 0
  );
}

// ── Should this thread be folded at all? ──────────────────────────────────────

export interface FoldableMessage {
  role: string;
  text: string;
  answer?: unknown;
}

/**
 * The trivial-thread gate (see MEMORY_MIN_NEW_MESSAGES). `foldedCount` is
 * conversation_thread.memory_folded_message_count — only messages after it
 * count, so re-leaving an already-folded thread costs nothing unless it grew.
 */
export function shouldFoldThread(messages: FoldableMessage[], foldedCount: number): boolean {
  const fresh = messages.slice(Math.max(0, foldedCount));
  if (fresh.length < MEMORY_MIN_NEW_MESSAGES) return false;
  return fresh.some((m) => m.role === "munim" && m.answer !== null && m.answer !== undefined);
}

// ── Digest — the extraction call's input ──────────────────────────────────────

export interface ThreadDigestInput {
  /** The thread's rolling summary, if it grew long enough to have one. */
  summary: string | null | undefined;
  /** How many messages (oldest first) that summary covers. */
  summarizedMessageCount: number;
  messages: FoldableMessage[];
  /** The thread's context label ("Board: Inventory & Cash"), if any. */
  contextLabel?: string | null;
}

/**
 * The compact representation of a closed thread. The rolling summary is
 * already the cheap compressed form, so it is used as-is; the messages it
 * does not yet cover (at most the widened verbatim window, ~11) ride along
 * truncated — user turns kept fuller than Munim turns, because a persona is
 * about what the user asks, not what Munim answered. A short thread with no
 * summary is therefore still a small input, never a re-read of everything.
 */
export function buildThreadDigest(input: ThreadDigestInput): string {
  const lines: string[] = [];
  if (input.contextLabel) lines.push(`Opened from: ${input.contextLabel}`);
  if (input.summary?.trim()) {
    lines.push("SUMMARY OF THE CONVERSATION:", input.summary.trim());
  }
  const tail = input.messages.slice(Math.max(0, input.summarizedMessageCount)).slice(-DIGEST_MAX_TAIL);
  if (tail.length) {
    lines.push(input.summary?.trim() ? "MOST RECENT MESSAGES (after the summary):" : "MESSAGES:");
    for (const m of tail) {
      const isUser = m.role === "user";
      const max = isUser ? DIGEST_USER_CHARS : DIGEST_MUNIM_CHARS;
      const text = m.text.replace(/\s+/g, " ").trim();
      lines.push(`${isUser ? "User" : "Munim"}: ${text.length > max ? `${text.slice(0, max - 1)}…` : text}`);
    }
  }
  return lines.join("\n");
}

// ── Merge ─────────────────────────────────────────────────────────────────────

/**
 * Code-side merge of the extraction call's output into the stored persona.
 *
 * The model already saw the existing persona and was asked to return the
 * MERGED lists (that is what makes stale facts decay — it can leave one out).
 * What code guarantees on top, because a model is not reliable about it:
 *
 *   - a field the model omitted or emptied falls back to the existing value,
 *     so one thread that never mentioned stores cannot wipe the store list;
 *   - every list is deduped and capped (PERSONA_LIMITS);
 *   - the recent-intent ring is code-managed: newest first, fixed length,
 *     never something the model rewrites.
 */
export function applyPersonaUpdate(existing: UserPersona, update: PersonaUpdate, now: Date): UserPersona {
  const base = normalizePersona(existing);
  const role = clean(update.role, PERSONA_LIMITS.role) ?? base.role;
  const pick = (fresh: unknown, prior: string[], max: number): string[] => {
    const cleaned = cleanList(fresh, max);
    return cleaned.length > 0 ? cleaned : prior;
  };
  const intent = clean(update.intent, PERSONA_LIMITS.intent);
  const recentIntents = intent
    ? [{ at: now.toISOString(), intent }, ...base.recentIntents].slice(0, PERSONA_LIMITS.recentIntents)
    : base.recentIntents;
  return {
    ...(role ? { role } : {}),
    focusStores: pick(update.focusStores, base.focusStores, PERSONA_LIMITS.focusStores),
    focusTopics: pick(update.focusTopics, base.focusTopics, PERSONA_LIMITS.focusTopics),
    preferences: pick(update.preferences, base.preferences, PERSONA_LIMITS.preferences),
    notes: pick(update.notes, base.notes, PERSONA_LIMITS.notes),
    recentIntents,
  };
}

// ── Renderings ────────────────────────────────────────────────────────────────

const dayLabel = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
};

/**
 * The block the model sees (AskOptions.durableMemory). Undefined when there
 * is nothing to say, so an empty persona costs zero prompt tokens.
 *
 * The closing instruction is the anti-bias contract: memory disambiguates,
 * it never narrows. "How did we do yesterday?" must stay a network question
 * even for a user who asks about one store every day.
 */
export function renderDurableMemoryBlock(persona: UserPersona): string | undefined {
  const p = normalizePersona(persona);
  if (isEmptyPersona(p)) return undefined;
  const lines: string[] = ["WHAT MUNIM REMEMBERS ABOUT THIS USER (durable, from past conversations)"];
  if (p.role) lines.push(`- Role: ${p.role}`);
  if (p.focusStores.length) lines.push(`- Stores they keep asking about: ${p.focusStores.join(", ")}`);
  if (p.focusTopics.length) lines.push(`- Topics they keep asking about: ${p.focusTopics.join(", ")}`);
  if (p.preferences.length) lines.push(`- How they like numbers cut: ${p.preferences.join("; ")}`);
  if (p.notes.length) lines.push(`- Also: ${p.notes.join("; ")}`);
  if (p.recentIntents.length) {
    lines.push(
      `- Recent conversations were for: ${p.recentIntents
        .map((i) => `${dayLabel(i.at) ? `(${dayLabel(i.at)}) ` : ""}${i.intent}`)
        .join("; ")}`,
    );
  }
  lines.push(
    "",
    "Use this ONLY to resolve genuine ambiguity — which store \"my store\" means, which",
    "comparison \"the usual\" is, what \"that pulse\" refers to. It is background, not scope:",
    "narrow to a remembered store ONLY when the question itself points at one without",
    "naming it (\"my store\", \"our numbers\", \"the usual\"). A question with no such pointer",
    "(\"how did we do yesterday?\", \"revenue vs last week\", \"which stores are behind?\") is",
    "about the whole network exactly as asked, never narrowed to these stores or topics,",
    "and keeps its normal comparisons. Do not mention this memory unless the user asks",
    "what you remember.",
  );
  return lines.join("\n");
}

/** Plain-language rendering for "what do you remember about me?". */
export function renderPersonaForUser(persona: UserPersona): string {
  const p = normalizePersona(persona);
  if (isEmptyPersona(p)) {
    return "I don't remember anything about you yet — I learn from conversations once they finish. Ask me a few things and check back.";
  }
  const lines: string[] = ["Here's what I remember about you:"];
  if (p.role) lines.push(`• Role: ${p.role}`);
  if (p.focusStores.length) lines.push(`• Stores you ask about: ${p.focusStores.join(", ")}`);
  if (p.focusTopics.length) lines.push(`• Topics you ask about: ${p.focusTopics.join(", ")}`);
  if (p.preferences.length) lines.push(`• How you like numbers: ${p.preferences.join("; ")}`);
  if (p.notes.length) lines.push(`• Also: ${p.notes.join("; ")}`);
  if (p.recentIntents.length) {
    lines.push("• Recent conversations:");
    for (const i of p.recentIntents) lines.push(`   – ${dayLabel(i.at) ? `${dayLabel(i.at)}: ` : ""}${i.intent}`);
  }
  lines.push("", "I only use this to work out what you mean when a question is ambiguous. Send *forget me* to clear it.");
  return lines.join("\n");
}
