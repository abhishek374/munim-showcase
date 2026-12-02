/**
 * Minimal S3-compatible object storage access for user file uploads (Tigris /
 * AWS S3 / any S3-API-compatible provider — see lib/s3-compat.ts).
 *
 * Deliberately separate from features/whatsapp/auth-store.ts — that module is
 * scoped to Baileys session blobs and must not be repurposed. This one signs
 * upload/download URLs and reads objects under PRIVATE_OBJECT_DIR.
 */
import { bucket as s3Bucket, type S3CompatFile } from "./s3-compat.js";

export function getPrivateObjectDir(): string {
  const dir = process.env["PRIVATE_OBJECT_DIR"] ?? "";
  if (!dir) {
    throw new Error(
      "PRIVATE_OBJECT_DIR is not set — object storage is required for file attachments.",
    );
  }
  return dir.replace(/\/$/, "");
}

/** "/<bucket>/<...path>" → { bucketName, objectName } */
export function parseObjectPath(path: string): { bucketName: string; objectName: string } {
  const p = path.startsWith("/") ? path : `/${path}`;
  const parts = p.split("/");
  if (parts.length < 3) throw new Error(`Invalid object path: ${path}`);
  return { bucketName: parts[1]!, objectName: parts.slice(2).join("/") };
}

export function objectFile(objectPath: string): S3CompatFile {
  const { bucketName, objectName } = parseObjectPath(objectPath);
  return s3Bucket(bucketName).file(objectName);
}

/** Presigned URL, generated directly against the configured S3-compatible endpoint. */
export async function signObjectURL(opts: {
  objectPath: string;
  method: "GET" | "PUT";
  ttlSec: number;
}): Promise<string> {
  return objectFile(opts.objectPath).getSignedUrl({ method: opts.method, ttlSec: opts.ttlSec });
}
