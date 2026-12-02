/**
 * The revision-aware write helper: sends what this browser loaded, turns a
 * 409 into a conflict the dialog can act on (with an overwrite retry), and
 * turns a 403 into a forbidden error with the owner's name.
 */
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BoardConflictError,
  BoardForbiddenError,
  boardWrite,
  cachedRevision,
  clearConflict,
  handleBoardError,
  subscribeConflicts,
} from "./board-sync"

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

const fetchMock = vi.fn()
let qc: QueryClient

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
  qc = new QueryClient()
  qc.setQueryData(["board", "sales"], { slug: "sales", title: "Sales", revision: 4 })
  clearConflict()
})
afterEach(() => vi.unstubAllGlobals())

describe("cachedRevision", () => {
  it("prefers the board detail, falls back to the list, else undefined", () => {
    expect(cachedRevision(qc, "sales")).toBe(4)
    qc.setQueryData(["boards"], { boards: [{ slug: "stock", revision: 9 }] })
    expect(cachedRevision(qc, "stock")).toBe(9)
    expect(cachedRevision(qc, "nope")).toBeUndefined()
  })
})

describe("boardWrite", () => {
  it("sends expectedRevision from the cache alongside the body", async () => {
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await boardWrite({ qc, slug: "sales", method: "PATCH", body: { title: "New" }, fallbackError: "x" })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/api\/boards\/sales$/)
    expect(JSON.parse(String(init.body))).toEqual({ title: "New", expectedRevision: 4 })
  })

  it("omits the precondition when checkRevision is false", async () => {
    fetchMock.mockResolvedValueOnce(json({ ok: true }))
    await boardWrite({ qc, slug: "sales", method: "POST", path: "/pin", checkRevision: false, fallbackError: "x" })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.body).toBeUndefined()
  })

  it("turns a 409 revision_conflict into a BoardConflictError whose retry overwrites", async () => {
    const live = { slug: "sales", title: "Sales", revision: 5, ownerEmail: "suhas@example.com" }
    fetchMock
      .mockResolvedValueOnce(json({ code: "revision_conflict", currentRevision: 5, board: live }, 409))
      .mockResolvedValueOnce(json({ ok: true, revision: 6 }))

    const err = await boardWrite({ qc, slug: "sales", method: "PATCH", body: { title: "Mine" }, fallbackError: "x" }).catch((e) => e)
    expect(err).toBeInstanceOf(BoardConflictError)
    expect((err as BoardConflictError).currentRevision).toBe(5)
    expect((err as BoardConflictError).board?.ownerEmail).toBe("suhas@example.com")
    // The cache already shows their version, so the page re-renders honestly.
    expect(qc.getQueryData<{ revision: number }>(["board", "sales"])?.revision).toBe(5)

    await (err as BoardConflictError).retry()
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ title: "Mine" })
  })

  it("turns a 403 forbidden into a BoardForbiddenError naming the owner", async () => {
    fetchMock.mockResolvedValueOnce(json({ code: "forbidden", ownerEmail: "suhas@example.com", error: "Only suhas can edit" }, 403))
    const err = await boardWrite({ qc, slug: "sales", method: "PATCH", body: { title: "x" }, fallbackError: "x" }).catch((e) => e)
    expect(err).toBeInstanceOf(BoardForbiddenError)
    expect((err as BoardForbiddenError).ownerEmail).toBe("suhas@example.com")
    expect((err as Error).message).toBe("Only suhas can edit")
  })

  it("uses the server's error text, then the fallback, for anything else", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "cardIds must be exactly this board's card ids, each once" }, 400))
    await expect(boardWrite({ qc, slug: "sales", method: "POST", path: "/cards/reorder", body: {}, fallbackError: "fallback" })).rejects.toThrow(/cardIds must be exactly/)
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }))
    await expect(boardWrite({ qc, slug: "sales", method: "POST", path: "/cards/reorder", body: {}, fallbackError: "fallback" })).rejects.toThrow("fallback")
  })
})

describe("conflict bus", () => {
  it("handleBoardError routes conflicts to subscribers and leaves other errors alone", () => {
    const seen: unknown[] = []
    const unsubscribe = subscribeConflicts((c) => seen.push(c))
    expect(handleBoardError(new Error("plain"))).toBe(false)
    const conflict = new BoardConflictError("sales", null, 5, async () => undefined)
    expect(handleBoardError(conflict)).toBe(true)
    expect(seen.at(-1)).toMatchObject({ error: conflict })
    clearConflict()
    expect(seen.at(-1)).toBeNull()
    unsubscribe()
  })
})
