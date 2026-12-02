/**
 * POST /api/ask/resume — the route half of "Retry resumes the failed run"
 * (the engine half is graph-resume.test.ts) — and the runId on POST /ask's
 * failure payload. The conversation store, the ask service, the graph's
 * resume probe and every Gemini- or DB-backed helper are mocked: no database,
 * no model.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The real constant, not a copy of its words: what this pins is the MAPPING —
// an upstream-unavailable failure gets the specific "every fallback was busy,
// Retry picks up where it stopped" message, every other reason gets the
// generic one. Hard-coding the text here let the two drift apart on 16-Sep.
import { UPSTREAM_UNAVAILABLE_MESSAGE } from "./transient.js";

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
const probe = vi.hoisted(() => ({ resumeStatus: vi.fn() }));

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
vi.mock("./graph.js", () => probe);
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

const USER = "33333333-3333-4333-8333-333333333333";
const THREAD = "11111111-1111-4111-8111-111111111111";
const RUN = `${THREAD}/22222222-2222-4222-8222-222222222222`;
const QUESTION = "How did we trade last week?";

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

const answer = (over: Record<string, unknown> = {}) => ({ answer: "Sales were ₹17.3L.", answerType: "prose", runId: RUN, ...over });
const unanswered = [
  { id: "m1", role: "user", text: "earlier", context: null, answer: null, attachments: [], replyToMessageId: null, createdAt: "2026-09-15T10:00:00.000Z" },
  { id: "m2", role: "munim", text: "earlier answer", context: null, answer: {}, attachments: [], replyToMessageId: null, createdAt: "2026-09-15T10:00:05.000Z" },
  { id: "m3", role: "user", text: QUESTION, context: null, answer: null, attachments: [], replyToMessageId: null, createdAt: "2026-09-15T10:01:00.000Z" },
];

beforeEach(() => {
  vi.clearAllMocks();
  store.getOwnedThread.mockResolvedValue({ id: THREAD });
  store.getMessages.mockResolvedValue(unanswered);
  store.appendMessage.mockResolvedValue(undefined);
  probe.resumeStatus.mockResolvedValue({ status: "resumable", question: QUESTION });
  svc.resumeAsk.mockResolvedValue(answer());
});

describe("POST /ask/resume — nothing to resume is answered as JSON before any stream", () => {
  it("a malformed runId, or a threadId that is not the run's → 400", async () => {
    expect((await request(makeApp()).post("/ask/resume").send({ runId: "nope" })).status).toBe(400);
    const other = await request(makeApp()).post("/ask/resume").send({ runId: RUN, threadId: "44444444-4444-4444-8444-444444444444" });
    expect(other.status).toBe(400);
    expect(svc.resumeAsk).not.toHaveBeenCalled();
  });

  it("not the caller's thread → 404 no-checkpoint (never says whose it is)", async () => {
    store.getOwnedThread.mockResolvedValue(undefined);
    const res = await request(makeApp()).post("/ask/resume").send({ runId: RUN });
    expect(res.status).toBe(404);
    expect(res.body.reason).toBe("no-checkpoint");
    expect(store.getOwnedThread).toHaveBeenCalledWith(USER, THREAD);
    expect(probe.resumeStatus).not.toHaveBeenCalled();
  });

  it("the question already has a reply → 409 answered", async () => {
    store.getMessages.mockResolvedValue(unanswered.slice(0, 2));
    const res = await request(makeApp()).post("/ask/resume").send({ runId: RUN });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ reason: "answered", retryable: false });
  });

  it("no checkpointer → 409 resume-unavailable; no checkpoint → 404 no-checkpoint; another question's run → 409 stale-run", async () => {
    probe.resumeStatus.mockResolvedValueOnce({ status: "no-checkpointer", question: null });
    const off = await request(makeApp()).post("/ask/resume").send({ runId: RUN });
    expect(off.status).toBe(409);
    expect(off.body.reason).toBe("resume-unavailable");

    probe.resumeStatus.mockResolvedValueOnce({ status: "no-checkpoint", question: null });
    const none = await request(makeApp()).post("/ask/resume").set("Accept", "text/event-stream").send({ runId: RUN });
    expect(none.status).toBe(404);
    expect(none.headers["content-type"]).toMatch(/application\/json/);
    expect(none.body.reason).toBe("no-checkpoint");

    probe.resumeStatus.mockResolvedValueOnce({ status: "resumable", question: "a different question" });
    const stale = await request(makeApp()).post("/ask/resume").send({ runId: RUN });
    expect(stale.status).toBe(409);
    expect(stale.body.reason).toBe("stale-run");
    expect(svc.resumeAsk).not.toHaveBeenCalled();
  });
});

describe("POST /ask/resume — a resumable run", () => {
  it("resumes and persists the answer into the conversation exactly as /ask does", async () => {
    const res = await request(makeApp()).post("/ask/resume").send({ runId: RUN, threadId: THREAD });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ answer: "Sales were ₹17.3L.", threadId: THREAD, runId: RUN });
    expect(svc.resumeAsk).toHaveBeenCalledWith(RUN, QUESTION, expect.objectContaining({ threadId: THREAD, usageContext: { source: "app", userId: USER } }));
    // The Munim reply lands in the thread; the question is NOT appended again.
    expect(store.appendMessage).toHaveBeenCalledTimes(1);
    expect(store.appendMessage).toHaveBeenCalledWith(THREAD, { role: "munim", text: "Sales were ₹17.3L.", answer: expect.objectContaining({ answer: "Sales were ₹17.3L." }) });
  });

  it("streams like /ask?stream=1: a resuming stage, the engine's stages, then the result", async () => {
    svc.resumeAsk.mockImplementation(async (_run: string, _q: string, opts: { onEvent?: (s: string, d?: string) => void }) => {
      opts.onEvent?.("answering", "Writing the answer…");
      return answer();
    });
    const res = await request(makeApp()).post("/ask/resume?stream=1").send({ runId: RUN });
    expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
    const text = res.text;
    expect(text).toContain("event: stage");
    expect(text).toContain('"stage":"resuming"');
    expect(text).toContain('"stage":"answering"');
    expect(text.indexOf("event: result")).toBeGreaterThan(text.indexOf('"stage":"answering"'));
    expect(store.appendMessage).toHaveBeenCalledTimes(1);
  });

  it("a resumed run that fails again → 503 with its runId, nothing persisted", async () => {
    svc.resumeAsk.mockResolvedValue({ ...answer({ answer: "I ran into a problem…" }), failed: true, failureReason: "upstream-unavailable" });
    const res = await request(makeApp()).post("/ask/resume").send({ runId: RUN });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: UPSTREAM_UNAVAILABLE_MESSAGE, reason: "upstream-unavailable", retryable: true, threadId: THREAD, runId: RUN });
    expect(store.appendMessage).not.toHaveBeenCalled();
  });
});

describe("POST /ask — the failure payload carries the runId", () => {
  beforeEach(() => {
    store.markThreadActive.mockResolvedValue({ id: THREAD });
    store.getMessages.mockResolvedValue([]);
  });

  it("JSON: 503 with runId when the failed run was checkpointed", async () => {
    svc.askQuestion.mockResolvedValue({ answer: "I ran into a problem…", failed: true, failureReason: "request-failed", runId: RUN });
    const res = await request(makeApp()).post("/ask").send({ question: QUESTION, threadId: THREAD });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ reason: "request-failed", retryable: true, threadId: THREAD, runId: RUN });
    // The question was persisted, the failure was not.
    expect(store.appendMessage).toHaveBeenCalledTimes(1);
    expect(store.appendMessage.mock.calls[0]![1]).toMatchObject({ role: "user", text: QUESTION });
  });

  it("SSE: the error event carries the runId; no runId when the run was not checkpointed", async () => {
    svc.askQuestion.mockResolvedValueOnce({ answer: "x", failed: true, failureReason: "upstream-unavailable", runId: RUN });
    const streamed = await request(makeApp()).post("/ask?stream=1").send({ question: QUESTION, threadId: THREAD });
    const errorFrame = streamed.text.split("\n\n").find((f) => f.startsWith("event: error"))!;
    expect(JSON.parse(errorFrame.split("data: ")[1]!)).toMatchObject({ runId: RUN, threadId: THREAD });

    svc.askQuestion.mockResolvedValueOnce({ answer: "x", failed: true, failureReason: "request-failed" });
    const plain = await request(makeApp()).post("/ask").send({ question: QUESTION, threadId: THREAD });
    expect(plain.status).toBe(503);
    expect(plain.body).not.toHaveProperty("runId");
  });
});
