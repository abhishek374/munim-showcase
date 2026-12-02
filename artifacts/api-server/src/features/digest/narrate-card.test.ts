/**
 * Contract: a digest card's narration cannot be starved of output, and when
 * the reply is unusable the log says why.
 *
 * narrateCard sent `maxOutputTokens: 2048` and no thinking setting; the cap
 * counts thought tokens (lib/gemini-reply.ts), so a reply cut at the cap
 * failed JSON.parse, the log read "Gemini call failed", and the deterministic
 * narration shipped with nothing to say truncation was the cause. Reached here
 * through buildDailyCloseCard. Gemini and every data source are mocked — no
 * model call, no data service, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<Record<string, unknown> | Error>,
  requests: [] as Array<{ config: Record<string, unknown>; contents: { parts: { text: string }[] }[] }>,
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: {
      generateContent: vi.fn(async (req: (typeof gemini.requests)[number]) => {
        gemini.requests.push(req);
        const next = gemini.replies.shift();
        if (!next) throw new Error("test: no reply queued");
        if (next instanceof Error) throw next;
        return next;
      }),
    },
  },
}));
vi.mock("../../lib/logger.js", () => ({ logger: log }));
vi.mock("../materializations/index.js", () => ({ readDataServiceJson: async () => null }));
vi.mock("../pulse/report-meta.js", () => ({ registryIdForReportType: () => null }));
vi.mock("../analytics/data/targets.js", () => ({ getNetworkRevenueTarget: () => 0 }));

const store = (storeName: string, salesYesterday: number, salesVs4wkAvgPct: number) => ({
  storeName,
  salesYesterday,
  salesVs4wkAvgPct,
});

vi.mock("../pulse/report-builder.js", () => ({
  formatCurrency: (n: number) => `₹${(n / 100_000).toFixed(1)}L`,
  getNetworkSummaryData: async () => ({
    totalSalesYesterday: 9_110_000,
    salesVs4wkAvgPct: -4.2,
    baselineWeekday: "Saturday",
    dayOfMonth: 8,
    daysInMonth: 31,
    mtdActual: 70_000_000,
  }),
  getAllStorePulsesData: async () => [
    store("Koramangala", 1_050_000, 3.1),
    store("Indiranagar", 827_000, -12.4),
    store("HSR Layout", 567_000, -8.0),
    store("Jayanagar", 910_000, 6.5),
  ],
  getAllStoreProfitPulsesData: async () => null,
  getInventoryData: async () => null,
  getCampaignData: async () => null,
  getWeeklyData: async () => null,
  getCategorySalesData: async () => null,
  getDropPerformanceData: async () => null,
}));

const { buildDailyCloseCard } = await import("./digest-service.js");

const FINDING = "Network sales closed at ₹91.1L, -4.2% vs the usual Saturday";

const GOOD = {
  title: "Network sales closed 4.2% under a usual Saturday.",
  why: "Indiranagar and HSR Layout fell the most; Jayanagar and Koramangala were up.",
  driverSummary: "Two stores carry the gap",
};

/** What a starved call returns: the tail of the model's thinking, cut at the cap. */
const STARVED = {
  text: ' grounded ONLY in the driver rows*: Indiranagar -12.4%, HSR Layout -8.0%.\n{\n  "title": "Network',
  candidates: [{ finishReason: "MAX_TOKENS" }],
  usageMetadata: { thoughtsTokenCount: 2011, candidatesTokenCount: 37 },
};

const card = async () => (await buildDailyCloseCard())!;

/** The one warn line, as { fields, message }. */
const warned = () => {
  expect(log.warn).toHaveBeenCalledTimes(1);
  const [fields, message] = log.warn.mock.calls[0] as [Record<string, unknown>, string];
  return { fields, message };
};

beforeEach(() => {
  gemini.replies.length = 0;
  gemini.requests.length = 0;
  log.warn.mockClear();
});

describe("narrateCard — the request", () => {
  it("sends a response schema, low thinking and an output budget the narration cannot reach", async () => {
    gemini.replies.push({ text: JSON.stringify(GOOD) });
    await card();
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.config).toEqual({
      responseMimeType: "application/json",
      responseSchema: {
        type: "object",
        properties: { title: { type: "string" }, why: { type: "string" }, driverSummary: { type: "string" } },
        required: ["title", "why", "driverSummary"],
      },
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
    expect(gemini.requests[0]!.contents[0]!.parts[0]!.text).toContain(`COMPUTED FINDING: ${FINDING}`);
  });

  it("a valid reply narrates the card; the numbers stay the computed ones", async () => {
    gemini.replies.push({ text: JSON.stringify(GOOD), candidates: [{ finishReason: "STOP" }] });
    const draft = await card();
    expect(draft.title).toBe(GOOD.title);
    expect(draft.why).toBe(GOOD.why);
    expect(draft.driverSummary).toBe(GOOD.driverSummary);
    expect(draft.value).toBe("₹91.1L");
    expect(draft.deltaPrior).toBe("-4.2% d/d");
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("narrateCard — a reply that is not narration", () => {
  it("a starved reply ships the deterministic narration and the log names the finish reason and thought tokens", async () => {
    gemini.replies.push(STARVED);
    const draft = await card();
    expect(draft.title).toBe(FINDING);
    expect(draft.why).toBeNull();
    expect(draft.driverSummary).toBe("Indiranagar moved the most");
    expect(draft.value).toBe("₹91.1L");
    const { fields, message } = warned();
    expect(fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: 2011, outputTokens: 37 });
    expect(message).toBe("narrateCard: the reply was not JSON narration — using deterministic fallback");
  });

  it.each([
    ["an empty reply", { text: "", candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 4090 } }],
    ["no text at all", { candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 4096 } }],
    ["truncated JSON", { text: '{"title":"Network sales closed', candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 4001 } }],
  ])("%s is logged the same way", async (_name, reply) => {
    gemini.replies.push(reply);
    const draft = await card();
    expect(draft.title).toBe(FINDING);
    expect(warned().fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount });
  });

  it("is never retried — one call per card", async () => {
    gemini.replies.push(STARVED, { text: JSON.stringify(GOOD) });
    await card();
    expect(gemini.requests).toHaveLength(1);
  });
});

describe("narrateCard — a call that fails", () => {
  it("ships the deterministic narration and is logged as a failed call, with no finish reason", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    const draft = await card();
    expect(draft.title).toBe(FINDING);
    const { fields, message } = warned();
    expect(message).toBe("narrateCard: Gemini call failed — using deterministic fallback");
    expect(fields).not.toHaveProperty("finishReason");
  });
});
