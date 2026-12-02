/**
 * "This request is a visitor-demo guest's" — carried through every await of the
 * request (an AsyncLocalStorage, the same trick as brand-context.ts), so code
 * far from the route can tell without a parameter:
 *   - the spend ledger tags every Gemini call a guest caused as source "demo"
 *     (features/ask/llm-usage-ledger.ts);
 *   - background per-user work that would spend on a throwaway visitor (the
 *     persona-memory fold) is skipped;
 *   - every Gemini generateContent call goes out on GEMINI_API_KEY_DEMO when it
 *     is set (the demo's own Google Cloud project and billing), else on the main
 *     key (lib/integrations-gemini-ai policy.ts setRequestKeyResolver).
 * Set only by requireAuth for a guest session (features/demo/guest.ts).
 */
import { AsyncLocalStorage } from "node:async_hooks";
// The policy module only (not the package index, which builds the client and
// throws without Gemini credentials).
import { setRequestKeyResolver } from "@workspace/integrations-gemini-ai/policy";

export interface DemoGuestScope {
  /** The visitor's random id (signed cookie), for logs and rate limits. */
  vid: string;
}

const als = new AsyncLocalStorage<DemoGuestScope>();

setRequestKeyResolver(() => (als.getStore() ? "demo" : undefined));

export function runAsDemoGuest<T>(scope: DemoGuestScope, fn: () => T): T {
  return als.run(scope, fn);
}

/** The running request's guest scope, or undefined for every other caller. */
export function demoGuestScope(): DemoGuestScope | undefined {
  return als.getStore();
}

/** The ledger's `source` for a call: "demo" inside a guest's request, else the caller's own. */
export function ledgerSource(source: string): string {
  return als.getStore() ? "demo" : source;
}
