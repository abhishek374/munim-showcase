/**
 * Ask Munim — per-call LLM usage accounting.
 *
 * Every Gemini call in the pipeline (planner, answer, revision, deep-dive
 * planner) reports its `usageMetadata`; the graph accumulates these in state
 * and `finalize` attaches the roll-up to the answer as `AskResult.usage`
 * (additive — the app ignores it; the eval framework reads it to compute
 * ¢/question, closing the "cost-per-query benchmark" tracker item). Pure
 * telemetry: nothing here changes what is asked or answered.
 */

export interface LlmUsage {
  /** Which pipeline call produced this ("plan" | "answer" | "revise" | "deep-dive"). */
  node: string;
  /** The model that SERVED the call (after any GEMINI_MODEL_FALLBACKS fallover), plus Google's resolved name in parentheses when it differs. */
  model: string;
  /** Set only when the call fell over: the model the caller asked for. */
  requestedModel?: string;
  /**
   * The Gemini service tier this call actually ran under ("flex" | "standard"
   * | "priority"), captured from the `servedTier` stamp policy.ts leaves on
   * the response — whichever tier was actually SENT: a caller's own pin (the
   * router's STANDARD under a flex env) or the env's GEMINI_SERVICE_TIER
   * injection. Absent when no tier was sent (today's live-traffic default,
   * DEFAULT_SERVICE_TIER="off") and on every row written before this field
   * existed (STARTUP_SCHEMA_VERSION 34) — both price at the standard rates,
   * same as always.
   */
  tier?: string;
  /** Set when Flex was busy on every chain model and the STANDARD tier answered instead (policy.ts, batch-1 a07): "flex". */
  escalatedFrom?: string;
  promptTokens: number;
  /** Visible output tokens (candidates). */
  outputTokens: number;
  /** Thinking tokens — billed as output on Gemini 2.5. */
  thoughtTokens: number;
  /** Prompt tokens served from an explicit/implicit context cache. */
  cachedTokens: number;
  totalTokens: number;
  /**
   * Gemini's thought-summary text for this call, when the caller requested
   * `thinkingConfig.includeThoughts` — untruncated, markdown intact. Purely
   * for later debugging/RCA (why did this plan/answer look the way it did);
   * the app never reads it. Absent when thinking wasn't requested or the
   * model returned no summary.
   */
  thoughtSummary?: string;
  /**
   * C8b: character length of each per-question prompt part, keyed by a
   * stable name (planner: semanticIndex/memory/retryFeedback/history/
   * question; answer/revise: dataSnapshot/semanticContext/gathered/memory/
   * summary/activeContext/contextBlock/plannerBlock/question/tablesInPlan).
   * Characters, not tokens — no extra API call. Absent when nothing was
   * measured for this call (e.g. the plan-cache hit, which sends no prompt).
   */
  contextSizes?: Record<string, number>;
  /** Total prompt characters this call sent — systemInstruction + contents. */
  promptChars?: number;
  /** C9: promptChars / CHARS_PER_TOKEN_ESTIMATE, computed before the call. */
  estInputTokens?: number;
  /** C9: true when estInputTokens exceeded this node's configured budget. Log-only. */
  overBudget?: boolean;
  /**
   * Ask determinism (7-Oct-2026, ask-determinism.ts): what this call was given,
   * so two runs that differ can be told apart — the same input hashes with a
   * different output is the model varying, different hashes is the input
   * changing. On the router, planner and composer rows (and the agent's).
   */
  inputs?: CallInputs;
}

/** What one call was given (ask-determinism.ts callInputs). */
export interface CallInputs {
  /** sha256 (hex) of the system instruction as sent. */
  systemSha256: string;
  /** sha256 (hex) of the contents as sent (the text, or the JSON of the turns). */
  contentsSha256: string;
  /** The model and tier that SERVED the call (after any fallover), and the model asked for when they differ. */
  served?: { model: string; tier?: string; requestedModel?: string };
  /** The retrieval candidates the call saw, in order ("table.metric"). */
  candidates?: string[];
  /** The question's embedding: router — the outcome of preparing it (timeout = keyword-only retrieval); later calls — the retrieval mode their search ran in. */
  embedding?: string;
  /** The DATES line the call carried (absent: the call carries none, e.g. the router). */
  datesLine?: string;
  /** Which attempt this was (router retry, composer whole-attempt), when not the first. */
  attempt?: number;
  /** A routing note: the router's retry or stable default route. */
  note?: string;
  /** ASK_RECORD_PROMPTS only (eval): the full texts. Never written to the ledger. */
  prompt?: { system: string; contents: string };
}

export interface UsageSummary {
  calls: LlmUsage[];
  promptTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  /**
   * Indicative cost in US cents at the configured per-million rates — an
   * estimate for the benchmark, not a bill. Rates are overridable by env so a
   * model change doesn't silently mis-price the benchmark.
   */
  estimatedCostCents: number;
}

/**
 * USD per million tokens, keyed by model — a run mixing planner/answer
 * models (the 26-Aug pro-vs-flash experiment) must not silently price a
 * pro call at flash rates. Cached input is billed at 25% of input on both.
 * Falls back to the flash rate for an unlisted/aliased model name so a new
 * `-latest` resolution never throws; override via GEMINI_PRICE_INPUT_PER_M /
 * GEMINI_PRICE_OUTPUT_PER_M for the fallback entry specifically.
 */
const CACHED_INPUT_DISCOUNT = 0.25;
const FALLBACK_PRICE = {
  input: Number(process.env.GEMINI_PRICE_INPUT_PER_M ?? 0.3),
  output: Number(process.env.GEMINI_PRICE_OUTPUT_PER_M ?? 2.5),
  cached: Number(process.env.GEMINI_PRICE_INPUT_PER_M ?? 0.3) * CACHED_INPUT_DISCOUNT,
};
/** Paid-tier list prices at the STANDARD service tier, USD per million tokens,
 *  from ai.google.dev pricing (checked 15-Sep-2026; the 3.6/3.7/3.8 flash
 *  rates double on 1-Jan-2027). `cached` is the context-caching input rate.
 *  `priceFor` applies FLEX_PRICE_MULTIPLIER on top of these when a call ran
 *  under the flex tier (llm-usage.ts's `tier`) — these numbers themselves
 *  never change for that. Google India bills the actual (tier-adjusted)
 *  charge plus 18% GST, so the AI Studio chart reads about 1.18x the ledger
 *  FOR ANY CALL, flex or standard, as long as its tier was priced correctly —
 *  which is exactly what recording `tier` per call (below) is for; before
 *  that, every Flex call (the founder's usual test tier) was priced as if it
 *  were standard and the ledger overstated it by roughly 2x. Order matters:
 *  substring match, so "flash-lite" and the versioned entries come before the
 *  generic "flash". Before 15-Sep every flash model was priced at the old
 *  $0.30/$2.50 list and the ledger read about half the real bill. */
const PRICE_TABLE: { match: string; input: number; output: number; cached: number }[] = [
  // TypeSafe Jev (jev-client.ts, the issue check): input only, output free (docs.typesafe.ai/models, 4-Oct-2026).
  { match: "jev-", input: 0.042, output: 0, cached: 0.042 },
  { match: "3.5-flash-lite", input: 0.3, output: 2.5, cached: 0.03 },
  { match: "flash-lite", input: 0.1, output: 0.4, cached: 0.025 },
  { match: "3.8-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { match: "3.7-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { match: "3.6-flash", input: 0.75, output: 3.75, cached: 0.075 },
  { match: "3.5-flash", input: 1.5, output: 9.0, cached: 0.15 },
  { match: "flash", input: 0.3, output: 2.5, cached: 0.075 },
  { match: "pro", input: 1.25, output: 10, cached: 0.3125 },
];
/**
 * Flex is Google's half-price, best-effort tier (lib/integrations-gemini-ai/
 * src/policy.ts's policy doc: "Flex is half price, synchronous and best-
 * effort"). A single named multiplier, not a second price table, because
 * every list-price row above discounts the same way — input, output AND
 * cached alike. Override via GEMINI_PRICE_FLEX_MULTIPLIER if Google's
 * discount ever changes without a code deploy.
 */
const FLEX_PRICE_MULTIPLIER = Number(process.env.GEMINI_PRICE_FLEX_MULTIPLIER ?? 0.5);

/**
 * Price a call by (model, tier). `tier` is `LlmUsage.tier` — "flex" applies
 * the discount above; "standard" / "priority" / undefined (no tier sent, or
 * a pre-v34 row with nothing recorded) keep the list price unchanged. Never
 * changes an existing number for a non-flex call.
 */
function priceFor(model: string, tier?: string): { input: number; output: number; cached: number } {
  const base = PRICE_TABLE.find((p) => model.includes(p.match)) ?? FALLBACK_PRICE;
  if (tier !== "flex") return base;
  return {
    input: base.input * FLEX_PRICE_MULTIPLIER,
    output: base.output * FLEX_PRICE_MULTIPLIER,
    cached: base.cached * FLEX_PRICE_MULTIPLIER,
  };
}

/**
 * What one call would cost on the STANDARD tier, in US cents, from the size
 * of its prompt (about 4 characters a token) and an allowance for its output
 * and thinking — the Flex → standard escalation's budget check (batch-1 a07).
 */
export function estimateStandardCents(model: string, promptChars: number, outputTokens = 3_000): number {
  const price = priceFor(model, "standard");
  const usd = (Math.max(0, promptChars) / 4) * price.input / 1e6 + (outputTokens * price.output) / 1e6;
  return Math.round(usd * 100 * 1000) / 1000;
}

/** Shape of Gemini's `response.usageMetadata` (typed loosely — SDK versions differ in optionality). */
interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

/** Shape of a Gemini response's `candidates[].content.parts[]` entry (SDK types don't expose `thought`). */
interface GeminiPart {
  text?: string;
  thought?: boolean;
}
interface GeminiCandidate {
  content?: { parts?: GeminiPart[] };
}

/**
 * Full text of a Gemini response's thought-summary parts (present only when
 * the call set `thinkingConfig.includeThoughts`). `.text` on the response
 * itself excludes thought parts, so this never affects JSON-answer parsing —
 * it's read separately, purely for persistence. Untruncated, markdown intact
 * (callers decide how much to keep / how to render it).
 */
export function extractThoughtSummary(
  response: { candidates?: GeminiCandidate[] } | null | undefined,
): string | undefined {
  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  const thoughts = parts
    .filter((p) => p.thought && typeof p.text === "string")
    .map((p) => p.text as string)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return thoughts || undefined;
}

/** Pull a usage record off a Gemini response; undefined when the SDK gave none. */
export function usageFromResponse(
  node: string,
  model: string,
  response:
    | { usageMetadata?: GeminiUsageMetadata; modelVersion?: string; servedModel?: string; servedTier?: string; escalatedFromTier?: string }
    | null
    | undefined,
  thoughtSummary?: string,
): LlmUsage | undefined {
  const u = response?.usageMetadata;
  if (!u) return undefined;
  // What tier this call actually ran under (policy.ts's servedTier stamp) —
  // absent when no tier was sent (live traffic's default) or the response
  // isn't the policy-wrapped object (a mock in a test, say).
  const tier = response?.servedTier;
  // A GEMINI_MODEL_FALLBACKS fallover (lib policy.ts) stamps the model that
  // actually ran. The ledger prices by `model`, so it must name what served
  // the call, not what the caller asked for — a 3.8-flash request served by
  // a pro fallback would otherwise bill at flash rates.
  const served = response?.servedModel;
  const requested = served && served !== model ? model : undefined;
  if (requested) model = served!;
  // The alias the call asked for AND what Google resolved it to — measured
  // 10-Sep: gemini-flash-latest → gemini-3.8-flash, gemini-pro-latest →
  // gemini-3.1-pro-preview, and gemini-2.5-flash is 404 for this project. The
  // price table matches on "flash"/"pro", which both forms carry, and the
  // ledger needs the resolved name to price a bill correctly later.
  const resolved = response?.modelVersion;
  if (resolved && resolved !== model) model = `${model} (${resolved})`;
  const promptTokens = u.promptTokenCount ?? 0;
  const outputTokens = u.candidatesTokenCount ?? 0;
  const thoughtTokens = u.thoughtsTokenCount ?? 0;
  const cachedTokens = u.cachedContentTokenCount ?? 0;
  return {
    node,
    model,
    ...(requested ? { requestedModel: requested } : {}),
    ...(tier ? { tier } : {}),
    ...(response?.escalatedFromTier ? { escalatedFrom: response.escalatedFromTier } : {}),
    promptTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens: u.totalTokenCount ?? promptTokens + outputTokens + thoughtTokens,
    ...(thoughtSummary ? { thoughtSummary } : {}),
  };
}

/** Roll a run's calls up into totals + an indicative cost. */
export function summarizeUsage(calls: LlmUsage[]): UsageSummary {
  const sum = (
    k: keyof Pick<LlmUsage, "promptTokens" | "outputTokens" | "thoughtTokens" | "cachedTokens" | "totalTokens">,
  ) => calls.reduce((a, c) => a + (c[k] ?? 0), 0);
  const promptTokens = sum("promptTokens");
  const outputTokens = sum("outputTokens");
  const thoughtTokens = sum("thoughtTokens");
  const cachedTokens = sum("cachedTokens");
  const usd = calls.reduce((total, c) => {
    const price = priceFor(c.model, c.tier);
    const uncached = Math.max(0, c.promptTokens - c.cachedTokens);
    return (
      total +
      (uncached * price.input + c.cachedTokens * price.cached) / 1e6 +
      ((c.outputTokens + c.thoughtTokens) * price.output) / 1e6
    );
  }, 0);
  return {
    calls,
    promptTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens: sum("totalTokens"),
    estimatedCostCents: Math.round(usd * 100 * 1000) / 1000,
  };
}

/**
 * Total character length of every text part across a Gemini `contents`
 * array (history + question + attachments) — used only to size the C9
 * pre-call budget estimate alongside a node's systemInstruction length;
 * never affects what is actually sent. Ignores non-text parts (inline
 * images) rather than throwing on their shape.
 */
export function contentsCharLength(contents: { parts?: unknown[] }[]): number {
  return contents.reduce<number>((n, turn) => {
    const parts = turn.parts ?? [];
    return (
      n +
      parts.reduce<number>((m, p) => {
        const text = (p as { text?: unknown }).text;
        return m + (typeof text === "string" ? text.length : 0);
      }, 0)
    );
  }, 0);
}

/** C8b/C9 measurement to attach to a call's usage row. */
export interface ContextSizeMeta {
  contextSizes: Record<string, number>;
  promptChars: number;
  estInputTokens: number;
  overBudget: boolean;
}

/** Attach the measurement to a call's usage record, when the call produced one. */
export function withContextSizes(usage: LlmUsage | undefined, meta: ContextSizeMeta): LlmUsage | undefined {
  return usage ? { ...usage, ...meta } : usage;
}
