/**
 * A dropped answer stream is waited on, not shown as a failure
 * (fix/ask-stream-drop-and-agent-hang, 18-Nov-2026: a phone's stream closed at
 * 46 s and the dock said "Munim couldn't answer that right now."). fetch is
 * stubbed: POST /api/ask/inflight and GET /api/conversation only.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { AskCancelledError, AskError, isStreamDrop, recoverDroppedAsk, replyIn, type StoredMessage } from "./api"

const T = "11111111-1111-4111-8111-111111111111"
const Q = "Has my visitor count changed?"

const msg = (over: Partial<StoredMessage>): StoredMessage => ({
  id: "m",
  role: "user",
  text: Q,
  context: null,
  answer: null,
  createdAt: "2026-11-18T13:02:04.000Z",
  ...over,
})
const saved = [
  msg({ id: "m1", text: "earlier" }),
  msg({ id: "m2", role: "munim", text: "old", answer: { answer: "old answer" } as never }),
  msg({ id: "m3" }),
  msg({ id: "m4", role: "munim", text: "Visitors are up 4%.", answer: { answer: "Visitors are up 4%." } as never }),
]

/** fetch answering /inflight with each state in turn (the last repeats) and /conversation with `messages`. */
function stubServer(states: (string | Error)[], messages: StoredMessage[] = saved, extra: Record<string, unknown> = {}) {
  let i = 0
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/ask/inflight")) {
      expect(JSON.parse(String(init?.body))).toEqual({ threadId: T, question: Q })
      const s = states[Math.min(i++, states.length - 1)]!
      if (s instanceof Error) throw s
      return new Response(JSON.stringify({ state: s, ...extra }), { status: 200 })
    }
    if (url.includes("/api/conversation")) return new Response(JSON.stringify({ messages }), { status: 200 })
    throw new Error(`unexpected ${url}`)
  })
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

afterEach(() => vi.unstubAllGlobals())

describe("isStreamDrop", () => {
  it("a network error or a stream that ended early is a drop; a cancel or a server failure is not", () => {
    expect(isStreamDrop(new TypeError("network error"))).toBe(true)
    expect(isStreamDrop(new AskError("The answer stream ended early.", true))).toBe(true)
    expect(isStreamDrop(new AskCancelledError())).toBe(false)
    expect(isStreamDrop(new AskError("Munim couldn't answer that right now.", true))).toBe(false)
  })
})

describe("replyIn", () => {
  it("finds the reply to the question, not an older one", () => {
    expect(replyIn(saved, Q)).toEqual({ answer: "Visitors are up 4%." })
    expect(replyIn(saved.slice(0, 3), Q)).toBeNull()
  })
})

describe("recoverDroppedAsk", () => {
  const fast = { pollMs: 1, budgetMs: 2_000 }

  it("waits through running (and a still-offline poll) and returns the saved reply with its thread", async () => {
    stubServer(["running", new TypeError("offline"), "running", "answered"])
    const stages: string[] = []
    const a = await recoverDroppedAsk(T, Q, (e) => stages.push(e.stage), undefined, fast)
    expect(a).toMatchObject({ answer: "Visitors are up 4%.", threadId: T })
    expect(stages).toEqual(["reconnecting"])
  })

  it("a run that failed → its error with the runId, so Retry resumes it", async () => {
    stubServer(["running", "failed"], saved, { runId: `${T}/r1`, error: "Munim couldn't reach the model." })
    const err = await recoverDroppedAsk(T, Q, undefined, undefined, fast).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AskError)
    expect(err).toMatchObject({ message: "Munim couldn't reach the model.", runId: `${T}/r1`, retryable: true })
  })

  it("no record on this server: the conversation is read; nothing there after three looks → a retryable failure", async () => {
    stubServer(["none"], saved.slice(0, 3))
    const err = await recoverDroppedAsk(T, Q, undefined, undefined, fast).catch((e: unknown) => e)
    expect(err).toMatchObject({ message: "The connection dropped before the answer arrived. Try again.", retryable: true })
  })

  it("no record, but the reply is in the conversation → returned", async () => {
    stubServer(["none"])
    expect(await recoverDroppedAsk(T, Q, undefined, undefined, fast)).toMatchObject({ answer: "Visitors are up 4%." })
  })

  it("the user cancels while waiting → AskCancelledError", async () => {
    stubServer(["running"])
    const ac = new AbortController()
    const p = recoverDroppedAsk(T, Q, undefined, ac.signal, { pollMs: 50, budgetMs: 2_000 })
    ac.abort()
    await expect(p).rejects.toBeInstanceOf(AskCancelledError)
  })
})
