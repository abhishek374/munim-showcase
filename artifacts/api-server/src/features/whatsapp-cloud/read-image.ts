/**
 * Photo -> a plain-text reading of what is in it, through the same Gemini
 * client every other model call in this server uses.
 *
 * The image sibling of transcribe.ts, and deliberately built to the same
 * shape: no new dependency, no new credential, bytes inline as base64 rather
 * than through the Files API, and a result type whose every failure the DM
 * handler can turn into an honest reply. `ai` is the shared singleton from
 * @workspace/integrations-gemini-ai and the model defaults to the one Ask
 * Munim already answers with — every current default is natively multimodal
 * and takes images, so this needs no configuration.
 *
 * WHAT THIS IS NOT: it is not "the answer", and it is not OCR. Ask Munim's
 * answer model sees the ACTUAL PIXELS — the handler also stashes the photo as
 * a conversation attachment, which features/ask/attachments.ts replays inline
 * exactly as it does for a web upload. So the photo is reasoned over twice
 * over, and this step exists for the one consumer that cannot see it:
 *
 *   the PLANNER IS TEXT-ONLY.
 *
 * planner.ts's toContents builds `parts: [{ text }]` and nothing else — its
 * own doc comment says "the planner only reads `text`". Without this step a
 * captionless photo would reach the planner as an empty question, whose
 * fallback is a full data digest: the exact "the bot ignored me" behaviour the
 * greeting branch was added to kill. The reading produced here is what lets
 * the planner pick real metric calls for "is this shelf understocked?".
 *
 * It is a DESCRIPTION, not a question. Composing the question from the caption
 * and this reading is done in code (composeImageQuestion, dm-core.ts), the
 * same discipline as parseDmCommand: what the user is asking is not the
 * model's judgment call to make.
 */
import { logger } from "../../lib/logger.js";
import { cutShort, generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "../ask/config.js";
import { geminiImageMimeType, type DownloadedMedia } from "./media-client.js";

export type ImageReadResult =
  /** `seen` is a plain-prose reading of the photo — never a question, never an answer. */
  | { ok: true; seen: string }
  /** The image decoded but there is nothing legible or meaningful in it. */
  | { ok: false; reason: "empty" }
  /** Not an image type the model accepts — refused without a model call. */
  | { ok: false; reason: "unsupported-format" }
  /** The model call itself failed. */
  | { ok: false; reason: "error"; error?: string };

/** The reader dm-handler is handed. Injected, so tests never call Gemini. */
export type ImageReader = (media: DownloadedMedia) => Promise<ImageReadResult>;

/**
 * The sentinel the prompt asks for when the photo carries nothing usable.
 *
 * Same reasoning as transcribe.ts's NO_SPEECH: models are strongly disinclined
 * to reply with nothing at all, and left to itself a blank or corrupt image
 * produces narration ("The image appears to be entirely black") that would be
 * forwarded to the planner as if it were a description of the user's shop.
 */
const NOTHING_SEEN = "(nothing to see)";

/**
 * How long a reading may be.
 *
 * It has to carry enough for the planner to work with — the store name on a
 * signboard, the numbers on a register page, which SKUs are on the shelf — but
 * it is prompt input for two later model calls and is echoed to the user, so
 * an unbounded transcription of a dense screenshot would crowd out both. The
 * cap is stated in the prompt AND enforced in code below, because a stated cap
 * is a request and a sliced string is a guarantee.
 */
const MAX_SEEN_CHARS = 1200;

/**
 * A reading is at most MAX_SEEN_CHARS; 4,096 tokens is a cap it cannot reach.
 * The cap counts thought tokens (lib/gemini-reply.ts): at the old 1,024 with
 * no thinking setting a dense screenshot could spend the whole budget on
 * thinking and come back empty — which this function reported as "nothing
 * identifiable in the photo".
 */
const READ_MAX_OUTPUT_TOKENS = 4096;

const PROMPT = [
  "Describe what is in this photo.",
  "",
  "Output ONLY the description, as plain prose. No preamble, no markdown, no",
  "bullet points, no questions, no advice, no interpretation of what the sender",
  "wants. You are reading the picture, not answering about it.",
  "",
  "The sender is an Indian retail business owner photographing something to do",
  "with their own shop: a shelf or display, a stock room, a price tag, a bill or",
  "receipt, a handwritten sales register, a competitor's storefront, or a",
  "screenshot of a report or app.",
  "",
  "Report what is actually visible, and be specific where specifics exist:",
  "- Any TEXT, NUMBERS, dates or rupee amounts you can read — transcribe them",
  "  exactly as printed or written, including the labels next to them. Do not",
  "  round, convert, correct or infer a number you cannot actually read.",
  "- Product, brand, category and store names.",
  "- For a shelf or display: how full or empty it is, and of what.",
  "- For a screenshot: what the screen is showing and the figures on it.",
  "",
  "If something is blurred, cut off or unreadable, say so rather than guessing.",
  `Keep it under ${MAX_SEEN_CHARS} characters.`,
  "",
  `If the photo is blank, corrupt, or shows nothing identifiable, output exactly: ${NOTHING_SEEN}`,
].join("\n");

/**
 * Read one downloaded photo. Never throws.
 *
 * Called after the webhook has already returned 200, like everything else on
 * this path, so a rejection would be an unhandled rejection with no caller
 * left to catch it. Every failure is a reason the DM handler turns into an
 * honest reply.
 */
export async function readImage(media: DownloadedMedia): Promise<ImageReadResult> {
  const mimeType = geminiImageMimeType(media.mimeType);
  if (!mimeType) {
    logger.warn({ mimeType: media.mimeType }, "whatsapp-cloud: inbound image in a format Gemini will not take");
    return { ok: false, reason: "unsupported-format" };
  }

  // Read per call rather than at import so a deploy can change it without a
  // rebuild, and so a test can set it. Mirrors WHATSAPP_TRANSCRIBE_MODEL.
  const model = process.env["WHATSAPP_IMAGE_MODEL"] ?? GEMINI_MODEL;

  try {
    const response = await generateLowThinking({
      model,
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType, data: media.bytes.toString("base64") } },
            { text: PROMPT },
          ],
        },
      ],
      // temperature 0 for the same reason as the transcript: a reading is a
      // report of what is there, not a generation. A price misread by an
      // imaginative model becomes a wrong number in a business answer.
      config: { temperature: 0, maxOutputTokens: READ_MAX_OUTPUT_TOKENS },
    });

    // A reply that did not finish is not a reading, and it is not an empty
    // photo either: the text is a fragment or the tail of the model's
    // thinking. It is the model call that failed.
    if (cutShort(response)) {
      const diagnostics = replyDiagnostics(response);
      logger.error(
        { model, ...diagnostics, maxOutputTokens: READ_MAX_OUTPUT_TOKENS },
        "whatsapp-cloud: image reading was cut short",
      );
      return { ok: false, reason: "error", error: `reply cut short (${diagnostics.finishReason})` };
    }

    const raw = (response.text ?? "").trim();
    if (raw.length === 0 || raw.toLowerCase().startsWith(NOTHING_SEEN)) {
      logger.info({ model }, "whatsapp-cloud: photo carried nothing identifiable");
      return { ok: false, reason: "empty" };
    }

    // Collapse whitespace: the reading is spliced into a one-paragraph question
    // and into a single echo line, and a model that decided to use newlines
    // would break both.
    const seen = raw.replace(/\s+/g, " ").trim();
    return {
      ok: true,
      seen: seen.length > MAX_SEEN_CHARS ? `${seen.slice(0, MAX_SEEN_CHARS).trimEnd()}…` : seen,
    };
  } catch (err) {
    logger.error({ err, model }, "whatsapp-cloud: image reading failed");
    return { ok: false, reason: "error", error: err instanceof Error ? err.message : String(err) };
  }
}
