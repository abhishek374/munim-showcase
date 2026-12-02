/**
 * Voice note -> text, through the same Gemini client every other model call in
 * this server uses.
 *
 * No new dependency and no new credential: `ai` is the shared singleton from
 * @workspace/integrations-gemini-ai (already constructed from GEMINI_API_KEY,
 * or the managed-proxy pair), and the model defaults to the one Ask Munim
 * already answers with. A dedicated speech-to-text service would have meant a
 * second vendor, a second key and a second failure mode for one short clip a
 * user could equally well have typed.
 *
 * The bytes arrive inline (base64) rather than through Gemini's Files API,
 * matching how features/ask/attachments.ts already passes images. Files would
 * buy resumable uploads and a 48-hour handle, neither of which helps a
 * sub-megabyte clip transcribed once and thrown away; media-client's
 * MAX_MEDIA_BYTES keeps every request inside the inline ceiling.
 */
import { logger } from "../../lib/logger.js";
import { cutShort, generateLowThinking, replyDiagnostics } from "../../lib/gemini-reply.js";
import { GEMINI_MODEL } from "../ask/config.js";
import { geminiAudioMimeType, type DownloadedMedia } from "./media-client.js";

export type TranscriptionResult =
  | { ok: true; text: string }
  /** The clip decoded fine but carried no intelligible speech. */
  | { ok: false; reason: "empty" }
  /** Not an audio type the model accepts — refused without a model call. */
  | { ok: false; reason: "unsupported-format" }
  /** The model call itself failed. */
  | { ok: false; reason: "error"; error?: string };

/** The transcriber dm-handler is handed. Injected, so tests never call Gemini. */
export type Transcriber = (media: DownloadedMedia) => Promise<TranscriptionResult>;

/**
 * The sentinel the prompt asks for when there is nothing to transcribe.
 *
 * A sentinel rather than "return an empty string": models are strongly
 * disinclined to reply with nothing at all, and left to itself an empty clip
 * produces narration ("The audio appears to be silent") that would otherwise
 * be forwarded to the planner as if it were the user's question.
 */
const NO_SPEECH = "(no speech)";

/**
 * Generous enough for many minutes of speech but bounded, so a model that
 * starts looping cannot run away. The cap counts thought tokens
 * (lib/gemini-reply.ts): at the old 2,048 with no thinking setting the budget
 * could go on thinking and the transcript come back empty — which this
 * function reported as "no intelligible speech".
 */
const TRANSCRIPT_MAX_OUTPUT_TOKENS = 8192;

const PROMPT = [
  "Transcribe this voice message.",
  "",
  "Output ONLY the words spoken, as plain text. No preamble, no quotation marks,",
  "no commentary, no timestamps, no speaker labels, no translation.",
  "",
  "The speaker is an Indian retail business owner asking a question about their",
  "own shop's sales data. Expect Indian English, Hindi and Hinglish, and expect",
  "store names, brand names, product names and rupee amounts. Transcribe Hinglish",
  "as it was spoken, in Roman script — do not translate it into English.",
  "",
  `If there is no intelligible speech at all, output exactly: ${NO_SPEECH}`,
].join("\n");

/**
 * Transcribe one downloaded clip. Never throws.
 *
 * Called after the webhook has already returned 200, like everything else on
 * this path, so a rejection would be an unhandled rejection with no caller
 * left to catch it. Every failure is a reason the DM handler turns into an
 * honest reply.
 */
export async function transcribeAudio(media: DownloadedMedia): Promise<TranscriptionResult> {
  const mimeType = geminiAudioMimeType(media.mimeType);
  if (!mimeType) {
    logger.warn({ mimeType: media.mimeType }, "whatsapp-cloud: inbound audio in a format Gemini will not take");
    return { ok: false, reason: "unsupported-format" };
  }

  // Read per call rather than at import so a deploy can change it without a
  // rebuild, and so a test can set it. Defaults to whatever answers questions
  // today — every current default (gemini-3.x flash, gemini-flash-latest) is
  // natively multimodal and takes audio, so this needs no configuration.
  const model = process.env["WHATSAPP_TRANSCRIBE_MODEL"] ?? GEMINI_MODEL;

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
      // temperature 0: a transcript is a reading of what is there, not a
      // generation.
      config: { temperature: 0, maxOutputTokens: TRANSCRIPT_MAX_OUTPUT_TOKENS },
    });

    // A reply that did not finish is not a transcript, and it is not silence
    // either: the text is a fragment or the tail of the model's thinking, and
    // would be asked as the user's question. It is the model call that failed.
    if (cutShort(response)) {
      const diagnostics = replyDiagnostics(response);
      logger.error(
        { model, ...diagnostics, maxOutputTokens: TRANSCRIPT_MAX_OUTPUT_TOKENS },
        "whatsapp-cloud: transcription was cut short",
      );
      return { ok: false, reason: "error", error: `reply cut short (${diagnostics.finishReason})` };
    }

    const text = (response.text ?? "").trim();
    if (text.length === 0 || text.toLowerCase() === NO_SPEECH) {
      logger.info({ model }, "whatsapp-cloud: voice note carried no intelligible speech");
      return { ok: false, reason: "empty" };
    }

    return { ok: true, text };
  } catch (err) {
    logger.error({ err, model }, "whatsapp-cloud: transcription failed");
    return { ok: false, reason: "error", error: err instanceof Error ? err.message : String(err) };
  }
}
