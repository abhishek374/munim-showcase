/**
 * Downloading inbound media from Meta's Graph API.
 *
 * A sibling of cloud-client.ts rather than a method on CloudSender: sending is
 * a POST to our own phone number's /messages endpoint, downloading is two GETs
 * against a completely different host, and a `CloudSender` that could also
 * fetch arbitrary media would be a wider interface for dm-handler to depend on
 * than it needs. Same credential (WHATSAPP_CLOUD_ACCESS_TOKEN), same
 * never-throws contract, separate concern.
 *
 * THE TWO-CALL FLOW, and why it is two calls: a webhook never inlines media
 * bytes — it carries a media id. Exchanging that id for content is
 *
 *   1. GET https://graph.facebook.com/{version}/{media-id}   (bearer token)
 *      -> JSON { url, mime_type, sha256, file_size, id, messaging_product }
 *   2. GET that `url`                                        (bearer token)
 *      -> the actual bytes
 *
 * The `url` from step 1 points at a Meta CDN host, is valid for about five
 * minutes, and — the part that trips people up — STILL requires the
 * Authorization header. Fetching it unauthenticated returns a 401 that looks
 * like an expired link.
 */
import { logger } from "../../lib/logger.js";
import type { CloudApiConfig } from "./config.js";

/**
 * The most media of ANY kind we will pull down and hand to Gemini inline.
 *
 * Two ceilings meet here. WhatsApp itself caps an audio message at 16 MB, and
 * a Gemini request carrying inline data has to stay under roughly 20 MB —
 * where base64 inflates the payload by about 4/3, so 12 MB of opus becomes
 * ~16 MB on the wire and still leaves headroom for the prompt. 12 MB is also
 * far past any plausible voice note: WhatsApp records opus at roughly 1 MB a
 * minute, so this is a runaway/hostile-input guard, not a product limit.
 *
 * CHECKED FOR IMAGES (2026-09-05) and deliberately left shared rather than
 * split per type. WhatsApp caps an inbound photo at 5 MB, and features/ask's
 * own upload path caps an image at 10 MB (MAX_IMAGE_BYTES) because the
 * per-request inline image budget is ~14 MB — so this 12 MB ceiling sits above
 * everything WhatsApp can actually deliver and below what Gemini will take. A
 * second, image-specific constant would encode the same outcome twice and give
 * a future edit two places to disagree. The one genuinely image-specific piece
 * is the mime allowlist, which is `geminiImageMimeType` below.
 */
export const MAX_MEDIA_BYTES = 12 * 1024 * 1024;

export interface DownloadedMedia {
  bytes: Buffer;
  /** Meta's reported mime type, or the response's, unnormalised. */
  mimeType: string;
}

export type MediaDownloadFailure =
  /** The clip is bigger than we are willing to hand to the model. */
  | "too-large"
  /** Anything else: lookup failed, link expired, network died, empty body. */
  | "unavailable";

export type MediaDownloadResult =
  | ({ ok: true } & DownloadedMedia)
  | { ok: false; reason: MediaDownloadFailure; error?: string };

/**
 * The narrow interface dm-handler depends on, so its tests inject a fake and
 * never reach the network.
 */
export interface MediaDownloader {
  download(mediaId: string): Promise<MediaDownloadResult>;
}

/**
 * A downloader that never rejects.
 *
 * Same reasoning as createCloudSender: by the time this runs the webhook has
 * already returned 200, so a rejection has nowhere to go but an unhandled
 * promise rejection. Every failure comes back as { ok: false } with a reason
 * the caller can turn into an honest reply.
 */
export function createMediaDownloader(
  config: CloudApiConfig,
  fetchImpl: typeof fetch = fetch,
): MediaDownloader {
  const authHeaders = {
    Authorization: `Bearer ${config.accessToken}`,
    // Meta's CDN has been observed to refuse requests with no User-Agent,
    // returning a bare 403 that reads exactly like a permissions problem.
    "User-Agent": "Munim/1.0",
  };

  return {
    async download(mediaId: string): Promise<MediaDownloadResult> {
      try {
        // ── 1. media id -> temporary URL ─────────────────────────────────────
        const lookupUrl = `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(mediaId)}`;
        const lookupRes = await fetchImpl(lookupUrl, { headers: authHeaders });
        const lookup: unknown = await lookupRes.json().catch(() => null);

        if (!lookupRes.ok) {
          const error = extractGraphError(lookup) ?? `HTTP ${lookupRes.status}`;
          logger.error({ mediaId, status: lookupRes.status, error }, "whatsapp-cloud: media lookup failed");
          return { ok: false, reason: "unavailable", error };
        }

        const meta = lookup !== null && typeof lookup === "object" ? (lookup as Record<string, unknown>) : {};
        const url = typeof meta["url"] === "string" ? meta["url"] : null;
        if (!url) {
          logger.error({ mediaId }, "whatsapp-cloud: media lookup returned no url");
          return { ok: false, reason: "unavailable", error: "no-media-url" };
        }

        // Reject on the DECLARED size before spending the bandwidth. The
        // downloaded length is checked again below, because file_size is
        // advisory and a lying or absent value must not become the only guard.
        const declared = typeof meta["file_size"] === "number" ? meta["file_size"] : null;
        if (declared !== null && declared > MAX_MEDIA_BYTES) {
          logger.warn({ mediaId, bytes: declared }, "whatsapp-cloud: media too large — not downloaded");
          return { ok: false, reason: "too-large" };
        }

        // ── 2. temporary URL -> bytes (same bearer token) ────────────────────
        const binRes = await fetchImpl(url, { headers: authHeaders });
        if (!binRes.ok) {
          const error = `HTTP ${binRes.status}`;
          logger.error({ mediaId, status: binRes.status }, "whatsapp-cloud: media download failed");
          return { ok: false, reason: "unavailable", error };
        }

        const bytes = Buffer.from(await binRes.arrayBuffer());
        if (bytes.length === 0) {
          logger.error({ mediaId }, "whatsapp-cloud: media download returned an empty body");
          return { ok: false, reason: "unavailable", error: "empty-body" };
        }
        if (bytes.length > MAX_MEDIA_BYTES) {
          logger.warn({ mediaId, bytes: bytes.length }, "whatsapp-cloud: media larger than declared — discarded");
          return { ok: false, reason: "too-large" };
        }

        // Prefer the Graph metadata's mime type over the CDN response's: the
        // CDN routinely serves application/octet-stream, which tells the model
        // nothing about how to decode the clip.
        const mimeType =
          (typeof meta["mime_type"] === "string" ? meta["mime_type"] : null) ??
          binRes.headers.get("content-type") ??
          "application/octet-stream";

        return { ok: true, bytes, mimeType };
      } catch (err) {
        logger.error({ err, mediaId }, "whatsapp-cloud: media download threw");
        return {
          ok: false,
          reason: "unavailable",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

/**
 * Meta's mime string -> one Gemini will accept, or null if it is not audio.
 *
 * Two transformations, both load-bearing:
 *   - Strip codec parameters. WhatsApp sends "audio/ogg; codecs=opus" and the
 *     Gemini API rejects the parameterised form outright.
 *   - Fold aliases onto the spellings Gemini documents, so an "audio/mpeg" or
 *     an "audio/x-m4a" from a shared file is not refused for a naming detail.
 *
 * Returning null (rather than guessing) for a non-audio type is what keeps a
 * mislabelled attachment from costing a model call before it fails.
 */
export function geminiAudioMimeType(raw: string | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(";")[0]!.trim().toLowerCase();

  const aliases: Record<string, string> = {
    "audio/mpeg": "audio/mp3",
    "audio/mpga": "audio/mp3",
    "audio/mp4": "audio/aac",
    "audio/x-m4a": "audio/aac",
    "audio/m4a": "audio/aac",
    "audio/opus": "audio/ogg",
    "audio/vorbis": "audio/ogg",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/x-aiff": "audio/aiff",
  };
  const normalised = aliases[base] ?? base;

  // Gemini's documented audio inputs. An allowlist, not a "starts with audio/"
  // check: a type the API will reject should fail here, cheaply, rather than
  // one HTTP round trip later.
  const supported = new Set([
    "audio/wav",
    "audio/mp3",
    "audio/aiff",
    "audio/aac",
    "audio/ogg",
    "audio/flac",
  ]);
  return supported.has(normalised) ? normalised : null;
}

/**
 * Meta's mime string -> one Gemini will accept, or null if it is not an image.
 *
 * The image twin of geminiAudioMimeType, and the same three jobs: strip
 * parameters (Meta has been seen to append `; charset=` on a CDN-sourced
 * type), fold the aliases people actually send, and refuse anything outside
 * Gemini's documented image inputs BEFORE a model call is spent on it.
 *
 * What is deliberately NOT here: `image/gif` and `image/svg+xml`. Gemini does
 * not take either as an image part, and WhatsApp does not send them for a
 * photo — an animated GIF arrives as `type: "video"` and a sticker as
 * `type: "sticker"`, both of which the parser already keeps out of this path.
 * Listing them would only invent a way for a non-photo to reach the model.
 */
export function geminiImageMimeType(raw: string | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(";")[0]!.trim().toLowerCase();

  const aliases: Record<string, string> = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
  };
  const normalised = aliases[base] ?? base;

  // Gemini's documented image inputs. An allowlist, not a "starts with
  // image/" check, for the same reason as the audio one: a type the API will
  // reject should fail here, cheaply, rather than one HTTP round trip later.
  // heic/heif are included because an iPhone photo shared from the gallery
  // can arrive in either — WhatsApp usually transcodes to jpeg, but "usually"
  // is not a contract worth a failed answer.
  const supported = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
  ]);
  return supported.has(normalised) ? normalised : null;
}

/** Graph errors arrive as { error: { message, code, error_subcode } }. */
function extractGraphError(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object") return null;
  const error = (payload as { error?: unknown }).error;
  if (error === null || typeof error !== "object") return null;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : null;
}
