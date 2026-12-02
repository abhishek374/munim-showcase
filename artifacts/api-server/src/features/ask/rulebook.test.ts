/**
 * The Ask rulebook (ask-rulebook.v1.json, rulebook-config.ts, rulebook.ts).
 * Jev and Gemini are mocked throughout: no live call. Covers the rulebook's
 * load and validation, the prompt block built from the same file, the Jev
 * request's inputs, every route (shadow, answer, answer+planner), the one-pass
 * rule (a replan takes the place of the revision, never both, never a loop),
 * revision rejection, caps and skips, the replan's new-calls-only filter, the
 * code checks from the RCA investigation and the legacy-patches switch.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));

import rulebookJson from "./ask-rulebook.v1.json";
import { RULEBOOK, loadRulebook, legacyPatchesOn, parseRulebookMode, rulebookInPrompt, rulebookPromptBlock, rulesFor, validateRulebook, type Rulebook } from "./rulebook-config.js";
import {
  codeFindings,
  compactPlan,
  compactToolCalls,
  decide,
  newCallsOnly,
  parseRuleScores,
  ruleBatches,
  rulebookQuestions,
  wholeAnswerRevisionPrompt,
  revisionContext,
  REVISION_THREAD_TURNS,
  runRulebook,
  type RuleScore,
  type RulebookInput,
} from "./rulebook.js";
import { answerUnits, numberedSentences } from "./issue-check.js";
import type { JevAnswer, JevQuestion } from "./jev-client.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";
import { stripEngineNotes, returnsCauseRepair, plainGateVerdict } from "./owner-text.js";
import { stripUnsupportedActions, filterUnsupportedFollowUps } from "./capability-honesty.js";
import { stripUngroundedAdvice, textGuard } from "./answer-guard.js";
import { gateLeadRepair, unsupportedCauseRepair, inventedThresholdFindings } from "./answer-conventions.js";

const ANSWER = [
  "September net sales were ₹14.60L, down 1.7% from ₹14.85L in August. This was computed directly from raw order line records.",
  "Next, compare these figures with the same period last month to see whether the pattern holds.",
  "Window: 1 – 30 Sep 2026, compared with 1 – 31 Aug 2026.",
].join("\n\n");
// S1 headline · S2 engine note · S3 generic close · S4 Window line (locked)

const GATHERED = [
  { call: { table: "fact_order", metric: "net_sales", dateRange: { month: "2026-09" } }, status: "ok", value: 1460000, label: "Net Sales (₹), Sep 2026", window: { start: "2026-09-01", end: "2026-09-30" } },
  { call: { table: "fact_order", metric: "net_sales", dateRange: { month: "2026-08" } }, status: "ok", value: 1485000, label: "Net Sales (₹), Aug 2026", window: { start: "2026-08-01", end: "2026-08-31" } },
] as unknown as MetricResult[];

function result(answer = ANSWER): AskResult {
  return { answer, tableData: null, chartData: null, supportingData: null, followUps: [] } as unknown as AskResult;
}

function input(over: Partial<RulebookInput> = {}): RulebookInput {
  return {
    mode: "shadow",
    phase: "first",
    question: "How did September sales compare with August?",
    result: result(),
    gathered: GATHERED,
    plan: { intent: "question", metricCalls: GATHERED.map((g) => g.call) },
    dataSnapshot: null,
    caps: null,
    edge: "2026-10-01",
    spentCents: 4,
    budgetCents: 15,
    clock: { elapsedMs: 60_000, budgetMs: 300_000 },
    turnSkip: null,
    ...over,
  };
}

const ALL = RULEBOOK.rules.map((r) => r.id);
/** A Jev reply: every rule at 0.05 / "none", except the ones given. */
function reply(hits: Record<string, { p: number; at?: string }>, rules = ALL) {
  const answers: Record<string, JevAnswer> = {};
  for (const k of rules) {
    answers[k] = { noul: hits[k]?.p ?? 0.05 };
    answers[`${k}__where`] = { probabilities: hits[k]?.at ? { [hits[k]!.at!]: 0.9, none: 0.1 } : { none: 0.95 } };
  }
  return { answers, ms: 400, usage: { node: "rulebook-check", model: "jev-1.13.0", promptTokens: 9000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 9000 } };
}
/** A mocked askJev that answers each call from the next reply in the list (the questions it was asked are recorded). */
function jev(...replies: ReturnType<typeof reply>[]) {
  const calls: { state: Record<string, unknown>; questions: Record<string, JevQuestion>; node: string }[] = [];
  const ask = vi.fn(async (state: unknown, questions: Record<string, JevQuestion>, node: string) => {
    calls.push({ state: state as Record<string, unknown>, questions, node });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    // only the rules asked
    const answers = Object.fromEntries(Object.entries(r.answers).filter(([k]) => k in questions));
    return { ...r, answers, usage: { ...r.usage, node } };
  });
  return { ask: ask as never, calls };
}
const reviseUsage = { node: "rulebook-revise", model: "gemini-3.6-flash", promptTokens: 6000, outputTokens: 400, thoughtTokens: 0, cachedTokens: 0, totalTokens: 6400 };

afterEach(() => {
  delete process.env.ASK_RULEBOOK_LEGACY_PATCHES;
  delete process.env.ASK_RULEBOOK_PROMPT;
  delete process.env.ASK_RULEBOOK;
});

// ── The rulebook ─────────────────────────────────────────────────────────────

describe("rulebook: load and validation", () => {
  it("loads, and covers the 18 catalogue issues plus the best practices and the RCA rules", () => {
    expect(validateRulebook(rulebookJson)).toEqual([]);
    const catalogue = RULEBOOK.rules.filter((r) => r.catalogue).map((r) => r.catalogue).sort((a, b) => a! - b!);
    expect(catalogue).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    for (const id of ["answer_first", "baseline_offsets", "wrong_window", "minimum_base", "unsupported_label", "brand_vocabulary", "non_discriminating_split", "driver_one_level_down"]) {
      expect(ALL).toContain(id);
    }
  });

  it("every rule has the founder's fields; under 5 positives keeps the 0.5 default", () => {
    for (const r of RULEBOOK.rules) {
      expect(r.good && r.bad && r.why && r.rule && r.fix).toBeTruthy();
      expect(["answer", "planner", "log"]).toContain(r.route);
      expect(["brand", "demo", "both"]).toContain(r.modes);
      if (r.thresholdBasis.positives < 5) expect(r.threshold).toBe(0.5);
      expect(r.thresholdBasis.method).toBeTruthy();
    }
  });

  it("the data the brand lacks is not written into the rules: it is an input (brand_context)", () => {
    const adv = RULEBOOK.rules.find((r) => r.id === "advice_missing_data")!;
    expect(adv.check.q).toContain("brand_context");
    expect(adv.bad).toContain("Meta carousel"); // the RCA session's example
  });

  it("rejects a broken rulebook: bad route, a planner rule with no 'missing', a tuned threshold on few positives, duplicates", () => {
    const bad = JSON.parse(JSON.stringify(rulebookJson)) as Rulebook;
    bad.rules[0]!.route = "nowhere" as never;
    bad.rules.push({ ...bad.rules[1]!, id: bad.rules[1]!.id });
    const planner = bad.rules.find((r) => r.route === "planner")!;
    delete planner.missing;
    const few = bad.rules.find((r) => r.thresholdBasis.positives < 5 && r.id !== bad.rules[0]!.id)!;
    few.threshold = 0.7;
    const errs = validateRulebook(bad);
    expect(errs.join("\n")).toMatch(/route must be/);
    expect(errs.join("\n")).toMatch(/duplicate id/);
    expect(errs.join("\n")).toMatch(/needs 'missing'/);
    expect(errs.join("\n")).toMatch(/0\.5 default/);
    expect(() => loadRulebook(bad)).toThrow(/invalid rulebook/);
  });

  it("modes: brand-only rules are left out in demo mode", () => {
    const demo = rulesFor(RULEBOOK, false).map((r) => r.id);
    const brand = rulesFor(RULEBOOK, true).map((r) => r.id);
    expect(brand).toContain("rca_source_change");
    expect(demo).not.toContain("rca_source_change");
    expect(demo).not.toContain("brand_vocabulary");
    expect(brand.length).toBe(RULEBOOK.rules.length);
  });

  it("parses the flag", () => {
    expect(parseRulebookMode("shadow")).toBe("shadow");
    expect(parseRulebookMode("answer")).toBe("answer");
    expect(parseRulebookMode("answer+planner")).toBe("answer+planner");
    expect(parseRulebookMode("ANSWER + PLANNER")).toBe("answer+planner");
    expect(parseRulebookMode("on")).toBe("off");
    expect(parseRulebookMode(undefined)).toBe("off");
  });
});

// ── The prompt ───────────────────────────────────────────────────────────────

describe("rulebook: the prompt block comes from the same file", () => {
  it("every prompt rule's text and examples, from the rule objects the checker reads", () => {
    const block = rulebookPromptBlock(true);
    for (const r of RULEBOOK.rules.filter((x) => x.prompt)) {
      expect(block).toContain(`[${r.id}] ${r.rule}`);
      expect(block).toContain(r.bad);
      expect(block).toContain(r.good);
    }
    expect(block).toContain(RULEBOOK.version);
  });

  it("a change to a rule changes the prompt and the checklist together", () => {
    const book = JSON.parse(JSON.stringify(RULEBOOK)) as Rulebook;
    book.rules[0]!.rule = "A CHANGED RULE TEXT.";
    expect(rulebookPromptBlock(true, book)).toContain("A CHANGED RULE TEXT.");
    const qs = rulebookQuestions({ S1: "x" }, book.rules, false);
    expect(qs[book.rules[0]!.id]!.instructions).toContain("A CHANGED RULE TEXT.");
  });

  it("static: the same block every call (cacheable prefix)", () => {
    expect(rulebookPromptBlock(true)).toBe(rulebookPromptBlock(true));
  });

  it("joins the prompt for answer / answer+planner; not for shadow or off; ASK_RULEBOOK_PROMPT overrides", () => {
    expect(rulebookInPrompt("answer")).toBe(true);
    expect(rulebookInPrompt("answer+planner")).toBe(true);
    expect(rulebookInPrompt("shadow")).toBe(false);
    expect(rulebookInPrompt("off")).toBe(false);
    process.env.ASK_RULEBOOK_PROMPT = "on";
    expect(rulebookInPrompt("off")).toBe(true);
    process.env.ASK_RULEBOOK_PROMPT = "off";
    expect(rulebookInPrompt("answer")).toBe(false);
  });

  it("the answer system prompt carries the block only when the rulebook is in the prompt, and drops rule 19 (a)'s duplicate prose then", async () => {
    const { buildSystemPrompt } = await import("./pipeline-steps.js");
    process.env.ASK_RULEBOOK_PROMPT = "on";
    const on = buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    process.env.ASK_RULEBOOK_PROMPT = "off";
    const off = buildSystemPrompt("<S>", "<SNAP>", "<CTX>", "<PLAN>", undefined, undefined, undefined, "<G>");
    expect(off).not.toContain("RULEBOOK (");
    expect(on).toContain("RULEBOOK (");
    // the block sits above the per-question part
    expect(on.indexOf("RULEBOOK (")).toBeLessThan(on.indexOf("Everything below this line is specific to THIS question"));
  });
});

// ── What Jev reads ───────────────────────────────────────────────────────────

describe("rulebook: Jev's inputs", () => {
  it("the question, a compact plan, compact tool calls, numbered sentences with locked lines marked, the brand context — one request", async () => {
    const { ask, calls } = jev(reply({}));
    await runRulebook(input(), { ask });
    expect(calls).toHaveLength(1);
    const st = calls[0]!.state;
    expect(st.question).toBe("How did September sales compare with August?");
    expect((st.plan as { calls: unknown[] }).calls).toHaveLength(2);
    expect((st.tool_calls as { id: string; value: number }[])[0]).toMatchObject({ id: "d0", value: 1460000, window: "2026-09-01 → 2026-09-30" });
    expect(Object.keys(st.answer_sentences as object)).toEqual(["S1", "S2", "S3", "S4"]);
    expect(st.locked_lines).toEqual(["S4"]);
    expect(st.brand_context).toBeTruthy();
    // a noul and a pointer per rule (the demo-mode set: caps null)
    const ids = rulesFor(RULEBOOK, false).map((r) => r.id);
    expect(Object.keys(calls[0]!.questions).sort()).toEqual([...ids, ...ids.map((i) => `${i}__where`)].sort());
  });

  it("compact tool calls carry the first rows of a breakdown and failed calls' reasons", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ product: `P${i}`, net_sales: 1000 - i }));
    const out = compactToolCalls([
      { call: { table: "t" }, status: "ok", series: rows, label: "by product" },
      { call: { table: "t" }, status: "error", reason: "no column", label: "bad" },
    ] as unknown as MetricResult[]);
    expect(out[0]).toMatchObject({ id: "d0", row_count: 20 });
    expect((out[0]!.rows as unknown[]).length).toBe(6);
    expect(out[1]).toMatchObject({ status: "error", reason: "no column" });
    expect(compactPlan(null)).toHaveProperty("note");
  });

  it("the pointer can name the table", () => {
    const qs = rulebookQuestions({ S1: "a" }, RULEBOOK.rules.slice(0, 1), true);
    const where = qs[`${RULEBOOK.rules[0]!.id}__where`] as { criteria: Record<string, unknown> };
    expect(Object.keys(where.criteria)).toEqual(["S1", "table", "none"]);
  });

  it("batches the rules only when Jev's limit needs it", () => {
    const sentences = { S1: "a" };
    expect(ruleBatches({ q: "x" }, sentences, RULEBOOK.rules, false, 56000)).toHaveLength(1);
    const batches = ruleBatches({ q: "x".repeat(10_000) }, sentences, RULEBOOK.rules, false, 6000);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().map((r) => r.id)).toEqual(RULEBOOK.rules.map((r) => r.id));
  });

  it("per rule: probability, pointer, evidence and route", () => {
    const paras = answerUnits(ANSWER);
    const s = numberedSentences(paras);
    const scores = parseRuleScores(reply({ internal_jargon: { p: 0.9, at: "S2" } }).answers, s, RULEBOOK.rules);
    const j = scores.find((x) => x.rule === "internal_jargon")!;
    expect(j).toMatchObject({ p: 0.9, flagged: true, sentence: "S2", route: "answer" });
    expect(j.evidence).toContain("computed directly");
  });
});

// ── Routes ───────────────────────────────────────────────────────────────────

describe("rulebook: shadow", () => {
  it("logs every rule's probability, route and what the router would do; the answer is the same object", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" }, non_answer: { p: 0.8 } }));
    const inp = input();
    const out = await runRulebook(inp, { ask });
    expect(out.result).toBe(inp.result);
    expect(out.record.outcome).toBe("flagged");
    expect(Object.keys(out.record.scores!).length).toBe(rulesFor(RULEBOOK, false).length);
    expect(out.record.scores!.internal_jargon).toMatchObject({ p: 0.9, route: "answer", flagged: true });
    // what answer+planner would do: the replan, which takes the place of the revision
    expect(out.record.decision).toMatchObject({ kind: "replan", rules: ["non_answer"] });
    expect(out.replan).toBeUndefined();
    const row = out.usage.find((u) => u.node === "rulebook-check")!;
    expect(JSON.parse(row.thoughtSummary!)).toMatchObject({ mode: "shadow", decision: { kind: "replan" } });
  });

  it("clean when nothing fires", async () => {
    const { ask } = jev(reply({}));
    const out = await runRulebook(input(), { ask });
    expect(out.record.outcome).toBe("clean");
  });

  it("log-route rules are recorded, never acted on", async () => {
    const { ask } = jev(reply({ mangled_text: { p: 0.99, at: "S2" } }));
    const revise = vi.fn();
    const out = await runRulebook(input({ mode: "answer+planner" }), { ask, revise });
    expect(out.record.outcome).toBe("flagged");
    expect(out.record.decision?.kind).toBe("none");
    expect(revise).not.toHaveBeenCalled();
  });
});

describe("rulebook: answer route", () => {
  const FIXED = ANSWER.replace(" This was computed directly from raw order line records.", "").replace(
    "Next, compare these figures with the same period last month to see whether the pattern holds.",
    "Next, ask which categories carried the 1.7% fall.",
  );
  /** A revision reply in the fix-4 shape: edits by unit id. */
  const edits = (e: Record<string, string>) => JSON.stringify({ edits: Object.entries(e).map(([id, text]) => ({ id, text })) });
  const FIX_EDITS = edits({ S2: "", S3: "Next, ask which categories carried the 1.7% fall." });

  it("one whole-answer revision listing every flag, its evidence and the rule text; re-checked; each edit kept on its own", async () => {
    const { ask, calls } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" }, generic_next_step: { p: 0.95, at: "S3" } }), reply({}));
    const revise = vi.fn(async () => ({ text: FIX_EDITS, usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer" }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(1);
    const prompt = (revise.mock.calls[0] as unknown as [string])[0];
    expect(prompt).toContain("[S2]");
    expect(prompt).toContain("rule internal_jargon");
    expect(prompt).toContain(RULEBOOK.rules.find((r) => r.id === "internal_jargon")!.rule);
    // the whole answer, the locked line marked
    expect(prompt).toContain("S1: September net sales");
    expect(prompt).toMatch(/S4 \(LOCKED: built by code\): Window:/);
    expect(calls.map((c) => c.node)).toEqual(["rulebook-check", "rulebook-recheck"]);
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).toBe(FIXED);
    expect(out.record.revision).toMatchObject({ accepted: true, before: 2, after: 0 });
  });

  it("an edit its own rule still fires on, no better, is undone — after the retry the pre-revision answer ships with the safe drops", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({ internal_jargon: { p: 0.9, at: "S2" } }));
    const revise = vi.fn(async () => ({ text: edits({ S2: "This was read from the order line rows." }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer" }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2); // the retry round, never a third
    expect(out.record.outcome).toBe("revise-rejected");
    expect(out.record.revision?.rounds?.[0]?.undone[0]?.why).toMatch(/no better/);
    // internal_jargon is drop-class and S2 holds no figure: it goes
    expect(out.result.answer).not.toContain("computed directly");
    expect(out.result.answer).not.toContain("order line rows");
    expect(out.record.dropped).toEqual(["internal_jargon"]);
  });

  it("an edit to a locked line is ignored — never a reason to reject the revision", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "", S4: "Window: 2 – 30 Sep 2026." }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer" }), { ask, revise });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).toContain("Window: 1 – 30 Sep 2026");
    expect(out.result.answer).not.toContain("computed directly");
    expect(out.record.revision?.rounds?.[0]?.undone).toEqual([{ id: "S4", kept: false, why: "locked (code-built) — ignored" }]);
  });

  it("an edit with a new untraceable figure is undone; the other edits stand", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" }, generic_next_step: { p: 0.95, at: "S3" } }), reply({ generic_next_step: { p: 0.95, at: "S3" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "", S3: "Next, ask which categories carried the ₹91.9K fall." }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer" }), { ask, revise });
    expect(out.record.revision?.rounds?.[0]?.undone.find((u) => u.id === "S3")?.why).toMatch(/new figures/);
    expect(out.result.answer).not.toContain("computed directly");
    expect(out.result.answer).not.toContain("91.9K");
  });

  it("skipped past the CORRECTION budget — drops only, no Gemini call; the question's own spend does not block it", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }));
    const revise = vi.fn();
    const out = await runRulebook(input({ mode: "answer", correctionBudgetCents: 0.5 }), { ask, revise });
    expect(revise).not.toHaveBeenCalled();
    expect(out.record.outcome).toBe("revise-skipped");
    expect(out.record.skipped).toMatch(/correction budget/);
    const j2 = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise2 = vi.fn(async () => ({ text: FIX_EDITS, usage: reviseUsage }));
    const over = await runRulebook(input({ mode: "answer", spentCents: 30 }), { ask: j2.ask, revise: revise2 });
    expect(revise2).toHaveBeenCalledTimes(1);
    expect(over.record.outcome).toBe("revised");
  });

  it("skipped near the deadline", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }));
    const revise = vi.fn();
    const out = await runRulebook(input({ mode: "answer", clock: { elapsedMs: 280_000, budgetMs: 300_000 } }), { ask, revise });
    expect(revise).not.toHaveBeenCalled();
    expect(out.record.skipped).toBe("near the deadline");
  });

  it("in answer mode a planner-route flag does not replan; the answer-route flags still get their pass", async () => {
    const { ask } = jev(reply({ non_answer: { p: 0.9 }, internal_jargon: { p: 0.9, at: "S2" } }), reply({ non_answer: { p: 0.9 } }));
    const revise = vi.fn(async () => ({ text: FIX_EDITS, usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer" }), { ask, revise });
    expect(out.replan).toBeUndefined();
    expect(out.record.decision).toMatchObject({ kind: "revise", rules: ["internal_jargon"] });
    expect(out.record.outcome).toBe("revised");
  });
});

describe("rulebook: answer+planner — one replan, then the revision rounds", () => {
  it("a planner-route flag asks for ONE targeted replan ('missing: X') and does NOT also revise", async () => {
    const { ask } = jev(reply({ non_answer: { p: 0.9 }, internal_jargon: { p: 0.9, at: "S2" } }));
    const revise = vi.fn();
    const out = await runRulebook(input({ mode: "answer+planner" }), { ask, revise });
    expect(revise).not.toHaveBeenCalled();
    expect(out.record.outcome).toBe("replan");
    expect(out.replan?.missing).toMatch(/^missing: .*\[non_answer\]/);
    expect(out.result.answer).toBe(ANSWER);
  });

  it("after the replan: the re-composed answer is kept when the targeted rules no longer fire — and nothing more is done", async () => {
    const { ask } = jev(reply({ non_answer: { p: 0.9 } }));
    const first = await runRulebook(input({ mode: "answer+planner" }), { ask });
    const j2 = jev(reply({ internal_jargon: { p: 0.1 } }));
    const revise = vi.fn();
    const replanned = result("Super Hero gained most, +₹18.2K.");
    const out = await runRulebook(input({ mode: "answer+planner", phase: "after-replan", result: replanned, prior: { result: result(), record: first.record } }), { ask: j2.ask, revise });
    expect(out.record.outcome).toBe("replan-kept");
    expect(out.result).toBe(replanned);
    expect(out.replan).toBeUndefined();
    expect(revise).not.toHaveBeenCalled();
    expect(j2.calls).toHaveLength(1);
  });

  it("after the replan: still flagged → the pre-replan answer ships, no second replan, no revision", async () => {
    const { ask } = jev(reply({ non_answer: { p: 0.9 } }));
    const first = await runRulebook(input({ mode: "answer+planner" }), { ask });
    const j2 = jev(reply({ non_answer: { p: 0.9 }, internal_jargon: { p: 0.9, at: "S1" } }));
    const revise = vi.fn();
    const prior = result();
    const out = await runRulebook(input({ mode: "answer+planner", phase: "after-replan", result: result("x ₹1."), prior: { result: prior, record: first.record } }), { ask: j2.ask, revise });
    expect(out.record.outcome).toBe("replan-rejected");
    expect(out.result).toBe(prior);
    expect(out.replan).toBeUndefined();
    expect(revise).not.toHaveBeenCalled();
    expect(decide([], "answer+planner", "after-replan").kind).toBe("none");
  });

  it("after the replan with Jev down: the pre-replan answer ships", async () => {
    const prior = result();
    const out = await runRulebook(input({ mode: "answer+planner", phase: "after-replan", result: result("y"), prior: { result: prior, record: { flags: [], decision: { kind: "replan", rules: ["non_answer"] } } as never } }), { ask: (async () => undefined) as never });
    expect(out.result).toBe(prior);
  });

  it("a replan past the correction budget falls back to the answer route's revision", async () => {
    const { ask } = jev(reply({ non_answer: { p: 0.9 }, internal_jargon: { p: 0.9, at: "S2" } }), reply({ non_answer: { p: 0.9 } }));
    const revise = vi.fn(async () => ({ text: JSON.stringify({ edits: [{ id: "S2", text: "" }] }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer+planner", correctionBudgetCents: 1 }), { ask, revise });
    expect(out.replan).toBeUndefined();
    expect(revise).toHaveBeenCalledTimes(1);
  });

  it("the replan executes only the calls it adds", () => {
    const ran = [{ table: "t", metric: "a" }, { table: "t", metric: "b" }];
    const planned = [{ table: "t", metric: "a" }, { table: "t", metric: "c" }, { table: "t", metric: "c" }, { table: "t", metric: "d" }];
    expect(newCallsOnly(planned, ran, (c) => c, 4)).toEqual([{ table: "t", metric: "c" }, { table: "t", metric: "d" }]);
    expect(newCallsOnly(planned, ran, (c) => c, 1)).toEqual([{ table: "t", metric: "c" }]);
    // the executor's normalised form counts as already run
    expect(newCallsOnly([{ table: "t", metric: "x" }], [{ table: "t", metric: "x", window: 1 }], (c) => ({ ...c, window: 1 }), 4)).toEqual([]);
  });
});

describe("rulebook: skips", () => {
  it("off, a skipped turn, an empty answer, near the deadline, no key — and never the budget (round 6)", async () => {
    const { ask, calls } = jev(reply({}));
    expect((await runRulebook(input({ mode: "off" }), { ask })).record.skipped).toBe("off");
    expect((await runRulebook(input({ turnSkip: "board turn" }), { ask })).record.skipped).toBe("board turn");
    expect((await runRulebook(input({ result: result(" ") }), { ask })).record.skipped).toBe("empty answer");
    expect((await runRulebook(input({ clock: { elapsedMs: 298_000, budgetMs: 300_000 } }), { ask })).record.skipped).toBe("near the deadline");
    expect(calls).toHaveLength(0);
    // round 6: past the question's budget the check (~0.05¢) still runs; only a correction counts
    const spent = await runRulebook(input({ spentCents: 20 }), { ask });
    expect(spent.record.skipped).toBeUndefined();
    expect(calls).toHaveLength(1);
    const saved = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    // founder, 6-Oct-2026: no Jev key is no longer a skip — the flash-lite fallback checks (here it fails too: the answer ships unchanged)
    const noKey = await runRulebook(input(), { fallbackCheck: async () => ({ error: "503" }) });
    expect(noKey.record.skipped).toBeUndefined();
    expect(noKey.record).toMatchObject({ outcome: "failed" });
    expect(noKey.record.checkFailure).toMatch(/no-key.*fallback failed: 503/);
    if (saved !== undefined) process.env.TYPESAFE_API_KEY = saved;
  });

  it("a failed Jev call ships the answer unchanged", async () => {
    const ask = (async () => ({ usage: { node: "rulebook-check-failed", model: "jev", promptTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0 } })) as never;
    const inp = input({ mode: "answer+planner" });
    const out = await runRulebook(inp, { ask });
    expect(out.record.outcome).toBe("failed");
    expect(out.result).toBe(inp.result);
  });
});

// ── Code checks from the RCA investigation ───────────────────────────────────

describe("rulebook: code checks on the investigation (RCA kn-02)", () => {
  const INV = {
    window: "2026-09-01 → 2026-09-07 vs 2026-08-25 → 2026-08-31",
    totalDelta: { current: 520, prior: 633, delta: -113, pctChange: -17.9 },
    dimensionsScanned: [
      { dimension: "sales_channel", materiality: 0, topContributors: [{ key: "GoKwik checkout", current: 515, prior: 627, delta: -112, shareOfDelta: 0.991, support: 0.991 }] },
      { dimension: "first_order_category", materiality: 0.88, topContributors: [{ key: "Jigsaw Puzzle", current: 17, prior: 117, delta: -100, shareOfDelta: 0.885, support: 0.185 }] },
      {
        dimension: 'product_title inside category_std="Jigsaw Puzzle" [via sales_sku_day.sku_units]',
        materiality: 0.82,
        topContributors: [{ key: "Jigsaw Puzzle Chibi CP", current: 2, prior: 90, delta: -88, shareOfDelta: 0.82, support: 0.703 }],
      },
    ],
  } as never;
  const KN02 =
    "Total order volume dropped 17.9% in the first week of September to 520 orders, down from 633 in the prior week. The decrease occurred almost entirely through GoKwik checkout (-112 orders), with category unit drops led by Jigsaw Puzzle (down 107 units to 21).";

  it("flags the non-discriminating split and the category named without its product", () => {
    const f = codeFindings(INV, answerUnits(KN02));
    expect(f.map((x) => x.rule).sort()).toEqual(["driver_one_level_down", "non_discriminating_split"]);
    expect(f.find((x) => x.rule === "non_discriminating_split")).toMatchObject({ sentence: "S2" });
    expect(f.find((x) => x.rule === "driver_one_level_down")!.evidence).toContain("Jigsaw Puzzle Chibi CP went 90 → 2");
  });

  it("no finding when the answer names the product and not the whole-scope split", () => {
    const good = "Orders fell 17.9% to 520. Jigsaw Puzzle first orders fell 117 → 17, almost all Jigsaw Puzzle Chibi CP (90 → 2 units).";
    expect(codeFindings(INV, answerUnits(good))).toEqual([]);
  });

  it("a semantic code finding is a hint, not a flag: Jev decides (founder principle, jev-vs-code 6-Oct-2026)", async () => {
    const { ask } = jev(reply({}));
    const out = await runRulebook(input({ result: result(KN02), investigation: INV }), { ask });
    expect(out.record.flags.find((x) => x.rule === "non_discriminating_split")).toBeUndefined();
    const j2 = jev(reply({ non_discriminating_split: { p: 0.9, at: "S2" } }));
    const flagged = await runRulebook(input({ result: result(KN02), investigation: INV }), { ask: j2.ask });
    const f = flagged.record.flags.find((x) => x.rule === "non_discriminating_split")!;
    expect(f).toMatchObject({ flagged: true, route: "answer" });
    expect(f.source).toBeUndefined();
    expect(f.hint).toContain("GoKwik checkout");
    expect(flagged.record.decision?.kind).toBe("revise");
  });

  it("a structural code finding still flags its rule even when Jev scores it low", async () => {
    const { ask } = jev(reply({}));
    const out = await runRulebook(input({ result: result(KN02), investigation: INV }), { ask });
    expect(out.record.flags.find((x) => x.rule === "driver_one_level_down")).toMatchObject({ flagged: true, route: "answer", source: "code" });
  });
});

// ── Legacy patches ───────────────────────────────────────────────────────────

describe("ASK_RULEBOOK_LEGACY_PATCHES", () => {
  const CAPS = { metrics: {}, flags: { has_physical_stores: false } } as never;

  it("on by default: the word lists patch the text as before", () => {
    expect(legacyPatchesOn()).toBe(true);
    expect(stripEngineNotes("Sales were ₹1L. This was computed directly from raw order line records.").removed.length).toBe(1);
    expect(textGuard("Sales were ₹1L. The drop was primarily.").removed.length).toBe(1);
    expect(unsupportedCauseRepair("Repeat rate lags because gift shoppers get no cross-sell.")).toContain("A possible reason");
    expect(inventedThresholdFindings("Lowest repeat rate (base ≥ 50)", "lowest repeat rate", []).length).toBe(1);
  });

  it("off: each list is a no-op (its rule takes over); the number checks stay", () => {
    process.env.ASK_RULEBOOK_LEGACY_PATCHES = "off";
    expect(legacyPatchesOn()).toBe(false);
    const engine = "Sales were ₹1L. This was computed directly from raw order line records.";
    expect(stripEngineNotes(engine)).toEqual({ answer: engine, removed: [] });
    expect(textGuard("Sales were ₹1L. The drop was primarily.").removed).toEqual([]);
    expect(unsupportedCauseRepair("Repeat rate lags because gift shoppers get no cross-sell.")).toBe("Repeat rate lags because gift shoppers get no cross-sell.");
    expect(inventedThresholdFindings("Lowest repeat rate (base ≥ 50)", "lowest repeat rate", [])).toEqual([]);
    expect(stripUnsupportedActions("Sales were ₹1L. Restock the top kits before inventory runs out.", CAPS).removed).toEqual([]);
    expect(filterUnsupportedFollowUps(["What is my ROAS?"], CAPS).removed).toEqual([]);
    expect(gateLeadRepair("Net sales was WITHIN its normal range. Sales were ₹1L.", "how did sales do")).toBe("Net sales was WITHIN its normal range. Sales were ₹1L.");
    expect(plainGateVerdict("x")).toBe("x");
    expect(returnsCauseRepair("a", [], [], CAPS).removed).toEqual([]);
    // the numeric part of the advice guard stays: advice citing a figure the answer does not show goes
    expect(stripUngroundedAdvice("Sales were ₹1L. Run a sale within 14 days.").removed.length).toBe(1);
    // the promise and plumbing lists do not
    expect(stripUngroundedAdvice("Sales were ₹1L. Review the GoKwik sync logs.").removed).toEqual([]);
  });
});

describe("rulebook: the revision prompt", () => {
  it("the whole answer with locked units marked, every flag with its evidence and the rule, the facts", () => {
    const flags: RuleScore[] = [{ rule: "unsupported_cause", route: "answer", p: 0.9, threshold: 0.5, flagged: true, sentence: "S2", sentenceP: 0.9, evidence: "because gift shoppers" }];
    const p = wholeAnswerRevisionPrompt("q", answerUnits(ANSWER), flags, { tool_calls: [{ id: "d0", value: 1460000 }] });
    expect(p).toContain("LOCKED units are built by code");
    expect(p).toContain("S4 (LOCKED: built by code): Window:");
    expect(p).toContain("[S2] rule unsupported_cause");
    expect(p).toContain("Evidence: because gift shoppers");
    expect(p).toContain('"d0"');
  });
});

// ── Answer-context audit (6-Oct-2026): what the revision reads beside FACTS ──

describe("rulebook: the revision's context (thread, brand context, answer table facts)", () => {
  const edits = (e: Record<string, string>) => JSON.stringify({ edits: Object.entries(e).map(([id, text]) => ({ id, text })) });
  const HISTORY = [
    { role: "user", text: "Which categories lose customers after the first order?" },
    { role: "munim", text: "Fur slipper loses the most: 0% of its 35 customers came back; DIY kit is at 5.18% on 4,308." },
  ];
  const FACTS = ["reading: Ranked by repeat rate, lifetime (%), highest first.", "highest: mugs (10.64%; 47 customers)"];

  it("the revision prompt carries the thread, the brand context and the answer table facts, before FACTS", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "" }), usage: reviseUsage }));
    await runRulebook(input({ mode: "answer", question: "Which of those has the most customers?", history: HISTORY, answerTableFacts: FACTS }), { ask, revise });
    expect(revise).toHaveBeenCalled();
    const prompt = (revise.mock.calls[0] as unknown as [string])[0];
    expect(prompt).toContain("CONVERSATION BEFORE THIS QUESTION");
    expect(prompt).toContain("Owner: Which categories lose customers after the first order?");
    expect(prompt).toContain("Munim: Fur slipper loses the most");
    expect(prompt).toMatch(/BRAND CONTEXT \(what the check read[^)]*\): \{"latest_data_day":"2026-10-01"/);
    expect(prompt).toContain("data_the_brand_does_NOT_have");
    // the table's FACTS lead the FACTS object, so the clip never cuts them
    expect(prompt).toContain('FACTS (the executed results — the only facts): {"answer_table_facts":["reading: Ranked by repeat rate');
    expect(prompt).toContain('"highest: mugs (10.64%; 47 customers)"');
    expect(prompt.indexOf("CONVERSATION BEFORE")).toBeLessThan(prompt.indexOf("FACTS (the executed results"));
  });

  it("a first question gets the brand context but no conversation; no built table, no answer_table_facts", async () => {
    const ctx = revisionContext({ history: [], caps: null, edge: "2026-10-01" });
    expect(ctx).toHaveLength(1);
    expect(ctx[0]).toMatch(/^BRAND CONTEXT/);
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "" }), usage: reviseUsage }));
    await runRulebook(input({ mode: "answer" }), { ask, revise });
    const prompt = (revise.mock.calls[0] as unknown as [string])[0];
    expect(prompt).not.toContain("CONVERSATION BEFORE");
    expect(prompt).not.toContain("answer_table_facts");
  });

  it("a figure the answer table's FACTS hold grounds an edit", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "Mugs has the highest repeat rate, 10.64% of 47 customers." }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer", answerTableFacts: FACTS }), { ask, revise });
    const undone = (out.record.revision?.rounds ?? []).flatMap((r) => r.undone);
    expect(undone.some((u) => u.id === "S2" && /new figures/.test(u.why ?? ""))).toBe(false);
    expect(out.result.answer).toContain("10.64% of 47 customers");
  });

  it("only the last turns, each clipped", () => {
    const long = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "munim" : "user", text: `turn ${i} ${"x".repeat(900)}` }));
    const [conv] = revisionContext({ history: long, caps: null, edge: null });
    const lines = conv!.split("\n");
    expect(lines.slice(1)).toHaveLength(REVISION_THREAD_TURNS);
    expect(conv).toContain("turn 8");
    expect(conv).not.toContain("turn 4 ");
    expect(lines[1]!.length).toBeLessThan(700);
  });

  it("a figure only the earlier turn holds is still a new figure: the thread never grounds an edit", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: edits({ S2: "DIY kit is at 5.18% on 4,308 customers." }), usage: reviseUsage }));
    const out = await runRulebook(input({ mode: "answer", history: HISTORY }), { ask, revise });
    const undone = (out.record.revision?.rounds ?? []).flatMap((r) => r.undone);
    expect(undone.some((u) => u.id === "S2" && /new figures/.test(u.why ?? ""))).toBe(true);
    expect(out.result.answer).not.toContain("4,308");
  });
});
