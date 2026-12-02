/**
 * Ask Munim — the LLM spend ledger.
 *
 * Every answer already carries `AskResult.usage`: one record per Gemini call
 * (plan, answer, revise, design-review, deep-dive) with its prompt / cached /
 * output / thinking tokens and an indicative cost (llm-usage.ts). Until
 * 10-Sep-2026 that block was returned to the caller and then forgotten — no
 * table, no log line — so two days of testing that cost ₹2,500 had no
 * breakdown at all, and a test made through the app or the API left no trace
 * once the Fly log rolled over.
 *
 * Two tables, written together, fire-and-forget (a ledger write must never
 * delay or fail an answer):
 *
 *  ask_llm_run   — ONE row per answer attempt (`ask_id`): the environment
 *                  (dev and prod share one Neon database — lib/runtime-env.ts),
 *                  the caller (`source`), user, thread, question, the answer
 *                  text, status (ok / failed / error / cancelled + reason), engine, the
 *                  graph run id, wall clock and stage timings, and what the
 *                  pipeline did on the way: plan attempts, answer passes, how
 *                  many re-plans / revises / design reviews / deep dives, whether
 *                  the plan came from the cache, and the findings that CAUSED a
 *                  revision (validator findings, design findings) plus the
 *                  ones that remained. A thread's turns are its runs in
 *                  created_at order.
 *  ask_llm_usage — one row per Gemini call of that run (`ask_id` links them),
 *                  tokens, cents, and the model's thought summary when the
 *                  call requested one.
 *
 * `usageSummary` is the read side — spend per day / node / caller per
 * environment, retry rates, the costliest answers, or one thread's turns —
 * behind GET /api/ask/llm-usage (admin only).
 *
 * Not covered here, deliberately: the LLM calls that are NOT part of an
 * answer (conversation memory folds, persona memory, summarize, pulses,
 * digests). They report no usage today; when they do, they write to these
 * tables with their own `source` through `recordLlmCall` below — as the
 * actions holistic scan does since 2-Oct-2026 (source "actions-holistic").
 */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, askLlmRun, askLlmUsage } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { munimEnv } from "../../lib/runtime-env.js";
import { ledgerSource } from "../../lib/demo-guest-scope.js";
import { summarizeUsage, type LlmUsage } from "./llm-usage.js";
import type { AskResult, ProposalRecord } from "./ask-service.js";

export interface UsageContext {
  /** The run row's id — askQuestion mints it so the answer carries it (AskResult.askId). Absent → minted here. */
  askId?: string;
  /** Who asked: "app" (the Ask UI / API), "board-tile", "whatsapp", "eval", … */
  source: string;
  userId?: string;
  threadId?: string;
}

const QUESTION_MAX = 500;
const ANSWER_MAX = 2000;
const THOUGHT_MAX = 4000;

function countNode(calls: LlmUsage[], node: string): number {
  return calls.filter((c) => c.node === node).length;
}

/**
 * Persist one answer attempt and its LLM calls. `result` is null when the
 * attempt threw (the 429 credit cap, a data-service outage) — the run row is
 * still written, with status "error" and the reason, because a failure that
 * cost thinking tokens before it died is still spend, and a failure that cost
 * nothing is still a turn the thread had. Never throws.
 */
export function recordAskUsage(question: string, result: AskResult | null, ctx: UsageContext, failure?: unknown): Promise<void> {
  const askId = ctx.askId ?? randomUUID();
  // A visitor-demo guest's spend is tagged "demo" whatever the caller said (lib/demo-guest-scope.ts).
  const write = writeAskUsage(question, result, { ...ctx, askId, source: ledgerSource(ctx.source) }, failure).finally(() => PENDING_RUNS.delete(askId));
  PENDING_RUNS.set(askId, write);
  return write;
}

/**
 * Run-row inserts still in flight, by askId: a proposal the route computes
 * after askQuestion returned (recordProposal) updates the row that insert is
 * writing, so it waits for it rather than racing it.
 */
const PENDING_RUNS = new Map<string, Promise<void>>();

/**
 * Round 6: a failed or errored attempt with no usage rows is not "0¢" — the
 * calls it made before it died may have been billed and nothing reported them
 * (a 503'd call carries no usage). Its failure reason says "spend unknown" so
 * a cost readout never reads it as free. A failed attempt that carries the
 * observed usage (graph.ts withObservedUsage) is recorded as it is.
 */
/** contextSizes plus the call's input record (without the eval-only prompt texts), or null when neither exists. */
export function ledgerContextSizes(c: Pick<LlmUsage, "contextSizes" | "inputs">): Record<string, unknown> | null {
  if (!c.inputs) return c.contextSizes ?? null;
  const { prompt: _prompt, ...inputs } = c.inputs;
  return { ...(c.contextSizes ?? {}), _inputs: inputs };
}

export const SPEND_UNKNOWN = "[spend unknown: no usage on record for this failed attempt]";
export function withSpendNote(reason: string | null, status: string, calls: number): string | null {
  if (status === "ok" || calls > 0) return reason;
  return `${reason ? `${reason} ` : ""}${SPEND_UNKNOWN}`.slice(0, 500);
}

async function writeAskUsage(
  question: string,
  result: AskResult | null,
  ctx: UsageContext,
  failure?: unknown,
): Promise<void> {
  const calls: LlmUsage[] = result?.usage?.calls ?? [];
  const env = munimEnv();
  const summary = summarizeUsage(calls);
  const askId = ctx.askId ?? randomUUID();
  const review = result?.review;
  // "cancelled": the caller aborted the run (ask-abort.ts) — the calls it made are still spend.
  const status = failure ? "error" : result?.failed && result.failureReason === "cancelled" ? "cancelled" : result?.failed ? "failed" : "ok";
  const failureReason = withSpendNote(
    failure
      ? String((failure as { message?: unknown })?.message ?? failure).slice(0, 500)
      : result?.failed
        ? String(result.failureReason ?? "").slice(0, 500) || null
        : null,
    status,
    calls.length,
  );

  // The one line a `fly logs` tail needs: what this answer cost, and where.
  logger.info(
    {
      env,
      askId,
      source: ctx.source,
      threadId: ctx.threadId,
      status,
      cents: summary.estimatedCostCents,
      calls: calls.map((c) => `${c.node}:${c.model}`),
      promptTokens: summary.promptTokens,
      cachedTokens: summary.cachedTokens,
      outputTokens: summary.outputTokens,
      thoughtTokens: summary.thoughtTokens,
      totalMs: result?.timing?.totalMs ?? null,
      replans: countNode(calls, "replan"),
      revises: countNode(calls, "revise"),
      question: question.slice(0, 160),
    },
    "ask-cost",
  );

  try {
    await db.insert(askLlmRun).values({
      askId,
      env,
      source: ctx.source,
      userId: ctx.userId ?? null,
      threadId: ctx.threadId ?? null,
      runId: result?.runId ?? null,
      engine: result?.timing?.engine ?? null,
      question: question.slice(0, QUESTION_MAX),
      answer: result ? String(result.answer ?? "").slice(0, ANSWER_MAX) : null,
      status,
      failureReason,
      planAttempts: review?.planAttempts ?? null,
      passes: review?.passes ?? null,
      replans: countNode(calls, "replan"),
      revises: countNode(calls, "revise"),
      designReviews: countNode(calls, "design-review"),
      deepDives: countNode(calls, "deep-dive"),
      planCached: countNode(calls, "plan-cache") > 0,
      validatorFindings: review?.validatorFindings ?? [],
      residualFindings: review?.residualFindings ?? [],
      designFindings: review?.designFindings ?? [],
      calls: calls.length,
      promptTokens: summary.promptTokens,
      cachedTokens: summary.cachedTokens,
      outputTokens: summary.outputTokens,
      thoughtTokens: summary.thoughtTokens,
      estimatedCostCents: summary.estimatedCostCents,
      totalMs: result?.timing?.totalMs ?? null,
      stages: result?.timing?.stages ?? {},
      // One entry per run_metric/run_investigation/etc. call either engine
      // made — the ledger's own account of WHY a step failed, not just that
      // the run cost so much (call-trace.ts's CallTraceEntry[]).
      trace: result?.trace ?? null,
      // What the answer proposed (agent write-tools spec §6): the agent's
      // propose_card, or null — a route-computed proposal is added after the
      // answer by recordProposal; proposal_accepted by the approve writes.
      proposal: result?.proposalRecord ?? null,
    });
    if (calls.length) {
      await db.insert(askLlmUsage).values(
        calls.map((c) => ({
          askId,
          env,
          source: ctx.source,
          userId: ctx.userId ?? null,
          threadId: ctx.threadId ?? null,
          question: question.slice(0, QUESTION_MAX),
          engine: result?.timing?.engine ?? null,
          node: c.node,
          model: c.model,
          // "flex" | "standard" | "priority" | null — what actually ran
          // (llm-usage.ts's priceFor already used this to compute the cents
          // below; stored too so the row is self-explanatory and the summary
          // can group by it). Null on a call where no tier was sent.
          tier: c.tier ?? null,
          promptTokens: c.promptTokens,
          cachedTokens: c.cachedTokens,
          outputTokens: c.outputTokens,
          thoughtTokens: c.thoughtTokens,
          // Priced per call with the same table the answer's own summary uses,
          // so the ledger and AskResult.usage can never disagree.
          estimatedCostCents: summarizeUsage([c]).estimatedCostCents,
          totalMs: result?.timing?.totalMs ?? null,
          thoughtSummary: c.thoughtSummary ? c.thoughtSummary.slice(0, THOUGHT_MAX) : null,
          // C8b/C9 — see node-budget.ts and config.ts. Null on a call that
          // measured nothing (e.g. the plan-cache hit, which sends no prompt).
          // Ask determinism (ask-determinism.ts): the call's input record rides in
          // the same jsonb under "_inputs" (no schema change) — hashes, served
          // model/tier, candidates, embedding, DATES line; never the full prompt.
          contextSizes: ledgerContextSizes(c),
          estInputTokens: c.estInputTokens ?? null,
          overBudget: c.overBudget ?? null,
        })),
      );
    }
  } catch (err) {
    logger.warn({ err, env, source: ctx.source, askId }, "ask-cost: ledger write failed (answer unaffected)");
  }
}

/**
 * One LLM call that is not part of an Ask answer — a background job's single
 * Gemini call — as a run row plus its usage row, under its own `source`, so
 * `usageSummary` meters it like any answer. `label` stands in for the
 * question ("holistic scan · Product Catalogue"); `call` is undefined when the
 * SDK returned no usage (or the call threw before any came back), in which
 * case the run row is still written with zero tokens. Fire-and-forget: never
 * throws.
 */
export async function recordLlmCall(
  label: string,
  call: LlmUsage | undefined,
  ctxIn: { source: string; totalMs?: number },
  failure?: unknown,
): Promise<void> {
  const ctx = { ...ctxIn, source: ledgerSource(ctxIn.source) };
  const env = munimEnv();
  const askId = randomUUID();
  const calls = call ? [call] : [];
  const summary = summarizeUsage(calls);
  const status = failure ? "error" : "ok";
  logger.info(
    { env, askId, source: ctx.source, status, cents: summary.estimatedCostCents, calls: calls.map((c) => `${c.node}:${c.model}`), promptTokens: summary.promptTokens, outputTokens: summary.outputTokens, thoughtTokens: summary.thoughtTokens, label },
    "llm-cost",
  );
  try {
    await db.insert(askLlmRun).values({
      askId,
      env,
      source: ctx.source,
      question: label.slice(0, QUESTION_MAX),
      status,
      failureReason: failure ? String((failure as { message?: unknown })?.message ?? failure).slice(0, 500) : null,
      calls: calls.length,
      promptTokens: summary.promptTokens,
      cachedTokens: summary.cachedTokens,
      outputTokens: summary.outputTokens,
      thoughtTokens: summary.thoughtTokens,
      estimatedCostCents: summary.estimatedCostCents,
      totalMs: ctx.totalMs != null ? Math.round(ctx.totalMs) : null,
    });
    if (call) {
      await db.insert(askLlmUsage).values({
        askId,
        env,
        source: ctx.source,
        question: label.slice(0, QUESTION_MAX),
        node: call.node,
        model: call.model,
        tier: call.tier ?? null,
        promptTokens: call.promptTokens,
        cachedTokens: call.cachedTokens,
        outputTokens: call.outputTokens,
        thoughtTokens: call.thoughtTokens,
        estimatedCostCents: summary.estimatedCostCents,
        totalMs: ctx.totalMs != null ? Math.round(ctx.totalMs) : null,
      });
    }
  } catch (err) {
    logger.warn({ err, env, source: ctx.source, askId }, "llm-cost: ledger write failed (caller unaffected)");
  }
}

export interface UsageSummaryReport {
  env: string;
  days: number;
  since: string;
  /** Spend per environment per day — the meter. */
  byDay: { day: string; env: string; answers: number; failed: number; cents: number }[];
  /** Where the money goes: per environment, pipeline node, model and tier. */
  byNode: {
    env: string;
    node: string;
    model: string;
    /** "flex" | "standard" | "priority" | null (no tier sent, or a pre-v34 row). */
    tier: string | null;
    calls: number;
    cents: number;
    promptTokens: number;
    cachedTokens: number;
    outputTokens: number;
    thoughtTokens: number;
  }[];
  /** Per environment and caller. */
  bySource: { env: string; source: string; answers: number; cents: number; avgCents: number }[];
  /** How often the pipeline had to go round again, per environment. */
  retries: {
    env: string;
    answers: number;
    withReplan: number;
    withRevise: number;
    withDesignReview: number;
    planCached: number;
    failed: number;
  }[];
  /** The most expensive answers in the window. */
  topAnswers: {
    askId: string;
    env: string;
    source: string;
    question: string;
    cents: number;
    replans: number;
    revises: number;
    askedAt: string;
  }[];
}

const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

/** Spend over the trailing `days`, every environment side by side. */
export async function usageSummary(days: number): Promise<UsageSummaryReport> {
  const d = Math.max(1, Math.min(90, Math.floor(days) || 7));
  const sinceSql = new Date(Date.now() - d * 86_400_000).toISOString();

  const byDay = await db.execute(sql`
    SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, env,
           count(*)::int AS answers,
           count(*) FILTER (WHERE status <> 'ok')::int AS failed,
           round(sum(estimated_cost_cents)::numeric, 2)::float AS cents
    FROM ask_llm_run WHERE created_at >= ${sinceSql}::timestamptz
    GROUP BY 1, 2 ORDER BY 1 DESC, 2`);
  const byNode = await db.execute(sql`
    SELECT env, node, model, tier, count(*)::int AS calls,
           round(sum(estimated_cost_cents)::numeric, 2)::float AS cents,
           sum(prompt_tokens)::int AS "promptTokens", sum(cached_tokens)::int AS "cachedTokens",
           sum(output_tokens)::int AS "outputTokens", sum(thought_tokens)::int AS "thoughtTokens"
    FROM ask_llm_usage WHERE created_at >= ${sinceSql}::timestamptz
    GROUP BY 1, 2, 3, 4 ORDER BY 1, cents DESC`);
  const bySource = await db.execute(sql`
    SELECT env, source, count(*)::int AS answers,
           round(sum(estimated_cost_cents)::numeric, 2)::float AS cents,
           round(avg(estimated_cost_cents)::numeric, 2)::float AS "avgCents"
    FROM ask_llm_run WHERE created_at >= ${sinceSql}::timestamptz
    GROUP BY 1, 2 ORDER BY 1, cents DESC`);
  const retries = await db.execute(sql`
    SELECT env, count(*)::int AS answers,
           count(*) FILTER (WHERE replans > 0)::int AS "withReplan",
           count(*) FILTER (WHERE revises > 0)::int AS "withRevise",
           count(*) FILTER (WHERE design_reviews > 0)::int AS "withDesignReview",
           count(*) FILTER (WHERE plan_cached)::int AS "planCached",
           count(*) FILTER (WHERE status <> 'ok')::int AS failed
    FROM ask_llm_run WHERE created_at >= ${sinceSql}::timestamptz
    GROUP BY 1 ORDER BY 1`);
  const topAnswers = await db.execute(sql`
    SELECT ask_id AS "askId", env, source, question,
           round(estimated_cost_cents::numeric, 2)::float AS cents, replans, revises,
           to_char(created_at, 'YYYY-MM-DD HH24:MI') AS "askedAt"
    FROM ask_llm_run WHERE created_at >= ${sinceSql}::timestamptz
    ORDER BY estimated_cost_cents DESC LIMIT 15`);

  return {
    env: munimEnv(),
    days: d,
    since: sinceSql,
    byDay: rows(byDay),
    byNode: rows(byNode),
    bySource: rows(bySource),
    retries: rows(retries),
    topAnswers: rows(topAnswers),
  };
}

export interface ThreadTurn {
  askId: string;
  askedAt: string;
  env: string;
  source: string;
  status: string;
  failureReason: string | null;
  question: string;
  answer: string | null;
  cents: number;
  totalMs: number | null;
  planAttempts: number | null;
  passes: number | null;
  replans: number;
  revises: number;
  designReviews: number;
  deepDives: number;
  planCached: boolean;
  validatorFindings: string[];
  residualFindings: string[];
  designFindings: string[];
  calls: { node: string; model: string; tier: string | null; promptTokens: number; cachedTokens: number; outputTokens: number; thoughtTokens: number; cents: number; thoughtSummary: string | null }[];
}

/** One conversation's turns, oldest first, each with its calls and thinking. */
export async function threadTurns(threadId: string): Promise<ThreadTurn[]> {
  const runs = rows<Omit<ThreadTurn, "calls">>(await db.execute(sql`
    SELECT ask_id AS "askId", to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS "askedAt", env, source, status,
           failure_reason AS "failureReason", question, answer,
           round(estimated_cost_cents::numeric, 2)::float AS cents, total_ms AS "totalMs",
           plan_attempts AS "planAttempts", passes, replans, revises,
           design_reviews AS "designReviews", deep_dives AS "deepDives", plan_cached AS "planCached",
           validator_findings AS "validatorFindings", residual_findings AS "residualFindings",
           design_findings AS "designFindings"
    FROM ask_llm_run WHERE thread_id = ${threadId}::uuid ORDER BY created_at`));
  if (!runs.length) return [];
  const calls = rows<ThreadTurn["calls"][number] & { askId: string }>(await db.execute(sql`
    SELECT ask_id AS "askId", node, model, tier, prompt_tokens AS "promptTokens", cached_tokens AS "cachedTokens",
           output_tokens AS "outputTokens", thought_tokens AS "thoughtTokens",
           round(estimated_cost_cents::numeric, 3)::float AS cents, thought_summary AS "thoughtSummary"
    FROM ask_llm_usage WHERE thread_id = ${threadId}::uuid AND ask_id IS NOT NULL ORDER BY created_at, id`));
  const byAsk = new Map<string, ThreadTurn["calls"]>();
  for (const c of calls) {
    const { askId, ...rest } = c;
    const list = byAsk.get(askId) ?? [];
    list.push(rest);
    byAsk.set(askId, list);
  }
  return runs.map((r) => ({ ...r, calls: byAsk.get(r.askId) ?? [] }));
}

// ── Proposals (agent write-tools spec §6) ─────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The proposal the ROUTE computed after the answer (its code heuristics —
 * the workflow engine's path) onto the run row. Waits for that row's insert
 * if it is still in flight. Never throws; never delays the answer (callers
 * do not await it).
 */
export async function recordProposal(askId: string | undefined, record: ProposalRecord): Promise<void> {
  if (!askId || !UUID_RE.test(askId)) return;
  try {
    await PENDING_RUNS.get(askId)?.catch(() => undefined);
    await db.update(askLlmRun).set({ proposal: record }).where(eq(askLlmRun.askId, askId));
  } catch (err) {
    logger.warn({ err, askId }, "ask-cost: proposal record failed (answer unaffected)");
  }
}

/** ask_llm_run.proposal_accepted = true for this answer. Never throws. */
export async function markProposalAccepted(askId: string): Promise<void> {
  if (!UUID_RE.test(askId)) return;
  try {
    await db.update(askLlmRun).set({ proposalAccepted: true }).where(eq(askLlmRun.askId, askId));
  } catch (err) {
    logger.warn({ err, askId }, "ask-cost: proposal_accepted write failed (the write itself stands)");
  }
}

/**
 * For an approve write (board card add/replace/remove/move, create-board,
 * draft pulse): once THIS response has gone out with a 2xx, mark the answer's
 * proposal accepted. The client sends the answer's askId with the write; no
 * askId (a write not born of a proposal) → nothing. Never delays or fails the
 * write: it runs after the response finished.
 */
export function markAcceptedOnSuccess(res: { statusCode: number; once(event: "finish", listener: () => void): unknown }, askId: unknown): void {
  if (typeof askId !== "string" || !UUID_RE.test(askId)) return;
  res.once("finish", () => {
    if (res.statusCode >= 200 && res.statusCode < 300) void markProposalAccepted(askId);
  });
}
