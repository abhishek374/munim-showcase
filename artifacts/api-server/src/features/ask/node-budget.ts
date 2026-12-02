/**
 * Ask Munim — per-node input-token budget check (blueprint C9). Log-only:
 * this module never blocks, trims or delays a call — it estimates how big a
 * prompt is BEFORE the call goes out (no extra API round trip) and warns
 * when a node's own configured budget (config.ts, ASK_NODE_INPUT_BUDGET) is
 * exceeded. Nothing here changes what any node asks or answers.
 */
import { logger } from "../../lib/logger.js";
import { ASK_BUDGET_DEFAULT, ASK_NODE_INPUT_BUDGET } from "./config.js";

/**
 * Chars-per-token estimate for a pre-call budget check. 3.5 is a rough
 * starting point for these prompts (English prose, JSON, numbers, table
 * data) — ask_llm_usage.prompt_tokens vs. this same row's promptChars is the
 * real calibration data once enough rows exist; nothing downstream depends
 * on this number being exact.
 */
const CHARS_PER_TOKEN_ESTIMATE = 3.5;

export function estimateInputTokens(promptChars: number): number {
  return Math.ceil(promptChars / CHARS_PER_TOKEN_ESTIMATE);
}

/**
 * The LlmUsage `node` label a call is recorded under ("plan" | "replan" |
 * "answer" | "revise" | "design-review" | "deep-dive" | …) maps to one of
 * the budgets configured in config.ts — "plan" and "replan" are the same
 * call under different labels, so they share the "planner" budget.
 */
const BUDGET_NODE_ALIAS: Record<string, keyof typeof ASK_NODE_INPUT_BUDGET> = {
  plan: "planner",
  replan: "planner",
  answer: "answer",
  revise: "revise",
  "design-review": "designReview",
  "deep-dive": "deepDive",
  // One agent-loop model turn (agent-engine.ts); ASK_BUDGET_AGENT overrides.
  agent: "agent",
  // The router step (router.ts, ASK_ROUTER=on); ASK_BUDGET_ROUTER overrides.
  router: "router",
};

export function budgetForNode(node: string): number {
  const key = BUDGET_NODE_ALIAS[node];
  return key ? ASK_NODE_INPUT_BUDGET[key] : ASK_BUDGET_DEFAULT;
}

export interface BudgetCheck {
  estInputTokens: number;
  budget: number;
  overBudget: boolean;
}

/**
 * Estimate this call's input tokens from its prompt character count and
 * compare against the node's configured budget. Logs a warn (node, estimate,
 * budget) when over — nothing else happens; see config.ts ASK_BUDGET_TRIM
 * for the separate, currently-unwired trimming switch.
 */
export function checkNodeBudget(node: string, promptChars: number, question?: string): BudgetCheck {
  const estInputTokens = estimateInputTokens(promptChars);
  const budget = budgetForNode(node);
  const overBudget = estInputTokens > budget;
  if (overBudget) {
    logger.warn(
      { node, estInputTokens, budget, question },
      "ask-budget: node input estimate exceeds its configured budget (log-only, no trimming)",
    );
  }
  return { estInputTokens, budget, overBudget };
}
