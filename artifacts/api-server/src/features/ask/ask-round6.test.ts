/**
 * Munim Ask round 6 (PilotStore, data to 1 Oct 2026; eval run
 * eval/ask-munim/runs/2026-10-06-round6): the fixes, replayed offline on the
 * shipped answers and their executed calls. No LLM call: Jev and Gemini are
 * mocked.
 *
 *   infra  the rulebook check actually runs — its own Jev timeout, a deadline
 *          read as IDLE time, exempt from the question budget, and a 503 on the
 *          revision keeps the flags and ships the safe drops; a failed attempt
 *          records its spend (or says "spend unknown")
 *   p2     the arithmetic repair never swaps a share's base; 147 coded orders
 *          are not "overlapping groups"
 *   s4/s5/s7  the Window line is the window the answer describes
 *   j8     no "the table lists…" when no table shipped
 *   po     an engine table name is internal_jargon (code check + 0.7 threshold)
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));

import { RULEBOOK } from "./rulebook-config.js";
import { correctionSkip, remainingMs, runRulebook, tableNameFindings, type RulebookInput } from "./rulebook.js";
import { answerUnits } from "./issue-check.js";
import { JEV_RULEBOOK_TIMEOUT_MS, type JevAnswer, type JevQuestion } from "./jev-client.js";
import { markProgress, requestClock, withRequestDeadline, type ObservedUsage } from "./request-deadline.js";
import { SPEND_UNKNOWN, withSpendNote } from "./llm-usage-ledger.js";
import { failedAttemptUsage, withObservedUsage } from "./graph.js";
import { derivedFigureFindings, repairDerivedFigures } from "./derived-figures.js";
import { overlappingSumFindings } from "./pipeline-steps.js";
import { disjointGroups } from "./metric-tool.js";
import { statedWindow, windowLine } from "./window-line.js";
import { phantomTableRepair, shipsTable } from "./answer-guard.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";
import type { LlmUsage } from "./llm-usage.js";

// ── shared mocks ─────────────────────────────────────────────────────────────

const ALL = RULEBOOK.rules.map((r) => r.id);
function reply(hits: Record<string, { p: number; at?: string }>) {
  const answers: Record<string, JevAnswer> = {};
  for (const k of ALL) {
    answers[k] = { noul: hits[k]?.p ?? 0.05 };
    answers[`${k}__where`] = { probabilities: hits[k]?.at ? { [hits[k]!.at!]: 0.9, none: 0.1 } : { none: 0.95 } };
  }
  return { answers, ms: 500, usage: { node: "rulebook-check", model: "jev-1.13.0", promptTokens: 13000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 13000 } };
}
function jev(...replies: ReturnType<typeof reply>[]) {
  const calls: { node: string; opts?: { timeoutMs?: number } }[] = [];
  const ask = vi.fn(async (_state: unknown, questions: Record<string, JevQuestion>, node: string, opts?: { timeoutMs?: number }) => {
    calls.push({ node, opts });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    return { ...r, answers: Object.fromEntries(Object.entries(r.answers).filter(([k]) => k in questions)), usage: { ...r.usage, node } };
  });
  return { ask: ask as never, calls };
}
const asResult = (answer: string, extra: Partial<AskResult> = {}) => ({ answer, tableData: null, chartData: null, supportingData: null, followUps: [], ...extra }) as unknown as AskResult;

// ── po (round 6): 955 orders right; "fact_order table" in the prose ─────────

const PO_ANSWER = [
  "As of 1 October 2026, PilotStore received 955 orders across the online store over the last 7 days (25 September to 1 October 2026). This figure reflects all completed orders recorded in the fact_order table for the trailing 7-day window. Review the prepaid vs COD payment mix for these 955 orders to confirm checkout conversion stability across GoKwik and standard channels.",
  "Window: 25 Sep – 1 Oct 2026 (7 days ending on the latest data day).",
].join("\n\n");
const PO_GATHERED = [
  { call: { table: "fact_order", metric: "orders", dateRange: { lastNDays: 7 } }, status: "ok", value: 955, label: "Orders", window: { start: "2026-09-25", end: "2026-10-01" } },
] as unknown as MetricResult[];

function rbInput(over: Partial<RulebookInput> = {}): RulebookInput {
  return {
    mode: "answer",
    phase: "first",
    question: "How many orders did we get in the last 7 days?",
    result: asResult(PO_ANSWER),
    gathered: PO_GATHERED,
    plan: { intent: "question", metricCalls: PO_GATHERED.map((g) => g.call) },
    dataSnapshot: null,
    caps: null,
    edge: "2026-10-01",
    spentCents: 2,
    budgetCents: 15,
    clock: { elapsedMs: 39_000, idleMs: 1_000, budgetMs: 180_000 },
    turnSkip: null,
    ...over,
  };
}
const reviseUsage = { node: "rulebook-revise", model: "gemini-3.6-flash", promptTokens: 6000, outputTokens: 400, thoughtTokens: 0, cachedTokens: 0, totalTokens: 6400 };

describe("round 6 infra 1a: the rulebook's Jev request has its own timeout", () => {
  it("defaults to 30 s and every rulebook request carries it", async () => {
    expect(JEV_RULEBOOK_TIMEOUT_MS).toBe(30_000);
    const { ask, calls } = jev(reply({}));
    await runRulebook(rbInput({ mode: "shadow" }), { ask });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts?.timeoutMs).toBe(30_000);
  });
});

describe("round 6 infra 1b: 'near the deadline' reads the idle budget, not the total", () => {
  it("p2 (183 s total, Flex) runs the check: the last node finished a moment ago", async () => {
    const { ask, calls } = jev(reply({}));
    const out = await runRulebook(rbInput({ mode: "shadow", clock: { elapsedMs: 183_000, idleMs: 2_000, budgetMs: 180_000 } }), { ask });
    expect(out.record.skipped).toBeUndefined();
    expect(calls).toHaveLength(1);
    // j3: 1,487 s in total, still runs
    const j3 = await runRulebook(rbInput({ mode: "shadow", clock: { elapsedMs: 1_487_000, idleMs: 500, budgetMs: 180_000 } }), { ask });
    expect(j3.record.skipped).toBeUndefined();
  });

  it("never past the real deadline: skipped when the rest of the idle budget is under the Jev timeout", async () => {
    const { ask, calls } = jev(reply({}));
    const out = await runRulebook(rbInput({ clock: { elapsedMs: 200_000, idleMs: 160_000, budgetMs: 180_000 } }), { ask });
    expect(out.record.skipped).toBe("near the deadline");
    expect(calls).toHaveLength(0);
    expect(remainingMs({ elapsedMs: 200_000, idleMs: 160_000, budgetMs: 180_000 })).toBe(20_000);
    // the time the check itself took counts against the revision's margin
    expect(correctionSkip("revise", rbInput({ clock: { elapsedMs: 0, idleMs: 100_000, budgetMs: 180_000 } }), 0, RULEBOOK, 60_000)).toBe("near the deadline");
    expect(correctionSkip("revise", rbInput({ clock: { elapsedMs: 0, idleMs: 100_000, budgetMs: 180_000 } }), 0, RULEBOOK, 1_000)).toBeNull();
  });

  it("requestClock reports idle time, reset by a finished node", async () => {
    await withRequestDeadline(180_000, async () => {
      const t0 = requestClock()!;
      markProgress();
      const later = requestClock(Date.now() + 50_000)!;
      expect(later.idleMs).toBeGreaterThanOrEqual(50_000);
      expect(later.idleMs).toBeLessThanOrEqual(later.elapsedMs);
      expect(t0.budgetMs).toBe(180_000);
    });
  });
});

describe("round 6 infra 1c: the check is exempt from the question budget", () => {
  it("r1 (18.97¢ against 15¢): the check runs; a revision past the CORRECTION budget is skipped and the safe drops ship (fix 4)", async () => {
    const { ask, calls } = jev(reply({ internal_jargon: { p: 0.74, at: "S2" } }));
    const revise = vi.fn();
    const out = await runRulebook(rbInput({ spentCents: 18.97, correctionBudgetCents: 0.5 }), { ask, revise });
    expect(calls).toHaveLength(1);
    expect(revise).not.toHaveBeenCalled();
    expect(out.record.outcome).toBe("revise-skipped");
    expect(out.record.skipped).toMatch(/^correction budget/);
    expect(out.record.flags.map((f) => f.rule)).toContain("internal_jargon");
  });
});

describe("round 6 infra 1d: a 503 on the revision keeps the flags", () => {
  it("s1: the revision call throws — flags stay in the record and the ledger row, the pre-revision answer ships with the safe drops", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.9, at: "S2" } }));
    const revise = vi.fn(async () => {
      throw new Error("got status: 503 UNAVAILABLE");
    });
    const out = await runRulebook(rbInput(), { ask, revise });
    expect(revise).toHaveBeenCalledTimes(2); // fix 4: the retry round, never a third
    expect(out.record.outcome).toBe("revise-rejected");
    expect(out.record.revision).toMatchObject({ accepted: false });
    expect(out.record.revision?.why).toMatch(/revision call failed: .*503/);
    expect(out.record.flags.map((f) => f.rule)).toContain("internal_jargon");
    const row = out.usage.find((u) => u.node === "rulebook-check")!;
    expect(JSON.parse(row.thoughtSummary!).flags.map((f: { r: string }) => f.r)).toContain("internal_jargon");
    // internal_jargon is a drop rule: the fact_order sentence goes, 955 stays
    expect(out.record.dropped).toEqual(["internal_jargon"]);
    expect(out.result.answer).not.toContain("fact_order");
    expect(out.result.answer).toContain("955 orders");
  });
});

describe("round 6 infra 7: a failed attempt's spend", () => {
  const u = (node: string, p = 1000): LlmUsage => ({ node, model: "gemini-3.6-flash", promptTokens: p, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: p + 100 });

  it("no checkpoint: every observed response; with one: the finished nodes from the checkpoint plus the node in flight", async () => {
    const observed: ObservedUsage = { rows: [u("failed-attempt"), u("failed-attempt"), u("failed-attempt")], atProgress: 2 };
    expect(await failedAttemptUsage(undefined, undefined, observed)).toHaveLength(3);
    const graph = { getState: async () => ({ values: { usage: [u("plan"), u("answer")] } }) };
    expect((await failedAttemptUsage(graph, "t/1", observed)).map((c) => c.node)).toEqual(["plan", "answer", "failed-attempt"]);
    // a resume that fails again: what the earlier attempt metered is not counted twice
    expect((await failedAttemptUsage(graph, "t/1", observed, 1)).map((c) => c.node)).toEqual(["answer", "failed-attempt"]);
    const failed = withObservedUsage(asResult("", { failed: true } as never), [u("plan")]);
    expect(failed.usage?.calls).toHaveLength(1);
    expect(failed.usage!.estimatedCostCents).toBeGreaterThan(0);
  });

  it("markProgress moves the in-flight mark", async () => {
    const observed: ObservedUsage = { rows: [], atProgress: 0 };
    await withRequestDeadline(
      180_000,
      async () => {
        observed.rows.push(u("failed-attempt"));
        markProgress();
      },
      undefined,
      observed,
    );
    expect(observed.atProgress).toBe(1);
  });

  it("a failed attempt with no usage on record is 'spend unknown', never 0¢ by silence", () => {
    expect(withSpendNote("upstream-unavailable", "failed", 0)).toBe(`upstream-unavailable ${SPEND_UNKNOWN}`);
    expect(withSpendNote(null, "error", 0)).toBe(SPEND_UNKNOWN);
    expect(withSpendNote("upstream-unavailable", "failed", 2)).toBe("upstream-unavailable");
    expect(withSpendNote(null, "ok", 0)).toBeNull();
  });
});

// ── p2 ───────────────────────────────────────────────────────────────────────

const P2_GATHERED = [
  {
    call: { table: "fact_order_discount", metric: "discount_orders", dimension: ["code_key"], dateRange: { lastNDays: 30 } },
    status: "ok",
    label: "Orders with a Discount by code_key (last 30d)",
    series: [
      { code_key: "DIY100", value: 92 },
      { code_key: "GG100", value: 46 },
      { code_key: "DIY250", value: 9 },
    ],
    window: { start: "2026-09-02", end: "2026-10-01" },
  },
  { call: { table: "fact_order", metric: "orders", dateRange: { lastNDays: 30 } }, status: "ok", value: 3263, label: "Orders (last 30d)", window: { start: "2026-09-02", end: "2026-10-01" } },
] as unknown as MetricResult[];
/** The round-6 run's executor also carried the ungrouped count, 148 (one discounted order has no code). */
const P2_RUN = [{ ...P2_GATHERED[0]!, distinctTotal: 148 }, P2_GATHERED[1]!] as unknown as MetricResult[];

// the revised draft the round-6 run shipped through the repair (rawAnswers[1])
const P2_DRAFT_2 =
  "Over the last 30 days up to 1 Oct 2026, our top discount code was DIY100, used in 92 orders. Out of 3,263 total orders, DIY100 accounted for 2.82% of all orders (and 62.2% of the 148 total orders that used a discount code). Evaluate raising the minimum cart value for DIY100 and GG100 (46 orders) this week to increase overall basket size.";
// the first draft (rawAnswers[0]), before the overlap finding asked for a rewrite
const P2_DRAFT_1 =
  "In the last 30 days up to 1 Oct 2026, your top discount code was DIY100, which was used in 92 orders. Across 3,263 total orders in this period, DIY100 accounted for 2.8% of all orders. The next most used codes were GG100 with 46 orders (1.4% share) and DIY250 with 9 orders (0.3% share).";

describe("round 6 p2: a share is only repaired over the base the sentence names", () => {
  it("replay: the shipped draft keeps 2.82% of all orders (was swapped to 62.59%)", () => {
    const r = repairDerivedFigures(P2_DRAFT_2, P2_RUN);
    expect(r.answer).toContain("DIY100 accounted for 2.82% of all orders");
    expect(r.answer).not.toContain("62.59%");
    expect(r.answer).toContain("62.2% of the 148");
    expect(r.fixed).toEqual([]);
  });

  it("replay: the first draft passes untouched (2.8% of all orders, 1.4% and 0.3% shares of all orders)", () => {
    const r = repairDerivedFigures(P2_DRAFT_1, P2_GATHERED);
    expect(r.answer).toBe(P2_DRAFT_1);
    expect(derivedFigureFindings(P2_DRAFT_1, P2_GATHERED)).toEqual([]);
  });

  it("a wrong share of all orders is recomputed over all orders, never over the coded orders", () => {
    const r = repairDerivedFigures("DIY100 accounted for 3.5% of all orders.", P2_GATHERED);
    expect(r.answer).toBe("DIY100 accounted for 2.8% of all orders.");
    expect(r.fixed[0]).toMatch(/all orders \(3263\)/);
  });

  it("a named base no total matches is flagged, never swapped", () => {
    const text = "DIY100 brought 61% of the 150 coded orders.";
    const r = repairDerivedFigures(text, P2_GATHERED);
    expect(r.answer).toBe(text);
    expect(r.flagged[0]).toMatch(/names 150 as the base/);
    expect(derivedFigureFindings(text, P2_GATHERED)[0]).toMatch(/not repaired/);
    // the rows' own total named: swapped over it
    expect(repairDerivedFigures("DIY100 brought 61% of the 147 coded orders.", P2_GATHERED).answer).toBe("DIY100 brought 62.6% of the 147 coded orders.");
  });

  it("147 coded orders against 148 discounted ones is a true total, not overlapping groups", () => {
    const res = asResult("147 orders used a recorded discount code over the last 30 days.");
    expect(overlappingSumFindings(res, P2_RUN)).toEqual([]);
    expect(disjointGroups(P2_RUN[0]!.series!, 148)).toBe(true);
    // a real overlap (fresh 394 + repeat 583 = 977 of 881 customers) is still caught
    const overlap = [{ call: { table: "v4_customer_day", metric: "customers", dimension: ["customer_type"] }, status: "ok", label: "Customers", series: [{ customer_type: "fresh", value: 394 }, { customer_type: "repeat", value: 583 }], distinctTotal: 881 }] as unknown as MetricResult[];
    expect(overlappingSumFindings(asResult("977 customers bought."), overlap)[0]).toMatch(/groups overlap/);
    expect(disjointGroups(overlap[0]!.series!, 881)).toBe(false);
  });
});

// ── s4, s5, s7: the Window line ──────────────────────────────────────────────

const S4_ANSWER =
  "Over the last 30 days (2 Sep – 1 Oct 2026), repeat customer share of identified sales was 8.05%, generating ₹1.20L. Fresh customers drove the remaining 91.95% (₹13.67L) of the ₹14.86L in total identified sales (customer status is measured within synced order history).";
const S4_GATHERED = [
  // the data service did not echo this call's window
  { call: { table: "v4_input_metrics", metric: "repeat_customer_share", dateRange: { lastNDays: 30 } }, status: "ok", value: 8.05, label: "Repeat-customer Share (%)" },
  {
    call: { table: "v4_customer_day", metric: "identified_sales", dimension: ["customer_type"], dateRange: { lastNDays: 30 } },
    status: "ok",
    label: "Identified-Customer Sales (₹)",
    series: [
      { customer_type: "fresh", value: 1366672.21 },
      { customer_type: "repeat", value: 119643.96 },
    ],
    window: { start: "2026-09-02", end: "2026-10-01" },
  },
] as unknown as MetricResult[];

const S5_ANSWER =
  "As of 1 Oct 2026, over the trailing 30 days (default window), September 2026 launches show fast early traction: Glass Tumbler - Cherry Daisy (launched 27 Sep) sold 6 units (₹1.8K) in its first 5 days, while Glass Tumbler - Affirmation (launched 24 Sep) sold 3 units (₹887) in 8 days. Among earlier 2026 launches, Glass Tumbler - 90's vibe leads overall velocity with 23 units in the last 30 days (308 units total, ₹88.0K).";
const S5_GATHERED = [
  {
    call: { table: "derived", derived: { name: "glass_tumbler_facts", query: { steps: [{ name: "pf", from: "product_facts" }] } } },
    status: "ok",
    label: "glass_tumbler_facts",
    series: [
      { product_title: "Glass Tumbler - Cherry Daisy", days_on_sale: 5, product_units_to_date: 6 },
      { product_title: "Glass Tumbler - Affirmation", days_on_sale: 8, product_units_to_date: 3 },
    ],
  },
  {
    call: { table: "derived", derived: { name: "glass_tumbler_l30d_sales", query: { steps: [{ name: "s30", from: "sales_sku_day", dateRange: { lastNDays: 30 } }] } } },
    status: "ok",
    label: "glass_tumbler_l30d_sales",
    series: [{ product_title: "Glass Tumbler - 90's vibe", units_l30d: 23 }],
    window: { start: "2026-09-02", end: "2026-10-01" },
  },
] as unknown as MetricResult[];

const S7_ANSWER =
  "During the peak week in August (19 Aug to 25 Aug 2026), daily net sales peaked on 19 Aug at ₹65.8K against a weekday baseline of ₹49.9K, followed by a second peak on 23 Aug at ₹61.7K against a baseline of ₹52.1K.";
const AUG = { start: "2026-08-01", end: "2026-08-31" };
const S7_GATHERED = [
  { call: { table: "v4_trading_day", metric: "net_sales", dimension: ["date"], dateRange: AUG }, status: "ok", label: "Net Sales (₹)", series: [{ date: "2026-08-19", value: 65820 }], window: AUG },
  { call: { table: "v4_trading_day", metric: "baseline", dimension: ["date"], dateRange: AUG }, status: "ok", label: "Baseline (₹)", series: [{ date: "2026-08-19", value: 49946 }], window: AUG },
] as unknown as MetricResult[];

describe("round 6 s4 / s5 / s7: the Window line is the window the answer describes", () => {
  const ctx = (question: string) => ({ question, edge: "2026-10-01" });

  it("s4 replay: a 30-day call whose window was not echoed is not 'all history'", () => {
    const line = windowLine(S4_GATHERED, ctx("What is the repeat customer share for the last 30 days?"), S4_ANSWER);
    expect(line).toBe("Window: 2 Sep – 1 Oct 2026 (30 days ending on the latest data day).");
  });

  it("s5 replay: the trailing 30 days the answer states, and the rest said to be all history", () => {
    const line = windowLine(S5_GATHERED, ctx("How are our newly launched glass tumblers performing in terms of units sold?"), S5_ANSWER);
    expect(line).toBe("Window: 2 Sep – 1 Oct 2026 (30 days ending on the latest data day); the other figures cover all history, to 1 Oct 2026.");
  });

  it("s7 replay: the week the answer reads, from the August daily rows", () => {
    const line = windowLine(S7_GATHERED, ctx("Can you show me the daily net sales trend during our peak week in August?"), S7_ANSWER);
    expect(line).toBe("Window: 19 – 25 Aug 2026 (the days the answer reads, from daily rows for 1 – 31 Aug 2026).");
  });

  it("unchanged: an all-history headline that says so (batch-4 j8), and a stated window outside every executed one", () => {
    const j8 = [{ call: { table: "derived", derived: { name: "top_product_pairs", query: { steps: [{ name: "p" }] } } }, status: "ok", series: [{ item_a: "a", item_b: "b", orders_together: 175 }] }, { ...S4_GATHERED[1] }] as unknown as MetricResult[];
    expect(windowLine(j8, ctx("Which two products do people buy together most?"), "Across all order history to 1 Oct 2026, the two products bought together most are A and B, in 175 orders.")).toBe("Window: all history, to 1 Oct 2026.");
    // a monthly total cannot give a sub-window: the call's window stays
    const monthly = [{ call: { table: "fact_order", metric: "net_sales", dateRange: AUG }, status: "ok", value: 1500000, window: AUG }] as unknown as MetricResult[];
    expect(windowLine(monthly, ctx("August sales?"), "From 19 Aug to 25 Aug 2026 sales were strong.")).toBe("Window: 1 – 31 Aug 2026.");
  });

  it("statedWindow reads ranges, last N days and all history from the first sentence", () => {
    expect(statedWindow("Over the last 30 days (2 Sep – 1 Oct 2026), x.", "2026-10-01")).toEqual({ start: "2026-09-02", end: "2026-10-01" });
    expect(statedWindow("PilotStore got 955 orders over the last 7 days (25 September to 1 October 2026).", "2026-10-01")).toEqual({ start: "2026-09-25", end: "2026-10-01" });
    expect(statedWindow("Sales in the 18 – 24 Sep 2026 week rose.", null)).toEqual({ start: "2026-09-18", end: "2026-09-24" });
    expect(statedWindow("Over the trailing 30 days, x.", null)).toEqual({ lastNDays: 30 });
    expect(statedWindow("Across all order history, x.", null)).toEqual({ allHistory: true });
    expect(statedWindow("Sales were ₹14.60L.", null)).toBeNull();
  });
});

// ── j8: the phantom table ────────────────────────────────────────────────────

const J8_ANSWER =
  "Across all order history to 1 Oct 2026, the two products bought together most frequently are DIY Block Set Super Hero and DIY Block set Anime, co-occurring in 175 orders. They are followed by DIY Kit - Marine Life & DIY Pixel Character (123 orders) and DIY Block Set Super Hero & DIY Kit - Marine Life (116 orders); the table lists all 10 top product pairs. Create a pre-packaged 'Anime & Superhero DIY Bundle' on the storefront to capitalize on this natural 175-order affinity.\n\nConvention: discounts and sales are ex-GST.";
const J8_CHART = Array.from({ length: 10 }, (_, i) => ({ label: `pair ${i + 1}`, value: 175 - i * 10 }));

describe("round 6 j8: a reference to a table stands only when a table ships", () => {
  it("replay: no table, a chart with the 10 pairs → it reads 'the chart'", () => {
    const r = phantomTableRepair(J8_ANSWER, { tableData: null, chartData: J8_CHART });
    expect(r.answer).toContain("(116 orders); the chart lists all 10 top product pairs.");
    expect(r.answer).not.toMatch(/\btable\b/);
    expect(r.answer).toContain("Convention: discounts and sales are ex-GST.");
    expect(r.removed).toHaveLength(1);
  });

  it("no table and no chart → the clause goes, the figures stay", () => {
    const r = phantomTableRepair(J8_ANSWER, { tableData: null, chartData: null });
    expect(r.answer).toContain("DIY Block Set Super Hero & DIY Kit - Marine Life (116 orders).");
    expect(r.answer).not.toMatch(/\btable\b/);
    expect(r.answer).toContain("175 orders");
  });

  it("structural: a shipped table (rows or a table block) leaves the text alone", () => {
    expect(phantomTableRepair(J8_ANSWER, { tableData: [{ Pair: "a + b", Orders: 175 }] }).answer).toBe(J8_ANSWER);
    expect(shipsTable({ blocks: [{ kind: "table", rows: [{ a: 1 }] }] })).toBe(true);
    expect(shipsTable({ tableData: [], blocks: [{ kind: "chart" }] })).toBe(false);
    expect(phantomTableRepair("Sales were ₹14.60L, the best month on the timetable of launches.", {}).removed).toEqual([]);
  });
});

// ── po ───────────────────────────────────────────────────────────────────────

describe("round 6 po: an engine table name in the prose is internal_jargon", () => {
  it("the rulebook now routes mislabel, internal_inconsistency and fewer_items to the answer; jargon 0.75 and generic close 0.45 (fix 4)", () => {
    const by = Object.fromEntries(RULEBOOK.rules.map((r) => [r.id, r]));
    expect(RULEBOOK.version).toBe("2026-10-07.1");
    expect(by["mislabel"]).toMatchObject({ route: "answer", threshold: 0.4 });
    expect(by["internal_inconsistency"]).toMatchObject({ route: "answer", threshold: 0.5 });
    expect(by["fewer_items"]).toMatchObject({ route: "answer", threshold: 0.3 });
    expect(by["internal_jargon"]).toMatchObject({ route: "answer", threshold: 0.75, drop: true });
    expect(by["generic_next_step"]).toMatchObject({ route: "answer", threshold: 0.45 });
  });

  it("code check: S2 names the fact_order table", () => {
    const f = tableNameFindings(answerUnits(PO_ANSWER), PO_GATHERED);
    expect(f).toEqual([expect.objectContaining({ rule: "internal_jargon", sentence: "S2" })]);
    expect(tableNameFindings(answerUnits("We had 955 orders in the last 7 days."))).toEqual([]);
  });

  it("replay: the table-name code check flags it (Jev's 0.74 is under 0.75); the revision drops the table name and keeps 955", async () => {
    const fixed = PO_ANSWER.replace(" This figure reflects all completed orders recorded in the fact_order table for the trailing 7-day window.", "");
    const { ask } = jev(reply({ internal_jargon: { p: 0.74, at: "S2" } }), reply({}));
    const revise = vi.fn(async () => ({ text: fixed, usage: reviseUsage }));
    const out = await runRulebook(rbInput(), { ask, revise });
    expect(out.record.flags.find((f) => f.rule === "internal_jargon")).toMatchObject({ flagged: true, sentence: "S2" });
    expect(out.record.outcome).toBe("revised");
    expect(out.result.answer).not.toContain("fact_order");
    expect(out.result.answer).toContain("955 orders");
  });

  it("even if Jev scored it low, the code finding flags it", async () => {
    const { ask } = jev(reply({ internal_jargon: { p: 0.2 } }));
    const out = await runRulebook(rbInput({ mode: "shadow" }), { ask });
    expect(out.record.flags.find((f) => f.rule === "internal_jargon")).toMatchObject({ flagged: true, source: "code", sentence: "S2" });
  });
});

// ── RCA session's 4dc73d7f follow-ups: the review's digest, a driver's own baseline ──

import { readFileSync } from "node:fs";
import { investigationDigest, type Investigation } from "./rca-engine.js";
import { reviewInvestigation } from "./graph.js";
import { anomalyEvidenceLine, checksOf, type AnomalyCheckRecord } from "./anomaly-label.js";

describe("round 6 r1: the design review reads the investigation digest", () => {
  const gateRow = (i: number, flagged: boolean) => ({
    level: i ? "slice" : "scope",
    dimension: "sku_family",
    key: `sku-${i}`,
    observed: 100 + i,
    expected: 90,
    deviationPct: 11.1,
    flagged,
    impact: i,
    shareOfTotal: 0.01,
    volume: "ok",
    baseline: { chosen: "trailing_7", runnerUp: "seasonal", noiseBandPct: 4.1, candidates: { seasonal: { expected: 80, errorPct: 16, points: 10 }, trailing_7: { expected: 90, errorPct: 10, points: 10 } } },
  });
  const inv = {
    primaryMetric: "v4_trading_day.net_sales",
    window: "w",
    totalDelta: { current: 415423, prior: 379648, delta: 35775, pctChange: 9.4 },
    dimensionsScanned: [],
    dimensionsSkipped: [],
    hypotheses: [],
    outcome: "explained",
    priorsUsed: 0,
    gate: { triage: { verdict: "localized" }, route: { route: "rca", reason: "verdict" }, evidence: { metric: "v4_trading_day.net_sales", status: "ok", scope: gateRow(0, false), rows: Array.from({ length: 464 }, (_, i) => gateRow(i, i % 150 === 1)) } },
  } as unknown as Investigation;

  it("the prompt's INVESTIGATION and its contextSizes are the digest, not the full record", () => {
    expect(reviewInvestigation(inv)).toBe(JSON.stringify(investigationDigest(inv)));
    expect(reviewInvestigation(inv).length).toBeLessThan(JSON.stringify(inv).length / 8);
    expect(reviewInvestigation(null)).toBe("null");
    // both uses in the design-review node go through it
    const src = readFileSync(new URL("./graph.ts", import.meta.url), "utf8");
    expect(src).toContain("INVESTIGATION: ${reviewInvestigation(state.investigation)}");
    expect(src).toContain("investigation: reviewInvestigation(state.investigation).length,");
    expect(src).not.toContain("JSON.stringify(state.investigation ?? null)");
  });
});

describe("round 6 r1: the Checked line names a driver's own baseline and band when it is not the primary's", () => {
  const gate: AnomalyCheckRecord = { metric: "v4_trading_day.net_sales", anomalous: false, source: "gate", observed: 415423, expected: 380000, deviationPct: 9.3, baseline: "seasonal", bandPct: 12.4 };
  const aov: AnomalyCheckRecord = { metric: "v4_trading_day.avg_bill_value", anomalous: true, source: "driver", name: "Average Bill Value (₹)", observed: 435, expected: 495.78, deviationPct: -11.6, baseline: "trailing_7", bandPct: 4.1 };
  const orders: AnomalyCheckRecord = { metric: "v4_trading_day.bills", anomalous: true, source: "driver", name: "Bills", observed: 955, expected: 691, deviationPct: 38.2, baseline: "seasonal", bandPct: 12.4 };

  it("r1 replay: AOV against its own trailing-7 baseline and ±4.1% band; orders on the primary's baseline read as before", () => {
    const line = anomalyEvidenceLine([aov, orders], "", [gate, aov, orders]);
    expect(line).toBe(
      "Checked: Average Bill Value ₹435 against its own baseline of ₹495.78 (trailing 7 days, −11.6%, outside its ±4.1% normal range); Bills 955 against an expected 691 (+38.2%, outside its normal range).",
    );
  });

  it("unchanged when no check carries a baseline (the v1 weekday check)", () => {
    const plain = { ...aov, baseline: null, bandPct: null };
    expect(anomalyEvidenceLine([plain])).toBe("Checked: Average Bill Value ₹435 against an expected ₹495.78 (−11.6%, outside its normal range).");
  });

  it("checksOf carries the driver's band and baseline, and the gate's scope baseline", () => {
    const inv = {
      primaryMetric: "v4_trading_day.net_sales",
      gate: { triage: { verdict: "not-an-anomaly" }, evidence: { metric: "v4_trading_day.net_sales", status: "ok", scope: { observed: 415423, expected: 380000, deviationPct: 9.3, baseline: { chosen: "seasonal", noiseBandPct: 12.44 } } } },
      driverChecks: [{ metric: "v4_trading_day.avg_bill_value", displayName: "Average Bill Value (₹)", status: "ok", current: 435, prior: 447.7, anomalous: true, expected: 495.78, deviationPct: -11.6, bandPct: 4.1, baseline: "trailing_7" }],
    } as unknown as Investigation;
    const checks = checksOf({ investigation: inv });
    expect(checks.find((c) => c.source === "gate")).toMatchObject({ baseline: "seasonal", bandPct: 12.4 });
    expect(checks.find((c) => c.source === "driver")).toMatchObject({ baseline: "trailing_7", bandPct: 4.1 });
  });
});
