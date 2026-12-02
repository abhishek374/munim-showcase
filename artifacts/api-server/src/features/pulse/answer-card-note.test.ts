/**
 * Contract: the note under a refreshed answer card cannot be starved of
 * output, and when the reply is unusable the log says why.
 *
 * The call used to send `maxOutputTokens: 512` and no thinking setting. The
 * cap counts thought tokens (lib/gemini-reply.ts), so the budget could go on
 * thinking; the reply then failed JSON.parse, the log read "Gemini call
 * failed", and the deterministic note shipped — a silent fallback. Gemini, the
 * metric executor and the store list are mocked — no model call, no data
 * service, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<Record<string, unknown> | Error>,
  requests: [] as Array<{ config: Record<string, unknown> }>,
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const executeMetricCalls = vi.hoisted(() => vi.fn());

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: {
      generateContent: vi.fn(async (req: { config: Record<string, unknown> }) => {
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
vi.mock("../ask/metric-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ask/metric-tool.js")>();
  return { ...actual, executeMetricCalls: (...a: unknown[]) => executeMetricCalls(...a) };
});
// Stubbed whole: the real module reaches the materialization cache, which
// imports the database client. Only the card total goes through these.
vi.mock("./report-builder.js", () => ({
  formatCurrency: (n: number) => `₹${n}`,
  formatNumber: (n: number) => String(n),
  getAllStorePulsesData: async () => [
    { storeId: "s2", storeName: "Koramangala" },
    { storeId: "s3", storeName: "Indiranagar" },
    { storeId: "s5", storeName: "HSR Layout" },
  ],
}));

const { resolveAnswerTable } = await import("./answer-card.js");
const { fallbackAnswerNote } = await import("./answer-table-join.js");

const SPEC = {
  kind: "answer",
  question: "Show me a table of sales by store for the last 7 days",
  answer: {
    answer: "Koramangala led store sales at ₹1.05Cr.",
    tableData: [{ Store: "Koramangala", "Net Sales": "₹1.05Cr" }],
    entityDimension: "store_id",
    spec: { name: "Store Sales 7D", shortDescription: "7-day net sales by store" },
    lastMetricCalls: [{ table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"], dateRange: { lastNDays: 7 } }],
  },
  entityRow: null,
};

const NOTE = "Koramangala leads at ₹1.05Cr; HSR Layout trails at ₹56.7L.";

/** What a starved call returns: the tail of the model's thinking, cut at the cap. */
const STARVED = {
  text: ' the leader*: Koramangala (₹1.05Cr).\n    *   *Max ~220 chars*: checked.{\n  "note":',
  candidates: [{ finishReason: "MAX_TOKENS" }],
  usageMetadata: { thoughtsTokenCount: 498, candidatesTokenCount: 14 },
};

const narrative = async () => (await resolveAnswerTable(SPEC, "fallback title"))!;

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
  executeMetricCalls.mockReset();
  executeMetricCalls.mockResolvedValue([
    {
      status: "ok",
      call: { table: "v4_trading_day", metric: "net_sales", dimension: ["store_id"] },
      series: [
        { store_id: "s2", net_sales: 10_500_000 },
        { store_id: "s3", net_sales: 8_270_000 },
        { store_id: "s5", net_sales: 5_670_000 },
      ],
      label: "v4_trading_day.net_sales by store_id (last 7d)",
    },
  ]);
});

describe("narrateAnswerNote — the request", () => {
  it("sends a response schema, low thinking and an output budget the note cannot reach", async () => {
    gemini.replies.push({ text: JSON.stringify({ note: NOTE }) });
    await narrative();
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.config).toEqual({
      responseMimeType: "application/json",
      responseSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
  });

  it("a valid reply is the card's narrative", async () => {
    gemini.replies.push({ text: JSON.stringify({ note: NOTE }), candidates: [{ finishReason: "STOP" }] });
    const resolved = await narrative();
    expect(resolved.source).toBe("fresh");
    expect(resolved.narrative).toBe(NOTE);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("narrateAnswerNote — a reply that is not a note", () => {
  it("a starved reply ships the deterministic note and the log names the finish reason and thought tokens", async () => {
    gemini.replies.push(STARVED);
    const resolved = await narrative();
    expect(resolved.narrative).toBe(fallbackAnswerNote(resolved.table!, resolved.narrative!.match(/As of (.+)\.$/)![1]!));
    expect(resolved.narrative).toMatch(/^Koramangala leads .* at ₹1\.05Cr across 3 /);
    const { fields, message } = warned();
    expect(fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: 498, outputTokens: 14 });
    expect(message).toBe("narrateAnswerNote: the reply was not a JSON note — using deterministic fallback");
  });

  it.each([
    ["an empty reply", { text: "", candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 2040 } }],
    ["no text at all", { candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 2048 } }],
    ["truncated JSON", { text: '{"note":"Koramangala leads at', candidates: [{ finishReason: "MAX_TOKENS" }], usageMetadata: { thoughtsTokenCount: 1990 } }],
  ])("%s is logged the same way", async (_name, reply) => {
    gemini.replies.push(reply);
    const resolved = await narrative();
    expect(resolved.narrative).toMatch(/^Koramangala leads /);
    expect(warned().fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount });
  });

  it("is never retried — one call per refresh", async () => {
    gemini.replies.push(STARVED, { text: JSON.stringify({ note: NOTE }) });
    await narrative();
    expect(gemini.requests).toHaveLength(1);
  });
});

describe("narrateAnswerNote — a call that fails", () => {
  it("ships the deterministic note and is logged as a failed call, with no finish reason", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    const resolved = await narrative();
    expect(resolved.narrative).toMatch(/^Koramangala leads /);
    const { fields, message } = warned();
    expect(message).toBe("narrateAnswerNote: Gemini call failed — using deterministic fallback");
    expect(fields).not.toHaveProperty("finishReason");
    expect(String((fields["err"] as Error).message)).toBe("503 UNAVAILABLE");
  });
});
