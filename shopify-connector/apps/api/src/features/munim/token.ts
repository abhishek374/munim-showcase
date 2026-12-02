// The sign-in token d2c hands to a brand's Munim board (.agents/specs/munim-brand-contract.md §3):
//   base64url(JSON payload) + "." + base64url(HMAC-SHA256(MUNIM_SSO_SECRET, payload_b64))
// Munim verifies the signature, aud, exp (at most 120 s after iat) and a single-use nonce.
// The shared test vector in munim.test.ts is copied verbatim into Munim's sso.test.ts, so
// the two implementations provably agree.
import { createHmac, randomBytes } from "node:crypto";

export interface MunimSsoPayload {
  v: 1;
  iss: "munim-d2c";
  aud: string; // the board's base URL
  sub: string; // d2c user id
  email: string;
  name: string;
  org_id: string;
  brand_id: string; // the store's tenant id
  role: "admin" | "viewer";
  store_scope: string[] | null; // null = the whole brand
  iat: number; // seconds
  exp: number; // seconds, at most iat + 120
  nonce: string;
}

/** How long a link works. The contract allows up to 120 s; one click needs far less. */
export const SSO_TTL_SECONDS = 60;

export function signMunimSsoToken(payload: MunimSsoPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function newNonce(): string {
  return randomBytes(16).toString("base64url");
}
