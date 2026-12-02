/**
 * The ONE question-type taxonomy (question-type.ts): how a router label splits
 * into a question type or a routing intent, the code rules (the fallback) for
 * every type, the router-first resolution, and the graph's causal / comparison
 * keys. Pure — no IO, no LLM.
 */
import { describe, it, expect } from "vitest";
import {
  QUESTION_TYPES,
  ROUTING_INTENTS,
  fallbackQuestionType,
  isCausalTurn,
  isComparisonTurn,
  resolveQuestionType,
  routerIntent,
  routerQuestionType,
  splitRouterLabel,
  type QuestionTypeContract,
} from "./question-type.js";
import { ROUTER_LABELS, routerLabels } from "./router-prompt.js";

const c = (items: string[], causal = false, outputShape = "number"): QuestionTypeContract => ({ items, outputShape, causal });

describe("the taxonomy and the router's labels", () => {
  it("seven question types; three routing-only intents; the router offers every type, then needs_new_data and edit_previous", () => {
    expect([...QUESTION_TYPES]).toEqual(["lookup", "comparison", "why", "ranking", "trend", "board_edit", "pulse"]);
    expect([...ROUTING_INTENTS]).toEqual(["needs_new_data", "edit_previous", "pushback"]);
    expect([...ROUTER_LABELS]).toEqual([...QUESTION_TYPES, "needs_new_data", "edit_previous"]);
    expect(routerLabels({ pushback: true })).toEqual([...ROUTER_LABELS, "pushback"]);
  });

  it("a label is either a type or a routing intent, never both; unknown is neither", () => {
    for (const t of QUESTION_TYPES) expect(splitRouterLabel(t)).toEqual({ type: t });
    for (const r of ROUTING_INTENTS) expect(splitRouterLabel(r)).toEqual({ route: r });
    expect(splitRouterLabel("unknown")).toEqual({});
    expect(splitRouterLabel(undefined)).toEqual({});
  });

  it("only a label the MODEL gave counts (by llm); a turn not consulted (by off) carries neither", () => {
    expect(routerQuestionType({ label: "ranking", by: "llm" })).toBe("ranking");
    expect(routerQuestionType({ label: "edit_previous", by: "llm" })).toBeUndefined();
    expect(routerQuestionType({ label: "lookup", by: "off" })).toBeUndefined();
    expect(routerQuestionType(undefined)).toBeUndefined();
    expect(routerIntent({ label: "pushback", by: "llm" })).toBe("pushback");
    expect(routerIntent({ label: "why", by: "llm" })).toBeUndefined();
    expect(routerIntent({ label: "needs_new_data", by: "off" })).toBeUndefined();
  });
});

describe("the fallback — the code rules, first match wins", () => {
  it("why: the contract's causal flag (before every word rule)", () => {
    expect(fallbackQuestionType({ question: "Why did sales drop vs last week?", contract: c(["net sales"], true) })).toEqual({ type: "why", by: "contract causal" });
  });
  it("board_edit / pulse: finish's intent", () => {
    expect(fallbackQuestionType({ question: "put this on my board", contract: c(["net sales"]), finishIntent: "board" })).toEqual({ type: "board_edit", by: "finish intent board" });
    expect(fallbackQuestionType({ question: "send this every morning", contract: c(["net sales"]), finishIntent: "pulse" })).toEqual({ type: "pulse", by: "finish intent pulse" });
  });
  it("comparison: vs, against a target, the week before — in the question or the contract items", () => {
    expect(fallbackQuestionType({ question: "Net sales this week vs last week" }).type).toBe("comparison");
    expect(fallbackQuestionType({ question: "How is Whitefield tracking against target?" }).type).toBe("comparison");
    expect(fallbackQuestionType({ question: "net sales last 7 days", contract: c(["net sales last 7 days", "net sales the week before"]) })).toEqual({ type: "comparison", by: "comparison words" });
  });
  it("ranking: top N, which store, the most — from the question's words only", () => {
    expect(fallbackQuestionType({ question: "Which store sold the most last week?" })).toEqual({ type: "ranking", by: "ranking words" });
    expect(fallbackQuestionType({ question: "Top 5 SKUs by units" }).type).toBe("ranking");
    expect(fallbackQuestionType({ question: "net sales", contract: c(["the top 5 stores"]) }).type).toBe("lookup");
  });
  it("trend: trended, day by day, over the last N weeks as a series", () => {
    expect(fallbackQuestionType({ question: "How has net sales trended over the last 14 days?" })).toEqual({ type: "trend", by: "trend words" });
    expect(fallbackQuestionType({ question: "Bills day by day this month" }).type).toBe("trend");
  });
  it("lookup: everything else (a number, or the default)", () => {
    expect(fallbackQuestionType({ question: "Net sales yesterday", contract: c(["net sales yesterday"]) })).toEqual({ type: "lookup", by: "a number" });
    expect(fallbackQuestionType({ question: "Net sales yesterday", contract: c(["net sales"], false, "table") })).toEqual({ type: "lookup", by: "default" });
    expect(fallbackQuestionType({ question: "What is the July target for Koramangala?" }).type).toBe("lookup");
  });
});

describe("resolveQuestionType — the router's type first, the code rules as fallback", () => {
  it("the router's type wins over the wording and the contract, for every type", () => {
    for (const t of QUESTION_TYPES) {
      expect(resolveQuestionType({ question: "Why did net sales drop vs last week?", contract: c(["net sales"], true), finishIntent: "board", routeLabel: t })).toEqual({ type: t, by: `router label ${t}`, source: "router" });
    }
    expect(resolveQuestionType({ question: "Net sales vs last week", route: { label: "lookup", by: "llm" } })).toMatchObject({ type: "lookup", source: "router" });
  });
  it("the one refinement: a router 'lookup' the code rules read as ranking or trend takes the rules' type (the trace says so)", () => {
    expect(resolveQuestionType({ question: "Which store sold the most last week?", routeLabel: "lookup" })).toEqual({
      type: "ranking",
      by: "router lookup → refined to ranking by rules (ranking words)",
      source: "router",
    });
    expect(resolveQuestionType({ question: "Top 5 SKUs by units", route: { label: "lookup", by: "llm" } })).toMatchObject({ type: "ranking", by: expect.stringMatching(/^router lookup → refined to ranking by rules/) });
    expect(resolveQuestionType({ question: "How has net sales trended over the last 14 days?", routeLabel: "lookup" })).toMatchObject({
      type: "trend",
      by: "router lookup → refined to trend by rules (trend words)",
    });
    // The rules saying anything else leaves the router's lookup alone.
    expect(resolveQuestionType({ question: "Net sales this week vs last week", routeLabel: "lookup" })).toEqual({ type: "lookup", by: "router label lookup", source: "router" });
    expect(resolveQuestionType({ question: "Why did the top store drop?", contract: c(["net sales"], true), routeLabel: "lookup" })).toMatchObject({ type: "lookup" });
    expect(resolveQuestionType({ question: "Net sales yesterday", routeLabel: "lookup" })).toMatchObject({ type: "lookup", by: "router label lookup" });
    // Every other router type still wins outright over ranking / trend wording.
    expect(resolveQuestionType({ question: "Which store sold the most last week?", routeLabel: "comparison" })).toMatchObject({ type: "comparison", by: "router label comparison" });
    expect(resolveQuestionType({ question: "Top 5 stores trend over 8 weeks", routeLabel: "pulse" })).toMatchObject({ type: "pulse" });
    expect(resolveQuestionType({ question: "Which store sold the most last week?", routeLabel: "trend" })).toMatchObject({ type: "trend", by: "router label trend" });
  });

  it("the code rules decide when the router is off, failed, not consulted, or gave a routing label", () => {
    const q = { question: "Net sales this week vs last week" };
    expect(resolveQuestionType(q)).toEqual({ type: "comparison", by: "comparison words", source: "fallback" });
    expect(resolveQuestionType({ ...q, routeLabel: "unknown" })).toMatchObject({ type: "comparison", source: "fallback" });
    for (const r of ROUTING_INTENTS) expect(resolveQuestionType({ ...q, routeLabel: r })).toMatchObject({ type: "comparison", source: "fallback" });
    expect(resolveQuestionType({ ...q, route: { label: "ranking", by: "off" } })).toMatchObject({ type: "comparison", source: "fallback" });
  });
});

describe("the graph's two keys", () => {
  it("causal: the planner's rca intent, the phrase heuristic, or the router's type why — OR-ed", () => {
    expect(isCausalTurn({ question: "Tell me about Whitefield's sales this week" })).toBe(false);
    expect(isCausalTurn({ question: "Tell me about Whitefield's sales this week", route: { label: "why", by: "llm" } })).toBe(true);
    expect(isCausalTurn({ question: "Tell me about Whitefield's sales this week", planIntent: "rca" })).toBe(true);
    expect(isCausalTurn({ question: "Why did Whitefield drop last week?", route: { label: "lookup", by: "llm" } })).toBe(true); // the heuristic stays
    expect(isCausalTurn({ question: "Tell me about Whitefield's sales this week", route: { label: "why", by: "off" } })).toBe(false);
  });
  it("comparison: the phrase heuristic, or the router's type comparison", () => {
    expect(isComparisonTurn({ question: "Koramangala and Indiranagar last weekend" })).toBe(false);
    expect(isComparisonTurn({ question: "Koramangala and Indiranagar last weekend", route: { label: "comparison", by: "llm" } })).toBe(true);
    expect(isComparisonTurn({ question: "Koramangala and Indiranagar last weekend", route: { label: "ranking", by: "llm" } })).toBe(false);
  });
});
