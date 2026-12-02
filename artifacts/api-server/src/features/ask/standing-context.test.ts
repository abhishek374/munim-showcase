/**
 * Standing context (27-Sep-2026): rule 19 of the answer prompt, behind
 * ASK_STANDING_CONTEXT_MARKER, and the stored form of an answer. Pure: no DB,
 * no data service, no LLM.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./rca-patterns.js", () => ({ getRcaPriors: vi.fn(), saveRcaPattern: vi.fn() }));
vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } }, ThinkingLevel: { LOW: "LOW" } }));
vi.mock("@workspace/db", () => ({ pool: {}, db: {} }));

const flags = vi.hoisted(() => ({ marker: false }));
vi.mock("./config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./config.js")>();
  return {
    ...real,
    get ASK_STANDING_CONTEXT_MARKER() {
      return flags.marker;
    },
  };
});

import { buildSystemPrompt } from "./pipeline-steps.js";
import { STANDING_CONTEXT_RULE, STANDING_SNAPSHOT_HEADER, SNAPSHOT_MARKER, STORE_LIST_MARKER, withoutStandingContext } from "./standing-context.js";
import type { AskResult } from "./ask-service.js";

const RULE = "19. STANDING CONTEXT";
const prompt = (context = "CONTEXT-A", gathered = "GATHERED-A") =>
  buildSystemPrompt("STORES-A", "SNAP", context, "PLANNER-A", undefined, undefined, ["v4_trading_day"], gathered);

function commonPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

beforeEach(() => {
  flags.marker = false;
});

describe("rule 19 — the answer prompt marks a standing-context fact", () => {
  it("flag off: the rule is absent and the prompt is the flag-on prompt minus exactly the rule block", () => {
    const off = prompt();
    expect(off).not.toContain(RULE);
    expect(off).not.toContain("STANDING SNAPSHOT");
    flags.marker = true;
    const on = prompt();
    expect(on.replace(`\n${STANDING_CONTEXT_RULE}\n`, "").replace(`\n${STANDING_SNAPSHOT_HEADER()}`, "")).toBe(off);
  });

  it("flag on: the snapshot carries its own label, directly above it, with the sentence to copy", () => {
    flags.marker = true;
    const on = prompt();
    const at = on.indexOf(STANDING_SNAPSHOT_HEADER());
    expect(at).toBeGreaterThan(on.indexOf("Everything below this line is specific to THIS question"));
    // nothing between the label and the block it labels
    expect(on.slice(at + STANDING_SNAPSHOT_HEADER().length, at + STANDING_SNAPSHOT_HEADER().length + 5)).toBe("\nSNAP");
    expect(on.indexOf(STANDING_SNAPSHOT_HEADER(), at + 1)).toBe(-1);
    expect(STANDING_SNAPSHOT_HEADER()).toContain(`${SNAPSHOT_MARKER} (8 Aug 2026)`);
    expect(STANDING_SNAPSHOT_HEADER()).toContain("none of it was fetched for this one");
    expect(STANDING_SNAPSHOT_HEADER()).toContain("Use the block's own DATA AS OF date");
  });

  it("flag on: it is the last rule, after rule 18 and before the first per-question byte", () => {
    flags.marker = true;
    const a = prompt();
    const b = prompt("CONTEXT-B", "GATHERED-B");
    const at = a.indexOf(RULE);
    expect(at).toBeGreaterThan(a.indexOf("18. ANSWER CONTRACT"));
    expect(at).toBeLessThan(a.indexOf("Everything below this line is specific to THIS question"));
    expect(a.indexOf(RULE, at + 1)).toBe(-1);
    // Static head: the whole rule sits inside the prefix two questions share.
    expect(at + STANDING_CONTEXT_RULE.length).toBeLessThan(commonPrefixLength(a, b));
  });

  it("names both markers, the two fields it governs and the two baselines' labels", () => {
    const flat = STANDING_CONTEXT_RULE.replace(/\s+/g, " ");
    expect(flat).toContain(`"${SNAPSHOT_MARKER} (<the DATA AS OF date>)"`);
    expect(flat).toContain(`"${STORE_LIST_MARKER}"`);
    expect(flat).toContain('"answer" or "supportingData"');
    expect(flat).toContain('"weekday-matched baseline" is not a "target"');
    expect(flat).toContain('"flat planning baseline"');
    expect(flat).toContain("when this question's calls failed or returned nothing");
  });
});

describe("withoutStandingContext — the stored form of an answer", () => {
  const answer = { answer: "Sales were ₹91.1L.", followUps: [] } as unknown as AskResult;

  it("drops the field and nothing else, leaving the caller's copy alone", () => {
    const live: AskResult = { ...answer, standingContext: { dataSnapshot: "SNAP", storeList: "STORES" } };
    const stored = withoutStandingContext(live);
    expect("standingContext" in stored).toBe(false);
    expect(stored).toEqual(answer);
    expect(live.standingContext).toEqual({ dataSnapshot: "SNAP", storeList: "STORES" });
  });

  it("returns an answer that never had the field as is", () => {
    expect(withoutStandingContext(answer)).toBe(answer);
  });
});
