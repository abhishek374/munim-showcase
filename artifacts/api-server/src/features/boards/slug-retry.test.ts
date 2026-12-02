/** withSlugRetry: a unique-violation on the slug retries with a suffix; anything else surfaces. */
import { describe, expect, it } from "vitest";
import { isUniqueViolation, withSlugRetry } from "./board-store.js";

const dup = () => Object.assign(new Error("duplicate key"), { code: "23505" });
const wrapped = () => Object.assign(new Error("Failed query"), { cause: dup() });

describe("withSlugRetry", () => {
  it("returns the first successful insert and keeps the base slug when free", async () => {
    const tried: string[] = [];
    const out = await withSlugRetry("copy-of-sales", async (slug) => { tried.push(slug); return slug; });
    expect(out).toBe("copy-of-sales");
    expect(tried).toEqual(["copy-of-sales"]);
  });

  it("retries with a random suffix on a unique violation (raw or Drizzle-wrapped)", async () => {
    const tried: string[] = [];
    let n = 0;
    const out = await withSlugRetry("copy-of-sales", async (slug) => {
      tried.push(slug);
      n += 1;
      if (n === 1) throw dup();
      if (n === 2) throw wrapped();
      return slug;
    });
    expect(tried).toHaveLength(3);
    expect(out).toMatch(/^copy-of-sales-[a-z0-9]{4}$/);
  });

  it("gives up after five attempts and rethrows other errors immediately", async () => {
    let n = 0;
    await expect(withSlugRetry("x", async () => { n += 1; throw dup(); })).rejects.toThrow("duplicate key");
    expect(n).toBe(5);
    let m = 0;
    await expect(withSlugRetry("x", async () => { m += 1; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(m).toBe(1);
  });

  it("isUniqueViolation recognises both shapes and nothing else", () => {
    expect(isUniqueViolation(dup())).toBe(true);
    expect(isUniqueViolation(wrapped())).toBe(true);
    expect(isUniqueViolation(new Error("x"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
