/**
 * searchValues / describeCandidates — the value-discovery data-service calls,
 * bare fetch mocked directly (no data-service process), the same style
 * table-profile-tool.test.ts uses. T11 follow-up: `?owner=` rides along for a
 * session upload table only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeCandidates, searchValues } from "./value-search-tool.js";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function capture(status = 200, body: unknown = { candidates: [] }): string[] {
  const calls: string[] = [];
  global.fetch = vi.fn(async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

describe("searchValues", () => {
  it("GETs /data/v3/values/search with table, column, query and k — no owner for a universe table", async () => {
    const calls = capture();
    await searchValues("dim_store", "store_name", "Koramangla", 10);
    expect(calls[0]).toMatch(/\/data\/v3\/values\/search\?table=dim_store&column=store_name&query=Koramangla&k=10$/);
    // An owner given for a universe table is NOT sent — the pre-T11 URL.
    await searchValues("dim_store", "store_name", "Koramangla", 10, undefined, { owner: "u1" });
    expect(calls[1]).toBe(calls[0]);
  });

  it("adds ?owner= for an upload_ table (T11)", async () => {
    const calls = capture();
    await searchValues("upload_0123456789ab", "SKU", "decor", 10, undefined, { owner: "u1" });
    expect(calls[0]).toMatch(/\/data\/v3\/values\/search\?table=upload_0123456789ab&column=SKU&query=decor&k=10&owner=u1$/);
    // …and sends none when the caller has no owner to give.
    await searchValues("upload_0123456789ab", "SKU", "decor", 10);
    expect(calls[1]).not.toContain("owner=");
  });

  it("an upload's 404 says attach the file again; a 400 carries the data service's detail", async () => {
    capture(404, { detail: "unknown v3 table 'upload_0123456789ab'" });
    const r = await searchValues("upload_0123456789ab", "SKU", "x", 10, undefined, { owner: "u1" });
    expect((r as { error: string }).error).toMatch(/unknown upload table upload_0123456789ab .*attach the file again/);
    capture(400, { detail: "unknown upload table upload_0123456789ab — attach the file again" });
    const r2 = await searchValues("upload_0123456789ab", "SKU", "x", 10, undefined, { owner: "u2" });
    expect((r2 as { error: string }).error).toMatch(/HTTP 400 .*unknown upload table upload_0123456789ab — attach the file again/);
    capture(404, { detail: "unknown v3 table 'nope'" });
    const r3 = await searchValues("nope", "c", "x");
    expect((r3 as { error: string }).error).toBe('unknown v3 table "nope"');
  });

  it("an empty query or table is rejected before any fetch", async () => {
    const calls = capture();
    expect(await searchValues("dim_store", "store_name", "  ")).toEqual({ error: "query is required" });
    expect(await searchValues(" ", "store_name", "x")).toEqual({ error: "table and column are required" });
    expect(calls).toHaveLength(0);
  });
});

describe("describeCandidates", () => {
  it("adds ?owner= only for an upload_ table", async () => {
    const calls = capture(200, { table: "dim_sku", idColumn: "sku_id", candidates: [] });
    await describeCandidates("dim_sku", "sku_id", ["a", "b"], undefined, { owner: "u1" });
    expect(calls[0]).toMatch(/\/data\/v3\/values\/describe\?table=dim_sku&idColumn=sku_id&ids=a%2Cb$/);
    await describeCandidates("upload_0123456789ab", "SKU", ["a"], undefined, { owner: "u1" });
    expect(calls[1]).toMatch(/ids=a&owner=u1$/);
  });
});
