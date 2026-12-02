/**
 * The committed demo fixtures are public. They must never name or link to the real tenant
 * (PilotStore): not in a saved answer, not in a board payload (28-Sep: two product images pointed at
 * the tenant's own Shopify CDN), not in the question list. Re-recording must keep this green.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../demo-fixtures");

function files(d: string): string[] {
  return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith(".json") ? [path.join(d, e.name)] : [],
  );
}

describe("demo fixtures", () => {
  const all = files(dir);

  it("exist", () => {
    expect(all.length).toBeGreaterThan(0);
  });

  it("never name the real tenant", () => {
    const hits = all.filter((f) => /pilotstore|pilot store/i.test(fs.readFileSync(f, "utf8")));
    expect(hits.map((f) => path.relative(dir, f))).toEqual([]);
  });

  it("list only answers that exist", () => {
    const index = JSON.parse(fs.readFileSync(path.join(dir, "ask", "index.json"), "utf8")) as { id: string }[];
    for (const q of index) expect(fs.existsSync(path.join(dir, "ask", `${q.id}.json`))).toBe(true);
  });
});
