/**
 * dimension-resolver tests — fetch mocked (no live data service). Pins the
 * resolution contract: right-column/wrong-value, wrong-column/right-family,
 * ambiguous/unknown values, and the synthetic "web" store_id.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { resolveDimensionFilter, validIdsForColumn, _testResetCache } from "./dimension-resolver.js";
import * as storesModule from "./stores.js";

const STORES = [
  { id: "s6", name: "Malleshwaram" },
  { id: "s9", name: "Yelahanka" },
];
const DROPS = [
  { id: "d1", name: "Monsoon Gifting Range" },
  { id: "d2", name: "Independence Day Special" },
];

beforeEach(() => {
  vi.restoreAllMocks();
  _testResetCache();
  storesModule.storeNameById.clear();
  for (const s of STORES) storesModule.storeNameById.set(s.id, s.name);
  vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/data/v3/drops")) {
        return { ok: true, json: async () => DROPS } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    }),
  );
});

describe("resolveDimensionFilter", () => {
  it("returns null for a column that isn't a known dimension family", async () => {
    expect(await resolveDimensionFilter("category", "Candles")).toBeNull();
  });

  it("returns null when the value already is the correct id on the correct column", async () => {
    expect(await resolveDimensionFilter("store_id", "s9")).toBeNull();
  });

  it("resolves a guessed/wrong-case value on the RIGHT column (the original store_id bug)", async () => {
    const r = await resolveDimensionFilter("store_id", "malleshwaram");
    expect(r).toMatchObject({ column: "store_id", value: "s6" });
  });

  it("resolves the WRONG column entirely to the family's real id column (board-01)", async () => {
    const r = await resolveDimensionFilter("store_name", "Yelahanka");
    expect(r).toMatchObject({ column: "store_id", value: "s9" });
  });

  it("treats 'web' as a valid store_id even though it's not a physical store", async () => {
    expect(await resolveDimensionFilter("store_id", "web")).toBeNull();
    expect(await resolveDimensionFilter("store_id", "Web")).toMatchObject({ column: "store_id", value: "web" });
  });

  it("returns 'unresolved' for a value with no confident match", async () => {
    expect(await resolveDimensionFilter("store_id", "nonexistent-store")).toBe("unresolved");
  });

  it("generalizes to a second family (drops) via the /data/drops endpoint", async () => {
    const r = await resolveDimensionFilter("drop_name", "independence day special");
    expect(r).toMatchObject({ column: "drop_id", value: "d2" });
  });

  it("resolves a drop_id typo/case mismatch on the right column too", async () => {
    const r = await resolveDimensionFilter("drop_id", "D1");
    expect(r).toMatchObject({ column: "drop_id", value: "d1" });
  });
});

describe("validIdsForColumn", () => {
  it("lists real ids for a known family, including the synthetic web store", async () => {
    const ids = await validIdsForColumn("store_id");
    expect(ids).toEqual(expect.arrayContaining(["s6", "s9", "web"]));
  });

  it("returns null for an unknown column", async () => {
    expect(await validIdsForColumn("category")).toBeNull();
  });
});
