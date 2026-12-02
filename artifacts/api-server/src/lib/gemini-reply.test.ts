/**
 * Contract: a small Gemini call goes out at thinkingLevel LOW, a model that
 * rejects the thinking setting is asked once more without it, and a reply that
 * did not finish on its own is recognised as such.
 *
 * Why (measured 27-Sep-2026, lib/gemini-reply.ts): the output cap counts
 * thought tokens, so a small cap with no thinking setting can be spent on
 * thinking, and what comes back as text is the tail of that thinking. Gemini
 * is mocked — no model call, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<Record<string, unknown> | Error>,
  requests: [] as Array<{ model: string; config?: Record<string, unknown> }>,
}));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: {
      generateContent: vi.fn(async (req: { model: string; config?: Record<string, unknown> }) => {
        gemini.requests.push(req);
        const next = gemini.replies.shift();
        if (!next) throw new Error("test: no reply queued");
        if (next instanceof Error) throw next;
        return next;
      }),
    },
  },
}));

import { cutShort, generateLowThinking, replyDiagnostics, type GenResponse } from "./gemini-reply.js";

const REQUEST = {
  model: "gemini-3.6-flash",
  contents: [{ role: "user", parts: [{ text: "say hello" }] }],
  config: { temperature: 0, maxOutputTokens: 4096 },
};

const reply = (r: Record<string, unknown>) => r as unknown as GenResponse;

beforeEach(() => {
  gemini.replies.length = 0;
  gemini.requests.length = 0;
});

describe("generateLowThinking", () => {
  it("adds thinkingLevel LOW and keeps everything the caller set", async () => {
    gemini.replies.push({ text: "hello" });
    const response = await generateLowThinking(REQUEST);
    expect(response.text).toBe("hello");
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.model).toBe("gemini-3.6-flash");
    expect(gemini.requests[0]!.config).toEqual({
      temperature: 0,
      maxOutputTokens: 4096,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
  });

  it("does not change the caller's request object", async () => {
    gemini.replies.push({ text: "hello" });
    await generateLowThinking(REQUEST);
    expect(REQUEST.config).toEqual({ temperature: 0, maxOutputTokens: 4096 });
  });

  it.each([
    "400 INVALID_ARGUMENT: request contains an invalid argument",
    "Thinking level is not supported for this model",
  ])("asks once more without the thinking setting after %j", async (message) => {
    gemini.replies.push(new Error(message), { text: "hello" });
    const response = await generateLowThinking(REQUEST);
    expect(response.text).toBe("hello");
    expect(gemini.requests).toHaveLength(2);
    expect(gemini.requests[1]!.config).toEqual({ temperature: 0, maxOutputTokens: 4096 });
  });

  it("the second refusal is the caller's error — never a third call", async () => {
    gemini.replies.push(new Error("400 INVALID_ARGUMENT"), new Error("400 INVALID_ARGUMENT: bad image"), { text: "hello" });
    await expect(generateLowThinking(REQUEST)).rejects.toThrow("bad image");
    expect(gemini.requests).toHaveLength(2);
  });

  it("any other failure is not retried", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"), { text: "hello" });
    await expect(generateLowThinking(REQUEST)).rejects.toThrow("503 UNAVAILABLE");
    expect(gemini.requests).toHaveLength(1);
  });
});

describe("replyDiagnostics", () => {
  it("reads the finish reason and the token split — the 27-Sep starved reply", () => {
    expect(
      replyDiagnostics(
        reply({
          text: ' Peak Drop"\n    *   *At most 3 secondary*',
          candidates: [{ finishReason: "MAX_TOKENS" }],
          usageMetadata: { thoughtsTokenCount: 1470, candidatesTokenCount: 60 },
        }),
      ),
    ).toEqual({ finishReason: "MAX_TOKENS", thoughtsTokenCount: 1470, outputTokens: 60 });
  });

  it("is empty when the call itself failed, and sparse when the reply carries nothing", () => {
    expect(replyDiagnostics(undefined)).toEqual({});
    expect(replyDiagnostics(reply({ text: "hello" }))).toEqual({
      finishReason: undefined,
      thoughtsTokenCount: undefined,
      outputTokens: undefined,
    });
  });
});

describe("cutShort", () => {
  it.each(["MAX_TOKENS", "SAFETY", "RECITATION", "OTHER"])("%s is a reply that did not finish", (finishReason) => {
    expect(cutShort(reply({ text: "fragment", candidates: [{ finishReason }] }))).toBe(true);
  });

  it("STOP is a finished reply", () => {
    expect(cutShort(reply({ text: "whole", candidates: [{ finishReason: "STOP" }] }))).toBe(false);
  });

  it("a reply with no finish reason counts as finished", () => {
    expect(cutShort(reply({ text: "whole" }))).toBe(false);
    expect(cutShort(reply({ text: "whole", candidates: [] }))).toBe(false);
  });
});
