/**
 * What transcribeAudio actually sends to Gemini, and what it does with the reply.
 *
 * The SDK is vi.mock'd, so no key is needed and no request leaves the process —
 * but the request OBJECT is captured and asserted, because the two things most
 * likely to be silently wrong here are invisible from the outside: the audio
 * has to travel as an `inlineData` part with base64 bytes, and the mime type
 * has to be the bare "audio/ogg" rather than the "audio/ogg; codecs=opus"
 * WhatsApp actually sends. Both would fail only at the API, in production.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Typed as a callable Mock rather than `ReturnType<typeof vi.fn>`, for the
// reason dm-handler.test.ts documents: the bare return type is the union
// Mock<Procedure | Constructable>, which TypeScript refuses to call.
type AnyMock = ReturnType<typeof vi.fn<(...args: never[]) => unknown>> &
  ((...args: never[]) => unknown);

const fn = (impl: (...args: never[]) => unknown): AnyMock => vi.fn(impl) as AnyMock;

/* eslint-disable no-var */
var generateContentMock: AnyMock;
/* eslint-enable no-var */

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: {
    models: { generateContent: (...args: unknown[]) => generateContentMock(...(args as never[])) },
  },
  geminiTransport: "google-direct",
}));

const { transcribeAudio } = await import("./transcribe.js");

const CLIP = { bytes: Buffer.from("opus-bytes"), mimeType: "audio/ogg; codecs=opus" };

beforeEach(() => {
  generateContentMock = fn(async () => ({ text: "what was revenue yesterday" }));
});

describe("transcribeAudio", () => {
  it("sends the clip as base64 inlineData with a bare mime type", async () => {
    const result = await transcribeAudio(CLIP);
    expect(result).toEqual({ ok: true, text: "what was revenue yesterday" });

    const req = generateContentMock.mock.calls[0]![0] as {
      model: string;
      contents: { role: string; parts: Record<string, unknown>[] }[];
      config: Record<string, unknown>;
    };

    const [audioPart, textPart] = req.contents[0]!.parts;
    expect(audioPart).toEqual({
      inlineData: {
        // The parameterised "; codecs=opus" form is rejected by the API.
        mimeType: "audio/ogg",
        data: Buffer.from("opus-bytes").toString("base64"),
      },
    });
    expect(String(textPart!["text"])).toContain("Transcribe this voice message");
    // A transcript is a reading, not a generation.
    expect(req.config["temperature"]).toBe(0);
    expect(req.model).toBeTruthy();
  });

  it("defaults to the model that answers questions — no separate configuration", async () => {
    const req = (await transcribeAudio(CLIP), generateContentMock.mock.calls[0]![0]) as { model: string };
    const { GEMINI_MODEL } = await import("../ask/config.js");
    expect(req.model).toBe(GEMINI_MODEL);
  });

  it("honours WHATSAPP_TRANSCRIBE_MODEL when it is set", async () => {
    vi.stubEnv("WHATSAPP_TRANSCRIBE_MODEL", "gemini-3-pro-preview");
    await transcribeAudio(CLIP);
    expect((generateContentMock.mock.calls[0]![0] as { model: string }).model).toBe("gemini-3-pro-preview");
    vi.unstubAllEnvs();
  });

  it("refuses a non-audio mime type WITHOUT calling the model", async () => {
    const result = await transcribeAudio({ bytes: Buffer.from("x"), mimeType: "image/jpeg" });
    expect(result).toEqual({ ok: false, reason: "unsupported-format" });
    // Failing here is free; failing at the API costs a round trip.
    expect(generateContentMock).not.toHaveBeenCalled();
  });

  it("reports silence as `empty` rather than forwarding the sentinel as a question", async () => {
    generateContentMock = fn(async () => ({ text: "(no speech)" }));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: false, reason: "empty" });
  });

  it("reports an empty or missing response as `empty`", async () => {
    generateContentMock = fn(async () => ({ text: "   " }));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: false, reason: "empty" });

    generateContentMock = fn(async () => ({}));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: false, reason: "empty" });
  });

  it("never throws when the model call fails", async () => {
    generateContentMock = fn(async () => {
      throw new Error("429 rate limit");
    });
    // The webhook has already 200'd; a rejection here has nowhere to go.
    expect(await transcribeAudio(CLIP)).toEqual({
      ok: false,
      reason: "error",
      error: "429 rate limit",
    });
  });

  it("trims the surrounding whitespace models like to add", async () => {
    generateContentMock = fn(async () => ({ text: "\n  how did Indiranagar do  \n" }));
    expect(await transcribeAudio(CLIP)).toEqual({ ok: true, text: "how did Indiranagar do" });
  });
});
