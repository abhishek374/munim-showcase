import { ServiceTier } from "@google/genai";
import { errorCode, isBillingStop, isCapacityError, isModelUnavailable, tagModelsTried } from "./errors";

/**
 * The request policy every `ai.models.generateContent` (and
 * `generateContentStream`) call goes through — installed once on the shared
 * client in client.ts, so the ~20 call sites under artifacts/api-server need
 * no edit. Two capabilities, each OFF unless its env var is set; with both
 * unset nothing is installed and every call is byte-identical to before.
 *
 * GEMINI_SERVICE_TIER (flex | standard | priority)
 *   Injected as `config.serviceTier` into every request whose caller did not
 *   set one. A caller that pins a tier (the router pins STANDARD under flex —
 *   features/ask/config.ts NODE_GEN_CONFIG.router) keeps it. Flex is half
 *   price, synchronous and best-effort: minutes of latency, 503/429 when
 *   preempted, no server-side fallback. Those failures are ordinary
 *   transient errors to the callers, so the existing retries see them.
 *   Whichever tier actually went out — the caller's pin or this injection, or
 *   none — is stamped onto the response as `servedTier` (mirrors `servedModel`
 *   below), read by llm-usage.ts's `usageFromResponse` so the ledger prices
 *   each call at the tier it actually ran under, not the env's nominal one.
 *
 * GEMINI_MODEL_FALLBACKS (comma list)
 *   The chain is [GEMINI_MODEL, ...GEMINI_MODEL_FALLBACKS]. A request for a
 *   model IN the chain that fails with a capacity error, or with a 404 saying
 *   the model is not available to this key (errors.ts), is re-sent
 *   once to each LATER chain model in order; the first success is returned
 *   and stamped with the model that served it (`servedModel`, read by
 *   llm-usage.ts so the ledger prices what actually ran). When every link
 *   fails, the ORIGINAL error is rethrown, tagged with the models tried, so
 *   the callers' own retries run exactly as before. Never on a billing stop,
 *   never for a model outside the chain, never for a request bound to an
 *   explicit context cache (a CachedContent belongs to one model).
 */

/**
 * DEFAULTS (Abhishek, 15-Sep-2026, revised the same evening after live dev
 * answers stalled for minutes on Flex): live traffic runs STANDARD — no tier is
 * sent unless GEMINI_SERVICE_TIER asks for one. Flex is for evals (the eval
 * servers set GEMINI_SERVICE_TIER=flex) and for background jobs that pin it
 * per call (actions/holistic-scan.ts). The fallback chain stays ON unless
 * GEMINI_MODEL_FALLBACKS=none. Order puts 3.7 behind 3.8 and 3.6 behind 3.7,
 * whichever of them is GEMINI_MODEL.
 */
export const DEFAULT_SERVICE_TIER = "off";
export const DEFAULT_MODEL_FALLBACKS = "gemini-3.7-flash,gemini-3.6-flash,gemini-3.8-flash";

/** Must match artifacts/api-server/src/features/ask/config.ts GEMINI_MODEL's default.
 *  Was gemini-2.5-flash until 4-Oct-2026: closed to new projects, it 404s for our key. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";

/**
 * How long one HTTP request may wait for response headers (and between body
 * chunks) under Flex. Node's fetch (undici) gives up at 300 s by default,
 * which Flex's target latency (1–15 min) exceeds; the failure reads as
 * "fetch failed", which the retries would then re-send into the same queue.
 */
export const FLEX_FETCH_TIMEOUT_MS = 20 * 60_000;

export interface GeminiPolicy {
  /** Injected when the request carries no tier of its own; undefined = inject nothing. */
  tier?: ServiceTier;
  /** [primary, ...fallbacks], de-duplicated; empty = no fallover. */
  chain: string[];
}

/** One capacity fallover attempt — plain strings only, no app types. */
export interface FalloverEvent {
  from: string;
  to: string;
  code: string;
}

/**
 * A callback fired on every fallover ATTEMPT (before the app knows whether it
 * will succeed) — "gemini-3.6-flash is busy, trying gemini-3.7-flash" as it
 * happens, not after the fact. `installGeminiPolicy` wraps the SDK's method
 * ONCE at startup (client.ts), so this cannot be an argument threaded through
 * that one call the way `log` is when a caller wants it per-request: there is
 * no per-request handle at the SDK call site. A settable module-level slot is
 * the same shape as request-deadline.ts's AsyncLocalStorage trick one layer
 * up — the app installs ONE callback here that itself reads whatever
 * request is currently in scope (see features/ask/request-deadline.ts,
 * which does exactly that), so the lib never imports app types and every
 * concurrent request still gets only ITS OWN stage stream.
 */
let falloverReporter: ((event: FalloverEvent) => void) | undefined;

/** Install (or clear, with `undefined`) the fallover callback. */
export function setFalloverReporter(fn: ((event: FalloverEvent) => void) | undefined): void {
  falloverReporter = fn;
}

/**
 * A per-request service tier (the visitor demo's guest questions run on Flex
 * while every other request keeps the environment's tier). Same settable-slot
 * shape as the fallover reporter above: the app installs ONE resolver that
 * reads its own per-request scope (artifacts/api-server
 * src/features/ask/request-tier.ts, an AsyncLocalStorage), so the lib never
 * imports app types. The resolver's tier replaces the env's for that call; a
 * caller's own pin (`config.serviceTier`) still wins. Undefined = the env's.
 */
let requestTierResolver: (() => ServiceTier | undefined) | undefined;

/** Install (or clear, with `undefined`) the per-request tier resolver. */
export function setRequestTierResolver(fn: (() => ServiceTier | undefined) | undefined): void {
  requestTierResolver = fn;
}

/**
 * A per-call "no fallover" pin (Ask determinism, 7-Oct-2026): a multi-turn
 * loop (the Ask metric composer, the agent) must run every turn on ONE model —
 * a turn served by a different chain model changes the input of every later
 * turn. While the resolver answers true, a request is sent to its own model
 * only: a capacity failure surfaces to the caller, which may restart the whole
 * loop on another model and record that. Same settable-slot shape as the
 * resolvers above (the app's own AsyncLocalStorage, features/ask/ask-
 * determinism.ts). The Flex → standard escalation below is a TIER change on
 * the same model and still applies.
 */
let falloverPinResolver: (() => boolean) | undefined;

/** Install (or clear, with `undefined`) the per-call fallover pin. */
export function setFalloverPinResolver(fn: (() => boolean) | undefined): void {
  falloverPinResolver = fn;
}

/**
 * A per-request API key: the visitor demo's guests spend on a separate Google
 * Cloud project (GEMINI_API_KEY_DEMO, client.ts) so their bill is apart from
 * live traffic. Same settable-slot shape as the tier resolver: the app installs
 * ONE resolver reading its own per-request scope (artifacts/api-server
 * src/lib/demo-guest-scope.ts), and it answers "demo" inside a guest's request.
 * The key itself never passes through here — only which client sends the call.
 */
let requestKeyResolver: (() => "demo" | undefined) | undefined;
/** Set when installGeminiPolicy was given a demo client (GEMINI_API_KEY_DEMO is set). */
let demoClientInstalled = false;

/** Install (or clear, with `undefined`) the per-request key resolver. */
export function setRequestKeyResolver(fn: (() => "demo" | undefined) | undefined): void {
  requestKeyResolver = fn;
}

/**
 * True when the running request's calls go out on the demo key: a demo client
 * exists and the resolver says this is a demo request. Callers that use
 * resources tied to the main key's project (an explicit context cache) check it.
 */
export function demoKeyInUse(): boolean {
  return demoClientInstalled && requestKeyResolver?.() === "demo";
}

/**
 * Flex → standard, once (founder, 5-Oct-2026, batch-1 a07: "every fallback
 * was busy" — Flex 503'd on every chain model three times over). When a
 * request SENT ON FLEX fails with a capacity error after the whole chain, it
 * is re-sent ONCE on the STANDARD tier — but only when the app's guard says
 * the question's cost budget allows it (the guard reads the app's per-request
 * scope, like the resolvers above; no guard installed = never). The response
 * is stamped `servedTier: standard` and `escalatedFromTier: flex`, so the
 * ledger prices it at the standard rate and records which tier answered.
 */
export interface EscalationRequest {
  /** The model the request asked for (the chain's first). */
  model: string;
  /** Characters of the request's contents and system instruction — the guard's cost estimate. */
  promptChars: number;
}
let escalationGuard: ((req: EscalationRequest) => boolean) | undefined;

/** Install (or clear, with `undefined`) the Flex → standard escalation guard. */
export function setTierEscalationGuard(fn: ((req: EscalationRequest) => boolean) | undefined): void {
  escalationGuard = fn;
}

/**
 * A per-request abort check (WhatsApp cancel / correction, 8-Oct-2026): while
 * it answers true, no NEW request is sent — not the first send, not a chain
 * fallover, not the Flex → standard retry. A call already in flight is never
 * cut (its response is still observed and metered). Same settable-slot shape
 * as the resolvers above: the app installs ONE check that reads its own
 * per-request scope (artifacts/api-server src/features/ask/ask-abort.ts).
 */
let requestAbortCheck: (() => boolean) | undefined;

/** Install (or clear, with `undefined`) the per-request abort check. */
export function setRequestAbortCheck(fn: (() => boolean) | undefined): void {
  requestAbortCheck = fn;
}

/** Thrown instead of sending once the request was aborted. Not a capacity error: nothing retries it. */
export class RequestAbortedError extends Error {
  constructor() {
    super("gemini: request aborted by the caller — no new call sent");
    this.name = "RequestAbortedError";
  }
}

function throwIfRequestAborted(): void {
  if (requestAbortCheck?.() === true) throw new RequestAbortedError();
}

/**
 * A per-call ceiling for `generateContent` (fix/ask-stream-drop-and-agent-hang,
 * 18-Nov-2026). Prod: one agent call on the standard tier sent no response for
 * ~4 minutes and then died with ECONNRESET; by then the request's idleness
 * budget was spent, so nothing retried and the question failed. With a ceiling
 * the hung call is cut early and the node's own retry gets a fresh attempt.
 *
 * The resolver returns the ceiling in ms for the request in scope, or
 * undefined for none (the app returns one only inside an Ask request, so
 * background jobs are untouched). Never applied to Flex (its target latency is
 * minutes, FLEX_FETCH_TIMEOUT_MS), to a caller that passed its own
 * `abortSignal`, or to streams (a long stream that is still producing is
 * progress, not a hang). Each send (first try, each fallover, the standard
 * retry) gets its own ceiling.
 */
let callTimeoutResolver: (() => number | undefined) | undefined;

/** Install (or clear, with `undefined`) the per-call timeout resolver. */
export function setCallTimeoutResolver(fn: (() => number | undefined) | undefined): void {
  callTimeoutResolver = fn;
}

/** A call cut by the per-call ceiling. Its message says "timeout", which the app's transient check retries. */
export class CallTimeoutError extends Error {
  constructor(
    readonly model: string,
    readonly ms: number,
  ) {
    super(`gemini: ${model} call timeout — no response within ${Math.round(ms / 1000)} s`);
    this.name = "CallTimeoutError";
  }
}

/** `send` with the per-call ceiling applied to each request it sends (see setCallTimeoutResolver). */
export function withCallTimeout<P extends PolicyParams, R>(send: (params: P) => Promise<R>): (params: P) => Promise<R> {
  return async (params) => {
    const ms = callTimeoutResolver?.();
    const cfg = params.config as (PolicyParams["config"] & { abortSignal?: unknown }) | undefined;
    if (!ms || !(ms > 0) || cfg?.serviceTier === ServiceTier.FLEX || cfg?.abortSignal !== undefined) return send(params);
    const signal = AbortSignal.timeout(ms);
    try {
      return await send({ ...params, config: { ...(params.config ?? {}), abortSignal: signal } });
    } catch (err) {
      if (signal.aborted) throw new CallTimeoutError(params.model, ms);
      throw err;
    }
  };
}

/** Every successful response, once (the app adds its cost to the request's spend). */
let responseObserver: ((response: unknown) => void) | undefined;

/** Install (or clear, with `undefined`) the response observer. */
export function setResponseObserver(fn: ((response: unknown) => void) | undefined): void {
  responseObserver = fn;
}

/** Property stamped on a response the standard tier answered after Flex was busy. */
export const ESCALATED_FROM_TIER = "escalatedFromTier";

function promptCharsOf(params: PolicyParams): number {
  const p = params as PolicyParams & { contents?: unknown; config?: { systemInstruction?: unknown } };
  try {
    return JSON.stringify(p.contents ?? "").length + JSON.stringify(p.config?.systemInstruction ?? "").length;
  } catch {
    return 0;
  }
}

const TIERS: Record<string, ServiceTier> = {
  flex: ServiceTier.FLEX,
  standard: ServiceTier.STANDARD,
  priority: ServiceTier.PRIORITY,
};

/** "flex" | "standard" | "priority" (any case); "off" or blank = undefined (no tier sent). Anything else throws: a typo must not silently run the wrong tier. */
export function parseServiceTier(raw: string | undefined): ServiceTier | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v || v === "off") return undefined;
  const tier = TIERS[v];
  if (!tier) throw new Error(`GEMINI_SERVICE_TIER must be flex, standard or priority (got "${raw}")`);
  return tier;
}

/** The policy the environment asks for. */
export function readGeminiPolicy(env: Record<string, string | undefined> = process.env): GeminiPolicy {
  const rawFallbacks = (env.GEMINI_MODEL_FALLBACKS ?? DEFAULT_MODEL_FALLBACKS).trim();
  const fallbacks = (/^(none|off)$/i.test(rawFallbacks) ? "" : rawFallbacks)
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const chain = fallbacks.length ? [...new Set([env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL, ...fallbacks])] : [];
  const tier = parseServiceTier(env.GEMINI_SERVICE_TIER ?? DEFAULT_SERVICE_TIER);
  return { ...(tier ? { tier } : {}), chain: chain.length > 1 ? chain : [] };
}

export function policyIsActive(policy: GeminiPolicy): boolean {
  return Boolean(policy.tier) || policy.chain.length > 0;
}

/** The subset of a generateContent request the policy reads. */
export interface PolicyParams {
  model: string;
  config?: { serviceTier?: unknown; cachedContent?: unknown };
}

export type PolicyLog = (msg: string, fields: Record<string, unknown>) => void;

const defaultLog: PolicyLog = (msg, fields) => {
  // The lib has no pino; one JSON line keeps it greppable in `fly logs`.
  console.warn(JSON.stringify({ level: "warn", msg, ...fields }));
};

/** The request with the policy's tier added, or the SAME object when there is nothing to add. */
export function withServiceTier<P extends PolicyParams>(params: P, tier: ServiceTier | undefined): P {
  if (!tier || params.config?.serviceTier !== undefined) return params;
  return { ...params, config: { ...(params.config ?? {}), serviceTier: tier } };
}

/** Record which model served a fallen-over response (non-enumerable: never serialised by accident). */
function stampServed(response: unknown, served: string, requested: string): void {
  if (!response || typeof response !== "object") return;
  try {
    Object.defineProperty(response, "servedModel", { value: served, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(response, "requestedModel", { value: requested, enumerable: false, configurable: true, writable: true });
  } catch {
    // a frozen response: the ledger falls back to modelVersion
  }
}

/**
 * Record the tier this call actually SENT (`req.config.serviceTier` —
 * whichever it ends up being: the caller's own pin, e.g. the router's
 * STANDARD under a flex env, or the policy's injected tier, or nothing at
 * all under today's live-traffic default). `usageFromResponse` (llm-usage.ts)
 * reads `servedTier` to price the call correctly; same non-enumerable
 * treatment as `stampServed` so it never leaks into a JSON dump. Undefined
 * tier → nothing stamped, and the ledger treats the call as standard/unset,
 * exactly as before this existed.
 */
function stampTier(response: unknown, tier: unknown): void {
  if (!response || typeof response !== "object" || tier === undefined) return;
  try {
    Object.defineProperty(response, "servedTier", { value: tier, enumerable: false, configurable: true, writable: true });
  } catch {
    // a frozen response: the ledger falls back to pricing this call as standard/unset
  }
}

/**
 * Send one request under the policy. `send` is the SDK's own method; the
 * request it receives is the caller's, plus a tier when the policy has one
 * and the caller did not pick one, and a different `model` on fallover.
 */
export async function sendWithPolicy<P extends PolicyParams, R>(
  send: (params: P) => Promise<R>,
  params: P,
  policy: GeminiPolicy,
  log: PolicyLog = defaultLog,
): Promise<R> {
  throwIfRequestAborted();
  const req = withServiceTier(params, requestTierResolver?.() ?? policy.tier);
  try {
    const response = await sendOnChain(send, req, policy, log);
    responseObserver?.(response);
    return response;
  } catch (original) {
    // Flex stayed busy through the whole chain: once on the standard tier, when the guard allows it.
    if (req.config?.serviceTier !== ServiceTier.FLEX || !isCapacityError(original) || !escalationGuard) throw original;
    if (requestAbortCheck?.() === true) throw original;
    if (!escalationGuard({ model: req.model, promptChars: promptCharsOf(req) })) throw original;
    const code = errorCode(original);
    log("gemini: flex busy on every chain model — retrying once on the standard tier", { model: req.model, code });
    falloverReporter?.({ from: `${req.model} (flex)`, to: `${req.model} (standard)`, code });
    try {
      const response = await send({ ...req, config: { ...(req.config ?? {}), serviceTier: ServiceTier.STANDARD } });
      stampTier(response, ServiceTier.STANDARD);
      try {
        Object.defineProperty(response as object, ESCALATED_FROM_TIER, { value: "flex", enumerable: false, configurable: true, writable: true });
      } catch {
        // a frozen response: the tier stamp above still prices it right
      }
      responseObserver?.(response);
      return response;
    } catch {
      throw original;
    }
  }
}

/** One request on its tier: the model, then each later chain model on a capacity failure. */
async function sendOnChain<P extends PolicyParams, R>(
  send: (params: P) => Promise<R>,
  req: P,
  policy: GeminiPolicy,
  log: PolicyLog,
): Promise<R> {
  // Whatever req.config.serviceTier ends up being — the caller's own pin or
  // the policy's injection — is what was actually SENT, so it is what every
  // response below gets stamped with, on every path (fast path, first try,
  // and every fallover attempt).
  const tierSent = req.config?.serviceTier;
  const at = policy.chain.indexOf(req.model);
  const later = at < 0 || req.config?.cachedContent || falloverPinResolver?.() === true ? [] : policy.chain.slice(at + 1);
  if (!later.length) {
    const response = await send(req);
    stampTier(response, tierSent);
    return response;
  }
  try {
    const response = await send(req);
    stampTier(response, tierSent);
    return response;
  } catch (original) {
    // A capacity failure, or the requested model retired for this key (a 404
    // "no longer available to new users"): either way another link can serve.
    if (!isCapacityError(original) && !isModelUnavailable(original)) throw original;
    const tried = [req.model];
    let from = req.model;
    let last: unknown = original;
    for (const model of later) {
      if (requestAbortCheck?.() === true) break;
      const code = errorCode(last);
      log("gemini: capacity failure — falling over to the next chain model", { from, to: model, code });
      falloverReporter?.({ from, to: model, code });
      tried.push(model);
      try {
        const response = await send({ ...req, model });
        stampServed(response, model, req.model);
        stampTier(response, tierSent);
        return response;
      } catch (err) {
        // The account stopped (every model bills to it): stop walking the chain.
        if (isBillingStop(err)) break;
        // Anything else (a capacity error, or this model 404s for the key)
        // moves on to the next link; the original error is what surfaces.
        from = model;
        last = err;
      }
    }
    tagModelsTried(original, tried);
    throw original;
  }
}

interface ModelsLike {
  generateContent: (params: never) => Promise<unknown>;
  generateContentStream?: (params: never) => Promise<unknown>;
}

/**
 * Wrap `models.generateContent` / `generateContentStream` in place. With an
 * inactive policy nothing is touched (returns false). A stream falls over
 * only when opening it fails; an error mid-stream reaches the caller as-is.
 */
export function installGeminiPolicy(
  models: ModelsLike,
  policy: GeminiPolicy,
  log: PolicyLog = defaultLog,
  /**
   * always: install even with an inactive env policy, so a per-request tier (setRequestTierResolver) can apply.
   * demo: a second client's models (GEMINI_API_KEY_DEMO); a call made while the key resolver says "demo" is sent through it.
   */
  opts: { always?: boolean; demo?: ModelsLike } = {},
): boolean {
  if (!opts.always && !opts.demo && !policyIsActive(policy)) return false;
  const target = models as unknown as Record<string, unknown>;
  const demo = opts.demo as unknown as Record<string, unknown> | undefined;
  if (demo) demoClientInstalled = true;
  for (const name of ["generateContent", "generateContentStream"] as const) {
    const original = target[name];
    if (typeof original !== "function") continue;
    // The per-call ceiling wraps generateContent only: a stream still producing is progress.
    const guard = name === "generateContent" ? withCallTimeout : <F,>(f: F) => f;
    const bound = guard((original as (p: PolicyParams) => Promise<unknown>).bind(models));
    const demoOriginal = demo?.[name];
    const demoBound = typeof demoOriginal === "function" ? guard((demoOriginal as (p: PolicyParams) => Promise<unknown>).bind(opts.demo)) : undefined;
    target[name] = (params: PolicyParams) =>
      sendWithPolicy(demoBound && requestKeyResolver?.() === "demo" ? demoBound : bound, params, policy, log);
  }
  return true;
}

/**
 * Raise Node fetch's header/body timeouts for Flex (see FLEX_FETCH_TIMEOUT_MS).
 * Node's built-in fetch reads its dispatcher from this well-known global
 * symbol (the one undici's own setGlobalDispatcher writes); replacing it with
 * a same-class Agent keeps every other default. Only a plain Agent is
 * replaced — a proxy or mock dispatcher someone installed is left alone.
 * Every other fetch in the process already carries its own AbortSignal
 * timeout, so a longer transport ceiling does not loosen them.
 */
export function raiseFetchTimeouts(ms: number = FLEX_FETCH_TIMEOUT_MS): boolean {
  const key = Symbol.for("undici.globalDispatcher.1");
  const g = globalThis as unknown as Record<symbol, unknown>;
  void globalThis.fetch; // the lazy getter loads undici, which creates the default Agent
  const current = g[key] as { constructor?: new (opts: Record<string, unknown>) => unknown } | undefined;
  const Ctor = current?.constructor;
  if (!Ctor || Ctor.name !== "Agent") return false;
  g[key] = new Ctor({ headersTimeout: ms, bodyTimeout: ms });
  return true;
}
