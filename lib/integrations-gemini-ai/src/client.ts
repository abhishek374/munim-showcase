import { GoogleGenAI, ServiceTier } from "@google/genai";
import { installGeminiPolicy, raiseFetchTimeouts, readGeminiPolicy, type GeminiPolicy } from "./policy";

/**
 * Gemini client — Google directly (GEMINI_API_KEY), or a managed proxy where
 * one is configured.
 *
 * A hosting platform can provision AI_INTEGRATIONS_GEMINI_BASE_URL (a local
 * sidecar) plus a compatibility key that is NOT a Google API key. That only
 * works on that platform: nothing listens on the sidecar's port anywhere
 * else, so every call fails with "fetch failed" — which reads like a bad key
 * and isn't one.
 *
 * So the base URL is optional. With it (and no direct key) the proxy is used,
 * on the platform's billing and quota. Without it, the SDK's own endpoint is
 * used with a Google AI Studio key from GEMINI_API_KEY — the normal path, on
 * Fly and on a laptop.
 *
 * Both paths are the same model and the same prompt, so an answer verified
 * locally is the answer production gives.
 */

const proxyBaseUrl = process.env.AI_INTEGRATIONS_GEMINI_BASE_URL;
const proxyKey = process.env.AI_INTEGRATIONS_GEMINI_API_KEY;
/** A real Google AI Studio key, the normal path. */
const directKey = process.env.GEMINI_API_KEY;

// The direct key wins when both exist. A platform can keep injecting the
// proxy variables after the app has switched to a direct key, and the proxy
// supported a narrower model list (it rejects aliases like
// "gemini-flash-latest" with UNSUPPORTED_MODEL). Preferring the direct key
// keeps dev and production on the identical code path.
const useProxy = Boolean(proxyBaseUrl && proxyKey && !directKey);

if (!useProxy && !directKey) {
  throw new Error(
    "No Gemini credentials. Set GEMINI_API_KEY to a Google AI Studio key to call " +
      "Google directly (or configure a managed proxy with " +
      "AI_INTEGRATIONS_GEMINI_BASE_URL + AI_INTEGRATIONS_GEMINI_API_KEY).",
  );
}

export const ai = useProxy
  ? new GoogleGenAI({
      apiKey: proxyKey,
      httpOptions: {
        // apiVersion is blanked deliberately — the proxy exposes the API at the
        // base URL root rather than under /v1beta.
        apiVersion: "",
        baseUrl: proxyBaseUrl,
      },
    })
  : new GoogleGenAI({ apiKey: directKey });

/**
 * GEMINI_API_KEY_DEMO (optional): a key on a separate Google Cloud project, so
 * the visitor demo's guests spend on their own billing account. A guest
 * request's generateContent calls go out on it (policy.ts
 * setRequestKeyResolver; the app answers "demo" inside a guest's request);
 * everything else — and every guest call when it is unset — uses the main key.
 * Embeddings and graph.db builds call Google with GEMINI_API_KEY directly and
 * never read this. Direct Google only (not the managed proxy). Never logged.
 */
const demoKey = process.env.GEMINI_API_KEY_DEMO?.trim();
const demoAi = !useProxy && demoKey ? new GoogleGenAI({ apiKey: demoKey }) : undefined;

/**
 * Service tier and model fallback (policy.ts) — GEMINI_SERVICE_TIER and
 * GEMINI_MODEL_FALLBACKS, both off unless set. Installed here, on the one
 * shared client, so every generateContent caller is covered; with both unset
 * nothing is installed and the client is exactly the SDK's.
 */
export const geminiPolicy: GeminiPolicy = readGeminiPolicy();
// One line at startup so `fly logs` shows what live traffic runs on.
console.info(JSON.stringify({ level: "info", msg: "gemini request policy", tier: geminiPolicy.tier ?? "standard (none sent)", fallbackChain: geminiPolicy.chain, demoKey: Boolean(demoAi) }));
// Installed even when the env asks for nothing: a request may carry its own
// tier (the visitor demo's guest questions run on Flex, setRequestTierResolver)
// or its own key (the demo client). With no env policy and no per-request tier
// the request is passed through unchanged (withServiceTier returns the same
// object, no fallover chain).
installGeminiPolicy(ai.models, geminiPolicy, undefined, { always: true, ...(demoAi ? { demo: demoAi.models } : {}) });
if (geminiPolicy.tier === ServiceTier.FLEX) raiseFetchTimeouts();

/** Which path is live, for startup logging and diagnostics. */
export const geminiTransport: "managed-proxy" | "google-direct" = useProxy
  ? "managed-proxy"
  : "google-direct";
