/**
 * S3-compatible object storage client, replacing the earlier sidecar/GCS setup
 * that only worked inside the previous host's sandbox (http://127.0.0.1:1106 does not
 * exist anywhere else). Works against Tigris, AWS S3, Cloudflare R2, or any
 * other S3-API-compatible provider — configured entirely via env vars, no
 * vendor-specific code.
 *
 * Deliberately mirrors the subset of the @google-cloud/storage `File`/`Bucket`
 * API that lib/object-storage.ts and whatsapp/auth-store.ts already call
 * (bucket().file().save/download/exists/delete, bucket().getFiles({prefix})),
 * including its `[value]` tuple return convention and `.code` error shape, so
 * neither call site needed to change beyond swapping the client constructor.
 */
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { PassThrough, type Readable } from "node:stream";

export interface S3CompatFile {
  save(content: string | Buffer, opts?: { contentType?: string }): Promise<void>;
  download(): Promise<[Buffer]>;
  exists(): Promise<[boolean]>;
  delete(opts?: { ignoreNotFound?: boolean }): Promise<void>;
  getSignedUrl(opts: { method: "GET" | "PUT"; ttlSec: number }): Promise<string>;
  getMetadata(): Promise<[{ contentType?: string; size?: number }]>;
  /** Returns immediately; the S3 fetch runs async and pipes into the stream, emitting 'error' on failure. */
  createReadStream(): Readable;
}

export interface S3CompatBucket {
  file(name: string): S3CompatFile;
  getFiles(opts: { prefix: string }): Promise<[Array<{ name: string }>]>;
}

let cachedClient: S3Client | null = null;

function s3Client(): S3Client {
  if (cachedClient) return cachedClient;
  const endpoint = process.env["S3_ENDPOINT"];
  const accessKeyId = process.env["S3_ACCESS_KEY_ID"];
  const secretAccessKey = process.env["S3_SECRET_ACCESS_KEY"];
  const region = process.env["S3_REGION"] || "auto";
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set — object storage is required.",
    );
  }
  cachedClient = new S3Client({ region, endpoint, credentials: { accessKeyId, secretAccessKey } });
  return cachedClient;
}

/** Reset the cached client (used the same way the old sidecar client rotated on auth errors). */
export function resetS3Client(): void {
  cachedClient = null;
}

/** Normalizes AWS SDK v3 errors to the `.code` shape callers already branch on. */
function normalizeError(err: unknown): Error & { code?: number | string } {
  const e = err as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
    code?: string;
    message?: string;
  };
  const httpStatus = e?.$metadata?.httpStatusCode;
  const isMissing = e?.name === "NoSuchKey" || e?.name === "NotFound" || httpStatus === 404;
  const normalized = err instanceof Error ? err : new Error(e?.message ?? String(err));
  (normalized as Error & { code?: number | string }).code = isMissing
    ? 404
    : (httpStatus ?? e?.code ?? undefined);
  return normalized as Error & { code?: number | string };
}

export function bucket(bucketName: string): S3CompatBucket {
  return {
    file(name: string): S3CompatFile {
      return {
        async save(content, opts) {
          const client = s3Client();
          try {
            await client.send(
              new PutObjectCommand({
                Bucket: bucketName,
                Key: name,
                Body: typeof content === "string" ? Buffer.from(content) : content,
                ContentType: opts?.contentType,
              }),
            );
          } catch (err) {
            throw normalizeError(err);
          }
        },
        async download(): Promise<[Buffer]> {
          const client = s3Client();
          try {
            const res = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: name }));
            const bytes = await res.Body!.transformToByteArray();
            return [Buffer.from(bytes)];
          } catch (err) {
            throw normalizeError(err);
          }
        },
        async exists(): Promise<[boolean]> {
          const client = s3Client();
          try {
            await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: name }));
            return [true];
          } catch (err) {
            const normalized = normalizeError(err);
            if (normalized.code === 404) return [false];
            throw normalized;
          }
        },
        async delete(opts) {
          const client = s3Client();
          try {
            await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: name }));
          } catch (err) {
            const normalized = normalizeError(err);
            if (opts?.ignoreNotFound && normalized.code === 404) return;
            throw normalized;
          }
        },
        async getMetadata(): Promise<[{ contentType?: string; size?: number }]> {
          const client = s3Client();
          try {
            const res = await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: name }));
            return [{ contentType: res.ContentType, size: res.ContentLength }];
          } catch (err) {
            throw normalizeError(err);
          }
        },
        createReadStream(): Readable {
          const pass = new PassThrough();
          void (async () => {
            try {
              const client = s3Client();
              const res = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: name }));
              if (!res.Body) {
                pass.emit("error", new Error("Empty response body"));
                return;
              }
              (res.Body as unknown as Readable).pipe(pass);
            } catch (err) {
              pass.emit("error", normalizeError(err));
            }
          })();
          return pass;
        },
        async getSignedUrl({ method, ttlSec }): Promise<string> {
          const client = s3Client();
          const command =
            method === "PUT"
              ? new PutObjectCommand({ Bucket: bucketName, Key: name })
              : new GetObjectCommand({ Bucket: bucketName, Key: name });
          try {
            return await getSignedUrl(client, command, { expiresIn: ttlSec });
          } catch (err) {
            throw normalizeError(err);
          }
        },
      };
    },
    async getFiles({ prefix }): Promise<[Array<{ name: string }>]> {
      const client = s3Client();
      const names: Array<{ name: string }> = [];
      let ContinuationToken: string | undefined;
      try {
        do {
          const res = await client.send(
            new ListObjectsV2Command({ Bucket: bucketName, Prefix: prefix, ContinuationToken }),
          );
          for (const obj of res.Contents ?? []) {
            if (obj.Key) names.push({ name: obj.Key });
          }
          ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
        } while (ContinuationToken);
      } catch (err) {
        throw normalizeError(err);
      }
      return [names];
    },
  };
}
