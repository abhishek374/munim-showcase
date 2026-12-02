/**
 * auth-store lazy-loading behavior, against a fake S3-compat bucket.
 *
 * Deliberately imports only "./auth-store.js" (never "./index.js") so this
 * suite never pulls in the db-backed modules and can run without
 * DATABASE_URL or any real S3/Tigris credentials.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const blobs = new Map<string, string>();
let downloadCount = 0;

vi.mock("../../lib/s3-compat.js", () => {
  class FakeFile {
    constructor(private name: string) {}
    async download(): Promise<[Buffer]> {
      downloadCount += 1;
      if (!blobs.has(this.name)) {
        throw Object.assign(new Error("not found"), { code: 404 });
      }
      return [Buffer.from(blobs.get(this.name)!, "utf-8")];
    }
    async save(content: string): Promise<void> {
      blobs.set(this.name, content);
    }
    async delete(): Promise<void> {
      blobs.delete(this.name);
    }
    async exists(): Promise<[boolean]> {
      return [blobs.has(this.name)];
    }
  }
  class FakeBucket {
    file(name: string) {
      return new FakeFile(name);
    }
    async getFiles({ prefix }: { prefix: string }) {
      return [[...blobs.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }))];
    }
  }
  return {
    bucket: (_name: string) => new FakeBucket(),
    resetS3Client: () => {},
  };
});

process.env["PRIVATE_OBJECT_DIR"] = "/test-bucket/.private";
const PREFIX = ".private/whatsapp-auth/development";

beforeEach(() => {
  blobs.clear();
  downloadCount = 0;
  vi.resetModules();
});

describe("usePersistentAuthState — lazy loading", () => {
  it("fetches only creds at startup, not the rest of the key set", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({ hello: "creds" }));
    blobs.set(`${PREFIX}/session-abc.json`, JSON.stringify({ hello: "session" }));

    const { usePersistentAuthState } = await import("./auth-store.js");
    await usePersistentAuthState("test-user", "whatsapp-auth/development");

    expect(downloadCount).toBe(1);
  });

  it("fetches a session key lazily on first get() and serves later gets from cache", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({}));
    blobs.set(`${PREFIX}/session-abc.json`, JSON.stringify([1, 2, 3]));

    const { usePersistentAuthState } = await import("./auth-store.js");
    const { state } = await usePersistentAuthState("test-user", "whatsapp-auth/development");

    const first = await state.keys.get("session", ["abc"]);
    expect(first["abc"]).toEqual([1, 2, 3]);
    const afterFirstFetch = downloadCount;

    const second = await state.keys.get("session", ["abc"]);
    expect(second["abc"]).toEqual([1, 2, 3]);
    expect(downloadCount).toBe(afterFirstFetch);
  });

  it("dedupes concurrent first-touch fetches for the same key into one download", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({}));
    blobs.set(`${PREFIX}/session-abc.json`, JSON.stringify("v"));

    const { usePersistentAuthState } = await import("./auth-store.js");
    const { state } = await usePersistentAuthState("test-user", "whatsapp-auth/development");

    const before = downloadCount;
    const [a, b] = await Promise.all([
      state.keys.get("session", ["abc"]),
      state.keys.get("session", ["abc"]),
    ]);
    expect(a["abc"]).toBe("v");
    expect(b["abc"]).toBe("v");
    expect(downloadCount).toBe(before + 1);
  });

  it("returns nothing for a JID with no stored session, without throwing", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({}));

    const { usePersistentAuthState } = await import("./auth-store.js");
    const { state } = await usePersistentAuthState("test-user", "whatsapp-auth/development");

    const result = await state.keys.get("session", ["never-seen"]);
    expect(result["never-seen"]).toBeUndefined();
  });

  it("writes are readable immediately and land in storage once flushed", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({}));

    const { usePersistentAuthState, flushAuthWrites } = await import("./auth-store.js");
    const { state } = await usePersistentAuthState("test-user", "whatsapp-auth/development");

    await state.keys.set({ session: { xyz: Buffer.from("session-data") as unknown as never } });
    const readBack = await state.keys.get("session", ["xyz"]);
    expect(readBack["xyz"]).toBeTruthy();

    await flushAuthWrites();
    expect(blobs.has(`${PREFIX}/session-xyz.json`)).toBe(true);
  });

  it("removing a key clears the cache and deletes the blob once flushed", async () => {
    blobs.set(`${PREFIX}/creds.json`, JSON.stringify({}));
    blobs.set(`${PREFIX}/session-abc.json`, JSON.stringify("v"));

    const { usePersistentAuthState, flushAuthWrites } = await import("./auth-store.js");
    const { state } = await usePersistentAuthState("test-user", "whatsapp-auth/development");

    await state.keys.get("session", ["abc"]); // populate the cache first
    await state.keys.set({ session: { abc: null } });
    const afterRemove = await state.keys.get("session", ["abc"]);
    expect(afterRemove["abc"]).toBeUndefined();

    await flushAuthWrites();
    expect(blobs.has(`${PREFIX}/session-abc.json`)).toBe(false);
  });
});
