/**
 * POST /conversation/threads { fresh: true } — the route half of "concurrent
 * eval streams never share a thread" (the store half is
 * conversation-store-fresh-thread.test.ts). The harnesses rely on two things:
 * `fresh: true` reaches startThread as reuseEmpty:false, and the response says
 * so (`startedThreadFresh`) so an older server that ignores it is detectable.
 *
 * The store and every Gemini-backed module are mocked — no database, no model.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  startThread: vi.fn(),
  peekActiveThreadId: vi.fn(),
  getConversation: vi.fn(),
}));

vi.mock("./conversation-store.js", () => ({
  ...store,
  isUuid: (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  appendMessage: vi.fn(),
  clearHistory: vi.fn(),
  deleteThread: vi.fn(),
  exportConversation: vi.fn(),
  exportThread: vi.fn(),
  getMessages: vi.fn(),
  getOwnedThread: vi.fn(),
  getThreadPage: vi.fn(),
  resumeThread: vi.fn(),
  setThreadPinned: vi.fn(),
  setThreadTitle: vi.fn(),
  detachThreadContext: vi.fn(),
}));
vi.mock("./summarize.js", () => ({ summarizeTurns: vi.fn() }));
vi.mock("./persona-memory.js", () => ({ scheduleThreadMemoryFold: vi.fn() }));
vi.mock("./persona-memory-core.js", () => ({
  emptyPersona: vi.fn(),
  normalizePersona: vi.fn(),
  renderPersonaForUser: vi.fn(),
}));
vi.mock("./user-memory-store.js", () => ({
  clearUserMemory: vi.fn(),
  getUserMemory: vi.fn(),
  saveUserMemory: vi.fn(),
}));

const { default: conversationRouter } = await import("./routes/conversation.js");

const USER = "11111111-1111-4111-8111-111111111111";
const STARTED = "22222222-2222-4222-8222-222222222222";

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: { userId: string } }).session = { userId: USER };
    next();
  });
  app.use("/conversation", conversationRouter);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.peekActiveThreadId.mockResolvedValue(null);
  store.startThread.mockResolvedValue({ id: STARTED });
  store.getConversation.mockResolvedValue({ activeThreadId: STARTED });
});

describe("POST /conversation/threads — fresh", () => {
  it("fresh:true asks the store for a never-reused thread and says so", async () => {
    const res = await request(makeApp()).post("/conversation/threads").send({ context: null, fresh: true });
    expect(res.status).toBe(201);
    expect(store.startThread).toHaveBeenCalledWith(USER, null, undefined, { reuseEmpty: false });
    expect(res.body.startedThreadId).toBe(STARTED);
    expect(res.body.startedThreadFresh).toBe(true);
  });

  it("without fresh (the web's New) the empty active thread may be reused and nothing is claimed", async () => {
    const res = await request(makeApp()).post("/conversation/threads").send({ context: null });
    expect(res.status).toBe(201);
    expect(store.startThread).toHaveBeenCalledWith(USER, null, undefined, { reuseEmpty: true });
    expect(res.body.startedThreadFresh).toBeUndefined();
  });

  it("only a literal true counts", async () => {
    await request(makeApp()).post("/conversation/threads").send({ context: null, fresh: "yes" });
    expect(store.startThread).toHaveBeenCalledWith(USER, null, undefined, { reuseEmpty: true });
  });
});
