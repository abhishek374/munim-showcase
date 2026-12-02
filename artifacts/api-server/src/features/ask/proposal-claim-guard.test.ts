/**
 * stripUnbackedProposalClaims — the prose must not ask for an approval or an
 * activation the answer has no control for (live test 15-Sep, findings 1 and
 * 5): plain Ask "Add this to my board." answered "Please approve the proposal
 * card to place this tile on your board" with no proposal strip; "Send me net
 * sales by store every morning at 9." answered "Confirm if you would like me to
 * activate this daily pulse" with an "Activate R8 …" chip and no action.
 */
import { describe, it, expect } from "vitest";
import { stripUnbackedProposalClaims } from "./pipeline-steps.js";
import type { AskResult } from "./ask-service.js";

const base = (over: Partial<AskResult>): AskResult =>
  ({ answer: "", supportingData: null, confidence: "medium", followUps: [], tableData: null, chartData: null, ...over }) as unknown as AskResult;

describe("stripUnbackedProposalClaims", () => {
  it("drops the approve-the-proposal-card sentence when there is no proposal, keeping the data", () => {
    const r = base({ answer: "Indiranagar led the week with ₹44.1L. Please approve the proposal card to place this tile on your board." });
    const notes = stripUnbackedProposalClaims(r);
    expect(r.answer).toBe("Indiranagar led the week with ₹44.1L.");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^answer: removed a claim of a proposal/);
  });

  it("drops a confirm-to-activate sentence and the 'Activate R8 …' follow-up and suggestion", () => {
    const r = base({
      answer: "This matches the registered R8 Store Scorecard report. Confirm if you would like me to activate this daily pulse.",
      followUps: ["Activate R8 Store Scorecard every morning", "Which store fell furthest below baseline?"],
      card: { title: "Store Scorecard", headline: "Confirm if you would like me to activate this daily pulse.", baseline: null, suggestions: [{ kind: "question", text: "Activate R8 Store Scorecard" }] },
    } as Partial<AskResult>);
    stripUnbackedProposalClaims(r);
    expect(r.answer).toBe("This matches the registered R8 Store Scorecard report.");
    expect(r.followUps).toEqual(["Which store fell furthest below baseline?"]);
    expect(r.card?.suggestions).toEqual([]);
    expect(r.card?.headline).toBe("This matches the registered R8 Store Scorecard report.");
  });

  it("an answer that WAS only the claim falls back to reading its table", () => {
    const r = base({ answer: "I have created a proposal card for this view.", tableData: [{ Store: "Indiranagar", Sales: "₹44.1L" }] });
    stripUnbackedProposalClaims(r);
    expect(r.answer).not.toMatch(/proposal/i);
    expect(r.answer.length).toBeGreaterThan(0);
  });

  it("leaves everything alone when a proposal IS on the answer, and leaves an ordinary add-to-board offer alone", () => {
    const withProposal = base({
      answer: "Indiranagar led. Please approve the proposal card to place this tile on your board.",
      boardProposal: { action: "add", boardSlug: null, targetCardId: null, targetTitle: null, similarity: null, reason: "r" },
    });
    expect(stripUnbackedProposalClaims(withProposal)).toEqual([]);
    expect(withProposal.answer).toMatch(/approve the proposal card/);
    const draft = base({ answer: "Confirm if you would like me to activate this daily pulse.", pulseDraft: {} as never });
    expect(stripUnbackedProposalClaims(draft)).toEqual([]);
    const ordinary = base({ answer: "Indiranagar led the week. You can add this to a board from the menu." });
    expect(stripUnbackedProposalClaims(ordinary)).toEqual([]);
    expect(ordinary.answer).toBe("Indiranagar led the week. You can add this to a board from the menu.");
  });
});
