/**
 * Ask determinism (7-Oct-2026, ask-determinism.ts) — offline, every model call
 * mocked: the router's sampling config, the engine rule (J17-shaped questions
 * are the planner's whatever `driver` says), one model per composer loop (and
 * the transport-level pin), the reject cap never substituting a different
 * measure, a router timeout's stable route, and the recorded input hashes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({
  ai: { models: { generateContent: vi.fn() } },
  ThinkingLevel: { LOW: "LOW" },
}));
vi.mock("./metric-tool.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./metric-tool.js")>();
  return { ...real, executeMetricCalls: vi.fn(), dryRunDerived: vi.fn() };
});
vi.mock("./date-context.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./date-context.js")>();
  return { ...real, askDatesLine: vi.fn(async () => "DATES: test day.") };
});
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return { ...real, ASK_ROUTER_TIMEOUT_MS: 40, ASK_COMPOSER_MAX_TURNS: 6, ASK_COMPOSER_MAX_TOOL_CALLS: 10, ASK_COMPOSER_MAX_REJECTIONS: 2 };
});

import { ai } from "@workspace/integrations-gemini-ai";
import { sendWithPolicy } from "@workspace/integrations-gemini-ai/policy";
import { executeMetricCalls, dryRunDerived, type MetricResult } from "./metric-tool.js";
import { classifyRoute, type RouteDecision } from "./router.js";
import { runComposer, runComposerTool } from "./composer.js";
import { planQuestion } from "./planner.js";
import { agentTurn } from "./agent-engine.js";
import type { RolesReading } from "./router-roles.js";
import { ledgerContextSizes } from "./llm-usage-ledger.js";
import { planCacheKey } from "./plan-cache.js";
import {
  composeFirstDeterministic,
  DEFAULT_ROUTER_SEED,
  askSeed,
  deterministicGen,
  flagSetDigest,
  pinnedModel,
  plannerShape,
  runPinned,
  sha256,
} from "./ask-determinism.js";

const mGen = vi.mocked(ai.models.generateContent);
const mExec = vi.mocked(executeMetricCalls);
const mDry = vi.mocked(dryRunDerived);

beforeEach(() => {
  vi.resetAllMocks();
  delete process.env.ASK_DETERMINISM;
  delete process.env.ASK_RECORD_PROMPTS;
  delete process.env.ASK_ROUTER_SEED;
  delete process.env.ASK_SEED;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const routerReply = (over: Record<string, unknown> = {}) =>
  ({
    text: JSON.stringify({ label: "ranking", why: "w", fit: "near", candidates: [], window: "all history", windowStated: false, grain: "product", measure: "units", driver: "none", difficulty: "standard", edit: null, ...over }),
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  }) as never;

const reading = (over: Partial<RolesReading> = {}): RolesReading => ({
  fit: "near",
  candidates: [],
  window: "September",
  windowStated: true,
  grain: "customer type and product",
  measure: "net sales",
  driver: "level",
  difficulty: "hard",
  ...over,
});
const route = (label: string, r: RolesReading): RouteDecision => ({ label: label as RouteDecision["label"], reason: "r", by: "llm", roles: r });

// ── 1. The router call's config ──────────────────────────────────────────────

describe("router determinism: temperature 0 and a fixed seed", () => {
  it("every router call is sent with temperature 0 and the fixed seed", async () => {
    mGen.mockResolvedValue(routerReply());
    await classifyRoute("Which products sold most units?", undefined, { roles: true });
    const config = (mGen.mock.calls[0]![0] as unknown as { config: Record<string, unknown> }).config;
    expect(config["temperature"]).toBe(0);
    expect(config["seed"]).toBe(DEFAULT_ROUTER_SEED);
    expect(Number.isInteger(config["seed"])).toBe(true);
  });

  it("ASK_ROUTER_SEED overrides the seed; ASK_DETERMINISM=off sends neither (the old call)", async () => {
    mGen.mockResolvedValue(routerReply());
    vi.stubEnv("ASK_ROUTER_SEED", "42");
    await classifyRoute("q", undefined, { roles: false });
    expect((mGen.mock.calls[0]![0] as unknown as { config: Record<string, unknown> }).config["seed"]).toBe(42);
    vi.stubEnv("ASK_DETERMINISM", "off");
    await classifyRoute("q", undefined, { roles: false });
    const off = (mGen.mock.calls[1]![0] as unknown as { config: Record<string, unknown> }).config;
    expect(off).not.toHaveProperty("temperature");
    expect(off).not.toHaveProperty("seed");
  });

  it("planner / composer / agent settings: temperature 0 and a pinned thinking level, includeThoughts kept", () => {
    const g = deterministicGen({ maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true } });
    expect(g).toMatchObject({ maxOutputTokens: 8192, temperature: 0, thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } });
    vi.stubEnv("ASK_DETERMINISM", "off");
    expect(deterministicGen({ thinkingConfig: { includeThoughts: true } })).toEqual({ thinkingConfig: { includeThoughts: true } });
  });
});

// ── 1b. The fixed seed on the planner, composer and agent calls ─────────────

describe("planner / composer / agent calls carry the fixed seed (step 2: s4 varied at temperature 0 without one)", () => {
  const cfgOf = (i: number) => (mGen.mock.calls[i]![0] as unknown as { config: Record<string, unknown> }).config;
  const fcTurn = (name: string, args: Record<string, unknown>) =>
    ({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }], functionCalls: [{ name, args }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }) as never;

  it("the planner call: temperature 0 and the seed", async () => {
    mGen.mockResolvedValue({ text: JSON.stringify({ intent: "question", metrics: [], metricCalls: [], tables: [] }), usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } } as never);
    await planQuestion("What were net sales yesterday?", [], "none", "Koramangala");
    expect(cfgOf(0)).toMatchObject({ temperature: 0, seed: DEFAULT_ROUTER_SEED });
  });

  it("every composer turn: temperature 0 and the seed", async () => {
    mGen.mockResolvedValueOnce(fcTurn("describe_entity", { table: "sales_line" })).mockResolvedValue(fcTurn("finish", { evidence: [], mode: "create", definition: "d" }));
    await runComposer({ question: "units by sku", model: "flash-x", datesLine: "DATES: d", emit: () => undefined });
    expect(mGen.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < mGen.mock.calls.length; i++) expect(cfgOf(i)).toMatchObject({ temperature: 0, seed: DEFAULT_ROUTER_SEED });
  });

  it("the agent turn: temperature 0 and the seed", async () => {
    mGen.mockResolvedValue(fcTurn("set_contract", {}));
    await agentTurn({ question: "q", options: {}, storeList: "s", contents: undefined, turns: 0, toolCalls: 0, nudged: false, ledger: [], investigation: null, contract: undefined, emit: () => undefined } as never);
    expect(cfgOf(0)).toMatchObject({ temperature: 0, seed: DEFAULT_ROUTER_SEED });
  });

  it("ASK_SEED sets the shared seed (the router follows it unless ASK_ROUTER_SEED is set); ASK_DETERMINISM=off sends none", async () => {
    vi.stubEnv("ASK_SEED", "7");
    expect(askSeed()).toBe(7);
    expect(deterministicGen({}).seed).toBe(7);
    mGen.mockResolvedValue(routerReply());
    await classifyRoute("q", undefined, { roles: false });
    expect(cfgOf(0)["seed"]).toBe(7);
    vi.stubEnv("ASK_DETERMINISM", "off");
    expect(deterministicGen({})).not.toHaveProperty("seed");
  });
});

// ── 2. The engine rule ───────────────────────────────────────────────────────

describe("engine choice: comparison / why-shaped questions are the planner's whatever driver says", () => {
  const J17 = "Our September sales grew; how much came from new customers versus returning ones, and which products drove the returning part?";

  it("J17 takes the planner on every driver and fit the router has read", () => {
    for (const driver of ["change", "level", "none"] as const) {
      for (const fit of ["exact", "near", "none"] as const) {
        const r = reading({ driver, fit });
        const shape = plannerShape({ question: J17, route: route("why", r) });
        expect(shape.planner, `${driver}/${fit}`).toBe(true);
        expect(composeFirstDeterministic(r, shape), `${driver}/${fit}`).toBe(false);
      }
    }
  });

  it("a two-period comparison label is the planner's even on fit none", () => {
    const r = reading({ fit: "none", driver: "level", window: "September vs August" });
    const shape = plannerShape({ question: "How did September sales compare with August?", route: route("comparison", r) });
    expect(shape).toMatchObject({ planner: true, by: "router type comparison" });
    expect(composeFirstDeterministic(r, shape)).toBe(false);
  });

  it("a change driver alone makes it planner-shaped; level / none never remove that", () => {
    expect(plannerShape({ question: "q", route: route("lookup", reading({ driver: "change" })) }).planner).toBe(true);
    expect(plannerShape({ question: "q", route: route("lookup", reading({ driver: "level", driverMeasure: "growth" })) }).planner).toBe(true);
  });

  it("the composer goes first only on fit none for a question that is neither", () => {
    const Q = "Which first-order product turns customers into repeat buyers most often?";
    const none = reading({ fit: "none", driver: "none" });
    expect(composeFirstDeterministic(none, plannerShape({ question: Q, route: route("ranking", none) }))).toBe(true);
    const near = reading({ fit: "near", driver: "none" });
    expect(composeFirstDeterministic(near, plannerShape({ question: Q, route: route("ranking", near) }))).toBe(false);
  });
});

// ── 3. One model per composer loop ───────────────────────────────────────────

const fc = (name: string, args: Record<string, unknown>) => ({ name, args });
const turn = (...calls: { name: string; args: Record<string, unknown> }[]) =>
  ({
    candidates: [{ content: { role: "model", parts: calls.map((c) => ({ functionCall: c })) } }],
    functionCalls: calls,
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
  }) as never;
const STEPS = [{ name: "out", from: "sales_line", groupBy: ["sku_id"], measures: [{ name: "units", agg: "SUM", column: "quantity" }] }];
const okRows: MetricResult = {
  call: { table: "derived", derived: { name: "units by sku", definition: "d", query: { steps: STEPS as never } } },
  status: "ok",
  label: "[CUSTOM FORMULA — not a verified metric] units by sku: d",
  series: [{ sku_id: "a", units: 3 }],
};
const retired = () => Object.assign(new Error("404 NOT_FOUND: models/gemini-3.6-flash is no longer available to new users"), { status: 404 });

describe("one model per composer loop", () => {
  it("every turn of one composition is sent to the same model, inside the pin", async () => {
    const seen: { model: string; pinned: string | undefined }[] = [];
    mExec.mockResolvedValue([okRows]);
    const replies = [turn(fc("describe_entity", { table: "sales_line" })), turn(fc("run_custom_query", { name: "units by sku", definition: "d", steps: STEPS })), turn(fc("finish", { evidence: ["c0"], mode: "create", definition: "units by sku" }))];
    mGen.mockImplementation((async (req: { model: string }) => {
      seen.push({ model: req.model, pinned: pinnedModel() });
      return replies.shift();
    }) as never);
    const out = await runComposer({ question: "units by sku", model: "gemini-3.6-flash", datesLine: "DATES: d", emit: () => undefined });
    expect(out.status).toBe("composed");
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((s) => s.model))).toEqual(new Set(["gemini-3.6-flash"]));
    expect(seen.every((s) => s.pinned === "gemini-3.6-flash")).toBe(true);
    expect(out.model).toBe("gemini-3.6-flash");
    expect(out.modelSwitches).toBeUndefined();
  });

  it("a capacity failure restarts the WHOLE composition on the next model, recorded — never a mixed loop", async () => {
    vi.stubEnv("GEMINI_MODEL", "gemini-3.6-flash");
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", "gemini-3.7-flash");
    mExec.mockResolvedValue([okRows]);
    const models: string[] = [];
    let n = 0;
    mGen.mockImplementation((async (req: { model: string }) => {
      models.push(req.model);
      n++;
      if (n === 1) return turn(fc("describe_entity", { table: "sales_line" }));
      if (n === 2) throw retired(); // turn 2 of attempt 1
      if (n === 3) return turn(fc("run_custom_query", { name: "units by sku", definition: "d", steps: STEPS }));
      return turn(fc("finish", { evidence: ["c0"], mode: "create", definition: "units by sku" }));
    }) as never);
    const out = await runComposer({ question: "units by sku", model: "gemini-3.6-flash", datesLine: "DATES: d", emit: () => undefined });
    expect(models).toEqual(["gemini-3.6-flash", "gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.7-flash"]);
    expect(out.status).toBe("composed");
    expect(out.model).toBe("gemini-3.7-flash");
    expect(out.modelSwitches).toEqual([expect.objectContaining({ from: "gemini-3.6-flash", to: "gemini-3.7-flash", attempt: 1 })]);
    expect(out.trace.some((t) => t.tool === "model_switch")).toBe(true);
    // The second attempt started from its own first message (a whole attempt, not a continuation).
    const restart = mGen.mock.calls[2]![0] as { contents: unknown[] };
    expect(restart.contents).toHaveLength(1);
    expect(out.usage.at(-1)?.inputs?.attempt).toBe(2);
  });

  it("the transport pin: inside runPinned a capacity failure does not fall over to another chain model", async () => {
    const policy = { chain: ["m-a", "m-b"] };
    const send = vi.fn(async (p: { model: string }) => {
      if (p.model === "m-a") throw Object.assign(new Error("503 UNAVAILABLE"), { status: 503 });
      return { ok: p.model };
    });
    await expect(runPinned("m-a", () => sendWithPolicy(send, { model: "m-a" }, policy, () => undefined))).rejects.toThrow(/503/);
    expect(send.mock.calls.map((c) => c[0].model)).toEqual(["m-a"]);
    send.mockClear();
    await expect(sendWithPolicy(send, { model: "m-a" }, policy, () => undefined)).resolves.toEqual({ ok: "m-b" });
    expect(send.mock.calls.map((c) => c[0].model)).toEqual(["m-a", "m-b"]);
  });
});

// ── 4. The reject cap never substitutes a different measure ─────────────────

describe("reject cap: no fallback to a registered metric of another measure (J5 B)", () => {
  it("after the cap, run_metric is refused without executing anything", async () => {
    const st = { results: [] as MetricResult[], rejections: 2, toolCalls: 0 };
    const out = await runComposerTool("run_metric", { table: "customer_facts", metric: "lifetime_net_sales", dimension: ["first_order_discount_code"] }, st);
    expect(out.ok).toBe(false);
    expect(String(out.response["error"])).toMatch(/different measure/);
    expect(mExec).not.toHaveBeenCalled();
    expect(st.results).toEqual([]);
  });

  it("a capped loop answers what it computed and names the part it could not", async () => {
    mDry.mockResolvedValue({ ok: false, error: "cannot read expression date_diff_days", errorKind: "plan" } as never);
    mGen
      .mockResolvedValueOnce(turn(fc("run_custom_query", { name: "60d spend", definition: "d", steps: STEPS, dryRun: true })))
      .mockResolvedValueOnce(turn(fc("run_custom_query", { name: "60d spend", definition: "d", steps: STEPS, dryRun: true })))
      .mockResolvedValueOnce(turn(fc("run_metric", { table: "customer_facts", metric: "lifetime_net_sales" })))
      .mockResolvedValue(turn(fc("finish", { evidence: [], mode: "reuse", definition: "lifetime spend" })));
    const out = await runComposer({
      question: "Which first-order discount code brings customers who spend the most in their first 60 days?",
      reading: reading({ fit: "none", driver: "none", measure: "net sales per customer in the first 60 days, by first-order code" }),
      model: "flash-x",
      datesLine: "DATES: d",
      emit: () => undefined,
    });
    expect(mExec).not.toHaveBeenCalled(); // no lifetime_net_sales substitute ran
    expect(out.results).toEqual([]);
    expect(out.status).toBe("failed");
    expect(out.rejectCapHit).toBe(true);
    expect(out.notAvailable).toContain("first 60 days");
    expect(out.reason).toMatch(/never substitute a registered metric with a different measure/);
  });
});

// ── 5. Router timeout → a stable route ───────────────────────────────────────

describe("router timeout: retried once, then the stable default route", () => {
  const hang = () => new Promise<never>(() => undefined);

  it("two timeouts → the stable default route with a code reading (not 'unknown' with no reading)", async () => {
    mGen.mockImplementation(hang as never);
    const q = "What is our repeat rate by first-order category?";
    const a = await classifyRoute(q, undefined, { roles: true });
    const b = await classifyRoute(q, undefined, { roles: true });
    expect(mGen).toHaveBeenCalledTimes(4); // one retry each
    expect(a.decision.fallback).toBe("default-route");
    expect(a.decision.roles).toMatchObject({ fit: "near", driver: "none", difficulty: "standard" });
    // Stable: the same question gets the same default route.
    expect(b.decision).toEqual(a.decision);
  });

  it("a timeout then an answer → the retry's reading, marked retried and recorded as attempt 2", async () => {
    mGen.mockImplementationOnce(hang as never).mockResolvedValueOnce(routerReply({ fit: "exact", candidates: ["customer_facts.repeat_rate"] }));
    const out = await classifyRoute("What is our repeat rate by first-order category?", undefined, { roles: true });
    expect(out.decision.fallback).toBe("retried");
    expect(out.decision.roles?.fit).toBe("exact");
    expect(out.usage?.inputs).toMatchObject({ attempt: 2 });
  });

  it("ASK_DETERMINISM=off keeps the old behaviour: one call, label unknown, no reading", async () => {
    vi.stubEnv("ASK_DETERMINISM", "off");
    mGen.mockImplementation(hang as never);
    const out = await classifyRoute("q", undefined, { roles: true });
    expect(mGen).toHaveBeenCalledTimes(1);
    expect(out.decision).toMatchObject({ label: "unknown" });
    expect(out.decision.roles).toBeUndefined();
  });
});

// ── 6. Recorded inputs ───────────────────────────────────────────────────────

describe("recorded inputs: hashes, served model, candidates, embedding, DATES", () => {
  it("the router row carries sha256 of its system prompt and contents, the candidates in order and the embedding outcome", async () => {
    mGen.mockResolvedValue(routerReply());
    const q = "What is our repeat rate by first-order category?";
    const a = await classifyRoute(q, undefined, { roles: true });
    const b = await classifyRoute(q, undefined, { roles: true });
    const req = mGen.mock.calls[0]![0] as { contents: { parts: { text: string }[] }[]; config: { systemInstruction: string } };
    const inputs = a.usage!.inputs!;
    expect(inputs.systemSha256).toBe(sha256(req.config.systemInstruction));
    expect(inputs.contentsSha256).toBe(sha256(req.contents[0]!.parts[0]!.text));
    expect(inputs.candidates!.length).toBeGreaterThan(0);
    expect(inputs.candidates!.every((c) => /^\w+\.\w+$/.test(c))).toBe(true);
    expect(typeof inputs.embedding).toBe("string");
    expect(inputs.served?.model).toBeTruthy();
    expect(inputs.prompt).toBeUndefined(); // ASK_RECORD_PROMPTS is off
    // Same question, same inputs: the hashes match.
    expect(b.usage!.inputs).toMatchObject({ systemSha256: inputs.systemSha256, contentsSha256: inputs.contentsSha256, candidates: inputs.candidates });
  });

  it("each composer row carries the hashes of what that turn sent, the candidates and the DATES line", async () => {
    mGen.mockResolvedValueOnce(turn(fc("describe_entity", { table: "sales_line" }))).mockResolvedValue(turn(fc("finish", { evidence: [], mode: "create", definition: "d" })));
    const out = await runComposer({ question: "units by sku", model: "flash-x", datesLine: "DATES: the test day", emit: () => undefined });
    const rows = out.usage;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const [i, row] of rows.entries()) {
      const sent = (mGen.mock.calls[i]![0] as { contents: unknown }).contents;
      expect(row.inputs?.contentsSha256).toBe(sha256(JSON.stringify(sent)));
      expect(row.inputs?.datesLine).toBe("DATES: the test day");
      expect(row.inputs?.candidates?.length).toBeGreaterThan(0);
    }
    expect(rows[0]!.inputs!.contentsSha256).not.toBe(rows[1]!.inputs!.contentsSha256);
  });

  it("ASK_RECORD_PROMPTS adds the full texts for the transcript; the ledger never stores them", async () => {
    vi.stubEnv("ASK_RECORD_PROMPTS", "eval");
    mGen.mockResolvedValue(routerReply());
    const out = await classifyRoute("q", undefined, { roles: false });
    expect(out.usage?.inputs?.prompt?.contents).toContain("q");
    const stored = ledgerContextSizes(out.usage!) as { _inputs: Record<string, unknown>; system: number };
    expect(stored._inputs["systemSha256"]).toBe(out.usage!.inputs!.systemSha256);
    expect(stored._inputs).not.toHaveProperty("prompt");
    expect(stored.system).toBeGreaterThan(0);
  });
});

// ── 7. Plan cache key (the cache stays off) ──────────────────────────────────

describe("plan cache key: the flag set and the latest data day", () => {
  const base = { model: "m", destination: "none", question: "q", prompt: "p" };
  it("a flag flip or a data-day rollover changes the key; secrets never enter the flag digest", () => {
    const k = planCacheKey({ ...base, flags: flagSetDigest({ ASK_ROLES: "on" }), dataDay: "2026-10-05" });
    expect(planCacheKey({ ...base, flags: flagSetDigest({ ASK_ROLES: "off" }), dataDay: "2026-10-05" })).not.toBe(k);
    expect(planCacheKey({ ...base, flags: flagSetDigest({ ASK_ROLES: "on" }), dataDay: "2026-10-06" })).not.toBe(k);
    expect(flagSetDigest({ ASK_ROLES: "on", GEMINI_API_KEY: "a" })).toBe(flagSetDigest({ ASK_ROLES: "on", GEMINI_API_KEY: "b" }));
    // Callers that pass neither part key exactly as before.
    expect(planCacheKey(base)).toBe(planCacheKey({ ...base }));
  });
});
