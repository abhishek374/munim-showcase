/**
 * Object Storage payload adapter for materialization snapshots.
 *
 * Stores immutable JSON or Buffer payloads in S3-compatible object storage.
 * The path layout is:
 * /<bucket>/materializations/<canonicalKey-hash>/<dataVersion>/<contentHash>.<ext>
 *
 * Production: uses PRIVATE_OBJECT_DIR from env. Local dev / tests: falls back to
 * (or explicitly injects) an InMemoryPayloadStore via the PayloadStore interface —
 * see `defaultPayloadStore` below, which read-through.ts and worker.ts both use.
 */
import crypto from "crypto";
import { objectFile, getPrivateObjectDir } from "../../lib/object-storage.js";
import { logger } from "../../lib/logger.js";

// ── PayloadStore interface (for dependency injection in tests) ─────────────────

export interface PayloadStore {
  put(
    key: string,
    version: string,
    bytes: Buffer,
    contentType: string,
    contentHash?: string,
  ): Promise<string>;
  get(objectPath: string): Promise<Buffer>;
}

// ── Production Object Storage adapter ─────────────────────────────────────────

function makeObjectPath(
  canonicalKey: string,
  dataVersion: string,
  contentType: string,
  contentHash: string,
): string {
  const keyHash = crypto.createHash("sha256").update(canonicalKey).digest("hex").slice(0, 16);
  const ext = contentType === "application/json" ? ".json" : ".bin";
  const dir = getPrivateObjectDir();
  return `${dir}/materializations/${keyHash}/${dataVersion}/${contentHash}${ext}`;
}

export const objectStoragePayloadStore: PayloadStore = {
  async put(
    canonicalKey: string,
    dataVersion: string,
    bytes: Buffer,
    contentType: string,
    contentHash = sha256Hex(bytes),
  ): Promise<string> {
    const objectPath = makeObjectPath(canonicalKey, dataVersion, contentType, contentHash);
    await objectFile(objectPath).save(bytes, { contentType });
    logger.debug({ objectPath, byteSize: bytes.length }, "Materialization payload stored");
    return objectPath;
  },

  async get(objectPath: string): Promise<Buffer> {
    const [contents] = await objectFile(objectPath).download();
    return contents as Buffer;
  },
};

/** True when real object storage (an S3-compatible bucket) is configured. */
export function isObjectStorageConfigured(): boolean {
  return Boolean(process.env["PRIVATE_OBJECT_DIR"]);
}

/**
 * Startup gate for the materialization worker. Object storage is REQUIRED in
 * production — but in local dev, with no bucket configured, there is
 * deliberately no local equivalent to fall back to for real persistence, so
 * this no longer hard-fails: it warns and lets the worker start against the
 * in-memory local-dev store (`defaultPayloadStore` below) instead. Data is
 * lost on every restart, which is fine for a dev session but means don't
 * treat local materialized snapshots as durable.
 */
export function assertMaterializationStorageConfigured(): void {
  if (isObjectStorageConfigured()) {
    getPrivateObjectDir();
    return;
  }
  logger.warn(
    "PRIVATE_OBJECT_DIR is not set — materialization worker starting against an " +
      "in-memory local-dev payload store (lost on every restart). Expected outside " +
      "production; see .claude/skills/munim-dev-loop.",
  );
}

// ── In-memory adapter (tests inject their own instance; local dev shares the
// singleton below) ─────────────────────────────────────────────────────────

export class InMemoryPayloadStore implements PayloadStore {
  private readonly store = new Map<string, Buffer>();

  async put(
    canonicalKey: string,
    dataVersion: string,
    bytes: Buffer,
    contentType: string,
    contentHash = sha256Hex(bytes),
  ): Promise<string> {
    const ext = contentType === "application/json" ? ".json" : ".bin";
    const path =
      `/test/materializations/${Buffer.from(canonicalKey).toString("hex")}` +
      `/${dataVersion}/${contentHash}${ext}`;
    this.store.set(path, bytes);
    return path;
  }

  async get(objectPath: string): Promise<Buffer> {
    const buf = this.store.get(objectPath);
    if (!buf) throw new Error(`Object not found: ${objectPath}`);
    return buf;
  }

  /**
   * Local-dev only: cache bytes under a path this process did NOT write —
   * a snapshot row another process (production, sharing the same Neon)
   * published into ITS object storage. read-through re-fetches the payload
   * from the data service and parks it here so the next read is a hit.
   */
  putAt(objectPath: string, bytes: Buffer): void {
    this.store.set(objectPath, bytes);
  }

  /** Test helper: check if a path has been stored. */
  has(objectPath: string): boolean {
    return this.store.has(objectPath);
  }

  /** Test helper: clear all stored payloads. */
  clear(): void {
    this.store.clear();
  }
}

// ── Default store selection ───────────────────────────────────────────────────

/**
 * ONE shared in-memory store for the local-dev fallback — worker.ts writes
 * through it (`put`) and read-through.ts reads through it (`get`); they must
 * be the same instance or a write from one is invisible to the other. Only
 * ever used when `isObjectStorageConfigured()` is false at module load
 * (evaluated once — an env var doesn't change mid-process).
 */
const _localDevPayloadStore = new InMemoryPayloadStore();

export const defaultPayloadStore: PayloadStore = isObjectStorageConfigured()
  ? objectStoragePayloadStore
  : _localDevPayloadStore;

// ── Payload hashing ───────────────────────────────────────────────────────────

export function sha256Hex(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
