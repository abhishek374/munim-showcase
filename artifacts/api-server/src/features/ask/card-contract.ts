/**
 * The CARD CONTRACT — the answer's own description of the card it becomes
 * (Abhishek, 3-Sep). First-class keys instead of runtime string guesses:
 *
 *   card.title        a NAME (2–8 words, not a sentence, not an imperative)
 *   card.headline     ONE sentence that reads the data — the summary line
 *   card.baseline     what the comparison column is, or null
 *   card.suggestions  follow-ups the reader may pick: extra metrics, other
 *                     baselines, deviation formatting — recommendations,
 *                     never applied silently
 *
 * Blocks (tables / charts / notes / stats) stay the typed `blocks` list the
 * answer already carries — several tables and charts are fine; the
 * per-destination profile (pulse vs board) decides what renders.
 *
 * The model fills `card`; this module VALIDATES the shape and REPAIRS
 * deterministically (no model retry): a title that is an imperative or a
 * sentence falls back to the report-spec name, then to a code title; a
 * headline longer than one sentence is cut at the first full stop.
 * Everything else is passed through untouched — the contract is a shape,
 * not a straitjacket.
 */
import { z } from "zod";

export const IMPERATIVE_TITLE_RE =
  /^(?:please\s+)?(?:add|create|make|build|show|give|list|generate|draft|put)\b/i;
export const NARRATION_TITLE_RE = /^(?:i |i['’]|we |here['’]s |here is |this is |you can |let me )/i;

const Suggestion = z.object({
  kind: z.enum(["metric", "baseline", "formatting", "question"]),
  text: z.string().min(3).max(160),
});

export const AskCardSchema = z.object({
  title: z.string().min(2).max(80),
  headline: z.string().max(240).nullable().optional(),
  baseline: z.string().max(120).nullable().optional(),
  suggestions: z.array(Suggestion).max(8).optional(),
});
export type AskCard = z.infer<typeof AskCardSchema>;

export interface CardContractInput {
  card?: unknown;
  spec?: { name?: string | null } | null;
  headline?: string | null;
  answer?: string | null;
  followUps?: string[] | null;
}

function isName(t: string): boolean {
  const s = t.trim();
  if (!s || s.length > 80) return false;
  if (IMPERATIVE_TITLE_RE.test(s) || NARRATION_TITLE_RE.test(s)) return false;
  if (/[.!?]\s*$/.test(s) && s.split(/\s+/).length > 8) return false; // a sentence, not a name
  return s.split(/\s+/).length <= 12;
}

function firstSentence(t: string): string {
  const s = t.trim().replace(/\s+/g, " ");
  const m = s.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1]! : s).slice(0, 240);
}

/** Question minus its "add a card that/with…" preamble, capitalised. */
export function titleFromQuestion(question: string): string {
  const q = question
    .replace(/^\s*(?:please\s+)?(?:add|create|make|build|show|give)\s+(?:me\s+)?(?:a|an|the)?\s*(?:new\s+)?(?:card|tile|table|chart)\s+(?:that\s+shows?|showing|that\s+lists?|listing|with|of|for)?\s*/i, "")
    .replace(/[.?!\s]+$/, "")
    .trim();
  const t = q || question;
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 80);
}

export interface CardContractResult {
  card: AskCard;
  /** What was repaired, for the log. */
  repairs: string[];
}

export function buildCardContract(input: CardContractInput, question: string, codeTitle?: string | null): CardContractResult {
  const repairs: string[] = [];
  const parsed = AskCardSchema.safeParse(input.card ?? {});
  const raw: Partial<AskCard> = parsed.success ? parsed.data : {};
  if (!parsed.success && input.card) repairs.push(`card did not match the schema: ${parsed.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);

  // title: model's → spec name → code title → question minus preamble
  const candidates = [raw.title, input.spec?.name, codeTitle, titleFromQuestion(question)];
  let title = "";
  for (const c of candidates) {
    if (typeof c === "string" && isName(c)) {
      title = c.trim();
      break;
    }
  }
  if (!title) title = titleFromQuestion(question);
  if (raw.title && raw.title.trim() !== title) repairs.push(`title "${raw.title.slice(0, 60)}" is not a name → "${title}"`);

  // headline: model's → the answer's headline → first sentence of the prose
  const h = (raw.headline ?? input.headline ?? input.answer ?? "").trim();
  const headline = h ? firstSentence(h) : null;
  if (raw.headline && headline !== raw.headline.trim()) repairs.push("headline cut to one sentence");

  const suggestions = (raw.suggestions ?? []).slice(0, 8);
  // The model's own suggestions are the point of the section; followUps
  // only pad it. Say so in the log when nothing but the pad is there.
  if (!suggestions.some((s) => s.kind !== "question")) repairs.push("no metric/baseline/formatting suggestion from the model — only follow-up questions");
  // followUps the answer already carries become "question" suggestions if the
  // model gave none of that kind — one section for the reader.
  if (!suggestions.some((s) => s.kind === "question") && input.followUps?.length) {
    for (const q of input.followUps.slice(0, 2)) suggestions.push({ kind: "question", text: q.slice(0, 160) });
  }

  return { card: { title, headline, baseline: raw.baseline ?? null, suggestions }, repairs };
}
