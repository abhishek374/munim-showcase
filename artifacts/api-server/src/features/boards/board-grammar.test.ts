/**
 * The Board Grammar's law, pinned. Founder rulings 2026-08-28:
 * 10 tiles is HARD (past it, the answer is a second board), 6 stat-band KPIs
 * is hard, only registry components render, a PROVIDED number without a date
 * is rejected, and ratio metrics benchmark target → forecast → run-rate.
 */
import { describe, expect, it } from "vitest";
import {
  COMPARISON_POLICY,
  MAX_STAT_KPIS,
  MAX_TILES,
  THEME_DEVIATION_CAVEAT,
  validateBoardDraft,
  type BoardDraft,
  type BoardDraftTile,
} from "./board-grammar.js";

function tile(partial: Partial<BoardDraftTile>): BoardDraftTile {
  return {
    key: partial.key ?? `t-${Math.abs(JSON.stringify(partial).length)}`,
    title: "Tile",
    component: "sectioned_table",
    metrics: [{ name: "net_sales", kind: "additive", tier: "real" }],
    ...partial,
  };
}

function draft(tiles: BoardDraftTile[], partial: Partial<BoardDraft> = {}): BoardDraft {
  return { slug: "web-funnel", title: "Web Funnel", purpose: "Track the online journey", tiles, ...partial };
}

describe("hard caps", () => {
  it("accepts a well-formed board", () => {
    const v = validateBoardDraft(
      draft([
        tile({ key: "band", component: "stat_band" }),
        tile({ key: "funnel" }),
      ]),
    );
    expect(v.ok).toBe(true);
    expect(v.errors).toEqual([]);
  });

  it("rejects an eleventh tile outright and says to start a second board", () => {
    const tiles = Array.from({ length: MAX_TILES + 1 }, (_, i) => tile({ key: `t${i}` }));
    const v = validateBoardDraft(draft(tiles));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("second board");
  });

  it("nudges (not blocks) past the recommended count", () => {
    const tiles = Array.from({ length: 9 }, (_, i) => tile({ key: `t${i}` }));
    const v = validateBoardDraft(draft(tiles));
    expect(v.ok).toBe(true);
    expect(v.warnings.join(" ")).toContain("consider splitting");
  });

  it("caps the stat band at six KPIs", () => {
    const metrics = Array.from({ length: MAX_STAT_KPIS + 1 }, (_, i) => ({
      name: `kpi${i}`,
      kind: "additive" as const,
      tier: "real" as const,
    }));
    const v = validateBoardDraft(draft([tile({ key: "band", component: "stat_band", metrics })]));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("one tile deeper");
  });
});

describe("registry lock", () => {
  it("rejects a component the registry does not know", () => {
    const v = validateBoardDraft(draft([tile({ key: "x", component: "three_d_pie" })]));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("unregistered component");
  });
});

describe("honesty tiers", () => {
  it("rejects an owner-provided number without a date", () => {
    const v = validateBoardDraft(
      draft([tile({ key: "t", metrics: [{ name: "target", kind: "ratio", tier: "provided" }] })]),
    );
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("providedOn");
  });

  it("accepts a dated provided number, and flags sample data as a warning", () => {
    const v = validateBoardDraft(
      draft([
        tile({
          key: "t",
          metrics: [
            { name: "target", kind: "ratio", tier: "provided", providedOn: "2026-08-28" },
            { name: "sessions", kind: "additive", tier: "sample" },
          ],
        }),
      ]),
    );
    expect(v.ok).toBe(true);
    expect(v.warnings.join(" ")).toContain("sample data");
  });
});

describe("layout and theme law", () => {
  it("warns when the stat band is not the anchor", () => {
    const v = validateBoardDraft(
      draft([tile({ key: "detail" }), tile({ key: "band", component: "stat_band" })]),
    );
    expect(v.ok).toBe(true);
    expect(v.warnings.join(" ")).toContain("anchor top-left");
  });

  it("lets a cosmetic deviation through, but always with the caveat", () => {
    const v = validateBoardDraft(draft([tile({ key: "t", themeDeviation: "accent shifted to teal" })]));
    expect(v.ok).toBe(true);
    expect(v.warnings.join(" ")).toContain(THEME_DEVIATION_CAVEAT);
  });

  it("requires a stated purpose", () => {
    const v = validateBoardDraft(draft([tile({ key: "t" })], { purpose: "  " }));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toContain("one board, one purpose");
  });
});

describe("comparison policy", () => {
  it("gives ratio metrics no total, and benchmarks target then forecast then run-rate", () => {
    const ratio = COMPARISON_POLICY.ratio;
    expect(ratio.aggregations).toEqual(["average"]);
    const order = ratio.baseline;
    expect(order.indexOf("target")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("target")).toBeLessThan(order.indexOf("forecast"));
    expect(order.indexOf("forecast")).toBeLessThan(order.indexOf("run-rate"));
  });

  it("gives additive metrics both total and average across 7d / MTD / last month", () => {
    const additive = COMPARISON_POLICY.additive;
    expect(additive.aggregations).toEqual(["total", "average"]);
    expect(additive.windows).toEqual(["last 7 days", "month to date", "last month"]);
  });

  it("gives gauges a delta only", () => {
    expect(COMPARISON_POLICY.gauge.aggregations).toEqual(["delta"]);
  });
});
