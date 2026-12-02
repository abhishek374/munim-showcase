/**
 * The per-issue answer check (issue-check.ts, ASK_ISSUE_CHECK). Jev is mocked
 * throughout — an injected `ask`, or a stubbed global fetch for the real
 * client's circuit breaker — so no test makes a live call. Covers shadow,
 * drop, revise (accepted, rejected, never a loop), every skip and the breaker.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));

import { parseCapabilities } from "../../lib/capabilities.js";
import { askJev, jevHealth, openJevBreakerForTests, resetJevBreaker, type JevAnswer } from "./jev-client.js";
import {
  answerUnits,
  dropSafety,
  issueCheckSkip,
  numberedSentences,
  parseIssueScores,
  revisionAcceptable,
  runIssueCheck,
  turnSkipReason,
  type IssueCheckInput,
} from "./issue-check.js";
import { ISSUE_DEFINITIONS, parseIssueCheckMode } from "./issue-check-config.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";

const CAPS = parseCapabilities(
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../lib/capabilities.pilotstore-shopify.fixture.json"), "utf8")),
);

const ANSWER = [
  "September net sales were ₹14.60L, down 1.7% from ₹14.85L in August. Returning customers grew 23.0% to ₹1.30L.",
  "This was computed directly from raw order line records. Stock the fast-moving DIY Block Set variants to defend the ₹1.30L returning momentum.",
  "Window: 1 – 30 Sep 2026, compared with 1 – 31 Aug 2026.",
].join("\n\n");
// S1 headline · S2 returning · S3 engine note · S4 stock advice · S5 Window line (locked)

const GATHERED = [
  { call: { table: "fact_order", metric: "net_sales" }, status: "ok", value: 1460000, label: "Net Sales (₹)", window: { start: "2026-09-01", end: "2026-09-30" } },
] as unknown as MetricResult[];

function result(answer = ANSWER, extra: Partial<AskResult> = {}): AskResult {
  return {
    answer,
    tableData: [{ Segment: "Returning", "Net Sales": 130000 }],
    chartData: null,
    supportingData: null,
    followUps: ["Which products drove the returning growth?"],
    review: { planAttempts: 1, passes: 1, validatorFindings: [], residualFindings: [], designFindings: [] },
    ...extra,
  } as unknown as AskResult;
}

function input(over: Partial<IssueCheckInput> = {}): IssueCheckInput {
  return {
    mode: "shadow",
    question: "How did September sales compare with August, and what did returning customers do?",
    result: result(),
    gathered: GATHERED,
    dataSnapshot: null,
    caps: CAPS,
    edge: "2026-10-01",
    spentCents: 4,
    budgetCents: 15,
    clock: { elapsedMs: 60_000, budgetMs: 180_000 },
    turnSkip: null,
    ...over,
  };
}

/** A Jev reply: every issue at 0.05 pointing at "none", except the ones given. */
function jevReply(hits: Record<string, { p: number; at?: string; sp?: number }>, issues = Object.keys(ISSUE_DEFINITIONS.issues)) {
  const answers: Record<string, JevAnswer> = {};
  for (const k of issues) {
    const h = hits[k];
    answers[k] = { noul: h?.p ?? 0.05 };
    answers[`${k}__where`] = { probabilities: h?.at ? { [h.at]: h.sp ?? 0.9, none: 1 - (h.sp ?? 0.9) } : { none: 0.95 } };
  }
  return { answers, ms: 450, usage: { node: "issue-check", model: "jev-1.13.0", promptTokens: 7700, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 7700 } };
}

type AskFn = typeof askJev;
const fakeAsk = (...replies: ReturnType<typeof jevReply>[]) => {
  const fn = vi.fn(async (_state: unknown, _qs: unknown, node: string) => {
    const r = replies.shift();
    return r ? { ...r, usage: { ...r.usage, node } } : undefined;
  });
  return fn as unknown as AskFn & typeof fn;
};

describe("the flag", () => {
  it("reads off unless shadow, drop or revise", () => {
    expect(parseIssueCheckMode(undefined)).toBe("off");
    expect(parseIssueCheckMode("on")).toBe("off");
    expect(parseIssueCheckMode("true")).toBe("off");
    expect(parseIssueCheckMode("Shadow")).toBe("shadow");
    expect(parseIssueCheckMode("drop")).toBe("drop");
    expect(parseIssueCheckMode("revise")).toBe("revise");
  });

  it("the versioned definitions hold the nine Jev issues plus the two shadow-only ones, with thresholds ≥ 0.6", () => {
    const d = ISSUE_DEFINITIONS;
    expect(d.version).toMatch(/^2026-10-05/);
    for (const k of ["internal_jargon", "advice_missing_data", "invented_specifics", "generic_next_step", "unsupported_cause", "rca_source_change", "unsupported_settling", "non_answer", "window_shift_unstated"]) {
      expect(d.issues[k], k).toBeDefined();
      expect(d.issues[k]!.action).not.toBe("log");
    }
    expect(d.issues["mislabel"]!.action).toBe("log");
    expect(d.issues["mangled_text"]!.action).toBe("log");
    for (const i of Object.values(d.issues)) expect(i.threshold).toBeGreaterThanOrEqual(0.6);
    // the catalogue's examples carry the jargon AUC: the anomaly-gate sentence is one of them
    expect(d.issues["internal_jargon"]!.yes).toMatch(/WITHIN its normal range/);
  });
});

describe("units and pointers", () => {
  it("numbers prose sentences and locks code-built lines", () => {
    const paras = answerUnits(`${ANSWER}\n\n_Data as of 1 Oct._`);
    const s = numberedSentences(paras);
    expect(Object.keys(s)).toEqual(["S1", "S2", "S3", "S4", "S5"]);
    expect(s["S5"]).toMatch(/^Window:/);
    expect(paras.flat().find((u) => u.id === "S5")!.locked).toBe(true);
    expect(paras.flat().at(-1)).toMatchObject({ id: null, locked: true });
  });

  it("parses each issue's probability and its most likely sentence", () => {
    const sents = numberedSentences(answerUnits(ANSWER));
    const scores = parseIssueScores(jevReply({ internal_jargon: { p: 0.91, at: "S3", sp: 0.8 } }).answers, sents, ISSUE_DEFINITIONS.issues);
    const j = scores.find((x) => x.issue === "internal_jargon")!;
    expect(j).toMatchObject({ p: 0.91, sentence: "S3", sentenceP: 0.8, text: "This was computed directly from raw order line records." });
    expect(scores.find((x) => x.issue === "non_answer")!.sentence).toBeNull();
  });

  it("a drop is safe only for a confident pointer, not S1, not a code line, losing no figure", () => {
    const paras = answerUnits(ANSWER);
    const base = { issue: "internal_jargon", p: 0.9, threshold: 0.8, action: "drop" as const, sentenceP: 0.9, text: "" };
    const res = result();
    expect(dropSafety({ ...base, sentence: "S3" }, paras, res, 0.6)).toEqual({ safe: true });
    expect(dropSafety({ ...base, sentence: "S4" }, paras, res, 0.6)).toEqual({ safe: true }); // ₹1.30L is also in S2
    expect(dropSafety({ ...base, sentence: "S1" }, paras, res, 0.6)).toMatchObject({ safe: false, why: "first sentence" });
    expect(dropSafety({ ...base, sentence: "S5" }, paras, res, 0.6)).toMatchObject({ safe: false, why: "code-built line" });
    expect(dropSafety({ ...base, sentence: "S3", sentenceP: 0.4 }, paras, res, 0.6)).toMatchObject({ safe: false });
    expect(dropSafety({ ...base, sentence: "S2" }, paras, res, 0.6)).toMatchObject({ safe: false, why: expect.stringMatching(/figure stated nowhere else/) });
    expect(dropSafety({ ...base, action: "revise", sentence: "S3" }, paras, res, 0.6)).toMatchObject({ safe: false });
  });

  it("a revision is refused when it changes a code line or adds a figure", () => {
    expect(revisionAcceptable(ANSWER, ANSWER.replace("This was computed directly from raw order line records. ", ""), {})).toEqual({ ok: true });
    expect(revisionAcceptable(ANSWER, ANSWER.replace("Window: 1 – 30 Sep", "Window: 2 – 30 Sep"), {})).toMatchObject({ ok: false, why: "code-built lines changed" });
    expect(revisionAcceptable(ANSWER, ANSWER.replace("to defend", "to recover up to ₹91.9K and defend"), {})).toMatchObject({ ok: false, why: expect.stringMatching(/new figures/) });
    expect(revisionAcceptable(ANSWER, "", {})).toMatchObject({ ok: false });
  });
});

describe("shadow", () => {
  it("records the flags (issue, probability, sentence) and changes nothing", async () => {
    const ask = fakeAsk(jevReply({ internal_jargon: { p: 0.91, at: "S3" }, advice_missing_data: { p: 0.86, at: "S4" } }));
    const inp = input();
    const out = await runIssueCheck(inp, { ask });
    expect(out.result).toBe(inp.result);
    expect(out.result.answer).toBe(ANSWER);
    expect(out.record).toMatchObject({ mode: "shadow", outcome: "flagged", version: ISSUE_DEFINITIONS.version });
    expect(out.record.flags.map((f) => [f.issue, f.p, f.sentence, f.applied])).toEqual([
      ["internal_jargon", 0.91, "S3", "logged"],
      ["advice_missing_data", 0.86, "S4", "logged"],
    ]);
    expect(out.record.scores!["non_answer"]).toBe(0.05);
    // the ledger row carries the flags
    expect(out.usage).toHaveLength(1);
    expect(out.usage[0]!.node).toBe("issue-check");
    expect(JSON.parse(out.usage[0]!.thoughtSummary!).flags).toEqual([
      { issue: "internal_jargon", p: 0.91, s: "S3", sp: 0.9 },
      { issue: "advice_missing_data", p: 0.86, s: "S4", sp: 0.9 },
    ]);
    expect(out.record.cents).toBeCloseTo(0.0323, 3);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("a clean answer is recorded as clean", async () => {
    const out = await runIssueCheck(input(), { ask: fakeAsk(jevReply({})) });
    expect(out.record.outcome).toBe("clean");
    expect(out.record.flags).toEqual([]);
  });

  it("the request sends the numbered sentences, the executed results and the brand's missing data", async () => {
    const ask = fakeAsk(jevReply({}));
    await runIssueCheck(input(), { ask });
    const [state, qs, node] = ask.mock.calls[0]!;
    expect(node).toBe("issue-check");
    const st = state as Record<string, Record<string, unknown>>;
    expect(Object.keys(st["answer_sentences"]!)).toHaveLength(5);
    expect(st["executed_results"]!["metric_calls"]).toBeDefined();
    expect(String(st["brand_context"]!["data_the_brand_does_NOT_have"])).toMatch(/stock levels/);
    const q = qs as Record<string, { type: string; criteria?: Record<string, unknown> }>;
    expect(q["internal_jargon"]!.type).toBe("noul");
    expect(Object.keys(q["internal_jargon__where"]!.criteria!)).toEqual(["S1", "S2", "S3", "S4", "S5", "none"]);
  });
});

describe("drop", () => {
  it("removes a safely flagged sentence; S1 and figure-holding sentences stay; log-only issues are recorded", async () => {
    const ask = fakeAsk(
      jevReply({
        internal_jargon: { p: 0.91, at: "S3" },
        window_shift_unstated: { p: 0.9, at: "S1" },
        mislabel: { p: 0.95, at: "S2" },
      }),
    );
    const out = await runIssueCheck(input({ mode: "drop" }), { ask });
    expect(out.result.answer).not.toMatch(/computed directly/);
    expect(out.result.answer).toMatch(/^September net sales were ₹14.60L/);
    expect(out.result.answer).toMatch(/\n\nWindow: 1 – 30 Sep 2026/);
    expect(out.record.outcome).toBe("dropped");
    const by = Object.fromEntries(out.record.flags.map((f) => [f.issue, f]));
    expect(by["internal_jargon"]!.applied).toBe("dropped");
    expect(by["window_shift_unstated"]).toMatchObject({ applied: "kept", why: "revise issue" });
    expect(by["mislabel"]!.applied).toBe("logged");
    expect(ask).toHaveBeenCalledTimes(1); // drop mode never revises
  });

  it("a dropped close is replaced by a grounded one, never left empty", async () => {
    const out = await runIssueCheck(input({ mode: "drop" }), { ask: fakeAsk(jevReply({ advice_missing_data: { p: 0.9, at: "S4" } })) });
    expect(out.result.answer).not.toMatch(/Stock the fast-moving/);
    expect(out.result.answer).toMatch(/Next, ask: "Which products drove the returning growth\?"/);
    // the close goes before the code-built Window line
    expect(out.result.answer.trim().split("\n\n").at(-1)).toMatch(/^Window:/);
  });

  it("nothing safe to drop: the answer is unchanged and the flag is kept with its reason", async () => {
    const inp = input({ mode: "drop" });
    const out = await runIssueCheck(inp, { ask: fakeAsk(jevReply({ invented_specifics: { p: 0.9, at: "S2" } })) });
    expect(out.result).toBe(inp.result);
    expect(out.record.outcome).toBe("flagged");
    expect(out.record.flags[0]).toMatchObject({ issue: "invented_specifics", applied: "kept", why: expect.stringMatching(/figure stated nowhere else/) });
  });
});

describe("revise", () => {
  const REVISED = ANSWER.replace("Returning customers grew 23.0% to ₹1.30L.", "Returning customers grew 23.0% to ₹1.30L; part of August's figure is a change of data source.");

  it("one revision pass for what a drop cannot fix, accepted after one clean re-check", async () => {
    const ask = fakeAsk(
      jevReply({ internal_jargon: { p: 0.91, at: "S3" }, rca_source_change: { p: 0.8, at: "S2" } }),
      jevReply({}, ["rca_source_change"]),
    );
    const revise = vi.fn(async (prompt: string) => {
      expect(prompt).toMatch(/\[S2\] "Returning customers grew/);
      expect(prompt).toMatch(/issue rca_source_change/);
      expect(prompt).not.toMatch(/\[S3\]/); // S3 was dropped first
      return { text: REVISED.replace("This was computed directly from raw order line records. ", ""), usage: { node: "issue-revise", model: "gemini-3.8-flash", promptTokens: 3000, outputTokens: 300, thoughtTokens: 200, cachedTokens: 0, totalTokens: 3500 } };
    });
    const out = await runIssueCheck(input({ mode: "revise" }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]![2]).toBe("issue-recheck");
    expect(Object.keys(ask.mock.calls[1]![1] as object)).toEqual(["rca_source_change", "rca_source_change__where"]);
    expect(out.record.outcome).toBe("revised");
    expect(out.record.revision).toMatchObject({ accepted: true });
    expect(out.result.answer).toMatch(/change of data source/);
    expect(out.usage.map((u) => u.node)).toEqual(["issue-check", "issue-revise", "issue-recheck"]);
  });

  it("still flagged on the re-check: the revision is dropped, the dropped answer ships — and no second pass", async () => {
    const ask = fakeAsk(
      jevReply({ internal_jargon: { p: 0.91, at: "S3" }, rca_source_change: { p: 0.8, at: "S2" } }),
      jevReply({ rca_source_change: { p: 0.77, at: "S2" } }, ["rca_source_change"]),
    );
    const revise = vi.fn(async () => ({ text: REVISED }));
    const out = await runIssueCheck(input({ mode: "revise" }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(out.record).toMatchObject({ outcome: "revise-rejected", revision: { accepted: false, why: "still flagged: rca_source_change" } });
    expect(out.result.answer).not.toMatch(/change of data source/);
    expect(out.result.answer).not.toMatch(/computed directly/); // the safe drop still applies
  });

  it("a revision that invents a figure is refused without a re-check", async () => {
    const ask = fakeAsk(jevReply({ non_answer: { p: 0.9 } }));
    const revise = vi.fn(async () => ({ text: ANSWER.replace("to defend", "to recover up to ₹91.9K and defend") }));
    const out = await runIssueCheck(input({ mode: "revise" }), { ask, revise });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(out.record).toMatchObject({ outcome: "revise-rejected", revision: { accepted: false, why: expect.stringMatching(/new figures/) } });
    expect(out.result.answer).toBe(ANSWER);
  });

  it("no revision past the budget or near the deadline — the drops still apply", async () => {
    const hits = { internal_jargon: { p: 0.91, at: "S3" }, rca_source_change: { p: 0.8, at: "S2" } };
    const revise = vi.fn();
    const budget = await runIssueCheck(input({ mode: "revise", spentCents: 14 }), { ask: fakeAsk(jevReply(hits)), revise });
    expect(budget.record.revision).toMatchObject({ accepted: false, skipped: expect.stringMatching(/^budget/) });
    expect(budget.result.answer).not.toMatch(/computed directly/);
    const late = await runIssueCheck(input({ mode: "revise", clock: { elapsedMs: 160_000, budgetMs: 180_000 } }), { ask: fakeAsk(jevReply(hits)), revise });
    expect(late.record.revision).toMatchObject({ skipped: "near the deadline" });
    expect(revise).not.toHaveBeenCalled();
  });
});

describe("skips", () => {
  beforeEach(() => {
    process.env.TYPESAFE_API_KEY = "test-key-not-real";
    resetJevBreaker();
  });
  afterEach(() => {
    delete process.env.TYPESAFE_API_KEY;
    resetJevBreaker();
  });

  it("refusal, board, alert and edit turns are not read", () => {
    const ok = GATHERED;
    expect(turnSkipReason({ gathered: ok })).toBeNull();
    expect(turnSkipReason({ gathered: ok, editTarget: { kind: "tile" } })).toBe("edit turn");
    expect(turnSkipReason({ gathered: ok, tilePlan: { metricCalls: [] } })).toBe("edit turn");
    expect(turnSkipReason({ gathered: ok, destination: "board" })).toBe("board turn");
    expect(turnSkipReason({ gathered: ok, proposal: true })).toBe("board turn");
    expect(turnSkipReason({ gathered: ok, source: "board-tile" })).toBe("board turn");
    expect(turnSkipReason({ gathered: ok, destination: "pulse" })).toBe("alert turn");
    expect(turnSkipReason({ gathered: [{ status: "NOT_COMPUTABLE" }] })).toBe("refusal or capability answer");
    expect(turnSkipReason({ gathered: [] })).toBe("refusal or capability answer");
    expect(turnSkipReason({ gathered: ok, failed: true })).toBe("failed answer");
  });

  it("off, a skipped turn, past the budget, near the deadline: no Jev call, the answer unchanged", async () => {
    for (const [over, why] of [
      [{ mode: "off" }, "off"],
      [{ turnSkip: "board turn" }, "board turn"],
      [{ spentCents: 15 }, /^budget/],
      [{ clock: { elapsedMs: 176_000, budgetMs: 180_000 } }, "near the deadline"],
    ] as [Partial<IssueCheckInput>, string | RegExp][]) {
      const ask = fakeAsk(jevReply({ internal_jargon: { p: 0.99, at: "S3" } }));
      const inp = input({ mode: "drop", ...over });
      const out = await runIssueCheck(inp, { ask });
      expect(ask).not.toHaveBeenCalled();
      expect(out.result).toBe(inp.result);
      expect(out.record.outcome).toBe("skipped");
      if (typeof why === "string") expect(out.record.skipped).toBe(why);
      else expect(out.record.skipped).toMatch(why);
      expect(out.usage).toEqual([]);
    }
  });

  it("no key: skipped as no-key", () => {
    delete process.env.TYPESAFE_API_KEY;
    expect(issueCheckSkip(input())).toBe("no-key");
  });
});

describe("the breaker (real client, fetch stubbed — no live call)", () => {
  beforeEach(() => {
    process.env.TYPESAFE_API_KEY = "test-key-not-real";
    resetJevBreaker();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.TYPESAFE_API_KEY;
    resetJevBreaker();
  });

  it("a failed call opens the breaker, leaves an issue-check-failed row, and the next answer skips Jev", async () => {
    const fetchMock = vi.fn(async () => new Response("upstream down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const first = await runIssueCheck(input({ mode: "drop" }));
    expect(first.record.outcome).toBe("failed");
    expect(first.result.answer).toBe(ANSWER);
    expect(first.usage).toEqual([expect.objectContaining({ node: "issue-check-failed", promptTokens: 0 })]);
    expect(jevHealth().open).toBe(true);

    const second = await runIssueCheck(input({ mode: "drop" }));
    expect(second.record).toMatchObject({ outcome: "skipped", skipped: "breaker-open" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("breaker open before the check: skipped, nothing sent", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    openJevBreakerForTests();
    const out = await runIssueCheck(input());
    expect(out.record).toMatchObject({ outcome: "skipped", skipped: "breaker-open" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a good reply closes the breaker and is read through the real client", async () => {
    const reply = jevReply({ internal_jargon: { p: 0.92, at: "S3" } });
    const fetchMock = vi.fn(async (_url: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("jev-1.13.0");
      expect(init?.headers?.["Authorization"]).toBe("Bearer test-key-not-real");
      return new Response(JSON.stringify({ model: "jev-1.13.0", answers: reply.answers, usage: { input_tokens: 7746 } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const out = await runIssueCheck(input({ mode: "drop" }));
    expect(out.record.outcome).toBe("dropped");
    expect(out.usage[0]).toMatchObject({ node: "issue-check", model: "jev-1.13.0", promptTokens: 7746 });
    expect(jevHealth()).toMatchObject({ failures: 0, open: false });
  });
});
