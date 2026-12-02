/**
 * stateUnacknowledgedUnavailable (answer-validator.ts): an item the answer's
 * own contract marks not_available, and the answer never mentions, is stated
 * in code at finalize with the contract's reason. Prod, 18-Nov-2026: "has my
 * visitor count changed?" left the week-over-week visitors out with no word.
 */
import { describe, expect, it } from "vitest";
import { acknowledgesUnavailable, stateUnacknowledgedUnavailable } from "./answer-validator.js";
import type { AnswerContractCoverage, AskResult } from "./ask-service.js";

const VISITORS = "unique human visitors (unique clients), last 7 days vs prior 7 days";
const REASON =
  "Distinct visitors are kept only for trailing windows ending 2026-11-17; the prior 7-day window (2026-11-04 to 2026-11-10) cannot be computed";

const FLAGGED = ['[contract:unacknowledged] the answer marks contract item "x" as not_available but never says so to the reader'];

function result(answer: string, items: string[], coverage: AnswerContractCoverage[]): AskResult {
  return { answer, contract: { items, coverage } } as unknown as AskResult;
}

describe("stateUnacknowledgedUnavailable", () => {
  it("states a silent not-available item with its reason, as a line after the answer", () => {
    const r = result("Net sales held at ₹17.3L last week. Two stores ran out of the bestseller.", [VISITORS, "net sales"], [
      { item: VISITORS, status: "not_available", reason: REASON },
      { item: "net sales", status: "covered", evidence: "e0" },
    ] as AnswerContractCoverage[]);
    const lines = stateUnacknowledgedUnavailable(r, FLAGGED);
    expect(lines).toEqual([`Not available: ${VISITORS}. ${REASON}.`]);
    expect(r.answer).toBe(`Net sales held at ₹17.3L last week. Two stores ran out of the bestseller.\n\nNot available: ${VISITORS}. ${REASON}.`);
    // the validator would now count it as told to the reader
    expect(acknowledgesUnavailable(VISITORS, [r.answer])).toBe(true);
  });

  it("an item the answer already mentions is left alone", () => {
    const answer = "Visitor counts for the prior week are not available, so I can't compare visitors week over week.";
    const r = result(answer, [VISITORS], [{ item: VISITORS, status: "not_available", reason: REASON }] as AnswerContractCoverage[]);
    expect(stateUnacknowledgedUnavailable(r, FLAGGED)).toEqual([]);
    expect(r.answer).toBe(answer);
  });

  it("no reason → the item alone; several silent items → one line each", () => {
    const r = result("Sales were flat.", ["repeat rate", "RTO share by courier"], [
      { item: "repeat rate", status: "not_available" },
      { item: "RTO share by courier", status: "not_available", reason: "No shipping partner is connected." },
    ] as AnswerContractCoverage[]);
    expect(stateUnacknowledgedUnavailable(r, FLAGGED)).toEqual(["Not available: repeat rate.", "Not available: RTO share by courier. No shipping partner is connected."]);
  });

  it("the review did not flag a silence → nothing is added (the validator is the judge)", () => {
    const r = result("Sales were flat.", ["repeat rate"], [{ item: "repeat rate", status: "not_available" }] as AnswerContractCoverage[]);
    expect(stateUnacknowledgedUnavailable(r, [])).toEqual([]);
    expect(r.answer).toBe("Sales were flat.");
  });

  it("'not tracked' counts as telling the reader", () => {
    expect(
      acknowledgesUnavailable("average days between 1st and 2nd order", ["The days between a first and second order are not tracked in the semantic layer."]),
    ).toBe(true);
  });

  it("no contract, covered items only, or no coverage entry → nothing", () => {
    expect(stateUnacknowledgedUnavailable({ answer: "x" } as AskResult, FLAGGED)).toEqual([]);
    expect(stateUnacknowledgedUnavailable(result("x", ["net sales"], [{ item: "net sales", status: "covered", evidence: "e0" }] as AnswerContractCoverage[]), FLAGGED)).toEqual([]);
    expect(stateUnacknowledgedUnavailable(result("x", ["net sales"], []), FLAGGED)).toEqual([]);
  });
});
