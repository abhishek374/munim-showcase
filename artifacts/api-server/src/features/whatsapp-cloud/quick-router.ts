/**
 * WhatsApp quick replies — which route a message takes (WA_QUICK_REPLIES,
 * docs/features/whatsapp-quick-replies.md).
 *
 * ONE TypeSafe Jev request per inbound message (jev-client.ts: pinned model,
 * shared circuit breaker, ~0.5 s, input-priced) asks:
 *
 *   route            choice — a data question, a status nudge, a cancel, one
 *                    static-library entry, or "other"
 *   is_data_question noul  — does it ask for ANY store data / figure / reason?
 *                    The veto: at or above DQ_VETO no canned reply is sent,
 *                    whatever `route` says
 *   ack_kind         choice — which acknowledgement fits (trend, why, ...)
 *   same_as_pending  noul  — only while an answer is running: is it the same
 *                    question again?
 *
 * While an answer is running, `route` also offers `correction`: the message
 * changes the running question ("I meant last month", "only for socks") rather
 * than asking a new one. With nothing running the option is not offered, so a
 * correction-like message goes to Ask with the thread's context, as before.
 *
 * Code then decides with per-route thresholds (`decide`). Unsure = Ask: a wrong
 * canned reply is worse than a slow correct answer.
 *
 * Jev failing (no key, breaker open, timeout, HTTP error) → the same questions,
 * once, on flash-lite with structured output; both failing → Ask. The gemini
 * client is imported lazily, so this module loads without a key.
 */
import { askJev, jevUnavailableReason, JEV_MODEL, type JevAnswer, type JevQuestion } from "../ask/jev-client.js";
import { usageFromResponse, type LlmUsage } from "../ask/llm-usage.js";
import { ACK_KINDS, ACK_LIBRARY, STATIC_LIBRARY, type AckKind } from "./quick-replies-library.js";

/** The flag. Default off; "on" / "1" / "true" turn it on. Read per call. */
export function quickRepliesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.WA_QUICK_REPLIES?.trim().toLowerCase();
  return v === "on" || v === "1" || v === "true";
}

/** Jev's timeout for this call: the acknowledgement must go out within ~2 s of receipt. */
export const QUICK_JEV_TIMEOUT_MS = Math.max(200, Number(process.env.WA_QUICK_JEV_TIMEOUT_MS) || 1500);
export const QUICK_FALLBACK_TIMEOUT_MS = Math.max(200, Number(process.env.WA_QUICK_FALLBACK_TIMEOUT_MS) || 2500);
export const QUICK_FALLBACK_MODEL = process.env.WA_QUICK_FALLBACK_MODEL?.trim() || "gemini-3.5-flash-lite";

/**
 * Thresholds, set on eval/wa-quick-replies (see the doc for the sweep).
 *   STATIC_MIN   P(route = that entry) needed for a canned reply
 *   DQ_VETO      P(is_data_question) at or above which nothing is canned
 *   STATUS_MIN   P(route = status_check) for a holding / nothing-pending reply
 *   CANCEL_MIN   P(route = cancel)
 *   SAME_MIN     P(same_as_pending) for "same question again"
 *   CORRECTION_MIN P(route = correction) for "redo the running question with
 *                this change"; below it a data question is queued (a stale but
 *                correct answer is safer than a wrongly merged one)
 */
export const THRESHOLDS = {
  STATIC_MIN: Number(process.env.WA_QUICK_STATIC_MIN) || 0.6,
  DQ_VETO: Number(process.env.WA_QUICK_DQ_VETO) || 0.3,
  STATUS_MIN: Number(process.env.WA_QUICK_STATUS_MIN) || 0.5,
  CANCEL_MIN: Number(process.env.WA_QUICK_CANCEL_MIN) || 0.6,
  SAME_MIN: Number(process.env.WA_QUICK_SAME_MIN) || 0.6,
  CORRECTION_MIN: Number(process.env.WA_QUICK_CORRECTION_MIN) || 0.7,
};

/** The non-static route options. */
export const ROUTE_DATA = "data_question";
export const ROUTE_STATUS = "status_check";
export const ROUTE_CANCEL = "cancel";
/** Only while an answer is running: the message corrects or redirects the running question. */
export const ROUTE_CORRECTION = "correction";
export const ROUTE_OTHER = "other";

export interface RouteScores {
  /** P per route option (data_question, status_check, cancel, static ids, other). */
  route: Record<string, number>;
  /** P(is a data question). */
  dataQuestion: number;
  ackKind: AckKind;
  /** P(same question as the pending one); null when nothing is pending. */
  sameAsPending: number | null;
  checker: "jev" | "fallback";
}

export interface RouteCall {
  scores: RouteScores | null;
  /** Ledger rows (Jev, and the fallback when it ran). */
  usage: LlmUsage[];
  ms: number;
  /** Why no scores, when null. */
  failure?: string;
}

export interface RouteInput {
  message: string;
  /** The question still being answered, or null. */
  pending: string | null;
}

// ── The Jev request ──────────────────────────────────────────────────────────

const ASSISTANT =
  "Munim, a WhatsApp assistant that answers a retail store owner's questions about their own business data (sales, orders, products, stores, customers, trends). Users write in English, Hindi or Hinglish, often with typos.";

/** `pending` = an answer is running: only then is `correction` an option. */
export function routeCriteria(pending = false): Record<string, string> {
  const c: Record<string, string> = {
    [ROUTE_DATA]:
      "The message asks for, or about, the store's business data or analysis — sales, orders, products, stock, customers, stores, a trend, a reason, a comparison, a list, a forecast or advice from the data — in any language, even one word like 'sales?' or mixed with a greeting or thanks.",
    [ROUTE_STATUS]:
      "The message only checks on or nudges about an answer the user is waiting for: '?', 'hello??', 'any update', 'kitna time lagega', 'still there?', 'waiting'.",
    [ROUTE_CANCEL]: "The message asks to stop, cancel or drop the question being worked on: 'cancel', 'stop', 'rehne do', 'never mind', 'leave it'.",
  };
  if (pending) {
    c[ROUTE_CORRECTION] =
      "The message corrects or redirects pending_question itself, so the user no longer wants pending_question answered as asked: it changes its period, product, store, channel, metric or split, or says 'no, I meant…' — 'I meant last month', 'only for socks', 'make it September', 'nahi, GoKwik wala', 'by channel please', 'no, do this instead: …'. NOT a correction: a follow-up that wants another answer as well ('and last week?', 'what about indiranagar', 'also show refunds', 'compare with august'), or a new question that stands on its own — those are data_question.";
  }
  for (const e of STATIC_LIBRARY) c[e.id] = e.when;
  c[ROUTE_OTHER] = "Anything else, or it is unclear what the message wants.";
  return c;
}

export function ackCriteria(): Record<string, string> {
  return Object.fromEntries(ACK_KINDS.map((k) => [k, ACK_LIBRARY[k].when]));
}

export function routeQuestions(pending: string | null): Record<string, JevQuestion> {
  const qs: Record<string, JevQuestion> = {
    route: {
      type: "choice",
      instructions: pending
        ? "What does `message` want from the assistant? `pending_question` is still being answered. Pick the one option that fits best."
        : "What does `message` want from the assistant? Pick the one option that fits best.",
      criteria: routeCriteria(!!pending),
    },
    is_data_question: {
      type: "noul",
      instructions: "Does `message` ask for any of the store's business data, a figure, a list, a reason or an analysis — even briefly, in Hinglish, or alongside a greeting, thanks or complaint?",
      criteria: {
        true: "It asks for store data or analysis of any kind (e.g. 'sales kitni hui', 'thanks, and top products?', 'wrong — what were yesterday's orders?').",
        false: "It asks for no store data: a greeting, thanks, small talk, a status nudge, a question about the assistant itself, today's date, or a complaint with no new request.",
      },
    },
    ack_kind: {
      type: "choice",
      instructions: "If `message` is a question about the store's data, which kind is it?",
      criteria: ackCriteria(),
    },
  };
  if (pending) {
    qs.same_as_pending = {
      type: "noul",
      instructions: "Is `message` the same question as `pending_question` (repeated, re-sent or reworded), rather than a different question?",
      criteria: {
        true: "It asks for the same thing as pending_question, perhaps reworded or shortened.",
        false: "It asks for something different from pending_question (another metric, period, product, store or kind of analysis), or it is not a data question.",
      },
    };
  }
  return qs;
}

export function routeState(input: RouteInput): Record<string, unknown> {
  return {
    assistant: ASSISTANT,
    message: input.message.slice(0, 1000),
    pending_question: input.pending ? input.pending.slice(0, 500) : null,
  };
}

/** Jev's answers → scores; null when the reply lacks the route question. */
export function parseScores(answers: Record<string, JevAnswer>, pending: string | null, checker: "jev" | "fallback"): RouteScores | null {
  const route = answers.route?.probabilities;
  if (!route || !Object.keys(route).length) return null;
  const dq = answers.is_data_question?.noul;
  const ackP = answers.ack_kind?.probabilities ?? {};
  let ackKind: AckKind = "general";
  let best = 0.35; // below this the specific acknowledgement is a guess: say the general one
  for (const k of ACK_KINDS) {
    const p = ackP[k] ?? 0;
    if (p > best) {
      best = p;
      ackKind = k;
    }
  }
  if (answers.ack_kind?.choice && !answers.ack_kind.probabilities && (ACK_KINDS as readonly string[]).includes(answers.ack_kind.choice)) {
    ackKind = answers.ack_kind.choice as AckKind;
  }
  return {
    route,
    // Missing veto score = assume it IS a data question (never canned on a gap).
    dataQuestion: typeof dq === "number" ? dq : 1,
    ackKind,
    sameAsPending: pending ? (typeof answers.same_as_pending?.noul === "number" ? answers.same_as_pending.noul : 0) : null,
    checker,
  };
}

// ── The fallback: one flash-lite call with structured output ─────────────────

export const FALLBACK_P_YES = 0.95;
export const FALLBACK_P_NO = 0.05;

export function fallbackSchema(pending: boolean): Record<string, unknown> {
  const props: Record<string, unknown> = {
    route: { type: "string", enum: Object.keys(routeCriteria(pending)) },
    is_data_question: { type: "boolean" },
    ack_kind: { type: "string", enum: [...ACK_KINDS] },
  };
  if (pending) props.same_as_pending = { type: "boolean" };
  return { type: "object", properties: props, required: Object.keys(props) };
}

export function fallbackPrompt(input: RouteInput): string {
  const routes = Object.entries(routeCriteria(!!input.pending)).map(([k, v]) => `- ${k}: ${v}`).join("\n");
  const acks = Object.entries(ackCriteria()).map(([k, v]) => `- ${k}: ${v}`).join("\n");
  return [
    `You route one inbound WhatsApp message for ${ASSISTANT}`,
    `MESSAGE: ${input.message.slice(0, 1000)}`,
    input.pending ? `PENDING QUESTION (still being answered): ${input.pending.slice(0, 500)}` : "No question is pending.",
    `route — pick one:\n${routes}`,
    "is_data_question — true when the message asks for ANY store data, figure, list, reason or analysis (even alongside a greeting, thanks or complaint).",
    `ack_kind — pick one:\n${acks}`,
    input.pending ? "same_as_pending — true when the message asks the same thing as the pending question." : "",
    input.pending
      ? "When unsure, choose data_question and is_data_question = true. When unsure between correction and data_question, choose data_question."
      : "When unsure, choose data_question and is_data_question = true.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The fallback's JSON → Jev-shaped answers (a pick maps to P 0.95, the rest share 0.05). */
export function fallbackAnswers(body: unknown, pending: boolean): Record<string, JevAnswer> | null {
  const b = body as { route?: unknown; is_data_question?: unknown; ack_kind?: unknown; same_as_pending?: unknown };
  const options = Object.keys(routeCriteria(pending));
  if (typeof b?.route !== "string" || !options.includes(b.route)) return null;
  const route = Object.fromEntries(options.map((o) => [o, o === b.route ? FALLBACK_P_YES : FALLBACK_P_NO / (options.length - 1)]));
  const out: Record<string, JevAnswer> = {
    route: { choice: b.route, probabilities: route },
    is_data_question: { noul: b.is_data_question === false ? FALLBACK_P_NO : FALLBACK_P_YES },
    ack_kind: { choice: typeof b.ack_kind === "string" ? b.ack_kind : "general" },
  };
  if (pending) out.same_as_pending = { noul: b.same_as_pending === true ? FALLBACK_P_YES : FALLBACK_P_NO };
  return out;
}

export type FallbackRouter = (input: RouteInput) => Promise<{ answers?: Record<string, JevAnswer>; usage?: LlmUsage; error?: string }>;

/** Default fallback: flash-lite, structured output, its own timeout. Never throws. */
export const geminiFallbackRouter: FallbackRouter = async (input) => {
  try {
    const { ai } = await import("@workspace/integrations-gemini-ai");
    const call = ai.models.generateContent({
      model: QUICK_FALLBACK_MODEL,
      contents: [{ role: "user", parts: [{ text: fallbackPrompt(input) }] }],
      config: { responseMimeType: "application/json", responseSchema: fallbackSchema(!!input.pending), temperature: 0, maxOutputTokens: 200 },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`fallback timeout ${QUICK_FALLBACK_TIMEOUT_MS} ms`)), QUICK_FALLBACK_TIMEOUT_MS);
    });
    const response = await Promise.race([call, timeout]).finally(() => clearTimeout(timer));
    const usage = usageFromResponse("wa-quick-route-fallback", QUICK_FALLBACK_MODEL, response);
    let body: unknown;
    try {
      body = JSON.parse(response.text ?? "");
    } catch {
      return { error: "unparseable fallback reply", ...(usage ? { usage } : {}) };
    }
    const answers = fallbackAnswers(body, !!input.pending);
    return answers ? { answers, ...(usage ? { usage } : {}) } : { error: "fallback reply off-schema", ...(usage ? { usage } : {}) };
  } catch (err) {
    return { error: String((err as Error)?.message ?? err).slice(0, 160) };
  }
};

export interface RouterDeps {
  ask?: typeof askJev;
  fallback?: FallbackRouter | null;
  now?: () => number;
}

/** Score one message: Jev, else the fallback, else null (→ Ask). Never throws. */
export async function scoreMessage(input: RouteInput, deps: RouterDeps = {}): Promise<RouteCall> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const usage: LlmUsage[] = [];
  let failure: string;
  try {
    const reply = await (deps.ask ?? askJev)(routeState(input), routeQuestions(input.pending), "wa-quick-route", { timeoutMs: QUICK_JEV_TIMEOUT_MS });
    if (reply?.usage) usage.push(reply.usage);
    if (reply?.answers) {
      const scores = parseScores(reply.answers, input.pending, "jev");
      if (scores) return { scores, usage, ms: now() - t0 };
      failure = "jev reply lacks the route";
    } else {
      failure = reply ? "jev request failed" : `jev unavailable (${jevUnavailableReason() ?? "no call made"})`;
    }
  } catch (err) {
    failure = `jev threw: ${String((err as Error)?.message ?? err).slice(0, 120)}`;
  }
  const fallback = deps.fallback === undefined ? geminiFallbackRouter : deps.fallback;
  if (!fallback) return { scores: null, usage, ms: now() - t0, failure };
  const fb = await fallback(input).catch((err: unknown) => ({ error: String((err as Error)?.message ?? err) }) as Awaited<ReturnType<FallbackRouter>>);
  if (fb.usage) usage.push({ ...fb.usage, node: "wa-quick-route-fallback" });
  const scores = fb.answers ? parseScores(fb.answers, input.pending, "fallback") : null;
  if (scores) return { scores, usage, ms: now() - t0 };
  return { scores: null, usage, ms: now() - t0, failure: `${failure}; fallback failed: ${fb.error ?? "no route"}` };
}

// ── The decision (code, from the scores) ─────────────────────────────────────

export type QuickDecision =
  | { kind: "ask"; reason: string }
  | { kind: "static"; entry: string; p: number }
  | { kind: "status"; p: number }
  | { kind: "cancel"; p: number }
  /** While running: the same question again. */
  | { kind: "repeat"; p: number }
  /** While running: a different data question — queued (see the doc). */
  | { kind: "queue"; reason: string }
  /** While running: a correction of the running question — abort it and redo it once with the correction. */
  | { kind: "correction"; p: number };

function top(route: Record<string, number>): [string, number] {
  let best: [string, number] = [ROUTE_OTHER, -1];
  for (const [k, p] of Object.entries(route)) if (p > best[1]) best = [k, p];
  return best;
}

/**
 * The route, from the scores. `pending` = an answer is running.
 *
 * Not running: a canned reply only when the top option is a static entry at
 * ≥ STATIC_MIN and the veto P(data question) is below DQ_VETO; anything
 * unsure → Ask.
 *
 * Running: nothing starts a second Ask. A data question is "repeat" when
 * same_as_pending ≥ SAME_MIN, else "queue"; a nudge, an unclear message and
 * anything below threshold get the holding reply ("status"). A correction
 * needs `correction` as the top route at ≥ CORRECTION_MIN; anything less is
 * queued (or held), never merged.
 */
export function decide(scores: RouteScores | null, pending: boolean, t = THRESHOLDS): QuickDecision {
  if (!scores) return pending ? { kind: "status", p: 0 } : { kind: "ask", reason: "no-scores" };
  const [id, p] = top(scores.route);
  const dataQ = scores.dataQuestion >= t.DQ_VETO || id === ROUTE_DATA;
  if (pending) {
    if (id === ROUTE_CORRECTION && p >= t.CORRECTION_MIN) return { kind: "correction", p };
    if (dataQ || id === ROUTE_CORRECTION) {
      return (scores.sameAsPending ?? 0) >= t.SAME_MIN ? { kind: "repeat", p: scores.sameAsPending ?? 0 } : { kind: "queue", reason: id === ROUTE_DATA ? "route" : "veto" };
    }
    if (id === ROUTE_CANCEL && p >= t.CANCEL_MIN) return { kind: "cancel", p };
    const entry = STATIC_LIBRARY.find((e) => e.id === id);
    if (entry && p >= t.STATIC_MIN && entry.whileRunning !== "nudge") return { kind: "static", entry: id, p };
    return { kind: "status", p: id === ROUTE_STATUS ? p : 0 };
  }
  if (dataQ) return { kind: "ask", reason: id === ROUTE_DATA ? "data-question" : "veto" };
  if (id === ROUTE_STATUS && p >= t.STATUS_MIN) return { kind: "status", p };
  if (id === ROUTE_CANCEL && p >= t.CANCEL_MIN) return { kind: "cancel", p };
  if (STATIC_LIBRARY.some((e) => e.id === id) && p >= t.STATIC_MIN) return { kind: "static", entry: id, p };
  return { kind: "ask", reason: `unsure:${id}@${p.toFixed(2)}` };
}

export { JEV_MODEL };
