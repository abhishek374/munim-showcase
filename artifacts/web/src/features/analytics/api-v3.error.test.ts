/**
 * V3RequestError — what a board tile shows when /api/v3 answers non-2xx.
 * TileError (BoardChrome) renders `error.message` verbatim, so the message
 * must be the server's plain-language `detail` when one was sent (the
 * materialization proxy's 503), and the raw status line otherwise — the
 * "502" prefix TileError keys its data-service-down copy off is preserved.
 */
import { describe, it, expect } from "vitest"
import { V3RequestError } from "./api-v3"

describe("V3RequestError", () => {
  it("uses the server's detail as the message for a snapshot-unavailable 503", () => {
    const body = JSON.stringify({
      error: "Versioned data snapshot is temporarily unavailable",
      detail: "This view is being rebuilt and no previous version is available on this server yet. Try again in a moment.",
    })
    const err = new V3RequestError(503, "/api/v3/web-flow/summary", body)
    expect(err.message).toBe(
      "This view is being rebuilt and no previous version is available on this server yet. Try again in a moment.",
    )
    expect(err.status).toBe(503)
    expect(err.path).toBe("/api/v3/web-flow/summary")
    expect(err.message).not.toContain("{")
  })

  it("keeps the raw status line when the body carries no detail", () => {
    const err = new V3RequestError(503, "/api/v3/web-flow/summary", '{"error":"Versioned data snapshot is temporarily unavailable"}')
    expect(err.detail).toBeNull()
    expect(err.message).toBe(
      '503 /api/v3/web-flow/summary — {"error":"Versioned data snapshot is temporarily unavailable"}',
    )
  })

  it("preserves the leading 502 that TileError's data-service-down copy keys off", () => {
    const err = new V3RequestError(502, "/api/v3/meta", "Bad Gateway")
    expect(err.message.startsWith("502")).toBe(true)
  })

  it("tolerates a non-JSON or empty body", () => {
    expect(new V3RequestError(500, "/api/v3/meta", "<html>oops</html>").message).toBe("500 /api/v3/meta — <html>oops</html>")
    expect(new V3RequestError(404, "/api/v3/nope", "").message).toBe("404 /api/v3/nope")
  })
})
