/**
 * Ask Munim — the plan cache.
 *
 * The planner is the single most expensive call an ordinary question makes
 * (2.4¢ of a 3–4¢ question with the planner on Pro, 8-Sep measurement), and
 * the questions that repeat — a board tile's stored question on every refresh,
 * an eval bank re-run, the same "how did we do yesterday" every morning — get
 * the same plan every time: the plan is a function of the question, the
 * schema and the prompt, and the DATES inside it are relative (lastNDays,
 * offsetDays) and resolved at execution, not at planning.
 *
 * So a plan for a CONTEXT-FREE question (no conversation history, no memory
 * block, not a retry) is kept in memory and reused within a TTL. Anything
 * with history or memory is planned fresh: a follow-up's plan depends on what
 * came before, and a retry's on what just failed.
 *
 * The key covers everything the plan can depend on: the model, the
 * destination, the normalised question, and a digest of the FULL static
 * planner prompt (schema, registry, guidelines, store list) — so a schema
 * change, a prompt edit or a deploy of a new build invalidates every entry
 * without anyone remembering to.
 *
 * A hit is recorded in the usage roll-up as a zero-token "plan-cache" call,
 * so the spend ledger shows how often the planner was skipped.
 *
 * Per process, per machine: no shared store, no invalidation protocol. A Fly
 * restart empties it, which is fine — the cache is a cost optimisation with
 * the same answer either way, never a correctness dependency.
 * ASK_PLAN_CACHE_TTL_MIN=0 disables it.
 */
import { createHash } from "node:crypto";
import { logger } from "../../lib/logger.js";
import { currentBrandId } from "../../lib/brand-context.js";

const TTL_MS = Math.max(0, Number(process.env.ASK_PLAN_CACHE_TTL_MIN ?? 360)) * 60_000;
const MAX_ENTRIES = 500;

interface Entry<T> {
  value: T;
  at: number;
}

const cache = new Map<string, Entry<unknown>>();
let hits = 0;
let misses = 0;

/**
 * `flags` (ask-determinism.ts flagSetDigest) and `dataDay` (the latest complete
 * data day) — Ask determinism, 7-Oct-2026: a flag flip that leaves the prompt
 * bytes unchanged, or a data-day rollover, must not reuse an old plan. Absent
 * parts hash as empty, so a caller that omits them keys exactly as it did.
 */
export function planCacheKey(parts: { model: string; destination: string; question: string; prompt: string; flags?: string; dataDay?: string | null }): string {
  const q = parts.question.trim().replace(/\s+/g, " ").toLowerCase();
  const extra = parts.flags !== undefined || parts.dataDay !== undefined ? `\u0000flags=${parts.flags ?? ""}\u0000day=${parts.dataDay ?? ""}` : "";
  return createHash("sha256")
    // Multi-brand: a plan is only ever reused within its own brand.
    .update(currentBrandId())
    .update("\u0000")
    .update(parts.model)
    .update("\u0000")
    .update(parts.destination)
    .update("\u0000")
    .update(q)
    .update("\u0000")
    .update(createHash("sha256").update(parts.prompt).digest("hex"))
    .update(extra)
    .digest("hex");
}

export function planCacheEnabled(): boolean {
  return TTL_MS > 0;
}

export function planCacheGet<T>(key: string): T | undefined {
  if (!planCacheEnabled()) return undefined;
  const e = cache.get(key);
  if (!e) {
    misses++;
    return undefined;
  }
  if (Date.now() - e.at > TTL_MS) {
    cache.delete(key);
    misses++;
    return undefined;
  }
  hits++;
  // A plan is mutated downstream (pulse-card baseline appends a call, the
  // graph relabels usage) — hand out a copy, keep the original pristine.
  return structuredClone(e.value) as T;
}

export function planCacheSet<T>(key: string, value: T): void {
  if (!planCacheEnabled()) return;
  if (cache.size >= MAX_ENTRIES) {
    // Evict the oldest — insertion order is arrival order.
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value: structuredClone(value), at: Date.now() });
}

export function planCacheStats(): { hits: number; misses: number; size: number; ttlMin: number } {
  return { hits, misses, size: cache.size, ttlMin: TTL_MS / 60_000 };
}

/** Tests only. */
export function _resetPlanCacheForTests(): void {
  cache.clear();
  hits = 0;
  misses = 0;
  logger.debug("plan-cache: reset");
}
