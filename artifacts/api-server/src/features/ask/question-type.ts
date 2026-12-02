/**
 * Ask Munim — the ONE question-type taxonomy. The router (router.ts,
 * router-prompt.ts), the graph's causal / comparison decisions (graph.ts) and
 * the agent's per-type finish checks (finish-types.ts) all classify a question
 * with the names below, and only here.
 *
 *   QuestionType    lookup · comparison · why · ranking · trend · board_edit · pulse
 *                   — what shape of answer the question needs.
 *   RoutingIntent   needs_new_data · edit_previous · pushback
 *                   — how the TURN is routed; says nothing about the answer's shape.
 *
 * The router gives ONE label (router-prompt.ts ROUTER_LABELS = the seven types
 * + needs_new_data + edit_previous, + pushback under ASK_AGENT_ON_PUSHBACK).
 * The labels are exclusive, so each routing label keeps exactly the meaning it
 * had: splitRouterLabel reads a label as either a type or a routing intent.
 * Only a label the MODEL gave (by "llm") counts — "unknown" (a failure or a
 * timeout) and a turn the router did not consult (by "off") carry neither.
 *
 * resolveQuestionType: the router's type FIRST whenever the router gave one;
 * otherwise the code rules (fallbackQuestionType) — the rules the finish check
 * used before the router could name ranking and trend, unchanged, so with
 * ASK_ROUTER off every decision is exactly today's.
 */
import { isCausalQuestion, isComparisonQuestion } from "./answer-validator.js";
import { ASK_RCA_EVENTS } from "./config.js";
import { eventInQuestion } from "./rca-events.js";

export const QUESTION_TYPES = ["lookup", "comparison", "why", "ranking", "trend", "board_edit", "pulse"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

/** The routing-only labels the router always offers. */
export const ROUTING_LABELS = ["needs_new_data", "edit_previous"] as const;
/** The routing-only label ASK_AGENT_ON_PUSHBACK adds: the user corrects the previous answer. */
export const PUSHBACK_LABEL = "pushback" as const;
export const ROUTING_INTENTS = [...ROUTING_LABELS, PUSHBACK_LABEL] as const;
export type RoutingIntent = (typeof ROUTING_INTENTS)[number];

/** A router decision as far as classification cares: the label and who gave it. */
export interface RouteLike {
  label: string;
  by: "llm" | "off";
}

export function isQuestionType(s: unknown): s is QuestionType {
  return (QUESTION_TYPES as readonly unknown[]).includes(s);
}

export function isRoutingIntent(s: unknown): s is RoutingIntent {
  return (ROUTING_INTENTS as readonly unknown[]).includes(s);
}

/** One router label read as the two fields: its question type, or its routing intent (never both). */
export function splitRouterLabel(label: string | undefined): { type?: QuestionType; route?: RoutingIntent } {
  if (isQuestionType(label)) return { type: label };
  if (isRoutingIntent(label)) return { route: label };
  return {};
}

/** The router's question type — only when the model gave a type label. */
export function routerQuestionType(route: RouteLike | undefined): QuestionType | undefined {
  return route?.by === "llm" ? splitRouterLabel(route.label).type : undefined;
}

/** The router's routing intent — only when the model gave a routing label. */
export function routerIntent(route: RouteLike | undefined): RoutingIntent | undefined {
  return route?.by === "llm" ? splitRouterLabel(route.label).route : undefined;
}

// ── The fallback: the code rules ─────────────────────────────────────────────

export const COMPARISON_WORDS =
  /\bcompared? (?:to|with)\b|\bcomparison\b|\bvs\.?(?=\s|$)|\bversus\b|\bagainst\b|\b(?:vs\.?|versus|against|to|of|below|above|beat|miss(?:ed)?|behind|ahead of|short of)\s+(?:the\s+|our\s+|its\s+|their\s+)?(?:baseline|target|forecast|plan)\b|\b(?:the )?(?:day|week|weekend|month|year|period|quarter) before\b|\b(?:previous|prior) (?:day|week|weekend|month|year|period|quarter)\b|\bsame (?:day|week|weekend|month|period) (?:last|a|the previous) (?:week|month|year)\b|\b(?:week|month|year)[- ]on[- ](?:week|month|year)\b|\b(?:wow|mom|yoy)\b|\bchange between\b/i;
export const TREND_WORDS =
  /\btrend(?:s|ed|ing)?\b|\bover time\b|\bday[- ](?:by|on)[- ]day\b|\bweek[- ]by[- ]week\b|\bmonth[- ]by[- ]month\b|\beach (?:day|week|month)\b|\bby (?:day|date|week|month)\b|\b(?:day|week|month)[- ]?wise\b|\b(?:daily|weekly|monthly) (?:series|trend|breakdown|figures|numbers|split|view)\b|\bhow (?:has|have|did) [^?]{0,60}\b(?:changed|moved|trended|evolved)\b|\btrajectory\b/i;
const RANK_NOUN_RE = "stores?|outlets?|branch(?:es)?|categor(?:y|ies)|skus?|products?|items?|channels?|cit(?:y|ies)|occasions?|brands?|customers?|hours?|days?|weekdays?";
export const RANKING_WORDS = new RegExp(
  `\\b(?:top|bottom)\\b|\\b(?:best|worst|highest|lowest|leading|weakest|strongest)\\b|\\bwhich\\s+(?:\\w+\\s+){0,2}?(?:${RANK_NOUN_RE})\\b|\\brank(?:ing|ed|s)?\\b|\\bthe (?:most|least)\\b`,
  "i",
);

/** The contract fields the code rules read (agent-engine.ts AgentContract). */
export interface QuestionTypeContract {
  items: string[];
  outputShape: string;
  causal: boolean;
}

export interface QuestionTypeSignals {
  question: string;
  /** The agent loop's set_contract (items, outputShape, causal); absent on a workflow turn. */
  contract?: QuestionTypeContract;
  /** The agent's finish `intent` argument. */
  finishIntent?: string;
}

export interface QuestionTypeClass {
  type: QuestionType;
  /** What decided it, for the trace row. */
  by: string;
}

/**
 * The code rules — first match wins: the contract's causal flag → why;
 * finish's intent board / pulse → board_edit / pulse; comparison words →
 * comparison; ranking words (the question only) → ranking; trend words →
 * trend; else lookup. The words are the question's and the contract items'.
 */
export function fallbackQuestionType(s: QuestionTypeSignals): QuestionTypeClass {
  const intent = (s.finishIntent ?? "").toLowerCase();
  const words = [s.question, ...(s.contract?.items ?? [])].join(" \n ");
  if (s.contract?.causal) return { type: "why", by: "contract causal" };
  if (intent === "board") return { type: "board_edit", by: "finish intent board" };
  if (intent === "pulse") return { type: "pulse", by: "finish intent pulse" };
  if (COMPARISON_WORDS.test(words) || isComparisonQuestion(words)) return { type: "comparison", by: "comparison words" };
  if (RANKING_WORDS.test(s.question)) return { type: "ranking", by: "ranking words" };
  if (TREND_WORDS.test(words)) return { type: "trend", by: "trend words" };
  return { type: "lookup", by: s.contract?.outputShape === "number" ? "a number" : "default" };
}

export interface ResolvedQuestionType extends QuestionTypeClass {
  /** "router": the model's type label; "fallback": the code rules (the router off, failed, timed out, or gave a routing label). */
  source: "router" | "fallback";
}

/**
 * The question's type: the router's FIRST whenever the model gave a type
 * label; otherwise the code rules. `routeLabel` is the label the MODEL gave
 * (graph.ts passes it only for by "llm"); `route`, a whole decision, is read
 * the same way.
 *
 * One refinement: the router's `lookup` is the generic default, and the 16-Sep
 * probe on flash-lite gave `lookup` to 4 of the 9 questions the code rules read
 * as ranking ("which store…", "top N"). When the router says lookup and the
 * code rules say ranking or trend, the rules' type holds the turn to the
 * stricter check. Every other router type wins outright.
 */
export function resolveQuestionType(s: QuestionTypeSignals & { routeLabel?: string; route?: RouteLike }): ResolvedQuestionType {
  const fromRouter = s.route ? routerQuestionType(s.route) : splitRouterLabel(s.routeLabel).type;
  if (fromRouter === "lookup") {
    const rules = fallbackQuestionType(s);
    if (rules.type === "ranking" || rules.type === "trend") {
      return { type: rules.type, by: `router lookup → refined to ${rules.type} by rules (${rules.by})`, source: "router" };
    }
  }
  if (fromRouter) return { type: fromRouter, by: `router label ${fromRouter}`, source: "router" };
  return { ...fallbackQuestionType(s), source: "fallback" };
}

// ── The graph's two decisions ────────────────────────────────────────────────

/**
 * The graph's causal key (gate, rca, deepDive): the planner's rca intent, the
 * phrase heuristic, or the router's type "why" — OR-ed, the heuristics stay.
 * ASK_RCA_EVENTS: a question about what a dated event did ("did launching X
 * on 5 August lift orders?") is one too — the router calls it a comparison,
 * and a before/after comparison is exactly what must not answer it.
 */
export function isCausalTurn(input: { question: string; route?: RouteLike; planIntent?: string }): boolean {
  return input.planIntent === "rca" || isCausalQuestion(input.question) || routerQuestionType(input.route) === "why" || (ASK_RCA_EVENTS && !!eventInQuestion(input.question));
}

/** The graph's comparison key (design review): the phrase heuristic, or the router's type "comparison". */
export function isComparisonTurn(input: { question: string; route?: RouteLike }): boolean {
  return isComparisonQuestion(input.question) || routerQuestionType(input.route) === "comparison";
}
