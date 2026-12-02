import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  grounded,
  openItemsOf,
  runBoardSummaries,
  summarizeBoard,
  summarizeOverall,
  tileStatusesOf,
  validateSummary,
  type BoardSummary,
  type SummaryDeps,
} from "./board-summary.js";
import { dropRepeatedPatterns } from "./holistic-scan.js";
import type { HolisticItem } from "./insight-ledger.js";

const READ = `BOARD NUMBERS — board "Sales Live Tracking", 3 tiles (each tile's own rendered figures follow; quote them as shown):

CARD NUMBERS (as rendered for data through 2026-10-08) — card "Sales so far today":
channels (1 row) — label | sold | vsFcst | dayTarget
  Overall | ₹71.1k | −1.9% | ₹72.4k

CARD NUMBERS — card "How today is filling": card numbers unavailable: this built-in tile is drawn in the browser

CARD NUMBERS (as rendered for data through 2026-10-08) — card "The week and the month":
  Week | ₹5.13L | +23.6%

OPEN ACTION ITEMS on "Sales Live Tracking" (1, ranked as the board shows them):
- NEEDS A LOOK: Batman SKU is falling outside its forecast band — ₹30.3k [item declining:Batman]`;

const ENTRY = { slug: "sales-hourly", title: "Sales Live Tracking", description: "", tiles: [] };

describe("tileStatusesOf / openItemsOf", () => {
  it("splits tiles with figures from unavailable ones, and counts open items", () => {
    expect(tileStatusesOf(READ)).toEqual({ withFigures: ["Sales so far today", "The week and the month"], unavailable: ["How today is filling"] });
    expect(openItemsOf(READ)).toBe(1);
  });
});

describe("grounded", () => {
  it("every number must be in the source; small counts pass", () => {
    expect(grounded("₹71.1k, 1.9% under the ₹72.4k target", READ)).toBe(true);
    expect(grounded("3 tiles, up 23.6%", READ)).toBe(true);
    expect(grounded("sales were ₹80.0k", READ)).toBe(false);
  });
});

describe("validateSummary", () => {
  it("drops an ungrounded point and an ungrounded action; orders by severity", () => {
    const v = validateSummary(
      {
        headline: "Today is 1.9% under forecast.",
        points: [
          { tile: "The week and the month", severity: "fine", text: "The week is ₹5.13L, up 23.6%." },
          { tile: "Sales so far today", severity: "needs_look", text: "₹71.1k, 1.9% under the ₹72.4k target." },
          { tile: "Sales so far today", severity: "act_today", text: "Made up ₹99.9k." },
        ],
        action: "Push ₹45.0k of ads.",
      },
      READ,
      "tile",
    );
    // No flagged item behind the needs_look point: capped (only a range check makes something to act on).
    expect(v?.points.map((p) => p.severity)).toEqual(["worth_knowing", "fine"]);
    expect(v?.action).toBeNull();
    expect(v?.dropped).toBe(2);
  });

  it("an ungrounded headline falls back to the top point", () => {
    const v = validateSummary({ headline: "₹1.0L lost", points: [{ tile: "x", severity: "needs_look", text: "₹71.1k today" }] }, READ, "tile");
    expect(v?.headline).toBe("₹71.1k today");
  });

  it("nothing usable is null", () => {
    expect(validateSummary({ points: [] }, READ, "tile")).toBeNull();
    expect(validateSummary("nope", READ, "tile")).toBeNull();
  });
});

describe("summarizeBoard", () => {
  const deps = (reply: string): SummaryDeps => ({
    generate: async () => reply,
    read: async () => READ,
    boards: async () => [ENTRY],
    save: async () => undefined,
    now: () => new Date("2026-11-19T00:00:00Z"),
  });

  it("records which tiles with figures the summary covered", async () => {
    const s = await summarizeBoard(ENTRY, "v1", deps(JSON.stringify({
      headline: "Today is 1.9% under forecast.",
      points: [
        { tile: "Sales so far today", severity: "needs_look", text: "₹71.1k, 1.9% under forecast." },
        { tile: "Open action items", severity: "needs_look", text: "Batman SKU outside its band, ₹30.3k.", items: ["declining:Batman"] },
      ],
      action: "Check the Batman SKU, ₹30.3k at stake.",
    })));
    expect(s.status).toBe("ok");
    expect(s.coverage.tilesWithFigures).toEqual(["Sales so far today", "The week and the month"]);
    expect(s.coverage.tilesCovered).toEqual(["Sales so far today"]);
    expect(s.coverage.tilesUnavailable).toEqual(["How today is filling"]);
    expect(s.coverage.openItems).toBe(1);
    expect(s.action).toBe("Check the Batman SKU, ₹30.3k at stake.");
  });

  it("a board with no figures and no items is recorded without a model call", async () => {
    const generate = vi.fn();
    const s = await summarizeBoard(ENTRY, "v1", { ...deps(""), generate, read: async () => `CARD NUMBERS — card "A": card numbers unavailable: x` });
    expect(s.status).toBe("no_figures");
    expect(generate).not.toHaveBeenCalled();
  });

  it("a bad response is a failed summary, never a throw", async () => {
    expect((await summarizeBoard(ENTRY, "v1", deps("not json"))).status).toBe("failed");
  });
});

describe("item ids", () => {
  it("a point keeps only item ids the read tags", async () => {
    const s = await summarizeBoard(ENTRY, "v1", {
      generate: async () => JSON.stringify({ headline: "₹71.1k today", points: [{ tile: "Open action items", severity: "needs_look", text: "Batman SKU, ₹30.3k.", items: ["declining:Batman", "made-up"] }], action: null }),
      read: async () => READ, boards: async () => [ENTRY], save: async () => undefined,
    });
    expect(s.points[0]?.items).toEqual(["declining:Batman"]);
  });
});

describe("the range check decides what is actionable", () => {
  it("an item-backed point keeps its severity; with no item anywhere, the action is null", () => {
    const withItem = validateSummary(
      { headline: "x", points: [{ tile: "Open action items", severity: "act_today", text: "₹30.3k", items: ["declining:Batman"] }], action: "Restock Batman" },
      READ, "tile", ["declining:Batman"],
    );
    expect(withItem?.points[0]?.severity).toBe("act_today");
    expect(withItem?.action).toBe("Restock Batman");
    const without = validateSummary(
      { headline: "x", points: [{ tile: "Sales so far today", severity: "act_today", text: "₹71.1k" }], action: "Run a sale" },
      READ, "tile", ["declining:Batman"],
    );
    expect(without?.points[0]?.severity).toBe("worth_knowing");
    expect(without?.action).toBeNull();
  });
});

describe("summarizeOverall", () => {
  const board = (title: string, text: string, severity: "fine" | "needs_look"): BoardSummary => ({
    slug: title.toLowerCase(), title, status: "ok", headline: text, points: [{ about: "t", severity, text, items: [] }], action: null,
    coverage: { tilesWithFigures: ["t"], tilesCovered: ["t"], tilesUnavailable: [], openItems: 0, droppedUngrounded: 0 }, dataVersion: "v1", at: "x",
  });

  it("records which boards the overall summary named", async () => {
    const boards = [board("Sales Live Tracking", "₹71.1k today", "needs_look"), board("Product Catalogue", "DIY kits 77.3% share", "fine")];
    const o = await summarizeOverall(boards, "v1", {
      generate: async () => JSON.stringify({
        headline: "Sales ₹71.1k today.",
        points: [{ board: "Sales Live Tracking", severity: "needs_look", text: "₹71.1k today." }],
        action: null,
      }),
    });
    expect(o.coverage.boards).toEqual(["Sales Live Tracking", "Product Catalogue"]);
    expect(o.coverage.boardsNamed).toEqual(["Sales Live Tracking"]);
  });
});

describe("runBoardSummaries", () => {
  it("saves every board and the overall summary", async () => {
    const saved: string[] = [];
    const reply = JSON.stringify({ headline: "₹71.1k today", points: [{ tile: "Sales so far today", board: "Sales Live Tracking", severity: "fine", text: "₹71.1k today" }], action: null });
    const r = await runBoardSummaries("v1", {
      generate: async () => reply,
      read: async () => READ,
      boards: async () => [ENTRY],
      save: async (scope) => void saved.push(scope),
    });
    expect(r.boards).toHaveLength(1);
    expect(r.overall?.status).toBe("ok");
    expect(saved).toEqual(["sales-hourly", "*"]);
  });
});

describe("dropRepeatedPatterns", () => {
  const item = (title: string, entity: HolisticItem["entity"]): HolisticItem =>
    ({ patternKey: "k", severity: "needs_look", impactInr: 0, title, body: "b", action: "a", contextLine: "c", why: "w", drivers: [], entity }) as HolisticItem;

  it("drops a pattern on a rule item's entity or with its title; keeps a new one", () => {
    const rules = [{ title: "Batman SKU is falling outside its forecast band", entity: { kind: "sku" as const, id: "531", label: "DIY Block Set - Batman" } }];
    const { kept, dropped } = dropRepeatedPatterns(
      [
        item("Batman is sliding", { kind: "sku", id: "531", label: "531" }),
        item("Batman SKU is falling outside its forecast band", null),
        item("DIY kits carry 77% of sales while their top SKUs decline", { kind: "category", id: "DIY kit", label: "DIY kit" }),
      ],
      rules,
    );
    expect(dropped).toEqual(["Batman is sliding", "Batman SKU is falling outside its forecast band"]);
    expect(kept.map((k) => k.title)).toEqual(["DIY kits carry 77% of sales while their top SKUs decline"]);
  });
});

describe("summaries never restate a card (founder, 24-Nov-2026)", () => {
  it("both prompts carry the rule, and a board summary has no action of its own", async () => {
    const { BOARD_SUMMARY_SYSTEM, OVERALL_SUMMARY_SYSTEM, NO_REPEAT_RULES } = await import("./board-summary.js");
    expect(BOARD_SUMMARY_SYSTEM).toContain(NO_REPEAT_RULES);
    expect(OVERALL_SUMMARY_SYSTEM).toContain(NO_REPEAT_RULES);
    expect(BOARD_SUMMARY_SYSTEM).toContain("- action: always null.");
    expect(BOARD_SUMMARY_SYSTEM).not.toContain("Each open action item appears exactly once");
  });
});
