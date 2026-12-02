/**
 * Creation-meta gate for answer cards (issue 4, 2026-08-29).
 *
 * An Ask answer may honestly narrate the story of its own creation — "no
 * registered report matches this specification", "approve the proposal in
 * the board interface", "prior-month data was not gathered in this run".
 * That prose is fine in the chat, ONCE. But "Add to a pulse" freezes the
 * answer into a card that replays daily, and a reader working their digest
 * must never re-read the challenges of creating it.
 *
 * So the copy that enters a pulse card is cleaned at store time — sentence
 * by sentence, dropping only sentences about the creation process. Data
 * sentences survive untouched, the chat's own transcript is never altered,
 * and every downstream surface (digest, WhatsApp render, previews) inherits
 * the clean copy for free.
 *
 * Deliberately a pure module with zero imports: the ask ship-gate
 * (stripResidualFabrications) guards figures, this guards register. Keeping
 * it dependency-free lets its tests run without touching the database.
 */

/** Sentence-level markers of creation-process narration. Conservative on
 *  purpose: each pattern names the process (matching, proposing, gathering,
 *  approving) rather than any data word, so a real figure sentence can't
 *  match. Grown from the two observed offenders (store×month 12:42,
 *  channel×month 12:49). */
const META_PATTERNS: RegExp[] = [
  /registered pulse report/i,
  /pre-?registered template/i,
  /drafted a proposal/i,
  /approve the proposal/i,
  /board interface/i,
  /apply this card layout/i,
  /not gathered in this run/i,
  /cannot be populated without/i,
  /not (?:currently )?captured in this view/i,
  /not present in the current dataset/i,
  /single report view/i,
  /not computable at the grain/i,
  /require[s]? an explicit prior-period query/i,
  /comparison specification/i,
  // The 30-Aug refine offender: "Choose to edit it if they want to, and then
  // approve on their site." became a pulse NAME.
  /choose to edit/i,
  /approve on (?:their|the|your)/i,
  // The 24-Nov offender, stored as a card HEADLINE: "The built-in Category
  // Performance card layout cannot be filtered in place, but here is the
  // proposal to replace it with a custom non-zero categories card."
  /\bcan(?:not|'t|’t) be (?:directly |partially )?(?:filtered|edited|modified|changed|customi[sz]ed) in place\b/i,
  /\bhere is the proposal\b/i,
  /\bproposal to replace\b/i,
  /\bbuilt-?in (?:template )?card\b/i,
  /\bbuild (?:you )?a new (?:custom )?card\b/i,
  /\bcan(?:'t|’t|not) be added as a card\b/i,
];

const isMeta = (sentence: string): boolean => META_PATTERNS.some((p) => p.test(sentence));

/** Drop creation-meta sentences from one prose field. Empty result is kept
 *  as "" — an answer card still has its stats and table; a missing narrative
 *  beats a narrative about the card's birth. */
export function stripCreationMeta(text: string): string {
  return text
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !isMeta(s))
    .join(" ")
    .trim();
}

/**
 * True when a would-be TITLE reads as Munim narrating or instructing rather
 * than naming — "I have drafted a proposal for this aggregated card",
 * "Choose to edit it if they want to". A title is chrome that replays daily
 * on the pulse header, the digest's red band and the WhatsApp caption; a
 * sentence about the card's creation is wrong in all three.
 */
function looksLikeMetaTitle(text: string): boolean {
  if (META_PATTERNS.some((p) => p.test(text))) return true;
  // First-person / imperative openers — narration, not a name.
  return /^(i |i['’]|we |here['’]s |here is |please |you can |choose |let me )/i.test(text.trim());
}

/**
 * A title fit to replay: the given one when it reads as a NAME, otherwise
 * the fallback (the question, typically). Body prose has stripCreationMeta;
 * this is the same gate for the title field, which the body gate never saw —
 * how "I have drafted a proposal…" ended up as a digest header (30-Aug).
 */
export function cleanAnswerCardTitle(
  title: string | null | undefined,
  fallback: string | null | undefined,
): string | null {
  const t = (title ?? "").trim();
  if (t && !looksLikeMetaTitle(t)) return t;
  const f = (fallback ?? "").trim();
  if (f && !looksLikeMetaTitle(f)) return f.slice(0, 80);
  return t || null;
}

interface AnswerishSpec {
  kind?: unknown;
  question?: unknown;
  answer?: {
    answer?: unknown;
    supportingData?: unknown;
    card?: ({ headline?: unknown } & Record<string, unknown>) | null;
  } & Record<string, unknown>;
}

/**
 * Clean an answer cardSpec on its way into pulse_card. Anything that isn't
 * an answer spec with prose passes through untouched (report cards, registry
 * cards, tiles — their cardSpecs carry no narration).
 */
export function sanitizeAnswerCardSpec(cardSpec: unknown): unknown {
  const spec = cardSpec as AnswerishSpec | null | undefined;
  if (!spec || typeof spec !== "object" || !spec.answer || typeof spec.answer !== "object") {
    return cardSpec;
  }
  const answer = spec.answer;
  const cleanedAnswer = typeof answer.answer === "string" ? stripCreationMeta(answer.answer) : answer.answer;
  const cleanedSupporting =
    typeof answer.supportingData === "string" ? stripCreationMeta(answer.supportingData) : answer.supportingData;
  // The card contract's headline is the line the digest card leads with
  // (24-Nov-2026: it carried the chat's "cannot be filtered in place…").
  const card = answer.card && typeof answer.card === "object" ? answer.card : null;
  const headline = card?.headline;
  const cleanedHeadline = typeof headline === "string" ? stripCreationMeta(headline) : headline;
  if (cleanedAnswer === answer.answer && cleanedSupporting === answer.supportingData && cleanedHeadline === headline) {
    return cardSpec;
  }
  return {
    ...spec,
    answer: {
      ...answer,
      answer: cleanedAnswer,
      supportingData: cleanedSupporting,
      ...(card ? { card: { ...card, headline: cleanedHeadline } } : {}),
    },
  };
}

// ── The digest-is-the-chat-rendition model (standing rule, 2026-08-29) ──────
//
// "I really don't want to make any changes in what people see in the AskMunim
// response and what they see in the digest. Let that be the same." So an
// answer card's digest entry is not a re-projection (the old headline draft) —
// it is the saved AskAnswer itself, packaged for the client to mount with the
// SAME component the chat uses (AnswerVisual). Only WhatsApp adapts.

/** The renderer key the client registers for this model. Not a registry
 *  card renderer (no server adapter) — the model is written by the digest
 *  scheduler directly, never served by the card-model endpoint. */
export const ANSWER_CHAT_RENDERER = "answer:chat";

export interface AnswerChatModel {
  /** The question the answer replied to — the chat rendition's fallback title. */
  question: string | null;
  /** The saved AskAnswer, creation-meta stripped. Typed loosely on purpose:
   *  the client owns the AskAnswer shape and renders defensively. */
  answer: Record<string, unknown>;
  /** "YYYY-MM-DD" of the numbers shown — the refresh date on a fresh render,
   *  the capture date on a frozen snapshot. */
  asOf: string | null;
  /**
   * Fresh renders only: the regenerated 1–2 line note that sits UNDER the
   * table (Abhishek, 30-Aug: "prose like 2 lines, under the table"). When
   * set, the client suppresses the answer's own top prose — that prose was
   * written about creation-day numbers and must never caption a refreshed
   * table. Absent on frozen snapshots, where the original prose still
   * matches the numbers it describes.
   */
  note?: string | null;
}

/**
 * Package an answer cardSpec as the digest's chat-rendition model. Sanitizes
 * AGAIN here (not just at store time) so cards saved before the meta gate
 * existed come out clean without a migration. Null when the spec holds no
 * answer — the caller leaves the prior digest card untouched.
 */
export function buildAnswerChatModel(cardSpec: unknown, savedAt: Date | null): AnswerChatModel | null {
  const clean = sanitizeAnswerCardSpec(cardSpec) as AnswerishSpec | null | undefined;
  if (!clean || typeof clean !== "object" || !clean.answer || typeof clean.answer !== "object") return null;
  return {
    question: typeof clean.question === "string" ? clean.question : null,
    answer: clean.answer,
    asOf: savedAt ? savedAt.toISOString().slice(0, 10) : null,
  };
}
