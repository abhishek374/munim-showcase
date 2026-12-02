/**
 * undeclared-tables.ts — the agent's TABLE INDEX discovery line for a v3
 * table with no TableDef. Real SEMANTIC_LAYER (not mocked): the point of the
 * module is to diff against it, so a fake layer would prove nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetUndeclaredTablesCache, undeclaredTablesLine, warmUndeclaredTables } from "./undeclared-tables.js";

const originalFetch = global.fetch;
beforeEach(() => {
  resetUndeclaredTablesCache();
});
afterEach(() => {
  global.fetch = originalFetch;
  resetUndeclaredTablesCache();
});

describe("warmUndeclaredTables / undeclaredTablesLine", () => {
  it("is empty before the first warm resolves", () => {
    expect(undeclaredTablesLine()).toBe("");
  });

  it("names a manifest table the semantic layer has not declared, and drops a declared one (by its RAW table name, not its semantic name)", async () => {
    global.fetch = vi.fn(async () =>
      // agg_trading_day: the real file behind the declared v4_trading_day
      // (schema.ts realSource) — must NOT appear. a_new_table: nothing
      // declares it — must appear.
      new Response(JSON.stringify(["agg_trading_day", "a_new_table"]), { status: 200, headers: { "content-type": "application/json" } }),
    ) as typeof fetch;
    warmUndeclaredTables();
    await vi.waitFor(() => expect(undeclaredTablesLine()).not.toBe(""));
    const line = undeclaredTablesLine();
    expect(line).toContain("a_new_table");
    expect(line).not.toContain("agg_trading_day");
    expect(line).toMatch(/profile_table/);
    expect(line).toMatch(/never describe_table/);
  });

  it("every manifest table declared: the line is empty, not a bare label", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify(["agg_trading_day"]), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    warmUndeclaredTables();
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalled());
    // Let the in-flight promise settle.
    await new Promise((r) => setTimeout(r, 0));
    expect(undeclaredTablesLine()).toBe("");
  });

  it("a data-service failure leaves the line empty rather than throwing out of the fire-and-forget call", async () => {
    global.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as typeof fetch;
    expect(() => warmUndeclaredTables()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(undeclaredTablesLine()).toBe("");
  });

  it("warms once per process — a second call does not fetch again", async () => {
    const fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    warmUndeclaredTables();
    warmUndeclaredTables();
    await new Promise((r) => setTimeout(r, 0));
    warmUndeclaredTables();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
