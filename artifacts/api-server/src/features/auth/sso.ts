/**
 * GET /api/auth/sso?token=… — sign-in from d2c ("Open your board").
 *
 * The binding contract is d2c's .agents/specs/munim-brand-contract.md §3:
 *   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(MUNIM_SSO_SECRET, payload_b64))
 *   payload = { v: 1, iss: "munim-d2c", aud, sub, email, name, org_id, brand_id,
 *               role: "admin" | "viewer", store_scope, iat, exp, nonce }
 *
 * Checks, in order: signature, version/issuer, aud (this board's base URL), brand_id (this
 * instance's brand; multi-brand: a brand this deployment holds), iat/exp (exp at most 120 s
 * after iat), then the nonce (single use). Multi-brand: the user is then bound to the token's
 * brand (users.brand_id) — or refused when the email already belongs to another brand.
 * A good token upserts the user by email, starts the normal express-session login
 * (req.session.userId, exactly as POST /login) and redirects to "/". Any failure shows a
 * plain page with a link back to d2c; the reason goes to the log, never the token.
 *
 * With MUNIM_SSO_SECRET unset the route answers 404, so a board that has not opted in
 * (live Munim) behaves exactly as before.
 *
 * Roles (two-tier admin, 5-Oct-2026, lib/admin.ts): the token's role is stored as
 * users.brand_role. A d2c "admin" becomes the admin of THEIR brand only — approve its draft
 * metrics, resolve its change requests, edit any of its boards and pulses. Deployment-wide
 * rights (LLM spend, the WhatsApp allowlist, acting in another brand) stay with the
 * super-admin emails, which a d2c role never grants. Munim has no read-only role yet, so a
 * d2c viewer is an ordinary user here, not read-only (follow-up).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import { logger } from "../../lib/logger.js";
import { brandMode, DEMO_BRAND_ID, isKnownBrand, isValidBrandId } from "../../lib/brand-context.js";
import { getBrand } from "../../lib/brand-profile.js";
import { rememberUserBrand } from "./user-brand.js";
import { forgetAdminAccount } from "../../lib/admin.js";

export interface SsoPayload {
  v: 1;
  iss: "munim-d2c";
  aud: string;
  sub: string;
  email: string;
  name?: string;
  org_id: string;
  brand_id: string;
  role: "admin" | "viewer";
  store_scope: string[] | null;
  iat: number;
  exp: number;
  nonce: string;
}

/** Where a token's single use is recorded, and where its person becomes a Munim user. */
export interface SsoStore {
  /** true the first time a nonce is seen; false when it was already used. Kept until expiresAt. */
  consumeNonce(nonce: string, expiresAt: Date): Promise<boolean>;
  /** The Munim user id for this email, creating the account (no usable password) if needed. */
  upsertUserByEmail(email: string): Promise<string>;
  /**
   * Multi-brand: record the user's brand (users.brand_id). True when the user
   * now belongs to `brandId` — newly assigned or already theirs; false when the
   * user already belongs to ANOTHER brand (a user maps to exactly one brand).
   */
  assignBrand(userId: string, brandId: string): Promise<boolean>;
  /**
   * Two-tier admin (lib/admin.ts): record the role d2c sent for the user's
   * brand (users.brand_role) — "admin" makes them that brand's admin, never a
   * super admin. Optional so a store without it still signs users in.
   */
  setBrandRole?(userId: string, role: "admin" | "viewer"): Promise<void>;
}

export const SSO_MAX_LIFETIME_S = 120;
const CLOCK_SKEW_S = 30;

export type SsoFailure =
  | "malformed"
  | "bad_signature"
  | "bad_claims"
  | "wrong_audience"
  | "wrong_brand"
  | "expired"
  | "too_long"
  | "reused"
  | "other_brand";

export type SsoCheck = { ok: true; payload: SsoPayload } | { ok: false; reason: SsoFailure };

function sameMac(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");

/**
 * Everything but the nonce: signature, claims, audience, brand and lifetime. Pure, so the
 * shared d2c/Munim test vector can run against it.
 */
export function checkSsoToken(
  token: string,
  /** brandId: the one brand this instance serves, or (multi-brand) a test of the brands it holds. */
  opts: { secret: string; audience: string; brandId: string | ((brandId: string) => boolean); nowMs: number },
): SsoCheck {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };
  const [body, mac] = parts as [string, string];
  const expected = createHmac("sha256", opts.secret).update(body).digest("base64url");
  if (!sameMac(mac, expected)) return { ok: false, reason: "bad_signature" };

  let p: SsoPayload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SsoPayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (
    !p ||
    p.v !== 1 ||
    p.iss !== "munim-d2c" ||
    typeof p.email !== "string" ||
    !/^[^\s@]+@[^\s@]+$/.test(p.email) ||
    typeof p.nonce !== "string" ||
    p.nonce.length < 8 ||
    p.nonce.length > 200 ||
    (p.role !== "admin" && p.role !== "viewer") ||
    typeof p.iat !== "number" ||
    typeof p.exp !== "number"
  ) {
    return { ok: false, reason: "bad_claims" };
  }
  if (typeof p.aud !== "string" || trimSlash(p.aud) !== trimSlash(opts.audience)) return { ok: false, reason: "wrong_audience" };
  const brandOk = typeof opts.brandId === "function" ? typeof p.brand_id === "string" && opts.brandId(p.brand_id) : p.brand_id === opts.brandId;
  if (!brandOk) return { ok: false, reason: "wrong_brand" };
  if (p.exp <= p.iat || p.exp - p.iat > SSO_MAX_LIFETIME_S) return { ok: false, reason: "too_long" };
  const now = opts.nowMs / 1000;
  if (now > p.exp || p.iat > now + CLOCK_SKEW_S) return { ok: false, reason: "expired" };
  return { ok: true, payload: p };
}

// ── Attempt limit: per address, like the demo's (features/demo/routes.ts) ─────────
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const hits = new Map<string, { n: number; resetAt: number }>();

function limited(req: Request, res: Response): boolean {
  const now = Date.now();
  const ip = req.ip ?? "unknown";
  const h = hits.get(ip);
  if (!h || h.resetAt <= now) {
    hits.set(ip, { n: 1, resetAt: now + WINDOW_MS });
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    return false;
  }
  h.n += 1;
  if (h.n <= MAX_PER_WINDOW) return false;
  res.setHeader("Retry-After", String(Math.ceil((h.resetAt - now) / 1000)));
  res.status(429).type("text/plain").send("Too many sign-in attempts. Try again in a minute.");
  return true;
}

/** Test hook. */
export function resetSsoLimitForTests(): void {
  hits.clear();
}

// ── The failure page ────────────────────────────────────────────────────────────
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function d2cUrl(): string {
  return process.env["MUNIM_D2C_URL"]?.trim() || "https://munim-d2c-web-prod.fly.dev/app";
}

function failPage(res: Response, status: number, message: string): void {
  const back = escapeHtml(d2cUrl());
  res
    .status(status)
    .type("html")
    .setHeader("Cache-Control", "no-store")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>Could not sign you in</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#1d1d1f;background:#fff}a{color:#0b57d0}</style></head>` +
        `<body><h1 style="font-size:20px">Could not sign you in</h1><p>${escapeHtml(message)}</p>` +
        `<p><a href="${back}">Back to Munim Intelligence</a>, then press “Open your board” again.</p></body></html>`,
    );
}

const MESSAGE: Record<SsoFailure, string> = {
  malformed: "This sign-in link is not valid.",
  bad_signature: "This sign-in link is not valid.",
  bad_claims: "This sign-in link is not valid.",
  wrong_audience: "This sign-in link is for a different board.",
  wrong_brand: "This sign-in link is for a different brand's board.",
  expired: "This sign-in link has expired. Links work for one minute.",
  too_long: "This sign-in link is not valid.",
  reused: "This sign-in link has already been used. Each link works once.",
  other_brand: "This email already signs in to another brand's board here. Ask Munim to move it, or sign in with another email.",
};

// ── The handler ─────────────────────────────────────────────────────────────────
function regenerate(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof req.session.regenerate !== "function") return resolve();
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function save(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
}

let defaultStore: Promise<SsoStore> | undefined;
/** Loaded on first use: @workspace/db throws at import without DATABASE_URL. */
function dbStore(): Promise<SsoStore> {
  defaultStore ??= import("./sso-store.js").then((m) => m.dbSsoStore());
  return defaultStore;
}

export function ssoHandler(opts: { store?: SsoStore; now?: () => number } = {}): RequestHandler {
  return async (req, res, next) => {
    try {
      const secret = process.env["MUNIM_SSO_SECRET"];
      if (!secret) {
        res.status(404).json({ error: "Not found" });
        return;
      }
      if (limited(req, res)) return;

      // Multi-brand (MUNIM_BRANDS_ROOT): any brand this deployment holds — the
      // token's brand_id becomes the user's brand (users.brand_id), and every
      // later request of theirs reads that brand only. Never the demo: d2c signs
      // in to real brands. Single brand: MUNIM_BRAND_ID, else the folder's own id.
      const multi = brandMode() === "multi";
      const brandId: string | ((id: string) => boolean) | undefined = multi
        ? (id: string) => id !== DEMO_BRAND_ID && isValidBrandId(id) && isKnownBrand(id)
        : process.env["MUNIM_BRAND_ID"]?.trim() || getBrand()?.brand.brand_id;
      if (!brandId) {
        logger.error("MUNIM_SSO_SECRET is set but MUNIM_BRAND_ID is not; refusing d2c sign-in");
        failPage(res, 503, "Sign-in from Munim Intelligence is not set up on this board yet.");
        return;
      }
      const audience = process.env["MUNIM_PUBLIC_URL"]?.trim() || `${req.protocol}://${req.get("host")}`;
      const token = typeof req.query["token"] === "string" ? req.query["token"] : "";
      const check = checkSsoToken(token, { secret, audience, brandId, nowMs: (opts.now ?? Date.now)() });
      if (!check.ok) {
        logger.warn({ reason: check.reason }, "d2c sign-in refused");
        failPage(res, 401, MESSAGE[check.reason]);
        return;
      }
      const p = check.payload;
      const store = opts.store ?? (await dbStore());
      if (!(await store.consumeNonce(p.nonce, new Date((p.exp + CLOCK_SKEW_S) * 1000)))) {
        logger.warn({ reason: "reused", sub: p.sub }, "d2c sign-in refused");
        failPage(res, 401, MESSAGE.reused);
        return;
      }
      const userId = await store.upsertUserByEmail(p.email.trim().toLowerCase());
      if (!(await store.assignBrand(userId, p.brand_id))) {
        logger.warn({ reason: "other_brand", sub: p.sub, brand: p.brand_id }, "d2c sign-in refused");
        failPage(res, 403, MESSAGE.other_brand);
        return;
      }
      rememberUserBrand(userId, p.brand_id);
      await store.setBrandRole?.(userId, p.role);
      forgetAdminAccount(userId);
      await regenerate(req);
      req.session.userId = userId;
      await save(req);
      logger.info({ userId, sub: p.sub, org: p.org_id, brand: p.brand_id, role: p.role }, "d2c sign-in");
      res.redirect(302, "/");
    } catch (err) {
      next(err);
    }
  };
}
