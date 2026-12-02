/**
 * The public demo (/demo, sample brand "GG Gifts") renders Munim's real board components against
 * frozen fixtures. In demo mode:
 *   - every /api/v3 read goes to /api/demo/v3 (read-only fixtures, features/demo on the API);
 *   - every write, ask, pulse or refresh control is hidden, and any write call throws.
 * One check, read from the URL, so a component anywhere in the tree can ask it without a provider.
 */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

export function isDemoMode(): boolean {
  if (typeof window === "undefined") return false
  const path = window.location.pathname.slice(window.location.pathname.startsWith(BASE) ? BASE.length : 0)
  return /^\/demo(\/|$)/.test(path)
}

/** The demo's pinned "now" for hour-of-day tiles (fixtures recorded at this hour). */
export const DEMO_NOW_HOUR = 16

/** Rewrites an /api/v3 path to the demo's fixtures when in demo mode. */
export function demoPath(path: string): string {
  return isDemoMode() ? path.replace(/^\/api\/v3\//, "/api/demo/v3/") : path
}
