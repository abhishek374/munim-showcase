/**
 * Pure tests (no Postgres, no data service) for the stale-read fallback in
 * read-through.ts — the 6-Sep-2026 Web Flow "503 while the header says
 * showing previous data" fix.
 *
 * Local dev and the Fly deployments share one Neon, so a snapshot ROW can
 * name an object that only the OTHER environment's payload store holds.
 * The read must walk back to a row this environment can read, and fall
 * through to the cold-miss path only when nothing is readable.
 *
 * The store module is replaced wholesale so @workspace/db is never
 * imported (the real suite in materializations.test.ts hits the live DB).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const state = vi.hoisted(() => ({
  current: null as unknown,
  recent: [] as unknown[],
  enqueue: vi.fn(async () => null as string | null),
}));

vi.mock("./store.js", () => ({
  getSnapshot: vi.fn(async () => state.current),
  getRecentSnapshots: vi.fn(async () => state.recent),
  getSnapshots: vi.fn(async () => []),
  getActiveJobPairs: vi.fn(async () => []),
  getFailedCooldown: vi.fn(async () => null),
  enqueueJobIfSnapshotMissing: (...args: unknown[]) => state.enqueue(...(args as [])),
}));
vi.mock("./data-version.js", () => ({
  fetchDataVersion: async () => ({ dataVersion: "v-current", businessDate: "2026-09-06", computedAt: "" }),
}));
vi.mock("./version-context.js", () => ({ getPinnedDataVersion: () => null }));
vi.mock("./board-catalog.js", () => ({
  buildCanonicalKey: (path: string, query: string) => `v3:${path}${query ? `?${query}` : ""}`,
}));
vi.mock("../../lib/object-storage.js", () => ({
  objectFile: () => {
    throw new Error("object storage must not be touched by these tests");
  },
  getPrivateObjectDir: () => "/munim-storage/.private",
}));

import { InMemoryPayloadStore, sha256Hex } from "./object-store.js";
import { readThrough, setReadThroughPayloadStore, SnapshotPayloadUnreadableError } from "./read-through.js";
import type { SnapshotRow } from "./store.js";

const KEY = "v3:web-flow/summary";

function row(dataVersion: string, objectPath: string, bytes: Buffer, publishedAt: string): SnapshotRow {
  return {
    id: `${dataVersion}-${objectPath}`,
    canonicalKey: KEY,
    dataVersion,
    businessDate: "2026-08-08",
    schemaVersion: 1,
    contentType: "application/json",
    objectPath,
    contentHash: sha256Hex(bytes),
    byteSize: bytes.length,
    computedAt: new Date(publishedAt),
    publishedAt: new Date(publishedAt),
    freshnessClass: "daily",
  };
}

const flyBytes = Buffer.from('{"origin":"fly","version":"older"}');
const localBytes = Buffer.from('{"origin":"local-dev","version":"newest"}');

let store: InMemoryPayloadStore;
const originalFetch = global.fetch;
const originalObjectDir = process.env["PRIVATE_OBJECT_DIR"];

beforeEach(() => {
  store = new InMemoryPayloadStore();
  setReadThroughPayloadStore(store);
  state.current = null;
  state.recent = [];
  state.enqueue.mockClear();
  process.env["MATERIALIZATION_WAIT_TIMEOUT_MS"] = "2000";
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalObjectDir === undefined) delete process.env["PRIVATE_OBJECT_DIR"];
  else process.env["PRIVATE_OBJECT_DIR"] = originalObjectDir;
});

/** Rows as the shared Neon held them on 6-Sep: newest published by local dev, older by Fly. */
function seedWebFlowRows(): { newestLocal: SnapshotRow; olderFly: SnapshotRow } {
  const newestLocal = row("c3207c69", "/test/materializations/abc/c3207c69/x.json", localBytes, "2026-09-05T16:24:18Z");
  const olderFly = row("5eba7300", "/munim-storage/.private/materializations/abc/5eba7300/y.json", flyBytes, "2026-09-05T11:55:34Z");
  return { newestLocal, olderFly };
}

describe("readThrough stale fallback — Fly (object storage configured)", () => {
  beforeEach(() => {
    process.env["PRIVATE_OBJECT_DIR"] = "/munim-storage/.private";
  });

  it("skips a newest row this environment cannot read and serves the older readable one as stale", async () => {
    const { newestLocal, olderFly } = seedWebFlowRows();
    store.putAt(olderFly.objectPath, flyBytes); // Fly holds only what Fly published
    state.recent = [newestLocal, olderFly];

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(true);
    expect(result.snapshot.dataVersion).toBe("5eba7300");
    expect(result.payload.toString()).toBe(flyBytes.toString());
    // No current row → a background refresh is still requested, exactly as before.
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });

  it("falls back to an older readable row when the CURRENT-version row was published elsewhere", async () => {
    const { olderFly } = seedWebFlowRows();
    const currentLocal = row("v-current", "/test/materializations/abc/v-current/z.json", localBytes, "2026-09-06T08:00:00Z");
    store.putAt(olderFly.objectPath, flyBytes);
    state.current = currentLocal;
    state.recent = [currentLocal, olderFly];

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(true);
    expect(result.snapshot.dataVersion).toBe("5eba7300");
    // The current row exists, so re-enqueueing it would be a no-op — not requested.
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("serves a readable current row fresh without consulting older rows", async () => {
    const currentFly = row("v-current", "/munim-storage/.private/materializations/abc/v-current/z.json", flyBytes, "2026-09-06T08:00:00Z");
    store.putAt(currentFly.objectPath, flyBytes);
    state.current = currentFly;
    state.recent = [currentFly];

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(false);
    expect(result.snapshot.dataVersion).toBe("v-current");
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("reports the unreadable current row as the cause when no older row is readable either", async () => {
    const { newestLocal } = seedWebFlowRows();
    const currentLocal = row("v-current", "/test/materializations/abc/v-current/z.json", localBytes, "2026-09-06T08:00:00Z");
    state.current = currentLocal;
    state.recent = [currentLocal, newestLocal];

    await expect(readThrough("web-flow/summary", "")).rejects.toBeInstanceOf(SnapshotPayloadUnreadableError);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("proceeds to the cold-miss path (durable job + wait) when no row at all is readable and none is current", async () => {
    const { newestLocal } = seedWebFlowRows();
    state.recent = [newestLocal];

    // Nothing publishes, no active job → the waiter rejects fast rather than
    // waiting the full timeout (existing behaviour, now reached via the chain).
    await expect(readThrough("web-flow/summary", "")).rejects.toThrow(/failed before publishing|Timed out/);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("readThrough stale fallback — local dev (no object storage)", () => {
  beforeEach(() => {
    delete process.env["PRIVATE_OBJECT_DIR"];
  });

  it("prefers an older row already held in this process over a data-service round trip", async () => {
    const { newestLocal, olderFly } = seedWebFlowRows();
    store.putAt(olderFly.objectPath, flyBytes);
    state.recent = [newestLocal, olderFly];
    global.fetch = vi.fn(async () => {
      throw new Error("the data service must not be consulted when bytes are already in memory");
    }) as typeof fetch;

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(true);
    expect(result.snapshot.dataVersion).toBe("5eba7300");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("re-reads the data service exactly once for the newest row when this process holds nothing", async () => {
    const { newestLocal, olderFly } = seedWebFlowRows();
    state.recent = [newestLocal, olderFly];
    const fresh = '{"origin":"data-service"}';
    global.fetch = vi.fn(async () => new Response(fresh, { status: 200 })) as typeof fetch;

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(true);
    expect(result.snapshot.dataVersion).toBe("c3207c69");
    expect(result.payload.toString()).toBe(fresh);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain("/data/v3/web-flow/summary");
    // Parked under the row's own path so the next read is an in-memory hit.
    expect(store.has(newestLocal.objectPath)).toBe(true);
  });

  it("re-reads the data service for CURRENT data when the current row is not in memory, before any older row", async () => {
    const { olderFly } = seedWebFlowRows();
    const currentElsewhere = row("v-current", "/munim-storage/.private/materializations/abc/v-current/z.json", localBytes, "2026-09-06T08:00:00Z");
    store.putAt(olderFly.objectPath, flyBytes); // an older row IS in memory — must not win
    state.current = currentElsewhere;
    state.recent = [currentElsewhere, olderFly];
    const fresh = '{"origin":"data-service","version":"current"}';
    global.fetch = vi.fn(async () => new Response(fresh, { status: 200 })) as typeof fetch;

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(false);
    expect(result.snapshot.dataVersion).toBe("v-current");
    expect(result.payload.toString()).toBe(fresh);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("falls back to an older in-memory row (stale) when the current re-read fails, with only one data-service call", async () => {
    const { olderFly } = seedWebFlowRows();
    const currentElsewhere = row("v-current", "/munim-storage/.private/materializations/abc/v-current/z.json", localBytes, "2026-09-06T08:00:00Z");
    store.putAt(olderFly.objectPath, flyBytes);
    state.current = currentElsewhere;
    state.recent = [currentElsewhere, olderFly];
    global.fetch = vi.fn(async () => new Response("at capacity", { status: 503 })) as typeof fetch;

    const result = await readThrough("web-flow/summary", "");

    expect(result.isStale).toBe(true);
    expect(result.snapshot.dataVersion).toBe("5eba7300");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces a busy data service as a plain failure (not as an unreadable snapshot)", async () => {
    const { newestLocal } = seedWebFlowRows();
    state.recent = [newestLocal];
    global.fetch = vi.fn(async () => new Response("at capacity", { status: 503 })) as typeof fetch;

    const err = await readThrough("web-flow/summary", "").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SnapshotPayloadUnreadableError);
    expect((err as Error).message).toMatch(/Data service 503/);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
