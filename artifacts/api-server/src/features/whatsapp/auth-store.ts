/**
 * WhatsApp feature — persistent Baileys auth state in S3-compatible object storage.
 *
 * Why this exists: the container filesystem is wiped on every restart and
 * redeploy, so `useMultiFileAuthState(AUTH_DIR)` loses the WhatsApp session
 * every time and operators must re-pair. This adapter keeps the same blob
 * semantics (one JSON document per key, BufferJSON encoding) but stores the
 * blobs in the app's object storage bucket, which survives restarts.
 *
 * Design:
 *  - Blobs are loaded lazily, one key at a time, the first time Baileys
 *    actually asks for them — `creds` is the only blob fetched eagerly at
 *    startup. Once fetched, a key stays cached in memory for the life of the
 *    process, so this isn't a repeated-round-trip cost on the hot decrypt
 *    path — see usePersistentAuthState for why eager bulk-loading everything
 *    at boot (the original design) doesn't scale past a few thousand keys.
 *  - Writes update memory synchronously and flush to object storage
 *    asynchronously, serialized per key so concurrent updates cannot
 *    interleave. A failed flush is logged but does not crash the session:
 *    the in-memory state remains authoritative until the next restart.
 *  - One-time migration: if the bucket has no credentials but the legacy
 *    local AUTH_DIR does, the local files are uploaded first, so an already
 *    paired sender does not need to re-pair after this upgrade.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { bucket as s3Bucket, resetS3Client, type S3CompatBucket } from "../../lib/s3-compat.js";
import {
  initAuthCreds,
  BufferJSON,
  proto,
  type AuthenticationState,
  type AuthenticationCreds,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { logger } from "../../lib/logger.js";
import { AUTH_DIR } from "./state.js";

/**
 * Long-lived S3-compatible credentials don't expire the way the previous host's
 * sidecar token did (~1h), but a call can still fail with a stale/invalid
 * credential (e.g. rotated access key) — rotate the underlying client on a
 * TTL and retry once with a fresh one whenever a call fails with an auth
 * error, same behavior as before the migration off that sidecar.
 */
const STORAGE_CLIENT_TTL_MS = 10 * 60_000;
let cachedClientAt = 0;
const STORAGE_OPERATION_MAX_ATTEMPTS = 3;
const STORAGE_RETRY_BASE_DELAY_MS = 500;

function getStorageBucket(bucketName: string): S3CompatBucket {
  if (Date.now() - cachedClientAt >= STORAGE_CLIENT_TTL_MS) {
    resetS3Client();
    cachedClientAt = Date.now();
  }
  return s3Bucket(bucketName);
}

export function isRetryableStorageError(err: unknown): boolean {
  const code = (err as { code?: number | string } | null)?.code;
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  const retryableCodes = new Set([
    401,
    403,
    408,
    429,
    500,
    502,
    503,
    504,
    "ECONNRESET",
    "ECONNABORTED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
  ]);
  return (
    retryableCodes.has(code as number | string) ||
    message.includes("invalid credentials") ||
    message.includes("socket hang up") ||
    message.includes("connection terminated") ||
    message.includes("connection reset") ||
    message.includes("network error")
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withStorage<T>(
  bucketName: string,
  op: (bucket: S3CompatBucket) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= STORAGE_OPERATION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await op(getStorageBucket(bucketName));
    } catch (err) {
      if (!isRetryableStorageError(err) || attempt === STORAGE_OPERATION_MAX_ATTEMPTS) {
        throw err;
      }
      const retryInMs = STORAGE_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      logger.warn(
        { attempt, retryInMs, err },
        "Object storage request failed while restoring WhatsApp auth — retrying with a fresh client",
      );
      resetS3Client();
      cachedClientAt = 0;
      await delay(retryInMs);
    }
  }
  throw new Error("Unreachable storage retry state");
}

/**
 * The fixed prefix the pre-multi-user code always used. Preserved exactly so
 * the founder's `whatsapp_connection` row (backfilled to this value — see
 * ensure-schema.ts) keeps reading/writing the SAME object-storage keys his
 * live session already has. Only ever matched by that one legacy row; every
 * user created after this feature shipped gets a fresh `.../users/<id>` path.
 */
export const LEGACY_AUTH_PREFIX =
  process.env["NODE_ENV"] === "production" ? "whatsapp-auth/production" : "whatsapp-auth/development";

/**
 * Blob key prefix inside the private object dir. `authPrefix` is the
 * per-user prefix resolved by registry.ts (env-namespaced already — dev and
 * prod share the same bucket; if two users, or dev and prod, shared one
 * prefix, both would open the same WhatsApp socket and kick each other off).
 */
function bucketAndPrefix(authPrefix: string): { bucketName: string; prefix: string } {
  const dir = process.env["PRIVATE_OBJECT_DIR"] ?? "";
  if (!dir) {
    throw new Error(
      "PRIVATE_OBJECT_DIR is not set — object storage is required for WhatsApp session persistence. " +
        "Provision App Storage and restart.",
    );
  }
  // PRIVATE_OBJECT_DIR looks like "/<bucket>/.private"
  const parts = dir.replace(/^\//, "").split("/");
  const bucketName = parts[0]!;
  const basePrefix = parts.slice(1).join("/");
  const prefix = basePrefix ? `${basePrefix}/${authPrefix}` : authPrefix;
  return { bucketName, prefix };
}

/** Same sanitization useMultiFileAuthState applies to file names. */
function fixFileName(file: string): string {
  return file.replace(/\//g, "__").replace(/:/g, "-");
}

/**
 * Per-key write serialization: a chain of promises per (user, blob key) so a
 * slow earlier write can never overwrite a newer value (writes apply in
 * order), and two users' concurrent writes to the same logical key name
 * (e.g. both have a "creds" blob) never share a chain.
 */
const writeChains = new Map<string, Promise<void>>();
const cachedAuthStates = new Map<
  string,
  { state: AuthenticationState; saveCreds: () => Promise<void> }
>();

function queueWrite(chainKey: string, op: () => Promise<void>): void {
  const prev = writeChains.get(chainKey) ?? Promise.resolve();
  const next = prev
    .then(op)
    .catch((err) => {
      logger.error({ err, chainKey }, "WhatsApp auth blob write failed — in-memory state still valid");
    });
  writeChains.set(chainKey, next);
}

/** Wait for all queued blob writes to settle (used by tests and shutdown). */
export async function flushAuthWrites(): Promise<void> {
  await Promise.all([...writeChains.values()]);
}

// ── Blob primitives ───────────────────────────────────────────────────────────

async function listAuthBlobNames(authPrefix: string): Promise<string[]> {
  const { bucketName, prefix } = bucketAndPrefix(authPrefix);
  const [files] = await withStorage(bucketName, (b) => b.getFiles({ prefix: `${prefix}/` }));
  return files.map((f) => f.name);
}

async function downloadBlob(authPrefix: string, objectName: string): Promise<string> {
  const { bucketName } = bucketAndPrefix(authPrefix);
  const [buf] = await withStorage(bucketName, (b) => b.file(objectName).download());
  return buf.toString("utf-8");
}

function uploadBlob(authPrefix: string, objectName: string, content: string): Promise<void> {
  const { bucketName } = bucketAndPrefix(authPrefix);
  return withStorage(bucketName, (b) =>
    b.file(objectName).save(content, { contentType: "application/json" }),
  ).then(() => undefined);
}

async function deleteBlob(authPrefix: string, objectName: string): Promise<void> {
  const { bucketName } = bucketAndPrefix(authPrefix);
  await withStorage(bucketName, (b) => b.file(objectName).delete({ ignoreNotFound: true }));
}

function objectNameFor(authPrefix: string, key: string): string {
  const { prefix } = bucketAndPrefix(authPrefix);
  return `${prefix}/${fixFileName(key)}.json`;
}

/**
 * Map over items with at most `limit` operations in flight.
 *
 * Used for bulk operations across every blob in the bucket (currently just
 * `clearPersistedCredentials`, on logout). A restored session can hold
 * thousands of Baileys signal-key blobs (11,316 on the account behind a past
 * incident), and firing every request at once via `Promise.all` risked the
 * same kind of rate-limit burst that motivated moving `usePersistentAuthState`
 * off eager bulk-loading in the first place. Bounding it keeps the total work
 * the same but flattens the spike.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

/** Max simultaneous requests for a bulk operation across all blobs — see mapWithConcurrency. */
const AUTH_STORAGE_CONCURRENCY = 20;

// ── Public surface ────────────────────────────────────────────────────────────

/**
 * Whether a restorable WhatsApp session exists in object storage for this
 * user's auth prefix.
 *
 * Checks for the single `creds` blob rather than LISTING every object under the
 * prefix. The list returned thousands of names just to answer a yes/no, and it
 * ran at boot on every instance — before any download bound could apply. A
 * session is only restorable if `creds` is present (the signal keys are useless
 * without it), so one existence check is both cheaper and the correct signal.
 */
export async function hasPersistedCredentials(authPrefix: string): Promise<boolean> {
  const { bucketName } = bucketAndPrefix(authPrefix);
  const [exists] = await withStorage(bucketName, (b) =>
    b.file(objectNameFor(authPrefix, "creds")).exists(),
  );
  return exists;
}

/** Delete every persisted auth blob for this user (real logout / fresh pairing). */
export async function clearPersistedCredentials(userId: string, authPrefix: string): Promise<void> {
  await flushAuthWrites();
  const names = await listAuthBlobNames(authPrefix);
  await mapWithConcurrency(names, AUTH_STORAGE_CONCURRENCY, (n) => deleteBlob(authPrefix, n));
  cachedAuthStates.delete(userId);
  logger.info(
    { userId, count: names.length },
    "Persisted WhatsApp credentials cleared from object storage",
  );
}

/**
 * One-time migration: if object storage is empty but the legacy local
 * AUTH_DIR has credential files, upload them so the current pairing survives.
 *
 * Only ever applies to the LEGACY auth prefix (the founder's pre-existing
 * connection) — the local AUTH_DIR is a single shared directory left over
 * from before object storage existed, so running this for any other user's
 * (fresh, per-user) prefix would wrongly attribute the founder's old local
 * files to somebody else. `isLegacyPath` is true only when `authPrefix`
 * equals the exact fixed prefix computed the old way — see registry.ts.
 */
async function migrateLocalIfNeeded(authPrefix: string, isLegacyPath: boolean): Promise<void> {
  if (!isLegacyPath) return;
  const names = await listAuthBlobNames(authPrefix);
  if (names.length > 0) return; // bucket already authoritative

  let localFiles: string[] = [];
  try {
    localFiles = (await fs.readdir(AUTH_DIR)).filter((f) => f.endsWith(".json"));
  } catch {
    return; // no local dir — nothing to migrate
  }
  if (localFiles.length === 0) return;

  logger.info({ count: localFiles.length }, "Migrating local WhatsApp credentials to object storage");
  await Promise.all(
    localFiles.map(async (f) => {
      const content = await fs.readFile(path.join(AUTH_DIR, f), "utf-8");
      // Local names already carry the .json suffix and fixFileName sanitization.
      const key = f.replace(/\.json$/, "");
      await uploadBlob(authPrefix, objectNameFor(authPrefix, key), content);
    }),
  );
  logger.info("Local WhatsApp credentials migrated — object storage is now the source of truth");
}

/**
 * Build the lazy, on-demand-fetching Baileys `{ state, saveCreds }` pair for
 * one user, mirroring useMultiFileAuthState but backed by object storage.
 *
 * Blobs are loaded lazily, one key at a time, the first time Baileys actually
 * asks for them — `creds` is the only blob fetched eagerly. Baileys' own
 * `SignalKeyStore` interface is async, so this isn't a compromise: eagerly
 * downloading every session/sender-key/pre-key blob at boot doesn't buy
 * anything Baileys needs, and at scale (thousands of per-contact/per-group
 * blobs — 11,316 on the account behind the incident this replaced) it turned
 * every restart into a slow full-bucket download before WhatsApp could come
 * up, and kept all of it resident in memory for the life of the process.
 * Once fetched, a key stays cached in memory for the life of the process.
 */
export async function usePersistentAuthState(
  userId: string,
  authPrefix: string,
): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  // Reconnecting an already-restored session must not re-fetch every key it
  // already touched. The cache is process-local, per user; a fresh deployment
  // still restores from durable object storage, and credential clearing above
  // invalidates this user's entry before any new pairing flow.
  const already = cachedAuthStates.get(userId);
  if (already) return already;

  const isLegacyPath = authPrefix === LEGACY_AUTH_PREFIX;
  await migrateLocalIfNeeded(authPrefix, isLegacyPath);

  // Keys in the cache are logical Baileys keys (e.g. "creds",
  // "session-1234...") without path or .json suffix, populated the first
  // time each one is actually requested rather than all at once at startup.
  const cache = new Map<string, string>();
  // Dedupes concurrent first-touch fetches for the same key (Baileys can
  // request the same id from more than one in-flight decrypt at once).
  const pending = new Map<string, Promise<string | null>>();
  // Every blob write for this user is chained under its own namespace so it
  // never shares a write-ordering chain with another user's same-named key.
  const chainNs = `${userId}:`;

  const fetchBlob = async (key: string): Promise<string | null> => {
    try {
      return await downloadBlob(authPrefix, objectNameFor(authPrefix, key));
    } catch (err) {
      // No blob yet is the common case (most keys are never written — e.g. a
      // contact we've never exchanged a Signal session with). Baileys treats
      // an absent key as missing and re-syncs it, same as a deleted one.
      if ((err as { code?: number }).code === 404) return null;
      throw err;
    }
  };

  const getCached = (key: string): Promise<string | null> => {
    const fixed = fixFileName(key);
    if (cache.has(fixed)) return Promise.resolve(cache.get(fixed)!);
    const inFlight = pending.get(fixed);
    if (inFlight) return inFlight;
    const fetching = fetchBlob(key).then((raw) => {
      pending.delete(fixed);
      if (raw !== null) cache.set(fixed, raw);
      return raw;
    });
    pending.set(fixed, fetching);
    return fetching;
  };

  const readJson = async <T>(key: string): Promise<T | null> => {
    const raw = await getCached(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw, BufferJSON.reviver) as T;
    } catch (err) {
      logger.error({ err, key }, "Corrupt WhatsApp auth blob — treating as missing");
      return null;
    }
  };

  const writeJson = (key: string, value: unknown): void => {
    const fixed = fixFileName(key);
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    cache.set(fixed, serialized);
    queueWrite(chainNs + fixed, () => uploadBlob(authPrefix, objectNameFor(authPrefix, key), serialized));
  };

  const removeKey = (key: string): void => {
    const fixed = fixFileName(key);
    cache.delete(fixed);
    queueWrite(chainNs + fixed, () => deleteBlob(authPrefix, objectNameFor(authPrefix, key)));
  };

  const creds: AuthenticationCreds = (await readJson<AuthenticationCreds>("creds")) ?? initAuthCreds();

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const data: { [id: string]: SignalDataTypeMap[T] } = {};
        // Concurrent, not sequential — a resync can ask for dozens of ids in
        // one call, and awaiting each fetch in turn would serialize network
        // round-trips that don't depend on each other. getCached's pending
        // map keeps duplicate ids across overlapping calls from double-fetching.
        await Promise.all(
          ids.map(async (id) => {
            let value = await readJson<SignalDataTypeMap[T]>(`${type}-${id}`);
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(
                value as Record<string, unknown>,
              ) as unknown as SignalDataTypeMap[T];
            }
            if (value) data[id] = value;
          }),
        );
        return data;
      },
      set: async (data) => {
        for (const category in data) {
          const entries = data[category as keyof SignalDataTypeMap];
          for (const id in entries) {
            const value = entries[id];
            const key = `${category}-${id}`;
            if (value) writeJson(key, value);
            else removeKey(key);
          }
        }
      },
    },
  };

  const built = {
    state,
    saveCreds: async () => {
      writeJson("creds", creds);
    },
  };
  cachedAuthStates.set(userId, built);
  return built;
}
