/**
 * Reference-tile matcher — deterministic, runs on every board/tile ask, so
 * the guards matter as much as the hits: one generic word must never match.
 */
import { describe, expect, it } from "vitest";
import { buildReferenceBlock, findReferencedTile, type CandidateTile } from "./reference-tile.js";

const tiles: CandidateTile[] = [
  { key: "sales-snapshot", title: "Sales snapshot", source: "spec", question: "last ten days by channel" },
  { key: "store-pace", title: "August pace, store by store", source: "spec" },
  { key: "top-cats", title: "This week's top categories", source: "ask", columns: ["Category", "Units"] },
];

describe("findReferencedTile", () => {
  it("matches a full title substring, tolerant of plural", () => {
    expect(
      findReferencedTile("a tile very similar to sales snapshots but monthly", tiles)?.key,
    ).toBe("sales-snapshot");
  });

  it("matches when all significant title tokens appear", () => {
    expect(findReferencedTile("same layout as the august store pace view", tiles)?.key).toBe("store-pace");
  });

  it("never matches on one generic word", () => {
    expect(findReferencedTile("show me sales for yesterday", tiles)).toBeNull();
    expect(findReferencedTile("top stores this week", tiles)).toBeNull();
  });

  it("prefers the longest (most specific) title on overlap", () => {
    const t = [
      { key: "a", title: "Sales", source: "spec" },
      { key: "b", title: "Sales snapshot", source: "spec" },
    ] as CandidateTile[];
    expect(findReferencedTile("like the sales snapshot tile", t)?.key).toBe("b");
  });
});

describe("buildReferenceBlock", () => {
  it("carries structure and the change-only-what-was-asked directive", () => {
    const block = buildReferenceBlock(tiles[2]!);
    expect(block).toContain('template: "This week\'s top categories"');
    expect(block).toContain("Category | Units");
    expect(block).toMatch(/changing ONLY what the/);
    expect(block).toMatch(/PLANNER:/);
  });
});
