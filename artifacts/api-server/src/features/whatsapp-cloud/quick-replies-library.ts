/**
 * WhatsApp quick replies — the curated wording (docs/features/whatsapp-quick-replies.md).
 *
 * Three libraries, all static text, all pure:
 *
 *   STATIC_LIBRARY   instant replies to messages that need no Ask run
 *                    ("thanks", "what's the date", "are you a bot", ...)
 *   ACK_LIBRARY      the instant "got it, working on it" sent before Ask
 *                    starts, chosen by the kind of question
 *   HOLDING_LIBRARY  what a follow-up gets while an answer is still running
 *
 * WHICH entry applies is never decided here: TypeSafe Jev reads each entry's
 * `when` (quick-router.ts) — the founder's rule that the meaning of text is a
 * Jev judgement, not a code word list. Code only fills live values.
 *
 * FIGURES NEVER COME FROM HERE. No template contains a digit; the only live
 * values are today's date (IST, from code), the brand's name and the data-as-of
 * date. quick-replies.test.ts enforces it.
 */

export interface QuickReplyContext {
  /** The brand's display name, or null (the replies then say "your store"). */
  brand: string | null;
  /** Today in IST, e.g. "Thursday, 8 October 2026". */
  today: string;
  /** "7 Oct" — the brand's data-as-of date, or null when unknown. */
  dataAsOf: string | null;
}

export interface StaticEntry {
  id: string;
  /** When it applies — Jev's criterion for this option, verbatim. */
  when: string;
  /**
   * Reply variants. Placeholders: {brand}, {today}, {dataAsOf}. A variant whose
   * placeholder has no value is skipped. Empty = the entry is answered by an
   * existing code reply (greeting / help / capabilities) or by silence.
   */
  variants: string[];
  /** Answered by an existing handler instead of `variants`. */
  handledBy?: "greeting" | "help" | "capabilities";
  /**
   * While an answer is running: "silent" (an "ok" needs no reply mid-answer),
   * "nudge" (a "hello" there means "where's my answer": the holding reply), or
   * absent = the entry's own reply.
   */
  whileRunning?: "silent" | "nudge";
}

export const STATIC_LIBRARY: StaticEntry[] = [
  {
    id: "greeting",
    when: "Only a greeting or salutation with nothing else asked: 'hi munim', 'hello ji', 'namaste', 'gm', 'hey there', 'good morning sir'.",
    variants: [],
    handledBy: "greeting",
    whileRunning: "nudge",
  },
  {
    id: "how_are_you",
    when: "Small talk asking how the assistant is: 'how are you', 'kaise ho', 'how's it going', 'sab badhiya?'.",
    variants: [
      "Doing well, thanks for asking! What would you like to look at for {brand} today?",
      "All good here. Ask me anything about {brand}'s sales, products or customers.",
      "I'm good, thank you! Ready when you are.",
    ],
  },
  {
    id: "thanks",
    when: "Only thanks or appreciation for an answer: 'thank you', 'thanks', 'thx', 'shukriya', 'dhanyavaad', 'great, thanks', 'very helpful', 'superb'.",
    variants: [
      "You're welcome! Ask me anything else whenever you like.",
      "Glad that helped. I'm here when you need the next number.",
      "Happy to help!",
    ],
    whileRunning: "silent",
  },
  {
    id: "ok_ack",
    when: "Only an acknowledgement or reaction with no request: 'ok', 'okay', 'cool', 'got it', 'theek hai', 'hmm', 'achha', 'lol', 'nice', a thumbs-up.",
    variants: [
      "Sounds good. Send a question whenever you're ready.",
      "Okay! I'm here when you need me.",
      "Noted. Ask away any time.",
    ],
    whileRunning: "silent",
  },
  {
    id: "goodbye",
    when: "Only a goodbye or sign-off: 'bye', 'good night', 'talk later', 'chalo bye', 'see you', 'ttyl'.",
    variants: [
      "Bye for now! Message me any time you want a number.",
      "Talk soon. I'll be here when you need me.",
      "Good night! Ask me anything tomorrow.",
    ],
    whileRunning: "silent",
  },
  {
    id: "date_today",
    when: "Asks only today's date or day, not any store data: 'what's the date today', 'aaj kya date hai', 'what day is it', 'aaj kaunsa din hai'.",
    variants: [
      "Today is {today} (India time). {brand}'s data is complete up to {dataAsOf}.",
      "It's {today} (IST). My data for {brand} runs up to {dataAsOf}.",
      "Today is {today} (India time).",
    ],
  },
  {
    id: "what_do_you_do",
    when: "Asks what the assistant does or can do, in general, with no specific data request: 'what do you do', 'what can you do', 'what is munim', 'kya kar sakte ho', 'what is this'.",
    variants: [],
    handledBy: "capabilities",
  },
  {
    id: "who_are_you",
    when: "Asks who or what the assistant is: 'who are you', 'tum kaun ho', 'what's your name', 'who made you'.",
    variants: [
      "I'm {brand}'s analytics agent. I read the store's own data and answer questions about sales, products, customers and trends, right here on WhatsApp.",
      "{brand}'s analytics agent here. Ask me about sales, best sellers, slow movers, customers or why a number moved.",
    ],
  },
  {
    id: "are_you_bot",
    when: "Asks whether the assistant is a bot, an AI or a real person: 'are you a bot', 'is this AI', 'am I talking to a human', 'insaan ho ya machine'.",
    variants: [
      "Yes, I'm an automated assistant, an AI that reads {brand}'s data. Every figure I give comes from the store's own records.",
      "I'm an AI assistant, not a person. I answer from {brand}'s own data, so ask me anything about the store.",
    ],
  },
  {
    id: "help_usage",
    when: "Asks how to use the assistant or how it works: 'how do I use this', 'how does this work', 'kaise use karu', 'what should I ask', 'any tips'.",
    variants: [],
    handledBy: "help",
  },
  {
    id: "complaint_wrong",
    when: "Says only that a previous answer was wrong, unhelpful or confusing, without asking a new data question: 'that's wrong', 'galat hai', 'this doesn't make sense', 'not correct', 'bakwas'.",
    variants: [
      "Sorry about that. Tell me which figure looks off and what you expected, and I'll recheck it. I've also noted it for the team to review.",
      "Thanks for flagging it. Reply with the number that looks wrong and what you think it should be, and I'll look again. The team will review this one too.",
    ],
  },
  {
    id: "human",
    when: "Asks to talk to a human, a person, support or the team, or for a call: 'talk to a human', 'can I speak to someone', 'call me', 'connect me to support'.",
    variants: [
      "I'm an automated assistant, so I can't put you through to a person from here. Please reach out to whoever set up this agent for {brand}; they can bring the team in. I can still answer questions about the store's data right away.",
      "I can't connect you to a person from this chat. The best route is the colleague who set up your access; they can reach the team. Meanwhile, ask me anything about {brand}'s numbers.",
    ],
  },
];

/** The static entry by id, or undefined. */
export function staticEntry(id: string): StaticEntry | undefined {
  return STATIC_LIBRARY.find((e) => e.id === id);
}

/** Ack kinds Jev picks from (quick-router.ts `ack_kind`). */
export const ACK_KINDS = ["trend", "why", "ranking", "comparison", "lookup", "breakdown", "forecast", "general"] as const;
export type AckKind = (typeof ACK_KINDS)[number];

export const ACK_LIBRARY: Record<AckKind, { when: string; variants: string[] }> = {
  trend: {
    when: "How something moved over time: a trend, growth or decline, day by day or month by month.",
    variants: [
      "Got it, pulling the trend for you now. Give me about a minute.",
      "On it. Lining up the numbers over time; back in a minute or so.",
    ],
  },
  why: {
    when: "Why a number moved: a reason, a cause, what drove a rise or a fall.",
    variants: [
      "Good question. Digging into what drove it; this one takes a minute or so.",
      "On it. Checking what changed behind that number; give me a minute.",
    ],
  },
  ranking: {
    when: "A list or ranking: top, best, worst, slowest, which products or stores lead or lag.",
    variants: [
      "On it, putting that list together now. About a minute.",
      "Got it. Ranking them for you; back shortly.",
    ],
  },
  comparison: {
    when: "A comparison between periods, stores, channels or products.",
    variants: [
      "Got it, setting the two side by side. Give me a minute.",
      "On it. Comparing those now; back in about a minute.",
    ],
  },
  lookup: {
    when: "One figure for one period: how much, how many, what was the total.",
    variants: [
      "On it, fetching that number now.",
      "Got it. Looking that up; back in a moment.",
    ],
  },
  breakdown: {
    when: "A split or mix: by category, channel, store, payment mode or customer type.",
    variants: [
      "Got it, breaking that down for you. About a minute.",
      "On it. Splitting the numbers now; back shortly.",
    ],
  },
  forecast: {
    when: "What will happen: a forecast, projection, expected sales or a target.",
    variants: [
      "Got it. Working through the projection now; this one takes a minute or two.",
      "On it. Projections take a little longer, so give me a minute or two.",
    ],
  },
  general: {
    when: "Any other question about the store's data or what to do next.",
    variants: [
      "Got it, working on it now. Give me about a minute.",
      "On it. Checking the data; back in a minute or so.",
    ],
  },
};

/** What a follow-up gets while an answer is running. */
export type HoldingKind = "repeat" | "nudge" | "queued" | "queue_replaced" | "queued_next" | "cancelled" | "cancel_nothing" | "nudge_nothing" | "correction";

export const HOLDING_LIBRARY: Record<HoldingKind, string[]> = {
  // The same question again.
  repeat: [
    "Still working on that one. Give it another minute.",
    "Got it, it's the same question I'm on right now. The answer is coming shortly.",
    "Still on it, no need to resend. Almost there.",
  ],
  // "?", "hello??", "any update".
  nudge: [
    "Still working on your last question. Give it another minute.",
    "Almost there, thanks for waiting. A little longer.",
    "Still crunching the numbers. I'll send it the moment it's ready.",
  ],
  // A different question while one runs: it goes next (the queue-or-wait decision).
  queued: [
    "Noted. I'll take this one right after the answer I'm working on.",
    "Got it, that's next in line once the current answer is out.",
  ],
  queue_replaced: [
    "Noted. I'll answer this one next, in place of the question you sent before it.",
    "Got it, swapping that in as the next question.",
  ],
  // Sent just before the queued question starts.
  queued_next: [
    "Now on to your next question.",
    "Next up, your other question. Working on it now.",
  ],
  cancelled: [
    "Okay, I've dropped that question. Send a new one whenever you like.",
    "Stopped. Ask me something else any time.",
  ],
  cancel_nothing: [
    "Nothing is running right now. I only message you when you ask, so send a question whenever you like.",
  ],
  // A correction of the running question: the run is aborted and redone once
  // with the correction. Variants with {correction} echo the user's own short
  // text (correctionEcho); they are skipped when it is too long or empty.
  correction: [
    "Got it, redoing that with your change: “{correction}”.",
    "Got it, starting over with your correction now.",
    "Understood, I'll redo it with “{correction}” applied.",
    "Understood. I've stopped the earlier answer and am redoing it with your change.",
    "Okay, switching to “{correction}”. Redoing the answer now.",
    "Okay, redoing that with your correction. Give me about a minute.",
  ],
  // "any update?" with nothing running.
  nudge_nothing: [
    "I don't have a question in progress for you right now. Send me one and I'll get going.",
    "Nothing pending on my side at the moment. What would you like to know?",
  ],
};

// ── Rendering ────────────────────────────────────────────────────────────────

/** Longest correction text echoed back in a holding reply. */
export const CORRECTION_ECHO_MAX = 40;

/**
 * The user's correction, made safe to echo: WhatsApp formatting characters,
 * links and line breaks removed, whitespace collapsed, end punctuation
 * dropped. Null when nothing is left or it is longer than CORRECTION_ECHO_MAX
 * (the reply then uses a variant without the echo). It is the user's own
 * text, never a figure Munim computed.
 */
export function correctionEcho(text: string): string | null {
  const t = text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[*_~`“”"<>{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?,;:]+$/, "")
    .trim();
  if (!t || t.length > CORRECTION_ECHO_MAX) return null;
  return t;
}

/** Variant `n` of the correction holding reply, echoing the correction when it is short enough. */
export function correctionHolding(correction: string, n: number): string {
  const echo = correctionEcho(correction);
  const list = HOLDING_LIBRARY.correction.filter((v) => echo !== null || !v.includes("{correction}"));
  const v = list[((n % list.length) + list.length) % list.length]!;
  return echo === null ? v : v.replace("{correction}", echo);
}

const PLACEHOLDER = /\{(brand|today|dataAsOf)\}/g;

/** One variant with its live values, or null when one of its placeholders has no value. */
export function fill(template: string, ctx: QuickReplyContext): string | null {
  let missing = false;
  const out = template.replace(PLACEHOLDER, (_m, key: string) => {
    if (key === "brand") return ctx.brand?.trim() || "your store";
    if (key === "today") return ctx.today;
    const v = ctx.dataAsOf?.trim();
    if (!v) missing = true;
    return v ?? "";
  });
  return missing ? null : out;
}

/** The fillable variants of a list, in order. */
export function fillable(variants: string[], ctx: QuickReplyContext): string[] {
  return variants.map((v) => fill(v, ctx)).filter((v): v is string => v !== null);
}

/**
 * Pick variant `n` (rotating), so a repeat never reads the same twice running.
 * Null when nothing is fillable.
 */
export function pickVariant(variants: string[], ctx: QuickReplyContext, n: number): string | null {
  const list = fillable(variants, ctx);
  if (!list.length) return null;
  return list[((n % list.length) + list.length) % list.length]!;
}

/** Today in IST, e.g. "Thursday, 8 October 2026" — always from code, never a model. */
export function todayIst(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(now);
}
