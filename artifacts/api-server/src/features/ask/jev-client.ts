/**
 * TypeSafe Jev client (5-Oct-2026) — one request, many typed questions, a
 * probability per answer. Ported from the Jev shadow-eval branch
 * (feat/jev-shadow-eval 597d8e47, jev-retrieval.ts): the same endpoint, the
 * same pinned model and the same per-process circuit breaker, generalised
 * from "choice" questions to "noul" (P(yes)) and "choice" (P per option).
 *
 * Jev is input-priced ($0.042 / M tokens, output free; llm-usage.ts prices
 * every "jev-*" model) and answers in ~0.5 s. It never writes text and never
 * does arithmetic: every caller reads probabilities and decides in code.
 *
 * Circuit breaker — one per process, so every Ask request in flight shares
 * it. A failed call (error, non-2xx, timeout, unreadable reply) opens it:
 * every Jev call in this process is skipped, with no wait, for 30 s after the
 * first failure in a row, doubling per further failure up to 5 min. The first
 * call after the pause is the probe; a success closes it. A failed call
 * leaves a zero-token `<node>-failed` usage row, so failures are one SQL
 * group-by away in ask_llm_usage.
 *
 * No key (TYPESAFE_API_KEY unset) = unavailable: every caller then runs as if
 * Jev did not exist. The key is read per call and never logged.
 */
import { logger } from "../../lib/logger.js";
import type { LlmUsage } from "./llm-usage.js";
import { askAborted } from "./ask-abort.js";

const API = process.env.TYPESAFE_API_URL || "https://api.typesafe.ai/v1/systemone";
/** Pinned, never `jev-latest`. */
export const JEV_MODEL = process.env.JEV_MODEL || "jev-1.13.0";
export const JEV_TIMEOUT_MS = Math.max(200, Number(process.env.JEV_TIMEOUT_MS) || 2000);
/**
 * The rulebook check's own timeout (round 6, 6-Oct-2026): its request is about
 * 13k tokens and the first calls of a process took 4.6–12.7 s, so the 2 s
 * default failed it on p1 and pc and opened the breaker. 30 s by default; the
 * breaker is unchanged (a timed-out rulebook call still opens it).
 */
export const JEV_RULEBOOK_TIMEOUT_MS = Math.max(200, Number(process.env.JEV_RULEBOOK_TIMEOUT_MS) || 30_000);

const BREAKER_BASE_MS = 30_000;
const BREAKER_MAX_MS = 5 * 60_000;
const breaker = { failures: 0, openUntil: 0 };

/** The key is set and the breaker is closed (or its pause is over: this call is the probe). */
export function jevAvailable(now: number = Date.now()): boolean {
  return !!process.env.TYPESAFE_API_KEY?.trim() && now >= breaker.openUntil;
}

/** Why Jev is unavailable right now, or null when it is available. */
export function jevUnavailableReason(now: number = Date.now()): "no-key" | "breaker-open" | null {
  if (!process.env.TYPESAFE_API_KEY?.trim()) return "no-key";
  return now < breaker.openUntil ? "breaker-open" : null;
}

/** The breaker's state, for logs and tests. */
export function jevHealth(): { failures: number; open: boolean; openForMs: number } {
  const left = breaker.openUntil - Date.now();
  return { failures: breaker.failures, open: left > 0, openForMs: Math.max(0, left) };
}

function jevFailed(node: string, reason: string): LlmUsage {
  breaker.failures++;
  const pause = Math.min(BREAKER_MAX_MS, BREAKER_BASE_MS * 2 ** (breaker.failures - 1));
  breaker.openUntil = Date.now() + pause;
  logger.warn({ node, reason, failuresInARow: breaker.failures, pauseMs: pause }, "jev: call failed — breaker open, Jev skipped until the pause ends");
  return { node: `${node}-failed`, model: JEV_MODEL, promptTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0 };
}

function jevOk(): void {
  if (breaker.failures) logger.info({ afterFailures: breaker.failures }, "jev: call succeeded — breaker closed");
  breaker.failures = 0;
  breaker.openUntil = 0;
}

/** Test seam: close the breaker. */
export function resetJevBreaker(): void {
  breaker.failures = 0;
  breaker.openUntil = 0;
}

/** Test seam: open the breaker as a failure would. */
export function openJevBreakerForTests(ms = BREAKER_BASE_MS): void {
  breaker.failures = Math.max(1, breaker.failures);
  breaker.openUntil = Date.now() + ms;
}

/** One question: a yes/no with criteria (P(yes)), or a choice over named options. */
export type JevQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> };

export interface JevAnswer {
  /** noul: P(yes). */
  noul?: number;
  /** choice: the option Jev picked. */
  choice?: string;
  /** choice: probability per option key. */
  probabilities?: Record<string, number>;
}

export interface JevReply {
  answers: Record<string, JevAnswer>;
  usage: LlmUsage;
  ms: number;
}

/**
 * One Jev request. Never throws: undefined when no call was made (no key,
 * the breaker open, nothing to ask); `{ usage }` alone (no answers) when the
 * call failed — the breaker opens and `usage` is the zero-token
 * "<node>-failed" row.
 */
export async function askJev(
  state: unknown,
  questions: Record<string, JevQuestion>,
  node: string,
  opts: { timeoutMs?: number } = {},
): Promise<JevReply | { usage: LlmUsage; answers?: undefined } | undefined> {
  if (!jevAvailable() || !Object.keys(questions).length) return undefined;
  // An aborted Ask run (ask-abort.ts) makes no new call; "no call made", so the breaker is untouched.
  if (askAborted()) return undefined;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? JEV_TIMEOUT_MS);
  (timer as { unref?: () => void }).unref?.();
  const t0 = Date.now();
  try {
    const res = await fetch(API, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY!.trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: JEV_MODEL, state, questions }),
      signal: ctrl.signal,
    });
    if (!res.ok) return { usage: jevFailed(node, `HTTP ${res.status} after ${Date.now() - t0} ms`) };
    const reply = (await res.json()) as { model?: string; answers?: Record<string, JevAnswer>; usage?: { input_tokens?: number; output_tokens?: number } };
    const answers: Record<string, JevAnswer> = {};
    for (const [name, a] of Object.entries(reply.answers ?? {})) {
      if (!a || typeof a !== "object" || !(name in questions)) continue;
      const out: JevAnswer = {};
      if (typeof a.noul === "number" && Number.isFinite(a.noul)) out.noul = a.noul;
      if (typeof a.choice === "string") out.choice = a.choice;
      if (a.probabilities && typeof a.probabilities === "object") {
        out.probabilities = Object.fromEntries(Object.entries(a.probabilities).filter(([, p]) => typeof p === "number" && Number.isFinite(p)));
      }
      if (out.noul !== undefined || out.choice !== undefined || out.probabilities) answers[name] = out;
    }
    if (!Object.keys(answers).length) return { usage: jevFailed(node, "reply unreadable") };
    jevOk();
    const promptTokens = reply.usage?.input_tokens ?? 0;
    const outputTokens = reply.usage?.output_tokens ?? 0;
    return {
      answers,
      ms: Date.now() - t0,
      usage: { node, model: reply.model ?? JEV_MODEL, promptTokens, outputTokens, thoughtTokens: 0, cachedTokens: 0, totalTokens: promptTokens + outputTokens },
    };
  } catch (err) {
    return { usage: jevFailed(node, `${String((err as Error)?.message ?? err)} after ${Date.now() - t0} ms`) };
  } finally {
    clearTimeout(timer);
  }
}
