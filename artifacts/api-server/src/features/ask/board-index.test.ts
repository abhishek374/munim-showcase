import { describe, expect, it } from "vitest";
import {
  alreadyReadBoard,
  boardSlugsToRead,
  boardsReadIn,
  BOARD_INDEX_HEADER,
  BOARD_READS_HEADER,
  loadBoardIndex,
  MAX_BOARD_READS,
  mergeBoardReads,
  readBoard,
  readBoards,
  renderBoardIndex,
  withBoardReads,
  type BoardIndexDeps,
  type BoardIndexEntry,
} from "./board-index.js";

const SALES: BoardIndexEntry = { slug: "sales-hourly", title: "Sales Live Tracking", description: "Today against the forecast.", tiles: ["Right now — how is today going"] };
const CATALOG: BoardIndexEntry = { slug: "product-catalogue", title: "Product Catalogue", description: "", tiles: ["Catalog pulse", "Top sellers — what sold most"] };

describe("loadBoardIndex", () => {
  const deps = (over: Partial<BoardIndexDeps> = {}): BoardIndexDeps => ({
    listBoards: async () => [
      { slug: "sales-hourly", title: "Sales Live Tracking", description: "Today  against\nthe forecast." },
      { slug: "wip", title: "WIP", description: "" },
      { slug: "hidden-board", title: "Hidden", description: "x" },
    ],
    boardTiles: async (slug) => (slug === "sales-hourly" ? ["Right now — how is today going"] : []),
    isBoardVisible: (slug) => slug !== "hidden-board",
    ...over,
  });

  it("lists visible boards with tiles, description on one line", async () => {
    const index = await loadBoardIndex("u1", deps());
    expect(index).toEqual([{ slug: "sales-hourly", title: "Sales Live Tracking", description: "Today against the forecast.", tiles: ["Right now — how is today going"] }]);
  });

  it("a store failure is an empty index, never a throw", async () => {
    expect(await loadBoardIndex("u1", deps({ listBoards: async () => { throw new Error("db down"); } }))).toEqual([]);
  });
});

describe("renderBoardIndex", () => {
  it("names each board's slug, description and tiles", () => {
    const text = renderBoardIndex([SALES, CATALOG], "plan");
    expect(text.startsWith(BOARD_INDEX_HEADER)).toBe(true);
    expect(text).toContain(`- sales-hourly "Sales Live Tracking": Today against the forecast. Tiles: Right now — how is today going.`);
    expect(text).toContain(`- product-catalogue "Product Catalogue". Tiles: Catalog pulse; Top sellers — what sold most.`);
    expect(text).toContain(`"boards"`);
    expect(renderBoardIndex([SALES], "agent")).toContain("read_board");
  });

  it("no boards, no block", () => {
    expect(renderBoardIndex([], "plan")).toBe("");
  });
});

describe("boardSlugsToRead", () => {
  it("keeps only indexed slugs, once each, up to the cap", () => {
    const allowed = ["a", "b", "c", "d"];
    expect(boardSlugsToRead(["b", "x", "b", "a"], allowed)).toEqual(["b", "a"]);
    expect(boardSlugsToRead(["a", "b", "c", "d"], allowed)).toHaveLength(MAX_BOARD_READS);
    expect(boardSlugsToRead("a", allowed)).toEqual([]);
  });
});

describe("readBoard / readBoards", () => {
  const numbers = async (e: BoardIndexEntry) => `BOARD NUMBERS — board "${e.title}", 1 tile`;

  it("a board read carries its numbers block and its action items", async () => {
    const text = await readBoard(CATALOG, "u1", { numbers, summary: async () => null, overall: async () => null, actionLines: async () => ["- ACT TODAY: Batman SKU velocity −63% — ₹30.3k"] });
    expect(text).toContain("BOARD NUMBERS");
    expect(text).toContain(`OPEN ACTION ITEMS on "Product Catalogue" (1, ranked as the board shows them):`);
    expect(text).toContain("₹30.3k");
  });

  it("no open items is said, and a ledger failure is said, never hidden", async () => {
    expect(await readBoard(SALES, "u1", { numbers, summary: async () => null, overall: async () => null, actionLines: async () => [] })).toContain("none — no item on this board needs a look today");
    expect(await readBoard(SALES, "u1", { numbers, summary: async () => null, overall: async () => null, actionLines: async () => { throw new Error("x"); } })).toContain("could not be read just now");
  });

  it("several reads come under one header; an unknown slug reads nothing", async () => {
    const deps = { numbers, summary: async () => null, overall: async () => null, actionLines: async () => [] };
    const text = await readBoards(["sales-hourly", "nope", "product-catalogue"], [SALES, CATALOG], "u1", deps);
    expect(text.startsWith(BOARD_READS_HEADER)).toBe(true);
    expect(alreadyReadBoard(text, SALES) && alreadyReadBoard(text, CATALOG)).toBe(true);
    expect(boardsReadIn(text, [SALES, CATALOG])).toBe(2);
    expect(await readBoards(["nope"], [SALES], "u1", deps)).toBe("");
  });
});

describe("stored summaries in a read", () => {
  const numbers = async (e: BoardIndexEntry) => `BOARD NUMBERS — board "${e.title}", 1 tile`;
  it("a board read carries its summary; a set of reads carries the overall one first", async () => {
    const deps = { numbers, actionLines: async () => [], summary: async () => "BOARD \"Product Catalogue\" (ok): DIY kits 77.3%", overall: async () => "Sales up 23.6%" };
    const text = await readBoards(["product-catalogue"], [CATALOG], "u1", deps);
    expect(text).toContain("BOARD SUMMARY of \"Product Catalogue\"");
    expect(text.indexOf("ACTIONS ACROSS BOARDS SUMMARY")).toBeLessThan(text.indexOf("BOARD NUMBERS"));
  });
  it("withSummary false is the bare read", async () => {
    const text = await readBoard(CATALOG, "u1", { numbers, actionLines: async () => [], withSummary: false, summary: async () => "x" });
    expect(text).not.toContain("BOARD SUMMARY");
  });
});

describe("withBoardReads / mergeBoardReads", () => {
  it("reads are this turn's evidence (narrow pool); no reads leaves the card as it was", () => {
    expect(withBoardReads(undefined, "R")).toEqual({ block: "R", isSubject: true });
    expect(withBoardReads({ block: "C", isSubject: false }, "R")).toEqual({ block: "C\n\nR", isSubject: true });
    expect(withBoardReads({ block: "C", isSubject: true }, undefined)).toEqual({ block: "C", isSubject: true });
  });

  it("the first merge adds the header, later ones append", () => {
    const first = mergeBoardReads(undefined, ["A"]);
    expect(first.startsWith(BOARD_READS_HEADER)).toBe(true);
    expect(mergeBoardReads(first, ["B"])).toBe(`${first}\n\nB`);
    expect(mergeBoardReads(first, [""])).toBe(first);
  });
});

