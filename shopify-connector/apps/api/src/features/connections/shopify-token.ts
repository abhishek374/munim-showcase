// Shopify OAuth tokens. Shopify's Admin API no longer accepts non-expiring offline tokens
// (seen 1-Oct-2026: "Non-expiring access tokens are no longer accepted"). So we ask for an
// expiring one: the access token lasts 1 hour and comes with a refresh token that lasts
// 90 days, and every refresh returns a new pair (shopify.dev, offline access tokens, read
// 1-Oct-2026). The pair is stored encrypted as one envelope; the data service only ever
// sees a current access token.
import { HttpError } from "./errors.js";

export interface ShopifyToken {
  access_token: string;
  scope: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  // Online (per-user) tokens only: the staff member who approved. Never stored.
  associated_user?: ShopifyStaffUser;
}

/** The staff member behind an online token (shopify.dev, online access tokens). Shopify says
 *  to trust `email` only when `email_verified` is true. */
export interface ShopifyStaffUser {
  id: string;
  email: string;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  accountOwner: boolean;
  collaborator: boolean;
}

function staffUser(u: any): ShopifyStaffUser | undefined {
  if (!u || typeof u !== "object" || u.id == null) return undefined;
  return {
    id: String(u.id),
    email: typeof u.email === "string" ? u.email : "",
    emailVerified: u.email_verified === true,
    firstName: typeof u.first_name === "string" && u.first_name ? u.first_name : null,
    lastName: typeof u.last_name === "string" && u.last_name ? u.last_name : null,
    accountOwner: u.account_owner === true,
    collaborator: u.collaborator === true,
  };
}

/** What is stored for an OAuth connection with an expiring token. */
export interface OAuthSecret {
  kind: "shopify_oauth";
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}

/** Refresh when less than this is left, so a pull never starts on a token about to lapse. */
export const REFRESH_MARGIN_MS = 10 * 60 * 1000;

/** A token request Shopify refused; `oauthError` is its `error` field (e.g. "invalid_subject_token"). */
export class ShopifyTokenError extends HttpError {
  constructor(
    message: string,
    public oauthError?: string,
  ) {
    super(502, message, "oauth_exchange_failed");
  }
}

async function tokenRequest(shop: string, params: Record<string, string>): Promise<ShopifyToken> {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body: any = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* HTML error page: fall through with the status */
  }
  if (!res.ok || !body.access_token) {
    const detail = body.error_description || body.error || text.match(/<title>([^<]*)<\/title>/)?.[1] || `HTTP ${res.status}`;
    throw new ShopifyTokenError(`Shopify did not issue a token: ${detail}`.slice(0, 300), typeof body.error === "string" ? body.error : undefined);
  }
  return {
    access_token: String(body.access_token),
    scope: String(body.scope ?? ""),
    expires_in: body.expires_in == null ? undefined : Number(body.expires_in),
    refresh_token: body.refresh_token == null ? undefined : String(body.refresh_token),
    refresh_token_expires_in: body.refresh_token_expires_in == null ? undefined : Number(body.refresh_token_expires_in),
    associated_user: staffUser(body.associated_user),
  };
}

/** The authorization code → an expiring offline token (`expiring=1`). */
export function exchangeCode(shop: string, code: string, apiKey: string, apiSecret: string) {
  return tokenRequest(shop, { client_id: apiKey, client_secret: apiSecret, code, expiring: "1" });
}

/** The authorization code of a per-user grant → an online token with `associated_user`.
 *  Used only to learn who opened the app; the token itself is dropped. */
export function exchangeUserCode(shop: string, code: string, apiKey: string, apiSecret: string) {
  return tokenRequest(shop, { client_id: apiKey, client_secret: apiSecret, code });
}

export function refreshAccessToken(shop: string, refreshToken: string, apiKey: string, apiSecret: string) {
  return tokenRequest(shop, { client_id: apiKey, client_secret: apiSecret, grant_type: "refresh_token", refresh_token: refreshToken });
}

/**
 * A store's non-expiring offline token (installed before expiring tokens, 1-Oct-2026) → an
 * expiring pair, no merchant involved (shopify.dev "Migrate to expiring offline access
 * tokens", read 5-Oct-2026). Shopify revokes the old token on success, so the new pair must
 * be stored before anything else runs. A token our app did not issue (a merchant's own app,
 * pasted) is refused with `invalid_subject_token`. Public apps must be done by 1-Jan-2027.
 */
export function migrateOfflineToken(shop: string, token: string, apiKey: string, apiSecret: string) {
  return tokenRequest(shop, {
    client_id: apiKey,
    client_secret: apiSecret,
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: token,
    subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    expiring: "1",
  });
}

/** A stored bare token: a pasted one, or one our app issued before expiring tokens. */
export function isBareToken(stored: string): boolean {
  return !stored.startsWith("{");
}

/** A bare token Shopify would not migrate (not our app's): kept and used as-is, never tried again. */
export interface StaticSecret {
  kind: "shopify_static";
  accessToken: string;
}

export function staticSecret(accessToken: string): string {
  return JSON.stringify({ kind: "shopify_static", accessToken } satisfies StaticSecret);
}

export function parseStaticSecret(stored: string): StaticSecret | undefined {
  if (!stored.startsWith("{")) return undefined;
  try {
    const o = JSON.parse(stored);
    return o?.kind === "shopify_static" && typeof o.accessToken === "string" ? (o as StaticSecret) : undefined;
  } catch {
    return undefined;
  }
}

/** What to store for a token: the envelope when it expires, the bare token when it does not. */
export function storedSecretFor(t: ShopifyToken, now = Date.now()): string {
  if (!t.refresh_token) return t.access_token;
  const envelope: OAuthSecret = {
    kind: "shopify_oauth",
    accessToken: t.access_token,
    expiresAt: now + (t.expires_in ?? 3600) * 1000,
    refreshToken: t.refresh_token,
    refreshExpiresAt: now + (t.refresh_token_expires_in ?? 90 * 86400) * 1000,
  };
  return JSON.stringify(envelope);
}

export function parseOAuthSecret(stored: string): OAuthSecret | undefined {
  if (!stored.startsWith("{")) return undefined;
  try {
    const o = JSON.parse(stored);
    return o?.kind === "shopify_oauth" && typeof o.accessToken === "string" && typeof o.refreshToken === "string" ? (o as OAuthSecret) : undefined;
  } catch {
    return undefined;
  }
}
