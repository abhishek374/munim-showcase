/**
 * stripUnattachableOffers — the prose-vs-verdict ship-gate (2026-09-10).
 * Reproduces the eval failures that motivated it (winner-B run): pulse-04
 * ("you can save this view as a custom pulse card to deliver every week"),
 * pulse-05 ("Confirm if you would like me to set up this bi-weekly pulse"),
 * alert-01 ("you can add this tracking card … using 'Add to pulse'") — each
 * shipped with boardCard.attachable false, so the button the prose named was
 * never rendered.
 */
import { describe, it, expect } from "vitest";
import { stripUnattachableOffers } from "./pipeline-steps.js";
import type { AskResult } from "./ask-service.js";
import type { BoardCardVerdict } from "./board-card-contract.js";

const base = (over: Partial<AskResult>): AskResult =>
  ({ answer: "", supportingData: null, confidence: "medium", followUps: [], ...over }) as unknown as AskResult;

const blocked = (...errors: string[]): BoardCardVerdict => ({ attachable: false, errors });

const residual = blocked(
  "1 review-gate finding(s) survived the revision pass — not shipping into an attachable card",
  'answer states "₹38.4Cr" which does not trace to any gathered metric result',
);
const noMetric = blocked("no valid dictionary metric refs in spec.metrics");
const proseCard = blocked('answerType "prose" — a board card needs table or chart data, prose has nothing to render');
const designBlocked = blocked(
  "design review: 1 issue(s) found — not shipping into an attachable card",
  "The table lacks a baseline or comparison point",
);

describe("stripUnattachableOffers", () => {
  it("removes the offer and appends the honest reason when the card is not attachable (pulse-04 case)", () => {
    const r = base({
      answer:
        "While no single pre-registered pulse report tracks monthly targets directly, you can save this view as a custom pulse card to deliver every week. " +
        "Over the last 7 days, network sales reached ₹5.35Cr against a weekday baseline of ₹3.55Cr (+50.8%).",
    });
    const stripped = stripUnattachableOffers(r, residual);
    expect(r.answer).not.toMatch(/pulse card/i);
    expect(r.answer).toContain("₹5.35Cr");
    expect(r.answer).toContain("This view can't be added as a card yet: a figure in it couldn't be traced to the gathered data.");
    expect(stripped).toHaveLength(1);
    expect(stripped[0]).toMatch(/^answer: removed offer of an unattachable card/);
  });

  it("names the missing dictionary metric as the reason (board-03 case)", () => {
    const r = base({ answer: "Jayanagar beat its baseline by +32.5%. This view can be added to your pulse standard as an R8 Store Scorecard report." });
    stripUnattachableOffers(r, noMetric);
    expect(r.answer).toBe("Jayanagar beat its baseline by +32.5%. This view can't be added as a card yet: no dictionary metric backs it.");
  });

  it("names the design review, and strips a set-up-this-pulse offer (pulse-05 case)", () => {
    const r = base({
      answer:
        "This tracking matches our registered R5 'Stock & Cash' pulse, which can be enabled to run on a bi-weekly cadence. " +
        "Across all 11 stores, current dead stock and frozen capital stand at ₹1.02Cr. " +
        "Confirm if you would like me to set up this bi-weekly pulse for you.",
    });
    const stripped = stripUnattachableOffers(r, designBlocked);
    expect(r.answer).toContain("₹1.02Cr");
    expect(r.answer).not.toMatch(/bi-weekly cadence|set up this bi-weekly pulse/i);
    expect(r.answer).toContain("This view can't be added as a card yet: it didn't pass the card design review.");
    expect(stripped).toHaveLength(2);
  });

  it("keeps the data half of a sentence whose offer is tacked on after a conjunction (alert-01 case)", () => {
    const r = base({
      answer:
        "While a standalone threshold trigger report is not in the pre-registered registry, R5 (Stock & Cash) monitors capital risks daily, " +
        "or you can add this tracking card directly to your WhatsApp pulse using 'Add to pulse'.",
    });
    stripUnattachableOffers(r, proseCard);
    expect(r.answer).toContain("R5 (Stock & Cash) monitors capital risks daily.");
    expect(r.answer).not.toMatch(/Add to pulse/i);
    expect(r.answer).toContain("This view can't be added as a card yet: this answer is prose, with no table or chart to render.");
  });

  it("strips 'approve this proposal card to add the comparison tile to your board' (card-05, gap-fixes run 10-Sep)", () => {
    const answer =
      "Koramangala led all locations with ₹78.42L (14.65% share of total). " +
      "Since weekday-matched baselines were not retrieved in this pass, share of total network sales is shown for comparative context; " +
      "approve this proposal card to add the comparison tile to your board.";
    const r = base({ answer });
    const stripped = stripUnattachableOffers(r, blocked("design review: 1 issue(s) found — not shipping into an attachable card"));
    expect(stripped).toHaveLength(1);
    expect(r.answer).not.toMatch(/approve this proposal|add the comparison tile/i);
    expect(r.answer).toContain("Koramangala led all locations with ₹78.42L");
    expect(r.answer).toMatch(/can't be added as a card yet: it didn't pass the card design review\.$/);
  });

  it("strips the rephrased 'can be configured to deliver … upon your confirmation' offer and the headline that repeats it (card-02, gap-fixes run 10-Sep)", () => {
    const offer = "This request matches the registered Weekly Review (R4) pulse report, which can be configured to deliver every week upon your confirmation.";
    const answer = offer + " Over the last 7 days, network net sales reached ₹5.35Cr, taking August MTD sales to ₹7.56Cr.";
    const r = base({ answer, card: { title: "Weekly Review", headline: offer } as never });
    const stripped = stripUnattachableOffers(r, blocked("design review: 1 issue(s) found — not shipping into an attachable card"));
    expect(stripped).toHaveLength(2);
    expect(r.answer).not.toMatch(/configured to deliver|upon your confirmation/i);
    expect(r.answer).toContain("network net sales reached ₹5.35Cr");
    expect(r.card?.headline).toBe("This view can't be added as a card yet: it didn't pass the card design review.");
  });

  it("never touches the prose when the card IS attachable (board-06 case)", () => {
    const answer = "Candles & Fragrance led revenue at ₹2.37Cr. Approve the proposal to add this tile to your board.";
    const supportingData = "Top 2 categories account for over 33% of total network turnover.";
    const r = base({ answer, supportingData });
    const stripped = stripUnattachableOffers(r, { attachable: true, errors: [] });
    expect(r.answer).toBe(answer);
    expect(r.supportingData).toBe(supportingData);
    expect(stripped).toEqual([]);
  });

  it("leaves prose that merely describes the data alone — including the Greeting Cards category and Card Box SKU", () => {
    const answer =
      "There are currently zero stores below target this month. " +
      "Greeting Cards generated ₹67.8L (4.9%) and you can add that to Drinkware's ₹2.30Cr for a third of turnover. " +
      "The Card Box (12) sold 40 units.";
    const r = base({ answer, supportingData: "Web channel MTD sales stand at ₹1.00Cr." });
    const stripped = stripUnattachableOffers(r, noMetric);
    expect(r.answer).toBe(answer);
    expect(r.supportingData).toBe("Web channel MTD sales stand at ₹1.00Cr.");
    expect(stripped).toEqual([]);
  });

  it("scrubs supportingData too, and puts the reason on the answer", () => {
    const r = base({
      answer: "Yelahanka holds ₹22.0L of frozen capital.",
      supportingData: "Frozen capital is 5.0% of stock value. You can pin this card to your board to track it weekly.",
    });
    const stripped = stripUnattachableOffers(r, noMetric);
    expect(r.supportingData).toBe("Frozen capital is 5.0% of stock value.");
    expect(r.answer).toBe("Yelahanka holds ₹22.0L of frozen capital. This view can't be added as a card yet: no dictionary metric backs it.");
    expect(stripped).toHaveLength(1);
    expect(stripped[0]).toMatch(/^supportingData: removed offer/);
  });

  it("never leaves an empty answer when the whole draft was an offer", () => {
    const r = base({ answer: "You can save this as a pulse card.", supportingData: "Let me know if you want this tile on your board." });
    const stripped = stripUnattachableOffers(r, noMetric);
    expect(r.answer).toBe("This view can't be added as a card yet: no dictionary metric backs it.");
    expect(r.supportingData).toBeNull();
    expect(stripped).toHaveLength(2);
  });

  describe("keeps the report-match statement the offer rode on (threeway 15-Sep)", () => {
    it("W pulse-01: '… matches registered report R1 (Morning Brief) and can be saved as a daily pulse' keeps the match", () => {
      const r = base({
        answer:
          "Yesterday (8 Aug 2026), network net sales reached ₹91.1L, beating the weekday-matched baseline of ₹77.1L by +18.2%. " +
          "This query matches registered report R1 (Morning Brief) and can be saved as a daily pulse on your request.",
      });
      const stripped = stripUnattachableOffers(r, designBlocked);
      expect(r.answer).toBe(
        "Yesterday (8 Aug 2026), network net sales reached ₹91.1L, beating the weekday-matched baseline of ₹77.1L by +18.2%. " +
          "This query matches registered report R1 (Morning Brief). This view can't be added as a card yet: it didn't pass the card design review.",
      );
      expect(stripped).toHaveLength(1);
    });

    it("W pulse-02: 'While … does not match a pre-registered pulse report type, you can save …' keeps the no-match, as a sentence", () => {
      const r = base({
        answer:
          "Network dead stock aged 90+ days totals ₹68.7L across 23 SKUs. " +
          "While this SKU-level analysis does not match a pre-registered pulse report type, you can save this custom answer card directly to your pulse using 'Add to a pulse'.",
      });
      stripUnattachableOffers(r, designBlocked);
      expect(r.answer).toContain("This SKU-level analysis does not match a pre-registered pulse report type.");
      expect(r.answer).not.toMatch(/Add to a pulse|you can save/i);
    });

    it("H alert-01: 'No pre-registered report exists … for this custom threshold alert, but you can save …' keeps the no-alert line", () => {
      const r = base({
        answer:
          "No pre-registered report exists specifically for this custom threshold alert, but you can save this view to your pulse using 'Add to a pulse'. " +
          "The highest concentration is in Yelahanka (₹22.0L), HSR Layout (₹14.8L), and Banashankari (₹12.8L).",
      });
      stripUnattachableOffers(r, residual);
      expect(r.answer).toMatch(/^No pre-registered report exists specifically for this custom threshold alert\. The highest concentration/);
      expect(r.answer).not.toMatch(/Add to a pulse/i);
    });

    it("a lead-in that is not a report statement still goes with its offer", () => {
      const r = base({ answer: "To track ₹70L thresholds, you can add this card to your pulse." });
      stripUnattachableOffers(r, noMetric);
      expect(r.answer).toBe("This view can't be added as a card yet: no dictionary metric backs it.");
    });
  });

  it("is a no-op when there is no verdict at all", () => {
    const r = base({ answer: "You can add this card to your board." });
    expect(stripUnattachableOffers(r, undefined)).toEqual([]);
    expect(r.answer).toBe("You can add this card to your board.");
  });
});
