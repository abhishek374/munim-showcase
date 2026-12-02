/**
 * End-to-end routing through the DM handler, with fakes for every boundary.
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

const IDENTITY = {
  identityId: "identity-1",
  userId: "user-1",
  phone: "919876543210",
  activeThreadId: null as string | null,
  lastMessageAt: null as Date | null,
};

beforeEach(() => {
  askMock = fn(async () => okAnswer("Revenue was ₹4.2L."));
  generateContentMock = fn(async () => ({ text: "rolled-up summary" }));
  memoryStoreMock = {
    getUserMemory: fn(async () => null),
    clearUserMemory: fn(async () => undefined),
  };
  storeMock = {
    appendMessage: fn(async () => ({ id: "msg-1" })),
    getMessages: fn(async () => []),
    getOwnedThread: fn(async () => undefined),
    startBackgroundThread: fn(async () => ({
      id: "thread-new",
      summary: null,
      summarizedMessageCount: 0,
    })),
    updateThreadSummary: fn(async () => undefined),
  };
});

// ── Q6: unknown numbers ───────────────────────────────────────────────────────

describe("unrecognised sender (Q6 conservative default)", () => {
  it("sends NOTHING and never reaches the LLM", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("what was revenue yesterday"), {
      sender,
      resolveIdentity: async () => null,
    });

    expect(outcome).toEqual({ kind: "ignored", reason: "not-allowlisted" });
    // Both assertions matter: no reply (the open-question default) AND no
    // Gemini call (D3 — an unmapped number never reaches the LLM).
    expect(sender.sent).toEqual([]);
    expect(askMock).not.toHaveBeenCalled();
  });

  it("treats a lookup failure as an error, not as a rejected sender", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("hi"), {
      sender,
      resolveIdentity: async () => {
        throw new Error("connection terminated");
      },
    });
    // A database outage logged as "unrecognised number" would make an
    // infrastructure problem look like an access-control event.
    expect(outcome).toEqual({ kind: "failed", reason: "identity-lookup-failed" });
    expect(sender.sent).toEqual([]);
  });
});

// ── Routing a recognised sender ───────────────────────────────────────────────

describe("recognised sender", () => {
  it("asks scoped to the user, in a NEW background thread on the first message", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("what was revenue yesterday"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered", threadId: "thread-new" });

    // The thread is created for THIS user and tagged so the web history rail
    // filter (Q7) can exclude it.
    expect(storeMock.startBackgroundThread).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({ kind: DM_CONTEXT_KIND }),
      "what was revenue yesterday",
    );

    // The question reaches the real engine with the thread attached.
    expect(askMock).toHaveBeenCalledTimes(1);
    const [question, opts] = askMock.mock.calls[0]!;
    expect(question).toBe("what was revenue yesterday");
    expect(opts).toMatchObject({ threadId: "thread-new", destination: "none" });

    expect(sender.sent.map((s) => s.to)).toEqual(["919876543210"]);
    // Rendered through render.ts, which bolds rupee figures for WhatsApp.
    expect(sender.sent[0]!.body).toContain("Revenue was *₹4.2L*.");
  });

  it("persists the question BEFORE the answer, and the answer after", async () => {
    await handleInboundDm(inbound("q"), { sender: fakeSender(), resolveIdentity: async () => ({ ...IDENTITY }) });

    const roles = storeMock.appendMessage.mock.calls.map((c) => (c[1] as { role: string }).role);
    // Question first: a thread that lost the question is unrecoverable, one
    // holding a question with no reply is fine.
    expect(roles).toEqual(["user", "munim"]);
    const userCallOrder = storeMock.appendMessage.mock.invocationCallOrder[0]!;
    expect(userCallOrder).toBeLessThan(askMock.mock.invocationCallOrder[0]!);
  });

  it("continues the pointed-at thread and carries prior answers as active context", async () => {
    storeMock.getOwnedThread = fn(async () => ({
      id: "thread-existing",
      summary: null,
      summarizedMessageCount: 0,
    }));
    storeMock.getMessages = fn(async () => [
      { id: "m1", role: "user", text: "revenue yesterday", answer: null, attachments: [] },
      { id: "m2", role: "munim", text: "₹4.2L", answer: { answer: "₹4.2L" }, attachments: [] },
    ]);

    await handleInboundDm(inbound("and last week?"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({
        ...IDENTITY,
        activeThreadId: "thread-existing",
        lastMessageAt: new Date(Date.now() - 60_000),
      }),
    });

    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
    const [, opts] = askMock.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(opts["threadId"]).toBe("thread-existing");
    // Both continuity mechanisms are present: the verbatim window and the
    // structured "what we were just looking at" block.
    expect(opts["history"]).toHaveLength(2);
    expect(opts["activeContext"]).toBe("ACTIVE CONTEXT (1)");
  });

  it("starts a fresh thread when the pointer names a thread that is gone", async () => {
    storeMock.getOwnedThread = fn(async () => undefined); // deleted, or not this user's
    await handleInboundDm(inbound("what were todays returns"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "thread-vanished", lastMessageAt: new Date() }),
    });
    expect(storeMock.startBackgroundThread).toHaveBeenCalled();
  });

  it("starts a fresh thread after the idle window", async () => {
    storeMock.getOwnedThread = fn(async () => ({ id: "old", summary: null, summarizedMessageCount: 0 }));
    await handleInboundDm(inbound("what were todays returns"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({
        ...IDENTITY,
        activeThreadId: "old",
        lastMessageAt: new Date(Date.now() - 10_000),
      }),
      idleMs: 1_000,
      // The retired thread's background memory fold does its own ownership
      // read; stubbed here so the assertion below is purely about routing.
      foldThreadMemory: () => undefined,
    });
    expect(storeMock.startBackgroundThread).toHaveBeenCalled();
    // Routing never looked the old thread up — the idle rule decided in code.
    expect(storeMock.getOwnedThread).not.toHaveBeenCalled();
  });

  it("batches the rolling summary: no fold-in call until a full batch has aged out, and nothing dropped meanwhile", async () => {
    const prior = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 === 0 ? "user" : "munim",
        text: `m${i}`,
        answer: null,
        attachments: [],
      }));
    const continuing = async () => ({
      ...IDENTITY,
      activeThreadId: "thread-existing",
      lastMessageAt: new Date(Date.now() - 60_000),
    });
    storeMock.getOwnedThread = fn(async () => ({ id: "thread-existing", summary: null, summarizedMessageCount: 0 }));

    // One short of a full batch: aged out of the window, but not yet folded.
    const justBefore = HISTORY_WINDOW + SUMMARY_BATCH_SIZE - 1;
    storeMock.getMessages = fn(async () => prior(justBefore));
    await handleInboundDm(inbound("q"), { sender: fakeSender(), resolveIdentity: continuing });
    expect(generateContentMock).not.toHaveBeenCalled();
    expect(storeMock.updateThreadSummary).not.toHaveBeenCalled();
    let [, opts] = askMock.mock.calls.at(-1)! as unknown as [string, { history: { text: string }[]; summary?: string }];
    // The aged-out messages are still in the verbatim history.
    expect(opts.history.map((h) => h.text)).toEqual(prior(justBefore).map((m) => m.text));
    expect(opts.summary).toBeUndefined();

    // A full batch pending → ONE call, window snaps back to strict.
    const fullBatch = HISTORY_WINDOW + SUMMARY_BATCH_SIZE;
    storeMock.getMessages = fn(async () => prior(fullBatch));
    await handleInboundDm(inbound("q"), { sender: fakeSender(), resolveIdentity: continuing });
    expect(generateContentMock).toHaveBeenCalledTimes(1);
    expect(storeMock.updateThreadSummary).toHaveBeenCalledWith("thread-existing", "rolled-up summary", SUMMARY_BATCH_SIZE);
    [, opts] = askMock.mock.calls.at(-1)! as unknown as [string, { history: { text: string }[]; summary?: string }];
    expect(opts.history.map((h) => h.text)).toEqual(prior(fullBatch).slice(SUMMARY_BATCH_SIZE).map((m) => m.text));
    expect(opts.summary).toBe("rolled-up summary");
  });

  it("moves the identity's thread pointer after answering", async () => {
    const setActiveThread = vi.fn(async () => undefined);
    await handleInboundDm(inbound("q"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY }),
      setActiveThread,
    });
    expect(setActiveThread).toHaveBeenCalledWith("identity-1", "thread-new");
  });
});

// ── Commands ──────────────────────────────────────────────────────────────────

describe("commands", () => {
  it("`new` clears the pointer without an LLM call or an empty thread", async () => {
    const sender = fakeSender();
    const clearActiveThread = vi.fn(async () => undefined);
    const outcome = await handleInboundDm(inbound("new"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t1", lastMessageAt: new Date() }),
      clearActiveThread,
    });

    expect(outcome).toEqual({ kind: "command", command: "new" });
    expect(clearActiveThread).toHaveBeenCalledWith("identity-1");
    expect(askMock).not.toHaveBeenCalled();
    // No blank thread left behind for someone who resets and never asks.
    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
    expect(sender.sent).toHaveLength(1);
  });

  it("`help` answers from code, not the planner", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("help"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome).toEqual({ kind: "command", command: "help" });
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent[0]!.body).toContain("Send *new*");
  });

  it("a bare greeting introduces the bot from code, not the planner", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("hi"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome).toEqual({ kind: "command", command: "greeting" });
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent[0]!.body).toContain("I'm Munim");
    expect(sender.sent[0]!.body).toContain("How did we do yesterday?");
  });

  it("a garbled greeting typo is not matched — exact-match discipline cuts both ways", async () => {
    await handleInboundDm(inbound("Ho"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    // Falls through to the planner like any other text the code doesn't
    // recognise — this documents the known limitation rather than hiding it.
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it("a question that merely contains a command word is still a question", async () => {
    await handleInboundDm(inbound("what's new in sales this week"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(askMock).toHaveBeenCalledTimes(1);
  });
});

// ── Durable memory (persona) ──────────────────────────────────────────────────

describe("durable memory", () => {
  it("folds the thread being LEFT BEHIND on `new` — once, for that thread, before the pointer drops", async () => {
    const foldThreadMemory = vi.fn();
    const clearActiveThread = vi.fn(async () => undefined);
    await handleInboundDm(inbound("new"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t-old", lastMessageAt: new Date() }),
      clearActiveThread,
      foldThreadMemory,
    });
    expect(foldThreadMemory).toHaveBeenCalledTimes(1);
    expect(foldThreadMemory).toHaveBeenCalledWith("user-1", "t-old");
    expect(foldThreadMemory.mock.invocationCallOrder[0]!).toBeLessThan(clearActiveThread.mock.invocationCallOrder[0]!);
  });

  it("`new` with no active thread has nothing to fold", async () => {
    const foldThreadMemory = vi.fn();
    await handleInboundDm(inbound("new"), { sender: fakeSender(), resolveIdentity: async () => ({ ...IDENTITY }), foldThreadMemory });
    expect(foldThreadMemory).not.toHaveBeenCalled();
  });

  it("folds the retired thread when the idle rule starts a fresh one", async () => {
    const foldThreadMemory = vi.fn();
    await handleInboundDm(inbound("what were todays returns"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t-idle", lastMessageAt: new Date(Date.now() - 10_000) }),
      idleMs: 1_000,
      foldThreadMemory,
    });
    expect(foldThreadMemory).toHaveBeenCalledWith("user-1", "t-idle");
    expect(foldThreadMemory).toHaveBeenCalledTimes(1);
  });

  it("does NOT fold on an ordinary continuing turn — extraction is never per-turn", async () => {
    const foldThreadMemory = vi.fn();
    storeMock.getOwnedThread = fn(async () => ({ id: "t-live", summary: null, summarizedMessageCount: 0 }));
    for (const q of ["q1", "q2", "q3"]) {
      await handleInboundDm(inbound(q), {
        sender: fakeSender(),
        resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t-live", lastMessageAt: new Date() }),
        foldThreadMemory,
      });
    }
    expect(askMock).toHaveBeenCalledTimes(3);
    expect(foldThreadMemory).not.toHaveBeenCalled();
  });

  it("greeting/help never reach a thread, so they can never trigger a fold", async () => {
    const foldThreadMemory = vi.fn();
    for (const t of ["hi", "help"]) {
      await handleInboundDm(inbound(t), {
        sender: fakeSender(),
        resolveIdentity: async () => ({ ...IDENTITY, activeThreadId: "t-old", lastMessageAt: new Date() }),
        foldThreadMemory,
      });
    }
    expect(foldThreadMemory).not.toHaveBeenCalled();
    expect(storeMock.startBackgroundThread).not.toHaveBeenCalled();
  });

  it("carries the durable memory block into the ask when the user has one, and omits it otherwise", async () => {
    await handleInboundDm(inbound("q"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY }),
      loadDurableMemory: async () => "WHAT MUNIM REMEMBERS ABOUT THIS USER\n- Role: founder",
    });
    let [, opts] = askMock.mock.calls.at(-1)! as unknown as [string, Record<string, unknown>];
    expect(opts["durableMemory"]).toContain("Role: founder");

    await handleInboundDm(inbound("q"), {
      sender: fakeSender(),
      resolveIdentity: async () => ({ ...IDENTITY }),
      loadDurableMemory: async () => undefined,
    });
    [, opts] = askMock.mock.calls.at(-1)! as unknown as [string, Record<string, unknown>];
    expect("durableMemory" in opts).toBe(false);
  });

  it("`memory` answers from the stored persona in code — no LLM, no thread", async () => {
    memoryStoreMock.getUserMemory = fn(async () => ({
      persona: { role: "founder", focusStores: ["HSR Layout"], focusTopics: [], preferences: [], notes: [], recentIntents: [] },
      threadsFolded: 2,
      updatedAt: "2026-09-05T00:00:00.000Z",
    }));
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("what do you remember about me?"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome).toEqual({ kind: "command", command: "memory" });
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent[0]!.body).toContain("Role: founder");
    expect(sender.sent[0]!.body).toContain("HSR Layout");
  });

  it("`forget me` clears the persona", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("forget me"), { sender, resolveIdentity: async () => ({ ...IDENTITY }) });
    expect(outcome).toEqual({ kind: "command", command: "forget" });
    expect(memoryStoreMock.clearUserMemory).toHaveBeenCalledWith("user-1");
    expect(sender.sent[0]!.body).toContain("cleared");
  });
});

// ── Table/chart answers as images ──────────────────────────────────────────────

describe("table and chart answers render as an image", () => {
  it("sends an image with the prose as caption, when the sender supports it", async () => {
    askMock = fn(async () => ({
      answer: "Koramangala led.",
      failed: false,
      tableData: [{ store: "Koramangala", sales: 1_600_000 }],
      chartData: null,
      followUps: [],
    }));
    const sender = fakeSenderWithImage();

    const outcome = await handleInboundDm(inbound("which store led"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    expect(sender.sentImages).toHaveLength(1);
    expect(sender.sentImages[0]!.caption).toBe("Koramangala led.");
    // No separate text body for the same content — the image is the answer.
    expect(sender.sent).toEqual([]);
  });

  it("sends follow-ups as a short text message after the image", async () => {
    askMock = fn(async () => ({
      answer: "Koramangala led.",
      failed: false,
      tableData: [{ store: "Koramangala", sales: 1_600_000 }],
      chartData: null,
      followUps: ["What about last week?"],
    }));
    const sender = fakeSenderWithImage();

    await handleInboundDm(inbound("which store led"), { sender, resolveIdentity: async () => ({ ...IDENTITY }) });

    expect(sender.sentImages).toHaveLength(1);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.body).toContain("What about last week?");
  });

  it("falls back to text when the sender has no sendImage", async () => {
    askMock = fn(async () => ({
      answer: "Koramangala led.",
      failed: false,
      tableData: [{ store: "Koramangala", sales: 1_600_000 }],
      chartData: null,
      followUps: [],
    }));
    const sender = fakeSender(); // no sendImage — the plain fake

    const outcome = await handleInboundDm(inbound("which store led"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    expect(sender.sent.length).toBeGreaterThan(0);
    expect(sender.sent[0]!.body).toContain("```"); // the monospace table renderer
  });

  it("falls back to text when the image send itself fails", async () => {
    askMock = fn(async () => ({
      answer: "Koramangala led.",
      failed: false,
      tableData: [{ store: "Koramangala", sales: 1_600_000 }],
      chartData: null,
      followUps: [],
    }));
    const sender = fakeSenderWithImage({ ok: false, error: "upload failed" });

    const outcome = await handleInboundDm(inbound("which store led"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toMatchObject({ kind: "answered" });
    expect(sender.sent.length).toBeGreaterThan(0); // text fallback still reached the user
  });

  it("still renders prose-only answers as text, never as an image", async () => {
    const sender = fakeSenderWithImage();

    await handleInboundDm(inbound("what was revenue"), { sender, resolveIdentity: async () => ({ ...IDENTITY }) });

    expect(sender.sentImages).toEqual([]);
    expect(sender.sent.length).toBeGreaterThan(0);
  });
});

// ── Failure handling ──────────────────────────────────────────────────────────

describe("failures", () => {
  it("replies honestly on a failed ask and does NOT persist the failure as history", async () => {
    askMock = fn(async () => ({ answer: "…", failed: true, failureReason: "planner-timeout" }));
    const sender = fakeSender();

    const outcome = await handleInboundDm(inbound("q"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });

    expect(outcome).toEqual({ kind: "failed", reason: "planner-timeout" });
    expect(sender.sent).toHaveLength(1);
    // The question is stored (recoverable), the failure is not — same rule as
    // the web route, so "I ran into a problem" never becomes a Munim turn the
    // next question has to reason around.
    const roles = storeMock.appendMessage.mock.calls.map((c) => (c[1] as { role: string }).role);
    expect(roles).toEqual(["user"]);
  });

  it("never throws, even when the store blows up mid-turn", async () => {
    storeMock.getMessages = fn(async () => {
      throw new Error("statement timeout");
    });
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("q"), {
      sender,
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    // The webhook has already 200'd by the time this runs; a throw here would
    // be an unhandled rejection with nowhere to go.
    expect(outcome.kind).toBe("failed");
    expect(sender.sent).toHaveLength(1);
  });

  it("stops sending after a failed part rather than delivering (3/3) alone", async () => {
    askMock = fn(async () => okAnswer("x".repeat(9000)));
    const sent: string[] = [];
    let calls = 0;
    const outcome = await handleInboundDm(inbound("q"), {
      sender: {
        async sendText(_to: string, body: string): Promise<SendTextResult> {
          calls += 1;
          if (calls === 2) return { ok: false, error: "rate limited" };
          sent.push(body);
          return { ok: true };
        },
      },
      resolveIdentity: async () => ({ ...IDENTITY }),
    });
    expect(outcome.kind).toBe("answered");
    expect(calls).toBe(2); // stopped, did not attempt part 3
    expect(sent).toHaveLength(1);
  });
});
