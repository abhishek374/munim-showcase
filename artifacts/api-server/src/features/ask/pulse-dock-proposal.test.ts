/**
 * The pulse dock's answer-card lanes, logged (live test 15-Sep: an approved
 * "Add units sold as a column" pulse card edit left ask_llm_run.proposal null,
 * because answer-card edits carry no pulseProposal object). pulseDockProposal
 * mirrors PulseDock.tsx's lanes so the route records them.
 */
import { describe, it, expect } from "vitest";
import { pulseDockProposal } from "./card-proposals.js";

const table = { tableData: [{ Store: "Koramangala", Units: 120 }] };

describe("pulseDockProposal", () => {
  it("a card-scoped answer with data replaces that card; a whole-pulse answer with data adds one", () => {
    expect(pulseDockProposal("pulse-card", table)).toBe("replace_card");
    expect(pulseDockProposal("pulse", table)).toBe("add_card");
    expect(pulseDockProposal("pulse-card", { chartData: [{ label: "a", value: 1 }] })).toBe("replace_card");
  });

  it("no data, the WhatsApp version, or a non-pulse context proposes nothing", () => {
    expect(pulseDockProposal("pulse-card", { tableData: [], chartData: null })).toBeUndefined();
    expect(pulseDockProposal("pulse-wa", table)).toBeUndefined();
    expect(pulseDockProposal("board", table)).toBeUndefined();
    expect(pulseDockProposal(undefined, table)).toBeUndefined();
  });
});
