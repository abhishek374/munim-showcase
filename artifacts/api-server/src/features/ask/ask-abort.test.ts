/**
 * The caller's abort for an Ask run (ask-abort.ts; WhatsApp cancel /
 * correction, 8-Oct-2026). Aborted mid-run, the graph stops at the next node
 * boundary (no later node runs), no new Gemini or Jev call is sent, the call
 * in flight is still metered, and the ledger row says "cancelled".
 * IO is mocked as in graph-resume.test.ts; the database is a fake.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const inserts = vi.hoisted(() => [] as { table: string; values: Record<string, unknown> }[]);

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
vi.mock("@workspace/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...real,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    db: {
      insert: (table: unknown) => ({
        values: async (values: unknown) => {
          inserts.push({ table: (table as { [k: symbol]: string })[Symbol.for("drizzle:Name")] ?? String(table), values: values as Record<string, unknown> });
        },
      }),
    },
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import { recordAskUsage } from "./llm-usage-ledger.js";
import { askAborted, withAskAbort } from "./ask-abort.js";
import { askJev } from "./jev-client.js";
import "./request-deadline.js"; // installs the policy's abort check
import { RequestAbortedError, sendWithPolicy } from "@workspace/integrations-gemini-ai/policy";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";

const THREAD = "22222222-2222-4222-8222-222222222222";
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

beforeEach(() => {
  vi.resetAllMocks();
  resetAskGraphForTests();
  inserts.length = 0;
  process.env.ASK_CHECKPOINTER = "postgres";
  vi.mocked(loadContextStep).mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  vi.mocked(buildContents).mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  vi.mocked(executeMetricCalls).mockResolvedValue([okResult]);
  vi.mocked(reviewStep).mockReturnValue([]);
  vi.mocked(invokeRcaGraph).mockResolvedValue({ investigation: null, usage: [] });
  vi.mocked(deepDiveStep).mockResolvedValue({ extra: [] });
});
afterEach(() => {
  delete process.env.ASK_CHECKPOINTER;
  resetAskGraphForTests();
});

describe("an aborted Ask run", () => {
  it("aborted while planning: the plan call finishes and is metered, no later node runs, the result is 'cancelled'", async () => {
    const ctrl = new AbortController();
    vi.mocked(planQuestion).mockImplementation(async () => {
      ctrl.abort(); // the user corrects / cancels while the planner's call is in flight
      return plan();
    });
    const result = await runAskGraph("sales last week", { threadId: THREAD, signal: ctrl.signal });
    expect(result.failed).toBe(true);
    expect(result.failureReason).toBe("cancelled");
    expect(executeMetricCalls).not.toHaveBeenCalled();
    expect(writeAnswerStep).not.toHaveBeenCalled();
    expect(result.usage?.calls?.map((c) => c.node)).toContain("plan");
  });

  it("already aborted: nothing runs", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await runAskGraph("sales last week", { signal: ctrl.signal });
    expect(result.failureReason).toBe("cancelled");
    expect(planQuestion).not.toHaveBeenCalled();
  });

  it("the ledger records the partial cost with status 'cancelled'", async () => {
    const ctrl = new AbortController();
    vi.mocked(planQuestion).mockImplementation(async () => {
      ctrl.abort();
      return plan();
    });
    const result = await runAskGraph("sales last week", { threadId: THREAD, signal: ctrl.signal });
    await recordAskUsage("sales last week", result, { askId: "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e", source: "whatsapp" });
    const run = inserts.find((i) => "status" in i.values)!.values;
    expect(run["status"]).toBe("cancelled");
    expect(run["calls"]).toBe(1);
    expect(Number(run["estimatedCostCents"])).toBeGreaterThan(0);
  });

  it("no new Gemini call is sent once aborted (a call outside an aborted run is untouched)", async () => {
    const send = vi.fn(async () => ({ text: "ok" }));
    const policy = { chain: [] };
    await expect(sendWithPolicy(send, { model: "m" } as never, policy)).resolves.toEqual({ text: "ok" });
    const ctrl = new AbortController();
    ctrl.abort();
    await withAskAbort(ctrl.signal, async () => {
      expect(askAborted()).toBe(true);
      await expect(sendWithPolicy(send, { model: "m" } as never, policy)).rejects.toBeInstanceOf(RequestAbortedError);
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("no new Jev call is sent once aborted", async () => {
    process.env.TYPESAFE_API_KEY = "test-key";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const ctrl = new AbortController();
      ctrl.abort();
      const reply = await withAskAbort(ctrl.signal, () => askJev({}, { q: { type: "noul", instructions: "x", criteria: { true: "a", false: "b" } } } as never, "issue-check"));
      expect(reply).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      delete process.env.TYPESAFE_API_KEY;
    }
  });
});
