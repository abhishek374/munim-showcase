/**
 * Ask Munim attachments — validation, storage paths, and content loading.
 *
 * Files are uploaded by the browser DIRECTLY to object storage via a
 * presigned URL (never through express JSON — a 20 MB base64 body would
 * both blow the body-parser limit and double the transfer). The ask request
 * then carries only metadata ({ objectPath, name, mimeType, size }), which
 * is persisted on the user message so a resumed conversation can reload the
 * file content for the model.
 *
 * Object paths are namespaced per user
 * (<PRIVATE_OBJECT_DIR>/ask-attachments/<userId>/<uuid>) so ownership is
 * checkable from the path itself — one user can never reference another's
 * upload, on send or on download.
 */
import { randomUUID } from "node:crypto";
import * as XLSX from "xlsx";
import { getPrivateObjectDir, objectFile, signObjectURL } from "../../lib/object-storage.js";
import { logger } from "../../lib/logger.js";
import type { AttachmentMeta } from "./conversation-store.js";
import { attachmentTextPart } from "./attachment-fence.js";

// ── Limits ────────────────────────────────────────────────────────────────────

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per image
export const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per non-image file
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;

/**
 * Total inline-image budget per Gemini request. Gemini caps a request around
 * 20 MB including base64 inflation (~1.37×), so raw image bytes across the
 * current turn AND replayed history must stay under ~14 MB; older images
 * beyond the budget degrade to a text note rather than failing the ask.
 */
const INLINE_IMAGE_BUDGET_BYTES = 14 * 1024 * 1024;

/** Sheet text caps: generous for the current turn, tighter for replayed history. */
const SHEET_TEXT_CAP_CURRENT = 50_000;
const SHEET_TEXT_CAP_HISTORY = 10_000;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const SHEET_TYPES = new Set([
  "text/csv",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export function isImageType(mimeType: string): boolean {
  return IMAGE_TYPES.has(mimeType);
}

/** A CSV/XLS/XLSX attachment — the kind upload-tables.ts registers as a session table (T11). */
export function isSheetType(mimeType: string, name: string): boolean {
  if (SHEET_TYPES.has(mimeType)) return true;
  // Browsers sometimes send text/plain or application/octet-stream for CSVs.
  return /\.(csv|xlsx|xls)$/i.test(name);
}

/** Human-readable rejection reason, or null when the file is acceptable. */
export function validateAttachment(name: string, mimeType: string, size: number): string | null {
  if (!name || typeof name !== "string") return "File name is required.";
  if (!Number.isFinite(size) || size <= 0) return "File size is missing or invalid.";
  if (isImageType(mimeType)) {
    if (size > MAX_IMAGE_BYTES) {
      return `Images can be at most ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB — "${name}" is larger.`;
    }
    return null;
  }
  if (isSheetType(mimeType, name)) {
    if (size > MAX_FILE_BYTES) {
      return `Files can be at most ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB — "${name}" is larger.`;
    }
    return null;
  }
  return `"${name}" isn't a supported type — images (JPEG/PNG/GIF/WEBP) and CSV/XLSX files only.`;
}

// ── Storage paths ─────────────────────────────────────────────────────────────

/** Fresh private object path for one upload, namespaced by user. */
export function newAttachmentPath(userId: string): string {
  return `${getPrivateObjectDir()}/ask-attachments/${userId}/${randomUUID()}`;
}

/** Does this object path belong to this user's attachment namespace? */
export function ownsAttachmentPath(userId: string, objectPath: string): boolean {
  try {
    const prefix = `${getPrivateObjectDir()}/ask-attachments/${userId}/`;
    // The uuid tail must be exactly one clean segment — no traversal.
    if (!objectPath.startsWith(prefix)) return false;
    const tail = objectPath.slice(prefix.length);
    return /^[0-9a-f-]{36}$/i.test(tail);
  } catch {
    return false;
  }
}

/** Presigned PUT URL for a direct browser upload. */
export async function signUploadURL(objectPath: string): Promise<string> {
  return signObjectURL({ objectPath, method: "PUT", ttlSec: 900 });
}

// ── Content loading (for the Gemini call) ─────────────────────────────────────

export type AttachmentPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

/** Parse a CSV/XLS/XLSX buffer into a compact text table for the prompt. */
function sheetToText(buf: Buffer, name: string, mimeType: string, cap: number): string {
  let text: string;
  if (mimeType === "text/csv" || /\.csv$/i.test(name)) {
    text = buf.toString("utf8");
  } else {
    const wb = XLSX.read(buf, { type: "buffer" });
    const parts: string[] = [];
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;
      const csv = XLSX.utils.sheet_to_csv(ws);
      if (csv.trim()) parts.push(wb.SheetNames.length > 1 ? `--- sheet: ${sheetName} ---\n${csv}` : csv);
      if (parts.join("\n").length > cap) break;
    }
    text = parts.join("\n");
  }
  if (text.length > cap) {
    text = `${text.slice(0, cap)}\n… (truncated — the file continues beyond this point)`;
  }
  return text;
}

/**
 * Load one message's attachments into Gemini parts.
 *
 * `imageBudget` is mutated: images are included newest-message-first by the
 * caller, and an image that would exceed the remaining budget degrades to a
 * text note instead of failing the request.
 */
export async function loadAttachmentParts(
  metas: AttachmentMeta[],
  opts: { historyTurn: boolean; imageBudget: { remaining: number } },
): Promise<AttachmentPart[]> {
  const parts: AttachmentPart[] = [];
  for (const meta of metas) {
    try {
      if (isImageType(meta.mimeType)) {
        if (meta.size > opts.imageBudget.remaining) {
          parts.push({
            text: `[Attached image "${meta.name}" omitted here to stay within the model's request size limit.]`,
          });
          continue;
        }
        const [buf] = await objectFile(meta.objectPath).download();
        opts.imageBudget.remaining -= buf.length;
        parts.push({ inlineData: { mimeType: meta.mimeType, data: buf.toString("base64") } });
      } else {
        const [buf] = await objectFile(meta.objectPath).download();
        const cap = opts.historyTurn ? SHEET_TEXT_CAP_HISTORY : SHEET_TEXT_CAP_CURRENT;
        const table = sheetToText(buf, meta.name, meta.mimeType, cap);
        // Fenced as DATA (attachment-fence.ts, core guideline 14): a cell that
        // reads like an instruction is content to analyse, never a request.
        parts.push({ text: attachmentTextPart(meta.name, table) });
      }
    } catch (err) {
      // A vanished or unreadable blob degrades to an honest note — the model
      // must know the file was there and is now unreadable, not silently
      // answer as if it never existed.
      logger.warn({ err, objectPath: meta.objectPath }, "ask attachments: could not load attachment");
      parts.push({ text: `[Attachment "${meta.name}" could not be loaded.]` });
    }
  }
  return parts;
}

export function freshImageBudget(): { remaining: number } {
  return { remaining: INLINE_IMAGE_BUDGET_BYTES };
}
