/**
 * Graph-engine unit tests — the LangGraph skeleton's ROUTING and STATE
 * behaviour with every IO step mocked: node order, the 11 stage names, the
 * bounded review gate (passes ≤ 2), deep-dive vs. answer re-entry, the RCA
 * branch, per-node retry (a flaky answer no longer re-plans), and failure
 * fallback. Phase 1 of the LangGraph migration.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return {
    ...real,
    loadContextStep: vi.fn(),
    buildContents: vi.fn(),
    writeAnswerStep: vi.fn(),
    reviewStep: vi.fn(),
    deepDiveStep: vi.fn(),
  };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
// The rca node invokes the compiled RCA subgraph (rca-graph.ts); the seam is
// its invoke function, so the subgraph's own executor work stays out of here.
vi.mock("./rca-graph.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-graph.js")>();
  return { ...real, invokeRcaGraph: vi.fn() };
});
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
// Design review is ON by default since 14-Sep (config.ts). These tests pin the
// skeleton's routing and the 11 stage names with every IO step mocked; the
// design-review node is a real Gemini call, so it is switched off here rather
// than mocked — its own behaviour is covered by the eval bank, not this file.
// The one exception is the design-review describe block, which switches it on
// and stubs the Gemini call to prove the node itself runs.
// Agent recovery (ASK_AGENT_RECOVERY) is ON by default since 15-Sep; it is
// held OFF here so the plan-retry tests keep proving today's edge, and
// switched on per test by the recovery cases below.
// deadlineMs mirrors config.ts's real default (180000) so every test but the
// dedicated idleness-budget cases below sees an effectively-infinite budget.
const flags = vi.hoisted(() => ({ designReview: false, recovery: false, gateV2: false, profileTable: false, deadlineMs: 180_000 }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_DESIGN_REVIEW() {
      return flags.designReview;
    },
    get ASK_AGENT_RECOVERY() {
      return flags.recovery;
    },
    // Anomaly gate v2 is OFF by default (config.ts); the agent gate-parity case switches it on.
    get ASK_GATE_V2() {
      return flags.gateV2;
    },
    get ASK_REQUEST_DEADLINE_MS() {
      return flags.deadlineMs;
    },
    // Workflow profile_table (16-Sep) is OFF by default; the dedicated describe block below switches it on.
    get ASK_WORKFLOW_PROFILE_TABLE() {
      return flags.profileTable;
    },
  };
});
// declaredTableNames() stays real (a pure read of SEMANTIC_LAYER); only the
// network-backed list/fetch are mocked.
vi.mock("./undeclared-tables.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./undeclared-tables.js")>();
  return { ...real, undeclaredTableNames: vi.fn() };
});
vi.mock("./table-profile-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./table-profile-tool.js")>();
  return { ...real, fetchTableProfile: vi.fn() };
});
// The agent's anomaly_check under ASK_GATE_V2 calls the workflow's evaluator — mocked at that seam.
vi.mock("./anomaly-gate.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./anomaly-gate.js")>();
  return { ...real, evaluateGate: vi.fn() };
});
vi.mock("./rca-patterns.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-patterns.js")>();
  return { ...real, getRcaPriors: vi.fn() };
});
// The agent node's model turn is the seam for the recovery route: the loop's
// own mechanics are agent-engine.test.ts's job.
vi.mock("./agent-engine.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./agent-engine.js")>();
  return { ...real, agentTurn: vi.fn() };
});

import { runAskGraph, resetAskGraphForTests, checkpointIdToMs, buildAskGraph } from "./graph.js";
import { MemorySaver } from "@langchain/langgraph";
import { askQuestion, type AskResult } from "./ask-service.js";
import { withoutStandingContext } from "./standing-context.js";
import {
  loadContextStep,
  buildContents,
  writeAnswerStep,
  reviewStep,
  deepDiveStep,
} from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import type { Investigation } from "./rca-engine.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { agentTurn } from "./agent-engine.js";
import { evaluateGate, type GateEvidence, type GateOutcome } from "./anomaly-gate.js";
import { getRcaPriors } from "./rca-patterns.js";
import { UPSTREAM_UNAVAILABLE_MESSAGE } from "./transient.js";
import { undeclaredTableNames } from "./undeclared-tables.js";
import { fetchTableProfile, type TableProfile } from "./table-profile-tool.js";
import { tagModelsTried } from "@workspace/integrations-gemini-ai/errors";
import { ai } from "@workspace/integrations-gemini-ai";
import { logger } from "../../lib/logger.js";

const mAgent = vi.mocked(agentTurn);
const mEvaluate = vi.mocked(evaluateGate);
const mPriors = vi.mocked(getRcaPriors);
const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mRca = vi.mocked(invokeRcaGraph);
const mExec = vi.mocked(executeMetricCalls);
const mUndeclared = vi.mocked(undeclaredTableNames);
const mProfile = vi.mocked(fetchTableProfile);

const plan = (over: Partial<PlannerResult> = {}): PlannerResult => ({
  intent: "question",
  tables: ["orders"],
  metrics: [{ table: "orders", metricName: "daily_sales" }],
  metricCalls: [{ table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } }],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  contract: [],
  usage: { node: "plan", model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 5, cachedTokens: 0, totalTokens: 115 },
  ...over,
});

const okResult = (over: Partial<MetricResult> = {}): MetricResult => ({
  call: { table: "orders", metric: "daily_sales" },
  status: "ok",
  value: 1726960,
  label: "orders.daily_sales (last 7d)",
  ...over,
});

const draft = (answer = "Sales were ₹17.3L."): AskResult => ({
  answer,
  confidence: "high",
  sourceFunction: "daily_sales",
  grain: "network-day",
  supportingData: null,
  answerType: "prose",
  chartType: null,
  tableData: null,
  chartData: null,
  working: { metricName: "daily_sales", dateRange: "Last 7 days", filters: "none", joinPath: "n/a" },
  spec: {
    name: "Sales",
    shortDescription: "",
    grain: "network-day",
    scheduleDescription: "",
    triggerRule: "",
    fireCondition: "",
    cadence: "daily",
    vizType: "stat_card",
    metrics: [{ table: "orders", metricName: "daily_sales", displayLabel: "Sales" }],
  },
  intent: "question",
  matchedRegistryId: null,
  matchedReportType: null,
  matchedReportName: null,
  multiEntity: false,
  entityDimension: null,
  entityCount: 0,
  subQuestions: [],
  followUps: [],
});

const answerUsage = (node: string) => ({
  node,
  model: "m",
  promptTokens: 1000,
  outputTokens: 200,
  thoughtTokens: 0,
  cachedTokens: 0,
  totalTokens: 1200,
});

function armHappyPath() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([okResult()]);
  mWrite.mockResolvedValue({ result: draft(), usage: answerUsage("answer") });
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
}

// Braces matter: a function returned from beforeEach is treated as a cleanup hook.
beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  delete process.env.ASK_CHECKPOINTER;
  flags.designReview = false;
  flags.recovery = false;
  flags.gateV2 = false;
  flags.profileTable = false;
  flags.deadlineMs = 180_000;
  mUndeclared.mockReturnValue([]);
});

describe("runAskGraph — happy path", () => {
  it("runs loadContext → plan → executeMetrics → answer → validate → finalize and emits the stage names in order", async () => {
    armHappyPath();
    const stages: string[] = [];
    const result = await runAskGraph("How did we trade?", { onEvent: (s) => stages.push(s) });

    expect(result.failed).toBeUndefined();
    expect(result.answer).toBe("Sales were ₹17.3L.");
    // (loadContextStep is mocked, so its "preparing data"/"loading data" stages don't fire here.)
    expect(stages).toEqual(["planning", "planned", "executing", "answering", "review"]);
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledWith(plan().metricCalls, undefined, { owner: undefined, uploads: undefined, question: "How did we trade?" });
    expect(mRca).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite.mock.calls[0]![0]).toMatchObject({
      question: "How did we trade?",
      storeList: "STORES",
      dataSnapshot: "SNAPSHOT",
      investigation: null,
      revisionBlock: undefined,
    });
    expect(mWrite.mock.calls[0]![0].gathered).toEqual([okResult()]);
    expect(result.iterations).toBeUndefined();
    // finalize ran: board-card verdict + usage roll-up (plan + answer)
    expect(result.boardCard).toBeDefined();
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "answer"]);
    expect(result.usage?.promptTokens).toBe(1100);
    expect(result.usage?.estimatedCostCents).toBeGreaterThan(0);
    expect(result.runId).toBeUndefined();
  });

  it("skips the executor when the plan has no metric calls", async () => {
    armHappyPath();
    mPlan.mockResolvedValue(plan({ metricCalls: [] }));
    const stages: string[] = [];
    await runAskGraph("hello", { onEvent: (s) => stages.push(s) });
    expect(mExec).not.toHaveBeenCalled();
    expect(stages).not.toContain("executing");
  });

  it("carries the snapshot and store list the answer prompt had, and the stored copy drops them", async () => {
    armHappyPath();
    const result = await runAskGraph("How did the network trade on the most recent day?");
    // Exactly what writeAnswerStep was given — a transcript's reader checks a
    // figure no call fetched against this (eval 27-Sep, ctrl-01 and abs-05).
    expect(result.standingContext).toEqual({ dataSnapshot: "SNAPSHOT", storeList: "STORES" });
    // Not a trace row: the trace is still the executor's calls alone.
    expect(result.trace?.map((t) => t.tool)).toEqual(["run_metric"]);

    const stored = withoutStandingContext(result);
    expect(stored.standingContext).toBeUndefined();
    expect("standingContext" in stored).toBe(false);
    expect(stored.answer).toBe(result.answer);
    expect(stored.trace).toBe(result.trace);
    // The response the caller holds is untouched, and an answer without the field is returned as is.
    expect(result.standingContext).toBeDefined();
    expect(withoutStandingContext(stored)).toBe(stored);
  });
});

describe("runAskGraph — call trace (15-Sep: one trace shared by both engines)", () => {
  it("executeMetrics records one run_metric trace entry per call, its [dN] evidence id, and a note on a failed call", async () => {
    armHappyPath();
    const call1 = { table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } };
    const call2 = { table: "orders", metric: "bills", dateRange: { lastNDays: 7 } };
    mPlan.mockResolvedValue(plan({ metricCalls: [call1, call2] }));
    const okRow = okResult({ call: call1, label: "orders.daily_sales (last 7d)" });
    // errorKind "infra", not "plan" — this test is about the trace, not the
    // plan-retry loop (a "plan" error would route back to planQuestion and
    // add a second batch of trace entries, which is covered by nothing here).
    const errRow: MetricResult = {
      call: call2,
      status: "error",
      errorKind: "infra",
      reason: "data service unreachable",
      label: "orders.bills (last 7d)",
    };
    mExec.mockResolvedValue([okRow, errRow]);
    const result = await runAskGraph("q");

    expect(result.trace).toBeDefined();
    const runMetric = result.trace!.filter((t) => t.tool === "run_metric");
    expect(runMetric).toHaveLength(2);
    expect(runMetric[0]).toMatchObject({ step: 0, ok: true, evidence: "d0", engine: "graph" });
    expect(runMetric[0]!.args).toContain("orders.daily_sales");
    expect(runMetric[1]).toMatchObject({ step: 0, ok: false, evidence: "d1", engine: "graph" });
    expect(runMetric[1]!.note).toContain("data service unreachable");
    // AskResult.agent is agent-engine-only; the workflow's own account still
    // rides on the shared top-level `trace` field.
    expect(result.agent).toBeUndefined();
  });

  it("rca records one run_investigation trace entry naming the outcome and the anomaly-gate verdict", async () => {
    armHappyPath();
    mPlan.mockResolvedValue(plan({ intent: "rca" }));
    const investigation = {
      primaryMetric: "orders.daily_sales",
      outcome: "explained",
      dimensionsScanned: [],
      hypotheses: [],
      anomalyCheck: { observed: 100, expected: 80, deviationPct: 25, typicalDeviationPct: 5, isAnomalous: true },
    } as unknown as Investigation;
    mRca.mockResolvedValue({ investigation, usage: [] });
    const result = await runAskGraph("why did sales drop?");

    const inv = result.trace!.filter((t) => t.tool === "run_investigation");
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ ok: true, engine: "graph" });
    expect(inv[0]!.args).toBe("orders.daily_sales");
    expect(inv[0]!.note).toContain("outcome: explained");
    expect(inv[0]!.note).toContain("anomalous");
  });

  it("rca records a failed run_investigation entry when the engine finds no scannable primary metric", async () => {
    armHappyPath();
    mPlan.mockResolvedValue(plan({ intent: "rca" }));
    mRca.mockResolvedValue({ investigation: null, usage: [] });
    const result = await runAskGraph("why did sales drop?");

    const inv = result.trace!.filter((t) => t.tool === "run_investigation");
    expect(inv).toHaveLength(1);
    expect(inv[0]!.ok).toBe(false);
    expect(inv[0]!.note).toContain("no scannable primary metric");
  });
});

describe("workflow profile_table (ASK_WORKFLOW_PROFILE_TABLE, 16-Sep)", () => {
  // A rawSpec naming a table with no TableDef — detectSemanticGap's most
  // concrete trigger, independent of the real SEMANTIC_LAYER's contents.
  const gapPlan = plan({
    metricCalls: [{ table: "orders", rawSpec: { table: "shop_promo_raw", aggregation: "SUM", column: "x" } }],
  });
  const fixedPlan = plan({ metricCalls: [{ table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } }] });
  const okProfile: TableProfile = {
    table: "shop_promo_raw",
    rows: 100,
    sampled: false,
    dateColumn: "date",
    dateMin: "2026-01-01",
    dateMax: "2026-01-31",
    missingDays: 0,
    grainCandidates: ["id"],
    dimensions: ["category"],
    identifiers: ["id"],
    text: [],
    columns: [
      { name: "id", type: "VARCHAR", class: "identifier", nullRate: 0, distinct: 100 },
      { name: "category", type: "VARCHAR", class: "dimension", nullRate: 0, distinct: 3, topValues: [{ value: "A", count: 50 }] },
    ],
  };

  it("flag off: no profile call, no replan, even with a code-detected gap in the first plan", async () => {
    armHappyPath();
    flags.profileTable = false;
    mPlan.mockResolvedValue(gapPlan);
    mUndeclared.mockReturnValue(["shop_promo_raw"]);
    const result = await runAskGraph("q");

    expect(result.failed).toBeUndefined();
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mProfile).not.toHaveBeenCalled();
    expect((result.trace ?? []).some((t) => t.tool === "profile_table")).toBe(false);
  });

  it("flag on + an undeclared-table gap: exactly one profile call per candidate and one replan carrying the profile in retryContext", async () => {
    armHappyPath();
    flags.profileTable = true;
    mUndeclared.mockReturnValue(["shop_promo_raw", "zzz_completely_other"]);
    mProfile.mockResolvedValue(okProfile);
    mPlan.mockResolvedValueOnce(gapPlan).mockResolvedValueOnce(fixedPlan);
    const result = await runAskGraph("q");

    expect(result.failed).toBeUndefined();
    // Exactly the one candidate that overlaps the gap's own named table —
    // "zzz_completely_other" shares no words with it and scores 0.
    expect(mProfile).toHaveBeenCalledTimes(1);
    expect(mProfile).toHaveBeenCalledWith("shop_promo_raw", 6, expect.any(Number));
    expect(mPlan).toHaveBeenCalledTimes(2);
    const secondCallArgs = mPlan.mock.calls[1]!;
    const retryContextArg = secondCallArgs[5] as string; // planQuestion(question, history, destination, storeList, memoryContext, retryContext, onEvent)
    expect(retryContextArg).toContain("semantic-layer gap");
    expect(retryContextArg).toContain("shop_promo_raw");
    expect(retryContextArg).toContain("category");
    expect(retryContextArg).toContain("dimension");
    // Structure only — never a number that could read as a business figure.
    expect(retryContextArg).not.toMatch(/\brows\b/);
    expect(retryContextArg).not.toContain("100"); // the mocked row count / distinct
    // The replanned metricCalls (fixedPlan) are what executes — the profile
    // itself never becomes a metric call.
    expect(mExec).toHaveBeenCalledWith(fixedPlan.metricCalls, undefined, { owner: undefined, uploads: undefined, question: "q" });

    const profileTrace = (result.trace ?? []).filter((t) => t.tool === "profile_table");
    expect(profileTrace).toHaveLength(1);
    expect(profileTrace[0]).toMatchObject({ tool: "profile_table", args: "shop_promo_raw", ok: true, engine: "graph" });
    // Metadata, not evidence: a profile trace row never carries an evidence id.
    expect(profileTrace[0]!.evidence).toBeUndefined();
  });

  it("profile failure falls through to the unprofiled plan — one failed trace row, no replan", async () => {
    armHappyPath();
    flags.profileTable = true;
    mUndeclared.mockReturnValue(["shop_promo_raw"]);
    mProfile.mockResolvedValue({ error: "data service unreachable: ECONNREFUSED" });
    mPlan.mockResolvedValue(gapPlan);
    const result = await runAskGraph("q");

    expect(result.failed).toBeUndefined();
    expect(mProfile).toHaveBeenCalledTimes(1);
    // No usable profile text → no second planQuestion call.
    expect(mPlan).toHaveBeenCalledTimes(1);
    // The original (unprofiled) plan's calls still execute normally.
    expect(mExec).toHaveBeenCalledWith(gapPlan.metricCalls, undefined, { owner: undefined, uploads: undefined, question: "q" });

    const profileTrace = (result.trace ?? []).filter((t) => t.tool === "profile_table");
    expect(profileTrace).toHaveLength(1);
    expect(profileTrace[0]).toMatchObject({ ok: false });
    expect(profileTrace[0]!.note).toContain("unreachable");
  });

  it("no candidate table overlaps the gap or the question: falls through with no profile call at all", async () => {
    armHappyPath();
    flags.profileTable = true;
    mUndeclared.mockReturnValue(["zzz_completely_other"]);
    mPlan.mockResolvedValue(gapPlan);
    const result = await runAskGraph("q");

    expect(mProfile).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });

  it("no gap at all: the flag being on changes nothing", async () => {
    armHappyPath();
    flags.profileTable = true;
    mUndeclared.mockReturnValue(["shop_promo_raw"]);
    mPlan.mockResolvedValue(plan()); // the default fixture has a real metric call, no closestMetrics, no invalidRefs
    const result = await runAskGraph("q");

    expect(mProfile).not.toHaveBeenCalled();
    expect(mPlan).toHaveBeenCalledTimes(1);
  });

  it("a retry attempt (planAttempts > 0) never triggers the profile path, even with a gap", async () => {
    armHappyPath();
    flags.profileTable = true;
    mUndeclared.mockReturnValue(["shop_promo_raw"]);
    // First attempt: a normal plan whose execution then fails with a plan-level error, routing back to planQuestion.
    mPlan.mockResolvedValueOnce(plan()).mockResolvedValueOnce(gapPlan);
    mExec.mockResolvedValueOnce([{ call: plan().metricCalls[0]!, status: "error", errorKind: "plan", reason: "bad filter value", label: "orders.daily_sales" }]);
    mExec.mockResolvedValueOnce([okResult({ call: gapPlan.metricCalls[0]! })]);
    const result = await runAskGraph("q");

    expect(mPlan).toHaveBeenCalledTimes(2); // the ordinary bounded replan, not a THIRD profile-guided call
    expect(mProfile).not.toHaveBeenCalled();
  });
});

describe("runAskGraph — review gate", () => {
  it("re-enters at ANSWER exactly once when the validator flags findings, and records iterations", async () => {
    armHappyPath();
    mReview.mockReturnValueOnce(["₹9.42L does not trace to the gathered data"]).mockReturnValueOnce([]);
    mWrite
      .mockResolvedValueOnce({ result: draft("bad ₹9.42L"), usage: answerUsage("answer") })
      .mockResolvedValueOnce({ result: draft("fixed ₹17.3L"), usage: answerUsage("revise") });
    const stages: string[] = [];
    const result = await runAskGraph("q", { onEvent: (s) => stages.push(s) });

    expect(mWrite).toHaveBeenCalledTimes(2);
    const second = mWrite.mock.calls[1]![0];
    expect(second.revisionBlock).toContain("REVISION PASS");
    expect(second.revisionBlock).toContain("does not trace");
    expect(mDeep).not.toHaveBeenCalled();
    expect(result.answer).toBe("fixed ₹17.3L");
    expect(result.iterations).toEqual({
      passes: 2,
      corrected: true,
      deepDived: false,
      findings: ["₹9.42L does not trace to the gathered data"],
      residualFindings: [],
    });
    expect(stages).toEqual(["planning", "planned", "executing", "answering", "review", "revising"]);
    // the residual check runs the validator ALONE (no all-failed finding)
    expect(mReview.mock.calls[1]![2]).toEqual({ allFailedFinding: false });
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "answer", "revise"]);
  });

  it("never revises more than once even if findings persist (passes ≤ 2)", async () => {
    armHappyPath();
    mReview.mockReturnValue(["still wrong"]);
    const result = await runAskGraph("q");
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(result.iterations?.residualFindings).toEqual(["still wrong"]);
  });

  it("re-enters at deepDive (then answer) for a causal question the RCA engine could not run", async () => {
    armHappyPath();
    mPlan.mockResolvedValue(plan({ intent: "rca", subQuestions: ["did footfall fall?", "did basket fall?"] }));
    mRca.mockResolvedValue({ investigation: null, usage: [] }); // no scannable primary → generic deep-dive is the fallback
    const extra = okResult({ call: { table: "orders", metric: "bills", dimension: ["store_name"] }, label: "bills by store" });
    mDeep.mockResolvedValue({ extra: [extra], usage: answerUsage("deep-dive") });
    mWrite
      .mockResolvedValueOnce({ result: draft("first"), usage: answerUsage("answer") })
      .mockResolvedValueOnce({ result: draft("revised"), usage: answerUsage("revise") });
    const stages: string[] = [];
    const result = await runAskGraph("why did sales drop?", { onEvent: (s) => stages.push(s) });

    expect(mRca).toHaveBeenCalledTimes(1);
    expect(mDeep).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(2);
    // gathered only ever GROWS: the revision pass sees first-pass + deep-dive rows
    expect(mWrite.mock.calls[1]![0].gathered).toEqual([okResult(), extra]);
    expect(mWrite.mock.calls[1]![0].revisionBlock).toContain("root-cause question, decomposed into");
    expect(result.iterations).toMatchObject({ passes: 2, corrected: false, deepDived: true });
    expect(stages).toContain("revising");
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "answer", "deep-dive", "revise"]);
  });

  it("does NOT deep-dive when an RCA investigation actually ran", async () => {
    armHappyPath();
    mPlan.mockResolvedValue(plan({ intent: "rca", subQuestions: ["a", "b"] }));
    // primaryMetric is required on Investigation; finalize titles the waterfall with its display name (a11dbfad).
    const investigation = {
      primaryMetric: "orders.daily_sales",
      outcome: "explained",
      dimensionsScanned: [],
      hypotheses: [],
    } as unknown as Investigation;
    mRca.mockResolvedValue({ investigation, usage: [] });
    const result = await runAskGraph("why did sales drop?");
    expect(mDeep).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(mWrite.mock.calls[0]![0].investigation).toBe(investigation);
    expect(result.investigation).toBe(investigation);
  });
});

// Design review is held OFF for the rest of this file (see the config mock). This block switches it on and
// stubs the one Gemini call so each route routeReview sends to designReview is proven to actually RUN — not to
// throw inside the node, whose catch ships the answer unreviewed (17-Sep: JSON.stringify(undefined).length).
describe("runAskGraph — design review runs on every route into it (17-Sep)", () => {
  const FAILED = "ask-graph: design review failed — shipping without it";

  function armDesignReview() {
    armHappyPath();
    flags.designReview = true;
    const generate = vi.spyOn(ai.models, "generateContent").mockResolvedValue({
      text: JSON.stringify({ issues: [] }),
      usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 5, totalTokenCount: 505 },
    } as unknown as Awaited<ReturnType<typeof ai.models.generateContent>>);
    const warn = vi.spyOn(logger, "warn");
    return { generate, warn };
  }

  function expectReviewRan(
    { generate, warn }: ReturnType<typeof armDesignReview>,
    result: Awaited<ReturnType<typeof runAskGraph>>,
  ): string {
    expect(generate).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), FAILED);
    // the node's success path ran: its usage (with context sizes) reached the roll-up
    expect(result.usage?.calls.map((c) => c.node)).toContain("design-review");
    return JSON.stringify(generate.mock.calls[0]![0]);
  }

  it("(a) a comparison with no investigation", async () => {
    const seams = armDesignReview();
    // Live (17-Sep) the router labelled "…compared with the 30 days before that?" a comparison; the router is
    // off here, so the question carries a word the code heuristic (isComparisonQuestion) reads as one.
    const result = await runAskGraph("Belly Pot Candle units sold in the last 30 days vs the 30 days before that?");

    expect(mRca).not.toHaveBeenCalled();
    expect(result.investigation ?? null).toBeNull();
    const prompt = expectReviewRan(seams, result);
    expect(prompt).toContain("analytical narrative");
    expect(prompt).toContain("INVESTIGATION: null");
  });

  it("(b) a causal \"why\" answer whose investigation is undefined (the agent finished without running one)", async () => {
    const seams = armDesignReview();
    mAgent.mockResolvedValueOnce({
      kind: "finish",
      contents: [],
      plan: plan({ intent: "rca" }),
      causal: true,
      stop: "finished",
      coverage: [],
      usage: answerUsage("agent"),
    });
    const result = await runAskGraph("Why did sales drop last week?", { engine: "agent" });

    expect(mRca).not.toHaveBeenCalled();
    expect(result.investigation ?? null).toBeNull();
    const prompt = expectReviewRan(seams, result);
    expect(prompt).toContain("root-cause analysis");
    expect(prompt).toContain("INVESTIGATION: null");
  });

  it("(c) a causal \"why\" answer WITH an investigation", async () => {
    const seams = armDesignReview();
    mPlan.mockResolvedValue(plan({ intent: "rca", subQuestions: ["a", "b"] }));
    const investigation = { primaryMetric: "orders.daily_sales", outcome: "explained", dimensionsScanned: [], hypotheses: [] } as unknown as Investigation;
    mRca.mockResolvedValue({ investigation, usage: [] });
    const result = await runAskGraph("why did sales drop?");

    expect(mRca).toHaveBeenCalledTimes(1);
    expect(result.investigation).toBe(investigation);
    const prompt = expectReviewRan(seams, result);
    expect(prompt).toContain("root-cause analysis");
    expect(prompt).toContain('\\"outcome\\":\\"explained\\"');
  });

  it("(d) an attachable board card", async () => {
    const seams = armDesignReview();
    // A card that passes the board-card contract: table data and a real dictionary metric.
    const call = { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } };
    mPlan.mockResolvedValue(
      plan({ intent: "board", tables: ["v4_trading_day"], metrics: [{ table: "v4_trading_day", metricName: "net_sales" }], metricCalls: [call] }),
    );
    mExec.mockResolvedValue([okResult({ call, label: "Net Sales by store (last 7d)" })]);
    const card = draft("Net sales by store, last 7 days.");
    mWrite.mockResolvedValue({
      result: {
        ...card,
        answerType: "table",
        tableData: [
          { store: "Indiranagar", net_sales: 912000 },
          { store: "Koramangala", net_sales: 815000 },
        ],
        spec: { ...card.spec, name: "Net sales by store", metrics: [{ table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales" }] },
      },
      usage: answerUsage("answer"),
    });
    const result = await runAskGraph("Add a card with net sales by store for the last 7 days to my board");

    expect(mRca).not.toHaveBeenCalled();
    expect(result.boardCard?.attachable).toBe(true);
    const prompt = expectReviewRan(seams, result);
    expect(prompt).toContain("Critique this board/pulse card");
    expect(prompt).not.toContain("INVESTIGATION:");
  });
});

describe("runAskGraph — plan-retry loop (24-Aug)", () => {
  it("retries planQuestion once on a plan-level execution error, and the upsert reducer replaces the failed row rather than appending", async () => {
    armHappyPath();
    // Same call shape both times — this is the scenario the upsert reducer
    // is actually built for (a genuinely different corrected call, e.g. a
    // fixed filter value, wouldn't collide-and-replace; that's a documented,
    // accepted limitation, not what this test is proving).
    const sameCall = { table: "orders", metric: "daily_sales", dateRange: { lastNDays: 7 } };
    const errorRow: MetricResult = {
      call: sameCall,
      status: "error",
      reason: "store_id \"bad\" is not a real store",
      label: "orders.daily_sales (last 7d)",
      errorKind: "plan",
    };
    const okRow: MetricResult = { call: sameCall, status: "ok", value: 42, label: "orders.daily_sales (last 7d)" };
    mExec.mockResolvedValueOnce([errorRow]).mockResolvedValueOnce([okRow]);
    const stages: string[] = [];
    const result = await runAskGraph("q", { onEvent: (s) => stages.push(s) });

    expect(mPlan).toHaveBeenCalledTimes(2);
    expect(mExec).toHaveBeenCalledTimes(2);
    expect(mWrite).toHaveBeenCalledTimes(1); // the retry succeeded — answer only ever runs once
    expect(mWrite.mock.calls[0]![0].gathered).toEqual([okRow]); // NOT [errorRow, okRow] — upsert replaced it
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "replan", "answer"]);
    expect(stages.filter((s) => s === "planning")).toHaveLength(2);
  });

  it("stops after MAX_PLAN_ATTEMPTS and still reaches an answer with the FAILED row visible", async () => {
    armHappyPath();
    const errorRow: MetricResult = {
      call: { table: "orders", metric: "daily_sales" },
      status: "error",
      reason: "always broken",
      label: "orders.daily_sales",
      errorKind: "plan",
    };
    mExec.mockResolvedValue([errorRow]); // every attempt fails, forever, if allowed to
    const result = await runAskGraph("q");

    expect(mPlan).toHaveBeenCalledTimes(2); // original + exactly one bounded retry, never more
    expect(mExec).toHaveBeenCalledTimes(2);
    expect(mWrite).toHaveBeenCalledTimes(1); // gives up and answers honestly instead of looping forever
    expect(mWrite.mock.calls[0]![0].gathered).toEqual([errorRow]);
    expect(result.failed).toBeUndefined();
    expect(mAgent).not.toHaveBeenCalled(); // flag off: today's edge, no loop
  });

  it("with ASK_AGENT_RECOVERY on, a plan the executor still rejects after the replan goes to the agent loop, seeded with the rejections", async () => {
    flags.recovery = true;
    armHappyPath();
    const errorRow: MetricResult = {
      call: { table: "orders", metric: "daily_sales", dimension: ["week"] },
      status: "error",
      reason: 'dimension "week" is not valid for orders',
      label: "orders.daily_sales by week",
      errorKind: "plan",
    };
    const landed: MetricResult = { call: { table: "orders", metric: "bills" }, status: "ok", value: 812, label: "orders.bills (last 7d)" };
    mExec.mockResolvedValue([errorRow, landed]);
    mAgent.mockResolvedValue({
      kind: "finish",
      contents: [],
      plan: plan({ metricCalls: [landed.call] }),
      causal: false,
      stop: "finished",
      coverage: [],
      usage: answerUsage("agent"),
    });
    const stages: string[] = [];
    const result = await runAskGraph("q", { onEvent: (s) => stages.push(s) });

    expect(mPlan).toHaveBeenCalledTimes(2); // the bounded replan still happens first
    expect(mAgent).toHaveBeenCalledTimes(1);
    const seed = mAgent.mock.calls[0]![0];
    expect(seed.recovery).toContain("REJECTED");
    expect(seed.recovery).toContain('dimension "week" is not valid for orders');
    expect(seed.recovery).toMatch(/ALREADY GATHERED[\s\S]*orders\.bills/);
    expect(seed.ledger).toEqual([errorRow, landed]); // the loop starts from the workflow's ledger
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(result.agent?.entry).toBe("recovery");
    expect(result.agent?.stop).toBe("finished");
    expect(result.usage?.calls.map((c) => c.node)).toEqual(["plan", "replan", "agent", "answer"]);
    expect(result.timing?.stages).toHaveProperty("agent");
    expect(result.failed).toBeUndefined();
  });

  it("guard 1: agentTools checks set_contract against the question and the thread, not the durable memory", async () => {
    armHappyPath();
    const items = ["Payment failure count yesterday", "Koramangala net sales after festival week"];
    const replyTo = async (options: Parameters<typeof runAskGraph>[1]) => {
      mAgent.mockReset();
      mAgent
        .mockResolvedValueOnce({ kind: "tools", contents: [{ role: "model", parts: [{ functionCall: { name: "set_contract", args: {} } }] }], calls: [{ name: "set_contract", args: { items, outputShape: "prose", causal: false } }], usage: answerUsage("agent") })
        .mockResolvedValueOnce({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: answerUsage("agent") });
      await runAskGraph("How many payment failures were there yesterday?", { engine: "agent", ...options });
      const second = mAgent.mock.calls[1]![0];
      const turn = second.contents![second.contents!.length - 1]!;
      return (turn.parts![0] as { functionResponse: { response: Record<string, unknown> } }).functionResponse.response;
    };
    // A fresh thread, whatever the user's durable memory says: rejected.
    const fresh = await replyTo({ durableMemory: "WHAT MUNIM REMEMBERS\n- Stores they keep asking about: Koramangala" });
    expect(fresh["untraced"]).toEqual([expect.stringContaining("Koramangala")]);
    expect(fresh["recorded"]).toEqual(["Payment failure count yesterday"]);
    // The same items in a thread that has been talking about Koramangala: recorded whole.
    const followUp = await replyTo({ history: [{ role: "munim", text: "Koramangala net sales fell 12% after festival week." }] });
    expect(followUp).toMatchObject({ recorded: 2 });
  });

  it("guard 2: on a causal turn the agent hands its own results to the answer as supporting context; on a plain lookup it does not", async () => {
    const run = async (causal: boolean) => {
      vi.resetAllMocks();
      resetAskGraphForTests();
      armHappyPath();
      const pfr = okResult({ call: { table: "fact_web_event", metric: "payment_failure_rate", dateRange: { lastNDays: 7 } }, value: 25.11, label: "Payment Failure Rate (last 7d)" });
      mExec.mockResolvedValue([pfr]);
      mAgent
        .mockResolvedValueOnce({ kind: "tools", contents: [{ role: "model", parts: [{ functionCall: { name: "run_metric", args: {} } }] }], calls: [{ name: "run_metric", args: { table: "fact_web_event", metric: "payment_failure_rate", dateRange: { lastNDays: 7 } } }], usage: answerUsage("agent") })
        .mockResolvedValueOnce({ kind: "finish", contents: [], plan: plan({ intent: causal ? "rca" : "question" }), causal, stop: "finished", coverage: [], usage: answerUsage("agent") });
      await runAskGraph(causal ? "Why did checkout conversion drop last week?" : "What was the payment failure rate last week?", { engine: "agent" });
      return mWrite.mock.calls[0]![0].gathered;
    };
    const causalLedger = await run(true);
    expect(causalLedger).toHaveLength(1);
    expect(causalLedger[0]).toMatchObject({ evidenceRole: "supporting", value: 25.11 });
    const plainLedger = await run(false);
    expect(plainLedger[0]!.evidenceRole).toBeUndefined();
  });

  it("gate parity: with ASK_GATE_V2 on, the agent's anomaly_check puts the v2 outcome on state and the answer node holds the localized contract", async () => {
    flags.gateV2 = true;
    armHappyPath();
    const call = { table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 1 } };
    mExec.mockResolvedValue([okResult({ call, value: 9112194, label: "Net Sales (₹) (yesterday)" })]);
    const evidence: GateEvidence = {
      metric: "v4_trading_day.net_sales",
      displayName: "Net Sales (₹)",
      profile: { kind: "amount", additive: true, unit: "INR", seasonality: "weekly", floorPct: 4, minDenominator: 30, sliceBy: ["store_id"], kindSource: "derived", kindReason: "SUM in INR" } as GateEvidence["profile"],
      window: { start: "2026-08-08", end: "2026-08-08", n: 1 },
      scope: { level: "scope", observed: 9112194, expected: 8700000, deviationPct: 4.7, test: "robust-z", statistic: 0.4, pValue: 0.6, pAdj: null, shareOfTotal: 1, impact: 412194, unit: "INR", volume: "ok", flagged: false, direction: "up", baseline: { chosen: "seasonal_long", noiseBandPct: 9.5 } },
      rows: [{ level: "slice", dimension: "store_id", key: "s3", observed: 400000, expected: 700000, deviationPct: -42.9, test: "robust-z", statistic: -4.1, pValue: 0.0001, pAdj: 0.001, shareOfTotal: 0.08, impact: -300000, unit: "INR", volume: "ok", flagged: true, direction: "down", baseline: { chosen: "seasonal_long", noiseBandPct: 20 } }],
      slices: [{ dimension: "store_id", source: "declared", origin: "declared" }] as GateEvidence["slices"],
      status: "ok",
      calls: 2,
      ms: 100,
    };
    const localized: GateOutcome = { evidence, triage: { verdict: "localized", investigate: [{ dimension: "store_id", key: "s3" }], reason: "rules", by: "rules" }, route: { route: "rca", reason: "verdict", policy: "strict" } };
    mEvaluate.mockResolvedValue(localized);
    mPriors.mockResolvedValue({ material: [], deadEnds: [], patternCount: 0 } as never);
    mAgent
      .mockResolvedValueOnce({
        kind: "tools",
        contents: [{ role: "model", parts: [{ functionCall: { name: "anomaly_check", args: {} } }] }],
        calls: [{ name: "anomaly_check", args: { table: "v4_trading_day", metric: "net_sales", lastNDays: 1 } }],
        usage: answerUsage("agent"),
      })
      .mockResolvedValueOnce({
        kind: "finish",
        contents: [],
        plan: plan({ intent: "rca", tables: ["v4_trading_day"], metrics: [{ table: "v4_trading_day", metricName: "net_sales" }], metricCalls: [call] }),
        causal: true,
        stop: "finished",
        coverage: [],
        usage: answerUsage("agent"),
      });
    const result = await runAskGraph("Why did net sales jump yesterday?", { engine: "agent" });

    expect(mEvaluate).toHaveBeenCalledTimes(1);
    const second = mAgent.mock.calls[1]![0];
    const reply = (second.contents!.at(-1)!.parts![0] as { functionResponse: { response: Record<string, unknown> } }).functionResponse.response;
    expect(reply).toMatchObject({ gate: "v2", verdict: "localized" });
    // The answer node read the gate off state: the draft named no slice, so one
    // localized rewrite, then the code-built line leads — as on the workflow path.
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(result.answer).toContain("on 8 Aug 2026 was within its normal range");
    expect(result.answer).toContain("s3");
  });

  it("card-scoped ask: options.cardNumbers reaches the agent loop; a tile turn on the workflow engine never enters it", async () => {
    armHappyPath();
    const cardNumbers = { block: 'CARD NUMBERS (as rendered 2026-08-08) — card "Store sales":\nHeadline: Net sales ₹91.1L', isSubject: true };
    mAgent.mockResolvedValueOnce({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: answerUsage("agent") });
    await runAskGraph("Why is Whitefield lower on this card?", { engine: "agent", cardNumbers });
    expect(mAgent).toHaveBeenCalledTimes(1);
    expect(mAgent.mock.calls[0]![0].options.cardNumbers).toEqual(cardNumbers);
    expect(mPlan).not.toHaveBeenCalled();

    // A tile turn on the workflow engine (a board tile refresh never sends the
    // header): the stored plan runs, the loop does not. With the agent header a
    // tile turn now enters the loop with its plan seeded — graph-propose-card.test.ts.
    vi.resetAllMocks();
    resetAskGraphForTests();
    armHappyPath();
    const result = await runAskGraph("q", { cardNumbers, tilePlan: plan() });
    expect(mAgent).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(result.agent).toBeUndefined();
  });

  it("recovery never takes over a tile's persisted plan", async () => {
    flags.recovery = true;
    armHappyPath();
    const errorRow: MetricResult = { call: { table: "orders", metric: "daily_sales" }, status: "error", reason: "always broken", label: "orders.daily_sales", errorKind: "plan" };
    mExec.mockResolvedValue([errorRow]);
    const result = await runAskGraph("q", { tilePlan: plan() });

    expect(mAgent).not.toHaveBeenCalled();
    expect(mWrite).toHaveBeenCalledTimes(1);
    expect(result.agent).toBeUndefined();
  });

  it("does NOT retry on an infra error — only plan-level errors trigger a replan", async () => {
    armHappyPath();
    const infraRow: MetricResult = {
      call: { table: "orders", metric: "daily_sales" },
      status: "error",
      reason: "data service unreachable",
      label: "orders.daily_sales",
      errorKind: "infra",
    };
    mExec.mockResolvedValue([infraRow]);
    await runAskGraph("q");

    expect(mPlan).toHaveBeenCalledTimes(1); // no wasted retry against a doomed outage
    expect(mExec).toHaveBeenCalledTimes(1);
  });
});

describe("runAskGraph — retries and failure", () => {
  it("retries a transient answer failure on the ANSWER node only — the planner runs once", async () => {
    armHappyPath();
    mWrite
      .mockRejectedValueOnce(new Error("503 Service Unavailable"))
      .mockResolvedValueOnce({ result: draft(), usage: answerUsage("answer") });
    const result = await runAskGraph("q");
    expect(result.failed).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(mPlan).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("returns the failed fallback (never throws) on a non-transient failure", async () => {
    armHappyPath();
    mWrite.mockRejectedValue(new Error("400 Bad Request: invalid api key"));
    const result = await runAskGraph("q");
    expect(result.failed).toBe(true);
    expect(result.failureReason).toBe("request-failed");
    expect(mWrite).toHaveBeenCalledTimes(1);
  });

  it("fails the run when the Data Service context cannot be loaded", async () => {
    armHappyPath();
    mLoad.mockRejectedValue(new Error("Data Service /data/stores returned HTTP 404"));
    const result = await runAskGraph("q");
    expect(result.failed).toBe(true);
    expect(mPlan).not.toHaveBeenCalled();
  });
});

/**
 * fix/ask-request-deadline: TRANSIENT_RETRY's retryOn now also checks
 * request-deadline.ts's idleness budget (ASK_REQUEST_DEADLINE_MS, mocked here
 * via flags.deadlineMs — see the config.js mock above) before allowing a
 * node-level retry. request-deadline.test.ts covers the budget arithmetic in
 * isolation with an injected clock; these exercise the real wiring end to
 * end with small-but-real delays, the same style as the "retries a transient
 * answer failure" case above.
 */
describe("runAskGraph — request idleness deadline (fix/ask-request-deadline)", () => {
  const delay = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const delayReject = <T>(ms: number, err: Error) => new Promise<T>((_resolve, reject) => setTimeout(() => reject(err), ms));

  it("budget not exceeded: a quick transient failure still gets its node-level retry", async () => {
    flags.deadlineMs = 5000; // generous relative to the 20ms delay below
    armHappyPath();
    mWrite
      .mockImplementationOnce(() => delayReject(20, new Error("503 Service Unavailable")))
      .mockResolvedValueOnce({ result: draft(), usage: answerUsage("answer") });
    const result = await runAskGraph("q");
    expect(result.failed).toBeUndefined();
    expect(mWrite).toHaveBeenCalledTimes(2);
  }, 20_000);

  /**
   * fix/ask-waiting-nudge: the node-level retry itself is now a visible
   * stage, not just a server log line — the client would otherwise see
   * nothing at all between the failed attempt and the next one starting.
   * `tagModelsTried` mirrors what policy.ts's sendWithPolicy actually stamps
   * on the error once every chain model has been tried for an attempt, so
   * the emitted detail names them instead of reading "retrying" with no
   * explanation.
   */
  it("a node-level retry emits a 'retrying' stage naming the models the chain already tried", async () => {
    flags.deadlineMs = 5000; // generous relative to the 20ms delay below
    armHappyPath();
    const err = new Error("503 Service Unavailable");
    tagModelsTried(err, ["gemini-3.7-flash", "gemini-3.6-flash"]);
    mWrite
      .mockImplementationOnce(() => delayReject(20, err))
      .mockResolvedValueOnce({ result: draft(), usage: answerUsage("answer") });
    const stages: { stage: string; detail?: string }[] = [];
    const result = await runAskGraph("q", { onEvent: (stage, detail) => stages.push({ stage, detail }) });
    expect(result.failed).toBeUndefined();
    const retrying = stages.filter((s) => s.stage === "retrying");
    expect(retrying).toHaveLength(1);
    expect(retrying[0]!.detail).toBe("every model tried (gemini-3.7-flash, gemini-3.6-flash) is busy — retrying");
  }, 20_000);

  it("a node-level retry with no tagged chain still emits a generic 'retrying' stage", async () => {
    flags.deadlineMs = 5000;
    armHappyPath();
    mWrite
      .mockImplementationOnce(() => delayReject(20, new Error("503 Service Unavailable")))
      .mockResolvedValueOnce({ result: draft(), usage: answerUsage("answer") });
    const stages: { stage: string; detail?: string }[] = [];
    await runAskGraph("q", { onEvent: (stage, detail) => stages.push({ stage, detail }) });
    const retrying = stages.filter((s) => s.stage === "retrying");
    expect(retrying).toHaveLength(1);
    expect(retrying[0]!.detail).toBe("the model is busy — retrying");
  }, 20_000);

  it("budget exceeded: no 'retrying' stage fires — the refused retry never happens", async () => {
    flags.deadlineMs = 50; // tiny — the one failing attempt alone burns it
    armHappyPath();
    mWrite.mockImplementation(() => delayReject(150, new Error("503 Service Unavailable")));
    const stages: { stage: string; detail?: string }[] = [];
    await runAskGraph("q", { onEvent: (stage, detail) => stages.push({ stage, detail }) });
    expect(stages.some((s) => s.stage === "retrying")).toBe(false);
  }, 20_000);

  it("budget exceeded: no further retry fires — the run ends with the existing retryable upstream-unavailable shape", async () => {
    flags.deadlineMs = 50; // tiny — the one failing attempt alone burns it
    armHappyPath();
    mWrite.mockImplementation(() => delayReject(150, new Error("503 Service Unavailable")));
    const result = await runAskGraph("q");
    expect(result.failed).toBe(true);
    expect(result.failureReason).toBe("upstream-unavailable");
    expect(result.answer).toBe(UPSTREAM_UNAVAILABLE_MESSAGE);
    // The retry was REFUSED by the budget, not merely exhausted by
    // maxAttempts (that would be 3 calls, not 1).
    expect(mWrite).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("a slow-but-progressing run is not killed: an earlier node finishing resets the idle clock even past the raw request budget", async () => {
    flags.deadlineMs = 80; // shorter than the cumulative delays below
    armHappyPath();
    // loadContext alone already takes longer than the whole budget — but
    // nothing has failed yet, so there is no retry decision to refuse.
    mLoad.mockImplementationOnce(() => delay(60, { storeList: "STORES", dataSnapshot: "SNAPSHOT" }));
    // The answer node fails once, quickly relative to loadContext's own
    // completion (which just reset the idle clock), then succeeds.
    mWrite
      .mockImplementationOnce(() => delayReject(15, new Error("503 Service Unavailable")))
      .mockResolvedValueOnce({ result: draft(), usage: answerUsage("answer") });
    const t0 = Date.now();
    const result = await runAskGraph("q");
    // Total wall-clock time exceeds the budget, proving this isn't a flat
    // request-duration cap — only sustained IDLENESS would have stopped it.
    expect(Date.now() - t0).toBeGreaterThan(flags.deadlineMs);
    expect(result.failed).toBeUndefined();
    expect(result.answer).toBe("Sales were ₹17.3L.");
    expect(mWrite).toHaveBeenCalledTimes(2);
  }, 20_000);

  // The agent loop's "agent" node shares TRANSIENT_RETRY with every workflow
  // node (graph.ts .addNode("agent", agent, { retryPolicy: TRANSIENT_RETRY,
  // ... })) and each turn is its own node visit — agentTurn makes exactly one
  // generateContent call per turn (agent-engine.ts), so a transient failure
  // there throws straight out of the node uncaught, same as answer/plan.
  // These two prove the budget actually gates it, not just the workflow path.
  it("bites on the agent engine path too: budget exceeded refuses a further turn, same retryable shape", async () => {
    flags.deadlineMs = 50; // tiny — the one failing turn alone burns it
    armHappyPath();
    mAgent.mockImplementation(() => delayReject(150, new Error("503 Service Unavailable")));
    const result = await runAskGraph("q", { engine: "agent" });
    expect(result.failed).toBe(true);
    expect(result.failureReason).toBe("upstream-unavailable");
    // Refused by the budget, not exhausted by maxAttempts (3 calls).
    expect(mAgent).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("bites on the agent engine path too: a quick transient turn failure still gets retried within budget", async () => {
    flags.deadlineMs = 5000; // generous relative to the 20ms delay below
    armHappyPath();
    mAgent
      .mockImplementationOnce(() => delayReject(20, new Error("503 Service Unavailable")))
      .mockResolvedValueOnce({ kind: "finish", contents: [], plan: plan(), causal: false, stop: "finished", coverage: [], usage: answerUsage("agent") });
    const result = await runAskGraph("q", { engine: "agent" });
    expect(result.failed).toBeUndefined();
    expect(mAgent).toHaveBeenCalledTimes(2);
  }, 20_000);
});

describe("askQuestion", () => {
  it("runs the question through the graph engine", async () => {
    armHappyPath();
    const r = await askQuestion("q");
    expect(r.answer).toBe("Sales were ₹17.3L.");
    expect(mWrite).toHaveBeenCalledTimes(1);
  });
});

describe("checkpoint retention helpers", () => {
  it("decodes the run time from a UUIDv6 checkpoint id (real id from the first Neon run)", () => {
    expect(new Date(checkpointIdToMs("1f19ef52-bf09-6800-8006-a0f0fd1e8574")!).toISOString()).toBe("2026-08-23T13:18:46.656Z");
  });
  it("returns null for non-v6 ids", () => {
    expect(checkpointIdToMs("e558ab65-e576-41f5-b2f6-d103fdd2fab9")).toBeNull();
    expect(checkpointIdToMs("nope")).toBeNull();
  });
});

describe("checkpointed run: kill mid-way, resume without re-planning (Phase 3 gate)", () => {
  it("re-enters at the failed node with the plan + gathered data intact", async () => {
    armHappyPath();
    // First attempt dies in the answer node with a NON-transient error (no retry).
    mWrite.mockRejectedValueOnce(new Error("400 hard failure"));
    const graph = buildAskGraph().compile({ checkpointer: new MemorySaver() });
    const config = { configurable: { thread_id: "thread-1/run-1" } };

    await expect(graph.invoke({ question: "q", options: {} }, config)).rejects.toThrow("400 hard failure");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledTimes(1);

    // The checkpoint sits just before `answer`.
    const snap = await graph.getState(config);
    expect(snap.next).toEqual(["answer"]);
    expect(snap.values.plan).toBeDefined();
    expect(snap.values.gathered).toEqual([okResult()]);

    // Resume: null input = continue. Planner and executor are NOT re-run.
    mWrite.mockResolvedValueOnce({ result: draft("resumed"), usage: answerUsage("answer") });
    const out = await graph.invoke(null, config);
    expect(out.result?.answer).toBe("resumed");
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(2);
    expect(out.usage.map((u) => u.node)).toEqual(["plan", "answer"]);
  });

  it("resumes inside the plan-retry loop — loadContext and the first planQuestion/executeMetrics are not re-run", async () => {
    armHappyPath();
    const errorRow: MetricResult = {
      call: { table: "orders", metric: "daily_sales" },
      status: "error",
      reason: "boom",
      label: "orders.daily_sales",
      errorKind: "plan",
    };
    // First planQuestion succeeds; executeMetrics comes back with a plan-level
    // error, routing back to planQuestion — whose SECOND call (the retry)
    // dies hard, killing the run mid-loop.
    mPlan.mockResolvedValueOnce(plan()).mockRejectedValueOnce(new Error("400 hard failure"));
    mExec.mockResolvedValueOnce([errorRow]);
    const graph = buildAskGraph().compile({ checkpointer: new MemorySaver() });
    const config = { configurable: { thread_id: "thread-2/run-1" } };

    await expect(graph.invoke({ question: "q", options: {} }, config)).rejects.toThrow("400 hard failure");
    expect(mLoad).toHaveBeenCalledTimes(1);
    expect(mPlan).toHaveBeenCalledTimes(2); // first attempt + the retry that then died
    expect(mExec).toHaveBeenCalledTimes(1); // execute only ran once, before the retry's plan call failed

    const snap = await graph.getState(config);
    expect(snap.next).toEqual(["planQuestion"]);
    expect(snap.values.planAttempts).toBe(1);

    // Resume: null input = continue. loadContext and the first plan/execute are NOT re-run.
    mPlan.mockResolvedValueOnce(plan());
    mExec.mockResolvedValueOnce([okResult()]);
    const out = await graph.invoke(null, config);
    expect(out.result?.answer).toBeDefined();
    expect(mLoad).toHaveBeenCalledTimes(1);
    expect(mPlan).toHaveBeenCalledTimes(3);
    expect(mExec).toHaveBeenCalledTimes(2);
  });
});
