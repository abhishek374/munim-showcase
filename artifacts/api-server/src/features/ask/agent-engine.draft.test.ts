/**
 * draft_pulse inside the agent loop (agent-engine.ts): the declaration and
 * prompt step 7, runTool's branch (one executor call for the preview, the
 * verdict as the reply, the write tools' shared retry budget), and
 * planFromLedger making a draft turn a pulse turn with the registered report
 * as its match. The executor is mocked; draft-pulse.ts runs for real.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn() };
});
vi.mock("./rca-engine.js", () => ({ computeAnomalyCheck: vi.fn(), runRcaInvestigation: vi.fn() }));
vi.mock("./rca-graph.js", () => ({ invokeRcaGraph: vi.fn() }));
vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { executeMetricCalls, type MetricCall } from "./metric-tool.js";
import { AGENT_TOOLS, agentSystemPrompt, planFromLedger, runTool, type AgentTurnInput } from "./agent-engine.js";

const mExec = vi.mocked(executeMetricCalls);
const emit = vi.fn();
const netSales = { table: "v4_trading_day", metricName: "net_sales", displayLabel: "Net Sales (₹)" };

beforeEach(() => {
  vi.resetAllMocks();
  mExec.mockImplementation(async (calls: MetricCall[]) => calls.map((c) => ({ call: c, status: "ok" as const, value: 9112194, label: `${c.metric} (yesterday)` })));
});

describe("the declaration and the prompt", () => {
  it("draft_pulse is declared with the spec's grammar", () => {
    const decl = AGENT_TOOLS.find((t) => t.name === "draft_pulse")!;
    const schema = decl.parametersJsonSchema as { required: string[]; properties: Record<string, { enum?: string[] }> };
    expect(schema.required).toEqual(["name", "cadence", "vizType", "metrics"]);
    expect(schema.properties["cadence"]!.enum).toEqual(["daily", "weekly", "bi-weekly", "exception", "post-event"]);
    expect(schema.properties["vizType"]!.enum).toEqual(["table", "stat_card", "line", "bar"]);
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["registryId", "previewEvidence", "filters"]));
  });

  it("the static prompt says how a cadence ask ends", () => {
    expect(agentSystemPrompt({ storeList: "s1" })).toContain("ends with ONE draft_pulse call, then finish");
  });
});

describe("runTool draft_pulse", () => {
  it("a draft: one executor call for the preview, a draft proposal, a reply that says nothing was created", async () => {
    const out = await runTool("draft_pulse", { name: "Morning sales", cadence: "daily", vizType: "table", metrics: [netSales] }, { question: "Send me net sales every morning", ledger: [], emit });
    expect(out.ok).toBe(true);
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(out.proposal).toMatchObject({ kind: "pulseDraft", tool: "draft_pulse", action: "create_draft", attachable: true, final: false });
    expect(out.response).toMatchObject({ attachable: true, note: expect.stringContaining("never create or schedule") });
  });

  it("shares the write tools' retry budget: final on the second failure, refused after two", async () => {
    const bad = { name: "x", cadence: "hourly", vizType: "table", metrics: [netSales] };
    const second = await runTool("draft_pulse", bad, { question: "q", ledger: [], emit, proposalFailures: 1 });
    expect(second.proposal).toMatchObject({ attachable: false, final: true });
    const third = await runTool("draft_pulse", bad, { question: "q", ledger: [], emit, proposalFailures: 2 });
    expect(third.proposal).toBeUndefined();
  });
});

describe("planFromLedger with a pulse draft", () => {
  it("a draft turn is a pulse turn, and a registered report is the match (explicit before finish)", async () => {
    const { proposal } = await runTool("draft_pulse", { registryId: "R1", name: "x", cadence: "daily", vizType: "table", metrics: [] }, { question: "Send me the morning brief", ledger: [], emit });
    const input = { question: "Send me the morning brief", options: {}, ledger: [], investigation: undefined, contract: undefined, proposal } as unknown as AgentTurnInput;
    const { plan } = planFromLedger(input, { intent: "question", coverage: [] }, "finished");
    expect(plan.intent).toBe("pulse");
    expect(plan.matchedRegistryId).toBe("R1");
    expect(plan.proposal).toBe(proposal);
  });
});
