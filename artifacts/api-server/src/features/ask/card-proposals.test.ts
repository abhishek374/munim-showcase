/**
 * Card / board / pulse edit proposals — pure scoring and matching, no
 * database. Every I/O seam (`getBoardDetail`, `getPulse`) is injected, in
 * the style of `card-numbers.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  computeBoardProposal,
  computePulseProposal,
  computeStructuralProposal,
  computeTileProposal,
  type CardProposalsDeps,
} from "./card-proposals.js";

const notStubbed = (name: string) => async () => {
  throw new Error(`${name} not stubbed`);
};

function deps(over: Partial<Record<keyof CardProposalsDeps, unknown>> = {}): CardProposalsDeps {
  return {
    getBoardDetail: notStubbed("getBoardDetail"),
    getPulse: notStubbed("getPulse"),
    ...over,
  } as unknown as CardProposalsDeps;
}

// A minimal ask-added tile row, in the shape board-store.ts returns.
function tile(cardId: string, title: string, opts: { sourceQuestion?: string; columns?: string[] } = {}) {
  const { sourceQuestion = "", columns } = opts;
  return {
    id: `row-${cardId}`,
    cardId,
    title,
    answer: {
      answer: "",
      ...(columns ? { tableData: [Object.fromEntries(columns.map((c) => [c, "1"]))] } : {}),
      boardCard: { spec: { sourceQuestion } },
    },
  };
}

function board(slug: string, cards: ReturnType<typeof tile>[]) {
  return { slug, title: slug, cards };
}

describe("computeBoardProposal — replace-vs-add scoring", () => {
  it("adds when the question explicitly asks for a new tile, even with a near-identical tile present", async () => {
    const d = deps({
      getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking", { sourceQuestion: "store sales ranking" })]),
    });
    const out = await computeBoardProposal(
      "b1",
      { title: "Store sales ranking", sourceQuestion: "store sales ranking", tableData: [{ Store: "A" }] },
      "add a new tile for store sales ranking",
      d,
    );
    expect(out.action).toBe("add");
    expect(out.reason).toBe("you asked for a new tile");
  });

  it("adds when there are no ask-added tiles on the board yet", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", []) });
    const out = await computeBoardProposal("b1", { title: "X", sourceQuestion: "x" }, "show x", d);
    expect(out.action).toBe("add");
    expect(out.reason).toBe("no ask-added tiles on this board yet");
  });

  it("replaces the close variation by title + question overlap", async () => {
    const d = deps({
      getBoardDetail: async () =>
        board("b1", [
          tile("c1", "Store sales ranking", { sourceQuestion: "rank stores by sales" }),
          tile("c2", "Category margin", { sourceQuestion: "margin by category" }),
        ]),
    });
    const out = await computeBoardProposal(
      "b1",
      { title: "Store sales ranking, updated", sourceQuestion: "rank stores by sales this week", tableData: [{ Store: "A" }] },
      "show store sales ranking for this week instead",
      d,
    );
    expect(out.action).toBe("replace");
    expect(out.targetCardId).toBe("c1");
    expect(out.similarity).toBeGreaterThanOrEqual(0.5);
  });

  it("adds, naming the closest miss, when nothing clears the replace threshold", async () => {
    const d = deps({
      getBoardDetail: async () => board("b1", [tile("c1", "Category margin", { sourceQuestion: "margin by category" })]),
    });
    const out = await computeBoardProposal(
      "b1",
      { title: "Web funnel drop-off", sourceQuestion: "where do we lose web visitors", tableData: [{ Stage: "Cart" }] },
      "show web funnel drop-off",
      d,
    );
    expect(out.action).toBe("add");
    expect(out.reason).toContain("nothing similar enough to replace");
    expect(out.reason).toContain("Category margin");
  });

  it("replaces on a near-exact column fingerprint even when the titles/questions read differently", async () => {
    const d = deps({
      getBoardDetail: async () =>
        board("b1", [tile("c1", "Weekly store view", { sourceQuestion: "stores last week", columns: ["Store", "Sales", "Bills"] })]),
    });
    const out = await computeBoardProposal(
      "b1",
      { title: "Store performance today", sourceQuestion: "how are stores doing today", tableData: [{ Store: "A", Sales: "1", Bills: "1" }] },
      "store performance today",
      d,
    );
    expect(out.action).toBe("replace");
    expect(out.targetCardId).toBe("c1");
  });

  it("falls back to add when the board lookup throws", async () => {
    const d = deps({ getBoardDetail: notStubbed("boom") });
    const out = await computeBoardProposal("b1", { title: "X", sourceQuestion: "x" }, "show x", d);
    expect(out).toEqual({
      action: "add",
      boardSlug: "b1",
      targetCardId: null,
      targetTitle: null,
      similarity: null,
      reason: "could not inspect the board's tiles",
    });
  });
});

describe("computeStructuralProposal — remove/move target matching", () => {
  it("returns nothing when the question is a content edit (mentions column/row)", async () => {
    const d = deps();
    expect(await computeStructuralProposal("b1", "remove the extra column", d)).toBeUndefined();
  });

  it("returns nothing when there is no remove/move phrasing", async () => {
    const d = deps();
    expect(await computeStructuralProposal("b1", "what were sales yesterday", d)).toBeUndefined();
  });

  it("returns nothing when the board has no ask-added tiles", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", []) });
    expect(await computeStructuralProposal("b1", "remove the store sales tile", d)).toBeUndefined();
  });

  it("matches the best-titled tile and proposes remove", async () => {
    const d = deps({
      getBoardDetail: async () =>
        board("b1", [tile("c1", "Store sales ranking"), tile("c2", "Category margin breakdown")]),
    });
    const out = await computeStructuralProposal("b1", "remove the store sales ranking tile", d);
    expect(out).toMatchObject({ action: "remove", boardSlug: "b1", targetCardId: "c1", targetTitle: "Store sales ranking" });
  });

  it("matches and proposes move, with direction", async () => {
    const d = deps({
      getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]),
    });
    const out = await computeStructuralProposal("b1", "move the store sales ranking tile to the top", d);
    expect(out).toMatchObject({ action: "move", targetCardId: "c1", direction: "top" });
  });

  it("declines a weak title match rather than guessing wrong", async () => {
    const d = deps({
      getBoardDetail: async () => board("b1", [tile("c1", "Category margin breakdown")]),
    });
    expect(await computeStructuralProposal("b1", "remove that thing about nothing in particular", d)).toBeUndefined();
  });

  it("lowers the match bar when the question names 'tile' or 'card'", async () => {
    // "store" alone is below the 0.5 default bar against "Store sales ranking",
    // but clears the 0.3 bar once "tile" signals the user means a tile.
    const d = deps({
      getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]),
    });
    const withoutTileWord = await computeStructuralProposal("b1", "remove store", d);
    const withTileWord = await computeStructuralProposal("b1", "remove the store tile", d);
    expect(withoutTileWord).toBeUndefined();
    expect(withTileWord).toMatchObject({ action: "remove", targetCardId: "c1" });
  });
});

describe("computeTileProposal — tile-scoped dock, ref names the card", () => {
  const answer = { boardCard: { attachable: true, spec: { x: 1 } }, tableData: [{ a: 1 }] };

  it("returns nothing for a malformed ref", async () => {
    expect(await computeTileProposal("no-colon", "L", "make it a chart", answer, deps())).toBeUndefined();
  });

  it("returns nothing when the board or card cannot be found", async () => {
    const d = deps({ getBoardDetail: async () => undefined });
    expect(await computeTileProposal("b1:c1", "L", "make it a chart", answer, d)).toBeUndefined();
  });

  it("proposes remove for structural phrasing, similarity 1, no title matching needed", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const out = await computeTileProposal("b1:c1", "Store sales ranking", "remove this tile", answer, d);
    expect(out).toEqual({
      action: "remove",
      boardSlug: "b1",
      targetCardId: "c1",
      targetTitle: "Store sales ranking",
      similarity: 1,
      reason: "the tile in context",
    });
  });

  it("proposes move for structural phrasing with a direction", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const out = await computeTileProposal("b1:c1", "Store sales ranking", "move this to the bottom", answer, d);
    expect(out).toMatchObject({ action: "move", targetCardId: "c1", direction: "bottom", similarity: 1 });
  });

  it("treats a column/row mention as a content edit, not structural, even with remove/move words", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const out = await computeTileProposal("b1:c1", "Store sales ranking", "remove the extra column", answer, d);
    expect(out).toMatchObject({ action: "replace" });
  });

  it("proposes replace when the answer is attachable with a spec", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const out = await computeTileProposal("b1:c1", "Store sales ranking", "make it a chart", answer, d);
    expect(out).toMatchObject({ action: "replace", targetCardId: "c1", similarity: 1 });
  });

  it("proposes replace on table/chart data alone even when boardCard is not attachable", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const dataOnly = { boardCard: { attachable: false }, tableData: [{ a: 1 }, { a: 2 }] };
    const out = await computeTileProposal("b1:c1", "Store sales ranking", "make it a chart", dataOnly, d);
    expect(out).toMatchObject({ action: "replace" });
  });

  it("proposes nothing when the answer carries neither an attachable spec nor data", async () => {
    const d = deps({ getBoardDetail: async () => board("b1", [tile("c1", "Store sales ranking")]) });
    const empty = { boardCard: { attachable: false }, tableData: [] };
    expect(await computeTileProposal("b1:c1", "Store sales ranking", "explain this", empty, d)).toBeUndefined();
  });
});

describe("computePulseProposal — registry card placement", () => {
  const pulseWith = (cards: Record<string, unknown>[]) => ({ id: "p1", name: "Morning pulse", cards });

  it("returns nothing when the pulse cannot be loaded", async () => {
    const d = deps({ getPulse: async () => undefined });
    expect(await computePulseProposal("p1", "R1", "Morning Brief", "add morning brief", null, d)).toBeUndefined();
  });

  it("focused card, same report type → already_present", async () => {
    const d = deps({
      getPulse: async () => pulseWith([{ id: "c1", title: "Morning Brief", kind: "report", reportType: "R1" }]),
    });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "add morning brief", "c1", d);
    expect(out).toMatchObject({ action: "already_present", targetCardId: "c1" });
  });

  it("focused card, different report type → replace_card, no title matching needed", async () => {
    const d = deps({
      getPulse: async () => pulseWith([{ id: "c1", title: "Evening Recap", kind: "report", reportType: "R2" }]),
    });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "swap this for the morning brief", "c1", d);
    expect(out).toMatchObject({ action: "replace_card", targetCardId: "c1", reason: "editing the card in context" });
  });

  it("no focus, report type already sent → already_present, matched by report type not title", async () => {
    const d = deps({
      getPulse: async () => pulseWith([{ id: "c1", title: "Whatever I called it", kind: "report", reportType: "R1" }]),
    });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "add morning brief", null, d);
    expect(out).toMatchObject({ action: "already_present", targetCardId: "c1" });
  });

  it("explicit swap language replaces the best-titled report card", async () => {
    const d = deps({
      getPulse: async () =>
        pulseWith([
          { id: "c1", title: "Evening Recap", kind: "report", reportType: "R2" },
          { id: "c2", title: "Stock alerts", kind: "report", reportType: "R5" },
        ]),
    });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "replace the evening recap with the morning brief", null, d);
    expect(out).toMatchObject({ action: "replace_card", targetCardId: "c1" });
  });

  it("adds, joining existing report cards, when there is no swap language and no match", async () => {
    const d = deps({
      getPulse: async () => pulseWith([{ id: "c1", title: "Evening Recap", kind: "report", reportType: "R2" }]),
    });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "also send the morning brief", null, d);
    expect(out).toMatchObject({ action: "add_card", reason: "joins the cards this pulse already sends" });
  });

  it("adds as the first sendable card when the pulse has no report cards yet", async () => {
    const d = deps({ getPulse: async () => pulseWith([]) });
    const out = await computePulseProposal("p1", "R1", "Morning Brief", "send the morning brief", null, d);
    expect(out).toMatchObject({ action: "add_card", reason: "becomes this pulse's first sendable card" });
  });

  it("never throws — a store failure becomes undefined", async () => {
    const d = deps({ getPulse: notStubbed("boom") });
    expect(await computePulseProposal("p1", "R1", "Morning Brief", "add morning brief", null, d)).toBeUndefined();
  });
});
