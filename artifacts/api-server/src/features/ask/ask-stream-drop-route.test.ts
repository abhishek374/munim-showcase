/**
 * A dropped answer stream vs a Cancel (fix/ask-stream-drop-and-agent-hang,
 * 18-Nov-2026; ask-inflight.ts). Prod: a phone's stream closed 46 s in, and
 * the server threw the finished answer away because "client gone" also meant
 * "cancelled". Pinned here: POST /ask names the thread on the stream; a drop
 * still saves the reply and POST /ask/inflight reports it; POST /ask/cancel
 * aborts the run and nothing is saved. Mocks as ask-resume-route.test.ts: no
 * database, no model.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  appendMessage: vi.fn(),
  ensureActiveThread: vi.fn(),
  getMessages: vi.fn(),
  getOwnedThread: vi.fn(),
  markThreadActive: vi.fn(),
  peekActiveThreadId: vi.fn(),
  startThread: vi.fn(),
}));
const svc = vi.hoisted(() => ({ askQuestion: vi.fn(), resumeAsk: vi.fn() }));

vi.mock("./conversation-store.js", () => ({
  ...store,
  isUuid: (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
}));
vi.mock("./ask-service.js", () => ({
  ...svc,
  buildActiveContextBlock: vi.fn(() => undefined),
  buildReplyToBlock: vi.fn(() => undefined),
  ACTIVE_CONTEXT_MAX_ANSWERS: 3,
}));
vi.mock("./graph.js", () => ({ resumeStatus: vi.fn() }));
vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("./related-content.js", () => ({ fetchRelatedCandidates: vi.fn(async () => null), matchRelated: vi.fn() }));
vi.mock("./llm-usage-ledger.js", () => ({ usageSummary: vi.fn(), threadTurns: vi.fn(), recordProposal: vi.fn() }));
vi.mock("./persona-memory.js", () => ({ loadDurableMemoryBlock: vi.fn(async () => undefined), scheduleThreadMemoryFold: vi.fn() }));
vi.mock("./conversation-memory.js", () => ({ rollConversationMemory: vi.fn(async () => ({ summary: undefined, verbatim: [] })) }));
vi.mock("./card-numbers.js", () => ({ resolveCardNumbers: vi.fn(async () => undefined) }));
vi.mock("./skillify.js", () => ({ skillFromTurns: vi.fn() }));
vi.mock("../actions/insight-ledger.js", () => ({ investigationOf: vi.fn() }));
vi.mock("../../lib/object-storage.js", () => ({ objectFile: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { default: askRouter } = await import("./routes/ask.js");
const { clearInflightForTest } = await import("./ask-inflight.js");

const USER = "33333333-3333-4333-8333-333333333333";
const THREAD = "11111111-1111-4111-8111-111111111111";
const QUESTION = "Has my visitor count changed?";

const pendingQuestion = [
  { id: "m1", role: "user", text: QUESTION, context: null, answer: null, attachments: [], replyToMessageId: null, createdAt: "2026-11-18T13:02:04.000Z" },
];

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: USER };
    next();
  });
  app.use("/ask", askRouter);
  return app;
}

/** askQuestion that waits until the test releases it; the options it got are kept. */
function heldAsk() {
  let release!: (v: unknown) => void;
  const seen: { opts?: { signal?: AbortSignal } } = {};
  svc.askQuestion.mockImplementation((_q: string, opts: { signal?: AbortSignal }) => {
    seen.opts = opts;
    return new Promise((r) => {
      release = r;
    });
  });
  return { seen, release: (v: unknown) => release(v) };
}

/** Open POST /ask?stream=1 over a real socket and resolve once the `thread` event arrives. */
function openStream(port: number): Promise<{ events: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { port, method: "POST", path: "/ask?stream=1", headers: { "content-type": "application/json", accept: "text/event-stream" } },
      (res) => {
        let events = "";
        res.on("data", (c: Buffer) => {
          events += c.toString();
          if (events.includes("event: thread")) resolve({ events, close: () => req.destroy() });
        });
      },
    );
    req.on("error", () => {
      /* the test closes it */
    });
    req.on("timeout", () => reject(new Error("no thread event")));
    req.end(JSON.stringify({ question: QUESTION, threadId: THREAD }));
  });
}

let server: http.Server;
let port: number;

beforeEach(() => {
  vi.clearAllMocks();
  clearInflightForTest();
  store.markThreadActive.mockResolvedValue({ id: THREAD });
  store.getMessages.mockResolvedValue(pendingQuestion);
  store.appendMessage.mockResolvedValue(undefined);
  server = makeApp().listen(0);
  port = (server.address() as AddressInfo).port;
});
afterEach(() => new Promise<void>((r) => server.close(() => r())));

const munimSaves = () => store.appendMessage.mock.calls.filter(([, m]) => (m as { role: string }).role === "munim");

describe("POST /ask — a dropped stream still saves the reply", () => {
  it("names the thread on the stream and hands the run a cancel signal", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    expect(s.events).toContain(`"threadId":"${THREAD}"`);
    await vi.waitFor(() => expect(held.seen.opts?.signal).toBeInstanceOf(AbortSignal));
    s.close();
    held.release({ answer: "ok", answerType: "prose" });
  });

  it("the client goes away mid-answer: the reply is saved and /ask/inflight says answered", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    s.close();
    await new Promise((r) => setTimeout(r, 50)); // the server sees the close
    const running = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: QUESTION });
    expect(running.body).toEqual({ state: "running" });

    held.release({ answer: "Visitors are up 4%.", answerType: "prose" });
    await vi.waitFor(() => expect(munimSaves()).toHaveLength(1));
    expect(munimSaves()[0]![1]).toMatchObject({ role: "munim", text: "Visitors are up 4%." });
    const done = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: QUESTION });
    expect(done.body).toEqual({ state: "answered" });
  });

  it("another question's state is never reported", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    const other = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: "something else" });
    expect(other.body).toEqual({ state: "none" });
    s.close();
    held.release({ answer: "ok", answerType: "prose" });
  });

  it("a dropped run that fails reports failed with its runId, for Retry to resume", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    s.close();
    await new Promise((r) => setTimeout(r, 50));
    held.release({ failed: true, failureReason: "request-failed", answer: "", runId: `${THREAD}/22222222-2222-4222-8222-222222222222` });
    await vi.waitFor(async () => {
      const st = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: QUESTION });
      expect(st.body).toMatchObject({ state: "failed", runId: `${THREAD}/22222222-2222-4222-8222-222222222222` });
    });
    expect(munimSaves()).toHaveLength(0);
  });

  it("the user asked again in the thread meanwhile: the late reply is not saved", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    s.close();
    await new Promise((r) => setTimeout(r, 50));
    store.getMessages.mockResolvedValue([...pendingQuestion, { ...pendingQuestion[0], id: "m2", text: "a newer question" }]);
    held.release({ answer: "late", answerType: "prose" });
    await vi.waitFor(async () => {
      const st = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: QUESTION });
      expect(st.body.state).toBe("failed");
    });
    expect(munimSaves()).toHaveLength(0);
  });
});

describe("POST /ask/cancel — Cancel stops the run and nothing is saved", () => {
  it("aborts the run's signal, reports cancelled, and skips the reply", async () => {
    const held = heldAsk();
    const s = await openStream(port);
    await vi.waitFor(() => expect(held.seen.opts?.signal).toBeInstanceOf(AbortSignal));
    const res = await request(server).post("/ask/cancel").send({ threadId: THREAD });
    expect(res.body).toEqual({ cancelled: true });
    expect(held.seen.opts!.signal!.aborted).toBe(true);
    s.close();
    held.release({ failed: true, failureReason: "cancelled", answer: "" });
    await new Promise((r) => setTimeout(r, 50));
    expect(munimSaves()).toHaveLength(0);
    const st = await request(server).post("/ask/inflight").send({ threadId: THREAD, question: QUESTION });
    expect(st.body).toEqual({ state: "cancelled" });
  });

  it("nothing running → cancelled false; a missing threadId → 400", async () => {
    expect((await request(server).post("/ask/cancel").send({ threadId: THREAD })).body).toEqual({ cancelled: false });
    expect((await request(server).post("/ask/cancel").send({})).status).toBe(400);
    expect((await request(server).post("/ask/inflight").send({ threadId: THREAD })).status).toBe(400);
  });
});
