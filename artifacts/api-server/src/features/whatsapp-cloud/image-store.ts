/**
 * An inbound WhatsApp photo -> an Ask Munim conversation attachment.
 *
 * WHY THIS EXISTS. read-image.ts gives the text-only planner something to plan
 * from, but a description is not the picture: "the shelf is about a third
 * full" cannot be re-examined, and the answer model would be reasoning over
 * Munim's own paraphrase rather than over what the user actually sent. The
 * fix is not a new mechanism — features/ask/attachments.ts already sends an
 * image to Gemini inline as base64 alongside the question, for every web
 * upload. This module is the ~40 lines that get a WhatsApp photo INTO that
 * mechanism, and nothing more.
 *
 * The one real difference from the web path is who does the upload. A browser
 * PUTs its own file to a presigned URL and sends us only the metadata; a
 * WhatsApp photo arrives as bytes we already hold, so the server writes it
 * itself. Everything downstream — the per-user object path, the ownership
 * check that path encodes, the validation, the inline replay on later turns —
 * is the web path's, unchanged and unforked.
 *
 * NEVER THROWS, and the caller treats a null as a degradation rather than a
 * failure: the answer still lands, grounded on the reading, just without the
 * pixels. That asymmetry is deliberate. Object storage being briefly
 * unreachable should cost the user some fidelity, not their answer.
 */
import { logger } from "../../lib/logger.js";
import { objectFile } from "../../lib/object-storage.js";
import { newAttachmentPath, validateAttachment } from "../ask/attachments.js";
import type { AttachmentMeta } from "../ask/conversation-store.js";
import type { DownloadedMedia } from "./media-client.js";

/**
 * The narrow interface dm-handler depends on, so its tests inject a fake and
 * never reach object storage. Returns null when the photo could not be
 * stashed, for any reason.
 */
export type ImageStasher = (
  userId: string,
  media: DownloadedMedia,
  wamid: string,
) => Promise<AttachmentMeta | null>;

/** Extensions only for the display name — the mime type is what the model reads. */
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
};

/**
 * A stable, human-readable name for a photo WhatsApp gave no filename for.
 *
 * Derived from the wamid rather than random so the same delivery always names
 * the same file — a redelivery that slipped past the dedupe set overwrites its
 * own object instead of littering a second copy. The wamid is sliced and
 * stripped because it is long and full of characters that read badly in a
 * filename; it is a label in the prompt, not an identifier anything looks up.
 */
function displayName(wamid: string, mimeType: string): string {
  const ext = EXTENSIONS[mimeType.split(";")[0]!.trim().toLowerCase()] ?? "jpg";
  const tail = wamid.replace(/[^A-Za-z0-9]/g, "").slice(-10) || "photo";
  return `whatsapp-photo-${tail}.${ext}`;
}

/**
 * Write one downloaded photo into the user's own attachment namespace.
 *
 * The path comes from newAttachmentPath(userId), which is what makes the
 * result safe to persist on a conversation turn: ownership is checkable from
 * the path itself, so a stashed WhatsApp photo is subject to exactly the same
 * "one user can never reference another's upload" rule as a web upload.
 */
export const stashInboundImage: ImageStasher = async (userId, media, wamid) => {
  const name = displayName(wamid, media.mimeType);
  const mimeType = media.mimeType.split(";")[0]!.trim().toLowerCase();

  // The same gate a web upload passes. It should never fire here —
  // media-client's ceiling is below MAX_IMAGE_BYTES and the mime type has
  // already cleared geminiImageMimeType — but running it means the two entry
  // points cannot drift into disagreeing about what an acceptable image is.
  const rejection = validateAttachment(name, mimeType, media.bytes.length);
  if (rejection) {
    logger.warn({ userId, rejection }, "whatsapp-cloud: inbound photo rejected by attachment validation");
    return null;
  }

  try {
    const objectPath = newAttachmentPath(userId);
    await objectFile(objectPath).save(media.bytes, { contentType: mimeType });
    return { objectPath, name, mimeType, size: media.bytes.length };
  } catch (err) {
    // Degradation, not failure — see the module header. The answer still runs
    // on the reading; it just will not have the pixels behind it.
    logger.warn({ err, userId }, "whatsapp-cloud: could not stash the inbound photo — answering without it");
    return null;
  }
};
