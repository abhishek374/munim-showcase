/**
 * Relay of unknown senders to d2c (d2c-relay.ts) and the d2c link end to end
 * through the DM handler. Same boundary fakes as dm-brand-routing.test.ts
 * (copied: vi.mock is per file) — no database, no Gemini, no WhatsApp, no d2c:
 * the relay's fetch is a fake, and so is the sender.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Boundary fakes ────────────────────────────────────────────────────────────
// Declared with `var` so the vi.mock factories below — which vitest hoists
// above these lines — can close over them without hitting the TDZ.
//
// Typed as a callable Mock rather than `ReturnType<typeof vi.fn>`: the bare
// return type is the union Mock<Procedure | Constructable>, which TypeScript
// refuses to call.
type AnyMock = ReturnType<typeof vi.fn<(...args: never[]) => unknown>> &
  ((...args: never[]) => unknown);

/* eslint-disable no-var */
var askMock: AnyMock;
var generateContentMock: AnyMock;
var memoryStoreMock: { getUserMemory: AnyMock; clearUserMemory: AnyMock };
var storeMock: {
  appendMessage: AnyMock;
  getMessages: AnyMock;
  getOwnedThread: AnyMock;
  startBackgroundThread: AnyMock;
  updateThreadSummary: AnyMock;
};
/* eslint-enable no-var */

/** vi.fn() with the callable shape the mock factories need. */
const fn = (impl?: (...args: never[]) => unknown): AnyMock =>
  (impl ? vi.fn(impl) : vi.fn()) as AnyMock;

vi.mock("../ask/ask-service.js", () => ({
  ACTIVE_CONTEXT_MAX_ANSWERS: 3,
  askQuestion: (...args: unknown[]) => askMock(...(args as never[])),
  buildActiveContextBlock: (answers: unknown[]) =>
    Array.isArray(answers) && answers.length > 0 ? `ACTIVE CONTEXT (${answers.length})` : undefined,
}));

vi.mock("../ask/conversation-store.js", () => ({
  appendMessage: (...args: unknown[]) => storeMock.appendMessage(...(args as never[])),
  getMessages: (...args: unknown[]) => storeMock.getMessages(...(args as never[])),
  getOwnedThread: (...args: unknown[]) => storeMock.getOwnedThread(...(args as never[])),
  startBackgroundThread: (...args: unknown[]) => storeMock.startBackgroundThread(...(args as never[])),
  updateThreadSummary: (...args: unknown[]) => storeMock.updateThreadSummary(...(args as never[])),
}));

// conversation-memory.ts is REAL here (its batching is part of what this
// suite proves); only the Gemini client behind it is faked. The client module
// throws at import without a key, which is the other reason to mock it.
vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: (...args: unknown[]) => generateContentMock(...(args as never[])) } },
}));

// The persona store imports @workspace/db; faked so the default (un-injected)
// memory/forget commands and the per-ask memory read stay database-free.
var memoryStoreMock: { getUserMemory: AnyMock; clearUserMemory: AnyMock };
vi.mock("../ask/user-memory-store.js", () => ({
  getUserMemory: (...args: unknown[]) => memoryStoreMock.getUserMemory(...(args as never[])),
  clearUserMemory: (...args: unknown[]) => memoryStoreMock.clearUserMemory(...(args as never[])),
  saveUserMemory: vi.fn(async () => undefined),
  markThreadMemoryFolded: vi.fn(async () => undefined),
}));

vi.mock("./identity-store.js", () => ({
  resolveIdentity: vi.fn(async () => null),
  setActiveThread: vi.fn(async () => undefined),
  clearActiveThread: vi.fn(async () => undefined),
}));

const { handleInboundDm } = await import("./dm-handler.js");
const { DM_CONTEXT_KIND } = await import("./dm-core.js");
const { HISTORY_WINDOW, SUMMARY_BATCH_SIZE } = await import("../ask/conversation-memory.js");
import type { InboundTextMessage } from "./inbound-parse.js";
import type { SendTextResult } from "./cloud-client.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

const inbound = (text: string, over: Partial<InboundTextMessage> = {}): InboundTextMessage => ({
  wamid: "wamid.1",
  from: "919876543210",
  phoneNumberId: "PNID",
  timestamp: "1757000000",
  text,
  ...over,
  // After the spread: this fixture is a text message by definition, and
  // Partial<> would otherwise widen `kind` to include undefined.
  kind: "text",
});

const okAnswer = (text: string): Record<string, unknown> => ({
  answer: text,
  failed: false,
  tableData: null,
  chartData: null,
  followUps: [],
});

function fakeSender(): { sent: { to: string; body: string }[]; sendText: (to: string, body: string) => Promise<SendTextResult> } {
  const sent: { to: string; body: string }[] = [];
  return {
    sent,
    async sendText(to, body) {
      sent.push({ to, body });
      return { ok: true, wamid: `wamid.out.${sent.length}` };
    },
  };
}

/**
 * A sender that also implements the optional `sendImage` — most tests use
 * the plain `fakeSender()` above, which correctly lacks it (CloudSender's
 * `sendImage` is optional, and plenty of real senders in this suite predate
 * it); this one is for the specific tests proving the image branch.
 */
function fakeSenderWithImage(imageResult: SendTextResult = { ok: true, wamid: "wamid.img.1" }): {
  sent: { to: string; body: string }[];
  sentImages: { to: string; caption: string | undefined }[];
  sendText: (to: string, body: string) => Promise<SendTextResult>;
  sendImage: (to: string, image: Buffer, caption?: string) => Promise<SendTextResult>;
} {
  const sent: { to: string; body: string }[] = [];
  const sentImages: { to: string; caption: string | undefined }[] = [];
  return {
    sent,
    sentImages,
    async sendText(to, body) {
      sent.push({ to, body });
      return { ok: true, wamid: `wamid.out.${sent.length}` };
    },
    async sendImage(to, _image, caption) {
      sentImages.push({ to, caption });
      return imageResult;
    },
  };
}


import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
const { getBrand } = await import("../../lib/brand-profile.js");
const { resetBrandCache } = await import("../../lib/brand-profile.js");
const { NOT_LINKED_REPLY, _resetNotLinkedForTest } = await import("../whatsapp/brand-routing.js");

const ROOT = mkdtempSync(path.join(tmpdir(), "munim-wa-brands-"));
for (const [id, name] of [["t_pilot", "PilotStore"], ["t_other", "Other Brand"]] as const) {
  mkdirSync(path.join(ROOT, id), { recursive: true });
  writeFileSync(path.join(ROOT, id, "brand.json"), JSON.stringify({ version: 1, brand_id: id, display_name: name, stores: [{ id: "web", name: "Online store", type: "online" }] }));
}
const savedEnv = { ...process.env };
beforeAll(() => {
  process.env["MUNIM_BRANDS_ROOT"] = ROOT;
  delete process.env["MUNIM_BRAND_DIR"];
  resetBrandCache();
});
afterAll(() => {
  process.env = savedEnv;
  resetBrandCache();
});

const IDENTITY = { identityId: "identity-1", userId: "anurag", phone: "919876543210", activeThreadId: null as string | null, lastMessageAt: null as Date | null };
/** user → users.brand_id, as the database holds it. */
const USER_BRAND: Record<string, string | null> = { anurag: "t_pilot", other: "t_other", demoUser: null, gone: "t_removed" };
const resolveBrand = async (userId: string) => {
  const { brandForUser } = await import("../../lib/brand-context.js");
  return brandForUser(USER_BRAND[userId]);
};

beforeEach(() => {
  _resetNotLinkedForTest();
  // The brand the answer was computed as, recorded at the moment askQuestion runs.
  askMock = fn(async () => okAnswer(`Answer for ${getBrand()?.brand.display_name ?? "the demo"}.`));
  generateContentMock = fn(async () => ({ text: "summary" }));
  memoryStoreMock = { getUserMemory: fn(async () => null), clearUserMemory: fn(async () => undefined) };
  storeMock = {
    appendMessage: fn(async () => ({ id: "msg-1" })),
    getMessages: fn(async () => []),
    getOwnedThread: fn(async () => undefined),
    startBackgroundThread: fn(async () => ({ id: "thread-new", summary: null, summarizedMessageCount: 0 })),
    updateThreadSummary: fn(async () => undefined),
  };
});


const { createRelay, _resetRelayLimitForTest } = await import("./d2c-relay.js");
const { d2cVerifyCode } = await import("./dm-core.js");
const { applyLink } = await import("./link-service.js");
import type { LinkStore } from "./link-service.js";

/** A fake d2c inbound: records what it was sent, answers `verified`. */
function fakeD2c(verified: boolean, status = 200) {
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ verified }), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, relay: createRelay({ config: { url: "https://d2c-dev.example/api/whatsapp/inbound", secret: "relay-secret" }, fetchImpl }) };
}

describe("an unknown sender's text is relayed to d2c", () => {
  beforeEach(() => _resetRelayLimitForTest());

  it("relays from, to and the text with the bearer; a verified hi gets no 'not linked' reply", async () => {
    const d2c = fakeD2c(true);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("hi, code K7M2QX", { toNumber: "+1 555-010-0001" }), { sender, resolveIdentity: async () => null, resolveBrand, relayUnknown: d2c.relay });
    expect(out).toEqual({ kind: "relayed", verified: true });
    expect(d2c.calls).toEqual([{ url: "https://d2c-dev.example/api/whatsapp/inbound", auth: "Bearer relay-secret", body: { from: "919876543210", to: "15550100001", text: "hi, code K7M2QX" } }]);
    expect(sender.sent).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("while the relay is in flight the sender has an open inbound exchange (d2c's /link reply), closed after", async () => {
    const { openInboundReply } = await import("../../lib/delivery-gate.js");
    let during: string | undefined;
    const relay = async () => {
      during = openInboundReply("+91 98765 43210")?.sender;
      expect(openInboundReply("917777700000")).toBeUndefined();
      return { verified: true };
    };
    const out = await handleInboundDm(inbound("hi"), { sender: fakeSender(), resolveIdentity: async () => null, resolveBrand, relayUnknown: relay });
    expect(out).toEqual({ kind: "relayed", verified: true });
    expect(during).toBe("919876543210");
    expect(openInboundReply("919876543210")).toBeUndefined();
  });

  it("a hi d2c does not verify falls through to today's behaviour (one 'not linked' reply, nothing computed)", async () => {
    const d2c = fakeD2c(false);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("hi"), { sender, resolveIdentity: async () => null, resolveBrand, relayUnknown: d2c.relay });
    expect(out).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(d2c.calls).toHaveLength(1);
    expect(sender.sent).toEqual([{ to: "919876543210", body: NOT_LINKED_REPLY }]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("d2c refusing (bad secret: 401) or the relay being off is today's behaviour too", async () => {
    const refused = fakeD2c(true, 401);
    const out = await handleInboundDm(inbound("hi"), { sender: fakeSender(), resolveIdentity: async () => null, resolveBrand, relayUnknown: refused.relay });
    expect(out).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    let fetched = 0;
    const off = createRelay({ config: null, fetchImpl: (async () => { fetched++; return new Response("{}"); }) as unknown as typeof fetch });
    expect(await off({ from: "919876543210", text: "hi" })).toBeNull();
    // The default (env unset in tests) is off as well.
    const sender = fakeSender();
    _resetNotLinkedForTest();
    expect(await handleInboundDm(inbound("hi"), { sender, resolveIdentity: async () => null, resolveBrand })).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(fetched).toBe(0);
  });

  it("a known identity is never relayed and is answered as today", async () => {
    const d2c = fakeD2c(true);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("what were sales yesterday"), { sender, resolveIdentity: async () => ({ ...IDENTITY }), resolveBrand, relayUnknown: d2c.relay });
    expect(out).toMatchObject({ kind: "answered" });
    expect(d2c.calls).toHaveLength(0);
    expect(sender.sent.map((s) => s.body).join(" | ")).toContain("Answer for PilotStore.");
  });

  it("a known sender's 'hi, code ABC234' gets the fixed reply, is relayed, and never reaches Ask", async () => {
    const d2c = fakeD2c(true);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("  Hi ,  CODE abc234 "), { sender, resolveIdentity: async () => ({ ...IDENTITY }), resolveBrand, relayUnknown: d2c.relay });
    expect(out).toEqual({ kind: "command", command: "d2c-verify" });
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.to).toBe("919876543210");
    expect(sender.sent[0]!.body).toMatch(/^👋 Hi, I'm PilotStore's analytics agent — you're connected\.\nAsk me anything about your store in plain English: [^\n]+\n\nTry one of these:\n• /);
    expect(sender.sent[0]!.body).not.toMatch(/munim/i);
    expect(d2c.calls).toHaveLength(1);
    expect(d2c.calls[0]!.body).toMatchObject({ from: "919876543210", text: "  Hi ,  CODE abc234 " });
  });

  // d2c's /link callback, as the route decides: welcome only when the inbound
  // handler has not already sent it in this exchange (link-routes.ts).
  function linkCallback(sender: ReturnType<typeof fakeSender>) {
    return async (req: { from: string }) => {
      const { connectedSentInExchange } = await import("../../lib/delivery-gate.js");
      if (!connectedSentInExchange(req.from)) await sender.sendText(req.from, "welcome from /link");
      return { verified: true };
    };
  }

  it("a known sender's verification exchange sends exactly one welcome (8-Oct-2026: it was sent twice)", async () => {
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("hi, code 7Z6ZHF"), { sender, resolveIdentity: async () => ({ ...IDENTITY }), resolveBrand, relayUnknown: linkCallback(sender) });
    expect(out).toEqual({ kind: "command", command: "d2c-verify" });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.body).toMatch(/^👋 Hi, I'm PilotStore's analytics agent — you're connected\./);
  });

  it("an unknown sender's first link sends exactly one welcome (from /link)", async () => {
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("hi, code 7Z6ZHF"), { sender, resolveIdentity: async () => null, resolveBrand, relayUnknown: linkCallback(sender) });
    expect(out).toEqual({ kind: "relayed", verified: true });
    expect(sender.sent).toEqual([{ to: "919876543210", body: "welcome from /link" }]);
  });

  it("an unknown sender's 'hi, code ABC234' is relayed as before", async () => {
    const d2c = fakeD2c(false);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("hi, code ABC234"), { sender, resolveIdentity: async () => null, resolveBrand, relayUnknown: d2c.relay });
    expect(out).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(d2c.calls).toHaveLength(1);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("a real question with the word 'code' still goes to Ask, not relayed", async () => {
    const d2c = fakeD2c(true);
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("sales for discount code GG100"), { sender, resolveIdentity: async () => ({ ...IDENTITY }), resolveBrand, relayUnknown: d2c.relay });
    expect(out).toMatchObject({ kind: "answered" });
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(d2c.calls).toHaveLength(0);
  });

  it("d2cVerifyCode matches only d2c's format: case and spacing vary, nothing else", () => {
    expect(d2cVerifyCode("hi, code 7Z6ZHF")).toBe("7Z6ZHF");
    expect(d2cVerifyCode("HI,code   7z6zhf")).toBe("7Z6ZHF");
    expect(d2cVerifyCode("hi")).toBeNull();
    expect(d2cVerifyCode("hi, code ABC10O")).toBeNull(); // 1, 0, O are not in the alphabet
    expect(d2cVerifyCode("hi, code ABC2345")).toBeNull();
    expect(d2cVerifyCode("hello, code ABC234")).toBeNull();
    expect(d2cVerifyCode("hi, code ABC234 sales yesterday")).toBeNull();
    expect(d2cVerifyCode("sales for discount code GG1002")).toBeNull();
  });

  it("a d2c that is still booting (timeout or 502) is retried once and the hi still links (24-Nov-2026)", async () => {
    for (const first of ["timeout", 502] as const) {
      _resetRelayLimitForTest();
      let n = 0;
      const waits: number[] = [];
      const fetchImpl = (async () => {
        n++;
        if (n === 1) {
          if (first === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
          return new Response("bad gateway", { status: 502 });
        }
        return new Response(JSON.stringify({ verified: true }), { status: 200 });
      }) as unknown as typeof fetch;
      const relay = createRelay({ config: { url: "https://d2c.example/in", secret: "s" }, fetchImpl, sleep: async (ms) => void waits.push(ms) });
      expect(await relay({ from: "919876543210", text: "hi" })).toEqual({ verified: true });
      expect(n).toBe(2);
      expect(waits).toHaveLength(1);
    }
  });

  it("a refusal (401) is not retried, and two failures give up", async () => {
    let n = 0;
    const refused = createRelay({ config: { url: "https://d2c.example/in", secret: "s" }, sleep: async () => undefined, fetchImpl: (async () => { n++; return new Response("no", { status: 401 }); }) as unknown as typeof fetch });
    expect(await refused({ from: "919876543210", text: "hi" })).toBeNull();
    expect(n).toBe(1);
    let m = 0;
    const down = createRelay({ config: { url: "https://d2c.example/in", secret: "s" }, sleep: async () => undefined, fetchImpl: (async () => { m++; throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    expect(await down({ from: "919876543211", text: "hi" })).toBeNull();
    expect(m).toBe(2);
  });

  it("one sender is relayed at most 10 times an hour", async () => {
    const d2c = fakeD2c(false);
    for (let i = 0; i < 12; i++) await d2c.relay({ from: "919876543210", text: "hi" });
    expect(d2c.calls).toHaveLength(10);
  });
});

describe("tenancy: a number linked from organisation A is only ever answered as A", () => {
  it("link for PilotStore, a refused attempt from the other brand, then the DM answers as PilotStore", async () => {
    const identities = new Map<string, { id: string; userId: string; enabled: boolean }>();
    const userBrand = new Map<string, string | null>();
    let n = 0;
    const store: LinkStore = {
      consumeNonce: async () => true,
      upsertUserByEmail: async (email) => { const id = `u:${email}`; if (!userBrand.has(id)) userBrand.set(id, null); return id; },
      assignBrand: async (u, b) => { const cur = userBrand.get(u); if (cur && cur !== b) return false; userBrand.set(u, b); return true; },
      identityByPhone: async (phone) => { const i = identities.get(phone); return i ? { ...i, userBrand: userBrand.get(i.userId) ?? null } : null; },
      upsertIdentity: async ({ userId, phone }) => { identities.set(phone, { id: identities.get(phone)?.id ?? `wi${++n}`, userId, enabled: true }); },
      disableIdentity: async (id) => { for (const i of identities.values()) if (i.id === id) i.enabled = false; },
    };
    const base = { v: 1 as const, iss: "munim-d2c" as const, typ: "wa-link" as const, aud: "x", action: "link" as const, phone: "919876543210", label: null, member: null, iat: 0, exp: 60 };
    expect(await applyLink({ ...base, org_id: "org_a", brand_id: "t_pilot", nonce: "n-aaaaaaaa" }, store, new Date())).toMatchObject({ ok: true, changed: true });
    expect(await applyLink({ ...base, org_id: "org_b", brand_id: "t_other", nonce: "n-bbbbbbbb" }, store, new Date())).toEqual({ ok: false, status: 409, code: "number_taken" });

    const resolveIdentity = async (phone: string) => {
      const i = identities.get(phone);
      return i?.enabled ? { identityId: i.id, userId: i.userId, phone, activeThreadId: null, lastMessageAt: null } : null;
    };
    const { brandForUser } = await import("../../lib/brand-context.js");
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("what were sales yesterday"), { sender, resolveIdentity, resolveBrand: async (u) => brandForUser(userBrand.get(u)) });
    expect(out).toMatchObject({ kind: "answered" });
    const text = sender.sent.map((s) => s.body).join(" | ");
    expect(text).toContain("Answer for PilotStore.");
    expect(text).not.toContain("Other Brand");
  });
});
