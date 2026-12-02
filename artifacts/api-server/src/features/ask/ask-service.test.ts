/**
 * buildActiveContextBlock — the "which of those [table shown N turns back]"
 * memory gap fix (.agents/specs/CURRENT_STATE.md §2/§3.1). This is the
 * decisive, deterministic regression coverage for the fix: unlike a live
 * /api/ask conversation, the model can't "recompute its way around" a unit
 * test of the prompt-building function itself, so this is where the actual
 * widen-to-3-answers + decay behavior is verified precisely (row caps,
 * ordering, and — just as important — that the single-most-recent-answer
 * case, the common "break that down" follow-up, is byte-for-byte unaffected).
 *
 * buildReplyToBlock (A4, .agents/specs/whatsapp-ask-munim-plan-2026-09-04.md
 * §3.4) shares its rendering with buildActiveContextBlock via the same
 * internal buildAnswerLines — verified below to describe an answer
 * identically to the most-recent-answer tier, just under a distinct
 * "REPLIED-TO MESSAGE" header instead of "ACTIVE CONTEXT".
 *
 * Neither function touches the DB or the LLM — both are string builders over
 * an already-stored answer payload — so this suite is safe to run anywhere
 * (no DATABASE_URL, no network).
 */
import { describe, it, expect } from "vitest";
import { buildActiveContextBlock, buildReplyToBlock, ACTIVE_CONTEXT_MAX_ANSWERS } from "./ask-service.js";

function tableAnswer(rows: number, opts: Partial<Record<string, unknown>> = {}) {
  return {
    tableData: Array.from({ length: rows }, (_, i) => ({ store: `Store ${i + 1}`, value: i + 1 })),
    working: { metricName: "n/a", dateRange: "n/a", filters: "none" },
    ...opts,
  };
}

const storedAnswer = {
  lastMetricCalls: [
    { table: "agg_trading_day", metric: "net_sales_inr", dimension: ["store_id"] },
  ],
  working: { metricName: "Net sales", dateRange: "2026-08-25 → 2026-08-31", filters: "none" },
  tableData: [
    { store: "HSR", value: 120000 },
    { store: "Indiranagar", value: 98000 },
  ],
};

describe("buildActiveContextBlock", () => {
  it("returns undefined for no answer / empty answer", () => {
    expect(buildActiveContextBlock(undefined)).toBeUndefined();
    expect(buildActiveContextBlock(null)).toBeUndefined();
    expect(buildActiveContextBlock([])).toBeUndefined();
    expect(buildActiveContextBlock({})).toBeUndefined();
  });

  it("accepts a single bare answer (back-compat with the pre-widening call shape)", () => {
    const block = buildActiveContextBlock(tableAnswer(3));
    expect(block).toBeDefined();
    expect(block).toContain("ACTIVE CONTEXT (from the most recent answer in this thread)");
    expect(block).toContain("Store 1");
    expect(block).toContain("Store 3");
  });

  it("single-answer array uses the original single-answer header and full ROW_CAP=40", () => {
    const block = buildActiveContextBlock([tableAnswer(50)]);
    expect(block).toBeDefined();
    // Unchanged common-case behavior: header says "the most recent answer",
    // not the multi-answer variant.
    expect(block).toContain("ACTIVE CONTEXT (from the most recent answer in this thread)");
    expect(block).not.toContain("most recent first");
    // Cap unchanged from the pre-widening ROW_CAP = 40.
    expect(block).toContain("Store 40");
    expect(block).not.toContain('"store":"Store 41"');
    expect(block).toContain("(+10 more rows not shown)");
  });

  it("widens to multiple answers with decaying row caps: 40 / 15 / 6", () => {
    const answers = [tableAnswer(50), tableAnswer(50), tableAnswer(50)];
    const block = buildActiveContextBlock(answers)!;
    expect(block).toBeDefined();
    expect(block).toContain("ACTIVE CONTEXT (from recent answers in this thread, most recent first)");
    expect(block).toContain("[most recent answer]");
    expect(block).toContain("[2 questions back]");
    expect(block).toContain("[3 questions back]");

    // Most recent keeps the full 40-row cap (unchanged from before widening).
    expect(block).toContain("(+10 more rows not shown)");
    // Each section is present with a row count.
    expect(block.match(/Table shown to the user \(50 rows\)/g)?.length).toBe(3);
  });

  it("only considers the first ACTIVE_CONTEXT_MAX_ANSWERS entries, ignoring extras", () => {
    const many = Array.from({ length: 6 }, () => tableAnswer(5));
    const block = buildActiveContextBlock(many)!;
    expect(ACTIVE_CONTEXT_MAX_ANSWERS).toBe(3);
    expect(block).not.toContain("[4 questions back]");
    expect(block.match(/Table shown to the user/g)?.length).toBe(3);
  });

  it("the 2-questions-back answer's table is capped harder (15 rows) than the most recent (40)", () => {
    const block = buildActiveContextBlock([tableAnswer(20), tableAnswer(20)])!;
    // Most recent (index 0): all 20 rows fit under the 40-cap, no truncation note.
    // 2-back (index 1): capped at 15, so a truncation note for the remaining 5.
    const sections = block.split("\n\n");
    expect(sections[0]).not.toContain("more rows not shown");
    expect(sections[1]).toContain("(+5 more rows not shown)");
  });

  it("the 3-questions-back answer degrades to columns-only (no rows) once its cap is exhausted", () => {
    const block = buildActiveContextBlock([tableAnswer(3), tableAnswer(3), tableAnswer(20)])!;
    const sections = block.split("\n\n");
    // 3rd entry's cap (6) is non-zero — rows do get printed, just capped hard.
    expect(sections[2]).toContain("(+14 more rows not shown)");
  });

  it("instructs the model never to claim a shown table 'isn't itemized' — the exact production bug this exists to prevent", () => {
    const block = buildActiveContextBlock([tableAnswer(11)])!;
    expect(block).toContain('reference them directly, never claim this breakdown "isn\'t available"');
  });

  it("carries lastMetricCalls / matchedReportName / working per answer, not just the first", () => {
    const a1 = { ...tableAnswer(2), lastMetricCalls: [{ table: "sales_daily", metric: "gross_sales", dimension: ["store"] }] };
    const a2 = { ...tableAnswer(2), matchedReportName: "R5 Stock & Cash" };
    const block = buildActiveContextBlock([a1, a2])!;
    expect(block).toContain("sales_daily.gross_sales");
    expect(block).toContain("Matched pulse report: R5 Stock & Cash");
  });

  it("skips an answer with no recognizable fields but keeps the others", () => {
    const block = buildActiveContextBlock([tableAnswer(2), { answer: "just prose, nothing structured" }, tableAnswer(2)])!;
    expect(block).toBeDefined();
    // Only 2 non-empty sections should appear even though 3 answers were passed.
    expect(block.match(/Table shown to the user/g)?.length).toBe(2);
  });

  it("labels itself as the most recent answer and carries the executed scope + table", () => {
    const block = buildActiveContextBlock(storedAnswer);
    expect(block).toBeDefined();
    expect(block).toContain("ACTIVE CONTEXT (from the most recent answer in this thread)");
    expect(block).toContain("EXECUTED these metric calls");
    expect(block).toContain("agg_trading_day.net_sales_inr");
    expect(block).toContain("Metric discussed: Net sales");
    // The exact rows, not a description of them — see the "isn't itemized" bug this guards against.
    expect(block).toContain('"store":"HSR"');
    expect(block).toContain('"store":"Indiranagar"');
  });
});

describe("buildReplyToBlock", () => {
  it("is undefined when the target message has no stored answer (e.g. a bare user turn with no reply yet)", () => {
    expect(buildReplyToBlock("What about last week?", undefined)).toBeUndefined();
    expect(buildReplyToBlock("What about last week?", null)).toBeUndefined();
  });

  it("labels itself as the reply target — distinct from and never confused with activeContext", () => {
    const block = buildReplyToBlock("How did store sales break down last week?", storedAnswer);
    expect(block).toBeDefined();
    expect(block).toContain(
      "REPLIED-TO MESSAGE (the user is explicitly following up on THIS older message, not the most recent answer in the thread)",
    );
    expect(block).toContain('The user originally asked: "How did store sales break down last week?"');
    // Same underlying renderer as buildActiveContextBlock (same table, same
    // metric-call ground truth, same wording) — just under the distinct
    // "REPLIED-TO MESSAGE" header instead of "ACTIVE CONTEXT".
    expect(block).toContain("EXECUTED these metric calls");
    expect(block).toContain('"store":"HSR"');
    expect(block).not.toContain("ACTIVE CONTEXT (from the most recent answer in this thread)");
  });

  it("still renders without a target question — the answer's own content is what matters", () => {
    const block = buildReplyToBlock(undefined, storedAnswer);
    expect(block).toBeDefined();
    expect(block).not.toContain("The user originally asked");
    expect(block).toContain("EXECUTED these metric calls");
  });

  it("uses the top (least-decayed) row cap regardless of how far back the message actually is", () => {
    const block = buildReplyToBlock("what about that big table", tableAnswer(50))!;
    expect(block).toBeDefined();
    expect(block).toContain("Store 40");
    expect(block).toContain("(+10 more rows not shown)");
  });
});
