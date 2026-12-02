/**
 * /skillify — turn a conversation's proven asks into a named, reusable skill.
 *
 * Mirrors the M365 add-in's Skills: a skill is a saved instruction the user
 * can replay from the composer's + menu. "Summarize into a prompt" is the
 * internal mechanism, never the user-facing verb (Board Studio design,
 * 30-Aug). The LLM writes the skill FROM the user's own turns — what they
 * asked for, generalized — not from Munim's answers, so a skill replays the
 * intent, not one day's numbers.
 *
 * Pure halves (prompt build, parse) live in skillify-core.ts so they import
 * without Gemini credentials.
 */
import { logger } from "../../lib/logger.js";
import { generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "./config.js";
import { buildSkillifyPrompt, parseSkillDraft, type SkillDraft, type TurnLike } from "./skillify-core.js";

export type { SkillDraft, TurnLike } from "./skillify-core.js";
export { buildSkillifyPrompt, parseSkillDraft } from "./skillify-core.js";

const SKILL_DRAFT_SCHEMA = {
  type: "object",
  properties: { name: { type: "string" }, prompt: { type: "string" } },
  required: ["name", "prompt"],
};

/**
 * A name and one instruction (parseSkillDraft keeps 2,000 characters of it);
 * 4,096 is a cap the draft cannot reach. The cap counts thought tokens
 * (lib/gemini-reply.ts), so the call also runs thinkingLevel LOW.
 */
const SKILL_MAX_OUTPUT_TOKENS = 4096;

/**
 * The LLM half. Falls back to null (route answers 422) rather than inventing.
 * nameOverride: the user named the skill themselves ("called test") — their
 * name wins; the LLM still writes the prompt.
 */
export async function skillFromTurns(turns: TurnLike[], nameOverride?: string): Promise<SkillDraft | null> {
  const asks = turns.filter((t) => t.role === "user" && t.text.trim());
  if (!asks.length) return null;
  try {
    const response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: buildSkillifyPrompt(turns) }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: SKILL_DRAFT_SCHEMA,
        maxOutputTokens: SKILL_MAX_OUTPUT_TOKENS,
      },
    });
    const draft = parseSkillDraft(response.text);
    if (!draft) {
      logger.warn(
        { ...replyDiagnostics(response), maxOutputTokens: SKILL_MAX_OUTPUT_TOKENS },
        "skillify: the reply was not a skill draft",
      );
    }
    if (draft && nameOverride) draft.name = nameOverride;
    return draft;
  } catch (err) {
    logger.warn({ err }, "skillify: compression call failed");
    return null;
  }
}
