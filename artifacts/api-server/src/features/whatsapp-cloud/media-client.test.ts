/**
 * The two-call media download, driven with a fake fetch.
 *
 * No network: every test injects its own `fetch`. What matters here is the
 * shape of the exchange (id -> temporary url -> bytes), that the bearer token
 * is presented on BOTH calls — the second one is the easy half to forget, and
 * omitting it returns a 401 that reads like an expired link — and that every
 * failure comes back as a value rather than a throw.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createMediaDownloader,
  geminiAudioMimeType,
  geminiImageMimeType,
  MAX_MEDIA_BYTES,
} from "./media-client.js";
import type { CloudApiConfig } from "./config.js";

const CONFIG: CloudApiConfig = {
  accessToken: "TOKEN",
  phoneNumberId: "PNID",
  wabaId: null,
  verifyToken: "vt",
  appSecret: "as",
  graphVersion: "v21.0",
};

const CDN_URL = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=abc";

const jsonRes = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: new Headers(),
  }) as unknown as Response;

const binRes = (bytes: Buffer, status = 200, contentType = "audio/ogg"): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    headers: new Headers({ "content-type": contentType }),
    json: async () => null,
  }) as unknown as Response;

/** A fetch that answers the lookup then the CDN, recording both calls. */
function fakeFetch(
  lookup: Response,
  binary: Response,
): { calls: { url: string; headers: Record<string, string> }[]; impl: typeof fetch } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const impl = vi.fn(async (url: unknown, init?: unknown) => {
    calls.push({
      url: String(url),
      headers: ((init as { headers?: Record<string, string> } | undefined)?.headers ?? {}),
    });
    return calls.length === 1 ? lookup : binary;
  });
  return { calls, impl: impl as unknown as typeof fetch };
}

describe("createMediaDownloader", () => {
  it("exchanges the media id for a url, then downloads the bytes", async () => {
    const audio = Buffer.from("opus-payload");
    const { calls, impl } = fakeFetch(
      jsonRes({ url: CDN_URL, mime_type: "audio/ogg; codecs=opus", file_size: audio.length }),
      binRes(audio),
    );

    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");

    expect(result).toMatchObject({ ok: true, mimeType: "audio/ogg; codecs=opus" });
    expect((result as { bytes: Buffer }).bytes.toString()).toBe("opus-payload");

    expect(calls[0]!.url).toBe("https://graph.facebook.com/v21.0/MEDIA-1");
    expect(calls[1]!.url).toBe(CDN_URL);
    // The bearer token on the SECOND call is the one people leave off.
    expect(calls[0]!.headers["Authorization"]).toBe("Bearer TOKEN");
    expect(calls[1]!.headers["Authorization"]).toBe("Bearer TOKEN");
  });

  it("prefers Graph's mime type over the CDN's octet-stream", async () => {
    const { impl } = fakeFetch(
      jsonRes({ url: CDN_URL, mime_type: "audio/ogg; codecs=opus" }),
      binRes(Buffer.from("x"), 200, "application/octet-stream"),
    );
    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");
    // The CDN's content-type tells the model nothing about how to decode it.
    expect(result).toMatchObject({ ok: true, mimeType: "audio/ogg; codecs=opus" });
  });

  it("reports a Graph error from the lookup instead of throwing", async () => {
    const { impl } = fakeFetch(
      jsonRes({ error: { message: "Unsupported get request", code: 100 } }, 400),
      binRes(Buffer.from("never")),
    );
    const result = await createMediaDownloader(CONFIG, impl).download("GONE");
    expect(result).toEqual({ ok: false, reason: "unavailable", error: "Unsupported get request" });
  });

  it("fails cleanly when the lookup returns no url", async () => {
    const { impl } = fakeFetch(jsonRes({ id: "MEDIA-1" }), binRes(Buffer.from("never")));
    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");
    expect(result).toEqual({ ok: false, reason: "unavailable", error: "no-media-url" });
  });

  it("fails cleanly when the CDN rejects the download", async () => {
    const { impl } = fakeFetch(jsonRes({ url: CDN_URL }), binRes(Buffer.alloc(0), 401));
    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");
    expect(result).toEqual({ ok: false, reason: "unavailable", error: "HTTP 401" });
  });

  it("treats an empty body as a failure rather than an empty voice note", async () => {
    const { impl } = fakeFetch(jsonRes({ url: CDN_URL }), binRes(Buffer.alloc(0)));
    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");
    expect(result).toEqual({ ok: false, reason: "unavailable", error: "empty-body" });
  });

  it("refuses an oversized clip on the DECLARED size, before downloading it", async () => {
    const { calls, impl } = fakeFetch(
      jsonRes({ url: CDN_URL, file_size: MAX_MEDIA_BYTES + 1 }),
      binRes(Buffer.from("never")),
    );
    const result = await createMediaDownloader(CONFIG, impl).download("HUGE");
    expect(result).toEqual({ ok: false, reason: "too-large" });
    // The point of checking file_size first is not spending the bandwidth.
    expect(calls).toHaveLength(1);
  });

  it("still catches an oversized clip when file_size lied or was absent", async () => {
    const { impl } = fakeFetch(
      jsonRes({ url: CDN_URL }), // no file_size at all
      binRes(Buffer.alloc(MAX_MEDIA_BYTES + 1, 1)),
    );
    const result = await createMediaDownloader(CONFIG, impl).download("HUGE");
    expect(result).toEqual({ ok: false, reason: "too-large" });
  });

  it("never rejects when fetch itself throws", async () => {
    const impl = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const result = await createMediaDownloader(CONFIG, impl).download("MEDIA-1");
    // A rejection here would be unhandled: the webhook has already 200'd.
    expect(result).toEqual({ ok: false, reason: "unavailable", error: "ECONNRESET" });
  });

  it("url-encodes the media id rather than splicing it into the path raw", async () => {
    const { calls, impl } = fakeFetch(jsonRes({ url: CDN_URL }), binRes(Buffer.from("x")));
    await createMediaDownloader(CONFIG, impl).download("a/b?c");
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v21.0/a%2Fb%3Fc");
  });
});

describe("geminiAudioMimeType", () => {
  it("strips the codec parameter WhatsApp sends", () => {
    // "audio/ogg; codecs=opus" is what every WhatsApp voice note arrives as,
    // and the parameterised form is rejected by the API.
    expect(geminiAudioMimeType("audio/ogg; codecs=opus")).toBe("audio/ogg");
  });

  it("folds aliases onto the spellings Gemini documents", () => {
    expect(geminiAudioMimeType("audio/mpeg")).toBe("audio/mp3");
    expect(geminiAudioMimeType("audio/x-m4a")).toBe("audio/aac");
    expect(geminiAudioMimeType("audio/mp4")).toBe("audio/aac");
    expect(geminiAudioMimeType("audio/opus")).toBe("audio/ogg");
    expect(geminiAudioMimeType("AUDIO/WAVE")).toBe("audio/wav");
  });

  it("passes through the types Gemini already names", () => {
    for (const t of ["audio/wav", "audio/mp3", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac"]) {
      expect(geminiAudioMimeType(t)).toBe(t);
    }
  });

  it("returns null for anything that is not usable audio", () => {
    // An allowlist, not a `startsWith("audio/")` check: failing here costs
    // nothing, failing at the API costs a round trip.
    expect(geminiAudioMimeType("audio/amr")).toBeNull();
    expect(geminiAudioMimeType("image/jpeg")).toBeNull();
    expect(geminiAudioMimeType("application/octet-stream")).toBeNull();
    expect(geminiAudioMimeType(undefined)).toBeNull();
    expect(geminiAudioMimeType("")).toBeNull();
  });
});

describe("geminiImageMimeType", () => {
  it("passes through what WhatsApp actually sends for a photo", () => {
    for (const t of ["image/jpeg", "image/png", "image/webp"]) {
      expect(geminiImageMimeType(t)).toBe(t);
    }
  });

  it("accepts heic/heif — an iPhone photo shared from the gallery can arrive as either", () => {
    expect(geminiImageMimeType("image/heic")).toBe("image/heic");
    expect(geminiImageMimeType("image/heif")).toBe("image/heif");
  });

  it("strips parameters and folds the aliases people actually send", () => {
    expect(geminiImageMimeType("image/jpeg; charset=binary")).toBe("image/jpeg");
    expect(geminiImageMimeType("image/jpg")).toBe("image/jpeg");
    expect(geminiImageMimeType("IMAGE/PJPEG")).toBe("image/jpeg");
    expect(geminiImageMimeType("image/x-png")).toBe("image/png");
  });

  it("refuses image types that are not photos Gemini will take", () => {
    // gif and svg are deliberately absent: Gemini does not take either as an
    // image part, and WhatsApp does not send them for a photo. Listing them
    // would only invent a way for a non-photo to reach the model.
    expect(geminiImageMimeType("image/gif")).toBeNull();
    expect(geminiImageMimeType("image/svg+xml")).toBeNull();
    expect(geminiImageMimeType("image/tiff")).toBeNull();
  });

  it("returns null for anything that is not an image at all", () => {
    expect(geminiImageMimeType("audio/ogg")).toBeNull();
    expect(geminiImageMimeType("application/pdf")).toBeNull();
    // The CDN's habitual answer when it does not know — must not be guessed at.
    expect(geminiImageMimeType("application/octet-stream")).toBeNull();
    expect(geminiImageMimeType(undefined)).toBeNull();
    expect(geminiImageMimeType("")).toBeNull();
  });
});
