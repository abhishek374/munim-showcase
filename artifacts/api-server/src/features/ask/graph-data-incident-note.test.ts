/**
 * ASK_DATA_INCIDENT_NOTE through the whole graph (every IO step mocked): off,
 * the answer is byte-identical and the register is never fetched; on, a
 * "Data note:" line is added only when an incident overlaps the executed
 * window and table, and an answer it does not touch is byte-identical too.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const flags = vi.hoisted(() => ({ note: false }));

vi.mock("./pipeline-steps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pipeline-steps.js")>();
  return { ...real, loadContextStep: vi.fn(), buildContents: vi.fn(), writeAnswerStep: vi.fn(), reviewStep: vi.fn(), deepDiveStep: vi.fn() };
});
vi.mock("./planner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./planner.js")>();
  return { ...real, planQuestion: vi.fn() };
});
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
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    ASK_DESIGN_REVIEW: false,
    ASK_GATE_V2: false,
    get ASK_DATA_INCIDENT_NOTE() {
      return flags.note;
    },
  };
});

import { runAskGraph, resetAskGraphForTests } from "./graph.js";
import type { AskResult } from "./ask-service.js";
import { loadContextStep, buildContents, writeAnswerStep, reviewStep, deepDiveStep } from "./pipeline-steps.js";
import { planQuestion, type PlannerResult } from "./planner.js";
import { executeMetricCalls, type MetricResult } from "./metric-tool.js";
import { clearIncidentCache } from "./data-incident-note.js";

const call = { table: "fact_web_event", metric: "sessions", dateRange: { lastNDays: 7 } };
const plan = (): PlannerResult => ({
  contract: [],
  intent: "question",
  tables: ["fact_web_event"],
  metrics: [{ table: "fact_web_event", metricName: "sessions" }],
  metricCalls: [call],
  invalidRefs: [],
  closestMetrics: [],
  subQuestions: [],
  matchedRegistryId: null,
  matchReason: "",
  usage: { node: "plan", model: "m", promptTokens: 100, outputTokens: 10, thoughtTokens: 0, cachedTokens: 0, totalTokens: 110 },
});
const result = (start: string, end: string): MetricResult =>
  ({ call, status: "ok", value: 38000, label: "sessions", window: { start, end } }) as MetricResult;
const draft = (): AskResult =>
  ({
    answer: "Your store had 38,000 sessions over the last 7 days.",
    confidence: "high",
    sourceFunction: "sessions",
    grain: "network-day",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    working: { metricName: "sessions", dateRange: "last 7 days", filters: "none", joinPath: "n/a" },
    spec: { name: "Sessions", shortDescription: "", grain: "network-day", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "stat_card", metrics: [] },
    intent: "question",
    matchedRegistryId: null,
    matchedReportType: null,
    matchedReportName: null,
    multiEntity: false,
    entityDimension: null,
    entityCount: 0,
    subQuestions: [],
    followUps: [],
  }) as AskResult;

const INCIDENT = {
  id: "sessions_hourly:partial:sessions:2026-09-30",
  table: "sessions_hourly",
  metric: "sessions",
  kind: "partial",
  date_from: "2026-09-30",
  date_to: "2026-10-01",
  status: "suspected",
  cause: null,
  resolved_at: null,
  munim_tables: ["fact_web_event", "native_session_funnel_hourly"],
  magnitude: { observed: 6, expected: 24, pct: -75, missing_units: 18, unit: "hours", day: "2026-09-30" },
};
const fetchMock = vi.fn(async (url: string | URL | Request) => {
  if (String(url).endsWith("/data/incidents")) return new Response(JSON.stringify({ brandId: "demo", incidents: [INCIDENT] }), { status: 200 });
  return new Response("{}", { status: 404 });
});

async function ask(start: string, end: string): Promise<string> {
  vi.mocked(loadContextStep).mockResolvedValue({ storeList: "STORES", dataSnapshot: "SNAPSHOT" });
  vi.mocked(buildContents).mockResolvedValue([{ role: "user", parts: [{ text: "q" }] }]);
  vi.mocked(planQuestion).mockResolvedValue(plan());
  vi.mocked(executeMetricCalls).mockResolvedValue([result(start, end)]);
  vi.mocked(writeAnswerStep).mockResolvedValue({ result: draft(), usage: { node: "answer", model: "m", promptTokens: 1000, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1100 } });
  vi.mocked(reviewStep).mockReturnValue([]);
  vi.mocked(deepDiveStep).mockResolvedValue({ extra: [] });
  resetAskGraphForTests();
  const r = await runAskGraph("How many sessions did we have last week?", {});
  expect(r.failed).toBeUndefined();
  return r.answer;
}

beforeEach(() => {
  vi.resetAllMocks();
  clearIncidentCache();
  flags.note = false;
  vi.stubGlobal("fetch", fetchMock);
  delete process.env.ASK_CHECKPOINTER;
});
afterEach(() => vi.unstubAllGlobals());

describe("ASK_DATA_INCIDENT_NOTE through the graph", () => {
  it("off: the answer is byte-identical and the register is never read", async () => {
    const off = await ask("2026-09-25", "2026-10-01");
    expect(off).not.toContain("Data note:");
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/data/incidents"))).toHaveLength(0);
    flags.note = true;
    const onNoOverlap = await ask("2026-09-18", "2026-09-24");
    flags.note = false;
    expect(onNoOverlap).toBe(await ask("2026-09-18", "2026-09-24"));
  });

  it("on: an overlapping window and table get exactly one code-built Data note line", async () => {
    const off = await ask("2026-09-25", "2026-10-01");
    flags.note = true;
    const on = await ask("2026-09-25", "2026-10-01");
    expect(on).toBe(`${off}\n\nData note: Sessions for 30 Sep–1 Oct are incomplete — 6 of 24 hours were read on 30 Sep (suspected, not yet confirmed).`);
  });
});
