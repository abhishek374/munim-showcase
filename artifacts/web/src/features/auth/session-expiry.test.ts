/**
 * A 401 from a board's API call signs the tab out (SESSION_EXPIRED_EVENT)
 * instead of surfacing as "401 /api/… Authentication required" in a card.
 * The auth routes' own 401s ("not signed in", "wrong password"), the visitor
 * demo's, and other origins' never do.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  SESSION_EXPIRED_EVENT,
  _resetSessionExpiryWatchForTests,
  clearSignInAgain,
  controlPlaneHome,
  controlPlaneSignOut,
  installSessionExpiryWatch,
  maskEmail,
  readSignInAgain,
  rememberSignInAgain,
  isSessionExpiry,
} from "./session-expiry"

const ORIGIN = "https://munim-intelligence.fly.dev"

describe("isSessionExpiry", () => {
  it("is a 401 from a board's own API call", () => {
    expect(isSessionExpiry("/api/v3/trading/day?x=1", 401, ORIGIN)).toBe(true)
    expect(isSessionExpiry(`${ORIGIN}/api/boards?meta=1`, 401, ORIGIN)).toBe(true)
    expect(isSessionExpiry("/munim/api/v3/meta", 401, ORIGIN)).toBe(true)
  })

  it("is not any other status, the auth or demo routes, or another origin", () => {
    expect(isSessionExpiry("/api/v3/trading/day", 403, ORIGIN)).toBe(false)
    expect(isSessionExpiry("/api/v3/trading/day", 500, ORIGIN)).toBe(false)
    expect(isSessionExpiry("/api/auth/me", 401, ORIGIN)).toBe(false)
    expect(isSessionExpiry("/api/auth/login", 401, ORIGIN)).toBe(false)
    expect(isSessionExpiry("/api/demo/enter", 401, ORIGIN)).toBe(false)
    expect(isSessionExpiry("https://elsewhere.example/api/v3/meta", 401, ORIGIN)).toBe(false)
    expect(isSessionExpiry("/assets/index.js", 401, ORIGIN)).toBe(false)
  })
})

describe("installSessionExpiryWatch", () => {
  afterEach(() => {
    _resetSessionExpiryWatchForTests()
    vi.unstubAllGlobals()
  })

  function fakeWindow(status: number) {
    const target = new EventTarget()
    const win = Object.assign(target, {
      fetch: vi.fn(async () => new Response("{\"error\":\"Authentication required\"}", { status })),
      location: { origin: ORIGIN },
    }) as unknown as Window & typeof globalThis
    const seen: string[] = []
    win.addEventListener(SESSION_EXPIRED_EVENT, (e) => seen.push((e as CustomEvent<{ url: string }>).detail.url))
    return { win, seen }
  }

  it("raises the event on a board 401 and still hands the response to the caller", async () => {
    const { win, seen } = fakeWindow(401)
    installSessionExpiryWatch(win)
    const res = await win.fetch("/api/v3/trading/day", { credentials: "include" })
    expect(res.status).toBe(401)
    expect(seen).toEqual(["/api/v3/trading/day"])
  })

  it("stays quiet for /api/auth/me and for successful calls", async () => {
    const a = fakeWindow(401)
    installSessionExpiryWatch(a.win)
    await a.win.fetch("/api/auth/me")
    expect(a.seen).toEqual([])

    _resetSessionExpiryWatchForTests()
    const b = fakeWindow(200)
    installSessionExpiryWatch(b.win)
    await b.win.fetch(new URL(`${ORIGIN}/api/boards`))
    expect(b.seen).toEqual([])
  })
})

describe("controlPlaneHome", () => {
  it("is the d2c app page that has Open your board", () => {
    expect(controlPlaneHome("https://munim-d2c-web-prod.fly.dev/")).toBe("https://munim-d2c-web-prod.fly.dev/app")
  })
})

describe("maskEmail", () => {
  it("keeps the first few characters of the local part and the domain", () => {
    expect(maskEmail("founder@example.com")).toBe("abhi…@gmail.com")
    expect(maskEmail("  Owner@Brand.in ")).toBe("Own…@Brand.in")
    expect(maskEmail("ab@x.in")).toBe("a…@x.in")
    expect(maskEmail("a@x.in")).toBe("a…@x.in")
  })
  it("is null for anything that is not an email", () => {
    expect(maskEmail(null)).toBeNull()
    expect(maskEmail("")).toBeNull()
    expect(maskEmail("no-at-sign")).toBeNull()
    expect(maskEmail("@x.in")).toBeNull()
    expect(maskEmail("a@")).toBeNull()
  })
})

describe("sign-in-again record", () => {
  it("round-trips the masked email and is gone once cleared", () => {
    rememberSignInAgain({ controlPlaneUrl: "https://d2c.test", maskedEmail: "abhi…@gmail.com" })
    expect(readSignInAgain()).toEqual({ controlPlaneUrl: "https://d2c.test", maskedEmail: "abhi…@gmail.com" })
    clearSignInAgain()
    expect(readSignInAgain()).toBeNull()
  })
  it("reads an older record (no email) as no email", () => {
    sessionStorage.setItem("munim.signInAgain", JSON.stringify({ controlPlaneUrl: "https://d2c.test" }))
    expect(readSignInAgain()).toEqual({ controlPlaneUrl: "https://d2c.test", maskedEmail: null })
  })
})

describe("controlPlaneSignOut", () => {
  it("is d2c's GET sign-out with this board's /login as the return", () => {
    expect(controlPlaneSignOut("https://d2c.test/", "https://board.test/login")).toBe(
      "https://d2c.test/api/auth/signout?return=https%3A%2F%2Fboard.test%2Flogin",
    )
  })
})
