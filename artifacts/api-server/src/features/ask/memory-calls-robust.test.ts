/**
 * Contract: the four small calls beside the Ask pipeline — persona extraction,
 * the rolling conversation summary, "summarize & continue" and /skillify —
 * cannot be starved of output, never store a reply that was cut short, and say
 * why when a reply is unusable.
 *
 * Each sent a small `maxOutputTokens` and no thinking setting. The cap counts
 * thought tokens (lib/gemini-reply.ts): a starved JSON call fails its parse
 * and is dropped without a reason; a starved PROSE call has no parse to fail,
 * and what comes back as text — the tail of the model's thinking — would be
 * stored as the summary. Gemini is mocked and nothing here reads a store — no
 * model call, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<Record<string, unknown> | Error>,
  requests: [] as Array<{ config: Record<string, unknown> }>,
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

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

const { extractPersonaUpdate } = await import("./persona-memory.js");
const { emptyPersona } = await import("./persona-memory-core.js");
const { rollConversationMemory, summarizeOlderMessages, HISTORY_WINDOW, SUMMARY_BATCH_SIZE } = await import(
  "./conversation-memory.js"
);
const { summarizeTurns } = await import("./summarize.js");
const { skillFromTurns } = await import("./skillify.js");

const LOW = { thinkingLevel: "LOW" };
const stop = (text: string) => ({ text, candidates: [{ finishReason: "STOP" }] });
/** A reply cut at the cap: `text` is whatever had been written by then. */
const starved = (text: string | undefined, thoughtsTokenCount: number) => ({
  ...(text === undefined ? {} : { text }),
  candidates: [{ finishReason: "MAX_TOKENS" }],
  usageMetadata: { thoughtsTokenCount, candidatesTokenCount: 20 },
});

/** Thinking that leaked into the reply — plausible prose, which is the danger. */
const LEAKED = " *4-6 sentences*: the user asked about HSR Layout revenue, then dead stock. Checking the figures named";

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

// ── persona-memory ────────────────────────────────────────────────────────────

describe("extractPersonaUpdate", () => {
  const PROFILE = {
    role: "HSR Layout store manager",
    focusStores: ["HSR Layout"],
    focusTopics: ["revenue vs target"],
    preferences: ["compares to same day last week"],
    notes: [],
    intent: "was checking HSR's weekend revenue against target",
  };
  const extract = () => extractPersonaUpdate(emptyPersona(), "User: how is HSR doing\nMunim: …");

  it("sends a response schema, low thinking and an output budget the profile cannot reach", async () => {
    gemini.replies.push(stop(JSON.stringify(PROFILE)));
    await extract();
    const config = gemini.requests[0]!.config;
    expect(config["responseMimeType"]).toBe("application/json");
    expect(config["thinkingConfig"]).toEqual(LOW);
    expect(config["maxOutputTokens"]).toBe(4096);
    const schema = config["responseSchema"] as { required: string[]; properties: Record<string, { type: string; nullable?: boolean }> };
    expect(schema.required).toEqual(["role", "focusStores", "focusTopics", "preferences", "notes", "intent"]);
    expect(schema.properties["role"]).toEqual({ type: "string", nullable: true });
    expect(schema.properties["focusStores"]).toEqual({ type: "array", items: { type: "string" } });
  });

  it("a valid reply is the update, null role included", async () => {
    gemini.replies.push(stop(JSON.stringify(PROFILE)), stop(JSON.stringify({ ...PROFILE, role: null })));
    expect(await extract()).toEqual(PROFILE);
    expect((await extract())!.role).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a starved reply", starved(' *Durable facts only*: one question is not a focus store.{\n  "role":', 1003), "persona-memory: the reply was not JSON — memory left as it was"],
    ["truncated JSON", starved('{"role":"HSR Layout store manager","focusStores":["HSR', 960), "persona-memory: the reply was not JSON — memory left as it was"],
    ["an empty reply", starved("", 1024), "persona-memory: the reply was not a profile — memory left as it was"],
    ["no text at all", starved(undefined, 1024), "persona-memory: the reply was not a profile — memory left as it was"],
  ])("%s writes nothing and the log names the finish reason and thought tokens", async (_name, reply, expected) => {
    gemini.replies.push(reply);
    expect(await extract()).toBeNull();
    const { fields, message } = warned();
    expect(fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount });
    expect(message).toBe(expected);
  });

  it("JSON that is not an object is not a profile", async () => {
    gemini.replies.push(stop('["HSR Layout"]'));
    expect(await extract()).toBeNull();
    expect(warned().fields).toMatchObject({ finishReason: "STOP" });
  });

  it("a call that throws is logged as a failed call, with no finish reason", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    expect(await extract()).toBeNull();
    const { fields, message } = warned();
    expect(message).toBe("persona-memory: extraction call failed");
    expect(fields).not.toHaveProperty("finishReason");
  });
});

// ── conversation-memory ───────────────────────────────────────────────────────

describe("summarizeOlderMessages", () => {
  const OLD = "The user asked about HSR Layout revenue.";
  const NEW = "The user asked about HSR Layout revenue, then which SKUs are dead stock at Indiranagar.";
  const turns = [
    { role: "user" as const, text: "which SKUs are dead stock at Indiranagar" },
    { role: "munim" as const, text: "Twelve SKUs have not sold in 90 days." },
  ];

  it("sends low thinking and an output budget the summary cannot reach", async () => {
    gemini.replies.push(stop(NEW));
    expect(await summarizeOlderMessages(OLD, turns)).toBe(NEW);
    expect(gemini.requests[0]!.config).toEqual({ maxOutputTokens: 8192, thinkingConfig: LOW });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("a reply cut short is NOT the summary — the old one is kept and the log says why", async () => {
    gemini.replies.push(starved(LEAKED, 8100));
    expect(await summarizeOlderMessages(OLD, turns)).toBe(OLD);
    const { fields, message } = warned();
    expect(fields).toMatchObject({ finishReason: "MAX_TOKENS", thoughtsTokenCount: 8100, maxOutputTokens: 8192, chars: LEAKED.trim().length });
    expect(message).toBe("conversation-memory: the summary reply was empty or cut short — keeping prior summary");
  });

  it.each([
    ["an empty reply", starved("", 4096)],
    ["no text at all", starved(undefined, 4096)],
    ["an empty reply that finished", stop("   ")],
  ])("%s keeps the old summary and is logged", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await summarizeOlderMessages(OLD, turns)).toBe(OLD);
    expect(warned().fields).toHaveProperty("finishReason");
  });

  it("with no summary yet, a reply cut short leaves it empty", async () => {
    gemini.replies.push(starved(LEAKED, 3980));
    expect(await summarizeOlderMessages(null, turns)).toBe("");
  });

  it("makes no call when there is nothing to fold", async () => {
    expect(await summarizeOlderMessages(OLD, [])).toBe(OLD);
    expect(gemini.requests).toHaveLength(0);
  });
});

describe("rollConversationMemory — a fold whose reply was cut short", () => {
  const prior = Array.from({ length: HISTORY_WINDOW + SUMMARY_BATCH_SIZE }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "munim",
    text: `m${i}`,
  }));

  it("stores nothing, keeps the count, and sends the whole batch verbatim", async () => {
    gemini.replies.push(starved(LEAKED, 3980));
    const persist = vi.fn(async () => undefined);
    const result = await rollConversationMemory({
      thread: { id: "t1", summary: "The user asked about HSR Layout revenue.", summarizedMessageCount: 0 },
      prior,
      persist,
    });
    expect(gemini.requests).toHaveLength(1);
    expect(persist).not.toHaveBeenCalled();
    expect(result.summary).toBe("The user asked about HSR Layout revenue.");
    expect(result.verbatim.map((m) => m.text)).toEqual(prior.map((m) => m.text));
  });

  it("a finished reply folds the batch", async () => {
    gemini.replies.push(stop("The user asked about HSR Layout revenue and then walked the stores one by one."));
    const persist = vi.fn(async () => undefined);
    const result = await rollConversationMemory({
      thread: { id: "t1", summary: "The user asked about HSR Layout revenue.", summarizedMessageCount: 0 },
      prior,
      persist,
    });
    expect(persist).toHaveBeenCalledWith("t1", result.summary, SUMMARY_BATCH_SIZE);
    expect(result.verbatim).toHaveLength(HISTORY_WINDOW);
  });
});

// ── summarize & continue ──────────────────────────────────────────────────────

describe("summarizeTurns", () => {
  const turns = [
    { role: "user", text: "make the funnel tile weekly" },
    { role: "munim", text: "Done — the funnel tile is weekly now." },
  ];
  const SUMMARY = "- The user wanted the funnel tile weekly.\n- Applied: the tile now shows weeks.";

  it("sends low thinking and an output budget the summary cannot reach", async () => {
    gemini.replies.push(stop(SUMMARY));
    expect(await summarizeTurns(turns)).toBe(SUMMARY);
    expect(gemini.requests[0]!.config).toEqual({ maxOutputTokens: 8192, thinkingConfig: LOW });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["leaked thinking, cut at the cap", starved(LEAKED, 4010)],
    ["an empty reply", starved("", 4096)],
    ["no text at all", starved(undefined, 4096)],
  ])("%s is no summary, and the log names the finish reason and thought tokens", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await summarizeTurns(turns)).toBeNull();
    const { fields, message } = warned();
    expect(fields).toMatchObject({
      finishReason: "MAX_TOKENS",
      thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount,
      maxOutputTokens: 8192,
    });
    expect(message).toBe("summarize: the reply was empty or cut short — no summary");
  });

  it("a call that throws is no summary", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    expect(await summarizeTurns(turns)).toBeNull();
    expect(warned().message).toBe("summarize: compression call failed");
  });

  it("makes no call for an empty conversation", async () => {
    expect(await summarizeTurns([{ role: "user", text: "  " }])).toBeNull();
    expect(gemini.requests).toHaveLength(0);
  });
});

// ── /skillify ─────────────────────────────────────────────────────────────────

describe("skillFromTurns", () => {
  const turns = [
    { role: "user", text: "make the funnel tile weekly" },
    { role: "munim", text: "Here is the weekly funnel." },
    { role: "user", text: "now add a baseline comparison" },
  ];
  const DRAFT = { name: "Weekly funnel with baseline", prompt: "Show the funnel weekly against its baseline." };

  it("sends a response schema, low thinking and an output budget the draft cannot reach", async () => {
    gemini.replies.push(stop(JSON.stringify(DRAFT)));
    expect(await skillFromTurns(turns)).toEqual(DRAFT);
    expect(gemini.requests[0]!.config).toEqual({
      responseMimeType: "application/json",
      responseSchema: {
        type: "object",
        properties: { name: { type: "string" }, prompt: { type: "string" } },
        required: ["name", "prompt"],
      },
      maxOutputTokens: 4096,
      thinkingConfig: LOW,
    });
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("the user's own name wins over the model's", async () => {
    gemini.replies.push(stop(JSON.stringify(DRAFT)));
    expect(await skillFromTurns(turns, "test")).toEqual({ ...DRAFT, name: "test" });
  });

  it.each([
    ["a starved reply", starved(' *3-6 words, imperative*: "Weekly funnel…"{\n  "name":', 4002)],
    ["truncated JSON", starved('{"name":"Weekly funnel with baseline","prompt":"Show the', 3900)],
    ["an empty reply", starved("", 4096)],
  ])("%s is no skill, and the log names the finish reason and thought tokens", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await skillFromTurns(turns, "test")).toBeNull();
    const { fields, message } = warned();
    expect(fields).toMatchObject({
      finishReason: "MAX_TOKENS",
      thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount,
      maxOutputTokens: 4096,
    });
    expect(message).toBe("skillify: the reply was not a skill draft");
  });

  it("makes no call when the user asked nothing", async () => {
    expect(await skillFromTurns([{ role: "munim", text: "Hello" }])).toBeNull();
    expect(gemini.requests).toHaveLength(0);
  });
});
