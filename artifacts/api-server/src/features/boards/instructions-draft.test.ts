/**
 * Contract: the board-instructions draft cannot be starved of output, and a
 * reply that was cut short is never offered as the board's standing rules.
 *
 * The call sent `maxOutputTokens: 1024` and no thinking setting. The cap
 * counts thought tokens (lib/gemini-reply.ts), and this is a prose call: there
 * is no parse to fail, so the tail of the model's thinking — ten characters or
 * more of it — would have passed parseInstructionsDraft and reached the owner
 * as a draft. Gemini is mocked — no model call, no database.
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

const { draftBoardInstructions } = await import("./instructions-draft.js");

const BOARD = {
  title: "Sales Deep Dive",
  description: "Store and category sales against target",
  grain: "daily",
  cards: [{ title: "Net sales by store", question: "net sales by store for the last 7 days" }],
};

const DRAFT = "— Default to the last 7 days unless a window is named.\n— Rank stores by net sales, highest first.";

/** Thinking that leaked into the reply — long enough to pass as a draft. */
const LEAKED = " *3-7 short rules*: grain is daily, so default windows… *never numbers from the tiles*: checked.\n— Default";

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

describe("draftBoardInstructions", () => {
  it("sends low thinking and an output budget the draft cannot reach", async () => {
    gemini.replies.push({ text: DRAFT, candidates: [{ finishReason: "STOP" }] });
    expect(await draftBoardInstructions(BOARD)).toBe(DRAFT);
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.config).toEqual({ maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: "LOW" } });
    expect(gemini.requests[0]!.contents[0]!.parts[0]!.text).toContain('THE BOARD: "Sales Deep Dive"');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["leaked thinking, cut at the cap", { text: LEAKED, thoughts: 8150 }],
    // The 27-Sep measurement at the old 1,024 cap: 981 thought tokens, then 39
    // tokens of draft — which the old code returned as the whole draft.
    ["the start of a draft, cut at the cap", { text: DRAFT.slice(0, 60), thoughts: 981 }],
    ["an empty reply", { text: "", thoughts: 8192 }],
  ])("%s is no draft, and the log names the finish reason and thought tokens", async (_name, { text, thoughts }) => {
    gemini.replies.push({
      text,
      candidates: [{ finishReason: "MAX_TOKENS" }],
      usageMetadata: { thoughtsTokenCount: thoughts, candidatesTokenCount: 20 },
    });
    expect(await draftBoardInstructions(BOARD)).toBeNull();
    const { fields, message } = warned();
    expect(fields).toMatchObject({
      board: "Sales Deep Dive",
      finishReason: "MAX_TOKENS",
      thoughtsTokenCount: thoughts,
      maxOutputTokens: 8192,
    });
    expect(message).toBe("instructions-draft: the reply was empty or cut short — no draft");
  });

  it("a finished reply too short to be a draft is logged too", async () => {
    gemini.replies.push({ text: "— ok", candidates: [{ finishReason: "STOP" }] });
    expect(await draftBoardInstructions(BOARD)).toBeNull();
    expect(warned().fields).toMatchObject({ finishReason: "STOP" });
  });

  it("a call that throws is no draft", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    expect(await draftBoardInstructions(BOARD)).toBeNull();
    expect(warned().message).toBe("instructions-draft: call failed");
    expect(gemini.requests).toHaveLength(1);
  });
});
