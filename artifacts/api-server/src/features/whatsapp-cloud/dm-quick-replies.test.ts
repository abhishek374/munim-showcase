/**
 * WhatsApp quick replies through the real DM handler (WA_QUICK_REPLIES),
 * with Jev mocked: routing before Ask, the instant acknowledgement, the
 * in-flight follow-ups (holding, repeat, queue, cancel), Jev failure →
 * fallback → Ask, and the IST date reply. Every database / Gemini boundary is
 * vi.mock'd as in dm-handler.test.ts.
 */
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
  appendMessage: (...a: unknown[]) => storeMock.appendMessage(...(a as never[])),
  getMessages: (...a: unknown[]) => storeMock.getMessages(...(a as never[])),
  getOwnedThread: (...a: unknown[]) => storeMock.getOwnedThread(...(a as never[])),
  startBackgroundThread: (...a: unknown[]) => storeMock.startBackgroundThread(...(a as never[])),
  updateThreadSummary: (...a: unknown[]) => storeMock.updateThreadSummary(...(a as never[])),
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

const { handleInboundDm } = await import("./dm-handler.js");
const { __resetInFlight, combineCorrection } = await import("./in-flight.js");
const { routeCriteria, scoreMessage } = await import("./quick-router.js");
const { ACK_LIBRARY, HOLDING_LIBRARY, STATIC_LIBRARY } = await import("./quick-replies-library.js");
import type { InboundTextMessage } from "./inbound-parse.js";
import type { RouteCall, RouteInput, RouteScores } from "./quick-router.js";
import type { DmHandlerDeps } from "./dm-handler.js";

const FROM = "919876543210";
let n = 0;
const inbound = (text: string): InboundTextMessage => ({ wamid: `wamid.${++n}`, from: FROM, phoneNumberId: "PNID", timestamp: `${Math.floor(Date.now() / 1000)}`, text, kind: "text" });
const IDENTITY = { identityId: "identity-1", userId: "user-1", phone: FROM, activeThreadId: null as string | null, lastMessageAt: null as Date | null };

function fakeSender() {
  const sent: string[] = [];
  return { sent, async sendText(_to: string, body: string) { sent.push(body); return { ok: true as const, wamid: `out.${sent.length}` }; } };
}

function scores(top: string, p: number, dq: number, over: Partial<RouteScores> = {}): RouteScores {
  const route: Record<string, number> = Object.fromEntries(Object.keys(routeCriteria()).map((k) => [k, (1 - p) / 20]));
  route[top] = p;
  return { route, dataQuestion: dq, ackKind: "general", sameAsPending: null, checker: "jev", ...over };
}
const USAGE = { node: "wa-quick-route", model: "jev-1.13.0", promptTokens: 1500, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 1500 };
/** A router that answers from a table keyed by message text. */
function router(table: Record<string, RouteScores | null>) {
  return vi.fn(async (input: RouteInput): Promise<RouteCall> => ({ scores: table[input.message] ?? null, usage: [USAGE], ms: 5 }));
}

const answer = (text: string) => ({ answer: text, failed: false, tableData: null, chartData: null, followUps: [] });
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function deps(sender: ReturnType<typeof fakeSender>, over: Partial<DmHandlerDeps> = {}): DmHandlerDeps {
  return {
    sender,
    resolveIdentity: async () => ({ ...IDENTITY }),
    resolveBrand: async () => "default",
    loadDurableMemory: async () => undefined,
    brandIntro: () => ({ brandName: "web", sentence: "I have pilotstore's store sales.", suggestions: [] }),
    quickReplies: true,
    recordQuickUsage: vi.fn(),
    ...over,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  __resetInFlight();
  askMock = fn(async () => answer("Sales were ₹4.2L yesterday."));
  storeMock = {
    appendMessage: fn(async () => ({ id: "m" })),
    getMessages: fn(async () => []),
    getOwnedThread: fn(async () => undefined),
    startBackgroundThread: fn(async () => ({ id: "thread-1", summary: null, summarizedMessageCount: 0 })),
    updateThreadSummary: fn(async () => undefined),
  };
});

describe("quick replies: routing before Ask", () => {
  it("flag off: no Jev call, straight to Ask as before", async () => {
    const sender = fakeSender();
    const quickRoute = router({});
    await handleInboundDm(inbound("thanks"), deps(sender, { quickReplies: false, quickRoute }));
    expect(quickRoute).not.toHaveBeenCalled();
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it("a confident static entry gets its canned reply, no Ask, and the Jev cost goes to the ledger", async () => {
    const sender = fakeSender();
    const recordQuickUsage = vi.fn();
    const outcome = await handleInboundDm(inbound("thank you so much"), deps(sender, { quickRoute: router({ "thank you so much": scores("thanks", 0.93, 0.03) }), recordQuickUsage }));
    expect(outcome).toEqual({ kind: "command", command: "quick:thanks" });
    expect(askMock).not.toHaveBeenCalled();
    expect(STATIC_LIBRARY.find((e) => e.id === "thanks")!.variants).toContain(sender.sent[0]);
    expect(recordQuickUsage).toHaveBeenCalledWith("wa-quick · static:thanks", [USAGE], 5);
  });

  it("a greeting the router finds ('namaste') gets the standard 'welcome back' greeting, as one message", async () => {
    const sender = fakeSender();
    const outcome = await handleInboundDm(inbound("namaste"), deps(sender, { quickRoute: router({ namaste: scores("greeting", 0.93, 0.02) }) }));
    expect(outcome).toEqual({ kind: "command", command: "quick:greeting" });
    expect(askMock).not.toHaveBeenCalled();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatch(/^👋 Welcome back — I'm pilotstore's analytics agent\.\n/);
    expect(sender.sent[0]).toContain("Try one of these:\n• ");
    expect(sender.sent[0]).not.toMatch(/connected|munim/i);
  });

  it("a real question below the static threshold is never canned: ack first, then the answer", async () => {
    const sender = fakeSender();
    const q = "thanks, and sales yesterday?";
    await handleInboundDm(inbound(q), deps(sender, { quickRoute: router({ [q]: scores("thanks", 0.55, 0.2, { ackKind: "lookup" }) }) }));
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(ACK_LIBRARY.lookup.variants).toContain(sender.sent[0]);
    expect(sender.sent[1]).toContain("4.2L");
  });

  it("the data-question veto beats a confident static pick", async () => {
    const sender = fakeSender();
    const q = "wrong, check again for jayanagar";
    await handleInboundDm(inbound(q), deps(sender, { quickRoute: router({ [q]: scores("complaint_wrong", 0.9, 0.32) }) }));
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it("Jev failing → the fallback → Ask when the fallback fails too (general ack)", async () => {
    const sender = fakeSender();
    const quickRoute = (input: RouteInput) => scoreMessage(input, { ask: async () => undefined, fallback: async () => ({ error: "503" }) });
    await handleInboundDm(inbound("thanks"), deps(sender, { quickRoute }));
    expect(askMock).toHaveBeenCalledTimes(1);
    expect(ACK_LIBRARY.general.variants).toContain(sender.sent[0]);
  });

  it("the date reply is today's date in IST, from code", async () => {
    const sender = fakeSender();
    await handleInboundDm(
      inbound("aaj kya date hai"),
      deps(sender, { quickRoute: router({ "aaj kya date hai": scores("date_today", 0.9, 0.02) }), now: () => new Date("2026-10-07T20:30:00Z") }),
    );
    expect(sender.sent[0]).toContain("Thursday, 8 October 2026");
    expect(askMock).not.toHaveBeenCalled();
  });

  it("our own exact commands still win in code (no Jev call)", async () => {
    const sender = fakeSender();
    const quickRoute = router({});
    await handleInboundDm(inbound("help"), deps(sender, { quickRoute }));
    await handleInboundDm(inbound("hi, code K7M2QX"), deps(sender, { quickRoute, relayUnknown: async () => null }));
    expect(quickRoute).not.toHaveBeenCalled();
  });
});

describe("quick replies: follow-ups while an answer is running", () => {
  it("nudges get one holding reply then silence; the same question is not re-run; a new question queues and runs after", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const Q1 = "sales yesterday?";
    const table = {
      [Q1]: scores("data_question", 0.95, 0.97, { ackKind: "lookup" }),
      "?": scores("status_check", 0.7, 0.2),
      "hello??": scores("status_check", 0.8, 0.1),
      "yesterday's total sales": scores("data_question", 0.9, 0.95, { sameAsPending: 0.9 }),
      "and last week?": scores("data_question", 0.9, 0.95, { sameAsPending: 0.1, ackKind: "comparison" }),
    };
    const d = deps(sender, { quickRoute: router(table) });

    const run1 = handleInboundDm(inbound(Q1), d);
    await flush();
    expect(sender.sent).toHaveLength(1); // the ack
    expect(askMock).toHaveBeenCalledTimes(1);

    await handleInboundDm(inbound("?"), d);
    expect(sender.sent.at(-1)).toBe(HOLDING_LIBRARY.nudge[0]);
    const afterFirstHolding = sender.sent.length;
    await handleInboundDm(inbound("hello??"), d); // inside the gap: silence
    await handleInboundDm(inbound("yesterday's total sales"), d); // same question: still inside the gap
    expect(sender.sent.length).toBe(afterFirstHolding);

    await handleInboundDm(inbound("and last week?"), d);
    expect(HOLDING_LIBRARY.queued).toContain(sender.sent.at(-1));
    expect(askMock).toHaveBeenCalledTimes(1); // never a second Ask while one runs

    askMock = fn(async () => answer("Last week was ₹28L."));
    first.resolve(answer("Sales were ₹4.2L yesterday."));
    const outcome = await run1;
    expect(outcome).toMatchObject({ kind: "answered" });
    expect(askMock).toHaveBeenCalledTimes(1);
    expect((askMock.mock.calls[0] as unknown[])[0]).toBe("and last week?");
    const tail = sender.sent.slice(-3);
    expect(tail[0]).toContain("4.2L");
    expect(HOLDING_LIBRARY.queued_next).toContain(tail[1]);
    expect(tail[2]).toContain("28L");
  });

  it("a repeat gets a different wording from the nudge before it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const sender = fakeSender();
      const first = deferred<ReturnType<typeof answer>>();
      askMock = fn(async () => first.promise);
      const Q1 = "top products";
      const d = deps(sender, {
        quickRoute: router({ [Q1]: scores("data_question", 0.9, 0.9), "?": scores("status_check", 0.8, 0.1) }),
      });
      const run1 = handleInboundDm(inbound(Q1), d);
      await flush();
      await handleInboundDm(inbound("?"), d);
      vi.setSystemTime(Date.now() + 60_000);
      await handleInboundDm(inbound("?"), d);
      const holds = sender.sent.slice(1);
      expect(holds).toHaveLength(2);
      expect(holds[0]).not.toBe(holds[1]);
      first.resolve(answer("Top is Diya set."));
      await run1;
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel drops the running answer: it is never sent", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const d = deps(sender, { quickRoute: router({ "why did sales drop": scores("data_question", 0.9, 0.9, { ackKind: "why" }) }) });
    const run1 = handleInboundDm(inbound("why did sales drop"), d);
    await flush();
    await handleInboundDm(inbound("cancel"), d);
    expect(HOLDING_LIBRARY.cancelled).toContain(sender.sent.at(-1));
    first.resolve(answer("Sales fell ₹1L because ..."));
    expect(await run1).toEqual({ kind: "command", command: "cancelled" });
    expect(sender.sent.join("\n")).not.toContain("₹1L");
  });

  it("'thanks' while running gets silence, not a canned reply", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const d = deps(sender, { quickRoute: router({ "sales?": scores("data_question", 0.9, 0.9), thanks: scores("thanks", 0.9, 0.05) }) });
    const run1 = handleInboundDm(inbound("sales?"), d);
    await flush();
    const before = sender.sent.length;
    expect(await handleInboundDm(inbound("thanks"), d)).toEqual({ kind: "command", command: "quick:silent" });
    expect(sender.sent.length).toBe(before);
    first.resolve(answer("ok"));
    await run1;
  });
});

describe("quick replies: corrections and the real abort", () => {
  const signalOf = (call: number) => ((askMock.mock.calls[call] as unknown[])[1] as { signal?: AbortSignal }).signal;
  const isCorrectionHolding = (t: string) =>
    HOLDING_LIBRARY.correction.some((v) => {
      const [head, tail] = v.split("{correction}");
      return tail === undefined ? t === v : t.startsWith(head!) && t.endsWith(tail);
    });

  it("a correction mid-run aborts the first run (its answer never sent) and reruns once with the combined question", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const Q1 = "sales last week";
    const C = "only for socks";
    const d = deps(sender, {
      quickRoute: router({
        [Q1]: scores("data_question", 0.95, 0.97, { ackKind: "lookup" }),
        [C]: scores("correction", 0.9, 0.8, { sameAsPending: 0.2 }),
      }),
    });
    const run1 = handleInboundDm(inbound(Q1), d);
    await flush();
    expect(askMock).toHaveBeenCalledTimes(1);
    const firstSignal = signalOf(0)!;
    expect(firstSignal.aborted).toBe(false);

    const second = deferred<ReturnType<typeof answer>>();
    askMock.mockImplementation(async () => second.promise);
    expect(await handleInboundDm(inbound(C), d)).toEqual({ kind: "command", command: "quick:correction" });
    expect(firstSignal.aborted).toBe(true);
    expect(sender.sent.at(-1)).toContain("only for socks"); // the first variant echoes the short text
    await flush();
    await flush();
    expect(askMock).toHaveBeenCalledTimes(2);
    expect((askMock.mock.calls[1] as unknown[])[0]).toBe(combineCorrection(Q1, [C]));

    first.resolve(answer("Sales were ₹9L last week.")); // the aborted run's answer arrives late
    second.resolve(answer("Socks sold ₹1.1L last week."));
    expect(await run1).toMatchObject({ kind: "answered" });
    const all = sender.sent.join("\n");
    expect(all).not.toContain("₹9L");
    expect(all).toContain("1.1L");
    expect(sender.sent.filter(isCorrectionHolding)).toHaveLength(1);
    expect(askMock).toHaveBeenCalledTimes(2);
  });

  it("an unrelated question while running is still queued, not merged (a weak correction score is not enough)", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const d = deps(sender, {
      quickRoute: router({
        "sales yesterday?": scores("data_question", 0.95, 0.97),
        "refund rate this month": scores("data_question", 0.6, 0.95, { sameAsPending: 0.05, route: { data_question: 0.6, correction: 0.35, other: 0.05 } }),
      }),
    });
    const run1 = handleInboundDm(inbound("sales yesterday?"), d);
    await flush();
    expect(await handleInboundDm(inbound("refund rate this month"), d)).toEqual({ kind: "command", command: "quick:queued" });
    expect(signalOf(0)!.aborted).toBe(false);
    askMock.mockImplementation(async () => answer("Refunds were low."));
    first.resolve(answer("Sales were ₹4.2L yesterday."));
    await run1;
    expect((askMock.mock.calls[1] as unknown[])[0]).toBe("refund rate this month");
    expect(sender.sent.join("\n")).toContain("4.2L");
  });

  it("cancel aborts the Ask run for real: its signal fires and the call returns at once", async () => {
    const sender = fakeSender();
    const first = deferred<ReturnType<typeof answer>>();
    askMock = fn(async () => first.promise);
    const d = deps(sender, { quickRoute: router({ "why did sales drop": scores("data_question", 0.9, 0.9, { ackKind: "why" }) }) });
    const run1 = handleInboundDm(inbound("why did sales drop"), d);
    await flush();
    await handleInboundDm(inbound("stop"), d);
    expect(signalOf(0)!.aborted).toBe(true);
    expect(await run1).toEqual({ kind: "command", command: "cancelled" }); // without the first answer ever resolving
    expect(askMock).toHaveBeenCalledTimes(1);
    first.resolve(answer("Sales fell ₹1L because ..."));
    await flush();
    expect(sender.sent.join("\n")).not.toContain("₹1L");
  });

  it("a correction-like message with nothing running goes to Ask as is (correction is not even offered)", async () => {
    const sender = fakeSender();
    const quickRoute = router({ "only for socks": scores("data_question", 0.9, 0.9) });
    const outcome = await handleInboundDm(inbound("only for socks"), deps(sender, { quickRoute }));
    expect(outcome).toMatchObject({ kind: "answered" });
    expect(quickRoute).toHaveBeenCalledWith({ message: "only for socks", pending: null });
    expect((askMock.mock.calls[0] as unknown[])[0]).toBe("only for socks");
  });
});
