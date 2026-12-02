/**
 * fetchTableProfile — the profile_table tool's data-service call. Bare
 * fetch mocked directly (no data-service process), same style
 * materializations.test.ts uses for its upstream calls.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTableProfile } from "./table-profile-tool.js";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe("fetchTableProfile", () => {
  it("GETs /data/v3/profile/<table>, with ?top when given", async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ table: "a_new_table", rows: 10, sampled: false, dateColumn: null, grainCandidates: [], dimensions: [], identifiers: [], text: [], columns: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const r = await fetchTableProfile("a_new_table", 5);
    expect("error" in r).toBe(false);
    expect((r as { table: string }).table).toBe("a_new_table");
    expect(calls[0]).toMatch(/\/data\/v3\/profile\/a_new_table\?top=5$/);
  });

  it("omits ?top when not given", async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await fetchTableProfile("dim_sku");
    expect(calls[0]).toMatch(/\/data\/v3\/profile\/dim_sku$/);
  });

  it("a 404 becomes a hint pointing at the TABLE INDEX and describe_table, not a throw", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ detail: "Unknown v3 table 'nope'" }), { status: 404 })) as typeof fetch;
    const r = await fetchTableProfile("nope");
    expect("error" in r).toBe(true);
    expect((r as { error: string }).error).toMatch(/Unknown v3 table/);
    expect((r as { error: string }).error).toMatch(/TABLE INDEX/);
  });

  it("a non-404 HTTP failure is reported, not thrown", async () => {
    global.fetch = vi.fn(async () => new Response("boom", { status: 503 })) as typeof fetch;
    const r = await fetchTableProfile("sales_line");
    expect((r as { error: string }).error).toMatch(/HTTP 503/);
  });

  it("a network failure is reported, not thrown", async () => {
    global.fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const r = await fetchTableProfile("sales_line");
    expect((r as { error: string }).error).toMatch(/unreachable/);
  });

  it("an empty table name is rejected before any fetch", async () => {
    const spy = vi.fn();
    global.fetch = spy as unknown as typeof fetch;
    const r = await fetchTableProfile("  ");
    expect((r as { error: string }).error).toMatch(/table is required/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("fetchTableProfile × session upload tables (T11)", () => {
  it("adds ?owner= for an upload_ table given the options form, keeps ?top, and leaves a real table alone", async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await fetchTableProfile("upload_0123456789ab", { owner: "u1", top: 5 });
    expect(calls[0]).toMatch(/\/data\/v3\/profile\/upload_0123456789ab\?top=5&owner=u1$/);
    await fetchTableProfile("dim_sku", { owner: "u1" });
    expect(calls[1]).toMatch(/\/data\/v3\/profile\/dim_sku$/);
    // The positional form is untouched.
    await fetchTableProfile("dim_sku", 3, 1000);
    expect(calls[2]).toMatch(/\/data\/v3\/profile\/dim_sku\?top=3$/);
  });

  it("a 404 / 403 on an upload says to attach the file again rather than pointing at the TABLE INDEX", async () => {
    global.fetch = vi.fn(async () => new Response("{}", { status: 404 })) as typeof fetch;
    const gone = await fetchTableProfile("upload_0123456789ab", { owner: "u1" });
    expect((gone as { error: string }).error).toMatch(/unknown upload table upload_0123456789ab .* attach the file again/);
    global.fetch = vi.fn(async () => new Response("{}", { status: 403 })) as typeof fetch;
    const foreign = await fetchTableProfile("upload_0123456789ab", { owner: "u2" });
    expect((foreign as { error: string }).error).toMatch(/not yours to read/);
  });
});
