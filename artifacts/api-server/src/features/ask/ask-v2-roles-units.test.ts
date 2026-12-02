/**
 * Ask v2 roles, unit by unit (ASK_ROLES): the router's resolver contract
 * (router-roles.ts + router-prompt.ts), the spec editor (spec-edit.ts), the
 * knowledge-graph retrieval and the entity-graph adapter, the roles planner
 * prompt (planner-roles.ts), the answer conventions (answer-conventions.ts)
 * and the composer's tool loop with a mocked LLM (composer.ts).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn(), dryRunDerived: vi.fn() };
});
const flags = vi.hoisted(() => ({ roles: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_ROLES() {
      return flags.roles;
    },
    ASK_COMPOSER_MODEL: "flash-x",
    ASK_COMPOSER_MODEL_HARD: "pro-x",
    ASK_COMPOSER_MAX_TURNS: 6,
    ASK_COMPOSER_MAX_TOOL_CALLS: 10,
    ASK_COMPOSER_MAX_REJECTIONS: 2,
  };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { executeMetricCalls, dryRunDerived, type MetricCall, type MetricResult } from "./metric-tool.js";
import { routerSchema, routerSystemPrompt, routerUserTurn } from "./router-prompt.js";
import { classifyRoute } from "./router.js";
import { composerModelFor, parseRolesReading, readingBlock, rolesCandidates, rolesUserBlock, ROLES_ROUTER_SECTION } from "./router-roles.js";
import { applySpecEdit, isEmptyEdit, previousComposedCall } from "./spec-edit.js";
import { metricCandidates, neighbors, retrieveForQuestion, searchKnowledge, tokenize } from "./knowledge-graph.js";
import { describeEntity, resolveJoinPath } from "./entity-graph-adapter.js";
import { buildRolesPlannerPrompt, rolesPlannerStatic, rolesSemanticIndex } from "./planner-roles.js";
import { buildPlannerPrompt, DERIVED_RULE } from "./planner.js";
import { inventedThresholdFindings, ROLES_ANSWER_RULE } from "./answer-conventions.js";
import { firstMessage, runComposer, runComposerTool, SAFETY_NET_NOTE } from "./composer.js";
import type { DerivedCallSpec } from "./derived-query.js";

const mGen = vi.mocked(ai.models.generateContent);
const mExec = vi.mocked(executeMetricCalls);
const mDry = vi.mocked(dryRunDerived);

beforeEach(() => {
  vi.resetAllMocks();
  flags.roles = false;
});

// ── 1. The router carries the resolver ───────────────────────────────────────

describe("router: the resolver folded into the one call", () => {
  it("roles off → the prompt and the schema are the pre-roles ones", () => {
    expect(routerSystemPrompt(undefined, {})).not.toContain("READING AND FIT");
    expect(Object.keys((routerSchema({}) as { properties: object }).properties)).toEqual(["label", "why"]);
    expect(routerUserTurn("q")).toBe("QUESTION: q");
  });

  it("roles on → the section, the schema keys and the candidates block in the USER turn (the system prompt stays static)", () => {
    const sys = routerSystemPrompt(undefined, { roles: true });
    expect(sys).toContain(ROLES_ROUTER_SECTION.trim().slice(0, 40));
    const schema = routerSchema({ roles: true }) as { properties: Record<string, unknown>; required: string[] };
    expect(schema.required).toEqual(expect.arrayContaining(["fit", "window", "grain", "measure", "driver", "difficulty"]));
    const block = rolesUserBlock(rolesCandidates("repeat rate by first order category"));
    expect(block).toMatch(/^CANDIDATES/);
    expect(routerUserTurn("q", undefined, undefined, block)).toBe(`${block}\n\nQUESTION: q`);
  });

  it("classifyRoute returns the validated reading from the SAME call", async () => {
    mGen.mockResolvedValue({
      text: JSON.stringify({
        label: "ranking",
        why: "top products by repeat",
        fit: "near",
        candidates: ["customer_facts.repeat_rate", "made_up.metric"],
        differs: "per first-order category, not product",
        window: "all history",
        windowStated: false,
        grain: "first-order product",
        measure: "repeat customers ÷ customers whose first order had it",
        driver: "none",
        difficulty: "hard",
        edit: null,
      }),
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    } as never);
    const out = await classifyRoute("Which first-order product turns customers into repeat buyers?", undefined, { roles: true });
    expect(mGen).toHaveBeenCalledTimes(1);
    const req = mGen.mock.calls[0]![0] as { contents: { parts: { text: string }[] }[] };
    expect(req.contents[0]!.parts[0]!.text).toContain("CANDIDATES");
    expect(out.decision.label).toBe("ranking");
    expect(out.decision.roles).toMatchObject({ fit: "near", candidates: [{ table: "customer_facts", metric: "repeat_rate" }], difficulty: "hard", windowStated: false });
  });

  it("parse: exact with no real candidate is none; an invented candidate is dropped; edit needs a previous custom formula", () => {
    const base = { fit: "exact", candidates: ["nope.nothing"], window: "x", windowStated: true, grain: "g", measure: "m", driver: "change", difficulty: "standard" };
    expect(parseRolesReading(base)!.fit).toBe("none");
    expect(parseRolesReading({ ...base, candidates: ["customer_facts.repeat_rate"] })!.fit).toBe("exact");
    expect(parseRolesReading(base)!.driverMeasure).toBe("delta");
    expect(parseRolesReading({ ...base, fit: "maybe" })).toBeUndefined();
    const withEdit = { ...base, edit: { window: { lastNDays: 90 } } };
    expect(parseRolesReading(withEdit)!.edit).toBeUndefined();
    const prev: MetricCall[] = [{ table: "derived", derived: { name: "x", definition: "d", query: { steps: [{ name: "s", from: "sales_line" }] } } }];
    expect(parseRolesReading(withEdit, { previousCalls: prev })!.edit).toEqual({ window: { lastNDays: 90 } });
  });

  it("parse: conventions are kept (≤ 4) and printed in the reading block (J13 units, J20 base)", () => {
    const r = parseRolesReading({ fit: "none", candidates: [], window: "all history", windowStated: false, grain: "code", measure: "m", driver: "none", difficulty: "hard", conventions: ["discount on ALL of the code's orders", "0 repeat customers ranks worst", "", "net of tax", "x", "y"] })!;
    expect(r.conventions).toEqual(["discount on ALL of the code's orders", "0 repeat customers ranks worst", "net of tax", "x"]);
    expect(readingBlock(r)).toContain("conventions (state them; build to them): discount on ALL");
  });

  it("the model choice comes from config by difficulty (Flash default, Pro only when configured)", () => {
    expect(composerModelFor("standard")).toBe("flash-x");
    expect(composerModelFor("hard")).toBe("pro-x");
    expect(composerModelFor(undefined)).toBe("flash-x");
  });

  it("the reading block states a default window and both periods for a change driver", () => {
    const b = readingBlock({ fit: "exact", candidates: [], window: "the latest 30 days", windowStated: false, grain: "product", measure: "net sales", driver: "change", driverMeasure: "delta", difficulty: "standard" });
    expect(b).toContain("a DEFAULT; say so");
    expect(b).toContain("show BOTH periods' levels");
  });
});

// ── 2. Conversation edits ────────────────────────────────────────────────────

describe("spec-edit: minor follow-ups edit the composed spec, no re-compose", () => {
  const spec: DerivedCallSpec = {
    name: "first product repeat",
    definition: "repeat rate by first-order product",
    query: {
      steps: [
        { name: "lines", from: "sales_line", dateRange: { lastNDays: 30 }, where: [{ column: "store_id", op: "eq", value: "web" }] },
        { name: "orders", from: "order_facts" },
        { name: "out", from: "lines", groupBy: ["sku_id"] },
      ],
    },
  };

  it("a window replaces every dated real step; 'all' removes them", () => {
    const r = applySpecEdit(spec, { window: { lastNDays: 90 } });
    if ("error" in r) throw new Error(r.error);
    expect(r.spec.query.steps[0]!.dateRange).toEqual({ lastNDays: 90 });
    expect(r.spec.query.steps[1]!.dateRange).toBeUndefined();
    expect(r.spec.definition).toBe("repeat rate by first-order product (edited: window: last 90 days)");
    const all = applySpecEdit(spec, { window: "all" });
    if ("error" in all) throw new Error(all.error);
    expect(all.spec.query.steps.every((s) => !s.dateRange)).toBe(true);
    expect(spec.query.steps[0]!.dateRange).toEqual({ lastNDays: 30 }); // pure
  });

  it("a window on an undated formula goes on its base step", () => {
    const undated: DerivedCallSpec = { ...spec, query: { steps: [{ name: "a", from: "customer_facts" }, { name: "b", from: "a" }] } };
    const r = applySpecEdit(undated, { window: { calendarMonths: 1 } });
    if ("error" in r) throw new Error(r.error);
    expect(r.spec.query.steps[0]!.dateRange).toEqual({ calendarMonths: 1 });
  });

  it("filters are added to the real step that carries the column, removed everywhere; limit sets the output", () => {
    const r = applySpecEdit(spec, { addFilters: [{ column: "customer_id", op: "is_not_null" }], removeFilters: ["store_id"], limit: 20, summary: "identified only, top 20" });
    if ("error" in r) throw new Error(r.error);
    expect(r.spec.query.steps[0]!.where).toEqual([{ column: "customer_id", op: "is_not_null" }]);
    expect(r.spec.query.steps[2]!.limit).toBe(20);
    expect(r.note).toBe("identified only, top 20");
  });

  it("an edit it cannot apply in place is an error (the caller re-composes)", () => {
    expect(applySpecEdit(spec, { removeFilters: ["utm_source"] })).toMatchObject({ error: expect.stringMatching(/no condition on utm_source/) });
    expect(applySpecEdit(spec, { addFilters: [{ column: "no_such_col", op: "eq", value: 1 }] })).toMatchObject({ error: expect.any(String) });
    expect(isEmptyEdit({})).toBe(true);
  });

  it("previousComposedCall: exactly one custom formula, or none", () => {
    const d: MetricCall = { table: "derived", derived: spec };
    expect(previousComposedCall([{ table: "v4_trading_day", metric: "net_sales" }, d])).toBe(d);
    expect(previousComposedCall([d, d])).toBeNull();
    expect(previousComposedCall(undefined)).toBeNull();
  });
});

// ── 3. Retrieval: the knowledge graph and the entity graph ──────────────────

describe("knowledge graph: query, not load", () => {
  it("tokenises with stemming and drops stop words", () => {
    expect(tokenize("Which categories lose customers?")).toEqual(["category", "lose", "customer"]);
  });

  it("ranks the registered metric a question names first among metrics", () => {
    const top = metricCandidates("repeat rate of customers by first order category", 5).map((m) => `${m.table}.${m.metric}`);
    expect(top.some((m) => m.startsWith("customer_facts.repeat_rate"))).toBe(true);
    const basket = metricCandidates("which category is most often bought together with another in the same order", 5).map((m) => m.metric);
    expect(basket).toContain("category_co_occurrence");
  });

  it("retrieves columns with their keys, and system-resolved join paths between the tables it touches", () => {
    const r = retrieveForQuestion("repeat rate by the product in the customer's first order");
    expect(r.metrics.length).toBeGreaterThan(0);
    expect(r.tables).toContain("customer_facts");
    expect(r.columns.some((c) => c.startsWith("customer_facts."))).toBe(true);
  });

  it("nodes are connected: a metric reads its columns, a table has its metrics", () => {
    const hit = searchKnowledge("repeat rate lifetime", { kinds: ["metric"], limit: 1 })[0]!;
    expect(neighbors(hit.node.id, ["column"]).length).toBeGreaterThan(0);
    expect(neighbors(hit.node.id, ["table"]).length).toBe(1);
  });

  it("entity graph (adapter): keys are never hidden, and join paths are many-to-one first, fan-out flagged", () => {
    const d = describeEntity("customer_facts")!;
    expect(d.primaryKey).toEqual(["customer_id"]);
    expect(d.columns.find((c) => c.name === "customer_id")?.key).toBe("primary");
    expect(d.columns.find((c) => c.name === "first_order_id")?.key).toBe("foreign");
    const p = resolveJoinPath("sales_line", "customer_facts")!;
    expect(p.fanOut).toBe(false);
    expect(p.steps[0]!.cardinality).toBe("many_to_one");
    const toCol = resolveJoinPath("sales_line", "is_first_order")!;
    expect(toCol.to).toBe("order_facts");
    const fan = resolveJoinPath("customer_facts", "sales_line")!;
    expect(fan.fanOut).toBe(true);
    expect(resolveJoinPath("sales_line", "no_such_table_or_column")).toBeNull();
  });
});

// ── 4. The roles planner prompt ──────────────────────────────────────────────

describe("planner-roles: the planner's shorter prompt", () => {
  it("drops the custom-formula grammar and the retail RELATED-TABLE paragraph, keeps the rules, adds needsComposer", () => {
    const legacy = buildPlannerPrompt("none", "STORES");
    const roles = rolesPlannerStatic("none", "STORES");
    expect(legacy).toContain(DERIVED_RULE.slice(0, 60));
    expect(roles).not.toContain(DERIVED_RULE.slice(0, 60));
    expect(roles).not.toContain("- RELATED-TABLE COLUMNS:");
    expect(roles).not.toContain("- ATTACHED TABLES (only when");
    expect(roles).toContain("- ROLES: you plan with REGISTERED metrics");
    expect(roles).toContain('"needsComposer"');
    expect(roles).toContain("- TOP-K FEEDING A FURTHER AGGREGATE");
    expect(roles.length).toBeLessThan(legacy.length);
  });

  it("the index prints every column with keys marked, and the per-question block is the tail", () => {
    expect(rolesSemanticIndex()).toMatch(/customer_facts \[dimension; real table customer_facts\] grain: .*key customer_id/);
    expect(rolesSemanticIndex()).toContain("customer_id*");
    const p = buildRolesPlannerPrompt("none", "STORES", "ROLES-BLOCK-X", "MEMORY-Y", "RETRY-Z");
    expect(p.indexOf("ROLES-BLOCK-X")).toBeGreaterThan(p.indexOf('ALSO RETURN "contract"'));
    expect(p.indexOf("MEMORY-Y")).toBeGreaterThan(p.indexOf("ROLES-BLOCK-X"));
    expect(p.endsWith("RETRY-Z\n")).toBe(true);
    // The static part is shared by every question (prefix caching).
    expect(buildRolesPlannerPrompt("none", "STORES", "A").startsWith(rolesPlannerStatic("none", "STORES"))).toBe(true);
  });
});

// ── 5. Answer conventions ────────────────────────────────────────────────────

describe("answer conventions (rule 20) and the invented-threshold check", () => {
  it("rule 20 names the as-of anchor, calendar days, default windows, rate bases, thresholds and both driver senses", () => {
    for (const w of ["AS OF", "CALENDAR days", "DEFAULT WINDOW", "RATES CARRY THEIR BASE", "NO INVENTED THRESHOLDS", "Δ value", "BOTH periods"]) expect(ROLES_ANSWER_RULE).toContain(w);
  });

  it("flags a minimum base nobody set (J18 r2), allows the question's own and the executor's", () => {
    expect(inventedThresholdFindings("Lowest Repeat Rate (Base >= 50): Keychain 2.6%", "Which categories lose customers after the first order?", [])).toHaveLength(1);
    expect(inventedThresholdFindings("Among products with at least 30 customers, Marine Life leads", "repeat rate by first product, minimum 30 customers", [])).toEqual([]);
    expect(inventedThresholdFindings("only categories with 100+ units", "q", [{ derived: { having: [{ value: 100 }] } }])).toEqual([]);
    expect(inventedThresholdFindings("at least 50% of sales came from DIY kits", "q", [])).toEqual([]);
    expect(inventedThresholdFindings("customers who ordered at least 3 times", "q", [])).toEqual([]);
  });
});

// ── 6. The composer's tool loop (mocked LLM) ────────────────────────────────

const fc = (name: string, args: Record<string, unknown>) => ({ name, args });
const turn = (...calls: { name: string; args: Record<string, unknown> }[]) =>
  ({
    candidates: [{ content: { role: "model", parts: calls.map((c) => ({ functionCall: c })) } }],
    functionCalls: calls,
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
  }) as never;

const STEPS = [
  { name: "lines", from: "sales_line", joins: [{ to: "order_facts", on: ["txn_id"], select: ["is_first_order"] }], where: [{ column: "is_first_order", op: "eq", value: 1 }] },
  { name: "out", from: "lines", groupBy: ["sku_id"], measures: [{ name: "customers", agg: "COUNT_DISTINCT", column: "customer_id" }] },
];
const okRows: MetricResult = {
  call: { table: "derived", derived: { name: "first product repeat", definition: "d", query: { steps: STEPS as never } } },
  status: "ok",
  label: "[CUSTOM FORMULA — not a verified metric] first product repeat: d",
  series: [{ product_title: "Marine Life", customers: 956 }, { product_title: "Super Hero", customers: 1333 }],
};

describe("composer: the retrieval safety net on a fit of none (no extra LLM call)", () => {
  const Q = "Which discount code costs us the most in discount per repeat customer it creates?";
  const base = { fit: "none", candidates: [], window: "all history", windowStated: false, grain: "discount code", measure: "discount ÷ repeat customers", driver: "none", difficulty: "hard" } as const;
  /** The metric lines of the RETRIEVED block (the lines under "Registered metrics nearest the question"). */
  const listed = (msg: string) => {
    const lines = msg.split("\n");
    const at = lines.findIndex((l) => l.startsWith("Registered metrics nearest the question"));
    let n = 0;
    for (let i = at + 1; at >= 0 && i < lines.length && lines[i]!.startsWith("  - "); i++) n++;
    return n;
  };

  it("fit none: the first message carries the wide list (30 metrics) and the reuse-first note", () => {
    const msg = firstMessage({ question: Q, reading: { ...base, functions: ["marketing"] } as never });
    expect(msg).toContain(SAFETY_NET_NOTE);
    expect(listed(msg)).toBe(30);
  });

  it("fit near: the ordinary hinted retrieval, no safety-net note", () => {
    const msg = firstMessage({ question: Q, reading: { ...base, fit: "near", functions: ["marketing"] } as never });
    expect(msg).not.toContain("SAFETY NET");
    expect(listed(msg)).toBe(18); // the near/none depth, narrowed to the function
  });

  it("the composer's first model call gets it, and no other model call is made for it", async () => {
    mGen.mockResolvedValueOnce(turn()).mockResolvedValueOnce(turn());
    await runComposer({ question: Q, reading: base as never, model: "flash-x", emit: () => undefined });
    const first = (mGen.mock.calls[0]![0] as { contents: { parts: { text?: string }[] }[] }).contents[0]!.parts[0]!.text!;
    expect(first).toContain(SAFETY_NET_NOTE);
    expect(mGen).toHaveBeenCalledTimes(2); // the composer's own turns (a text-only reply, then the nudge) — nothing extra
  });
});

describe("composer: on-demand tools, dry run, its own cap, finish", () => {
  it("looks up, dry-runs, runs, finishes — the cited result is the evidence", async () => {
    mDry.mockResolvedValue({ ok: true, columns: [{ name: "customers", definition: "distinct customers" }], totalRows: 70 });
    mExec.mockResolvedValue([okRows]);
    mGen
      .mockResolvedValueOnce(turn(fc("describe_entity", { table: "customer_facts" }), fc("resolve_join_path", { from: "sales_line", to: "order_facts" })))
      .mockResolvedValueOnce(turn(fc("run_custom_query", { name: "first product repeat", definition: "d", steps: STEPS, dryRun: true })))
      .mockResolvedValueOnce(turn(fc("run_custom_query", { name: "first product repeat", definition: "d", steps: STEPS })))
      .mockResolvedValueOnce(turn(fc("finish", { evidence: ["c0"], mode: "modify", basedOn: "customer_facts.repeat_rate", definition: "repeat rate by first-order product", contract: ["repeat rate by first product"] })));
    const out = await runComposer({ question: "Which first-order product…?", model: "flash-x", emit: () => undefined });
    expect(out.status).toBe("composed");
    expect(out.mode).toBe("modify");
    expect(out.basedOn).toBe("customer_facts.repeat_rate");
    expect(out.results).toEqual([okRows]);
    expect(out.contract).toEqual(["repeat rate by first product"]);
    expect(mDry).toHaveBeenCalledTimes(1);
    expect(mExec).toHaveBeenCalledTimes(1);
    expect(out.trace.map((t) => t.tool)).toEqual(["describe_entity", "resolve_join_path", "run_custom_query", "run_custom_query", "finish"]);
    expect(out.usage.map((u) => u.node)).toEqual(["composer", "composer", "composer", "composer"]);
    // Every tool reply went back to the model as one user turn (function responses).
    const third = (mGen.mock.calls[2]![0] as { contents: { role: string; parts: { functionResponse?: { name: string; response: Record<string, unknown> } }[] }[] }).contents;
    const reply = third[third.length - 1]!.parts[0]!.functionResponse!;
    expect(reply.name).toBe("run_custom_query");
    expect(reply.response).toMatchObject({ dryRun: true, valid: true, rows: 70 });
  });

  it("its own rejection cap: the third run_custom_query after two rejections is refused without a call", async () => {
    const st = { results: [] as MetricResult[], rejections: 0, toolCalls: 0 };
    mDry.mockResolvedValue({ ok: false, error: "unknown column", errorKind: "plan" });
    const args = { name: "x", definition: "d", steps: STEPS, dryRun: true };
    await runComposerTool("run_custom_query", args, st);
    await runComposerTool("run_custom_query", args, st);
    const third = await runComposerTool("run_custom_query", args, st);
    expect(st.rejections).toBe(2);
    expect(third.ok).toBe(false);
    expect(String(third.response["error"])).toMatch(/already rejected/);
    expect(mDry).toHaveBeenCalledTimes(2);
  });

  it("reuse: run_metric lands as evidence c0", async () => {
    const st = { results: [] as MetricResult[], rejections: 0, toolCalls: 0 };
    const r: MetricResult = { call: { table: "order_lines", metric: "category_co_occurrence" }, status: "ok", label: "co-occurrence", series: [{ category: "DIY kit", value: 10 }] };
    mExec.mockResolvedValue([r]);
    const out = await runComposerTool("run_metric", { table: "order_lines", metric: "category_co_occurrence", filters: [{ column: "category", op: "eq", value: "Socks" }] }, st);
    expect(out).toMatchObject({ ok: true, evidence: "c0" });
    expect(st.results).toEqual([r]);
  });

  it("no tool call twice → failed (the planner takes the turn)", async () => {
    mGen.mockResolvedValue({ candidates: [{ content: { role: "model", parts: [{ text: "hmm" }] } }], functionCalls: [], usageMetadata: {} } as never);
    const out = await runComposer({ question: "q", model: "flash-x", emit: () => undefined });
    expect(out.status).toBe("failed");
    expect(out.stop).toBe("no-tool-call");
    expect(mGen).toHaveBeenCalledTimes(2);
  });

  it("a valid dry run the budget cut short is executed, not lost (J3 smoke)", async () => {
    mDry.mockResolvedValue({ ok: true, columns: [], totalRows: 70 });
    mExec.mockResolvedValue([okRows]);
    mGen
      .mockResolvedValueOnce(turn(fc("run_custom_query", { name: "first product repeat", definition: "d", steps: STEPS, dryRun: true })))
      .mockResolvedValue(turn(fc("describe_entity", { table: "sales_line" })));
    const out = await runComposer({ question: "q", model: "flash-x", emit: () => undefined });
    expect(out.stop).toBe("budget");
    expect(out.status).toBe("composed");
    expect(out.results).toEqual([okRows]);
    expect(out.trace.at(-1)?.args).toMatch(/salvaged the last valid dry run/);
  });

  it("the budget ends the loop with whatever ran", async () => {
    mGen.mockResolvedValue(turn(fc("describe_entity", { table: "sales_line" })));
    const out = await runComposer({ question: "q", model: "flash-x", emit: () => undefined });
    expect(out.stop).toBe("budget");
    expect(out.turns).toBe(6);
  });
});
