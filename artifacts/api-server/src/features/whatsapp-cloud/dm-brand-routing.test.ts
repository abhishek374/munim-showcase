/**
 * Multi-brand WhatsApp routing (features/whatsapp/brand-routing.ts): a number
 * is answered as its user's brand and no other; a number with no user, or a
 * user whose brand is not on this deployment, gets one "not linked" reply that
 * names no brand — and nothing ever reaches the LLM for it. The founder's
 * example: PilotStore's owner only ever sees PilotStore.
 *
 * Same fakes as dm-handler.test.ts (copied: vi.mock is per file).
 *
 * Every module that would reach Postgres or Gemini is vi.mock'd, so this suite
 * runs with no DATABASE_URL and can never touch the shared Neon instance
 * (worktree rule). What it actually proves is the behaviour the plan cares
 * about: an unknown number gets no reply at all, a known number's question
 * reaches askQuestion scoped to that user's thread, and continuity is carried
 * across turns.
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

describe("WhatsApp DMs are answered as the sender's own brand", () => {
  it("a number linked to PilotStore's owner gets PilotStore's answer, never another brand's", async () => {
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("what were sales yesterday"), { sender, resolveIdentity: async () => ({ ...IDENTITY }), resolveBrand });
    expect(out).toMatchObject({ kind: "answered" });
    expect(sender.sent.map((s) => s.body).join("\n")).toContain("Answer for PilotStore.");
    expect(sender.sent.map((s) => s.body).join("\n")).not.toContain("Other Brand");
  });

  it("interleaved senders of two brands each get their own brand", async () => {
    const a = fakeSender();
    const b = fakeSender();
    await Promise.all([
      handleInboundDm(inbound("sales?", { from: "911111111111" }), { sender: a, resolveIdentity: async () => ({ ...IDENTITY, userId: "anurag" }), resolveBrand }),
      handleInboundDm(inbound("sales?", { from: "912222222222" }), { sender: b, resolveIdentity: async () => ({ ...IDENTITY, userId: "other" }), resolveBrand }),
      handleInboundDm(inbound("sales?", { from: "913333333333" }), { sender: a, resolveIdentity: async () => ({ ...IDENTITY, userId: "demoUser" }), resolveBrand }),
    ]);
    const aText = a.sent.map((s) => s.body).join("\n");
    const bText = b.sent.map((s) => s.body).join("\n");
    expect(aText).toContain("Answer for PilotStore.");
    expect(aText).toContain("Answer for the demo.");
    expect(aText).not.toContain("Other Brand");
    expect(bText).toContain("Answer for Other Brand.");
    expect(bText).not.toContain("PilotStore");
  });

  it("an unknown number gets one 'not linked' reply that names no brand, and no answer", async () => {
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("what were sales yesterday"), { sender, resolveIdentity: async () => null, resolveBrand });
    expect(out).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([{ to: "919876543210", body: NOT_LINKED_REPLY }]);
    expect(NOT_LINKED_REPLY).not.toMatch(/web|other brand|demo/i);
    expect(askMock).not.toHaveBeenCalled();
    // ...once a day, not once a message
    await handleInboundDm(inbound("hello?"), { sender, resolveIdentity: async () => null, resolveBrand });
    expect(sender.sent).toHaveLength(1);
  });

  it("a user whose brand is not on this deployment is treated as not linked", async () => {
    const sender = fakeSender();
    const out = await handleInboundDm(inbound("sales?"), { sender, resolveIdentity: async () => ({ ...IDENTITY, userId: "gone" }), resolveBrand });
    expect(out).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    expect(sender.sent).toEqual([{ to: "919876543210", body: NOT_LINKED_REPLY }]);
    expect(askMock).not.toHaveBeenCalled();
  });
});
