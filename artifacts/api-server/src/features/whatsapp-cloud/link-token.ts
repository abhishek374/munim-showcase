/**
 * The token d2c sends to POST /api/whatsapp-cloud/link: "link this verified
 * number for my organisation's brand" (or "unlink it").
 *
 * Same trust as "Open your board" (features/auth/sso.ts): signed by d2c with
 * MUNIM_SSO_SECRET, short-lived (exp at most 120 s after iat), audience = this
 * board's base URL, a single-use nonce (the sso_nonce table). No new secret.
 *
 *   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, "wa-link." + payload_b64))
 *
 * The "wa-link." prefix separates the two token kinds by construction: a
 * sign-in token can never pass as a link token, nor the reverse, whatever the
 * claims say. The shared test vector in link.test.ts is copied verbatim into
 * d2c's whatsapp-link.test.ts, so the two implementations provably agree.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalisePhone } from "./phone.js";

export interface WaLinkPayload {
  v: 1;
  iss: "munim-d2c";
  typ: "wa-link";
  aud: string;
  org_id: string;
  /** d2c's store (tenant) id = this deployment's brand id. */
  brand_id: string;
  action: "link" | "unlink";
  /** Digits, country code first. */
  phone: string;
  /** The name the admin typed on d2c; a display label only. */
  label: string | null;
  /** The organisation member this number belongs to (email verified on d2c), or null. */
  member: { sub: string; email: string } | null;
  iat: number;
  exp: number;
  nonce: string;
}

export const LINK_MAX_LIFETIME_S = 120;
const CLOCK_SKEW_S = 30;

export type LinkTokenFailure = "malformed" | "bad_signature" | "bad_claims" | "wrong_audience" | "wrong_brand" | "too_long" | "expired";
export type LinkTokenCheck = { ok: true; payload: WaLinkPayload } | { ok: false; reason: LinkTokenFailure };

export function linkMac(secret: string, body: string): string {
  return createHmac("sha256", secret).update(`wa-link.${body}`).digest("base64url");
}

/** d2c's side, kept here for the shared vector and tests. */
export function signLinkToken(payload: WaLinkPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${linkMac(secret, body)}`;
}

const trimSlash = (u: string) => u.replace(/\/+$/, "");

export function checkLinkToken(
  token: string,
  opts: { secret: string; audience: string; brandOk: (brandId: string) => boolean; nowMs: number },
): LinkTokenCheck {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };
  const [body, mac] = parts as [string, string];
  const a = Buffer.from(mac);
  const b = Buffer.from(linkMac(opts.secret, body));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };

  let p: WaLinkPayload;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as WaLinkPayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const memberOk =
    p?.member === null ||
    (typeof p?.member === "object" &&
      typeof p.member.sub === "string" &&
      typeof p.member.email === "string" &&
      /^[^\s@]+@[^\s@]+$/.test(p.member.email));
  if (
    !p ||
    p.v !== 1 ||
    p.iss !== "munim-d2c" ||
    p.typ !== "wa-link" ||
    (p.action !== "link" && p.action !== "unlink") ||
    typeof p.org_id !== "string" ||
    !p.org_id ||
    typeof p.brand_id !== "string" ||
    !normalisePhone(p.phone) ||
    !(p.label === null || typeof p.label === "string") ||
    !memberOk ||
    typeof p.nonce !== "string" ||
    p.nonce.length < 8 ||
    p.nonce.length > 200 ||
    typeof p.iat !== "number" ||
    typeof p.exp !== "number"
  ) {
    return { ok: false, reason: "bad_claims" };
  }
  if (typeof p.aud !== "string" || trimSlash(p.aud) !== trimSlash(opts.audience)) return { ok: false, reason: "wrong_audience" };
  if (!opts.brandOk(p.brand_id)) return { ok: false, reason: "wrong_brand" };
  if (p.exp <= p.iat || p.exp - p.iat > LINK_MAX_LIFETIME_S) return { ok: false, reason: "too_long" };
  const now = opts.nowMs / 1000;
  if (now > p.exp || p.iat > now + CLOCK_SKEW_S) return { ok: false, reason: "expired" };
  return { ok: true, payload: p };
}

export const LINK_CLOCK_SKEW_S = CLOCK_SKEW_S;
