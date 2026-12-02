/**
 * Summarize & continue — pure halves (prompt build, parse), importable
 * without Gemini credentials. The LLM half lives in summarize.ts.
 *
 * The summary's job is to seed a FRESH thread with what still matters:
 * decisions made, edits applied, standing preferences the user stated, and
 * open questions — not a play-by-play. Numbers are deliberately excluded:
 * a summary that carries figures re-introduces exactly the transcription
 * risk the review gates exist to stop; the new thread re-executes for fresh
 * numbers.
 */
export interface TurnLike {
  role: string;
  text: string;
}

const MAX_TURN_CHARS = 600;
const MAX_SUMMARY_CHARS = 2200;

export function buildSummarizePrompt(turns: TurnLike[]): string {
  const transcript = turns
    .filter((t) => t.text.trim())
    .map((t) => `${t.role === "user" ? "USER" : "MUNIM"}: ${t.text.slice(0, MAX_TURN_CHARS)}`)
    .join("\n");
  return [
    `Summarize this conversation between a business owner and Munim (an analytics`,
    `assistant) so a FRESH conversation can continue where it left off.`,
    ``,
    `Write 3-6 short bullets covering, in this order of importance:`,
    `1. what the user was trying to accomplish;`,
    `2. edits/changes that were APPLIED (and any that were discarded);`,
    `3. standing preferences the user stated ("always X", "never Y");`,
    `4. anything left open or unanswered.`,
    ``,
    `Rules: plain text bullets starting with "- ". NO numbers or figures from the`,
    `data (the new conversation recomputes them). No headings, no preamble, no`,
    `code fences. Maximum ${MAX_SUMMARY_CHARS} characters.`,
    ``,
    `THE CONVERSATION:`,
    transcript,
  ].join("\n");
}

/** Tolerant cleanup of the model's summary — null when there's nothing usable. */
export function parseSummary(text: string | undefined | null): string | null {
  if (!text) return null;
  const cleaned = text
    .replace(/^```[a-z]*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim()
    .slice(0, MAX_SUMMARY_CHARS)
    .trim();
  return cleaned.length >= 10 ? cleaned : null;
}
