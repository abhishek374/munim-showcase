/**
 * Contract: reading a photo and transcribing a voice note cannot be starved of
 * output, and a reply that was cut short is a FAILED CALL — never "nothing in
 * the photo", never "no speech", and never passed on as the user's question.
 *
 * Both calls sent a small `maxOutputTokens` and no thinking setting. The cap
 * counts thought tokens (lib/gemini-reply.ts). Starved, the reply is either
 * empty — which these functions reported as an empty photo / a silent clip —
 * or the tail of the model's thinking, which they returned as the reading /
 * the transcript. Gemini is mocked — no model call, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({
  replies: [] as Array<Record<string, unknown> | Error>,
  requests: [] as Array<{ model: string; config: Record<string, unknown> }>,
}));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: {
      generateContent: vi.fn(async (req: { model: string; config: Record<string, unknown> }) => {
        gemini.requests.push(req);
        const next = gemini.replies.shift();
        if (!next) throw new Error("test: no reply queued");
        if (next instanceof Error) throw next;
        return next;
      }),
    },
  },
  geminiTransport: "google-direct",
}));
vi.mock("../../lib/logger.js", () => ({ logger: log }));

const { readImage } = await import("./read-image.js");
const { transcribeAudio } = await import("./transcribe.js");

const PHOTO = { bytes: Buffer.from("jpeg-bytes"), mimeType: "image/jpeg" };
const CLIP = { bytes: Buffer.from("opus-bytes"), mimeType: "audio/ogg; codecs=opus" };

const LOW = { thinkingLevel: "LOW" };
const stop = (text: string) => ({ text, candidates: [{ finishReason: "STOP" }] });
const starved = (text: string | undefined, thoughtsTokenCount: number) => ({
  ...(text === undefined ? {} : { text }),
  candidates: [{ finishReason: "MAX_TOKENS" }],
  usageMetadata: { thoughtsTokenCount, candidatesTokenCount: 12 },
});

/** The one error line, as { fields, message }. */
const errored = () => {
  expect(log.error).toHaveBeenCalledTimes(1);
  const [fields, message] = log.error.mock.calls[0] as [Record<string, unknown>, string];
  return { fields, message };
};

beforeEach(() => {
  gemini.replies.length = 0;
  gemini.requests.length = 0;
  log.info.mockClear();
  log.error.mockClear();
});

describe("readImage", () => {
  const READING = "A handwritten sales register page dated 8 Aug. Rows list Koramangala ₹1,05,000 and HSR Layout ₹56,700.";

  it("sends low thinking, temperature 0 and an output budget the reading cannot reach", async () => {
    gemini.replies.push(stop(READING));
    expect(await readImage(PHOTO)).toEqual({ ok: true, seen: READING });
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.config).toEqual({ temperature: 0, maxOutputTokens: 4096, thinkingConfig: LOW });
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty reply", starved("", 1024)],
    ["no text at all", starved(undefined, 1024)],
    ["leaked thinking", starved(" *Transcribe numbers exactly*: the register shows 1,05,000 next to Koram", 990)],
    ["half a reading", starved(READING.slice(0, 40), 3500)],
  ])("%s cut at the cap is a failed call, not an empty photo", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await readImage(PHOTO)).toEqual({ ok: false, reason: "error", error: "reply cut short (MAX_TOKENS)" });
    const { fields, message } = errored();
    expect(fields).toMatchObject({
      finishReason: "MAX_TOKENS",
      thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount,
      maxOutputTokens: 4096,
    });
    expect(message).toBe("whatsapp-cloud: image reading was cut short");
    expect(log.info).not.toHaveBeenCalled();
  });

  it("a reply stopped for safety is a failed call too", async () => {
    gemini.replies.push({ text: "", candidates: [{ finishReason: "SAFETY" }] });
    expect(await readImage(PHOTO)).toEqual({ ok: false, reason: "error", error: "reply cut short (SAFETY)" });
  });

  it.each([
    ["the sentinel", stop("(nothing to see)")],
    ["a finished empty reply", stop("")],
  ])("%s is still an empty photo", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await readImage(PHOTO)).toEqual({ ok: false, reason: "empty" });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("a model that rejects the thinking setting is asked once more without it", async () => {
    gemini.replies.push(new Error("400 INVALID_ARGUMENT: thinking_level is not supported"), stop(READING));
    expect(await readImage(PHOTO)).toEqual({ ok: true, seen: READING });
    expect(gemini.requests.map((r) => r.config)).toEqual([
      { temperature: 0, maxOutputTokens: 4096, thinkingConfig: LOW },
      { temperature: 0, maxOutputTokens: 4096 },
    ]);
  });

  it("a call that throws is a failed call", async () => {
    gemini.replies.push(new Error("503 UNAVAILABLE"));
    expect(await readImage(PHOTO)).toEqual({ ok: false, reason: "error", error: "503 UNAVAILABLE" });
    expect(gemini.requests).toHaveLength(1);
  });

  it("an unsupported format makes no call", async () => {
    expect(await readImage({ bytes: Buffer.from("x"), mimeType: "image/gif" })).toEqual({ ok: false, reason: "unsupported-format" });
    expect(gemini.requests).toHaveLength(0);
  });
});

describe("transcribeAudio", () => {
  const SPOKEN = "kal HSR Layout ka revenue kitna tha";

  it("sends low thinking, temperature 0 and an output budget a voice note cannot reach", async () => {
    gemini.replies.push(stop(SPOKEN));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: true, text: SPOKEN });
    expect(gemini.requests).toHaveLength(1);
    expect(gemini.requests[0]!.config).toEqual({ temperature: 0, maxOutputTokens: 8192, thinkingConfig: LOW });
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty reply", starved("", 2048)],
    ["no text at all", starved(undefined, 2048)],
    ["leaked thinking", starved(" *Roman script, do not translate*: the speaker says kal HSR", 2001)],
  ])("%s cut at the cap is a failed call, not silence and not a question", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await transcribeAudio(CLIP)).toEqual({ ok: false, reason: "error", error: "reply cut short (MAX_TOKENS)" });
    const { fields, message } = errored();
    expect(fields).toMatchObject({
      finishReason: "MAX_TOKENS",
      thoughtsTokenCount: reply.usageMetadata.thoughtsTokenCount,
      maxOutputTokens: 8192,
    });
    expect(message).toBe("whatsapp-cloud: transcription was cut short");
    expect(log.info).not.toHaveBeenCalled();
  });

  it.each([
    ["the sentinel", stop("(no speech)")],
    ["a finished empty reply", stop("")],
  ])("%s is still a clip with no speech", async (_name, reply) => {
    gemini.replies.push(reply);
    expect(await transcribeAudio(CLIP)).toEqual({ ok: false, reason: "empty" });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("a model that rejects the thinking setting is asked once more without it", async () => {
    gemini.replies.push(new Error("400 INVALID_ARGUMENT: thinking_level is not supported"), stop(SPOKEN));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: true, text: SPOKEN });
    expect(gemini.requests.map((r) => r.config)).toEqual([
      { temperature: 0, maxOutputTokens: 8192, thinkingConfig: LOW },
      { temperature: 0, maxOutputTokens: 8192 },
    ]);
  });
});
