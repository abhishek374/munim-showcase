/**
 * CARD NUMBERS block — pure builders and the dependency-injected resolver.
 * No database, no data service, no LLM: every I/O seam is stubbed.
 */
import { describe, expect, it } from "vitest";
import {
  BOARD_NUMBERS_ROWS_PER_TILE,
  BOARD_NUMBERS_TILE_CAP,
  CARD_NUMBERS_ROW_CAP,
  answerCardNumbers,
  cardNumbersUnavailable,
  formatCell,
  modelCardNumbers,
  projectModel,
  renderBoardNumbersBlock,
  renderCardNumbersBlock,
  resolveCardNumbers,
  waVariantNumbers,
  type CardNumbersDeps,
} from "./card-numbers.js";
import { extractNumbers } from "./answer-validator.js";

const notStubbed = (name: string) => () => {
  throw new Error(`${name} not stubbed`);
};

function deps(over: Partial<Record<keyof CardNumbersDeps, unknown>> = {}): CardNumbersDeps {
  return {
    getPulse: notStubbed("getPulse"),
    getBoardDetail: notStubbed("getBoardDetail"),
    getBoardSpec: () => undefined,
    resolveSources: notStubbed("resolveSources"),
    buildCardModel: notStubbed("buildCardModel"),
    buildCaption: notStubbed("buildCaption"),
    cardForRef: () => ({ pulseName: "", reportType: null, cardTitle: "", cardSpec: null }),
    ...over,
  } as unknown as CardNumbersDeps;
}

const pulseWith = (cards: Record<string, unknown>[]) => ({
  id: "p1",
  name: "Morning pulse",
  cards,
});

describe("answerCardNumbers — kind:answer pulse card (chat parity)", () => {
  const spec = {
    question: "Sales by store yesterday",
    answer: {
      answer: "Yelahanka led at ₹21.3L, +5.4% vs its weekday baseline.",
      tableData: [
        { Store: "Yelahanka", Sales: "₹21.3L", "vs baseline": "+5.4%", _hidden: "x" },
        { Store: "Indiranagar", Sales: "₹17.8L", "vs baseline": null },
      ],
    },
  };

  it("carries the headline and every table row, columns as the card shows them", () => {
    const block = answerCardNumbers("Sales by store", spec);
    expect(block).toMatch(/^CARD NUMBERS \(as rendered as saved on the card\) — card "Sales by store":/);
    expect(block).toContain("Headline: Yelahanka led at ₹21.3L, +5.4% vs its weekday baseline.");
    expect(block).toContain("table (2 rows) — Store | Sales | vs baseline");
    expect(block).toContain("  Yelahanka | ₹21.3L | +5.4%");
    expect(block).toContain("  Indiranagar | ₹17.8L | —");
    // Private keys never reach the prompt.
    expect(block).not.toContain("_hidden");
  });

  it("renders the single entityRow when the card is one entity", () => {
    const block = answerCardNumbers("Yelahanka", {
      answer: { answer: "", tableData: spec.answer.tableData },
      entityRow: { Store: "Yelahanka", Sales: "₹21.3L" },
    });
    expect(block).toContain("table (1 row) — Store | Sales");
    expect(block).toContain("  Yelahanka | ₹21.3L");
    expect(block).not.toContain("Indiranagar");
  });

  it("falls back to chart points, and to report blocks", () => {
    const chart = answerCardNumbers("Trend", {
      answer: { answer: "", chartData: [{ label: "Mon", value: 1234567 }] },
    });
    expect(chart).toContain("chart points (1 row) — label | value");
    expect(chart).toContain("  Mon | ₹12.3L");

    // Multi-series (chartSeries + every point's values): one column per
    // series, not just the primary value (ask-chart-types, 15-Sep) — the
    // model reading this block needs to see the comparison, not just the actual.
    const multiSeries = answerCardNumbers("Trend vs last week", {
      answer: {
        answer: "",
        chartData: [{ label: "Mon", value: 1234567, values: [1234567, 1100000] }],
        chartSeries: ["This week", "Last week"],
      },
    });
    expect(multiSeries).toContain("chart points (1 row) — label | This week | Last week");
    expect(multiSeries).toContain("  Mon | ₹12.3L | ₹11.0L");

    const blocks = answerCardNumbers("Report", {
      answer: {
        answer: "",
        blocks: [
          { kind: "stats", stats: [{ label: "Sales", value: "₹1.2Cr" }] },
          { kind: "table", title: "By store", rows: [{ Store: "A", Sales: "₹1L" }] },
        ],
      },
    });
    expect(blocks).toContain("stats (1 row) — label | value");
    expect(blocks).toContain("By store (1 row) — Store | Sales");
  });

  it("says so when the saved answer holds nothing", () => {
    expect(answerCardNumbers("Empty", { answer: { answer: "  " } })).toBe(
      cardNumbersUnavailable("Empty", "the saved answer holds no table, chart or text"),
    );
  });
});

describe("modelCardNumbers — registry/live card model projection", () => {
  const liveModel = {
    latest: "2026-09-02",
    cutoffHour: 16,
    fromHour: 10,
    channels: [
      { label: "Overall", sold: 1_726_960, vsFcst: 5.4, eodProj: 2_450_000, dayTarget: 2_600_000, gapToTarget: -150_000, bars: [{ hour: 10, value: 1, state: "ok" }] },
      { label: "Retail", sold: 950_000, vsFcst: null, eodProj: 1_300_000, dayTarget: 1_400_000, gapToTarget: -100_000, bars: [] },
    ],
  };

  it("formats rupee columns with inr(), percentage columns with pct(), and drops nested bars", () => {
    const block = modelCardNumbers("Live · Network now", liveModel);
    expect(block).toContain('CARD NUMBERS (as rendered for data through 2026-09-02) — card "Live · Network now":');
    expect(block).toContain("Facts: cutoffHour 16 · fromHour 10");
    expect(block).toContain("channels (2 rows) — label | sold | vsFcst | eodProj | dayTarget | gapToTarget");
    expect(block).toContain("  Overall | ₹17.3L | +5.4% | ₹24.5L | ₹26.0L | −₹1.5L");
    expect(block).toContain("  Retail | ₹9.5L | — | ₹13.0L | ₹14.0L | −₹1.0L");
    expect(block).not.toContain("bars");
  });

  it("honors a row's own fmt (working-capital metrics) and renders nested objects as one-row tables", () => {
    const inv = {
      latest: "2026-09-02",
      hero: { rate: 42.5, deltaPp: -1.2, pairs: 1200, ranged: 2800, target: 45 },
      metrics: [
        { metric: "Stock value", yest: 12_500_000, avg7: 12_100_000, target: null, fmt: "inr", tone: "neutral", sub: "" },
        { metric: "Days of cover", yest: 38.4, avg7: 40, target: 30, fmt: "days", tone: "lowerBetter", sub: "" },
      ],
    };
    const block = modelCardNumbers("Inventory health", inv);
    expect(block).toContain("hero (1 row) — rate | deltaPp | pairs | ranged | target");
    expect(block).toContain("  +42.5% | −1.2% | 1200 | 2800 | 45");
    expect(block).toContain("  Stock value | ₹1.25Cr | ₹1.21Cr | — | ");
    expect(block).toContain("  Days of cover | 38.4d | 40d | 30d | ");
  });

  it("flattens one level of nested objects into a.b columns (sales snapshot windows)", () => {
    const { tables } = projectModel({
      latest: "2026-09-02",
      sections: [
        {
          label: "Yesterday",
          note: "",
          windows: [{ key: "y", label: "Yesterday", network: { sales: 1_726_960, bills: 812, vsExpectedPct: 5.4 }, retail: null }],
        },
      ],
    });
    // sections is an array of objects whose only scalar columns are label/note;
    // windows (a nested array) is dropped — projection never recurses into it.
    expect(tables[0]?.columns).toEqual(["label", "note"]);
  });

  it("formatCell keeps counts plain and only money-shaped keys as rupees", () => {
    expect(formatCell("bills", 812)).toBe("812");
    // A key-guessed rupee column stays bare below the scale the cards print with ₹.
    expect(formatCell("sales", 812)).toBe("812");
    expect(formatCell("sales", 81_200)).toBe("₹81.2k");
    // An explicit row fmt is trusted at any size.
    expect(formatCell("yest", 812, "inr")).toBe("₹812");
    expect(formatCell("vsTargetRupees", -240_000)).toBe("−₹2.4L");
    expect(formatCell("sharePct", 12.34)).toBe("+12.3%");
    expect(formatCell("hour", 16)).toBe("16");
    expect(formatCell("name", "Yelahanka")).toBe("Yelahanka");
    expect(formatCell("x", true)).toBe("yes");
  });
});

describe("renderCardNumbersBlock — bounded prompt", () => {
  it("caps rows across tables at CARD_NUMBERS_ROW_CAP and says how many were dropped", () => {
    const rows = Array.from({ length: 60 }, (_, i) => [`Store ${i}`, `₹${i}L`]);
    const block = renderCardNumbersBlock({
      title: "Big",
      asOf: "now",
      tables: [
        { label: "a", columns: ["Store", "Sales"], rows: rows.slice(0, 30) },
        { label: "b", columns: ["Store", "Sales"], rows: rows.slice(30) },
        { label: "c", columns: ["Store", "Sales"], rows: rows.slice(0, 20) },
      ],
    });
    const shown = block.split("\n").filter((l) => l.startsWith("  Store ")).length;
    expect(shown).toBe(CARD_NUMBERS_ROW_CAP);
    expect(block).toContain("a (30 rows) — Store | Sales");
    // a and b each yield their per-table share (14), c gets the remainder (12).
    expect(block).toContain("(+16 more rows not shown)");
    expect(block).toContain("(+8 more rows not shown)");
    expect(block).toMatch(/quote them exactly as shown/);
  });
});

describe("waVariantNumbers — the phone layout", () => {
  it("carries hero, callouts and the complete row list", () => {
    const block = waVariantNumbers("Store status", {
      title: "Every store · now",
      hero: { label: "Sold so far", value: "₹17.3L", deltaText: "+5.4% vs forecast" },
      secondary: [{ label: "EOD proj", value: "₹24.5L" }],
      rows: [{ label: "Yelahanka", value: "₹2.1L", delta: "+3%" }],
    });
    expect(block).toContain('card "Every store · now"');
    expect(block).toContain("Headline: Sold so far: ₹17.3L (+5.4% vs forecast)");
    expect(block).toContain("callouts (1 row) — label | value");
    expect(block).toContain("rows (1 row) — label | value | delta");
    expect(block).toContain("  Yelahanka | ₹2.1L | +3%");
  });

  it("is honest when no layout was saved", () => {
    expect(waVariantNumbers("Card", undefined)).toContain("card numbers unavailable: no WhatsApp layout");
  });
});

describe("resolveCardNumbers — the route entry point", () => {
  it("ignores non-card contexts", async () => {
    expect(await resolveCardNumbers({ kind: "pulse", ref: "p1" }, deps())).toBeUndefined();
    expect(await resolveCardNumbers({ kind: "new-board", ref: "x" }, deps())).toBeUndefined();
    expect(await resolveCardNumbers({ kind: "board" }, deps())).toBeUndefined();
    expect(await resolveCardNumbers(null, deps())).toBeUndefined();
  });

  it("pulse-card → answer card rows from cardSpec.answer", async () => {
    const d = deps({
      getPulse: async () =>
        pulseWith([
          {
            id: "c1",
            kind: "answer",
            title: "Sales by store",
            reportType: null,
            cardSpec: { answer: { answer: "Top store Yelahanka.", tableData: [{ Store: "Yelahanka", Sales: "₹21.3L" }] } },
          },
        ]),
    });
    const block = await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c1" }, d);
    expect(block).toContain("Headline: Top store Yelahanka.");
    expect(block).toContain("  Yelahanka | ₹21.3L");
  });

  it("pulse-card → live card rows from the SAME resolveSources + buildCardModel the model endpoint uses", async () => {
    const calls: unknown[] = [];
    const d = deps({
      getPulse: async () =>
        pulseWith([
          {
            id: "c2",
            kind: "report",
            title: "Live · Network now",
            reportType: null,
            cardSpec: { renderer: "live:network-now", source: [{ endpoint: "trading/hour", params: {} }] },
          },
        ]),
      resolveSources: async (src: unknown) => {
        calls.push(["resolveSources", src]);
        return [{ endpoint: "trading/hour", params: {}, canonicalKey: "v3:trading/hour", data: {} }];
      },
      buildCardModel: (renderer: string, sources: unknown) => {
        calls.push(["buildCardModel", renderer, sources]);
        return {
          latest: "2026-09-02",
          cutoffHour: 16,
          channels: [{ label: "Overall", sold: 1_726_960, vsFcst: 5.4, eodProj: 2_450_000, dayTarget: 2_600_000, gapToTarget: -150_000, bars: [] }],
        };
      },
    });
    const block = await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c2" }, d);
    expect(calls.map((c) => (c as unknown[])[0])).toEqual(["resolveSources", "buildCardModel"]);
    expect((calls[1] as unknown[])[1]).toBe("live:network-now");
    expect(block).toContain("for data through 2026-09-02");
    expect(block).toContain("  Overall | ₹17.3L | +5.4% | ₹24.5L | ₹26.0L | −₹1.5L");
  });

  it("pulse-card → failure to build the model is SAID, never silently omitted", async () => {
    const d = deps({
      getPulse: async () =>
        pulseWith([
          {
            id: "c2",
            kind: "report",
            title: "Live · Network now",
            reportType: null,
            cardSpec: { renderer: "live:network-now", source: [{ endpoint: "trading/hour", params: {} }] },
          },
          { id: "c3", kind: "report", title: "Bare", reportType: null, cardSpec: { renderer: "live:network-now", source: [] } },
        ]),
      resolveSources: async () => {
        throw new Error("Data Service returned 502 (upstream unavailable)");
      },
    });
    const failed = await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c2" }, d);
    expect(failed).toBe(
      cardNumbersUnavailable(
        "Live · Network now",
        "the card model could not be built — Data Service returned 502 (upstream unavailable)",
      ),
    );
    // No figures in an unavailable line: it can never ground a number.
    expect(extractNumbers(failed!)).toEqual([]);

    const bare = await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c3" }, d);
    expect(bare).toContain('card numbers unavailable: the card (renderer "live:network-now") declares no sources');
  });

  it("pulse-card → legacy report card uses the send caption as its headline", async () => {
    const d = deps({
      getPulse: async () =>
        pulseWith([{ id: "c4", kind: "report", title: "Morning Brief", reportType: "R1_MORNING", cardSpec: null }]),
      buildCaption: async (registryId: string) => `Morning Brief · ${registryId} · Network · ₹17.3L ▲5.4%`,
    });
    const block = await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c4" }, d);
    expect(block).toContain("Headline: Morning Brief · R1 · Network · ₹17.3L ▲5.4%");
  });

  it("pulse-wa → the saved WhatsApp layout, not the digest card", async () => {
    const d = deps({
      getPulse: async () =>
        pulseWith([
          {
            id: "c1",
            kind: "answer",
            title: "Sales by store",
            reportType: null,
            cardSpec: {
              answer: { answer: "digest text", tableData: [{ Store: "Yelahanka", Sales: "₹21.3L" }] },
              waVariant: { spec: { title: "Stores · phone", hero: { label: "Top", value: "₹21.3L" }, secondary: [], rows: [] }, changes: [], edits: [] },
            },
          },
        ]),
    });
    const block = await resolveCardNumbers({ kind: "pulse-wa", ref: "p1:c1" }, d);
    expect(block).toContain('card "Stores · phone"');
    expect(block).toContain("Headline: Top: ₹21.3L");
    expect(block).not.toContain("digest text");
  });

  it("pulse-card → unreadable ref, missing pulse, missing card each say why", async () => {
    expect(await resolveCardNumbers({ kind: "pulse-card", ref: "nocolon", label: "L" }, deps())).toContain(
      "card numbers unavailable: the card reference could not be read",
    );
    expect(
      await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c9", label: "L" }, deps({ getPulse: async () => undefined })),
    ).toContain("its pulse could not be loaded");
    expect(
      await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c9" }, deps({ getPulse: async () => pulseWith([]) })),
    ).toContain('no card "c9" on pulse "Morning pulse"');
  });

  it("never throws — a store failure becomes the unavailable line", async () => {
    const d = deps({
      getPulse: async () => {
        throw new Error("connection terminated");
      },
    });
    expect(await resolveCardNumbers({ kind: "pulse-card", ref: "p1:c1", label: "Card" }, d)).toBe(
      cardNumbersUnavailable("Card", "connection terminated"),
    );
  });

  it("tile → ask-added tile's stored answer", async () => {
    const d = deps({
      getBoardDetail: async () => ({
        title: "Sales Deep Dive",
        cards: [
          {
            id: "row",
            cardId: "uuid-1",
            title: "Sales by store",
            answer: { answer: "Yelahanka leads.", tableData: [{ Store: "Yelahanka", Sales: "₹21.3L" }] },
          },
        ],
      }),
    });
    const block = await resolveCardNumbers({ kind: "tile", ref: "network-pulse:uuid-1" }, d);
    expect(block).toContain('card "Sales by store"');
    expect(block).toContain("  Yelahanka | ₹21.3L");
  });

  it("tile → built-in tile with a server-side renderer goes through the model builder; without one it says so", async () => {
    const spec = {
      slug: "network-pulse",
      title: "Sales Deep Dive",
      subtitle: "",
      tiles: [
        { key: "network-pulse:snapshot", title: "Sales snapshot" },
        { key: "network-pulse:hours-chart", title: "Sales through the day" },
      ],
    };
    const d = deps({
      getBoardSpec: () => spec,
      cardForRef: (ref: string) =>
        ref === "network-pulse:snapshot"
          ? {
              pulseName: "Sales snapshot",
              reportType: null,
              cardTitle: "Sales snapshot",
              cardSpec: { renderer: "tile:sales-snapshot", source: [{ endpoint: "trading/day", params: { grain: "network" } }] },
            }
          : { pulseName: "x", reportType: "R3_CLOSE_OF_DAY", cardTitle: "x", cardSpec: null },
      resolveSources: async () => [{ endpoint: "trading/day", params: { grain: "network" }, canonicalKey: "k", data: {} }],
      buildCardModel: () => ({ latest: "2026-09-02", sections: [{ label: "Yesterday", note: "vs forecast" }] }),
    });
    const snapshot = await resolveCardNumbers({ kind: "tile", ref: "network-pulse:snapshot" }, d);
    expect(snapshot).toContain('card "Sales snapshot"');
    expect(snapshot).toContain("sections (1 row) — label | note");

    const hours = await resolveCardNumbers({ kind: "tile", ref: "network-pulse:hours-chart" }, d);
    expect(hours).toContain('card "Sales through the day": card numbers unavailable: this built-in tile is drawn in the browser');
  });
});

describe("resolveCardNumbers — whole board (kind board)", () => {
  const spec = {
    slug: "network-pulse",
    title: "Sales Deep Dive",
    subtitle: "",
    tiles: [
      { key: "network-pulse:snapshot", title: "Sales snapshot" },
      { key: "network-pulse:hours-chart", title: "Sales through the day" },
    ],
  };
  const boardDeps = (over: Partial<Record<keyof CardNumbersDeps, unknown>> = {}) =>
    deps({
      getBoardSpec: () => spec,
      getBoardDetail: async () => ({
        slug: "network-pulse",
        title: "Sales Deep Dive",
        cards: [
          { id: "builtin", title: "Built-in (no cardId)", answer: null },
          {
            id: "row",
            cardId: "uuid-1",
            title: "Sales by store",
            answer: { answer: "Yelahanka leads.", tableData: Array.from({ length: 15 }, (_, i) => ({ Store: `S${i}`, Sales: `₹${i}L` })) },
          },
          { id: "row2", cardId: "uuid-2", title: "Empty tile", answer: null },
        ],
      }),
      cardForRef: (ref: string) =>
        ref === "network-pulse:snapshot"
          ? {
              pulseName: "Sales snapshot",
              reportType: null,
              cardTitle: "Sales snapshot",
              cardSpec: { renderer: "tile:sales-snapshot", source: [{ endpoint: "trading/day", params: { grain: "network" } }] },
            }
          : { pulseName: "x", reportType: null, cardTitle: "x", cardSpec: null },
      resolveSources: async () => [{ endpoint: "trading/day", params: { grain: "network" }, canonicalKey: "k", data: {} }],
      buildCardModel: () => ({ latest: "2026-09-02", sections: [{ label: "Yesterday", note: "vs forecast" }] }),
      ...over,
    });

  it("reads the board tile by tile: built-in models, ask-added answers, and an unavailable line per tile that fails", async () => {
    const block = (await resolveCardNumbers({ kind: "board", ref: "network-pulse" }, boardDeps()))!;
    expect(block).toMatch(/^BOARD NUMBERS — board "Sales Deep Dive", 4 tiles/);
    // Built-in tile with a server-side model → its rows.
    expect(block).toContain('CARD NUMBERS (as rendered for data through 2026-09-02) — card "Sales snapshot":');
    expect(block).toContain("sections (1 row) — label | note");
    // Built-in tile without one → said, not skipped.
    expect(block).toContain('card "Sales through the day": card numbers unavailable: this built-in tile is drawn in the browser');
    // Ask-added tile → its stored answer, capped per tile.
    expect(block).toContain('card "Sales by store"');
    expect(block).toContain("Headline: Yelahanka leads.");
    expect(block).toContain(`(+${15 - BOARD_NUMBERS_ROWS_PER_TILE} more rows not shown)`);
    // Ask-added tile with nothing stored → said.
    expect(block).toContain('card "Empty tile": card numbers unavailable: the tile has no stored answer');
    // A page-rendered card row without a cardId is not a tile of its own.
    expect(block).not.toContain("Built-in (no cardId)");
  });

  it("a tile whose model build throws becomes its own unavailable line; the other tiles still read", async () => {
    const block = (await resolveCardNumbers(
      { kind: "board", ref: "network-pulse" },
      boardDeps({
        resolveSources: async () => {
          throw new Error("Data Service returned 502 (upstream unavailable)");
        },
      }),
    ))!;
    expect(block).toContain(
      'card "Sales snapshot": card numbers unavailable: the card model could not be built — Data Service returned 502',
    );
    expect(block).toContain("Headline: Yelahanka leads.");
  });

  it("caps the tile count and says how many were left out", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `r${i}`,
      cardId: `u${i}`,
      title: `Tile ${i}`,
      answer: { answer: `Tile ${i} text`, tableData: [{ A: "1" }] },
    }));
    const block = (await resolveCardNumbers(
      { kind: "board", ref: "b" },
      boardDeps({ getBoardSpec: () => undefined, getBoardDetail: async () => ({ slug: "b", title: "Wide", cards: many }) }),
    ))!;
    expect(block).toContain(`board "Wide", 20 tiles`);
    expect(block.match(/Headline: Tile \d+ text/g)?.length).toBe(BOARD_NUMBERS_TILE_CAP);
    expect(block).toContain(`(+${20 - BOARD_NUMBERS_TILE_CAP} more tiles not shown)`);
  });

  it("says so when the board cannot be loaded", async () => {
    const block = await resolveCardNumbers(
      { kind: "board", ref: "ghost", label: "Ghost" },
      deps({ getBoardDetail: async () => undefined }),
    );
    expect(block).toBe(cardNumbersUnavailable("Ghost", 'board "ghost" could not be loaded'));
  });

  it("renderBoardNumbersBlock is the pure assembly", () => {
    expect(renderBoardNumbersBlock("B", ["x"], 0)).toBe(
      'BOARD NUMBERS — board "B", 1 tile (each tile\'s own rendered figures follow; quote them as shown):\n\nx',
    );
  });
});

describe("resolveCardNumbers — the \"What needs you today\" tile (24-Nov-2026)", () => {
  const spec = {
    slug: "product-catalogue",
    title: "Product Catalogue",
    subtitle: "",
    tiles: [{ key: "product-catalogue:exceptions", title: "What needs you today", vizKind: "actions-today", params: { boards: "product-catalogue" } }],
  };
  const batman = {
    title: "Batman #4380 is selling less than half what it did",
    figures: [
      { label: "Sales, last 30 days", value: "₹31.1k" },
      { label: "Sales, the 30 days before", value: "₹68.4k" },
    ],
  };
  it("reads the cards' own figures from the board's scan, not 'unavailable'", async () => {
    const block = (await resolveCardNumbers(
      { kind: "board", ref: "product-catalogue" },
      deps({ getBoardSpec: () => spec, getBoardDetail: async () => ({ slug: "product-catalogue", title: "Product Catalogue", cards: [] }), scanBoard: async () => [batman] }),
    ))!;
    expect(block).not.toContain("card numbers unavailable");
    expect(block).toContain('card "What needs you today"');
    expect(block).toContain("Batman #4380 is selling less than half what it did | Sales, the 30 days before | ₹68.4k");
  });
  it("a board with no scan says the tile has no figures of its own", async () => {
    const block = (await resolveCardNumbers(
      { kind: "tile", ref: "product-catalogue:exceptions" },
      deps({ getBoardSpec: () => spec, scanBoard: async () => null }),
    ))!;
    expect(block).toContain("it has no figures of its own");
  });
});
