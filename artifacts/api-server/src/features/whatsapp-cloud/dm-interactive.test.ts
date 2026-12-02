/**
 * The DM handler's clickable follow-ups and capability-driven introductions,
 * end to end with fakes (same boundary mocks as dm-handler.test.ts: no
 * database, no Gemini, no network).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type AnyMock = ReturnType<typeof vi.fn<(...args: never[]) => unknown>> & ((...args: never[]) => unknown);

/* eslint-disable no-var */
var askMock: AnyMock;
var storeMock: { appendMessage: AnyMock; getMessages: AnyMock; getOwnedThread: AnyMock; startBackgroundThread: AnyMock; updateThreadSummary: AnyMock };
/* eslint-enable no-var */

const fn = (impl?: (...args: never[]) => unknown): AnyMock => (impl ? vi.fn(impl) : vi.fn()) as AnyMock;

vi.mock("../ask/ask-service.js", () => ({
  ACTIVE_CONTEXT_MAX_ANSWERS: 3,
  askQuestion: (...args: unknown[]) => askMock(...(args as never[])),
  buildActiveContextBlock: () => undefined,
}));
vi.mock("../ask/conversation-store.js", () => ({
  appendMessage: (...args: unknown[]) => storeMock.appendMessage(...(args as never[])),
  getMessages: (...args: unknown[]) => storeMock.getMessages(...(args as never[])),
  getOwnedThread: (...args: unknown[]) => storeMock.getOwnedThread(...(args as never[])),
  startBackgroundThread: (...args: unknown[]) => storeMock.startBackgroundThread(...(args as never[])),
  updateThreadSummary: (...args: unknown[]) => storeMock.updateThreadSummary(...(args as never[])),
}));
vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn(async () => ({ text: "" })) } } }));
vi.mock("../ask/user-memory-store.js", () => ({
  getUserMemory: vi.fn(async () => null),
  clearUserMemory: vi.fn(async () => undefined),
  saveUserMemory: vi.fn(async () => undefined),
  markThreadMemoryFolded: vi.fn(async () => undefined),
}));
vi.mock("./identity-store.js", () => ({
  resolveIdentity: vi.fn(async () => null),
  setActiveThread: vi.fn(async () => undefined),
  clearActiveThread: vi.fn(async () => undefined),
}));
// The one starter source both greetings read (welcome.ts greetingExamples).
vi.mock("../ask/preset-questions.js", () => ({
  presetQuestions: () => ["Which categories led net sales last week?", "What was the return rate last month?", "Which products had the most discount last month?"],
}));

const { handleInboundDm } = await import("./dm-handler.js");
const { parseDmCommand, isCapabilitiesQuestion, GREETING_TEXT } = await import("./dm-core.js");
const { capabilityAreas, capabilitySentence, capabilitySuggestions } = await import("../ask/capability-honesty.js");
const { parseCapabilities } = await import("../../lib/capabilities.js");
const FIXTURE: unknown = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8"),
);
import type { InboundTextMessage } from "./inbound-parse.js";
import type { SendTextResult } from "./cloud-client.js";
import type { InteractivePayload } from "./interactive.js";

const NOW = new Date("2026-10-04T12:00:00Z");
const FRESH_TS = String(Math.floor(NOW.getTime() / 1000) - 30);
const STALE_TS = String(Math.floor(NOW.getTime() / 1000) - 25 * 3600);

const inbound = (text: string, over: Partial<InboundTextMessage> = {}): InboundTextMessage => ({
  wamid: "wamid.1",
  from: "919876543210",
  phoneNumberId: "PNID",
  timestamp: FRESH_TS,
  text,
  ...over,
  kind: "text",
});

const IDENTITY = {
  identityId: "identity-1",
  userId: "user-1",
  phone: "919876543210",
  activeThreadId: "thread-1" as string | null,
  lastMessageAt: new Date("2026-10-04T11:55:00Z") as Date | null,
};

function sender(interactiveResult: SendTextResult = { ok: true, wamid: "wamid.i" }) {
  const texts: string[] = [];
  const interactive: InteractivePayload[] = [];
  return {
    texts,
    interactive,
    async sendText(_to: string, body: string): Promise<SendTextResult> {
      texts.push(body);
      return { ok: true, wamid: `wamid.t${texts.length}` };
    },
    async sendInteractive(_to: string, payload: InteractivePayload): Promise<SendTextResult> {
      interactive.push(payload);
      return interactiveResult;
    },
  };
}

const ANSWER = {
  answer: "Net sales over the last 7 days were ₹4.15L, led by DIY kits.",
  failed: false,
  tableData: null,
  chartData: null,
  followUps: ["Which DIY kit SKUs sold most last week?", "How did DIY kits do the week before?"],
};

const deps = (s: ReturnType<typeof sender>, extra: Record<string, unknown> = {}) => ({
  sender: s,
  resolveIdentity: async () => ({ ...IDENTITY }),
  now: () => NOW,
  loadDurableMemory: async () => undefined,
  foldThreadMemory: () => undefined,
  brandIntro: () => null,
  ...extra,
});

beforeEach(() => {
  askMock = fn(async () => ({ ...ANSWER }));
  storeMock = {
    appendMessage: fn(async () => ({ id: "m" })),
    getMessages: fn(async () => []),
    getOwnedThread: fn(async () => ({ id: "thread-1", summary: null, summarizedMessageCount: 0 })),
    startBackgroundThread: fn(async () => ({ id: "thread-new", summary: null, summarizedMessageCount: 0 })),
    updateThreadSummary: fn(async () => undefined),
  };
});

describe("follow-ups as an interactive list", () => {
  it("sends the answer text as today, then the follow-ups as a list (no 'You could ask' block)", async () => {
    const s = sender();
    const out = await handleInboundDm(inbound("top categories last 7 days"), deps(s));
    expect(out).toMatchObject({ kind: "answered", parts: 2 });
    expect(s.texts.join("\n")).toContain("₹4.15L");
    expect(s.texts.join("\n")).not.toContain("You could ask");
    expect(s.interactive).toHaveLength(1);
    expect(s.interactive[0]!.type).toBe("list");
    const rows = (s.interactive[0] as Extract<InteractivePayload, { type: "list" }>).action.sections[0]!.rows;
    expect(rows.map((r) => r.id)).toEqual(ANSWER.followUps.map((q) => `q:${q}`));
  });

  it("falls back to plain text outside the 24-hour window", async () => {
    const s = sender();
    await handleInboundDm(inbound("top categories", { timestamp: STALE_TS }), deps(s));
    expect(s.interactive).toHaveLength(0);
    expect(s.texts.join("\n")).toContain("You could ask");
  });

  it("falls back to plain text when the interactive send fails", async () => {
    const s = sender({ ok: false, error: "(#131009) Parameter value is not valid" });
    const out = await handleInboundDm(inbound("top categories"), deps(s));
    expect(s.interactive).toHaveLength(1);
    expect(s.texts.at(-1)).toContain("You could ask");
    expect(out).toMatchObject({ kind: "answered", parts: 2 });
  });

  it("sends reply buttons when the answer ends by asking the owner to choose", async () => {
    askMock = fn(async () => ({ ...ANSWER, answer: "Net sales were ₹4.15L. Did you mean net sales or gross sales?" }));
    const s = sender();
    await handleInboundDm(inbound("sales last week"), deps(s));
    expect(s.interactive[0]).toMatchObject({
      type: "button",
      action: { buttons: [{ reply: { id: "a:Net sales", title: "Net sales" } }, { reply: { id: "a:Gross sales", title: "Gross sales" } }] },
    });
    // Only one interactive message per answer; the follow-ups stay as text.
    expect(s.texts.join("\n")).toContain("You could ask");
  });

  it("a tapped row is answered as that question, on the same thread", async () => {
    const s = sender();
    const q = ANSWER.followUps[0]!;
    await handleInboundDm(
      inbound(q, { interactive: { type: "list_reply", id: `q:${q}`, title: "Which DIY kit SKUs…" } }),
      deps(s),
    );
    expect(askMock).toHaveBeenCalledTimes(1);
    const [asked, opts] = askMock.mock.calls[0] as unknown as [string, { threadId: string }];
    expect(asked).toBe(q);
    expect(opts.threadId).toBe("thread-1");
  });
});

// ── Capability-driven introductions ─────────────────────────────────────────

const caps = parseCapabilities(FIXTURE);
const storeIntro = () => ({
  brandName: "web",
  sentence: capabilitySentence(caps, "web")!,
  suggestions: capabilitySuggestions(caps),
});

describe("'do you have access' and greetings come from capabilities.json", () => {
  it("recognises the access question and leaves data questions to the planner", () => {
    expect(parseDmCommand("Hi, do you have access to web?")).toBe("capabilities");
    expect(parseDmCommand("what can you see")).toBe("capabilities");
    expect(parseDmCommand("What data do you have?")).toBe("capabilities");
    expect(isCapabilitiesQuestion("can you see sales last week")).toBe(false);
    expect(parseDmCommand("what were the top categories by net sales over the last 7 days")).toBeNull();
    expect(parseDmCommand("hi")).toBe("greeting");
  });

  it("answers the access question with only what the brand has, then suggestions as a list", async () => {
    const s = sender();
    const out = await handleInboundDm(inbound("Hi, do you have access to web?"), deps(s, { brandIntro: storeIntro }));
    expect(out).toEqual({ kind: "command", command: "capabilities" });
    expect(askMock).not.toHaveBeenCalled();
    const text = s.texts[0]!;
    expect(text).toMatch(/^Yes — I have pilotstore's online store data: orders and net sales, products and categories, customers \(new and repeat\), discounts/);
    expect(text).toMatch(/I can't see stock levels/);
    expect(text).not.toMatch(/I have[^.]*(inventory|session|stock)/i);
    expect(s.interactive[0]!.type).toBe("list");
  });

  it("legacy mode sends the access question to the planner, as before", async () => {
    const s = sender();
    await handleInboundDm(inbound("do you have access to web"), deps(s));
    expect(askMock).toHaveBeenCalledTimes(1);
  });

});

// ── The one standard greeting (8-Oct-2026) ──────────────────────────────────

const brandIntro = () => ({ ...storeIntro(), areas: capabilityAreas(caps) });
type ListPayload = Extract<InteractivePayload, { type: "list" }>;
const rowQuestions = (p: InteractivePayload) => (p as ListPayload).action.sections[0]!.rows.map((r) => r.description);

describe("the standard greeting", () => {
  it("a plain 'hi' in brand mode is the 'welcome back' greeting: one list message, no 'connected', no Munim", async () => {
    for (const hi of ["hi", "hello", "hey"]) {
      const s = sender();
      const out = await handleInboundDm(inbound(hi), deps(s, { brandIntro }));
      expect(out).toEqual({ kind: "command", command: "greeting" });
      expect(askMock).not.toHaveBeenCalled();
      expect(s.texts).toHaveLength(0);
      expect(s.interactive).toHaveLength(1);
      const body = (s.interactive[0] as ListPayload).body.text;
      expect(body).toMatch(/^👋 Welcome back — I'm pilotstore's analytics agent\.\n/);
      expect(body).not.toMatch(/connected|munim/i);
      expect(body).not.toMatch(/traffic|inventory|stock|drops/);
      expect(body).not.toMatch(/\d/); // no figures; no freshness in this suite, so no date either
    }
  });

  it("outside the service window it is one text with the starters as bullets", async () => {
    const s = sender();
    await handleInboundDm(inbound("hi", { timestamp: STALE_TS }), deps(s, { brandIntro }));
    expect(s.interactive).toHaveLength(0);
    expect(s.texts).toHaveLength(1);
    expect(s.texts[0]).toMatch(/^👋 Welcome back — I'm pilotstore's analytics agent\./);
    expect(s.texts[0]).toContain("Try one of these:\n• Which categories led net sales last week?\n");
    expect(s.texts[0]).not.toMatch(/munim/i);
  });

  it("the connect welcome ('hi, code …') says 'you're connected' and uses the same starters as a plain 'hi'", async () => {
    const connect = sender();
    const out = await handleInboundDm(inbound("hi, code K7M2QX"), deps(connect, { brandIntro, relayUnknown: async () => null }));
    expect(out).toEqual({ kind: "command", command: "d2c-verify" });
    expect(connect.interactive).toHaveLength(1);
    expect((connect.interactive[0] as ListPayload).body.text).toMatch(/^👋 Hi, I'm .+'s analytics agent — you're connected\./);
    const back = sender();
    await handleInboundDm(inbound("hi"), deps(back, { brandIntro }));
    expect(rowQuestions(connect.interactive[0]!)).toEqual(rowQuestions(back.interactive[0]!));
    expect(rowQuestions(back.interactive[0]!)).toEqual([
      "Which categories led net sales last week?",
      "What was the return rate last month?",
      "Which products had the most discount last month?",
    ]);
  });

  it("legacy mode keeps its greeting text exactly", async () => {
    const s = sender();
    await handleInboundDm(inbound("hi"), deps(s));
    expect(s.texts).toEqual([GREETING_TEXT]);
    expect(s.interactive).toHaveLength(0);
  });
});
