/**
 * DELIVERY_SCHEDULER and WHATSAPP_TEST_ALLOWLIST (lib/delivery-gate.ts).
 *
 * DB-free: the database client is replaced by one whose every query throws,
 * so "the scheduler never looked at the pulse table" is checked directly.
 *
 *   pnpm --filter @workspace/api-server exec vitest run src/lib/delivery-gate.test.ts
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const select = vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/none";
  // The scheduler's imports construct the Gemini client; it is never called here.
  process.env.GEMINI_API_KEY ??= "test-unused";
  return vi.fn(() => {
    throw new Error("the database must not be read with DELIVERY_SCHEDULER=off");
  });
});
vi.mock("@workspace/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workspace/db")>()),
  db: { select },
}));

import {
  _resetInboundExchangesForTest,
  checkWhatsappRecipient,
  deliverySchedulerEnabled,
  inboundReply,
  INBOUND_EXCHANGE_TTL_MS,
  openInboundExchange,
  openInboundReply,
  recipientNumber,
  whatsappAllowlist,
  whatsappRecipientAllowed,
} from "./delivery-gate.js";
import { start as startPulseScheduler } from "../features/pulse/scheduler.js";
import { startDigestScheduler } from "../features/digest/digest-scheduler.js";
import { createCloudSender } from "../features/whatsapp-cloud/cloud-client.js";
import { sendText } from "../features/whatsapp/messaging.js";
import type { WhatsAppInstance } from "../features/whatsapp/state.js";

afterEach(() => {
  delete process.env.DELIVERY_SCHEDULER;
  delete process.env.WHATSAPP_TEST_ALLOWLIST;
  select.mockClear();
  _resetInboundExchangesForTest();
});

describe("DELIVERY_SCHEDULER", () => {
  it("is on unless set to off (prod sets nothing and is unchanged)", () => {
    expect(deliverySchedulerEnabled({})).toBe(true);
    expect(deliverySchedulerEnabled({ DELIVERY_SCHEDULER: "on" })).toBe(true);
    expect(deliverySchedulerEnabled({ DELIVERY_SCHEDULER: " OFF " })).toBe(false);
    expect(deliverySchedulerEnabled({ DELIVERY_SCHEDULER: "off" })).toBe(false);
  });

  it("off: the pulse and digest schedulers register nothing and never read the pulse table", async () => {
    process.env.DELIVERY_SCHEDULER = "off";
    await startPulseScheduler();
    await startDigestScheduler();
    expect(select).not.toHaveBeenCalled();
  });

  it("on: the pulse scheduler does read the pulse table (the gate is what stopped it)", async () => {
    // start() catches the failed read and retries in 30 s; stop that timer.
    vi.useFakeTimers();
    try {
      await startPulseScheduler().catch(() => {});
      expect(select).toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe("WHATSAPP_TEST_ALLOWLIST", () => {
  const env = { WHATSAPP_TEST_ALLOWLIST: "+91 00000 00002, 919999900000" };

  it("parses numbers as digits; unset or empty means no allowlist", () => {
    expect(whatsappAllowlist({})).toBeNull();
    expect(whatsappAllowlist({ WHATSAPP_TEST_ALLOWLIST: " , " })).toBeNull();
    expect([...whatsappAllowlist(env)!]).toEqual(["910000000002", "919999900000"]);
  });

  it("reads the number from a phone string or a Baileys JID; a group names none", () => {
    expect(recipientNumber("+91 98800-18460")).toBe("910000000002");
    expect(recipientNumber("910000000002@s.whatsapp.net")).toBe("910000000002");
    expect(recipientNumber("910000000002:12@s.whatsapp.net")).toBe("910000000002");
    expect(recipientNumber("120363000000-1600000000@g.us")).toBeNull();
  });

  it("allows only listed numbers when set, everything when unset", () => {
    expect(whatsappRecipientAllowed("910000000002@s.whatsapp.net", env)).toBe(true);
    expect(whatsappRecipientAllowed("919999900000", env)).toBe(true);
    expect(whatsappRecipientAllowed("918888800000@s.whatsapp.net", env)).toBe(false);
    expect(whatsappRecipientAllowed("120363000000-1600000000@g.us", env)).toBe(false);
    expect(whatsappRecipientAllowed("918888800000@s.whatsapp.net", {})).toBe(true);
    expect(whatsappRecipientAllowed("120363000000-1600000000@g.us", {})).toBe(true);
    expect(checkWhatsappRecipient("918888800000", "test", env)).toBe(false);
  });

  it("the Baileys sender refuses an unlisted recipient before touching the socket", async () => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "910000000002";
    const sendMessage = vi.fn(async () => ({ key: { id: "m1" } }));
    const inst = { state: { status: "connected", socket: { sendMessage } } } as unknown as WhatsAppInstance;
    await expect(sendText(inst, "918888800000@s.whatsapp.net", "hi")).rejects.toThrow(/WHATSAPP_TEST_ALLOWLIST/);
    await expect(sendText(inst, "120363000000-1600000000@g.us", "hi")).rejects.toThrow(/WHATSAPP_TEST_ALLOWLIST/);
    expect(sendMessage).not.toHaveBeenCalled();
    await expect(sendText(inst, "910000000002@s.whatsapp.net", "hi")).resolves.toBe("m1");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("the Cloud API sender refuses an unlisted recipient without a network call", async () => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "910000000002";
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 }));
    const sender = createCloudSender(
      { graphVersion: "v21.0", phoneNumberId: "123", accessToken: "test-token" } as never,
      fetchImpl as unknown as typeof fetch,
    );
    expect((await sender.sendText("918888800000", "hi")).ok).toBe(false);
    expect((await sender.sendImage!("918888800000", Buffer.from("png"))).ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await sender.sendText("910000000002", "hi")).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("WHATSAPP_TEST_ALLOWLIST: a Cloud API reply to the inbound sender (8-Oct-2026)", () => {
  const env = { WHATSAPP_TEST_ALLOWLIST: "910000000002" };
  const UNLISTED = "918888800000";
  const OTHER = "917777700000";
  const ok = () => new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 });
  const config = { graphVersion: "v21.0", phoneNumberId: "123", accessToken: "test-token" } as never;

  it("a reply to the inbound sender is allowed although the sender is not listed", () => {
    const reply = inboundReply(`+${UNLISTED}`)!;
    expect(reply.sender).toBe(UNLISTED);
    expect(whatsappRecipientAllowed(UNLISTED, env, reply)).toBe(true);
    expect(checkWhatsappRecipient(UNLISTED, "test", env, reply)).toBe(true);
  });

  it("a reply context aimed at a different recipient is refused", () => {
    const reply = inboundReply(UNLISTED)!;
    expect(whatsappRecipientAllowed(OTHER, env, reply)).toBe(false);
    expect(whatsappRecipientAllowed("120363000000-1600000000@g.us", env, reply)).toBe(false);
    expect(checkWhatsappRecipient(OTHER, "test", env, reply)).toBe(false);
  });

  it("only inboundReply() makes a reply context: a look-alike object claims nothing", () => {
    const forged = { sender: UNLISTED } as never;
    expect(whatsappRecipientAllowed(UNLISTED, env, forged)).toBe(false);
    expect(inboundReply("120363000000-1600000000@g.us")).toBeUndefined();
  });

  it("the Cloud API sender: replies to its bound sender go out, everything else stays fenced", async () => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "910000000002";
    const fetchImpl = vi.fn(async () => ok());
    const replying = createCloudSender(config, fetchImpl as unknown as typeof fetch, { replyTo: inboundReply(UNLISTED)! });
    expect((await replying.sendText(OTHER, "hi")).ok).toBe(false);
    expect((await replying.sendImage!(OTHER, Buffer.from("png"))).ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await replying.sendText(UNLISTED, "hi")).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // A proactive Cloud API send (no reply context) to the same unlisted number is refused.
    const proactive = createCloudSender(config, fetchImpl as unknown as typeof fetch);
    expect((await proactive.sendText(UNLISTED, "hi")).ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("Baileys and groups stay fenced as today: the Baileys sender takes no reply context", async () => {
    process.env.WHATSAPP_TEST_ALLOWLIST = "910000000002";
    const sendMessage = vi.fn(async () => ({ key: { id: "m1" } }));
    const inst = { state: { status: "connected", socket: { sendMessage } } } as unknown as WhatsAppInstance;
    const close = openInboundExchange(UNLISTED);
    try {
      await expect(sendText(inst, `${UNLISTED}@s.whatsapp.net`, "hi")).rejects.toThrow(/WHATSAPP_TEST_ALLOWLIST/);
      await expect(sendText(inst, "120363000000-1600000000@g.us", "hi")).rejects.toThrow(/WHATSAPP_TEST_ALLOWLIST/);
    } finally {
      close();
    }
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("an open inbound exchange yields a reply context for that number only, until closed or expired", () => {
    let t = 1_000;
    const now = () => t;
    expect(openInboundReply(UNLISTED, now)).toBeUndefined();
    const close = openInboundExchange(`+${UNLISTED}`, now);
    expect(openInboundReply(UNLISTED, now)?.sender).toBe(UNLISTED);
    expect(openInboundReply(OTHER, now)).toBeUndefined();
    close();
    expect(openInboundReply(UNLISTED, now)).toBeUndefined();

    openInboundExchange(UNLISTED, now);
    t += INBOUND_EXCHANGE_TTL_MS + 1;
    expect(openInboundReply(UNLISTED, now)).toBeUndefined();
  });
});
