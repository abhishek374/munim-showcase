/**
 * Ask's conversations rail starts open on desktop, collapsed on phones, and
 * the user's own choice (localStorage) wins (founder, 5-Oct-2026).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { defaultHistoryOpen, readAskStorageFlag } from "./history-rail"

const KEY = "munim.ask.historyOpen"

function viewport(desktop: boolean) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) => ({ matches: desktop && query.includes("1024"), media: query }) as unknown as MediaQueryList,
  )
}

afterEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
})

describe("the Ask conversations rail", () => {
  it("starts open at desktop widths and collapsed on phones", () => {
    viewport(true)
    expect(defaultHistoryOpen()).toBe(true)
    expect(readAskStorageFlag(KEY, defaultHistoryOpen())).toBe(true)
    viewport(false)
    expect(defaultHistoryOpen()).toBe(false)
    expect(readAskStorageFlag(KEY, defaultHistoryOpen())).toBe(false)
  })

  it("remembers the user's choice over the default", () => {
    viewport(true)
    window.localStorage.setItem(KEY, "false")
    expect(readAskStorageFlag(KEY, defaultHistoryOpen())).toBe(false)
    viewport(false)
    window.localStorage.setItem(KEY, "true")
    expect(readAskStorageFlag(KEY, defaultHistoryOpen())).toBe(true)
  })

  it("still reads the first version of the preference (sessionStorage)", () => {
    viewport(true)
    window.sessionStorage.setItem(KEY, "false")
    expect(readAskStorageFlag(KEY, defaultHistoryOpen())).toBe(false)
  })
})
