/**
 * RCA subgraph — steering (B5, .agents/specs/rca-subgraph-steer.md §3) with
 * every IO step mocked: the loop's routing and caps (≤3 steering calls, ≤12
 * probe executor calls, no repeat), the allowlist validator (off-list and
 * repeated picks stop the loop), the steps on `Investigation`, the no-cause
 * rendering under the deviation policy, pattern memory taking only supported
 * steered findings, and the wrapper passing `steer` through. The "model" here
 * reads the ALLOWLIST section of the prompt it is given and answers with an
 * id — exactly the contract: it never sees or produces a number.
 *
 * No DB, no data service, no LLM (rca-test-world.ts answers the executor).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { executeMetricCalls, type MetricCall } from "./metric-tool.js";
import { getRcaPriors, saveRcaPattern } from "./rca-patterns.js";
import type { GateOutcome, GateEvidence, GateRow } from "./anomaly-gate.js";
import type { PlannerResult } from "./planner.js";
import { scripted } from "./rca-test-world.js";

vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./rca-patterns.js", () => ({
  getRcaPriors: vi.fn(async () => ({ material: [], deadEnds: [], patternCount: 0 })),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

import { ai } from "@workspace/integrations-gemini-ai";
import { runRcaInvestigation, investigationBlock, type Investigation } from "./rca-engine.js";
import { invokeRcaGraph, buildAllowlist, resetRcaGraphForTests, RCA_STEER_CAPS, type RcaWork } from "./rca-graph.js";

const mExec = vi.mocked(executeMetricCalls);
const mPriors = vi.mocked(getRcaPriors);
const mSave = vi.mocked(saveRcaPattern);
const mGen = vi.mocked(ai.models.generateContent);

const plan = (calls: MetricCall[]): PlannerResult => ({
  contract: [],
  intent: "rca",
  tables: [...new Set(calls.map((c) => c.table))],
  metrics: calls.map((c) => ({ table: c.table, metricName: c.metric! })),
  metricCalls: calls,
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
});
const netSales = (filters?: MetricCall["filters"]): MetricCall => ({ table: "v4_trading_day", metric: "net_sales", ...(filters ? { filters } : {}), dateRange: { lastNDays: 7 } });

function row(partial: Partial<GateRow> & { level: GateRow["level"] }): GateRow {
  return { observed: 100, expected: 100, deviationPct: 0, test: "robust-z", statistic: 0, pValue: 1, pAdj: null, shareOfTotal: null, impact: null, unit: "INR", volume: "ok", flagged: false, direction: "flat", baseline: { chosen: "seasonal", noiseBandPct: 8 }, ...partial };
}
function deviationGate(): GateOutcome {
  const evidence: GateEvidence = {
    metric: "v4_trading_day.net_sales",
    displayName: "Net Sales (₹)",
    profile: { kind: "amount", additive: true, unit: "INR", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "SUM in INR" },
    window: { start: "2026-08-02", end: "2026-08-08", n: 7 },
    scope: row({ level: "scope", observed: 1981, expected: 2590, deviationPct: -23.5, direction: "down", shareOfTotal: 1, impact: -609 }),
    rows: [],
    slices: [{ dimension: "store_id", source: "declared", origin: "declared" }],
    status: "ok",
    calls: 2,
    ms: 90,
  };
  return {
    evidence,
    triage: { verdict: "not-an-anomaly", investigate: [], reason: "inside the band", by: "llm" },
    route: { route: "rca", reason: "deviation", policy: "deviation" },
    anomalyCheck: { observed: 1981, expected: 2590, deviationPct: -23.5, typicalDeviationPct: 8, isAnomalous: false },
  };
}

/** The ids the prompt offered, in order — what a model can legally answer with. */
const offered = (prompt: string): string[] => [...prompt.matchAll(/^- ([a-z]+\|[^\s]+) \[/gm)].map((m) => m[1]!);
const promptOf = (call: unknown[]): string => ((call[0] as { contents: { parts: { text: string }[] }[] }).contents[0]!.parts[0]!.text);
const llm = (json: unknown) => ({ text: JSON.stringify(json), usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 40, thoughtsTokenCount: 10, totalTokenCount: 1550 } }) as never;
/** A model that always picks the k-th legal id (or stops when asked). */
function armModel(policy: (prompt: string, n: number) => { action: "probe" | "stop"; probeId?: string; reason: string }) {
  let n = 0;
  mGen.mockImplementation(async (req: unknown) => llm(policy(promptOf([req]), n++)));
}
const firstLegal = (prompt: string) => ({ action: "probe" as const, probeId: offered(prompt)[0]!, reason: "largest unexplained share" });

let batches: MetricCall[][] = [];
beforeEach(() => {
  vi.clearAllMocks();
  resetRcaGraphForTests();
  batches = [];
  mPriors.mockResolvedValue({ material: [], deadEnds: [], patternCount: 0 });
  mExec.mockImplementation(async (calls) => {
    batches.push(calls);
    return calls.map(scripted);
  });
});

describe("steering loop — routing and caps", () => {
  it("with steering off the model is never called and the investigation carries no steps", async () => {
    const inv = await runRcaInvestigation("Why did net sales drop last week?", plan([netSales()]), undefined, { steer: false });
    expect(mGen).not.toHaveBeenCalled();
    expect(inv?.steps).toBeUndefined();
    expect(inv?.steering).toBeUndefined();
  });

  it("picks one legal probe, the engine runs and judges it, then the model stops", async () => {
    const fixedBatches = (await (async () => {
      const b = batches;
      await runRcaInvestigation("Why did net sales drop last week?", plan([netSales()]), undefined, { steer: false });
      return b.length;
    })());
    batches = [];
    mExec.mockImplementation(async (calls) => {
      batches.push(calls);
      return calls.map(scripted);
    });
    armModel((prompt, n) => (n === 0 ? firstLegal(prompt) : { action: "stop", reason: "the leading hypothesis is already supported" }));
    const events: string[] = [];
    const out = await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true }, { writer: (c) => events.push((c as { stage: string }).stage) });
    const inv = out.investigation!;
    expect(mGen).toHaveBeenCalledTimes(2);
    expect(inv.steps).toHaveLength(1);
    const step = inv.steps![0]!;
    expect(step.probe.id).toBe(offered(promptOf(mGen.mock.calls[0]!))[0]);
    expect(step.reason).toBe("largest unexplained share");
    expect(["supported", "refuted", "inconclusive"]).toContain(step.finding.verdict);
    expect(typeof step.finding.detail).toBe("string");
    expect(inv.steering).toEqual({ calls: 2, probes: 1, executorCalls: step.calls, stoppedBecause: "stop" });
    // Exactly the probe's executor batch on top of the fixed pass.
    expect(batches.length).toBe(fixedBatches + 1);
    // The steering calls are metered like every other LLM call.
    expect(out.usage.map((u) => u.node)).toEqual(["rca-steer", "rca-steer"]);
    expect(events).toContain("rca-steer");
    expect(events).toContain("rca-probe");
    // The prompt carried the summary and the allowlist, never asked for a number.
    const prompt = promptOf(mGen.mock.calls[0]!);
    expect(prompt).toContain("ALLOWLIST");
    expect(prompt).toContain("HYPOTHESES:");
    expect(prompt).toContain("BUDGET:");
    // The second prompt lists the probe already run.
    expect(promptOf(mGen.mock.calls[1]!)).toContain("PROBES ALREADY RUN");
  });

  it("stops at the steering-call cap when the model keeps picking legal probes", async () => {
    armModel((prompt) => firstLegal(prompt));
    const out = await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true });
    const inv = out.investigation!;
    expect(mGen).toHaveBeenCalledTimes(RCA_STEER_CAPS.maxSteerCalls);
    expect(inv.steps).toHaveLength(RCA_STEER_CAPS.maxSteerCalls);
    expect(inv.steering?.stoppedBecause).toBe("budget-steer");
    expect(inv.steering?.executorCalls).toBeLessThanOrEqual(RCA_STEER_CAPS.maxProbeCalls);
    // Never the same probe twice: each prompt's first legal id differs because run probes leave the allowlist.
    expect(new Set(inv.steps!.map((s) => s.probe.id)).size).toBe(inv.steps!.length);
  });

  it("an off-list pick stops the loop with no step, logged as off-list", async () => {
    armModel(() => ({ action: "probe", probeId: "drill|store_id=s3|made_up_dimension", reason: "hunch" }));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation!;
    expect(mGen).toHaveBeenCalledTimes(1);
    expect(inv.steps).toEqual([]);
    expect(inv.steering).toMatchObject({ calls: 1, probes: 0, stoppedBecause: "off-list" });
  });

  it("a repeated pick stops the loop, logged as repeat", async () => {
    let first: string | undefined;
    armModel((prompt, n) => {
      if (n === 0) {
        first = offered(prompt)[0];
        return { action: "probe", probeId: first!, reason: "first" };
      }
      return { action: "probe", probeId: first!, reason: "again" };
    });
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation!;
    expect(mGen).toHaveBeenCalledTimes(2);
    expect(inv.steps).toHaveLength(1);
    expect(inv.steering).toMatchObject({ calls: 2, probes: 1, stoppedBecause: "repeat" });
    // The second prompt no longer offered the probe already run.
    expect(offered(promptOf(mGen.mock.calls[1]!))).not.toContain(first);
  });

  it("a failed steering call stops the loop and keeps the fixed pass", async () => {
    mGen.mockRejectedValue(new Error("400 bad request"));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation!;
    expect(inv.outcome).toBe("explained");
    expect(inv.steps).toEqual([]);
    expect(inv.steering?.stoppedBecause).toBe("llm-failed");
  });

  it("steering runs on the primary only — a secondary metric gets the fixed pass", async () => {
    armModel((prompt, n) => (n === 0 ? firstLegal(prompt) : { action: "stop", reason: "done" }));
    const inv = (await invokeRcaGraph({
      question: "Why did net sales and bills both fall last week?",
      plan: plan([netSales(), { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }]),
      steer: true,
    })).investigation!;
    expect(inv.steps).toHaveLength(1);
    expect(inv.secondaries).toHaveLength(1);
    expect(inv.secondaries![0]!.steps).toBeUndefined();
    expect(mGen).toHaveBeenCalledTimes(2);
  });
});

describe("steps as evidence, the no-cause rule, pattern memory", () => {
  it("the answer block renders the steps with the model's reason and the engine's verdict", async () => {
    armModel((prompt, n) => (n === 0 ? firstLegal(prompt) : { action: "stop", reason: "done" }));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation!;
    const block = investigationBlock(inv);
    expect(block).toContain("Steered drill-down (1 step");
    expect(block).toContain("chosen because: largest unexplained share");
    expect(block).toContain(inv.steps![0]!.finding.verdict.toUpperCase());
    expect(block).toContain("Steering ended: stop");
    expect(block).not.toContain("DESCRIBE what moved");
  });

  it("under the deviation policy the steer prompt says the move is within range and the block forbids a causal reading", async () => {
    armModel((prompt, n) => (n === 0 ? firstLegal(prompt) : { action: "stop", reason: "done" }));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), gate: deviationGate(), steer: true })).investigation!;
    expect(inv.rcaReason).toBe("deviation");
    expect(promptOf(mGen.mock.calls[0]!)).toContain("WITHIN the metric's normal range");
    expect(investigationBlock(inv)).toContain("DESCRIBE what moved");
  });

  it("pattern memory takes a steered drill only when supported, never as a dead end", async () => {
    armModel((prompt) => firstLegal(prompt));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation!;
    const saved = mSave.mock.calls.at(-1)![0];
    // Dead ends come from the fixed scans alone — a refuted step adds nothing there.
    const scanDeadEnds = inv.dimensionsScanned.filter((s) => s.materiality < 0.1).map((s) => s.dimension);
    expect(saved.deadEnds).toEqual(scanDeadEnds);
    for (const st of inv.steps!) {
      if (st.probe.kind !== "drill") continue;
      // A single-valued / unscannable dimension is never offered as a drill target.
      expect(inv.dimensionsScanned.find((s) => s.dimension === st.probe.target)?.note ?? "").not.toMatch(/single-valued|not scannable/);
      const listed = saved.materialDimensions.some((m) => m.dimension === st.probe.target);
      if (st.finding.verdict === "supported") expect(listed).toBe(true);
    }
  });

  it("the wrapper passes steer through (Actions default is off; on when asked)", async () => {
    armModel((prompt, n) => (n === 0 ? firstLegal(prompt) : { action: "stop", reason: "done" }));
    const off = await runRcaInvestigation("Why did net sales drop last week?", plan([netSales()]));
    expect(off?.steps).toBeUndefined();
    expect(mGen).not.toHaveBeenCalled();
    const on = await runRcaInvestigation("Why did net sales drop last week?", plan([netSales()]), undefined, { steer: true });
    expect(on?.steps).toHaveLength(1);
  });
});

describe("buildAllowlist — the three sources and nothing else", () => {
  const work = (): RcaWork => ({
    primary: netSales(),
    primaryMetric: "v4_trading_day.net_sales",
    cur: { lastNDays: 7 },
    prior: { lastNDays: 7, offsetPeriods: 1 },
    n: 7,
    anchor: null,
    curTotal: 1981,
    priorTotal: 2590,
    totalDelta: -609,
    pctChange: -23.5,
    window: "last 7 days vs the 7 days before",
    gate: null,
    anomalyCheck: null,
    premiseHolds: true,
    priors: { material: [], deadEnds: [], patternCount: 0 },
    toScan: ["store_id"],
    exploratory: [],
    dimensionsSkipped: [],
    scanIndex: 1,
    scans: [
      { dimension: "store_id", materiality: 0.86, topContributors: [{ key: "s3", current: 525, prior: 1050, delta: -525, shareOfDelta: 0.86 }] },
      { dimension: "grain_level", materiality: 0, topContributors: [], note: "single-valued — no discriminating power" },
    ],
    drillIndex: 0,
    segmentScans: [],
    hypotheses: [],
    verifyIndex: 0,
  });

  it("offers drills of the material contributor by pool dimensions, its own baseline, and same-axis drivers", () => {
    const list = buildAllowlist(work(), "Why did net sales drop last week?", []);
    const ids = list.map((p) => p.id);
    // 16-Sep (fix/sales-line-join-path): v4_trading_day (store-day grain) no
    // longer offers ANY join-origin pool dimension — "category" used to
    // appear here only via findJoinPath's old fallback proposing a fan-out
    // join (store_id -> sales_category_day), which the executor would have
    // refused at query time anyway. v4_trading_day's only other pool
    // dimension, grain_level, is this fixture's own single-valued/"useless"
    // scan (see the `scans` array above), so buildAllowlist correctly has
    // NOTHING left to drill store_id=s3 by — see schema.test.ts and
    // anomaly-gate.test.ts for coverage of the mechanism on a table
    // (sales_sku_day) that DOES have a real, safe join-origin dimension.
    expect(ids.some((id) => id.startsWith("drill|store_id=s3|"))).toBe(false);
    expect(ids).toContain("baseline|store_id=s3");
    expect(ids).toContain("driver|v4_trading_day.bills|store_id=s3");
    // The stock-out driver's table declares store_id too, so it is legal inside the slice.
    expect(ids).toContain("driver|v4_inventory_snapshot.stockout_rate|store_id=s3");
    // Never a drill into the contributor's own axis, never a repeat of a run probe.
    expect(ids.some((id) => id.startsWith("drill|store_id=s3|store_"))).toBe(false);
    expect(list.every((p) => p.cost >= 1 && p.cost <= 3)).toBe(true);
    const again = buildAllowlist(work(), "Why did net sales drop last week?", ["baseline|store_id=s3"]);
    expect(again.map((p) => p.id)).not.toContain("baseline|store_id=s3");
  });

  it("a store-scoped question gets the cross-table drivers inside its own scope", () => {
    const w = work();
    w.primary = netSales([{ column: "store_id", op: "eq", value: "s2" }]);
    w.scans = [];
    const ids = buildAllowlist(w, "Why did Koramangala's sales fall?", []).map((p) => p.id);
    expect(ids).toContain("driver|v4_inventory_snapshot.stockout_rate|store_id=s2");
    // A same-table driver is not re-offered here: the fixed pass already carried the store filter to it.
    expect(ids).not.toContain("driver|v4_trading_day.bills|store_id=s2");
  });

  it("a contributor with no material share is not a probe source", () => {
    const w = work();
    w.scans[0]!.materiality = 0.05;
    expect(buildAllowlist(w, "q", []).filter((p) => p.kind === "drill" || p.kind === "baseline")).toEqual([]);
  });
});

describe("Investigation shape with steering on", () => {
  it("every step is engine-computed: probe id from the list, numeric contribution or null, calls ≥ 1", async () => {
    armModel((prompt) => firstLegal(prompt));
    const inv = (await invokeRcaGraph({ question: "Why did net sales drop last week?", plan: plan([netSales()]), steer: true })).investigation as Investigation;
    for (const s of inv.steps!) {
      expect(s.index).toBeGreaterThan(0);
      expect(s.calls).toBeGreaterThanOrEqual(1);
      expect(s.finding.contributionPct === null || typeof s.finding.contributionPct === "number").toBe(true);
    }
  });
});
