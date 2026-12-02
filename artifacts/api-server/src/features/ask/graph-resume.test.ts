/**
 * Retry resumes a FAILED run from its checkpoint (POST /api/ask/resume's
 * engine half): runAskGraph keeps the runId on failure, resumeStatus says
 * whether there is anything to resume, and resumeAskGraph re-enters at the
 * node that failed — planQuestion and executeMetricCalls are not called
 * again. ASK_CHECKPOINTER=postgres with the Postgres saver replaced by a
 * MemorySaver (the WriteBehindSaver in front of it is the real one), so no
 * database is touched. Every IO step is mocked as in graph.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return { ...real, loadContextStep: vi.fn(), buildContents: vi.fn(), writeAnswerStep: vi.fn(), reviewStep: vi.fn(), deepDiveStep: vi.fn() };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
vi.mock("./rca-graph.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./rca-graph.js")>();
  return { ...real, invokeRcaGraph: vi.fn() };
});
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return { ...real, ASK_DESIGN_REVIEW: false, ASK_AGENT_RECOVERY: false, ASK_GATE_V2: false };
});
// The durable saver: a MemorySaver standing in for PostgresSaver (same
// BaseCheckpointSaver contract), so the write-behind wrapper, its release and
// its read-through fallback are exercised for real.
vi.mock("@langchain/langgraph-checkpoint-postgres", async () => {
  const { MemorySaver } = await import("@langchain/langgraph");
  class PostgresSaver extends MemorySaver {
    constructor() {
      super();
    }
    async setup(): Promise<void> {}
  }
  return { PostgresSaver };
});
vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workspace/db")>()),
  pool: { query: vi.fn(async () => ({ rows: [] })) },
}));

import { runAskGraph, resumeAskGraph, resumeStatus, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";

const mLoad = vi.mocked(loadContextStep);
const mContents = vi.mocked(buildContents);
const mWrite = vi.mocked(writeAnswerStep);
const mReview = vi.mocked(reviewStep);
const mDeep = vi.mocked(deepDiveStep);
const mPlan = vi.mocked(planQuestion);
const mRca = vi.mocked(invokeRcaGraph);
const mExec = vi.mocked(executeMetricCalls);

const THREAD = "11111111-1111-4111-8111-111111111111";
const usage = (node: string) => ({ node, model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 });

const plan = (): PlannerResult => ({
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
  usage: usage("plan"),
});
const okResult: MetricResult = { call: { table: "orders", metric: "daily_sales" }, status: "ok", value: 1726960, label: "orders.daily_sales (last 7d)" };
const draft = (answer: string): AskResult => ({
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
  spec: { name: "Sales", shortDescription: "", grain: "network-day", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "stat_card", metrics: [] },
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

function arm() {
  mLoad.mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  mContents.mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  mPlan.mockResolvedValue(plan());
  mExec.mockResolvedValue([okResult]);
  mReview.mockReturnValue([]);
  mRca.mockResolvedValue({ investigation: null, usage: [] });
  mDeep.mockResolvedValue({ extra: [] });
}

/** Let the failed run's release (flush, then drop the in-memory copy) settle, as it has by the time a user presses Retry. */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  process.env.ASK_CHECKPOINTER = "postgres";
});
afterEach(() => {
  delete process.env.ASK_CHECKPOINTER;
  resetAskGraphForTests();
});

describe("a failed checkpointed run keeps its runId and resumes where it failed", () => {
  it("fails in answer → the failure carries the runId → resume re-enters at answer; the planner and executor are not called again", async () => {
    arm();
    // A NON-transient error, so the node's retry policy does not absorb it.
    mWrite.mockRejectedValueOnce(new Error("400 hard failure"));
    const failed = await runAskGraph("How did we trade?", { threadId: THREAD });
    expect(failed.failed).toBe(true);
    expect(failed.runId).toMatch(new RegExp(`^${THREAD}/[0-9a-f-]{36}$`));
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledTimes(1);
    await settle();

    expect(await resumeStatus(failed.runId!)).toEqual({ status: "resumable", question: "How did we trade?" });

    mWrite.mockResolvedValueOnce({ result: draft("Sales were ₹17.3L."), usage: usage("answer") });
    const stages: string[] = [];
    const out = await resumeAskGraph(failed.runId!, (s) => stages.push(s));
    expect(out.failed).toBeUndefined();
    expect(out.answer).toBe("Sales were ₹17.3L.");
    expect(out.runId).toBe(failed.runId);
    expect(mPlan).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(mLoad).toHaveBeenCalledTimes(1);
    expect(mWrite).toHaveBeenCalledTimes(2);
    // The answer node read the checkpointed plan and gathered data.
    expect(mWrite.mock.calls[1]![0].gathered).toEqual([okResult]);
    expect(stages).toContain("answering");
    expect(stages).not.toContain("planning");
    // round 6: the failed attempt's row metered the plan (its checkpoint usage); the resume meters only what ran after it
    expect(failed.usage?.calls.map((c) => c.node)).toEqual(["plan"]);
    expect(out.usage?.calls.map((c) => c.node)).toEqual(["answer"]);
    expect(out.timing?.stages).not.toHaveProperty("planQuestion");

    await settle();
    expect((await resumeStatus(failed.runId!)).status).toBe("finished");
  });

  it("a resumed run that fails AGAIN keeps its runId — the checkpoint is still there", async () => {
    arm();
    mWrite.mockRejectedValueOnce(new Error("400 hard failure")).mockRejectedValueOnce(new Error("400 hard failure again"));
    const failed = await runAskGraph("How did we trade?", { threadId: THREAD });
    await settle();
    const again = await resumeAskGraph(failed.runId!);
    expect(again.failed).toBe(true);
    expect(again.runId).toBe(failed.runId);
    expect(mPlan).toHaveBeenCalledTimes(1);
    await settle();
    expect((await resumeStatus(failed.runId!)).status).toBe("resumable");
  });

  it("a successful run is not resumable: its checkpoint holds the result", async () => {
    arm();
    mWrite.mockResolvedValue({ result: draft("ok"), usage: usage("answer") });
    const done = await runAskGraph("How did we trade?", { threadId: THREAD });
    expect(done.runId).toBeDefined();
    await settle();
    expect((await resumeStatus(done.runId!)).status).toBe("finished");
  });

  it("no checkpoint for the run → no-checkpoint, and no runId to retry with", async () => {
    expect(await resumeStatus(`${THREAD}/22222222-2222-4222-8222-222222222222`)).toEqual({ status: "no-checkpoint", question: null });
    const out = await resumeAskGraph(`${THREAD}/22222222-2222-4222-8222-222222222222`);
    expect(out).toMatchObject({ failed: true, failureReason: "no-checkpoint" });
    expect(out.runId).toBeUndefined();
    expect(mPlan).not.toHaveBeenCalled();
  });

  it("checkpointer off: a failed run carries no runId, and resume is unavailable", async () => {
    delete process.env.ASK_CHECKPOINTER;
    arm();
    mWrite.mockRejectedValueOnce(new Error("400 hard failure"));
    const failed = await runAskGraph("How did we trade?", { threadId: THREAD });
    expect(failed.failed).toBe(true);
    expect(failed.runId).toBeUndefined();
    expect(await resumeStatus(`${THREAD}/x`)).toEqual({ status: "no-checkpointer", question: null });
    expect(await resumeAskGraph(`${THREAD}/x`)).toMatchObject({ failed: true, failureReason: "resume-unavailable" });
  });

  it("a caller with no thread runs un-checkpointed: no runId on failure", async () => {
    arm();
    mWrite.mockRejectedValueOnce(new Error("400 hard failure"));
    const failed = await runAskGraph("How did we trade?");
    expect(failed.failed).toBe(true);
    expect(failed.runId).toBeUndefined();
  });
});
