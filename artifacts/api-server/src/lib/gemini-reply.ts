/**
 * Small Gemini calls that cannot be starved of output, and the two facts that
 * say why a reply was unusable.
 *
 * On Gemini 3 `maxOutputTokens` COUNTS THOUGHT TOKENS. A call with a small cap
 * and no `thinkingConfig` can spend the whole cap thinking: measured
 * 27-Sep-2026 on the WhatsApp phone layout (gemini-3.6-flash, cap 1,536) —
 * 1,470 thought tokens, finish reason MAX_TOKENS, about 60 tokens left for the
 * answer, and `response.text` held the TAIL OF THE MODEL'S THINKING. A JSON
 * caller sees that as "malformed JSON" and ships its deterministic fallback; a
 * prose caller has no parse to fail and would accept the leaked thinking as
 * the summary, the transcript or the draft.
 *
 * So every small call goes out at thinkingLevel LOW with a cap its output
 * cannot reach, and a reply that was cut short is refused rather than read.
 * `thinkingBudget: 0` is not the way: both current models reject it as
 * INVALID_ARGUMENT (features/ask/graph.ts, design review).
 */
// ThinkingLevel is type-only: tests mock this module down to `{ ai }`, and a
// type import is erased at compile time (same reason as features/ask/config.ts).
import { ai, type ThinkingLevel } from "@workspace/integrations-gemini-ai";

type GenRequest = Parameters<typeof ai.models.generateContent>[0];
export type GenResponse = Awaited<ReturnType<typeof ai.models.generateContent>>;

export const LOW_THINKING = { thinkingLevel: "LOW" as ThinkingLevel };

/**
 * `generateContent` at thinkingLevel LOW. A model that rejects the thinking
 * setting is asked once more without it — the router's fallback
 * (features/ask/router.ts), needed here because WHATSAPP_TRANSCRIBE_MODEL and
 * WHATSAPP_IMAGE_MODEL can name a model the rest of the server does not run.
 * Any other failure is the caller's, unchanged.
 */
export async function generateLowThinking(request: GenRequest): Promise<GenResponse> {
  try {
    return await ai.models.generateContent({
      ...request,
      config: { ...request.config, thinkingConfig: LOW_THINKING },
    });
  } catch (err) {
    const msg = String((err as { message?: unknown })?.message ?? err);
    if (!/INVALID_ARGUMENT|thinking/i.test(msg)) throw err;
    return ai.models.generateContent(request);
  }
}

/**
 * Why a reply was unusable, for the log line: the finish reason and how much
 * of the budget went on thinking. Empty for no reply (the call itself threw).
 */
export function replyDiagnostics(response: GenResponse | undefined): {
  finishReason?: string;
  thoughtsTokenCount?: number;
  outputTokens?: number;
} {
  if (!response) return {};
  const finishReason = response.candidates?.[0]?.finishReason;
  return {
    finishReason: finishReason === undefined ? undefined : String(finishReason),
    thoughtsTokenCount: response.usageMetadata?.thoughtsTokenCount,
    outputTokens: response.usageMetadata?.candidatesTokenCount,
  };
}

/**
 * True when the reply did not finish on its own: cut at the cap (MAX_TOKENS),
 * or stopped for any reason other than STOP. Such text is a fragment — or, at
 * the cap, leaked thinking — and a prose caller must not read it. A reply with
 * no finish reason at all (a test double, an older SDK) counts as finished.
 */
export function cutShort(response: GenResponse): boolean {
  const finishReason = response.candidates?.[0]?.finishReason;
  return finishReason !== undefined && String(finishReason) !== "STOP";
}
