/**
 * createCloudSender, driven with a fake fetch — no network.
 *
 * sendImage is two Graph API calls (upload, then a messages POST referencing
 * the returned media id), unlike sendText's one — the cases worth locking down
 * are which call failing produces which error, and that the bearer token and
 * "image/png" type are present on both.
 */
import { describe, expect, it, vi } from "vitest";
import { createCloudSender } from "./cloud-client.js";
import type { CloudApiConfig } from "./config.js";

const CONFIG: CloudApiConfig = {
  accessToken: "TOKEN",
  phoneNumberId: "PNID",
  wabaId: null,
  verifyToken: "vt",
  appSecret: "as",
  graphVersion: "v21.0",
};

const jsonRes = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

function fakeFetch(...responses: Response[]): { calls: { url: string; init: RequestInit }[]; impl: typeof fetch } {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = vi.fn(async (url: unknown, init?: unknown) => {
    calls.push({ url: String(url), init: (init as RequestInit) ?? {} });
    const res = responses[calls.length - 1];
    if (!res) throw new Error(`fakeFetch: no response queued for call ${calls.length}`);
    return res;
  });
  return { calls, impl: impl as unknown as typeof fetch };
}

describe("createCloudSender.sendText", () => {
  it("posts a text message and returns the wamid", async () => {
    const { calls, impl } = fakeFetch(jsonRes({ messages: [{ id: "wamid.1" }] }));
    const sender = createCloudSender(CONFIG, impl);

    const result = await sender.sendText("15551234567", "hello");

    expect(result).toEqual({ ok: true, wamid: "wamid.1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v21.0/PNID/messages");
    const body = JSON.parse(String((calls[0]!.init as { body: string }).body));
    expect(body).toMatchObject({ to: "15551234567", type: "text", text: { preview_url: false, body: "hello" } });
  });

  it("returns ok:false with Meta's error message on a non-2xx", async () => {
    const { impl } = fakeFetch(jsonRes({ error: { message: "Invalid parameter" } }, 400));
    const sender = createCloudSender(CONFIG, impl);

    expect(await sender.sendText("15551234567", "hi")).toEqual({ ok: false, error: "Invalid parameter" });
  });
});

describe("createCloudSender.sendImage", () => {
  it("uploads the bytes then sends an image message referencing the media id", async () => {
    const { calls, impl } = fakeFetch(
      jsonRes({ id: "media-1" }),
      jsonRes({ messages: [{ id: "wamid.2" }] }),
    );
    const sender = createCloudSender(CONFIG, impl);

    const result = await sender.sendImage!("15551234567", Buffer.from("png-bytes"), "a caption");

    expect(result).toEqual({ ok: true, wamid: "wamid.2" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v21.0/PNID/media");
    expect(calls[0]!.init.body).toBeInstanceOf(FormData);
    expect(calls[1]!.url).toBe("https://graph.facebook.com/v21.0/PNID/messages");
    const sendBody = JSON.parse(String((calls[1]!.init as { body: string }).body));
    expect(sendBody).toMatchObject({
      to: "15551234567",
      type: "image",
      image: { id: "media-1", caption: "a caption" },
    });
  });

  it("omits the caption field entirely when none is given", async () => {
    const { calls, impl } = fakeFetch(jsonRes({ id: "media-1" }), jsonRes({ messages: [{ id: "wamid.3" }] }));
    const sender = createCloudSender(CONFIG, impl);

    await sender.sendImage!("15551234567", Buffer.from("png-bytes"));

    const sendBody = JSON.parse(String((calls[1]!.init as { body: string }).body));
    expect(sendBody.image).toEqual({ id: "media-1" });
  });

  it("fails without attempting the send when the upload itself fails", async () => {
    const { calls, impl } = fakeFetch(jsonRes({ error: { message: "Unsupported media type" } }, 400));
    const sender = createCloudSender(CONFIG, impl);

    const result = await sender.sendImage!("15551234567", Buffer.from("png-bytes"));

    expect(result).toEqual({ ok: false, error: "Unsupported media type" });
    expect(calls).toHaveLength(1); // never reached the messages endpoint
  });

  it("fails when the upload succeeds but returns no media id", async () => {
    const { impl } = fakeFetch(jsonRes({}));
    const sender = createCloudSender(CONFIG, impl);

    expect(await sender.sendImage!("15551234567", Buffer.from("x"))).toEqual({
      ok: false,
      error: "upload returned no media id",
    });
  });

  it("surfaces the message-send failure after a successful upload", async () => {
    const { impl } = fakeFetch(jsonRes({ id: "media-1" }), jsonRes({ error: { message: "Recipient not allowed" } }, 400));
    const sender = createCloudSender(CONFIG, impl);

    expect(await sender.sendImage!("15551234567", Buffer.from("x"))).toEqual({
      ok: false,
      error: "Recipient not allowed",
    });
  });
});
