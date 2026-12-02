/**
 * Summarize & continue — the LLM half. Falls back to null (route answers 422)
 * rather than inventing a summary. Pure halves live in summarize-core.ts.
 */
import { logger } from "../../lib/logger.js";
import { cutShort, generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "./config.js";
import { buildSummarizePrompt, parseSummary, type TurnLike } from "./summarize-core.js";

export type { TurnLike } from "./summarize-core.js";
export { buildSummarizePrompt, parseSummary } from "./summarize-core.js";

/**
 * The summary is at most 2,200 characters (summarize-core.ts), but the cap
 * counts thought tokens (lib/gemini-reply.ts) and a prose call still thinks at
 * thinkingLevel LOW: measured 27-Sep-2026 on gemini-3.6-flash, 741 thought +
 * 102 output tokens. 8,192 is a cap the call cannot reach.
 */
const SUMMARY_MAX_OUTPUT_TOKENS = 8192;

export async function summarizeTurns(turns: TurnLike[]): Promise<string | null> {
  if (!turns.some((t) => t.text.trim())) return null;
  try {
    const response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: buildSummarizePrompt(turns) }] }],
      config: { maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS },
    });
    // A reply cut short is a fragment, or the tail of the model's thinking —
    // it would seed the fresh thread as if it were the summary.
    const summary = cutShort(response) ? null : parseSummary(response.text);
    if (!summary) {
      logger.warn(
        { ...replyDiagnostics(response), maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS },
        "summarize: the reply was empty or cut short — no summary",
      );
    }
    return summary;
  } catch (err) {
    logger.warn({ err }, "summarize: compression call failed");
    return null;
  }
}
