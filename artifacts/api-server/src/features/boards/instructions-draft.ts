/**
 * Board-instructions auto-draft — the LLM half. Null on failure (route
 * answers 422) rather than inventing. Pure halves in
 * instructions-draft-core.ts.
 */
import { logger } from "../../lib/logger.js";
import { cutShort, generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "../ask/config.js";
import {
  buildInstructionsDraftPrompt,
  parseInstructionsDraft,
  type BoardishForDraft,
} from "./instructions-draft-core.js";

export type { BoardishForDraft } from "./instructions-draft-core.js";
export { buildInstructionsDraftPrompt, parseInstructionsDraft } from "./instructions-draft-core.js";

/**
 * The draft is at most 2,000 characters (instructions-draft-core.ts), but the
 * cap counts thought tokens (lib/gemini-reply.ts) and a prose call still
 * thinks at thinkingLevel LOW: measured 27-Sep-2026 on gemini-3.6-flash, 994
 * thought + 116 output tokens. At the old 1,024 the same prompt finished
 * MAX_TOKENS after 981 thought tokens, and the 39 tokens of draft it had
 * written were returned as the whole draft. 8,192 is a cap the call cannot
 * reach.
 */
const DRAFT_MAX_OUTPUT_TOKENS = 8192;

export async function draftBoardInstructions(b: BoardishForDraft): Promise<string | null> {
  try {
    const response = await generateLowThinking({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: buildInstructionsDraftPrompt(b) }] }],
      config: { maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS },
    });
    // A reply cut short is a fragment, or the tail of the model's thinking —
    // it would be offered to the owner as the board's standing rules.
    const draft = cutShort(response) ? null : parseInstructionsDraft(response.text);
    if (!draft) {
      logger.warn(
        { board: b.title, ...replyDiagnostics(response), maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS },
        "instructions-draft: the reply was empty or cut short — no draft",
      );
    }
    return draft;
  } catch (err) {
    logger.warn({ err, board: b.title }, "instructions-draft: call failed");
    return null;
  }
}
