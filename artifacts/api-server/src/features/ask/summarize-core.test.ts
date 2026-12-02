/**
 * Summarize-and-continue + board-instructions drafting, pure halves.
 * The LLM halves are exercised by the live E2E; these pin the contracts
 * that don't need a model: prompt shape and tolerant parsing.
 */
import { describe, expect, it } from "vitest";
import { buildSummarizePrompt, parseSummary } from "./summarize-core.js";
import {
  buildInstructionsDraftPrompt,
  parseInstructionsDraft,
} from "../boards/instructions-draft-core.js";

describe("buildSummarizePrompt", () => {
  it("includes both roles and forbids numbers", () => {
    const p = buildSummarizePrompt([
      { role: "user", text: "make the funnel weekly" },
      { role: "munim", text: "Done — proposed the weekly view." },
    ]);
    expect(p).toContain("USER: make the funnel weekly");
    expect(p).toContain("MUNIM: Done");
    expect(p).toMatch(/NO numbers/i);
  });

  it("truncates very long turns instead of ballooning the prompt", () => {
    const p = buildSummarizePrompt([{ role: "user", text: "x".repeat(5000) }]);
    expect(p.length).toBeLessThan(2500);
  });
});

describe("parseSummary", () => {
  it("strips code fences and trims", () => {
    expect(parseSummary("```\n- did a thing\n```")).toBe("- did a thing");
  });
  it("rejects empty or trivial output", () => {
    expect(parseSummary("")).toBeNull();
    expect(parseSummary("ok")).toBeNull();
    expect(parseSummary(undefined)).toBeNull();
  });
});

describe("buildInstructionsDraftPrompt", () => {
  it("carries the board's tiles and grain, and demands conventions only", () => {
    const p = buildInstructionsDraftPrompt({
      title: "Product Catalogue",
      grain: "weekly",
      cards: [{ title: "Top sellers", question: "top SKUs by units last 7 days" }],
      specTiles: [{ title: "Catalog pulse", question: "stat-band metrics day by day" }],
    });
    expect(p).toContain('"Product Catalogue"');
    expect(p).toContain("grain: weekly");
    expect(p).toContain("Top sellers");
    expect(p).toContain("[built-in]");
    expect(p).toMatch(/never data values/i);
  });
});

describe("parseInstructionsDraft", () => {
  it("keeps a normal draft", () => {
    const d = parseInstructionsDraft("— Always compare against target\n— Weekly grain");
    expect(d).toContain("Weekly grain");
  });
  it("rejects garbage", () => {
    expect(parseInstructionsDraft("   ")).toBeNull();
    expect(parseInstructionsDraft(null)).toBeNull();
  });
});
