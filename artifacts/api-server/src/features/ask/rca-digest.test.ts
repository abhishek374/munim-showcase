/**
 * investigationDigest: the investigation for a prompt that checks an answer
 * against it — the gate's full row table cut to the rows an answer can cite.
 * (Round 6, r1: the JSON was 327k characters, 464 gate rows, most of a
 * 102k-token design-review prompt.)
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("./rca-patterns.js", () => ({
  getRcaPriors: vi.fn(async () => ({ material: [], deadEnds: [], patternCount: 0 })),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

import { investigationDigest, type Investigation } from "./rca-engine.js";

const row = (i: number, flagged: boolean, impact: number, level = "slice") => ({
  level,
  dimension: "sku_family",
  key: `sku-${i}`,
  observed: 100 + i,
  expected: 90,
  deviationPct: 11.1,
  test: "robust-z",
  statistic: 1.2,
  pValue: 0.2,
  pAdj: 0.4,
  shareOfTotal: 0.01,
  impact,
  unit: "₹",
  volume: "ok",
  flagged,
  direction: "up",
  baseline: { chosen: "trailing_7", runnerUp: "seasonal", noiseBandPct: 14.4, candidates: { seasonal: { expected: 80, errorPct: 16, points: 10 }, trailing_7: { expected: 90, errorPct: 10, points: 10 } } },
});

const inv = {
  primaryMetric: "sales_sku_day.sku_net_sales",
  window: "w",
  totalDelta: { current: 2, prior: 1, delta: 1, pctChange: 100 },
  dimensionsScanned: [],
  dimensionsSkipped: [],
  hypotheses: [],
  outcome: "explained",
  priorsUsed: 0,
  gate: {
    triage: { verdict: "localized" },
    route: { route: "rca", reason: "verdict" },
    evidence: {
      metric: "sales_sku_day.sku_net_sales",
      scope: row(0, false, 1000, "scope"),
      rows: [row(0, false, 1000, "scope"), ...Array.from({ length: 300 }, (_, i) => row(i + 1, i % 100 === 0, i))],
    },
  },
  steps: [{ index: 1, probe: { id: "p", kind: "drill", description: "d" }, reason: "r", calls: 2, finding: { verdict: "supported", contributionPct: 38, detail: "x", rows: Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, prior: 0, current: i, delta: i, shareOfTotal: 0.1, shareOfContributor: 0.1 })) } }],
} as unknown as Investigation;

describe("investigationDigest", () => {
  const d = investigationDigest(inv) as { gate: { evidence: { rows: { key: string; flagged: boolean; level: string; baseline: Record<string, unknown> }[]; rowsOmitted: number; scope: unknown } }; steps: { finding: { rows: unknown[] } }[]; primaryMetric: string };

  it("keeps the scope row and every flagged row, then the largest by impact", () => {
    const rows = d.gate.evidence.rows;
    expect(rows).toHaveLength(12);
    expect(d.gate.evidence.rowsOmitted).toBe(301 - 12);
    expect(rows.filter((r) => r.level === "scope")).toHaveLength(1);
    expect(rows.filter((r) => r.flagged).map((r) => r.key)).toEqual(["sku-1", "sku-101", "sku-201"]);
    expect(rows[rows.length - 1]!.key).toBe("sku-293");            // the unflagged ones in order of impact, largest first
  });

  it("a kept row carries its figures and band, not every baseline candidate", () => {
    expect(d.gate.evidence.rows[0]!.baseline).toEqual({ chosen: "trailing_7", noiseBandPct: 14.4 });
    expect(JSON.stringify(d).length).toBeLessThan(JSON.stringify(inv).length / 8);
  });

  it("leaves the rest alone, caps a step's rows, and passes null through", () => {
    expect(d.primaryMetric).toBe("sales_sku_day.sku_net_sales");
    expect(d.gate.evidence.scope).toEqual(inv.gate!.evidence.scope);
    expect(d.steps[0]!.finding.rows).toHaveLength(5);
    expect(investigationDigest(null)).toBeNull();
  });
});
