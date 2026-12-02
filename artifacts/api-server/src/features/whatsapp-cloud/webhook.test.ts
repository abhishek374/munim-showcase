/**
 * Webhook authentication and payload parsing.
 *
 * Pure modules only — no Express, no database. The signature check is the one
 * thing standing between a public URL and "make Munim answer as an
 * allowlisted user", so it is tested against a real HMAC rather than a stub.
 */
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyHandshake, verifySignature } from "./webhook-verify.js";
import { parseWebhookPayload } from "./inbound-parse.js";

const APP_SECRET = "test-app-secret";
const sign = (body: string): string =>
  `sha256=${crypto.createHmac("sha256", APP_SECRET).update(Buffer.from(body, "utf8")).digest("hex")}`;

describe("verifyHandshake", () => {
  it("echoes the challenge for the right token", () => {
    expect(
      verifyHandshake({ mode: "subscribe", token: "shh", challenge: "12345" }, "shh"),
    ).toEqual({ ok: true, challenge: "12345" });
  });

  it("rejects a wrong token", () => {
    expect(verifyHandshake({ mode: "subscribe", token: "nope", challenge: "1" }, "shh")).toEqual({
      ok: false,
      reason: "token",
    });
  });

  it("rejects a token of a different length without throwing", () => {
    // timingSafeEqual throws on length mismatch; the short-circuit must catch
    // it before that happens.
    expect(() => verifyHandshake({ mode: "subscribe", token: "x", challenge: "1" }, "shh")).not.toThrow();
    expect(verifyHandshake({ mode: "subscribe", token: "x", challenge: "1" }, "shh").ok).toBe(false);
  });

  it("rejects a non-subscribe mode", () => {
    expect(verifyHandshake({ mode: "unsubscribe", token: "shh", challenge: "1" }, "shh")).toEqual({
      ok: false,
      reason: "mode",
    });
  });

  it("rejects a missing challenge rather than echoing an empty body", () => {
    expect(verifyHandshake({ mode: "subscribe", token: "shh" }, "shh")).toEqual({
      ok: false,
      reason: "challenge",
    });
  });
});

describe("verifySignature", () => {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });

  it("accepts a correct signature over the raw bytes", () => {
    expect(verifySignature(Buffer.from(body), sign(body), APP_SECRET)).toEqual({ ok: true });
  });

  it("accepts a string raw body identically", () => {
    expect(verifySignature(body, sign(body), APP_SECRET)).toEqual({ ok: true });
  });

  it("rejects a signature computed over different bytes", () => {
    // The real failure mode this guards: re-serialising the parsed body
    // changes key order/spacing and produces a different digest.
    const reserialised = JSON.stringify(JSON.parse(body), null, 2);
    expect(verifySignature(Buffer.from(reserialised), sign(body), APP_SECRET)).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("rejects a signature made with the wrong secret", () => {
    const wrong = `sha256=${crypto.createHmac("sha256", "other").update(body).digest("hex")}`;
    expect(verifySignature(Buffer.from(body), wrong, APP_SECRET)).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("reports a missing app secret distinctly instead of passing", () => {
    expect(verifySignature(Buffer.from(body), sign(body), null)).toEqual({
      ok: false,
      reason: "no-app-secret",
    });
  });

  it("rejects a missing header, a malformed header and a missing raw body", () => {
    expect(verifySignature(Buffer.from(body), undefined, APP_SECRET)).toEqual({
      ok: false,
      reason: "missing-header",
    });
    expect(verifySignature(Buffer.from(body), "sha1=abc", APP_SECRET)).toEqual({
      ok: false,
      reason: "malformed-header",
    });
    expect(verifySignature(Buffer.from(body), "sha256=zzzz", APP_SECRET)).toEqual({
      ok: false,
      reason: "malformed-header",
    });
    expect(verifySignature(undefined, sign(body), APP_SECRET)).toEqual({
      ok: false,
      reason: "no-raw-body",
    });
  });
});

// A realistic envelope, shaped as Meta documents it.
const textPayload = (over: Record<string, unknown> = {}): unknown => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: "WABA_ID",
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "15550001111", phone_number_id: "PNID" },
            contacts: [{ profile: { name: "Abhishek" }, wa_id: "919876543210" }],
            messages: [
              {
                from: "919876543210",
                id: "wamid.ABC",
                timestamp: "1757000000",
                type: "text",
                text: { body: "revenue yesterday" },
                ...over,
              },
            ],
          },
        },
      ],
    },
  ],
});

describe("parseWebhookPayload", () => {
  it("flattens a text message with its profile name", () => {
    const parsed = parseWebhookPayload(textPayload());
    expect(parsed.texts).toHaveLength(1);
    expect(parsed.texts[0]).toMatchObject({
      wamid: "wamid.ABC",
      from: "919876543210",
      phoneNumberId: "PNID",
      text: "revenue yesterday",
      profileName: "Abhishek",
    });
    expect(parsed.texts[0]!.quotedWamid).toBeUndefined();
  });

  it("carries a quoted message id when the user swiped to reply", () => {
    const parsed = parseWebhookPayload(textPayload({ context: { id: "wamid.OLDER" } }));
    expect(parsed.texts[0]!.quotedWamid).toBe("wamid.OLDER");
  });

  it("routes unanswerable types to `unsupported` instead of dropping them silently", () => {
    const parsed = parseWebhookPayload(
      textPayload({ type: "document", text: undefined, document: { id: "media-1" } }),
    );
    expect(parsed.texts).toHaveLength(0);
    expect(parsed.audio).toHaveLength(0);
    expect(parsed.images).toHaveLength(0);
    expect(parsed.unsupported).toEqual([
      { wamid: "wamid.ABC", from: "919876543210", phoneNumberId: "PNID", type: "document" },
    ]);
  });

  // The answerable surface is text, audio and photos — and nothing else. These
  // two arrive with their OWN Meta type, never as `image`, which is what keeps
  // them out by construction rather than by a filter that could be loosened.
  it.each(["sticker", "document"])(
    "keeps a %s out of scope even though photos are now answered",
    (type) => {
      const parsed = parseWebhookPayload(
        textPayload({ type, text: undefined, [type]: { id: "media-1", mime_type: "image/webp" } }),
      );
      expect(parsed.images).toHaveLength(0);
      expect(parsed.inOrder).toHaveLength(0);
      expect(parsed.unsupported).toHaveLength(1);
    },
  );

  it("parses a captioned photo into `images`, carrying the caption as the question", () => {
    const parsed = parseWebhookPayload(
      textPayload({
        type: "image",
        text: undefined,
        image: { id: "MEDIA-IMG", mime_type: "image/jpeg", caption: "is this shelf understocked?" },
      }),
    );
    expect(parsed.images).toHaveLength(1);
    expect(parsed.images[0]).toMatchObject({
      kind: "image",
      mediaId: "MEDIA-IMG",
      mimeType: "image/jpeg",
      caption: "is this shelf understocked?",
    });
    expect(parsed.unsupported).toHaveLength(0);
    // It must be in `inOrder` too, or the handler never sees it.
    expect(parsed.inOrder).toHaveLength(1);
  });

  it("parses a captionless photo with no caption field rather than an empty one", () => {
    const parsed = parseWebhookPayload(
      textPayload({ type: "image", text: undefined, image: { id: "MEDIA-IMG", caption: "" } }),
    );
    // An empty caption and no caption mean the same thing — the user asked
    // nothing in words — and the handler must not have to tell them apart.
    expect(parsed.images[0]!.caption).toBeUndefined();
  });

  it("treats a photo with no media id as unsupported — there is nothing to fetch", () => {
    const parsed = parseWebhookPayload(
      textPayload({ type: "image", text: undefined, image: { mime_type: "image/jpeg" } }),
    );
    expect(parsed.images).toHaveLength(0);
    expect(parsed.unsupported).toEqual([
      { wamid: "wamid.ABC", from: "919876543210", phoneNumberId: "PNID", type: "image" },
    ]);
  });

  it("counts delivery statuses without turning them into messages", () => {
    const parsed = parseWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "PNID" },
                statuses: [{ id: "wamid.X", status: "delivered" }, { id: "wamid.Y", status: "read" }],
              },
            },
          ],
        },
      ],
    });
    expect(parsed.statusCount).toBe(2);
    expect(parsed.texts).toHaveLength(0);
  });

  it("never throws on malformed input — Meta redelivers anything that is not a 200", () => {
    for (const junk of [
      null,
      undefined,
      "",
      42,
      [],
      {},
      { object: "instagram" },
      { object: "whatsapp_business_account", entry: "nope" },
      { object: "whatsapp_business_account", entry: [{ changes: [{ field: "other", value: {} }] }] },
      { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: null }] }] },
    ]) {
      expect(() => parseWebhookPayload(junk)).not.toThrow();
      expect(parseWebhookPayload(junk).texts).toEqual([]);
    }
  });

  it("drops a message with no id or no sender — neither can be acted on", () => {
    const noId = parseWebhookPayload(textPayload({ id: undefined }));
    expect(noId.texts).toEqual([]);
    const noFrom = parseWebhookPayload(textPayload({ from: undefined }));
    expect(noFrom.texts).toEqual([]);
  });

  // ── Voice notes ─────────────────────────────────────────────────────────────
  //
  // Meta's audio payload carries a media ID, never the bytes — a webhook is a
  // notification, and the audio is fetched separately (media-client.ts).

  const audioPayload = (audio: Record<string, unknown>): unknown =>
    textPayload({ type: "audio", text: undefined, audio });

  it("parses a voice note into `audio`, carrying the media id and the voice flag", () => {
    const parsed = parseWebhookPayload(
      audioPayload({
        id: "MEDIA-XYZ",
        mime_type: "audio/ogg; codecs=opus",
        sha256: "abc",
        voice: true,
      }),
    );

    expect(parsed.unsupported).toHaveLength(0);
    expect(parsed.audio).toHaveLength(1);
    expect(parsed.audio[0]).toMatchObject({
      kind: "audio",
      wamid: "wamid.ABC",
      from: "919876543210",
      phoneNumberId: "PNID",
      mediaId: "MEDIA-XYZ",
      mimeType: "audio/ogg; codecs=opus",
      voice: true,
      profileName: "Abhishek",
    });
  });

  it("parses a SHARED audio file too, with voice: false", () => {
    // Both are answered; the flag is recorded rather than used to gate.
    const parsed = parseWebhookPayload(audioPayload({ id: "MEDIA-1", mime_type: "audio/mpeg" }));
    expect(parsed.audio[0]).toMatchObject({ mediaId: "MEDIA-1", voice: false });
  });

  it("does not read a non-boolean `voice` as a voice note", () => {
    const parsed = parseWebhookPayload(audioPayload({ id: "MEDIA-1", voice: "true" }));
    expect(parsed.audio[0]!.voice).toBe(false);
  });

  it("treats an audio message with no media id as unsupported — there is nothing to fetch", () => {
    const parsed = parseWebhookPayload(audioPayload({ mime_type: "audio/ogg" }));
    expect(parsed.audio).toHaveLength(0);
    expect(parsed.unsupported).toEqual([
      { wamid: "wamid.ABC", from: "919876543210", phoneNumberId: "PNID", type: "audio" },
    ]);
  });

  it("carries a quoted message id on a voice note, as it does on text", () => {
    const parsed = parseWebhookPayload(
      textPayload({
        type: "audio",
        text: undefined,
        audio: { id: "MEDIA-1", voice: true },
        context: { id: "wamid.OLDER" },
      }),
    );
    expect(parsed.audio[0]!.quotedWamid).toBe("wamid.OLDER");
  });

  it("interleaves text and audio in `inOrder`, so turns are answered as sent", () => {
    // Draining texts before audio would answer a spoken follow-up's reply
    // before the follow-up itself.
    const parsed = parseWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "PNID" },
                messages: [
                  { from: "911", id: "wamid.1", type: "text", text: { body: "one" }, timestamp: "1" },
                  { from: "911", id: "wamid.2", type: "audio", audio: { id: "M2", voice: true }, timestamp: "2" },
                  { from: "911", id: "wamid.3", type: "text", text: { body: "three" }, timestamp: "3" },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(parsed.inOrder.map((m) => m.wamid)).toEqual(["wamid.1", "wamid.2", "wamid.3"]);
    expect(parsed.inOrder.map((m) => m.kind)).toEqual(["text", "audio", "text"]);
    expect(parsed.texts).toHaveLength(2);
    expect(parsed.audio).toHaveLength(1);
  });

  it("handles several messages batched into one delivery", () => {
    const parsed = parseWebhookPayload({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "PNID" },
                messages: [
                  { from: "911", id: "wamid.1", type: "text", text: { body: "one" }, timestamp: "1" },
                  { from: "912", id: "wamid.2", type: "text", text: { body: "two" }, timestamp: "2" },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(parsed.texts.map((m) => m.text)).toEqual(["one", "two"]);
  });
});
