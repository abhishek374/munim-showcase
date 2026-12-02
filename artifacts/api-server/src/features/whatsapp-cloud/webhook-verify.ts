/**
 * Meta webhook authentication — the GET subscription handshake and the POST
 * payload signature.
 *
 * Pure: takes strings and buffers, returns verdicts. No Express, no database,
 * no env reads, so the security-critical comparisons are unit-testable without
 * a server. routes.ts is the only place that turns these verdicts into HTTP.
 */
import crypto from "node:crypto";

// ── GET handshake ─────────────────────────────────────────────────────────────

export type HandshakeResult =
  | { ok: true; challenge: string }
  | { ok: false; reason: "mode" | "token" | "challenge" };

/**
 * Meta's subscription handshake: it GETs the webhook with hub.mode=subscribe,
 * the verify token the app was configured with, and a random challenge, and
 * expects the challenge echoed back as a bare body.
 *
 * The token comparison is timing-safe for the same reason the shared-secret
 * schedule-tick route's is: this endpoint is public by necessity (Meta cannot
 * authenticate), so it is the one place an attacker can probe the secret
 * without a session.
 */
export function verifyHandshake(
  query: { mode?: unknown; token?: unknown; challenge?: unknown },
  expectedVerifyToken: string,
): HandshakeResult {
  if (query.mode !== "subscribe") return { ok: false, reason: "mode" };

  const token = typeof query.token === "string" ? query.token : "";
  if (!timingSafeEquals(expectedVerifyToken, token)) return { ok: false, reason: "token" };

  // Meta always sends one; a request without it is not the handshake, and
  // echoing an empty body would look like success to the dashboard while
  // leaving the subscription unverified.
  const challenge = typeof query.challenge === "string" ? query.challenge : "";
  if (challenge.length === 0) return { ok: false, reason: "challenge" };

  return { ok: true, challenge };
}

// ── POST signature ────────────────────────────────────────────────────────────

export type SignatureResult =
  | { ok: true }
  | { ok: false; reason: "no-app-secret" | "missing-header" | "malformed-header" | "no-raw-body" | "mismatch" };

/**
 * Verify X-Hub-Signature-256 over the RAW request bytes.
 *
 * `rawBody` must be the exact bytes Meta sent, not a re-serialised parse —
 * see the express.json `verify` hook in app.ts for why.
 *
 * "no-app-secret" is returned rather than throwing or passing: whether an
 * unsigned-but-otherwise-valid delivery should be processed is a POLICY
 * question (during first setup the app secret may not be wired yet), and
 * policy belongs to the route, not to the crypto.
 */
export function verifySignature(
  rawBody: Buffer | string | undefined,
  header: string | undefined,
  appSecret: string | null,
): SignatureResult {
  if (!appSecret) return { ok: false, reason: "no-app-secret" };
  if (!header) return { ok: false, reason: "missing-header" };
  if (rawBody === undefined) return { ok: false, reason: "no-raw-body" };

  const prefix = "sha256=";
  if (!header.startsWith(prefix)) return { ok: false, reason: "malformed-header" };
  const provided = header.slice(prefix.length);
  // A non-hex or wrong-length digest cannot match anything; rejecting it here
  // keeps timingSafeEquals from having to reason about malformed input.
  if (!/^[0-9a-f]{64}$/i.test(provided)) return { ok: false, reason: "malformed-header" };

  const expected = crypto
    .createHmac("sha256", appSecret)
    .update(typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody)
    .digest("hex");

  return timingSafeEquals(expected, provided.toLowerCase()) ? { ok: true } : { ok: false, reason: "mismatch" };
}

/**
 * Constant-time string comparison.
 *
 * crypto.timingSafeEqual throws on length mismatch, which would itself leak
 * length through the exception path, so unequal lengths short-circuit to false
 * before it is called — the same shape as materializations' timingSafeTokenEquals.
 */
function timingSafeEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
