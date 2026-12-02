/**
 * Fix 4 of the PilotStore Ask root-cause trace (6-Oct-2026): the correction loop
 * forces correctness. Replayed offline on the round-6 / batch-5 answers whose
 * defects were "check skipped", "log-only", "revision rejected / failed /
 * introduced it" or "Jev below cut-off" (d2c `Claude outputs/ask-root-cause/
 * defects.csv`). Jev and Gemini are mocked: each test replays the flags Jev
 * gave (or would give, where the check was skipped) and a revision reply.
 *
 * What changed (rulebook.ts runRulebook):
 *   1. whole-answer revision: every unit, every flag with its evidence, the
 *      executed facts with the investigation digest — edits by unit id;
 *   2. per-rule / per-unit acceptance replaces "fewer routed rules fire";
 *   3. a flag on a code-built line rebuilds that line in code (or drops it),
 *      never rejecting the whole revision;
 *   4. one retry round — at most two revision calls;
 *   5. ASK_CORRECTION_BUDGET_CENTS (default 3¢), not the question budget;
 *   6. answer+planner: the replan adds code-built required companions; the
 *      replanned answer is kept per rule and then corrected;
 *   +  generic_next_step's cut-off 0.85 → 0.45 (round-6 / batch-5 shadow data).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));

import { RULEBOOK, correctionBudgetCents, MAX_REVISION_ROUNDS } from "./rulebook-config.js";
import { FALLBACK_P_NO, FALLBACK_P_YES, FALLBACK_SCHEMA, buildCandidate, fallbackAnswers, fallbackPrompt, judgeEdits, parseRuleScores, parseEdits, priorWindow, requiredCompanions, rulebookState, runRulebook, scoresFromRecord, staleWindowFindings, tableOrder, type CodeLineRebuilder, type RuleScore, type RulebookInput } from "./rulebook.js";
import { answerUnits } from "./issue-check.js";
import type { JevAnswer, JevQuestion } from "./jev-client.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";

// ── mocks ────────────────────────────────────────────────────────────────────

const ALL = RULEBOOK.rules.map((r) => r.id);
type Hits = Record<string, { p: number; at?: string }>;
function reply(hits: Hits) {
  const answers: Record<string, JevAnswer> = {};
  for (const k of ALL) {
    answers[k] = { noul: hits[k]?.p ?? 0.05 };
    answers[`${k}__where`] = { probabilities: hits[k]?.at ? { [hits[k]!.at!]: 0.9, none: 0.1 } : { none: 0.95 } };
  }
  return { answers, ms: 400, usage: { node: "rulebook-check", model: "jev-1.13.0", promptTokens: 9000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 9000 } };
}
/** askJev answering each call from the next reply; the answer it read is recorded. */
function jev(...replies: Hits[]) {
  const seen: { node: string; sentences: Record<string, string> }[] = [];
  const ask = vi.fn(async (state: Record<string, unknown>, questions: Record<string, JevQuestion>, node: string) => {
    seen.push({ node, sentences: state.answer_sentences as Record<string, string> });
    const r = reply(replies[Math.min(seen.length - 1, replies.length - 1)]!);
    return { ...r, answers: Object.fromEntries(Object.entries(r.answers).filter(([k]) => k in questions)), usage: { ...r.usage, node } };
  });
  return { ask: ask as never, seen };
}
const reviseUsage = { node: "rulebook-revise", model: "gemini-3.6-flash", promptTokens: 9000, outputTokens: 500, thoughtTokens: 0, cachedTokens: 0, totalTokens: 9500 };
const edits = (e: Record<string, string>) => JSON.stringify({ edits: Object.entries(e).map(([id, text]) => ({ id, text })) });
/** A Gemini revise mock answering each call from the next reply ("503" throws). */
function gemini(...replies: (Record<string, string> | "503")[]) {
  let n = 0;
  return vi.fn(async (_prompt: string) => {
    const r = replies[Math.min(n++, replies.length - 1)]!;
    if (r === "503") throw new Error("503 UNAVAILABLE");
    return { text: edits(r), usage: reviseUsage };
  });
}
const promptOf = (m: ReturnType<typeof gemini>, i = 0) => (m.mock.calls[i] as unknown as [string])[0];

const ok = (call: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ call, status: "ok", label: String(call.metric ?? "derived"), ...extra }) as unknown as MetricResult;
const res = (answer: string, tableData: Record<string, unknown>[] | null = null) => ({ answer, tableData, chartData: null, supportingData: null, followUps: [] }) as unknown as AskResult;

function input(question: string, answer: string, gathered: MetricResult[], over: Partial<RulebookInput> = {}): RulebookInput {
  return {
    mode: "answer",
    phase: "first",
    question,
    result: res(answer),
    gathered,
    plan: { intent: "question", metricCalls: gathered.map((g) => g.call) },
    dataSnapshot: null,
    caps: null,
    edge: "2026-10-01",
    spentCents: 5,
    budgetCents: 15,
    clock: { elapsedMs: 60_000, idleMs: 5_000, budgetMs: 180_000 },
    turnSkip: null,
    ...over,
  };
}

afterEach(() => {
  delete process.env.ASK_CORRECTION_BUDGET_CENTS;
});

// ── the answers (as round 6 / batch 5 shipped them, or their pre-revision drafts) ──

const DATA_AS_OF = "_Data as of 1 Oct (synced 2 Oct 08:53); anything after that is not synced yet, so it is not counted (it is not zero)._";

const S4_R6 = [
  "Over the last 30 days (2 Sep – 1 Oct 2026), repeat customer share of identified sales was 8.05%, generating ₹1.20L. Fresh customers drove the remaining 91.95% (₹13.67L) of the ₹14.86L in total identified sales (customer status is measured within synced order history). To lift repeat share, test a targeted second-purchase incentive triggered on key entry products around day 10.",
  "Counted as: Repeat-customer share of sales (%) per total — new vs returning by customer-day — a customer's sales on a day are new on their first day of buying and returning on any later day (two orders on one day are one visit).",
  "Window: all history.",
  "Convention: discounts and sales are ex-GST; customer figures (new vs returning, first and repeat orders) count identified customers only — guest orders excluded.",
  DATA_AS_OF,
].join("\n\n");
// S1 headline · S2 fresh share · S3 invented advice · S4 Counted as (locked) · S5 Window (locked) · S6 Convention (locked)
const S4_CALLS = [
  ok({ table: "v4_input_metrics", metric: "repeat_customer_share", dateRange: { lastNDays: 30 } }, { value: 8.05 }),
  ok(
    { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: { lastNDays: 30 } },
    { series: [{ customer_type: "Fresh", identified_sales: 1367000 }, { customer_type: "Repeat", identified_sales: 120000 }], window: { start: "2026-09-02", end: "2026-10-01" } },
  ),
];

const J5_DRAFT = [
  "Across all history to 1 Oct 2026, the top 5 codes by average 60-day spend are DIY250 (₹2,036.80; 7 customers), GG100 (₹1,584.15; 324 customers), PILOTSTORE100 (₹1,429.58; 8 customers), Rakhi150 (₹1,375.42; 5 customers) and August100 (₹1,227.25; 114 customers). GG100 generated the highest total 60-day sales volume at ₹5.13L, compared to non-discounted baseline customers who averaged ₹493.92. Prioritise GG100 acquisition campaigns this week to acquire high-LTV cohorts driving the ₹5.13L 60-day revenue pool. Ranked by avg 60d spend per customer, slowest first; only codes with at least 30 customers are ranked.",
  "Convention: discounts and sales are ex-GST; day gaps are calendar days.",
].join("\n\n");
const J5_CALLS = [
  ok(
    { table: "derived", derived: { name: "spend_60d_by_first_code" } },
    {
      series: [
        { code: "DIY250", avg_60d_spend: 2036.8, customers: 7 },
        { code: "GG100", avg_60d_spend: 1584.15, customers: 324, total_60d_spend: 513000 },
        { code: "August100", avg_60d_spend: 1227.25, customers: 114 },
        { code: "(none)", avg_60d_spend: 493.92, customers: 6107 },
      ],
    },
  ),
];

const R1_R6 = [
  "SKU Net Sales (₹) overall over 2026-09-25 → 2026-10-01 was WITHIN its normal range: ₹4.2L vs expected ₹3.8L (+9.4%; noise band ±14.4%). The net sales increase of ₹35.8K (+9.4% to ₹4.15L across 955 bills) was driven by higher order volume (+12.6% bills from 848), while average bill value was ₹435 (-2.8% from ₹448). Category growth was led by Socks (+₹18.0K to ₹18.1K), followed by Jigsaw Puzzle (+₹8.5K) and DIY kit (+₹8.3K). This week, feature top-performing mid-price items like Socks - Sushi and Jigsaw Puzzle - Van Gogh Starry Night on homepage banners to maintain order volume momentum.",
  "Window: 25 Sep – 1 Oct 2026 (7 days ending on the latest data day), compared with 18 – 24 Sep 2026.",
  "Offsets: DIY Block Set −₹10.6K (product family), Bottle −₹8.6K (category) and 700-1499 −₹8.1K (price band) moved against the rise.",
  DATA_AS_OF,
].join("\n\n");
const R1_CALLS = [
  ok({ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 } }, { value: 415000, window: { start: "2026-09-25", end: "2026-10-01" } }),
  ok({ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }, { value: 379200, window: { start: "2026-09-18", end: "2026-09-24" } }),
  ok({ table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7 } }, { value: 955 }),
  ok({ table: "v4_trading_day", metric: "avg_bill_value", dateRange: { lastNDays: 7 } }, { value: 435 }),
];

const S1_R6 = [
  "Over the last 7 days (up to 1 Oct 2026), 1 unit was sold across the tracked DIY Block Set SKUs, down by 5 units from 6 units sold in the prior week (18–24 Sep 2026). Sales were led by DIY Block Set Anime with 1 unit (down from 5 last week), while DIY Block Set Wood dropped from 1 unit to 0 units.",
  "'DIY block' matched 8 products — showing the top 5 of 8 by match score, plus their combined total, so I've shown each and the total — tell me if you meant just one.",
  "Window: 25 Sep – 1 Oct 2026 (7 days ending on the latest data day), compared with 18 – 24 Sep 2026.",
].join("\n\n");
const S1_CALLS = [ok({ table: "sales_sku_day", metric: "sku_units", dateRange: { lastNDays: 7 } }, { value: 1 }), ok({ table: "sales_sku_day", metric: "sku_units", dateRange: { lastNDays: 7, offsetDays: 7 } }, { value: 6 })];

const J18_B5 = [
  "Across all history (to 1 Oct 2026), 8,746 of 9,214 total acquired customers (94.9%) never placed a second order. Categories with the highest customer loss rates include Hair Accessories (98.0% loss rate, 50 of 51 customers lost), Stationary (97.6% loss rate, 41 of 42 lost), and Fridge Magnets (95.4% loss rate, 41 of 43 lost). To improve customer retention, trigger automated bounce-back offers within 30 days of first-order fulfillment for entry impulse categories.",
  "Counted as: one category per customer — the category of their first order's largest line, so a first order with several categories counts once.",
].join("\n\n");
const J18_CALLS = [
  ok(
    { table: "customer_facts", metric: "repeat_rate", dimension: ["first_order_category"] },
    { series: [{ first_order_category: "mugs", repeat_rate: 10.64, customers: 47 }, { first_order_category: "Hair Accessories", repeat_rate: 1.96, customers: 51 }, { first_order_category: "DIY kit", repeat_rate: 5.18, customers: 4308 }] },
  ),
  ok({ table: "customer_facts", metric: "customer_count", dimension: ["first_order_category"] }, { series: [{ first_order_category: "mugs", customer_count: 47 }, { first_order_category: "DIY kit", customer_count: 4308 }] }),
];

const PO_R6 = [
  "As of 1 October 2026, PilotStore received 955 orders over the last 7 days (25 September to 1 October 2026). This figure reflects all completed orders recorded in the fact_order table for the trailing 7-day window. Review the prepaid vs COD payment mix for these 955 orders to confirm checkout conversion stability across GoKwik and standard channels.",
  "Window: 25 Sep – 1 Oct 2026 (7 days ending on the latest data day).",
].join("\n\n");
const PO_CALLS = [ok({ table: "fact_order", metric: "orders", dateRange: { lastNDays: 7 } }, { value: 955, window: { start: "2026-09-25", end: "2026-10-01" } })];

const PM_R6 = [
  "In September 2026, net sales reached ₹14.60L, down 1.7% (−₹25.0K) compared to ₹14.85L in August 2026. Review category sales performance and product drop performance this week to locate which product lines drove the ₹25.0K shortfall.",
  "Window: 1 – 30 Sep 2026 (September 2026, the last full month), compared with 1 – 31 Aug 2026.",
].join("\n\n");
const PM_CALLS = [ok({ table: "v4_trading_day", metric: "net_sales", dateRange: { calendarMonths: 1 } }, { value: 1460000 }), ok({ table: "v4_trading_day", metric: "net_sales", dateRange: { calendarMonths: 1, offsetMonths: 1 } }, { value: 1485000 })];

const S5_R6 = [
  "As of 1 Oct 2026, September 2026 launches show fast early traction: Glass Tumbler - Cherry Daisy (launched 27 Sep) sold 6 units (₹1.8K) in its first 5 days, while Glass Tumbler - Affirmation (launched 24 Sep) sold 3 units (₹887) in 8 days. Glass Tumbler - 90's vibe leads overall velocity with 23 units in the last 30 days (308 units total).",
  "Window: all history.",
  "Read as: no window was put on the product launch date — the 13 rows run from 25 Dec 2025 to 27 Sep 2026.",
].join("\n\n");
const S5_CALLS = [ok({ table: "derived", derived: { name: "tumbler_launches" } }, { series: [{ product: "Glass Tumbler - Cherry Daisy", units: 6 }, { product: "Glass Tumbler - Affirmation", units: 3 }] })];

const R3_B5 = [
  "SKU Net Sales for 1 Sep – 30 Sep 2026 was ₹70,690 against an expected ₹1.5L (normal range ±279.8%), which is within the normal range. Jigsaw Puzzle category net sales fell 56.5% from ₹1.63L (485 units) in August to ₹70.7K (196 units) in September, a total decline of ₹91.9K. The largest fall was Jigsaw Puzzle Chibi CP (-₹79.4K).",
  "Window: 1 – 30 Sep 2026, compared with 1 – 31 Aug 2026.",
].join("\n\n");
const R3_CALLS = [
  ok({ table: "order_lines", metric: "category_sales", dateRange: { start: "2026-09-01", end: "2026-09-30" } }, { value: 70690 }),
  ok({ table: "order_lines", metric: "category_sales", dateRange: { start: "2026-08-01", end: "2026-08-31" } }, { value: 162590 }),
];

// ── 1. whole-answer revision ────────────────────────────────────────────────

describe("fix 4 — the revision sees the whole answer, the facts and every flag", () => {
  it("r6 j5: the prompt carries every unit, every routed flag with its evidence, the log-route notes, and the executed rows", async () => {
    const { ask } = jev({ minimum_base: { p: 0.83, at: "S4" }, fewer_items: { p: 0.75, at: "table" }, unstated_reading: { p: 0.52, at: "S3" } }, {});
    const revise = gemini({ S1: "Among codes with at least 30 customers, GG100 brings the highest 60-day spend: ₹1,584.15 per customer across 324 customers, against ₹493.92 for customers with no code." });
    await runRulebook(input("Which discount code brings customers who spend the most in their first 60 days, not just on the first order?", J5_DRAFT, J5_CALLS), { ask, revise });
    const p = promptOf(revise);
    expect(p).toContain("S1: Across all history");
    expect(p).toContain("S3: Prioritise GG100");
    expect(p).toContain("S4 (LOCKED: built by code): Ranked by");
    expect(p).toMatch(/\[S4, LOCKED\] rule minimum_base/);
    expect(p).toMatch(/\[the table\] rule fewer_items/);
    expect(p).toContain("ALSO NOTED");
    expect(p).toContain("rule unstated_reading");
    expect(p).toContain("FACTS");
    expect(p).toContain("493.92"); // the executed rows, not just the answer
  });

  it("r6 r1: the facts carry the investigation digest with its lever and event readings", async () => {
    const inv = {
      window: "2026-09-25 → 2026-10-01 vs 2026-09-18 → 2026-09-24",
      totalDelta: { current: 415000, prior: 379200, delta: 35800, pctChange: 9.4 },
      dimensionsScanned: [{ dimension: "category", materiality: 0.6, topContributors: [{ key: "Socks", current: 18132, prior: 152, delta: 17980, shareOfDelta: 0.5 }] }],
      levers: [{ member: { dimension: "category", key: "Socks" }, reading: "launched", volume: { daysSoldPrior: 1, daysSoldCurrent: 7, daysPrior: 7, daysCurrent: 7 } }],
      events: [{ name: "Navratri 2026", verdict: "cannot-tell", asked: false }],
    } as never;
    const { ask } = jev({ internal_jargon: { p: 0.9, at: "S1" } }, {});
    const revise = gemini({ S1: "Net sales rose 9.4% to ₹4.15L last week, which is within the normal week-to-week range." });
    await runRulebook(input("Why did net sales go up last week compared with the week before?", R1_R6, R1_CALLS, { investigation: inv }), { ask, revise });
    const p = promptOf(revise);
    expect(p).toContain('"investigation"');
    expect(p).toContain('"levers"');
    expect(p).toContain('"event_effects"');
    expect(p).toContain("Navratri 2026");
  });
});

// ── 2. per-rule acceptance ──────────────────────────────────────────────────

describe("fix 4 — acceptance per rule and per unit, not 'fewer rules overall'", () => {
  it("r6 j5: the 'Ranked by' line is code-built and locked — a revision cannot turn 'slowest first' into 'fastest first'", async () => {
    // round 6: minimum_base pointed at S4; the revision rewrote S4 ("fastest first", "GGInv30 and GGIPV are included") and was kept on 1 → 0 flags
    expect(answerUnits(J5_DRAFT).flat().find((u) => u.text.startsWith("Ranked by"))?.locked).toBe(true);
    const { ask } = jev({ minimum_base: { p: 0.83, at: "S4" } }, {});
    const revise = gemini({
      S1: "Among codes with at least 30 customers, GG100 brings the highest 60-day spend: ₹1,584.15 per customer across 324 customers, against ₹493.92 for customers with no code; DIY250 (₹2,036.80) has only 7 customers.",
      S4: "Ranked by avg 60d spend per customer, fastest first; small-base codes like GGInv30 and GGIPV are included.",
    });
    const out = await runRulebook(input("Which discount code brings customers who spend the most in their first 60 days, not just on the first order?", J5_DRAFT, J5_CALLS), { ask, revise });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).toContain("GG100 brings the highest 60-day spend");
    expect(out.result.answer).toContain("slowest first");
    expect(out.result.answer).not.toContain("fastest first");
    expect(out.result.answer).not.toContain("GGInv30");
  });

  it("an edit that makes a new rule fire is undone; the edit that fixed its rule is kept (b5 s2)", async () => {
    const S2_B5 = [
      "Over the last 30 days (2 Sep 2026 to 1 Oct 2026), the average order value for orders placed on the web channel is ₹456 (excluding tax). To raise basket values, test multi-buy bundle offers on core gifting categories like DIY block sets.",
      "Window: 2 Sep – 1 Oct 2026 (30 days ending on the latest data day).",
    ].join("\n\n");
    const calls = [ok({ table: "order_facts", metric: "avg_order_value", dateRange: { lastNDays: 30 }, filters: [{ column: "store_id", op: "eq", value: "web" }] }, { value: 456 })];
    const { ask, seen } = jev(
      { generic_next_step: { p: 0.85, at: "S2" } },
      // the re-check: the advice is fixed, but the rewritten S1 now carries an unsupported label
      { unsupported_label: { p: 0.8, at: "S1" } },
      {},
    );
    const revise = gemini({
      S1: "Over the last 30 days, the average order value on the web channel, the store's best channel, is ₹456 (excluding tax).",
      S2: "Want the same figure split by payment method?",
    });
    const out = await runRulebook(input("What is the average order value for orders placed on the web channel?", S2_B5, calls), { ask, revise });
    expect(out.record.revision?.rounds?.[0]).toMatchObject({ kept: ["S2"], fixed: ["generic_next_step"], worse: ["unsupported_label"] });
    expect(out.result.answer).toContain("is ₹456 (excluding tax).");
    expect(out.result.answer).not.toContain("best channel");
    expect(out.result.answer).toContain("split by payment method");
    expect(out.result.answer).not.toContain("multi-buy");
    // the merged answer was re-scored once more, so the record reflects what ships
    expect(seen.map((s) => s.node)).toEqual(["rulebook-check", "rulebook-recheck", "rulebook-recheck"]);
    expect(revise).toHaveBeenCalledTimes(1);
  });

  it("r6 s2: a revision may not delete a unit no flag points at (the answer's only action was lost)", async () => {
    const ans = "AOV on the web channel was ₹456 over the last 30 days. Next, ask how this compares with August.\n\nWindow: 2 Sep – 1 Oct 2026.";
    const { ask } = jev({ advice_follows_lever: { p: 0.53, at: "S1" } }, {});
    const revise = gemini({ S1: "AOV on the web channel was ₹456 over the last 30 days.", S2: "" });
    const out = await runRulebook(input("What is the AOV on the web channel?", ans, [ok({ table: "order_facts", metric: "avg_order_value" }, { value: 456 })]), { ask, revise });
    expect(out.result.answer).toContain("Next, ask how this compares with August.");
    expect(out.record.revision?.rounds?.[0]?.undone).toContainEqual({ id: "S2", kept: false, why: "removes a unit no flag points at" });
  });

  it("judgeEdits: a rise on an edited unit past the slack is worse; a small rise is noise", () => {
    const paras = answerUnits("A ₹1. B ₹2.");
    const cand = buildCandidate(paras, new Map([["S2", "B ₹2 again."]]));
    const s = (rule: string, p: number, at: string | null, flagged = p >= 0.5): RuleScore => ({ rule, route: "answer", p, threshold: 0.5, flagged, sentence: at, sentenceP: 0.9, evidence: "" });
    expect(judgeEdits([s("mislabel", 0.6, "S2")], [s("mislabel", 0.65, "S2")], cand, new Set(["S2"])).revert.get("S2")).toMatch(/no better/);
    expect(judgeEdits([s("mislabel", 0.6, "S2")], [s("mislabel", 0.8, "S2")], cand, new Set(["S2"])).revert.get("S2")).toMatch(/rose/);
    expect(judgeEdits([s("mislabel", 0.6, "S2")], [s("mislabel", 0.2, "S2")], cand, new Set(["S2"])).revert.size).toBe(0);
    // live j18: a rule that fired elsewhere and now fires on the edit (a false "the table lists all 112") — made worse wins
    expect(judgeEdits([s("internal_inconsistency", 0.7, "S1"), s("answer_first", 0.62, "S2")], [s("internal_inconsistency", 0.72, "S2")], cand, new Set(["S2"])).revert.get("S2")).toMatch(/moved onto it from S1/);
    // a rule firing on a unit nobody edited is not blamed on an edit
    expect(judgeEdits([], [s("mislabel", 0.9, "S1")], cand, new Set(["S2"])).revert.size).toBe(0);
  });
});

// ── 3. code-built lines ──────────────────────────────────────────────────────

describe("fix 4 — a flag on a code-built line rebuilds the line, never rejects the revision", () => {
  it("r6 s4: invented advice + brand_vocabulary on 'Counted as' + mislabel on 'Window: all history' — all three fixed in one round", async () => {
    // round 6: rejected as "code-built lines changed"; the invented "around day 10" shipped
    const { ask } = jev({ invented_specifics: { p: 0.89, at: "S3" }, brand_vocabulary: { p: 0.8, at: "S4" }, mislabel: { p: 0.9, at: "S5" } }, {});
    const revise = gemini({
      S3: "Next, ask which first products your 8.05% of repeat sales came from.",
      S4: "Counted as: something the model wrote.", // a locked line: ignored
    });
    const rebuild: CodeLineRebuilder = vi.fn((prefix: string) =>
      prefix === "Counted as:"
        ? ["Counted as: repeat share of sales — a customer's sales on a day are new on their first day of buying and returning on any later day."]
        : prefix === "Window:"
          ? ["Window: 2 Sep – 1 Oct 2026 (30 days ending on the latest data day)."]
          : null,
    );
    // brand mode (brand_vocabulary is a brand rule): PilotStore's capabilities
    const caps = { metrics: {}, flags: { has_physical_stores: false } } as never;
    const out = await runRulebook(input("What is the repeat customer share for the last 30 days?", S4_R6, S4_CALLS, { caps }), { ask, revise, rebuildCodeLine: rebuild });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("around day 10");
    expect(out.result.answer).not.toContain("per total");
    expect(out.result.answer).not.toContain("Window: all history");
    expect(out.result.answer).toContain("Window: 2 Sep – 1 Oct 2026");
    expect(out.result.answer).not.toContain("something the model wrote");
    expect(out.record.revision?.rounds?.[0]?.lines).toEqual({ "Counted as:": "rebuilt", "Window:": "rebuilt" });
    // the rebuilder read the REVISED prose, not the code lines
    expect((rebuild as ReturnType<typeof vi.fn>).mock.calls[0]![1]).toContain("which first products");
    expect((rebuild as ReturnType<typeof vi.fn>).mock.calls[0]![1]).not.toContain("Window:");
  });

  it("r6 s5: a code-built line the rows rebuild the same and that still fails after the rounds is dropped", async () => {
    const { ask } = jev({ mislabel: { p: 0.54, at: "S3" } }, { mislabel: { p: 0.54, at: "S3" } });
    const revise = gemini({ S1: "As of 1 Oct 2026, September launches show early traction: Glass Tumbler - Cherry Daisy (launched 27 Sep) sold 6 units (₹1.8K) in its first 5 days, while Glass Tumbler - Affirmation (launched 24 Sep) sold 3 units (₹887) in 8 days." });
    const rebuild: CodeLineRebuilder = (prefix) => (prefix === "Window:" ? ["Window: all history."] : null);
    const out = await runRulebook(input("How are our newly launched glass tumblers performing in terms of units sold?", S5_R6, S5_CALLS), { ask, revise, rebuildCodeLine: rebuild });
    expect(out.result.answer).not.toContain("Window: all history");
    expect(out.record.droppedLines).toEqual(["Window: (mislabel 0.54)"]);
    expect(out.result.answer).toContain("Read as:");
  });

  it("a builder that gives no line now (the prose states it) removes the line", async () => {
    const { ask } = jev({ internal_jargon: { p: 0.8, at: "S4" } }, {});
    const revise = gemini({});
    const rebuild: CodeLineRebuilder = (prefix) => (prefix === "Counted as:" ? [] : null);
    const out = await runRulebook(input("What is the repeat customer share for the last 30 days?", S4_R6, S4_CALLS), { ask, revise, rebuildCodeLine: rebuild });
    expect(out.result.answer).not.toContain("Counted as:");
    expect(out.record.revision?.rounds?.[0]?.lines).toEqual({ "Counted as:": "dropped (the rows give no such line now)" });
  });

  it("Returns / Settling / Ranked by lines are never dropped by a failed rule", async () => {
    const ans = "Refunds were ₹1.2K in September.\n\nReturns: from 5 Aug refunds are made in GoKwik, outside Shopify.";
    const { ask } = jev({ mislabel: { p: 0.9, at: "S2" } }, { mislabel: { p: 0.9, at: "S2" } });
    const out = await runRulebook(input("How much was refunded in September?", ans, [ok({ table: "fact_returns", metric: "refunds" }, { value: 1200 })]), { ask, revise: gemini({}) });
    expect(out.result.answer).toContain("Returns: from 5 Aug");
  });
});

// ── 4. one retry round, never more ───────────────────────────────────────────

describe("fix 4 — one retry round: at most two revision calls", () => {
  it("b5 j18: round 1 does not fix the invented timing, round 2 does, told what was undone", async () => {
    const { ask } = jev(
      { invented_specifics: { p: 0.88, at: "S3" } },
      { invented_specifics: { p: 0.88, at: "S3" } }, // round 1 re-check: no better
      {}, // round 2 re-check: clean
    );
    const revise = gemini(
      { S3: "To improve customer retention, send bounce-back offers soon after the first order for impulse categories." },
      { S3: "Next, ask which products the mugs customers who came back bought first." },
    );
    const out = await runRulebook(input("Which categories lose customers after the first order?", J18_B5, J18_CALLS), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2);
    expect(promptOf(revise, 1)).toContain("A PREVIOUS ATTEMPT was partly undone");
    expect(promptOf(revise, 1)).toContain("no better: invented_specifics");
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("within 30 days");
    expect(out.result.answer).not.toContain("soon after");
    expect(out.result.answer).toContain("Next, ask which products the mugs customers");
    expect(out.record.revision?.rounds).toHaveLength(2);
  });

  it("never a third call, whatever still fires — and a revision that never got better is not shipped", async () => {
    const { ask } = jev({ invented_specifics: { p: 0.88, at: "S3" } });
    const revise = gemini({ S3: "To improve retention, act soon." });
    const out = await runRulebook(input("Which categories lose customers after the first order?", J18_B5, J18_CALLS), { ask, revise });
    expect(MAX_REVISION_ROUNDS).toBe(2);
    expect(revise).toHaveBeenCalledTimes(2);
    expect(out.record.revision?.rounds).toHaveLength(2);
    expect(out.record.outcome).toBe("revise-rejected");
    expect(out.result.answer).not.toContain("act soon");
    // the sentence holds "30", stated nowhere else, so the safe drop may not remove it either: it ships as it was, flagged in the record
    expect(out.result.answer).toBe(J18_B5);
  });

  it("r6 s1: a 503 on the first revision call — the retry round runs (round 6 shipped the slice unrevised)", async () => {
    const { ask } = jev({ internal_jargon: { p: 0.91, at: "S3" } }, {});
    const revise = gemini("503", { S3: "Your question matched 8 products named 'DIY block'; these are the 5 that sold in either week — tell me if you meant one of them." });
    const out = await runRulebook(input("How many DIY block sets did we sell this week compared to last week?", S1_R6, S1_CALLS), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2);
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("match score");
    expect(out.record.revision?.rounds?.[0]?.undone[0]?.why).toMatch(/503/);
  });

  it("an unreadable reply counts as a round; the retry may fix it", async () => {
    const { ask } = jev({ generic_next_step: { p: 0.9, at: "S2" } }, {});
    let n = 0;
    const revise = vi.fn(async () => ({ text: n++ === 0 ? "not json" : edits({ S2: "Want this split by category?" }), usage: reviseUsage }));
    const out = await runRulebook(input("How did last month's net sales compare with the month before?", PM_R6, PM_CALLS), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2);
    expect(out.result.answer).toContain("Want this split by category?");
  });
});

// ── 5. the correction budget ────────────────────────────────────────────────

describe("fix 4 — ASK_CORRECTION_BUDGET_CENTS, separate from the question budget", () => {
  it("defaults to 3¢ and reads the env per call", () => {
    expect(correctionBudgetCents()).toBe(3);
    process.env.ASK_CORRECTION_BUDGET_CENTS = "1.5";
    expect(correctionBudgetCents()).toBe(1.5);
    process.env.ASK_CORRECTION_BUDGET_CENTS = "nonsense";
    expect(correctionBudgetCents()).toBe(3);
  });

  it("r6 r1: a question at 18.97¢ (past its 15¢ budget) is still corrected — the gate jargon opener and the invented banner advice", async () => {
    // round 6: the rulebook was skipped on budget (18.97¢ ≥ 15¢)
    const { ask } = jev({ internal_jargon: { p: 0.85, at: "S1" }, invented_specifics: { p: 0.8, at: "S4" } }, {});
    const revise = gemini({
      S1: "Net sales rose 9.4% to ₹4.15L last week, which is within the normal week-to-week range (expected ₹3.8L).",
      S4: "Next, ask which Socks products carried the +₹18.0K.",
    });
    const out = await runRulebook(input("Why did net sales go up last week compared with the week before?", R1_R6, R1_CALLS, { spentCents: 18.97, budgetCents: 15 }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(1);
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("WITHIN its normal range");
    expect(out.result.answer).not.toContain("homepage banners");
    expect(out.record.correctionCents).toBeLessThanOrEqual(3);
  });

  it("the retry round is skipped when the first round used the correction budget", async () => {
    const { ask } = jev({ invented_specifics: { p: 0.88, at: "S3" } });
    const revise = gemini({ S3: "To improve retention, act soon." });
    const out = await runRulebook(input("Which categories lose customers after the first order?", J18_B5, J18_CALLS, { correctionBudgetCents: 1 }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(1);
    expect(out.record.revision?.skipped).toMatch(/correction budget/);
  });
});

// ── 6. answer+planner: companions, per-rule replan acceptance, then correction ──

describe("fix 4 — answer+planner re-fetches with required companions", () => {
  const additive = (r: { call: MetricResult["call"] }) => !/rate|share|avg/.test(String(r.call.metric));

  it("r6 j18: a ranked rate gets the store-wide baseline (non_answer 0.52 was ignored in arm B)", () => {
    const c = requiredCompanions(J18_CALLS, null, additive);
    expect(c.map((x) => x.call)).toEqual([{ table: "customer_facts", metric: "repeat_rate" }]);
    expect(c[0]!.why).toMatch(/^baseline/);
  });

  it("r6 s4: a share of sales gets the customer-count share beside it", () => {
    const c = requiredCompanions(S4_CALLS, null, additive, 3, (t, m) => (t === "fact_order" && m === "returning_customer_rate") || (t === "v4_customer_day" && m === "identified_customers"));
    expect(c.map((x) => x.call)).toContainEqual({ table: "fact_order", metric: "returning_customer_rate", dateRange: { lastNDays: 30 } });
    expect(c.map((x) => x.call)).toContainEqual({ table: "v4_customer_day", metric: "identified_customers", dateRange: { lastNDays: 30 }, dimension: ["customer_type"] });
    expect(c.every((x) => x.why.startsWith("share") || x.why.startsWith("baseline"))).toBe(true);
  });

  it("an RCA gets the prior-window twins it lacks and the breakdown that holds the offsets", () => {
    const inv = {
      totalDelta: { current: 415000, prior: 379200, delta: 35800, pctChange: 9.4 },
      dimensionsScanned: [{ dimension: "store_id", topContributors: [{ key: "web", current: 1, prior: 2, delta: 5000 }, { key: "pos", current: 1, prior: 2, delta: -9000 }] }],
    } as never;
    const c = requiredCompanions(R1_CALLS, inv, additive, 5).map((x) => x.call);
    expect(c).toContainEqual({ table: "v4_trading_day", metric: "bills", dateRange: { lastNDays: 7, offsetDays: 7 } });
    expect(c).not.toContainEqual({ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7, offsetDays: 7 } }); // it already ran
    expect(c).toContainEqual({ table: "v4_trading_day", metric: "net_sales", dateRange: { lastNDays: 7 }, dimension: ["store_id"] });
    expect(priorWindow({ calendarMonths: 1 })).toEqual({ calendarMonths: 1, offsetMonths: 1 });
    expect(priorWindow({ start: "2026-09-01", end: "2026-09-30" })).toEqual({ start: "2026-09-01", end: "2026-09-30", offsetDays: 30 });
  });

  it("after the replan the re-composed answer is kept per rule, and a new answer-route flag on it gets the revision round", async () => {
    const { ask } = jev({ non_answer: { p: 0.52, at: "S3" } });
    const first = await runRulebook(input("Which categories lose customers after the first order?", J18_B5, J18_CALLS, { mode: "answer+planner" }), { ask });
    expect(first.replan?.rules).toEqual(["non_answer"]);
    const replanned = res(
      "Fur slipper loses every first-order customer (0% repeat rate, 35 customers); across all categories 5.08% of customers come back. Next, send a 10%-off code to fur slipper buyers within 14 days.\n\nCounted as: one category per customer.",
    );
    const j2 = jev({ invented_specifics: { p: 0.85, at: "S2" } }, {});
    const revise = gemini({ S2: "Next, ask which products fur slipper buyers bought first." });
    const out = await runRulebook(
      input("Which categories lose customers after the first order?", replanned.answer, J18_CALLS, { mode: "answer+planner", phase: "after-replan", result: replanned, prior: { result: res(J18_B5), record: first.record }, correctionSpentCents: 2.4 }),
      { ask: j2.ask, revise },
    );
    expect(out.record.outcome).toBe("replan-kept");
    expect(out.record.replan?.accepted).toBe(true);
    expect(out.result.answer).toContain("Fur slipper loses every first-order customer");
    expect(out.result.answer).not.toContain("within 14 days");
    expect(revise).toHaveBeenCalledTimes(1); // 2.4¢ + 0.6¢ fits 3¢; a retry would not
  });

  it("a rejected replan falls back to the pre-replan answer — and its own answer-route flags are still corrected", async () => {
    const { ask } = jev({ non_answer: { p: 0.6, at: "S1" }, invented_specifics: { p: 0.88, at: "S3" } });
    const first = await runRulebook(input("Which categories lose customers after the first order?", J18_B5, J18_CALLS, { mode: "answer+planner" }), { ask });
    expect(first.record.outcome).toBe("replan");
    expect(scoresFromRecord(first.record).find((s) => s.rule === "invented_specifics")?.flagged).toBe(true);
    const j2 = jev({ non_answer: { p: 0.7, at: "S1" } }, {});
    const revise = gemini({ S3: "Next, ask which products the mugs customers who came back bought first." });
    const out = await runRulebook(
      input("Which categories lose customers after the first order?", "Some other answer ₹1.", J18_CALLS, { mode: "answer+planner", phase: "after-replan", result: res("Some other answer ₹1."), prior: { result: res(J18_B5), record: first.record }, correctionSpentCents: 2 }),
      { ask: j2.ask, revise },
    );
    expect(out.record.outcome).toBe("replan-rejected");
    expect(out.result.answer).toContain("8,746 of 9,214");
    expect(out.result.answer).not.toContain("within 30 days");
  });
});

// ── below the cut-off: generic_next_step 0.85 → 0.45 ────────────────────────

describe("fix 4 — generic_next_step's cut-off from the round-6 / batch-5 shadow scores", () => {
  it("r6 pm (0.46) and b5 s4 (0.45) now flag; r6 po's 0.42 still does not", async () => {
    expect(RULEBOOK.rules.find((r) => r.id === "generic_next_step")!.threshold).toBe(0.45);
    const { ask } = jev({ generic_next_step: { p: 0.46, at: "S2" } }, {});
    const revise = gemini({ S2: "Want this split by category, to see which lines carried the ₹25.0K?" });
    const out = await runRulebook(input("How did last month's net sales compare with the month before?", PM_R6, PM_CALLS), { ask, revise });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("product drop performance");
  });

  it("r6 po: the table name is a code finding (p 1) and the revision rewrites that sentence", async () => {
    const { ask } = jev({ internal_jargon: { p: 0.74, at: "S2" }, generic_next_step: { p: 0.42, at: "S3" } }, {});
    const revise = gemini({ S2: "This counts every completed order in those 7 days." });
    const out = await runRulebook(input("How many orders did we get in the last 7 days?", PO_R6, PO_CALLS), { ask, revise });
    // Jev's 0.74 is under the 0.75 cut-off (jev-vs-code): the structural table-name check carries it
    expect(out.record.flags.find((f) => f.rule === "internal_jargon")).toMatchObject({ p: 1, source: "code" });
    expect(out.record.flags.some((f) => f.rule === "generic_next_step")).toBe(false);
    expect(out.result.answer).not.toContain("fact_order");
  });
});

// ── b5 r3: a flagged lead can only be revised, never dropped ────────────────

describe("fix 4 — b5 r3: jargon in the lead (shadow then) is revised in answer mode", () => {
  it("the gate sentence is rewritten in owner words; the figures stay", async () => {
    const { ask } = jev({ internal_jargon: { p: 0.78, at: "S1" } }, {});
    const revise = gemini({ S1: "Jigsaw Puzzle sales were ₹70,690 in September, which is within the normal range for the category (expected ₹1.5L)." });
    const out = await runRulebook(input("Why did Jigsaw Puzzle sales fall in September compared with August?", R3_B5, R3_CALLS), { ask, revise });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("SKU Net Sales");
    expect(out.result.answer).toContain("₹91.9K");
  });
});

// ── ev-05 (RCA session, dev d2a17330): Friendship Day led with another baseline ──

describe("fix 4 — ev-05: an asked event's reading leads, and its effect is the reading's amount", () => {
  // The run had ASK_RULEBOOK unset (off — not even shadow), so neither rule was checked; the design-review
  // revise reworded "+109% lift" to "baseline variance" and kept it as the lead.
  const EV05 = [
    "During the Friendship Day window (23 July to 3 August 2026), total net sales were ₹5.58L against a precomputed weekday baseline of ₹2.67L, generating a baseline variance of ₹2.91L. However, event impact evaluation against adjacent reference periods shows Friendship Day had no statistically measurable incremental lift (-2.3% vs expected run-rate demand of ₹5.71L). Average bill value dropped 23.5% to ₹455 during the period, driven by lower ticket sizes.",
    "Window: 23 Jul – 3 Aug 2026 (the days the answer reads, from daily rows for 5 Oct 2025 – 4 Oct 2026).",
  ].join("\n\n");
  const reading = {
    name: "Friendship Day",
    kind: "occasion",
    asked: true,
    verdict: "no-measurable-effect",
    event: { start: "2026-07-23", end: "2026-08-03", peak: "2026-08-02" },
    actual: 557772,
    expected: 570627.36,
    absoluteEffect: -12855.36,
    relativeEffectPct: -2.3,
    bandPct: 16.6,
    rangeEffect: { days: 12, actual: 557772, expected: 570627.36, absoluteEffect: -12855.36, relativeEffectPct: -2.3, bandPct: 16.6, verdict: "no-measurable-effect" },
    postEffect: { days: 1, actual: 48330, expected: 47552.28, absoluteEffect: 777.72, relativeEffectPct: 1.6, bandPct: 38.4, verdict: "no-measurable-effect" },
    referencePerDay: 47552.28,
    confidence: "firm",
  };
  const INV = { window: "2026-07-23 → 2026-08-03", totalDelta: null, dimensionsScanned: [], events: [reading], rcaReason: "event" } as never;
  const CALLS = [ok({ table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { start: "2025-10-05", end: "2026-10-04" } }, { series: [{ date: "2026-08-02", net_sales: 61000 }] })];
  const Q = "How much did Friendship Day add to sales this year?";

  it("both rules fire in code on the lead: the reading is not first, and ₹2.67L / ₹2.91L are not the event's amounts (₹5.58L / ₹5.71L are)", async () => {
    const { ask } = jev({});
    const out = await runRulebook(input(Q, EV05, CALLS, { mode: "shadow", investigation: INV }), { ask });
    const first = out.record.flags.find((f) => f.rule === "event_reading_first");
    const fig = out.record.flags.find((f) => f.rule === "event_effect_figure");
    expect(first).toMatchObject({ sentence: "S1", source: "code", route: "answer" });
    expect(fig).toMatchObject({ sentence: "S1", source: "code" });
    expect(fig!.evidence).toContain("₹2.67L, ₹2.91L");
    expect(fig!.evidence).not.toContain("₹5.58L,");
    expect(fig!.evidence).not.toContain("₹5.71L");
    // shadow only records; answer+planner acts
    expect(out.record.decision?.kind).toBe("revise");
    expect(out.result.answer).toBe(EV05);
  });

  it("ev-03: an onset named 'what began on 2026-08-05' — the % / ₹ checks key on the asked reading, not the name; the wording checks do not", async () => {
    const onset = { name: "what began on 2026-08-05", kind: "onset", asked: true, verdict: "no-measurable-effect", event: { start: "2026-08-05", end: "2026-09-01" }, actual: 2666, expected: 2564, absoluteEffect: 102, relativeEffectPct: 4.0, bandPct: 18.4, confidence: "firm" };
    const inv = { window: "", totalDelta: null, dimensionsScanned: [], events: [onset], rcaReason: "event" } as never;
    const wrong = "The GoKwik launch lifted orders by 4.9% and added ₹38.2K.\n\nWindow: 5 Aug – 1 Sep 2026.";
    const { ask } = jev({});
    const out = await runRulebook(input("What did the GoKwik launch do to orders?", wrong, CALLS, { mode: "shadow", investigation: inv }), { ask });
    const fig = out.record.flags.find((f) => f.rule === "event_effect_figure");
    expect(fig).toMatchObject({ sentence: "S1", source: "code" });
    expect(fig!.evidence).toContain("4.9%");
    // "lifted" on an inside-band reading is wording: Jev's call (here 0.05), not a code flag
    expect(out.record.flags.some((f) => f.rule === "event_no_causal_claim")).toBe(false);
    const right = "The GoKwik launch had no measurable effect on orders: +4.0% against what the surrounding days predicted, inside the ±18.4% band.\n\nWindow: 5 Aug – 1 Sep 2026.";
    const ok2 = await runRulebook(input("What did the GoKwik launch do to orders?", right, CALLS, { mode: "shadow", investigation: inv }), { ask: jev({}).ask });
    expect(ok2.record.flags.some((f) => f.rule === "event_effect_figure")).toBe(false);
  });

  it("a revision that keeps the contradicted figure as the lead (the design-review reword) is undone; the retry that leads with the reading is kept", async () => {
    const { ask } = jev({}, {}, {});
    const revise = gemini(
      { S1: "During the Friendship Day window (23 July to 3 August 2026), net sales were ₹5.58L, ₹2.91L above the precomputed weekday baseline of ₹2.67L." },
      {
        S1: "Friendship Day added no measurable lift this year: net sales over 23 July to 3 August 2026 were ₹5.58L against ₹5.71L expected from the days around it (-2.3%, inside the ±16.6% normal band).",
        S2: "",
      },
    );
    const out = await runRulebook(input(Q, EV05, CALLS, { mode: "answer+planner", investigation: INV }), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2);
    expect(out.record.revision?.rounds?.[0]?.undone.find((u) => u.id === "S1")?.why).toMatch(/no better: .*event_/);
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer.startsWith("Friendship Day added no measurable lift")).toBe(true);
    expect(out.result.answer).not.toContain("₹2.91L");
    expect(out.result.answer).not.toContain("₹2.67L");
  });
});

// ── follow-ups from fixes 1 and 3+5 (coordinator, 6-Oct) ─────────────────────

describe("fix 4 — code facts the semantic rules read", () => {
  it("fix 3+5: close-context's evidence outcome is in Jev's state, with what it means for an owner action", () => {
    const st = rulebookState(input("q", PM_R6, PM_CALLS, { closeEvidence: { kind: "none", basis: "no lever reading and no breakdown was executed" } }), answerUnits(PM_R6));
    expect(st.close_evidence).toMatchObject({ kind: "none" });
    expect(JSON.stringify(st.close_evidence)).toContain("advice without data");
    expect(rulebookState(input("q", PM_R6, PM_CALLS), answerUnits(PM_R6)).close_evidence).toBeUndefined();
  });

  it("fix 1 live s7: a window planned two years back when the question names no year is a planner-route wrong_window finding", () => {
    const s7 = [ok({ table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { start: "2024-08-01", end: "2024-08-31" } })];
    const f = staleWindowFindings("Can you show me the daily net sales trend during our peak week in August?", s7, "2026-10-01");
    expect(f).toEqual([expect.objectContaining({ rule: "wrong_window", sentence: null })]);
    expect(staleWindowFindings("Show me August 2024's daily net sales.", s7, "2026-10-01")).toEqual([]);
    expect(staleWindowFindings("peak week in August?", [ok({ table: "t", metric: "m", dateRange: { start: "2026-08-01", end: "2026-08-31" } })], "2026-10-01")).toEqual([]);
    expect(RULEBOOK.rules.find((r) => r.id === "wrong_window")!.route).toBe("planner");
  });

  it("fix 1 live s7: the stale window replans in answer+planner", async () => {
    const s7 = [ok({ table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: { start: "2024-08-01", end: "2024-08-31" } }, { series: [{ date: "2024-08-19", net_sales: 1 }, { date: "2024-08-20", net_sales: 2 }] })];
    const { ask } = jev({});
    const out = await runRulebook(input("Can you show me the daily net sales trend during our peak week in August?", "Net sales peaked on 19 Aug at ₹1.\n\nWindow: 1 – 31 Aug 2024.", s7, { mode: "answer+planner" }), { ask });
    expect(out.replan?.rules).toEqual(["wrong_window"]);
  });

  it("fix 1 live j18: the table's order and lead row are a code fact; table_order_lead is an answer-route rule; false_superlative now acts", () => {
    expect(tableOrder([{ c: "mugs", r: "10.64%" }, { c: "Frangrance", r: "10%" }, { c: "Hand bag", r: "8.2%" }])).toEqual({ column: "r", direction: "highest first", first_row: "mugs", rows: 3 });
    expect(tableOrder([{ c: "fur slipper", r: 0 }, { c: "slipper", r: 1.5 }])).toMatchObject({ direction: "lowest first", first_row: "fur slipper" });
    expect(tableOrder([{ c: "a", r: 1 }, { c: "b", r: 3 }, { c: "c", r: 2 }])).toBeNull();
    expect(tableOrder(null)).toBeNull();
    const st = rulebookState({ ...input("Which categories lose customers after the first order?", J18_B5, J18_CALLS), result: res(J18_B5, [{ c: "mugs", r: "10.64%" }, { c: "Frangrance", r: "10%" }]) }, answerUnits(J18_B5));
    expect(st.table_order).toMatchObject({ direction: "highest first", first_row: "mugs" });
    expect(RULEBOOK.rules.find((r) => r.id === "table_order_lead")).toMatchObject({ route: "answer", threshold: 0.5 });
    expect(RULEBOOK.rules.find((r) => r.id === "false_superlative")).toMatchObject({ route: "answer", threshold: 0.45 });
  });
});

// ── Jev fails → the flash-lite fallback (founder, 6-Oct-2026) ───────────────

describe("fix 4 — the rulebook check falls back to flash-lite when Jev fails", () => {
  const fbUsage = { node: "x", model: "gemini-3.5-flash-lite", promptTokens: 5000, outputTokens: 120, thoughtTokens: 0, cachedTokens: 0, totalTokens: 5120 };
  const body = (broken: { rule: string; unit: string; evidence?: string }[]) => ({ __fallback_body: { choice: JSON.stringify({ broken }) } });
  /** A mocked flash-lite checker: the broken rules in FALLBACK_SCHEMA's shape, wrapped as the default checker wraps them. */
  const flashLite = (...replies: ({ rule: string; unit: string; evidence?: string }[] | "fail")[]) => {
    const prompts: { prompt: string; node: string }[] = [];
    const fn = vi.fn(async (prompt: string, node: string) => {
      prompts.push({ prompt, node });
      const r = replies[Math.min(prompts.length - 1, replies.length - 1)]!;
      return r === "fail" ? { error: "timeout" } : { answers: body(r), usage: { ...fbUsage, node } };
    });
    return { fn, prompts };
  };
  const failedJev = (async (_s: unknown, _q: unknown, node: string) => ({ usage: { node: `${node}-failed`, model: "jev-1.13.0", promptTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0 } })) as never;
  const noJev = (async () => undefined) as never;
  const Q = "How did last month's net sales compare with the month before?";

  it("Jev ok: the fallback is never called; the record says jev", async () => {
    const { ask } = jev({ generic_next_step: { p: 0.9, at: "S2" } }, {});
    const fb = flashLite([]);
    const out = await runRulebook(input(Q, PM_R6, PM_CALLS, { mode: "shadow" }), { ask, fallbackCheck: fb.fn });
    expect(fb.fn).not.toHaveBeenCalled();
    expect(out.record.checkers).toEqual(["jev"]);
    expect(out.record.jevFailure).toBeUndefined();
    expect(out.usage.map((u) => u.node)).toEqual(["rulebook-check"]);
  });

  it("Jev fails (HTTP error / timeout) → flash-lite checks; the router acts on its flags as on Jev's; the ledger rows say rulebook-check-fallback", async () => {
    const fb = flashLite([{ rule: "generic_next_step", unit: "S2", evidence: "generic review step" }], []);
    const revise = gemini({ S2: "Want this split by category?" });
    const out = await runRulebook(input(Q, PM_R6, PM_CALLS), { ask: failedJev, revise, fallbackCheck: fb.fn });
    expect(out.record.checkers).toEqual(["fallback", "fallback"]);
    expect(out.record.jevFailure).toMatch(/jev request failed/);
    expect(out.record.flags.find((f) => f.rule === "generic_next_step")).toMatchObject({ p: FALLBACK_P_YES, sentence: "S2", route: "answer", flagged: true });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).toContain("Want this split by category?");
    expect(out.usage.map((u) => u.node)).toEqual(["rulebook-check-failed", "rulebook-check-fallback", "rulebook-revise", "rulebook-recheck-failed", "rulebook-recheck-fallback"]);
    // the same inputs Jev reads: the question, the numbered units with locked lines marked, the facts, the rules
    const p = fb.prompts[0]!.prompt;
    expect(p).toContain(`QUESTION: ${Q}`);
    expect(p).toMatch(/S3 \(LOCKED\): Window:/);
    expect(p).toContain("- generic_next_step:");
    expect(p).toContain("FACTS:");
  });

  it("no Jev key / breaker open → the fallback checks (no longer a skip)", async () => {
    const fb = flashLite([]);
    const out = await runRulebook(input(Q, PM_R6, PM_CALLS, { mode: "shadow" }), { ask: noJev, fallbackCheck: fb.fn });
    expect(out.record.skipped).toBeUndefined();
    expect(out.record.outcome).toBe("clean");
    expect(out.record.checkers).toEqual(["fallback"]);
  });

  it("both fail — an unparseable fallback reply, or a fallback that throws: the answer ships unchanged with the failure recorded", async () => {
    const junk = vi.fn(async (_p: string, node: string) => ({ answers: { __fallback_body: { choice: "not json" } }, usage: { ...fbUsage, node } }));
    const inp = input(Q, PM_R6, PM_CALLS);
    const out = await runRulebook(inp, { ask: failedJev, fallbackCheck: junk, revise: gemini({}) });
    expect(out.record.outcome).toBe("failed");
    expect(out.result).toBe(inp.result);
    expect(out.record.checkFailure).toMatch(/jev request failed.*; fallback failed: unparseable/);
    const thrower = vi.fn(async () => {
      throw new Error("503 UNAVAILABLE");
    });
    const out2 = await runRulebook(inp, { ask: noJev, fallbackCheck: thrower as never });
    expect(out2.record.outcome).toBe("failed");
    expect(out2.result).toBe(inp.result);
    expect(out2.record.checkFailure).toMatch(/fallback failed: 503/);
  });

  it("both fail on the RE-check: the revision is not kept, the pre-revision answer ships", async () => {
    const fb = flashLite([{ rule: "generic_next_step", unit: "S2" }], "fail");
    const out = await runRulebook(input(Q, PM_R6, PM_CALLS), { ask: failedJev, revise: gemini({ S2: "Want this split by category?" }), fallbackCheck: fb.fn });
    expect(out.record.revision?.accepted).toBe(false);
    expect(out.record.revision?.why).toBe("re-check unavailable");
    expect(out.result.answer).not.toContain("Want this split by category?");
    // the first check's flag stands: generic_next_step is drop-class, so its sentence goes (safe drop), as with Jev
    expect(out.record.dropped).toEqual(["generic_next_step"]);
  });

  it("schema parity: a fallback verdict parses into the same RuleScore shape as a Jev reply, on the right side of every threshold", () => {
    const units = answerUnits(PM_R6);
    const sentences = Object.fromEntries(units.flat().filter((u) => u.id).map((u) => [u.id!, u.text]));
    const rules = RULEBOOK.rules;
    const fbAns = fallbackAnswers({ broken: [{ rule: "generic_next_step", unit: "S2" }, { rule: "mislabel", unit: "table" }, { rule: "nonsense_rule", unit: "S9" }] }, rules, sentences)!;
    const fromFallback = parseRuleScores(fbAns, sentences, rules);
    const fromJev = parseRuleScores(reply({ generic_next_step: { p: 0.9, at: "S2" } }).answers, sentences, rules);
    expect(fromFallback.map((x) => Object.keys(x).sort())).toEqual(fromJev.map((x) => Object.keys(x).sort()));
    expect(fromFallback.map((x) => x.rule)).toEqual(fromJev.map((x) => x.rule));
    expect(fromFallback.find((x) => x.rule === "generic_next_step")).toMatchObject({ flagged: true, sentence: "S2", route: "answer" });
    // a "table" pointer reads as Jev's table option; an unknown rule is ignored
    expect(fromFallback.find((x) => x.rule === "mislabel")).toMatchObject({ flagged: true, sentence: "table" });
    expect(fromFallback.some((x) => x.rule === "nonsense_rule")).toBe(false);
    for (const r of rules) {
      expect(FALLBACK_P_YES).toBeGreaterThanOrEqual(r.threshold);
      expect(FALLBACK_P_NO).toBeLessThan(r.threshold);
    }
    expect(fallbackAnswers({ nope: 1 }, rules, sentences)).toBeNull();
    expect(FALLBACK_SCHEMA.required).toEqual(["broken"]);
  });

  it("the fallback prompt is clipped near 0.2¢ (≈17k characters ≈ 5k flash-lite tokens)", () => {
    const big = [ok({ table: "t", metric: "m", dimension: ["sku"] }, { series: Array.from({ length: 400 }, (_, i) => ({ sku: `SKU number ${i} with a long product title`, value: i * 1.5 })) })];
    const st = rulebookState(input(Q, PM_R6, big), answerUnits(PM_R6));
    expect(fallbackPrompt(st, RULEBOOK.rules, false).length).toBeLessThanOrEqual(17_100);
  });

  it("the fallback always runs, even with the correction budget spent; only the revision is skipped", async () => {
    const fb = flashLite([{ rule: "generic_next_step", unit: "S2" }]);
    const revise = gemini({ S2: "Want this split by category?" });
    const out = await runRulebook(input(Q, PM_R6, PM_CALLS, { correctionBudgetCents: 0 }), { ask: failedJev, revise, fallbackCheck: fb.fn });
    expect(fb.fn).toHaveBeenCalledTimes(1);
    expect(out.record.checkers).toEqual(["fallback"]);
    expect(revise).not.toHaveBeenCalled();
    expect(out.record.revision?.skipped).toMatch(/correction budget/);
  });
});

// ── plumbing ─────────────────────────────────────────────────────────────────

describe("fix 4 — edits and candidates", () => {
  it("parseEdits reads {edits}, aligns a same-shape whole answer, and refuses junk", () => {
    const paras = answerUnits("A is ₹1. B is ₹2.\n\nWindow: x.");
    expect(parseEdits(edits({ S2: "B is ₹2 now." }), paras)).toEqual(new Map([["S2", "B is ₹2 now."]]));
    expect(parseEdits(JSON.stringify({ answer: "A is ₹1. B is two.\n\nWindow: x." }), paras)).toEqual(new Map([["S2", "B is two."]]));
    expect(parseEdits("nope", paras)).toBeNull();
  });

  it("buildCandidate maps every new unit back to the unit it came from, through splits and removals", () => {
    const paras = answerUnits("A is ₹1. B is ₹2. C is ₹3.\n\nWindow: x.");
    const c = buildCandidate(paras, new Map<string, string | null>([["S1", "A is ₹1. And more."], ["S2", null]]));
    expect(c.text).toBe("A is ₹1. And more. C is ₹3.\n\nWindow: x.");
    expect([...c.origin]).toEqual([["S1", "S1"], ["S2", "S1"], ["S3", "S3"], ["S4", "S4"]]);
  });
});
