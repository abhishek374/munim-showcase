/**
 * The visitor demo's guest: who is one, what one may do, and what one may see.
 *
 * A guest is a session that GET/POST /api/demo/enter started (guest.ts). It is
 * bound to the DEMO brand only — requireAuth runs every guest request as
 * DEMO_BRAND_ID whatever the user row says, so no row, cookie, body or header
 * can point a guest at a real brand. This module is pure (no DB, no session
 * store): requireAuth asks it, and the tests call it directly.
 *
 * The rules (founder, 5-Oct-2026: "exactly like the Munim app, with all the
 * features apart from WhatsApp (coming soon)"):
 *   - READ everything the demo brand has: boards, actions, pulses and digest
 *     cards, configuration screens, the metric dictionary, Ask.
 *   - WRITE nothing, enforced here on the server (the UI hiding a button is a
 *     courtesy, not the guard). The only writes a guest's visit needs are
 *     allowlisted below: asking a question (capped, guest-quota.ts) and
 *     opening / starting their own Ask conversation, plus two read-only POSTs
 *     the pulse preview uses to compute a card. Everything else that is not
 *     GET / HEAD / OPTIONS is refused with the friendly demo message.
 *   - WhatsApp (connection, channels, subscriptions, delivery log) is "coming
 *     soon" for guests, reads included: those screens hold real phone numbers.
 *   - Personal data in any JSON a guest receives (teammates' emails, WhatsApp
 *     ids, phone numbers) is masked (scrubForGuest) — the demo brand's rows were
 *     made by real people.
 */
import type { Request, Response } from "express";

export const GUEST_EMAIL_DOMAIN = "demo-guest.munim.invalid";

/** The guest marker kept in the (server-side) express session. */
export interface GuestSession {
  /** Random visitor id, also in the signed `munim_demo_vid` cookie (rate limits). */
  vid: string;
  /** Epoch ms when the guest visit ends (DEMO_GUEST_TTL_HOURS, default 24). */
  exp: number;
}

const VID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isValidVid(v: unknown): v is string {
  return typeof v === "string" && VID_RE.test(v);
}

/** The guest marker of this request's session, or null for every other session. */
export function guestOf(req: Request): GuestSession | null {
  const g = (req.session as { guest?: unknown } | undefined)?.guest as Partial<GuestSession> | undefined;
  if (!g || !isValidVid(g.vid) || typeof g.exp !== "number") return null;
  return { vid: g.vid, exp: g.exp };
}

export function guestEmail(vid: string): string {
  return `guest-${vid.toLowerCase()}@${GUEST_EMAIL_DOMAIN}`;
}

export function isGuestEmail(email: string | null | undefined): boolean {
  return typeof email === "string" && email.toLowerCase().endsWith(`@${GUEST_EMAIL_DOMAIN}`);
}

// ── What a guest may do ───────────────────────────────────────────────────────

export const DEMO_READ_ONLY_MESSAGE = "This is a demo — sign up to use it on your store.";
export const DEMO_COMING_SOON_MESSAGE = "WhatsApp delivery is coming soon to the demo.";

export type GuestRefusal = {
  status: number;
  body: { error: string; code: "demo_read_only" | "demo_coming_soon"; demo: true };
};

/** WhatsApp surfaces: refused for guests, reads included (real phone numbers live there). */
const COMING_SOON: RegExp[] = [/^\/whatsapp(\/|$)/, /^\/whatsapp-cloud(\/|$)/, /^\/channels(\/|$)/];

/** Reads a guest does not get: the account directory and the operator's spend meter. */
const HIDDEN_READS: RegExp[] = [/^\/auth\/users\/?$/, /\/llm-usage\/?$/];

/** The writes a guest's visit needs (method, path). Nothing else. */
const ALLOWED_WRITES: [string, RegExp][] = [
  // Ask Munim — capped per visitor and per day (guest-quota.ts, in the route).
  ["POST", /^\/ask\/?$/],
  // Their own Ask conversations: start one, open one.
  ["POST", /^\/conversation\/threads\/?$/],
  ["POST", /^\/conversation\/[0-9a-f-]{36}\/resume\/?$/i],
  // Read-only computations the pulse preview POSTs (nothing is written).
  ["POST", /^\/pulses\/meta\/(live-available|preview-model)\/?$/],
];

/** "allow", or the refusal to send. `path` is the API path without the /api prefix. */
export function guestAccess(method: string, path: string): "allow" | GuestRefusal {
  const m = method.toUpperCase();
  const p = path.split("?")[0] ?? path;
  if (COMING_SOON.some((re) => re.test(p))) {
    return { status: 403, body: { error: DEMO_COMING_SOON_MESSAGE, code: "demo_coming_soon", demo: true } };
  }
  const readOnly = { status: 403, body: { error: DEMO_READ_ONLY_MESSAGE, code: "demo_read_only" as const, demo: true as const } };
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") {
    return HIDDEN_READS.some((re) => re.test(p)) ? readOnly : "allow";
  }
  return ALLOWED_WRITES.some(([wm, re]) => wm === m && re.test(p)) ? "allow" : readOnly;
}

/** The request's API path (no /api prefix, no query) — what guestAccess judges. */
export function apiPathOf(req: Request): string {
  const raw = (req.originalUrl ?? req.url ?? "").split("?")[0] ?? "";
  return raw.replace(/^\/api(?=\/|$)/, "") || "/";
}

// ── What a guest may see ──────────────────────────────────────────────────────

const PII_KEYS = /^(wajid|jid|phone|phonenumber|phone_number|msisdn|e164|wa_jid|whatsappnumber)$/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const WA_ID_RE = /\b\d{6,}(?:-\d+)?@(?:s\.whatsapp\.net|c\.us|g\.us|lid)\b/g;
const IN_PHONE_RE = /(?:\+91[\s-]?\d{5}[\s-]?\d{5}|\b91\d{10}\b)/g;

function maskString(s: string): string {
  if (!s.includes("@") && !/\d{10}/.test(s.replace(/[\s-]/g, ""))) return s;
  return s
    .replace(WA_ID_RE, "hidden in the demo")
    .replace(EMAIL_RE, (e) => (isGuestEmail(e) ? e : "a teammate"))
    .replace(IN_PHONE_RE, "hidden in the demo");
}

/** A copy of `body` with personal data masked. Strings stay strings, so no UI breaks on a shape. */
export function scrubPii(body: unknown, depth = 0): unknown {
  if (depth > 40) return body;
  if (typeof body === "string") return maskString(body);
  if (Array.isArray(body)) return body.map((v) => scrubPii(v, depth + 1));
  if (body && typeof body === "object") {
    if (body instanceof Date || Buffer.isBuffer(body)) return body;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      out[k] = PII_KEYS.test(k) && v != null ? "hidden in the demo" : scrubPii(v, depth + 1);
    }
    return out;
  }
  return body;
}

/** Mask personal data in every JSON body this response sends. */
export function scrubForGuest(res: Response): void {
  const send = res.json.bind(res);
  res.json = ((body: unknown) => send(scrubPii(body))) as Response["json"];
}
