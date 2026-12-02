/**
 * RCA subgraph parity (B2, 15-Sep-2026): with steering OFF the LangGraph
 * subgraph must be behaviourally identical to the pre-subgraph engine —
 * the same executor calls in the same order, the same stage events, the same
 * pattern-memory writes and a deep-equal `Investigation`.
 *
 * The evidence is a recorded fixture: `rca-parity.fixture.json` was written
 * by THIS file running against the base branch's monolithic `investigateOne`
 * (feat/anomaly-gate-v2 @ 1c14c9ae) with RCA_PARITY_RECORD=1, over a
 * deterministic scripted executor "world" (three stores, two categories, a
 * drop concentrated in s3 plus a smaller one in s1 × Candles). Every scenario
 * below is then asserted byte-for-byte against that recording. Re-record only
 * when behaviour is meant to change, and say so in the commit.
 *
 * No DB (pattern memory mocked), no data service (executor mocked), no LLM.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { executeMetricCalls, type MetricCall, type MetricDateRange } from "./metric-tool.js";
import { getRcaPriors, saveRcaPattern, type RcaPattern, type RcaPriors } from "./rca-patterns.js";
import type { GateOutcome, GateEvidence, GateRow } from "./anomaly-gate.js";
import type { PlannerResult } from "./planner.js";

vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./rca-patterns.js", () => ({
  getRcaPriors: vi.fn(),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return { ...real, ASK_RCA_STEER: false, ASK_RCA_STEER_ACTIONS: false };
});

import { runRcaInvestigation } from "./rca-engine.js";

const mExec = vi.mocked(executeMetricCalls);
const mPriors = vi.mocked(getRcaPriors);
const mSave = vi.mocked(saveRcaPattern);

// ── The scripted world (rca-test-world.ts) ──────────────────────────────────

import { scripted } from "./rca-test-world.js";

// ── Scenarios ────────────────────────────────────────────────────────────────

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

function row(partial: Partial<GateRow> & { level: GateRow["level"] }): GateRow {
  return {
    observed: 100, expected: 100, deviationPct: 0, test: "robust-z", statistic: 0, pValue: 1, pAdj: null, shareOfTotal: null, impact: null,
    unit: "INR", volume: "ok", flagged: false, direction: "flat", baseline: { chosen: "seasonal", noiseBandPct: 8 }, ...partial,
  };
}
function gate(route: "rca" | "answer", reason: string, verdict: GateOutcome["triage"]["verdict"], investigate: { dimension: string; key: string }[], metric = "v4_trading_day.net_sales"): GateOutcome {
  const evidence: GateEvidence = {
    metric,
    displayName: metric.endsWith("avg_bill_value") ? "Average Bill Value (₹)" : "Net Sales (₹)",
    profile: { kind: "amount", additive: true, unit: "INR", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "SUM in INR" },
    window: { start: "2026-08-02", end: "2026-08-08", n: 7 },
    scope: row({ level: "scope", observed: 1981, expected: 2590, deviationPct: -23.5, flagged: verdict !== "not-an-anomaly", direction: "down", shareOfTotal: 1, impact: -609 }),
    rows: [
      row({ level: "slice", dimension: "store_id", dimensionSource: "declared", key: "s3", observed: 525, expected: 1050, deviationPct: -50, flagged: true, direction: "down", shareOfTotal: 0.41, impact: -525, pAdj: 0.001 }),
      row({ level: "slice", dimension: "store_id", dimensionSource: "declared", key: "s1", observed: 616, expected: 700, deviationPct: -12, flagged: false, direction: "down", shareOfTotal: 0.27, impact: -84 }),
    ],
    slices: [{ dimension: "store_id", source: "declared", origin: "declared" }],
    status: "ok",
    calls: 2,
    ms: 90,
  };
  return {
    evidence,
    triage: { verdict, investigate, reason: "scripted", by: "llm" },
    route: { route, reason, policy: "deviation" },
    anomalyCheck: { observed: 1981, expected: 2590, deviationPct: -23.5, typicalDeviationPct: 8, isAnomalous: verdict !== "not-an-anomaly" },
  };
}

const netSales = (dateRange?: MetricDateRange, filters?: MetricCall["filters"]): MetricCall => ({ table: "v4_trading_day", metric: "net_sales", ...(filters ? { filters } : {}), ...(dateRange ? { dateRange } : {}) });

interface Scenario {
  question: string;
  plan: PlannerResult;
  gate?: GateOutcome | null;
  priors?: RcaPriors;
  /** Throw on the k-th executor batch (0-based) — the engine's failure path. */
  failBatch?: number;
}

const SCENARIOS: Record<string, Scenario> = {
  "no-gate-last7": { question: "Why did net sales drop last week?", plan: plan([netSales({ lastNDays: 7 })]) },
  "no-gate-with-priors": {
    question: "Why did net sales fall?",
    plan: plan([netSales({ lastNDays: 7 })]),
    priors: { material: ["category"], deadEnds: ["grain_level", "zone"], patternCount: 4 },
  },
  "gate-localized-s3": {
    question: "Why did net sales drop last week?",
    plan: plan([netSales({ lastNDays: 7 })]),
    gate: gate("rca", "verdict", "localized", [{ dimension: "store_id", key: "s3" }, { dimension: "store_id", key: "s1" }]),
  },
  "gate-deviation-policy": {
    question: "Why did net sales drop last week?",
    plan: plan([netSales({ lastNDays: 7 })]),
    gate: gate("rca", "deviation", "not-an-anomaly", []),
  },
  "gate-route-answer": {
    question: "Why did net sales crash yesterday?",
    plan: plan([netSales({ lastNDays: 1 })]),
    gate: gate("answer", "noise-band", "not-an-anomaly", []),
  },
  "ratio-metric-store": {
    question: "Why did the average bill at Indiranagar change last week?",
    plan: plan([{ table: "v4_trading_day", metric: "avg_bill_value", filters: [{ column: "store_id", op: "eq", value: "s3" }], dateRange: { lastNDays: 7 } }]),
    // A ratio's v1 check is structurally quiet in this world (a date series of
    // daily ratios summed into windows), so the gate carries the premise here.
    gate: gate("rca", "verdict", "anomaly", [], "v4_trading_day.avg_bill_value"),
  },
  "explicit-date-b6": {
    question: "Why did net sales drop on 8 August?",
    plan: plan([netSales({ start: "2026-08-08", end: "2026-08-08" })]),
  },
  "two-metrics": {
    question: "Why did net sales and bills both fall last week?",
    plan: plan([netSales({ lastNDays: 7 }), { table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }]),
  },
  "executor-failure-headline": {
    question: "Why did net sales drop last week?",
    plan: plan([netSales({ lastNDays: 7 })]),
    failBatch: 1,
  },
  "executor-failure-mid-scan": {
    question: "Why did net sales drop last week?",
    plan: plan([netSales({ lastNDays: 7 })]),
    failBatch: 12,
  },
};

interface Recording {
  investigation: unknown;
  batches: MetricCall[][];
  events: [string, string | undefined][];
  patterns: RcaPattern[];
  priorsAsked: string[];
}

async function run(s: Scenario): Promise<Recording> {
  mExec.mockReset();
  mPriors.mockReset();
  mSave.mockReset();
  mSave.mockResolvedValue(undefined);
  mPriors.mockResolvedValue(s.priors ?? { material: [], deadEnds: [], patternCount: 0 });
  const batches: MetricCall[][] = [];
  mExec.mockImplementation(async (calls: MetricCall[]) => {
    const k = batches.length;
    batches.push(calls.map((c) => JSON.parse(JSON.stringify(c)) as MetricCall));
    if (s.failBatch === k) throw new Error("data service down");
    return calls.map(scripted);
  });
  const events: [string, string | undefined][] = [];
  const investigation = await runRcaInvestigation(s.question, s.plan, (stage, detail) => events.push([stage, detail]), { gate: s.gate ?? null });
  return {
    investigation: JSON.parse(JSON.stringify(investigation)),
    batches,
    events,
    patterns: mSave.mock.calls.map((c) => c[0]),
    priorsAsked: mPriors.mock.calls.map((c) => c[0]),
  };
}

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "rca-parity.fixture.json");
const RECORD = process.env.RCA_PARITY_RECORD === "1";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RCA subgraph parity with the pre-subgraph engine (steering off)", () => {
  if (RECORD) {
    it("records the fixture from the current engine", async () => {
      const out: Record<string, Recording> = {};
      for (const [name, s] of Object.entries(SCENARIOS)) out[name] = await run(s);
      writeFileSync(FIXTURE, JSON.stringify(out, null, 2) + "\n");
      expect(Object.keys(out)).toHaveLength(Object.keys(SCENARIOS).length);
    });
    return;
  }
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, Recording>;
  for (const [name, s] of Object.entries(SCENARIOS)) {
    it(`${name}: same executor batches, stage events, pattern writes and Investigation`, async () => {
      const got = await run(s);
      const want = fixture[name]!;
      expect(got.batches).toEqual(want.batches);
      expect(got.events).toEqual(want.events);
      expect(got.priorsAsked).toEqual(want.priorsAsked);
      expect(got.patterns).toEqual(want.patterns);
      expect(got.investigation).toEqual(want.investigation);
    });
  }
  it("the fixture exercised every branch worth protecting", () => {
    const full = fixture["no-gate-last7"]!.investigation as { outcome: string; dimensionsScanned: unknown[]; segmentScans?: unknown[]; driverChecks?: unknown[]; hypotheses: { verification?: unknown }[]; anomalyCheck?: unknown };
    expect(full.outcome).toBe("explained");
    expect(full.dimensionsScanned.length).toBeGreaterThan(3);
    expect(full.segmentScans?.length).toBeGreaterThan(0);
    expect(full.driverChecks?.length).toBeGreaterThan(0);
    expect(full.hypotheses.some((h) => h.verification)).toBe(true);
    expect(full.anomalyCheck).toBeDefined();
    const ratio = fixture["ratio-metric-store"]!.investigation as { components?: unknown[] };
    expect(ratio.components?.length).toBe(2);
    const seeded = fixture["gate-localized-s3"]!.investigation as { hypotheses: { source?: string }[] };
    expect(seeded.hypotheses.some((h) => h.source === "gate")).toBe(true);
    expect((fixture["gate-deviation-policy"]!.investigation as { rcaReason?: string }).rcaReason).toBe("deviation");
    expect((fixture["gate-route-answer"]!.investigation as { outcome: string }).outcome).toBe("not-an-anomaly");
    expect((fixture["two-metrics"]!.investigation as { secondaries?: unknown[] }).secondaries?.length).toBe(1);
    expect(fixture["executor-failure-headline"]!.investigation).toBeNull();
    expect(fixture["executor-failure-mid-scan"]!.investigation).toBeNull();
    expect(fixture["executor-failure-mid-scan"]!.batches.length).toBe(13);
    expect((fixture["explicit-date-b6"]!.investigation as { window: string }).window).toContain("2026-08-08");
  });
});
