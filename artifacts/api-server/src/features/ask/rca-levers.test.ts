/**
 * The lever verdicts (ASK_RCA_LEVERS, .agents/specs/rca-augmented-analytics.md
 * §16): pure functions over measured figures, so no executor and no flag.
 * The first case is PilotStore's "Jigsaw Puzzle Chibi CP" for 1–7 Sep 2026 as
 * the engine measured it on 5-Oct-2026.
 */
import { describe, it, expect, vi } from "vitest";

// rca-engine reaches the database (pattern memory) and the model client
// through its imports; neither is used by the functions under test.
vi.mock("./rca-patterns.js", () => ({
  getRcaPriors: vi.fn(async () => ({ material: [], deadEnds: [], patternCount: 0 })),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

import { judgeLevers, judgeDemand, leverLines, type LeverReading } from "./rca-engine.js";

type Base = Omit<LeverReading, "reading">;
const base = (over: Partial<Base>): Base => ({
  member: { dimension: "product_title", key: "X" },
  current: { start: "2026-09-01", end: "2026-09-07" },
  prior: { start: "2026-08-25", end: "2026-08-31" },
  volume: { prior: 90, current: 88, daysSoldPrior: 7, daysSoldCurrent: 7, daysPrior: 7, daysCurrent: 7 },
  ...over,
});

describe("judgeDemand", () => {
  it("every source stopped: a 3 → 1 source neither proves nor vetoes it", () => {
    const rows = [
      { key: "meta", prior: 51, current: 1 },
      { key: "direct", prior: 18, current: 0 },
      { key: "google", prior: 7, current: 0 },
      { key: "facebook", prior: 5, current: 0 },
      { key: "ig", prior: 3, current: 1 },
    ];
    expect(judgeDemand(rows)).toEqual({ allStopped: true });
  });

  it("one source fell while another held", () => {
    const rows = [
      { key: "meta", prior: 60, current: 4 },
      { key: "direct", prior: 20, current: 19 },
    ];
    expect(judgeDemand(rows)).toEqual({ allStopped: false, fellMost: "meta" });
  });

  it("too little volume to say anything", () => {
    expect(judgeDemand([{ key: "meta", prior: 2, current: 0 }])).toEqual({ allStopped: false });
  });
});

describe("judgeLevers", () => {
  it("a regular seller with a long gap from every source at an unchanged price stopped selling", () => {
    const r = base({
      volume: { prior: 90, current: 2, daysSoldPrior: 6, daysSoldCurrent: 1, daysPrior: 7, daysCurrent: 7, zeroRun: 6, zeroRunStart: "2026-09-01", zeroRunEnd: "2026-09-06", resumedOn: "2026-09-07" },
      price: { prior: 335, current: 334, changePct: -0.1 },
      demand: { by: "source", rows: [], allStopped: true },
    });
    expect(judgeLevers(r)).toBe("stopped-selling");
    const lines = leverLines([{ ...r, reading: judgeLevers(r) }]).join("\n");
    expect(lines).toContain("sold on 6 of 7 days → 1 of 7 days");
    expect(lines).toContain("no sale on 6 straight days");
    expect(lines).toContain("then sold again from 2026-09-07");
    expect(lines).toContain("stock on hand: not on record");
    expect(lines).toContain("could not be bought");
  });

  it("the same run with NO later sale on record is not called a stock-out", () => {
    const r = base({
      volume: { prior: 90, current: 2, daysSoldPrior: 6, daysSoldCurrent: 1, daysPrior: 7, daysCurrent: 7, zeroRun: 6, zeroRunStart: "2026-09-02", zeroRunEnd: "2026-09-07" },
      price: { prior: 335, current: 334, changePct: -0.1 },
      demand: { by: "source", rows: [], allStopped: true },
    });
    expect(judgeLevers(r)).toBe("no-clear-lever");
    const lines = leverLines([{ ...r, reading: judgeLevers(r) }]).join("\n");
    expect(lines).toContain("no sale since on record");
    expect(lines).toContain("cannot be told apart without a stock figure");
  });

  it("an open run WITH a stock figure of zero is a stock-out", () => {
    const r = base({
      volume: { prior: 90, current: 2, daysSoldPrior: 6, daysSoldCurrent: 1, daysPrior: 7, daysCurrent: 7, zeroRun: 6, zeroRunStart: "2026-09-02", zeroRunEnd: "2026-09-07" },
      price: { prior: 335, current: 334, changePct: -0.1 },
      demand: { by: "source", rows: [], allStopped: true },
      stock: { prior: 40, current: 0 },
    });
    expect(judgeLevers(r)).toBe("stopped-selling");
  });

  it("the same gap with one source still selling is NOT stopped-selling", () => {
    const r = base({
      volume: { prior: 90, current: 30, daysSoldPrior: 7, daysSoldCurrent: 4, daysPrior: 7, daysCurrent: 7, zeroRun: 3, zeroRunStart: "2026-09-01", zeroRunEnd: "2026-09-03" },
      price: { prior: 335, current: 335, changePct: 0 },
      demand: { by: "source", rows: [], allStopped: false, fellMost: "meta" },
    });
    expect(judgeLevers(r)).toBe("one-source-fell");
  });

  it("an occasional seller with a gap is not called out of stock", () => {
    const r = base({
      volume: { prior: 6, current: 1, daysSoldPrior: 3, daysSoldCurrent: 1, daysPrior: 7, daysCurrent: 7, zeroRun: 6, zeroRunStart: "2026-09-02", zeroRunEnd: "2026-09-07" },
      price: { prior: 300, current: 300, changePct: 0 },
    });
    expect(judgeLevers(r)).not.toBe("stopped-selling");
  });

  it("a price rise with falling volume is a price move, and wins over a gap", () => {
    const r = base({
      volume: { prior: 90, current: 40, daysSoldPrior: 7, daysSoldCurrent: 7, daysPrior: 7, daysCurrent: 7 },
      price: { prior: 300, current: 345, changePct: 15 },
    });
    expect(judgeLevers(r)).toBe("price-moved");
  });

  it("no sale at all in the earlier window is a launch, with its first sale date", () => {
    const r = base({
      volume: { prior: 0, current: 301, daysSoldPrior: 0, daysSoldCurrent: 15, daysPrior: 15, daysCurrent: 15, firstSale: "2026-07-17" },
      priceNow: 168,
    });
    expect(judgeLevers(r)).toBe("launched");
    expect(leverLines([{ ...r, reading: "launched" }]).join("\n")).toContain("first sold on 2026-07-17");
  });

  it("no sale in the earlier window but sold before that: a return to sale, not a launch", () => {
    const r = base({
      volume: { prior: 0, current: 261, daysSoldPrior: 0, daysSoldCurrent: 6, daysPrior: 7, daysCurrent: 7, firstSale: "2026-09-09", lastSaleBefore: "2026-08-05" },
      priceNow: 170,
    });
    expect(judgeLevers(r)).toBe("returned");
    const lines = leverLines([{ ...r, reading: judgeLevers(r) }]).join("\n");
    expect(lines).toContain("back on sale 2026-09-09, last sold before that on 2026-08-05");
    expect(lines).toContain("a return to sale");
  });

  it("nothing stands out", () => {
    expect(judgeLevers(base({ price: { prior: 300, current: 302, changePct: 0.7 } }))).toBe("no-clear-lever");
  });
});
