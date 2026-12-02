/**
 * Small fixes from the 15-Sep API-level live test of the write tools:
 *   #5  the agent's REGISTERED PULSE REPORT TYPES index shows on pulse intent,
 *       not only on the words pulse / report / alert / schedule / subscribe
 *       ("a weekly review" never reached R4);
 *   #9  an answer whose spec.metrics the model left empty gets them named from
 *       the executed calls, so its card is not refused for "no valid
 *       dictionary metric refs".
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() }, caches: { create: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));

import { questionPreamble } from "./agent-engine.js";
import { fillSpecMetrics } from "./pipeline-steps.js";
import type { AskResult } from "./ask-service.js";

describe("#5 — the registry index on pulse intent", () => {
  const has = (question: string, destination: "none" | "pulse" | "board" = "none") => questionPreamble({ destination, question }).includes("REGISTERED PULSE REPORT TYPES");

  it("shows for a delivery or a review in words, and on a pulse destination", () => {
    expect(has("Give me a weekly review of the stores")).toBe(true);
    expect(has("Send me net sales by store every morning at 9")).toBe(true);
    expect(has("A daily scorecard for the network")).toBe(true);
    expect(has("Net sales by store", "pulse")).toBe(true);
    expect(has("Set up a pulse for stock")).toBe(true);
  });

  it("stays off for a plain data question", () => {
    expect(has("Net sales by store last week")).toBe(false);
    expect(has("Why did Whitefield drop?")).toBe(false);
  });
});

describe("#9 — spec.metrics named from the executed calls", () => {
  const answer = (metrics: AskResult["spec"]["metrics"]): AskResult =>
    ({ answer: "x", spec: { name: "Sales", shortDescription: "", grain: "store", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "table", metrics } }) as unknown as AskResult;
  const calls = [
    { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } },
    { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7, offsetDays: 7 } },
    { table: "v4_trading_day", rawSpec: { select: "x" } },
  ];

  it("an empty list is filled once per dictionary metric, with its display name; a rawSpec adds nothing", () => {
    const r = answer([]);
    fillSpecMetrics(r, calls as never);
    expect(r.spec.metrics).toEqual([{ table: "v4_trading_day", metricName: "net_sales", displayLabel: expect.stringMatching(/Net Sales/) }]);
  });

  it("a spec that names its metrics is left alone; no dictionary call leaves it empty", () => {
    const named = answer([{ table: "v4_trading_day", metricName: "bills", displayLabel: "Bills" }]);
    fillSpecMetrics(named, calls as never);
    expect(named.spec.metrics).toEqual([{ table: "v4_trading_day", metricName: "bills", displayLabel: "Bills" }]);
    const raw = answer([]);
    fillSpecMetrics(raw, [calls[2]] as never);
    expect(raw.spec.metrics).toEqual([]);
  });
});
