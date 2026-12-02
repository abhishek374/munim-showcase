/**
 * The Ask page's conversations rail: whether it starts open.
 *
 * Founder, 5-Oct-2026: the Ask page loaded with the left pane collapsed. It
 * now starts OPEN at desktop widths (beside a fresh Ask conversation) and
 * collapsed on phones; the user's own open / collapse choice is remembered in
 * localStorage and wins from then on.
 */

export function readAskStorageFlag(key: string, fallback = false): boolean {
  try {
    const saved = window.localStorage.getItem(key)
    if (saved !== null) return saved === "true"
    // Migrate the first version of this preference, which used sessionStorage.
    const session = window.sessionStorage.getItem(key)
    if (session !== null) return session === "true"
    return fallback
  } catch {
    return fallback
  }
}

/**
 * The conversations rail opens by default at desktop widths (founder, 5-Oct:
 * the Ask page loaded with the left pane collapsed) — at `lg` and up, where
 * it sits beside the conversation instead of over it. Phones and tablets keep
 * it collapsed. Once the user opens or collapses it, their choice wins
 * (localStorage, ASK_HISTORY_OPEN_KEY).
 */
export function defaultHistoryOpen(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : false
  } catch {
    return false
  }
}
