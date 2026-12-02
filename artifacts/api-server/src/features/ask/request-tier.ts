/**
 * A Gemini service tier for ONE request (the visitor demo: a guest's question
 * runs on Flex, half price, while every other request keeps the environment's
 * GEMINI_SERVICE_TIER).
 *
 * Same shape as request-deadline.ts: an AsyncLocalStorage scope here, and ONE
 * process-wide resolver installed on the shared Gemini client's policy
 * (lib/integrations-gemini-ai policy.ts `setRequestTierResolver`) that reads
 * whichever scope is active when a call is sent. Every Gemini call the request
 * makes — summarise, plan, answer, revise, design review — inherits it; a
 * caller's own pin still wins (the router pins STANDARD under a Flex scope,
 * router.ts, because its short timeout is its design).
 */
import { AsyncLocalStorage } from "node:async_hooks";
// The policy module only (not the package index, which builds the client and
// throws without Gemini credentials).
import { parseServiceTier, raiseFetchTimeouts, setRequestTierResolver } from "@workspace/integrations-gemini-ai/policy";

export type RequestTier = "flex" | "standard" | "priority";

const als = new AsyncLocalStorage<{ tier: RequestTier }>();

setRequestTierResolver(() => {
  const t = als.getStore()?.tier;
  return t ? parseServiceTier(t) : undefined;
});

let fetchRaised = false;

/** Run `fn` (and everything it awaits) with every Gemini call on `tier`. */
export function runWithRequestTier<T>(tier: RequestTier, fn: () => T): T {
  // Flex answers can take minutes; Node's fetch gives up at 300 s by default
  // (policy.ts FLEX_FETCH_TIMEOUT_MS). Raised once, the first time it is needed.
  if (tier === "flex" && !fetchRaised) {
    fetchRaised = true;
    raiseFetchTimeouts();
  }
  return als.run({ tier }, fn);
}

/** The current request's own tier, or undefined (the environment's applies). */
export function requestTier(): RequestTier | undefined {
  return als.getStore()?.tier;
}
