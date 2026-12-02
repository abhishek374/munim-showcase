/**
 * Gemini failure classification for the model-fallback chain (policy.ts).
 *
 * Deliberately narrower than the api-server's `isTransient`
 * (artifacts/api-server/src/features/ask/transient.ts), which decides "is
 * this worth retrying on the SAME model" and also counts timeouts and network
 * resets. This module decides "is this worth trying a DIFFERENT model": only
 * a capacity signal from Google qualifies, because another model is another
 * capacity pool, while a timeout or a reset says nothing about capacity.
 *
 * No SDK import on purpose: api-server tests mock the package root down to
 * `{ ai }`, and this file is reached through the `./errors` subpath, which
 * those mocks do not touch.
 */

function messageOf(err: unknown): string {
  return String((err as { message?: unknown })?.message ?? err);
}

/** The HTTP status the SDK attached (`ApiError.status`), when it did. */
function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown })?.status;
  return typeof s === "number" && Number.isFinite(s) ? s : undefined;
}

/**
 * A 429 that is an account stop, not a rate limit: the spending cap, the
 * prepayment credits, billing. Retrying (on any model) cannot help and only
 * multiplies the error — every model bills to the same account.
 */
export function isBillingStop(err: unknown): boolean {
  const msg = messageOf(err);
  const is429 = statusOf(err) === 429 || /\b429\b|RESOURCE_EXHAUSTED/.test(msg);
  return is429 && /spending cap|prepay|credits|billing/i.test(msg);
}

/**
 * A capacity failure — 503 UNAVAILABLE / "high demand" / overloaded, 500
 * INTERNAL, 429 RESOURCE_EXHAUSTED rate limiting — and never a billing stop.
 * When the SDK attached a status it decides alone (a 400 whose message
 * happens to quote "500 tokens" is not a 500); otherwise the message is read.
 */
export function isCapacityError(err: unknown): boolean {
  if (isBillingStop(err)) return false;
  const status = statusOf(err);
  if (status !== undefined) return status === 429 || status === 500 || status === 503;
  const msg = messageOf(err);
  return (
    /\b(429|500|503)\b/.test(msg) ||
    /RESOURCE_EXHAUSTED|UNAVAILABLE|\bINTERNAL\b/.test(msg) ||
    /high demand|overloaded|rate.?limit/i.test(msg)
  );
}

/**
 * The model itself is gone for this key — a 404 NOT_FOUND naming a model
 * ("models/gemini-2.5-flash is no longer available to new users", "is not
 * found for API version"). Another chain model is another model, so it can
 * serve. A 404 about anything else (a cached content, a file) is not this.
 */
export function isModelUnavailable(err: unknown): boolean {
  const msg = messageOf(err);
  const is404 = statusOf(err) === 404 || (statusOf(err) === undefined && /\b404\b|NOT_FOUND/.test(msg));
  return is404 && /\bmodels?\b/i.test(msg) && /no longer available|not found|not supported/i.test(msg) && !/cachedContents|files\//i.test(msg);
}

/** A short code for the fallover log line: the status, else the first recognisable token. */
export function errorCode(err: unknown): string {
  const status = statusOf(err);
  if (status !== undefined) return String(status);
  const m = /\b(404|429|500|503|NOT_FOUND|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL)\b/.exec(messageOf(err));
  return m?.[1] ?? "unknown";
}

/** Property the chain stamps on the ORIGINAL error once every chain model has been tried. */
export const MODELS_TRIED = "geminiModelsTried";

/** Record which models a failed request was already sent to (the original error is what is rethrown). */
export function tagModelsTried(err: unknown, models: string[]): void {
  if (err && typeof err === "object") {
    try {
      Object.defineProperty(err, MODELS_TRIED, { value: [...models], enumerable: true, configurable: true, writable: true });
    } catch {
      // a frozen error object: the tag is an optimisation, never a requirement
    }
  }
}

/**
 * The models the chain already tried for this failure — empty when the
 * chain did not run. The planner reads it so its own fallover does not
 * re-send a request to a model the chain just watched fail.
 */
export function modelsTriedBy(err: unknown): string[] {
  const v = (err as Record<string, unknown> | null | undefined)?.[MODELS_TRIED];
  return Array.isArray(v) ? v.filter((m): m is string => typeof m === "string") : [];
}
