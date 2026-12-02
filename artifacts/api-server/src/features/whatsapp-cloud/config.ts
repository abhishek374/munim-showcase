/**
 * Environment configuration for the official WhatsApp Business (Cloud) API.
 *
 * SEPARATE TRANSPORT from features/whatsapp (Baileys). Nothing in this feature
 * touches that one: Baileys keeps doing outbound pulse/board delivery over the
 * unofficial protocol, this does inbound + outbound DMs over Meta's Graph API.
 * Two jobs, two transports, no shared credentials — see
 * .agents/specs/whatsapp-ask-munim-plan-2026-09-04.md D1.
 *
 * Read per call rather than captured at import time so a test can set the vars
 * and so a deploy that adds a secret does not need the module graph rebuilt.
 */

export interface CloudApiConfig {
  /** System User token with whatsapp_business_messaging. NOT the 24h dashboard token. */
  accessToken: string;
  /** The business number's id — the path segment of the /messages endpoint. */
  phoneNumberId: string;
  /** WhatsApp Business Account id. Not needed to send; kept for management calls. */
  wabaId: string | null;
  /** Echoed back during Meta's GET subscription handshake. Our own choice of string. */
  verifyToken: string;
  /** The Meta app secret, for X-Hub-Signature-256. */
  appSecret: string | null;
  /** Graph API version, e.g. "v21.0". */
  graphVersion: string;
}

/**
 * Why v21.0 and not "latest": Meta has no floating alias, and an unpinned
 * version would silently change the payload shape under a running deploy.
 * Overridable so a bump does not need a code change.
 */
const DEFAULT_GRAPH_VERSION = "v21.0";

const env = (name: string): string | null => {
  const v = process.env[name];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
};

/**
 * The configured Cloud API credentials, or null when the feature is not set up.
 *
 * Null is the normal state on any deploy the founder has not yet added
 * secrets to, and every caller must treat it as "this feature is off" rather
 * than an error: the webhook returns 404 (indistinguishable from "no such
 * app" to a scanner) and nothing else in the server changes. A throw here
 * would take down boot for an unconfigured optional feature.
 */
export function cloudApiConfig(): CloudApiConfig | null {
  const accessToken = env("WHATSAPP_CLOUD_ACCESS_TOKEN");
  const phoneNumberId = env("WHATSAPP_CLOUD_PHONE_NUMBER_ID");
  const verifyToken = env("WHATSAPP_CLOUD_VERIFY_TOKEN");

  // These three are the irreducible minimum: without the token and phone
  // number id nothing can be sent, and without the verify token Meta can
  // never complete the subscription handshake in the first place.
  if (!accessToken || !phoneNumberId || !verifyToken) return null;

  return {
    accessToken,
    phoneNumberId,
    wabaId: env("WHATSAPP_CLOUD_WABA_ID"),
    verifyToken,
    appSecret: env("WHATSAPP_CLOUD_APP_SECRET"),
    graphVersion: env("WHATSAPP_CLOUD_GRAPH_VERSION") ?? DEFAULT_GRAPH_VERSION,
  };
}

/**
 * Which env vars are set — for the admin status endpoint and boot logging.
 * Never returns a value, only whether one is present, so a status call can
 * never become a credential leak.
 */
export function cloudApiConfigStatus(): Record<string, boolean> {
  return {
    WHATSAPP_CLOUD_ACCESS_TOKEN: env("WHATSAPP_CLOUD_ACCESS_TOKEN") !== null,
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: env("WHATSAPP_CLOUD_PHONE_NUMBER_ID") !== null,
    WHATSAPP_CLOUD_WABA_ID: env("WHATSAPP_CLOUD_WABA_ID") !== null,
    WHATSAPP_CLOUD_VERIFY_TOKEN: env("WHATSAPP_CLOUD_VERIFY_TOKEN") !== null,
    WHATSAPP_CLOUD_APP_SECRET: env("WHATSAPP_CLOUD_APP_SECRET") !== null,
  };
}
