/**
 * Anomaly gate v2 — the graph's ROUTING with every IO step mocked
 * (.agents/specs/anomaly-gate-v2.md §8): with ASK_GATE_V2 on a causal
 * question visits anomalyGate → anomalyTriage, a "not an anomaly" verdict
 * routes to answer without the rca node, a localized verdict routes to rca
 * with the LLM's triage attached, an investigation on record skips the
 * gate, and with the flag off the graph is exactly the pre-gate one (no
 * gate node, no gate LLM calls). Both gate LLM calls land in `usage`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const flags = vi.hoisted(() => ({ gate: true, policy: "strict" as "strict" | "deviation" }));

vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return { ...real, loadContextStep: vi.fn(), buildContents: vi.fn(), writeAnswerStep: vi.fn(), reviewStep: vi.fn(), deepDiveStep: vi.fn() };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
vi.mock("./rca-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-engine.js")>();
  return { ...real, selectRcaTargets: vi.fn() };
});
// Both the rca node and the triage's route-to-answer branch invoke the compiled RCA subgraph.
vi.mock("./rca-graph.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-graph.js")>();
  return { ...real, invokeRcaGraph: vi.fn() };
});
vi.mock("./rca-patterns.js", () => ({
  getRcaPriors: vi.fn(async () => ({ material: [], deadEnds: [], patternCount: 0 })),
  saveRcaPattern: vi.fn(async () => {}),
}));
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./anomaly-gate.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./anomaly-gate.js")>();
  return { ...real, evaluateGate: vi.fn() };
});
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    ASK_DESIGN_REVIEW: false,
    get ASK_GATE_V2() {
      return flags.gate;
    },
    get ASK_GATE_RCA_POLICY() {
      return flags.policy;
    },
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { selectRcaTargets, type Investigation } from "./rca-engine.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { evaluateGate, type GateOutcome, type GateEvidence } from "./anomaly-gate.js";
import { ai } from "@workspace/integrations-gemini-ai";

const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mRca = vi.mocked(invokeRcaGraph);
const mTargets = vi.mocked(selectRcaTargets);
const mExec = vi.mocked(executeMetricCalls);
const mGate = vi.mocked(evaluateGate);
const mGen = vi.mocked(ai.models.generateContent);

const call = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } };
const plan = (): PlannerResult => ({
  contract: [],
  intent: "rca",
  tables: ["v4_trading_day"],
  metrics: [{ table: "v4_trading_day", metricName: "net_sales" }],
  metricCalls: [call],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  usage: { node: "plan", model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 },
});
const okResult = (): MetricResult => ({ call, status: "ok", value: 9112194, label: "net sales" });
const draft = (answer = "ok"): AskResult =>
  ({
    answer,
    confidence: "high",
    sourceFunction: "net_sales",
    grain: "network-day",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "net_sales", dateRange: "yesterday", filters: "none", joinPath: "n/a" },
    spec: { name: "Sales", shortDescription: "", grain: "network-day", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "stat_card", metrics: [] },
    intent: "rca",
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
  }) as AskResult;

function evidence(scopeFlagged: boolean, rows: GateEvidence["rows"] = []): GateEvidence {
  return {
    metric: "v4_trading_day.net_sales",
    displayName: "Net Sales (₹)",
    profile: { kind: "amount", additive: true, unit: "INR", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "SUM in INR" },
    window: { start: "2026-08-08", end: "2026-08-08", n: 1 },
    scope: { level: "scope", observed: 9112194, expected: 7251300, deviationPct: 25.7, test: "robust-z", statistic: 0.02, pValue: 0.98, pAdj: null, shareOfTotal: 1, impact: 1860894, unit: "INR", volume: "ok", flagged: scopeFlagged, direction: "up", baseline: { chosen: "seasonal_long", noiseBandPct: 48 } },
    rows,
    slices: [{ dimension: "store_id", source: "declared", origin: "declared" }],
    status: "ok",
    calls: 2,
    ms: 120,
  };
}
const outcome = (scopeFlagged: boolean, rows: GateEvidence["rows"] = []): GateOutcome => {
  const ev = evidence(scopeFlagged, rows);
  return {
    evidence: ev,
    triage: { verdict: scopeFlagged ? "anomaly" : "not-an-anomaly", investigate: [], reason: "rules", by: "rules" },
    route: { route: scopeFlagged ? "rca" : "answer", reason: scopeFlagged ? "verdict" : "strict", policy: "strict" },
    anomalyCheck: { observed: 9112194, expected: 7251300, deviationPct: 25.7, typicalDeviationPct: 48, isAnomalous: scopeFlagged },
  };
};
const investigation = (outcomeKind: Investigation["outcome"], gate?: GateOutcome): Investigation => ({
  primaryMetric: "v4_trading_day.net_sales",
  window: "2026-08-08 vs 2026-08-07",
  totalDelta: { current: 9112194, prior: 4469058, delta: 4643136, pctChange: 103.9 },
  dimensionsScanned: [],
  dimensionsSkipped: [],
  hypotheses: [],
  outcome: outcomeKind,
  priorsUsed: 0,
  budgets: { maxDimensionScans: 10, maxHypotheses: 5, maxVerificationTests: 5, maxSegmentDrillPairs: 3 },
  ...(gate ? { gate, anomalyCheck: gate.anomalyCheck } : {}),
});

const llm = (json: unknown) => ({ text: JSON.stringify(json), usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 40, thoughtsTokenCount: 20, totalTokenCount: 860 } }) as never;

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([okResult()]);
  mWrite.mockResolvedValue({ result: draft(), usage: { node: "answer", model: "m", promptTokens: 1000, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1100 } });
  mReview.mockReturnValue([]);
  mDeep.mockResolvedValue({ extra: [] });
  mTargets.mockReturnValue([call]);
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  flags.gate = true;
  flags.policy = "strict";
  delete process.env.ASK_CHECKPOINTER;
});

describe("anomaly gate v2 routing (ASK_GATE_V2=on)", () => {
  it("not an anomaly → anomalyGate → anomalyTriage → answer, no rca node; both gate LLM calls are metered", async () => {
    arm();
    mGate.mockResolvedValue(outcome(false));
    mGen.mockResolvedValueOnce(llm({ picks: [{ dimension: "store_id", reason: "owner-actionable" }] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "scope +25.7% inside the ±48% band" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    const stages: string[] = [];
    const result = await runAskGraph("Why did network sales crash yesterday?", { onEvent: (s) => stages.push(s) });
    expect(result.failed).toBeUndefined();
    expect(Object.keys(result.timing?.stages ?? {})).toEqual(expect.arrayContaining(["anomalyGate", "anomalyTriage", "answer"]));
    expect(result.timing?.stages?.["rca"]).toBeUndefined();
    expect(stages).toContain("gate");
    // The LLM triage replaced the rules verdict and the investigation carries it.
    expect(mRca).toHaveBeenCalledTimes(1);
    const passed = mRca.mock.calls[0]![0].gate;
    expect(passed?.triage.by).toBe("llm");
    expect(passed?.route.route).toBe("answer");
    expect(result.investigation?.outcome).toBe("not-an-anomaly");
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "slice-select", "anomaly-triage", "answer"]);
    // The slice picks reached the gate.
    expect(await mGate.mock.calls[0]![0].picks).toEqual([{ dimension: "store_id", reason: "owner-actionable" }]);
  });

  it("a localized verdict from the triage → rca, starting at the named slices", async () => {
    arm();
    const rows: GateEvidence["rows"] = [
      { level: "slice", dimension: "store_id", key: "s3", observed: 100, expected: 150, deviationPct: -33, test: "robust-z", statistic: -4, pValue: 0.0001, pAdj: 0.001, shareOfTotal: 0.15, impact: -50, unit: "INR", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal" } },
    ];
    mGate.mockResolvedValue(outcome(false, rows));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "localized", investigate: [{ dimension: "store_id", key: "s3" }, { dimension: "store_id", key: "nope" }], reason: "s3 −33% on its own" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("explained", input.gate ?? undefined), usage: [] }));
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(result.timing?.stages?.["rca"]).toBeDefined();
    const passed = mRca.mock.calls[0]![0].gate;
    expect(passed?.triage.verdict).toBe("localized");
    // A slice the model named that is not in the evidence is dropped.
    expect(passed?.triage.investigate).toEqual([{ dimension: "store_id", key: "s3" }]);
    expect(passed?.route.route).toBe("rca");
  });

  // T2b abstention (27-Sep): the triage schema can say "I cannot judge".
  it("an 'insufficient-evidence' verdict is the model declining: the rules triage stands (by: rules), its slices and numbers are ignored, and the route is the rules' route", async () => {
    arm();
    const rows: GateEvidence["rows"] = [
      { level: "slice", dimension: "store_id", key: "s3", observed: 100, expected: 150, deviationPct: -33, test: "robust-z", statistic: -4, pValue: 0.0001, pAdj: 0.001, shareOfTotal: 0.15, impact: -50, unit: "INR", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal" } },
    ];
    mGate.mockResolvedValue(outcome(false, rows));
    // The model declines — and still names a slice and a figure in its reason. Neither may reach the verdict.
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "insufficient-evidence", investigate: [{ dimension: "store_id", key: "s3" }], reason: "s3 fell 33% but the scope row is untested; I estimate ₹4.6L at risk" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(result.failed).toBeUndefined();
    const passed = mRca.mock.calls[0]![0].gate;
    expect(passed?.triage).toEqual({ verdict: "not-an-anomaly", investigate: [], reason: "rules · triage model declined: insufficient evidence", by: "rules" });
    // No numeric claim from the declined call survives anywhere in the triage.
    expect(JSON.stringify(passed?.triage)).not.toMatch(/\d/);
    expect(passed?.route.route).toBe("answer");
    expect(result.timing?.stages?.["rca"]).toBeUndefined();
    // The call was made, so it is still metered.
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "slice-select", "anomaly-triage", "answer"]);
  });

  it("an 'insufficient-evidence' verdict over a flagged scope keeps the rules' 'anomaly' → rca, never the model's guess", async () => {
    arm();
    mGate.mockResolvedValue(outcome(true));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "insufficient-evidence", investigate: [], reason: "cannot judge" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("explained", input.gate ?? undefined), usage: [] }));
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(result.timing?.stages?.["rca"]).toBeDefined();
    const passed = mRca.mock.calls[0]![0].gate;
    expect(passed?.triage.verdict).toBe("anomaly");
    expect(passed?.triage.by).toBe("rules");
    expect(passed?.triage.reason).toContain("triage model declined");
    expect(passed?.route.route).toBe("rca");
  });

  it("deviation policy: a normal verdict beyond the noise band still runs rca with reason 'deviation'", async () => {
    arm();
    flags.policy = "deviation";
    const o = outcome(false);
    o.evidence.scope!.baseline.noiseBandPct = 10; // 25.7% > 10%
    mGate.mockResolvedValue(o);
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "inside range" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("inconclusive", input.gate ?? undefined), usage: [] }));
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(result.timing?.stages?.["rca"]).toBeDefined();
    expect(mRca.mock.calls[0]![0].gate?.route).toMatchObject({ route: "rca", reason: "deviation", policy: "deviation" });
  });

  it("an investigation on record skips the gate entirely", async () => {
    arm();
    const onRecord = investigation("explained");
    const result = await runAskGraph("Why did network sales fall?", { investigationOnRecord: onRecord });
    expect(mGate).not.toHaveBeenCalled();
    expect(mGen).not.toHaveBeenCalled();
    expect(result.timing?.stages?.["anomalyGate"]).toBeUndefined();
    expect(result.investigation).toEqual(onRecord);
  });

  it("the gate failing to evaluate (null) falls through to rca exactly as before", async () => {
    arm();
    mGate.mockResolvedValue(null);
    mGen.mockResolvedValueOnce(llm({ picks: [] }));
    mRca.mockResolvedValue({ investigation: investigation("partial"), usage: [] });
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(result.timing?.stages?.["rca"]).toBeDefined();
    expect(mRca.mock.calls[0]![0].gate).toBeNull();
  });
});

describe("flag off — the pre-gate graph, byte for byte", () => {
  it("a causal question goes executeMetrics → rca → answer with no gate node and no gate LLM calls", async () => {
    arm();
    flags.gate = false;
    mRca.mockResolvedValue({ investigation: investigation("explained"), usage: [] });
    const stages: string[] = [];
    const result = await runAskGraph("Why did network sales fall?", { onEvent: (s) => stages.push(s) });
    expect(mGate).not.toHaveBeenCalled();
    expect(mGen).not.toHaveBeenCalled();
    expect(stages).not.toContain("gate");
    expect(result.timing?.stages?.["anomalyGate"]).toBeUndefined();
    expect(result.timing?.stages?.["rca"]).toBeDefined();
    expect(mRca.mock.calls[0]![0].gate).toBeNull();
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "answer"]);
  });
});

describe("the rca node and the RCA subgraph (B2/B5)", () => {
  it("passes the plan, the gate and the steering flag to the subgraph and meters the subgraph's LLM usage", async () => {
    arm();
    flags.gate = false;
    const steerUsage = { node: "rca-steer", model: "m", promptTokens: 1500, outputTokens: 40, thoughtTokens: 10, cachedTokens: 0, totalTokens: 1550 };
    mRca.mockResolvedValue({ investigation: investigation("explained"), usage: [steerUsage, steerUsage] });
    const result = await runAskGraph("Why did network sales fall?", {});
    const input = mRca.mock.calls[0]![0];
    expect(input.question).toBe("Why did network sales fall?");
    expect(input.plan.metricCalls).toEqual([call]);
    expect(input.gate).toBeNull();
    // ASK_RCA_STEER is off in this environment; the node passes the flag as-is.
    expect(input.steer).toBe(false);
    // The node's own config reaches the subgraph so its stages stream through the parent.
    expect(mRca.mock.calls[0]![1]).toBeDefined();
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "rca-steer", "rca-steer", "answer"]);
  });

  it("the triage's route-to-answer branch invokes the same subgraph with steering off and keeps the gate's usage first", async () => {
    arm();
    mGate.mockResolvedValue(outcome(false));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "inside range" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(mRca).toHaveBeenCalledTimes(1);
    expect(mRca.mock.calls[0]![0].steer).toBe(false);
    expect(result.investigation?.outcome).toBe("not-an-anomaly");
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "slice-select", "anomaly-triage", "answer"]);
  });
});

// ── The answer step after the gate (15-Sep fix round 2) ─────────────────────

const flaggedS3: GateEvidence["rows"] = [
  { level: "slice", dimension: "store_id", key: "s3", observed: 100, expected: 150, deviationPct: -33.3, test: "robust-z", statistic: -4, pValue: 0.0001, pAdj: 0.001, shareOfTotal: 0.1, impact: -50, unit: "INR", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal", noiseBandPct: 12 } },
];
/** A localized outcome the triage LLM confirms; rca runs and the answer must honour the contract. */
function armLocalized() {
  arm();
  mGate.mockResolvedValue(outcome(false, flaggedS3));
  mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "localized", investigate: [{ dimension: "store_id", key: "s3" }], reason: "one store" }));
  mRca.mockImplementation(async (input) => ({ investigation: investigation("explained", input.gate ?? undefined), usage: [] }));
}
const LOCALIZED_LINE = "Net Sales (₹) on 8 Aug 2026 was within its normal range: ₹91.1L against ₹72.5L expected (+25.7%, where up to ±48.0% is normal for it). The drop sits in s3 (₹100 against ₹150 expected, -33.3%).";

describe("the localized contract (ASK_GATE_V2=on)", () => {
  it("a draft that misses it is rewritten once with the list; the rewrite that honours it ships as is", async () => {
    armLocalized();
    mWrite
      .mockResolvedValueOnce({ result: draft("Network sales crashed 30% yesterday."), usage: { node: "answer", model: "m", promptTokens: 1000, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1100 } })
      .mockResolvedValueOnce({ result: draft("Net sales overall were within the normal range at ₹91.1L. The drop is concentrated in s3 (100 vs 150)."), usage: { node: "answer", model: "m", promptTokens: 1200, outputTokens: 90, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1290 } });
    const stages: string[] = [];
    const result = await runAskGraph("Why did network sales fall?", { onEvent: (s) => stages.push(s) });
    expect(result.failed).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(2);
    const second = mWrite.mock.calls[1]![0];
    expect(second.revisionBlock).toContain("LOCALIZED CONTRACT");
    expect(second.revisionBlock).toContain("s3 (₹100 against ₹150 expected, -33.3%)");
    expect(second.revisionBlock).toContain("first sentence must say, in plain words");
    expect(result.answer).toBe("Net sales overall were within the normal range at ₹91.1L. The drop is concentrated in s3 (100 vs 150).");
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "slice-select", "anomaly-triage", "answer", "localized-rewrite"]);
    expect(result.iterations?.stripped).toEqual([expect.stringMatching(/^answer: rewritten once for the localized contract \(1 flagged slice unnamed, total not stated as normal\)/)]);
    expect(stages).toContain("revising");
  });

  it("when the rewrite still misses it, the code-built line leads the answer", async () => {
    armLocalized();
    mWrite.mockResolvedValue({ result: draft("Network sales crashed 30% yesterday."), usage: { node: "answer", model: "m", promptTokens: 1000, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1100 } });
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(result.answer).toBe(`${LOCALIZED_LINE} Network sales crashed 30% yesterday.`);
    expect(result.iterations?.stripped).toEqual([
      expect.stringMatching(/^answer: rewritten once for the localized contract/),
      "answer: prepended the code-built localized line (still unnamed: s3; total not stated as normal)",
    ]);
  });

  it("a draft that honours the contract is not rewritten", async () => {
    armLocalized();
    mWrite.mockResolvedValue({ result: draft("Net sales overall were within the normal range at ₹91.1L; only s3 fell (100 vs 150).") });
    const result = await runAskGraph("Why did network sales fall?", {});
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(result.answer).toBe("Net sales overall were within the normal range at ₹91.1L; only s3 fell (100 vs 150).");
    expect(result.iterations?.stripped).toBeUndefined();
  });
});

describe("the non-answer fallback (ASK_GATE_V2=on)", () => {
  const blanket = 'I could not put together an answer for "Why did network sales crash yesterday?" from the gathered data — please try rephrasing or narrowing the question.';
  it("the blanket non-answer over gate evidence is replaced by the evidence-built answer", async () => {
    arm();
    mGate.mockResolvedValue(outcome(false));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "inside range" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    mWrite.mockResolvedValue({ result: draft(blanket) });
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(result.failed).toBeUndefined();
    expect(result.answer).toContain("Net Sales (₹) on 8 Aug 2026 was within its normal range: ₹91.1L against ₹72.5L expected (+25.7%, where up to ±48.0% is normal for it).");
    expect(result.answer).toContain("No slice moved outside what is normal for it.");
    expect(result.iterations?.stripped).toEqual(["answer: replaced the blanket non-answer with the gate evidence"]);
  });

  it("the answer step failing outright (not transient) ships the evidence-built answer instead of the failure text", async () => {
    arm();
    mPlan.mockResolvedValue({ ...plan(), contract: ["net sales, network, yesterday", "the same day last week"] });
    mGate.mockResolvedValue(outcome(false));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "inside range" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    mWrite.mockRejectedValue(new Error("model returned malformed JSON"));
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(result.failed).toBeUndefined();
    expect(result.answer).toContain("was within its normal range: ₹91.1L against ₹72.5L expected");
    expect(result.sourceFunction).toBe("v4_trading_day.net_sales");
    expect(result.iterations?.stripped).toEqual(["answer: built from the gate evidence — the answer step failed"]);
    // The fallback has no coverage self-report: the planner's items ride with empty coverage, source "fallback".
    expect(result.contract).toEqual({ items: ["net sales, network, yesterday", "the same day last week"], coverage: [], source: "fallback" });
  });

  it("a transient failure still goes to the retry policy, not the fallback", async () => {
    arm();
    mGate.mockResolvedValue(outcome(false));
    mGen.mockResolvedValueOnce(llm({ picks: [] })).mockResolvedValueOnce(llm({ verdict: "not-an-anomaly", investigate: [], reason: "inside range" }));
    mRca.mockImplementation(async (input) => ({ investigation: investigation("not-an-anomaly", input.gate ?? undefined), usage: [] }));
    mWrite.mockRejectedValueOnce(new Error("503 Service Unavailable")).mockResolvedValueOnce({ result: draft("Sales were within range at ₹91.1L.") });
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(result.answer).toBe("Sales were within range at ₹91.1L.");
    expect(mWrite).toHaveBeenCalledTimes(2);
  });

  it("with the flag off the blanket non-answer is left alone", async () => {
    arm();
    flags.gate = false;
    mRca.mockResolvedValue({ investigation: investigation("inconclusive"), usage: [] });
    mWrite.mockResolvedValue({ result: draft(blanket) });
    const result = await runAskGraph("Why did network sales crash yesterday?", {});
    expect(result.answer).toBe(blanket);
    expect(result.iterations?.stripped).toBeUndefined();
  });
});
