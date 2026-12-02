/**
 * A session that ends while the app is open (an expired cookie, a rotated
 * SESSION_SECRET, an admin removing the user) used to leave every card printing
 * "401 /api/v3/… Authentication required". Every API client here (v3, boards,
 * pulse, digest, Ask, the generated client) goes through window.fetch, so one
 * watch on fetch sees them all: a 401 from our own /api — other than the auth
 * routes, which answer 401 as their normal "not signed in" — raises
 * SESSION_EXPIRED_EVENT, and AuthProvider signs the tab out and sends the
 * person to /login (and, for a d2c user, back to "Open your board").
 */
export const SESSION_EXPIRED_EVENT = "munim:session-expired"

/** True for a 401 from one of our API routes that means "this session is gone". */
export function isSessionExpiry(url: string, status: number, origin: string): boolean {
  if (status !== 401) return false
  let u: URL
  try {
    u = new URL(url, origin)
  } catch {
    return false
  }
  if (u.origin !== origin) return false
  const p = u.pathname.replace(/^.*?(?=\/api\/)/, "")
  if (!p.startsWith("/api/")) return false
  // /api/auth/*: /me and /login answer 401 for "not signed in" / "wrong password".
  // /api/demo/*: the visitor demo has its own ended-visit screen (GuestChrome).
  return !p.startsWith("/api/auth/") && !p.startsWith("/api/demo/")
}

let installed = false

/** Wrap window.fetch once. Safe to call more than once. */
export function installSessionExpiryWatch(win: Window & typeof globalThis = window): void {
  if (installed || typeof win.fetch !== "function") return
  installed = true
  const original = win.fetch.bind(win)
  win.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await original(input, init)
    if (res.status === 401) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (isSessionExpiry(url, res.status, win.location.origin)) {
        win.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT, { detail: { url } }))
      }
    }
    return res
  }
}

/** Test hook. */
export function _resetSessionExpiryWatchForTests(): void {
  installed = false
}

// Where a signed-out d2c user signs in again: the control plane's page, kept
// for the /login screen this tab lands on (sessionStorage: this tab only).
const SIGN_IN_AGAIN_KEY = "munim.signInAgain"

export interface SignInAgain {
  /** The d2c control plane's origin, when the user came from there. */
  controlPlaneUrl: string | null
  /** Who was signed in, masked ("abhi…@gmail.com"): the full address never sits in storage. */
  maskedEmail?: string | null
}

/**
 * "founder@example.com" -> "abhi…@gmail.com": the first few characters of the local
 * part (at most 4, never more than half of it) and the whole domain. Null for anything that
 * is not an email, so the button falls back to its plain label.
 */
export function maskEmail(email: string | null | undefined): string | null {
  const v = (email ?? "").trim()
  const at = v.lastIndexOf("@")
  if (at < 1 || at === v.length - 1) return null
  const local = v.slice(0, at)
  const domain = v.slice(at + 1)
  const keep = Math.min(4, Math.ceil(local.length / 2))
  return `${local.slice(0, keep)}…@${domain}`
}

export function rememberSignInAgain(v: SignInAgain): void {
  try {
    sessionStorage.setItem(SIGN_IN_AGAIN_KEY, JSON.stringify(v))
  } catch {
    // storage blocked: /login still shows the plain sign-in form
  }
}

export function readSignInAgain(): SignInAgain | null {
  try {
    const raw = sessionStorage.getItem(SIGN_IN_AGAIN_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as SignInAgain
    return {
      controlPlaneUrl: typeof v?.controlPlaneUrl === "string" ? v.controlPlaneUrl : null,
      maskedEmail: typeof v?.maskedEmail === "string" ? v.maskedEmail : null,
    }
  } catch {
    return null
  }
}

export function clearSignInAgain(): void {
  try {
    sessionStorage.removeItem(SIGN_IN_AGAIN_KEY)
  } catch {
    // nothing to clear
  }
}

/** The d2c page that has the "Open your board" button. */
export function controlPlaneHome(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/app`
}

/**
 * One sign-out (d2c docs/features/munim.md "One sign-out"): after a person CHOOSES to sign
 * out of the board, the browser goes to d2c's GET /api/auth/signout, which ends the d2c
 * session too and sends the browser back to `returnTo` (this board's /login; d2c redirects
 * only to a board origin it knows). A cross-site fetch cannot clear d2c's cookie, so this is
 * a top-level navigation. Never used when the session merely expired.
 */
export function controlPlaneSignOut(origin: string, returnTo: string): string {
  return `${origin.replace(/\/+$/, "")}/api/auth/signout?return=${encodeURIComponent(returnTo)}`
}

/** A top-level navigation; one seam so tests can see it (jsdom cannot navigate). */
export function leaveTo(url: string): void {
  window.location.assign(url)
}
