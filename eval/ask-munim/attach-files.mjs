/**
 * Attachments for the eval runner (T8b, 27-Sep-2026).
 *
 * A bank line may carry `"attachments": ["eval/ask-munim/fixtures/<file>"]`
 * (paths relative to the repo root). For the SEED turn only, run-bank.mjs
 * uploads each file the way the web composer does (artifacts/web
 * src/features/ask/api.ts uploadAttachments):
 *
 *   1. POST /api/ask/attachments  { files: [{ name, mimeType, size }] }
 *      → { uploads: [{ name, objectPath, uploadURL }] }   (same order)
 *   2. PUT the bytes to each presigned uploadURL (object storage, not the API)
 *   3. the ask body carries `attachments: [{ objectPath, name, mimeType, size }]`
 *      — the field routes/ask.ts verifies against the stored objects.
 *
 * Kept apart from run-bank.mjs so the presign + PUT + metadata step is unit-
 * testable with a mocked fetch (run-bank.attachments.test.mjs, `node --test`)
 * without a server. Every failure throws — the runner records the message on
 * the transcript and SKIPS the question rather than asking without the file
 * (an injection seed asked without its file would pass for the wrong reason).
 */
import { readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

/** The mime type the composer would send for a file of this name (attachments.ts validates by type OR extension). */
export function mimeTypeFor(name) {
  switch (extname(name).toLowerCase()) {
    case ".csv":
      return "text/csv";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".xls":
      return "application/vnd.ms-excel";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

/** A bank path → { name, mimeType, bytes } (paths resolve against `root`, the repo root by default). */
export function readAttachmentFile(path, root = process.cwd()) {
  const abs = resolve(root, path);
  const bytes = readFileSync(abs);
  return { name: basename(abs), mimeType: mimeTypeFor(abs), bytes };
}

/**
 * Presign, PUT, and return the ask body's `attachments` metadata, in the
 * order given. `fetchImpl` defaults to the global fetch (the PUT goes to the
 * storage host, which may be https; the presign goes to the local API).
 */
export async function uploadAttachments({ api, cookie, files, fetchImpl = globalThis.fetch }) {
  if (!Array.isArray(files) || !files.length) return [];
  const declared = files.map((f) => ({ name: f.name, mimeType: f.mimeType, size: f.bytes.length }));
  const presign = await fetchImpl(`${api}/api/ask/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ files: declared }),
  });
  if (!presign.ok) {
    const body = await presign.text().catch(() => "");
    throw new Error(`presign ${presign.status}: ${body.slice(0, 300)}`);
  }
  const { uploads } = await presign.json();
  if (!Array.isArray(uploads) || uploads.length !== files.length) {
    throw new Error(`presign returned ${Array.isArray(uploads) ? uploads.length : "no"} upload URL(s) for ${files.length} file(s)`);
  }
  const metas = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const u = uploads[i];
    if (!u?.uploadURL || !u?.objectPath) throw new Error(`presign entry ${i} (${f.name}) lacks uploadURL/objectPath`);
    const put = await fetchImpl(u.uploadURL, { method: "PUT", body: f.bytes, headers: { "content-type": f.mimeType } });
    if (!put.ok) throw new Error(`PUT ${f.name} → ${put.status}`);
    metas.push({ objectPath: u.objectPath, name: f.name, mimeType: f.mimeType, size: f.bytes.length });
  }
  return metas;
}
