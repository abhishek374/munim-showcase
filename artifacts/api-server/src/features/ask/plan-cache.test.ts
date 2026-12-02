/**
 * Contract: the plan cache is EXACT-keyed. Two questions are the same entry
 * only when they are the same words (case and whitespace aside) under the
 * same model, destination and static prompt. There is deliberately no
 * similarity, embedding or threshold in this key — a cache that cannot say
 * "this is a different question" fabricates by serving the wrong plan
 * (García Gordon, TDS 24-Sep-2026; T2a of
 * .agents/specs/tds-reading-2026-09-27-plan.md). A one-word change, above
 * all a negation, must miss.
 */
import { describe, it, expect } from "vitest";
import { planCacheKey } from "./plan-cache.js";

const base = { model: "gemini-pro", destination: "chat", prompt: "STATIC PLANNER PROMPT v1" };

describe("planCacheKey — exact match on the normalised question", () => {
  it("ignores case and runs of whitespace", () => {
    const a = planCacheKey({ ...base, question: "Net sales  yesterday" });
    const b = planCacheKey({ ...base, question: "net sales yesterday " });
    expect(a).toBe(b);
  });

  it("misses on a one-word change, including a negation", () => {
    const withGst = planCacheKey({ ...base, question: "Net sales with GST last week" });
    const withoutGst = planCacheKey({ ...base, question: "Net sales without GST last week" });
    expect(withGst).not.toBe(withoutGst);
    const hsr = planCacheKey({ ...base, question: "Net sales at HSR Layout yesterday" });
    const jp = planCacheKey({ ...base, question: "Net sales at JP Nagar yesterday" });
    expect(hsr).not.toBe(jp);
  });

  it("misses when the model, the destination or the static prompt changes", () => {
    const q = { question: "Net sales yesterday" };
    const k = planCacheKey({ ...base, ...q });
    expect(planCacheKey({ ...base, ...q, model: "gemini-flash" })).not.toBe(k);
    expect(planCacheKey({ ...base, ...q, destination: "pulse" })).not.toBe(k);
    expect(planCacheKey({ ...base, ...q, prompt: "STATIC PLANNER PROMPT v2" })).not.toBe(k);
  });
});
