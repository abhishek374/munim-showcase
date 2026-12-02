/**
 * answer-card-meta — the creation-meta gate (issue 4, 2026-08-29).
 * Reproduces the two observed offenders verbatim: the store×month card
 * (12:42, "No registered pulse report matches…" shipped twice) and the
 * channel×month proposal card (12:49, "I have drafted a proposal… Approve
 * the proposal in the board interface to apply this card layout").
 */
import { describe, it, expect } from "vitest";
import {
  buildAnswerChatModel,
  cleanAnswerCardTitle,
  sanitizeAnswerCardSpec,
  stripCreationMeta,
} from "./answer-card-meta.js";

const STORE_MONTH =
  "No registered pulse report matches this custom multi-metric monthly MTD run-rate and prior-month comparison specification, and prior-month MTD run-rate data is currently not captured in this view. Across the network, current MTD net sales stand at ₹9.70Cr against a 143% MTD pace. Below is the available store-by-store MTD sales against full-month targets.";

const CHANNEL_MONTH =
  "I have drafted a proposal for this aggregated card. For the physical store network, MTD sales stand at ₹9.70Cr (with ₹27.50Cr over the last 30 days), while Web target is ₹3.40Cr with a 36.77% target achievement to date. However, channel-level run-rate pacing (RV) and prior-month targets/sales were not gathered in this run, so those columns cannot be populated without additional historical queries. Approve the proposal in the board interface to apply this card layout.";

describe("stripCreationMeta", () => {
  it("drops the registry-mismatch narration but keeps the data sentences (store×month case)", () => {
    const out = stripCreationMeta(STORE_MONTH);
    expect(out).not.toMatch(/registered pulse report/i);
    expect(out).toContain("₹9.70Cr");
    expect(out).toContain("143% MTD pace");
    expect(out).toContain("store-by-store MTD sales");
  });

  it("drops proposal/approval/gathering narration but keeps the figures (channel×month case)", () => {
    const out = stripCreationMeta(CHANNEL_MONTH);
    expect(out).not.toMatch(/drafted a proposal/i);
    expect(out).not.toMatch(/approve the proposal/i);
    expect(out).not.toMatch(/not gathered in this run/i);
    expect(out).toContain("₹9.70Cr");
    expect(out).toContain("₹3.40Cr");
    expect(out).toContain("36.77%");
  });

  it("returns empty when every sentence is meta — no narrative beats a birth story", () => {
    expect(stripCreationMeta("No registered pulse report matches this specification.")).toBe("");
  });

  it("leaves ordinary data narration completely untouched", () => {
    const prose =
      "On 2026-08-08, the network generated ₹1.17Cr in net sales, beating the weekday-matched baseline of ₹1.11Cr by +5.4%. Koramangala led store sales while Yelahanka logged the lowest total.";
    expect(stripCreationMeta(prose)).toBe(prose);
  });
});

describe("sanitizeAnswerCardSpec", () => {
  it("cleans answer and supportingData inside an answer spec without mutating the original", () => {
    const spec = {
      kind: "answer",
      question: "aggregated card",
      answer: { answer: CHANNEL_MONTH, supportingData: STORE_MONTH, tableData: [{ Channel: "Web" }] },
      entityRow: null,
    };
    const out = sanitizeAnswerCardSpec(spec) as typeof spec;
    expect(out).not.toBe(spec);
    expect(out.answer.answer).not.toMatch(/proposal/i);
    expect(out.answer.supportingData).not.toMatch(/registered pulse report/i);
    expect(out.answer.tableData).toEqual([{ Channel: "Web" }]);
    // The chat's own copy is untouched — only the card's copy is cleaned.
    expect(spec.answer.answer).toBe(CHANNEL_MONTH);
  });

  it("passes non-answer specs through untouched (report/registry/tile cards)", () => {
    const registry = { renderer: "tile:sales-snapshot", source: [] };
    expect(sanitizeAnswerCardSpec(registry)).toBe(registry);
    expect(sanitizeAnswerCardSpec(null)).toBe(null);
  });

  it("returns the same reference when there is nothing to strip", () => {
    const spec = { kind: "answer", answer: { answer: "Sales were ₹1.2Cr yesterday." } };
    expect(sanitizeAnswerCardSpec(spec)).toBe(spec);
  });
});

describe("buildAnswerChatModel", () => {
  it("packages question + sanitized answer + as-of date", () => {
    const spec = {
      kind: "answer",
      question: "How did the network trade?",
      answer: { answer: CHANNEL_MONTH, tableData: [{ Channel: "Web" }] },
    };
    const model = buildAnswerChatModel(spec, new Date("2026-08-29T07:15:00Z"));
    expect(model).not.toBeNull();
    expect(model!.question).toBe("How did the network trade?");
    expect(model!.asOf).toBe("2026-08-29");
    // Sanitized even here — cards saved BEFORE the store-time gate existed
    // come out clean without a migration.
    expect(model!.answer.answer).not.toMatch(/drafted a proposal/i);
    expect(model!.answer.answer).toContain("₹9.70Cr");
    expect(model!.answer.tableData).toEqual([{ Channel: "Web" }]);
  });

  it("returns null when the spec holds no answer — the prior digest card stays", () => {
    expect(buildAnswerChatModel({ kind: "answer" }, null)).toBeNull();
    expect(buildAnswerChatModel(null, null)).toBeNull();
    expect(buildAnswerChatModel({ renderer: "tile:sales-snapshot" }, null)).toBeNull();
  });
});

describe("cleanAnswerCardTitle", () => {
  // The 30-Aug offenders verbatim: narration shipped as a card title, a
  // pulse name and the digest's red header.
  it("replaces narration titles with the question", () => {
    expect(
      cleanAnswerCardTitle(
        "I have drafted a proposal for this aggregated card. For the physical store netwo",
        "Channel sales vs target this month",
      ),
    ).toBe("Channel sales vs target this month");
    expect(
      cleanAnswerCardTitle(
        "Choose to edit it if they want to, and then approve on their site.",
        "Channel sales vs target this month",
      ),
    ).toBe("Channel sales vs target this month");
  });

  it("keeps a title that already reads as a name", () => {
    expect(cleanAnswerCardTitle("Category Sales Ranking (14-Day)", "whatever")).toBe(
      "Category Sales Ranking (14-Day)",
    );
    expect(cleanAnswerCardTitle("Trailing 14-Day Category Sales", null)).toBe(
      "Trailing 14-Day Category Sales",
    );
  });

  it("keeps the original when the fallback is narration too, and nulls on nothing", () => {
    expect(cleanAnswerCardTitle("I have drafted a proposal", "I have drafted a proposal")).toBe(
      "I have drafted a proposal",
    );
    expect(cleanAnswerCardTitle("", null)).toBeNull();
    expect(cleanAnswerCardTitle(null, null)).toBeNull();
  });
});

describe("the 24-Nov headline offender", () => {
  const HEADLINE =
    "The built-in Category Performance card layout cannot be filtered in place, but here is the proposal to replace it with a custom non-zero categories card. Over the last 7 days (17–23 Nov), 49 active categories generated ₹6.46L.";

  it("drops the creation sentence, keeps the figure sentence", () => {
    expect(stripCreationMeta(HEADLINE)).toBe("Over the last 7 days (17–23 Nov), 49 active categories generated ₹6.46L.");
  });

  it("cleans answer.card.headline on the way into a pulse card", () => {
    const spec = {
      kind: "answer",
      answer: { answer: "DIY kit led with ₹3.95L.", card: { title: "Active categories", headline: HEADLINE } },
    };
    const out = sanitizeAnswerCardSpec(spec) as typeof spec;
    expect(out.answer.card.headline).toBe("Over the last 7 days (17–23 Nov), 49 active categories generated ₹6.46L.");
    expect(out.answer.card.title).toBe("Active categories");
    expect(out.answer.answer).toBe("DIY kit led with ₹3.95L.");
  });

  it("keeps a plain data sentence about cards untouched", () => {
    expect(stripCreationMeta("Gift card sales rose 12% to ₹40K.")).toBe("Gift card sales rose 12% to ₹40K.");
  });
});
