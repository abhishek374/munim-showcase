/**
 * Ask determinism (7-Oct-2026, "Why Munim Ask plans the same question
 * differently" readout): the same question on the same data must take the same
 * route and the same plan. The readout found that 14 of 15 same-input plan
 * divergences started at the ROUTER (no temperature, so Gemini sampled `fit`
 * and `driver`), that composeFirst turned a sampled `driver` into a different
 * ENGINE, that the composer mixed models mid-loop through fallover, and that a
 * capped composer fell back to a metric of a different measure. This module
 * holds the switches and helpers for the fix; the call sites read them.
 *
 * ASK_DETERMINISM (default ON; `off` restores the behaviour before this change,
 * for an A/B in the plan-only harness):
 *   - router: temperature 0 and a fixed seed (ASK_ROUTER_SEED); a timeout is
 *     retried once, then a STABLE default route (router.ts), never "unknown"
 *     with no reading (which handed the planner the 99k legacy index);
 *   - planner / composer / agent: temperature 0, thinking pinned to a fixed
 *     LEVEL (a numeric thinkingBudget turns Gemini 3 thinking OFF rather than
 *     capping it — config.ts NODE_GEN_CONFIG — so the level is the fixed knob);
 *   - engine choice: a comparison / why-shaped question is the planner's,
 *     whatever `driver` says; the composer goes first only on fit "none";
 *   - one model per composer / agent loop: no per-call fallover inside the
 *     loop; a model switch happens only between whole attempts and is recorded;
 *   - the composer's reject cap never falls back to a registered metric (a
 *     different measure): the parts computed are answered, the rest is named.
 *
 * ASK_RECORD_PROMPTS (eval only, default OFF): the full system prompt and
 * contents ride on each recorded call's `inputs` in the transcript (never in
 * the ledger). Hashes, served model and tier, the candidate order, the
 * embedding outcome and the DATES line are recorded always.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
// The policy / errors modules only (not the package index, which builds the client and throws without credentials).
import { readGeminiPolicy, setFalloverPinResolver } from "@workspace/integrations-gemini-ai/policy";
import { isCapacityError, isModelUnavailable } from "@workspace/integrations-gemini-ai/errors";
import type { ThinkingLevel } from "@workspace/integrations-gemini-ai";
import { isCausalTurn, isComparisonTurn, routerQuestionType, type RouteLike } from "./question-type.js";
import type { CallInputs, LlmUsage } from "./llm-usage.js";
import type { RolesReading } from "./router-roles.js";

// ── Flags (read at call time, so a test or an eval server can set them) ──────

/** ASK_DETERMINISM: on unless set to "off". */
export function determinismOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["ASK_DETERMINISM"] ?? "").trim().toLowerCase() !== "off";
}

/** ASK_RECORD_PROMPTS: eval-only; off unless "on" / "eval" / "1" / "true". */
export function recordPromptsOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|eval|1|true)$/i.test((env["ASK_RECORD_PROMPTS"] ?? "").trim());
}

/** The router's fixed sampling seed (ASK_ROUTER_SEED overrides; any integer). */
export const DEFAULT_ROUTER_SEED = 20261007;
export function routerSeed(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["ASK_ROUTER_SEED"]);
  return env["ASK_ROUTER_SEED"]?.trim() && Number.isInteger(n) ? n : askSeed(env);
}

/**
 * The fixed sampling seed the planner, composer and agent calls carry (step 2,
 * 7-Oct: on s4 two runs with identical input hashes planned 1 call vs 4 at
 * temperature 0 — the router had a seed, the planner did not). ASK_SEED
 * overrides; unset, the router's default.
 */
export function askSeed(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["ASK_SEED"]);
  return env["ASK_SEED"]?.trim() && Number.isInteger(n) ? n : DEFAULT_ROUTER_SEED;
}

// ── Generation settings ──────────────────────────────────────────────────────

/** The router call's sampling: temperature 0 and a fixed seed (nothing when ASK_DETERMINISM=off). */
export function routerSamplingConfig(): { temperature?: number; seed?: number } {
  return determinismOn() ? { temperature: 0, seed: routerSeed() } : {};
}

/**
 * The thinking level the planner, composer and agent are pinned to. HIGH is
 * what Gemini 3 resolves an unset level to, so pinning it changes nothing in
 * what is asked for — it only stops the level being whatever the default is.
 */
export const PINNED_THINKING_LEVEL = "HIGH" as ThinkingLevel;

/**
 * A node's generation config made deterministic: temperature 0, the fixed seed (askSeed) and its thinking
 * pinned to a fixed level (includeThoughts and every other key kept). Returns
 * `base` unchanged when ASK_DETERMINISM=off.
 */
export function deterministicGen<T extends { thinkingConfig?: Record<string, unknown> }>(base: T): T & { temperature?: number; seed?: number } {
  if (!determinismOn()) return base;
  const thinking = base.thinkingConfig && "thinkingBudget" in base.thinkingConfig ? base.thinkingConfig : { ...(base.thinkingConfig ?? {}), thinkingLevel: PINNED_THINKING_LEVEL };
  return { ...base, temperature: 0, seed: askSeed(), thinkingConfig: thinking };
}

// ── One model per loop ───────────────────────────────────────────────────────

const pinScope = new AsyncLocalStorage<{ model: string }>();
setFalloverPinResolver(() => pinScope.getStore() !== undefined);

/** Run `fn` with every Gemini call in it pinned to its own model (no chain fallover). A no-op with ASK_DETERMINISM=off. */
export function runPinned<T>(model: string, fn: () => Promise<T>): Promise<T> {
  return determinismOn() ? pinScope.run({ model }, fn) : fn();
}

/** The model the current pinned scope runs on, if any (tests, diagnostics). */
export function pinnedModel(): string | undefined {
  return pinScope.getStore()?.model;
}

/** The models a whole attempt may move to after `model` failed for capacity: the later links of the GEMINI_MODEL_FALLBACKS chain. */
export function modelsAfter(model: string, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const chain = readGeminiPolicy(env).chain;
    const at = chain.indexOf(model);
    return at < 0 ? [] : chain.slice(at + 1);
  } catch {
    return [];
  }
}

/** A failure another model could serve: a capacity error (429 / 503 / overloaded) or the model retired for this key. */
export function isModelCapacityFailure(err: unknown): boolean {
  return isCapacityError(err) || isModelUnavailable(err);
}

/** The model a usage row says served the call ("gemini-3.7-flash (gemini-3.7-flash-001)" → "gemini-3.7-flash"). */
export function servedModelOf(usage: Pick<LlmUsage, "model"> | undefined): string | undefined {
  const m = usage?.model?.replace(/\s*\(.*\)\s*$/, "").trim();
  return m || undefined;
}

/** One recorded switch between whole attempts. */
export interface ModelSwitch {
  from: string;
  to: string;
  /** 1-based: the attempt that failed. */
  attempt: number;
  reason: string;
}

// ── Engine choice ────────────────────────────────────────────────────────────

/** Driver measures that are about a CHANGE between two periods. */
const CHANGE_MEASURES = new Set(["delta", "share_of_change", "delta_share_pp", "growth"]);

export interface EngineShape {
  /** True: the question is a two-period comparison or a why / what-drove question — the planner's. */
  planner: boolean;
  /** What decided it (for the trace row). */
  by: string;
}

/**
 * Is this question shaped as a comparison or a why / what-drove question?
 * Read structurally — from the router's question type, its driver fields, and
 * question-type.ts's own causal / comparison decisions (the same keys the gate
 * and the design review use) — never from a new word list. `driver` can only
 * ADD the planner shape ("change"); a `level` or `none` driver never removes it.
 */
export function plannerShape(input: { question: string; route?: (RouteLike & { roles?: RolesReading }) | undefined }): EngineShape {
  const route = input.route;
  const type = routerQuestionType(route);
  if (type === "why") return { planner: true, by: "router type why" };
  if (type === "comparison") return { planner: true, by: "router type comparison" };
  const r = route?.roles;
  if (r?.driver === "change") return { planner: true, by: "reading driver change" };
  if (r?.driverMeasure && CHANGE_MEASURES.has(r.driverMeasure)) return { planner: true, by: `reading driver measure ${r.driverMeasure}` };
  if (isCausalTurn({ question: input.question, ...(route ? { route } : {}) })) return { planner: true, by: "causal turn (question-type.ts)" };
  if (isComparisonTurn({ question: input.question, ...(route ? { route } : {}) })) return { planner: true, by: "comparison turn (question-type.ts)" };
  return { planner: false, by: "neither comparison- nor why-shaped" };
}

/**
 * The composer goes first only when no registered metric fits at all (fit
 * "none") and the question is not comparison- or why-shaped. `near` is the
 * planner's (it may still hand the question to the composer by needsComposer).
 */
export function composeFirstDeterministic(reading: RolesReading, shape: EngineShape): boolean {
  return reading.fit === "none" && !shape.planner;
}

// ── Router timeout: the stable default route ─────────────────────────────────

/**
 * The reading the router's stable default route carries when the model did not
 * answer (timed out twice, or failed): the code-search candidates in their
 * order, fit "near" (never "none": the composer is not chosen on a guess, and
 * never "exact": nothing judged it), no driver, standard difficulty. The
 * planner then gets the roles prompt — the reading and this question's
 * retrieval — instead of the 99k legacy index.
 */
export function defaultRouteReading(candidates: { table: string; metric: string }[]): RolesReading {
  return {
    fit: "near",
    candidates: candidates.slice(0, 3),
    differs: "not judged — the router did not answer; read the question and the retrieval",
    window: "as the question names it (the router did not answer)",
    windowStated: false,
    grain: "",
    measure: "",
    driver: "none",
    difficulty: "standard",
  };
}

// ── Recording the inputs of a call ───────────────────────────────────────────

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A request's contents as one string: the text as sent (a string), or the JSON of the turns. */
export function contentsText(contents: unknown): string {
  if (typeof contents === "string") return contents;
  try {
    return JSON.stringify(contents ?? "");
  } catch {
    return String(contents);
  }
}

/**
 * What a call was given: hashes of the system prompt and the contents (equal
 * hashes + different outputs = the model varied; different hashes = the input
 * did), the retrieval candidates in order, the embedding outcome, the DATES
 * line. With ASK_RECORD_PROMPTS the full texts too (transcript only).
 */
export function callInputs(
  system: string,
  contents: unknown,
  extra: Omit<CallInputs, "systemSha256" | "contentsSha256" | "prompt" | "served"> = {},
): CallInputs {
  const text = contentsText(contents);
  return {
    systemSha256: sha256(system),
    contentsSha256: sha256(text),
    ...extra,
    ...(recordPromptsOn() ? { prompt: { system, contents: text } } : {}),
  };
}

/** Attach the inputs to a usage row, with the model and tier that SERVED the call (from the row itself). */
export function withInputs(usage: LlmUsage | undefined, inputs: CallInputs): LlmUsage | undefined {
  if (!usage) return usage;
  const served = { model: servedModelOf(usage) ?? usage.model, ...(usage.tier ? { tier: usage.tier } : {}), ...(usage.requestedModel ? { requestedModel: usage.requestedModel } : {}) };
  return { ...usage, inputs: { ...inputs, served } };
}

/** "table.metric" refs, in order. */
export function refs(list: readonly { table: string; metric: string }[]): string[] {
  return list.map((c) => `${c.table}.${c.metric}`);
}

// ── Plan cache key parts ─────────────────────────────────────────────────────

/** Env names that can change a plan: Ask flags, model and tier choices. Never a key, secret, token or URL. */
const FLAG_NAME = /^(ASK_|GEMINI_|ROUTER_|PLANNER_|DESIGN_REVIEW_)/;
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|URL/;

/** A digest of the flag set (name=value, sorted) — the plan cache keys on it, so a flag flip never reuses an old plan. */
export function flagSetDigest(env: NodeJS.ProcessEnv = process.env): string {
  const lines = Object.entries(env)
    .filter(([k, v]) => v !== undefined && FLAG_NAME.test(k) && !SECRET_NAME.test(k))
    .map(([k, v]) => `${k}=${v}`)
    .sort();
  return sha256(lines.join("\n")).slice(0, 16);
}
