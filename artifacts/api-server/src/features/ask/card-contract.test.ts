import { describe, expect, it } from "vitest";
import { buildCardContract, titleFromQuestion } from "./card-contract.js";

describe("card contract — validate the shape, repair deterministically", () => {
  it("keeps a good card as is and folds followUps into question suggestions", () => {
    const { card, repairs } = buildCardContract(
      {
        card: { title: "Top online SKUs · yesterday", headline: "Bags led at ₹47.2K.", baseline: "weekday baseline", suggestions: [{ kind: "metric", text: "Add gross margin per SKU" }] },
        followUps: ["Why did bags lead?"],
      },
      "Add a card with the top ten SKUs",
    );
    expect(repairs).toEqual([]);
    expect(card.title).toBe("Top online SKUs · yesterday");
    // Only follow-up questions → logged, not silent.
    expect(buildCardContract({ card: { title: "Store sales" }, followUps: ["Why?"] }, "q").repairs[0]).toMatch(/no metric\/baseline\/formatting suggestion/);
    expect(card.suggestions).toEqual([
      { kind: "metric", text: "Add gross margin per SKU" },
      { kind: "question", text: "Why did bags lead?" },
    ]);
  });

  it("an imperative or narrated title is replaced: spec name, else code title, else the question minus its preamble", () => {
    const q = "Add a card with net sales by store for each of the last 7 days";
    const a = buildCardContract({ card: { title: q }, spec: { name: "Store Sales · 7 days" } }, q);
    expect(a.card.title).toBe("Store Sales · 7 days");
    expect(a.repairs[0]).toMatch(/is not a name/);
    const b = buildCardContract({ card: { title: "I have drafted a proposal for this card" }, spec: { name: q } }, q, "Net Sales by Store by day · last 7 days");
    expect(b.card.title).toBe("Net Sales by Store by day · last 7 days");
    const c = buildCardContract({}, q);
    expect(c.card.title).toBe("Net sales by store for each of the last 7 days");
  });

  it("the headline is one sentence, taken from the prose when the model gave none", () => {
    const { card } = buildCardContract({ answer: "Koramangala led with ₹16.0L. Yelahanka trailed at ₹4.2L." }, "Sales by store yesterday");
    expect(card.headline).toBe("Koramangala led with ₹16.0L.");
  });

  it("a malformed card is logged and rebuilt, never thrown", () => {
    const { card, repairs } = buildCardContract({ card: { title: 7, suggestions: "none" } }, "Top 5 stores");
    expect(card.title).toBe("Top 5 stores");
    expect(repairs[0]).toMatch(/did not match the schema/);
  });

  it("titleFromQuestion strips the preamble", () => {
    expect(titleFromQuestion("Add a card that shows yesterday's sales by store")).toBe("Yesterday's sales by store");
    expect(titleFromQuestion("Top 5 stores by sales?")).toBe("Top 5 stores by sales");
  });
});
