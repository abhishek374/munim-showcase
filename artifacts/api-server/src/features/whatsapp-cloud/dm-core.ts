/**
 * The DM handler's decisions, with no I/O.
 *
 * Split out from dm-handler.ts so the two rules that actually matter — who is
 * allowed to reach the LLM, and which thread a message lands in — are testable
 * without a database, a Gemini key or a WhatsApp number (worktree rule: pure
 * tests must not import the DB stores).
 */

/** The conversation `contextKind` every DM thread carries. Also the value
 *  conversation-store's history rail filters on (plan Q7). */
export const DM_CONTEXT_KIND = "whatsapp-dm";

/**
 * How long a DM thread may sit idle before the next message starts a fresh
 * one.
 *
 * The concern this answers (plan §11) is an unbounded perpetual thread. The
 * rolling summary already bounds the PROMPT regardless of thread age, so this
 * is about conversational sense rather than cost: a question sent long after
 * the last one is a new topic, and inheriting "what we were just looking at"
 * from it would be actively wrong. 72 hours (founder direction, 2026-09-05,
 * widened from an initial 24h) — long enough to survive a normal weekend gap
 * without losing thread, short enough that a genuinely stale conversation
 * still starts fresh. Independent of WhatsApp's own 24h free-form messaging
 * window: that policy gates whether the BUSINESS can send an unprompted
 * message, not how long our own thread-continuity window runs — every reply
 * here follows an inbound message within seconds regardless of this value.
 */
export const DEFAULT_THREAD_IDLE_MS = 72 * 60 * 60 * 1000;

// ── Sender policy ─────────────────────────────────────────────────────────────

export type SenderVerdict =
  | { kind: "allowed"; userId: string }
  /** Q6 is UNANSWERED. This is the conservative default, not a decision. */
  | { kind: "ignore"; reason: "not-allowlisted" };

/**
 * What to do about an inbound sender.
 *
 * OPEN QUESTION Q6 (whatsapp-ask-munim-plan §10) — "what should the bot do
 * about numbers that are not on the allowlist?" — has NOT been answered by the
 * founder. Until it is, this returns "ignore" with no reply, which is the
 * conservative reading for three reasons:
 *
 *   - A reply confirms to any stranger that this number runs an automated
 *     analytics bot, which is information the business has not chosen to
 *     publish.
 *   - Auto-replying to arbitrary inbound numbers is exactly the pattern Meta's
 *     messaging-policy review looks at, and Q8 (whether app review is needed
 *     at all) is also still open — silence cannot make that worse.
 *   - Silence is reversible. If the founder decides an unknown number should
 *     get "this number isn't linked to a Munim account", that is a small
 *     change here; un-sending replies already delivered is not.
 *
 * The plan's own §4.3 sketch (reply once, then 24h silence) is the likely
 * final answer — deliberately NOT implemented, because picking it would look
 * like the question had been settled.
 */
export function classifySender(identity: { userId: string } | null): SenderVerdict {
  if (!identity) return { kind: "ignore", reason: "not-allowlisted" };
  return { kind: "allowed", userId: identity.userId };
}

// ── Thread routing ────────────────────────────────────────────────────────────

export type ThreadDecision =
  | { kind: "continue"; threadId: string }
  | { kind: "new"; reason: "no-thread" | "idle" | "user-requested" };

export interface ThreadDecisionInput {
  activeThreadId: string | null;
  lastMessageAt: Date | null;
  now: Date;
  /** The user typed a start-over command this turn. */
  userRequestedNew: boolean;
  idleMs?: number;
}

/**
 * Which thread this message belongs to.
 *
 * Deterministic and in code, never the model's judgment — the same principle
 * as parseSkillSaveAsk in the web route. A user who says "start over" must get
 * a clean slate every time, not whenever an LLM agrees that is what they meant.
 */
export function decideThread(input: ThreadDecisionInput): ThreadDecision {
  if (input.userRequestedNew) return { kind: "new", reason: "user-requested" };
  if (!input.activeThreadId) return { kind: "new", reason: "no-thread" };

  const idleMs = input.idleMs ?? DEFAULT_THREAD_IDLE_MS;
  const last = input.lastMessageAt;
  // A pointer with no timestamp is a row written before this column existed or
  // an interrupted write. Continuing is the safer read: it keeps the user's
  // context, and the next message stamps the time.
  if (!last) return { kind: "continue", threadId: input.activeThreadId };

  const elapsed = input.now.getTime() - last.getTime();
  if (elapsed > idleMs) return { kind: "new", reason: "idle" };

  return { kind: "continue", threadId: input.activeThreadId };
}

// ── Commands ──────────────────────────────────────────────────────────────────

export type DmCommand = "new" | "help" | "greeting" | "memory" | "forget" | "capabilities";

/**
 * The handful of phrases handled in code rather than sent to the planner.
 *
 * English only (plan Q10, answered): no Hindi/Hinglish synonyms at this stage.
 * The list is short and exact-match on purpose — a fuzzy match would swallow
 * legitimate questions ("what's new in sales this week" is a question, not a
 * reset), and the cost of missing a command is that the user gets an answer to
 * it, while the cost of a false positive is losing their conversation. Same
 * reasoning extends to greetings: a plain "hi" sent straight to the planner
 * produced a full data digest (no history, no question — the planner's own
 * fallback for an empty ask), which reads as the bot ignoring the greeting
 * entirely. A garbled non-word greeting ("ho" for a mistyped "hi") is NOT
 * matched here, on purpose — the exact-match discipline that protects real
 * questions cuts both ways.
 */
export function parseDmCommand(text: string): DmCommand | null {
  // Trailing punctuation is stripped so "help?" / "what do you remember about
  // me?" still match exactly — the words are still required to be exact.
  const t = text.trim().toLowerCase().replace(/[.!?]+$/, "");
  if (t === "new" || t === "/new" || t === "reset" || t === "start over" || t === "new chat") return "new";
  if (t === "help" || t === "/help") return "help";
  // Durable memory visibility (whatsapp-ask-munim-plan §7.1: "what do you
  // remember about me?"). Answered from the stored persona in code — no LLM.
  if (
    t === "memory" ||
    t === "/memory" ||
    t === "what do you remember" ||
    t === "what do you remember about me" ||
    t === "what do you know about me"
  ) {
    return "memory";
  }
  if (t === "forget me" || t === "/forget" || t === "forget everything about me") return "forget";
  if (isCapabilitiesQuestion(t)) return "capabilities";
  if (
    t === "hi" ||
    t === "hii" ||
    t === "hiii" ||
    t === "hey" ||
    t === "heyy" ||
    t === "hello" ||
    t === "hola" ||
    t === "yo" ||
    t === "sup" ||
    t === "good morning" ||
    t === "good afternoon" ||
    t === "good evening"
  ) {
    return "greeting";
  }
  return null;
}

/**
 * d2c's WhatsApp-page verification message, exactly: "hi, code K7M2QX"
 * (d2c apps/api/src/features/whatsapp/phone.ts, verifyText). This is OUR OWN
 * generated text, matched structurally: "hi", a comma, "code", then six
 * characters from d2c's code alphabet (no look-alikes 0/O, 1/I/L). Only case
 * and spacing may vary. Returns the code (upper-cased), or null.
 *
 * A known sender's message in this format must never reach Ask (8-Oct: the
 * planner read "7Z6ZHF" as a discount code and spent an LLM call on it).
 */
const D2C_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const D2C_VERIFY_RE = /^\s*hi\s*,\s*code\s+([a-z0-9]{6})\s*$/i;

export function d2cVerifyCode(text: string): string | null {
  const m = D2C_VERIFY_RE.exec(text);
  if (!m) return null;
  const code = m[1]!.toUpperCase();
  return [...code].every((c) => D2C_CODE_ALPHABET.includes(c)) ? code : null;
}

/**
 * "Do you have access to web?" / "What can you see?" — answered in code
 * from capabilities.json (4-Oct: the model answered it from a prompt line
 * that claimed inventory and web sessions the brand does not have).
 *
 * Narrow on purpose, like the rest of this parser: the whole message must be
 * the access question (an optional "hi" in front), and anything naming a
 * window or a ranking ("can you see sales last week") is a data question and
 * goes to the planner. `t` is already lower-cased and stripped of trailing
 * punctuation.
 */
const GREETING_LEAD = /^(?:(?:hi+|hey+|hello|hola|yo|good (?:morning|afternoon|evening))[\s,!.]+)?/;
const ACCESS_RE =
  /^(?:do|can) you (?:have access to|access|see|get|read|have)\b|^what (?:data )?(?:can|do) you (?:see|access|have(?: access to)?|read|cover)\b|^what can you do\b|^what data do you have\b|^what do you have access to\b|^are you (?:connected|linked) to\b/;
const DATA_QUESTION_RE =
  /\b(?:yesterday|today|last|this|week|month|year|top|best|worst|trend|compare|why|how much|how many)\b|\d/;

export function isCapabilitiesQuestion(t: string): boolean {
  const rest = t.replace(GREETING_LEAD, "").trim();
  if (rest.length > 80 || !ACCESS_RE.test(rest)) return false;
  return !DATA_QUESTION_RE.test(rest);
}

/**
 * The brand's own introduction, built by the handler from capabilities.json
 * (capability-honesty.ts). Null in legacy mode: the fixed texts below stand.
 */
export interface BrandIntro {
  brandName: string | null;
  /** "I have pilotstore's online store data: … I can't see …" */
  sentence: string;
  /** Questions this brand's data can answer — sent as a tappable list. */
  suggestions: string[];
  /** What the brand's data can answer, one word each ("sales", "products", …) — the greeting's list. */
  areas?: string[] | null;
}

/**
 * Brand mode's greeting is welcome.ts (the one standard greeting, 8-Oct-2026:
 * "<Brand>'s analytics agent", never "Munim"). Legacy mode keeps GREETING_TEXT
 * below.
 */

/** The answer to an access question. Brand mode only (the handler sends legacy ones to the planner). */
export function capabilitiesText(intro: BrandIntro): string {
  return `Yes — ${intro.sentence}\n\nAsk me about any of that in plain English and I'll pull the real numbers.`;
}

export function helpText(intro: BrandIntro | null): string {
  if (!intro) return HELP_TEXT;
  return (
    `${intro.sentence} Ask me about any of it in plain English, and I'll run the numbers.\n\n` +
    "I remember the conversation, so follow-ups like _“and last week?”_ work.\n\n" +
    "Send *new* to start a fresh conversation, *memory* to see what I remember about you, " +
    "or *forget me* to clear it."
  );
}

export const HELP_TEXT =
  "Ask me anything about your business data — sales, stores, inventory, drops — " +
  "in plain English, and I'll run the numbers.\n\n" +
  "I remember the conversation, so follow-ups like _“and last week?”_ work.\n\n" +
  "Send *new* to start a fresh conversation, *memory* to see what I remember about you, " +
  "or *forget me* to clear it.";

// ── Voice notes ───────────────────────────────────────────────────────────────

/**
 * How much of a transcript is echoed back before the answer.
 *
 * The echo exists because a mis-heard voice note otherwise produces a
 * confidently wrong answer to a question the user never asked, with nothing on
 * screen to explain it — the single worst failure mode of this feature. Seeing
 * what Munim heard makes that self-diagnosing, and doubles as an instant
 * acknowledgement while the (much slower) answer is still being worked out.
 *
 * Truncated because a three-minute ramble echoed in full would push the real
 * answer off the screen; the head of a transcript is enough to spot a
 * misreading.
 */
const HEARD_ECHO_MAX_CHARS = 400;

/** The "this is what I heard" line that precedes a voice note's answer. */
export function heardEchoText(transcript: string): string {
  const clean = transcript.replace(/\s+/g, " ").trim();
  const shown =
    clean.length > HEARD_ECHO_MAX_CHARS ? `${clean.slice(0, HEARD_ECHO_MAX_CHARS).trimEnd()}…` : clean;
  return `_Heard: “${shown}”_`;
}

/**
 * The three honest replies for a voice note that could not be answered.
 *
 * All three are sent ONLY to a resolved, allowlisted sender. Q6's
 * silence-for-strangers rule is decided before any of this runs, and for the
 * opposite reason: a stranger gets nothing because they are owed nothing,
 * while a recognised user just held a mic button and is watching the chat —
 * silence there reads as broken, not as discretion.
 */
export const AUDIO_UNAVAILABLE_TEXT =
  "I couldn't fetch that voice note — WhatsApp didn't hand it over. " +
  "Could you send it again, or type the question out?";

export const AUDIO_TOO_LARGE_TEXT =
  "That clip is too long for me to listen to. " +
  "Could you send a shorter one, or type the question out?";

export const AUDIO_UNCLEAR_TEXT =
  "I couldn't make that one out. " +
  "Could you record it again somewhere quieter, or send it as text?";

// ── Photos ────────────────────────────────────────────────────────────────────

/**
 * The question a photo sent with NO caption is treated as asking.
 *
 * JUDGMENT CALL (2026-09-05). A captionless photo could have been refused
 * ("what would you like to know about it?"), which is the cheapest and most
 * literal reading — the user did not, in words, ask anything. It is rejected
 * for the same reason the greeting branch exists: a WhatsApp user who sends a
 * photo has already done the thing they think of as asking, and answering a
 * question with a question reads as the bot stalling. It also costs an extra
 * round trip on a channel where each one is a notification.
 *
 * So a bare photo IS a question, and this is it. Two halves, both deliberate:
 * "what does this show" gets the reading confirmed back (a misread is then
 * obvious rather than buried), and "anything I should know" is what actually
 * invites Munim to connect the photo to the business's own numbers instead of
 * stopping at a description. Phrased as the USER's words rather than an
 * instruction to the model, because that is what it is standing in for.
 */
export const IMPLICIT_IMAGE_QUESTION =
  "What does this photo show, and is there anything in it I should know about?";

/**
 * Caption + what Munim saw -> the one question string the pipeline answers.
 *
 * Composed in CODE, not by the model, for the same reason parseDmCommand is:
 * what the user is asking is not a thing to be inferred on their behalf. A
 * caption is taken at its word and carried verbatim; only when there is none
 * does the implicit question stand in for it.
 *
 * The reading is appended as a bracketed note rather than merged into the
 * question, so the planner can tell the user's words from Munim's own
 * description of the picture. The note also names the photo explicitly,
 * because the answer model DOES receive the pixels (the handler attaches them)
 * and the two must agree that there is exactly one photo in play.
 *
 * A consequence worth stating: a photo captioned "new" or "hi" is a photo, not
 * a command — parseDmCommand matches the whole trimmed string exactly, and the
 * appended note means it never can. That is the intended reading. Someone who
 * attaches a picture to the word "new" is showing you something.
 */
export function composeImageQuestion(caption: string | undefined, seen: string): string {
  const asked = caption?.trim() ? caption.trim() : IMPLICIT_IMAGE_QUESTION;
  return `${asked}\n\n[Attached photo — what can be seen in it: ${seen}]`;
}

/**
 * The "this is what I'm looking at" line that precedes a photo's answer.
 *
 * JUDGMENT CALL (2026-09-05): the audio echo DOES translate to images, but its
 * CONTENT inverts. heardEchoText replays the user's own input back to them,
 * because a voice note is ephemeral and they cannot check what they said. A
 * photo is not ephemeral — it is sitting in the chat above, and echoing it
 * back would be pure noise.
 *
 * What the user cannot see is what MUNIM made of it, and that is the same
 * failure mode the audio echo was built for: a misread photo (a ₹450 tag read
 * as ₹150, the wrong shelf, a column header attached to the wrong numbers)
 * otherwise produces a confidently wrong answer with nothing on screen to
 * explain it. So the echo stays, and carries the reading instead of the input.
 * It doubles as the instant acknowledgement while the much slower answer runs.
 *
 * Truncated for the same reason as the transcript echo: a dense screenshot's
 * full reading would push the real answer off the screen, and the head of it
 * is enough to spot a misreading.
 */
const SEEN_ECHO_MAX_CHARS = 400;

export function seenEchoText(seen: string): string {
  const clean = seen.replace(/\s+/g, " ").trim();
  const shown =
    clean.length > SEEN_ECHO_MAX_CHARS ? `${clean.slice(0, SEEN_ECHO_MAX_CHARS).trimEnd()}…` : clean;
  return `_Looking at: ${shown}_`;
}

/**
 * The three honest replies for a photo that could not be answered.
 *
 * Sent ONLY to a resolved, allowlisted sender — Q6's silence-for-strangers
 * rule is decided before any of this runs, exactly as for voice notes.
 *
 * Worded around what the user can act on: send it again, send a better one, or
 * type it out. "Couldn't open it" and "couldn't make sense of it" are kept
 * apart because the fix genuinely differs — the first is ours to retry, the
 * second needs a clearer photo.
 */
export const IMAGE_UNAVAILABLE_TEXT =
  "I couldn't open that image — WhatsApp didn't hand it over. " +
  "Could you send it again, or type the question out?";

export const IMAGE_TOO_LARGE_TEXT =
  "That image is too big for me to open. " +
  "Could you send a smaller one, or type the question out?";

export const IMAGE_UNCLEAR_TEXT =
  "I couldn't make sense of that image. " +
  "Could you send a clearer one, or type out what you'd like to know?";

export const GREETING_TEXT =
  "Hi, I'm Munim — your analytics assistant for web. Ask me anything about " +
  "your stores, sales, inventory, or drops in plain English and I'll pull the real " +
  "numbers.\n\n" +
  "A few things you could ask:\n" +
  "• How did we do yesterday?\n" +
  "• Which stores are behind on their targets?\n" +
  "• What's tied up in dead stock?\n\n" +
  "I remember our conversation, so follow-ups like _“and last week?”_ work too. " +
  "Send *new* anytime to start fresh.";
