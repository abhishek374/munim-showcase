/**
 * /skillify's pure halves. The LLM call is not under test (it's one
 * generateContent), but everything around it is: the compression prompt must
 * be built from the USER's asks only, and the parse must be tolerant of
 * fences yet strict about emptiness — a skill with no prompt is not a skill.
 */
import { describe, expect, it } from "vitest";
import { buildSkillifyPrompt, parseSkillDraft } from "./skillify-core.js";

describe("buildSkillifyPrompt", () => {
  it("includes the user's asks and excludes Munim's replies", () => {
    const prompt = buildSkillifyPrompt([
      { role: "user", text: "make the funnel tile weekly" },
      { role: "munim", text: "Here is the weekly funnel. Net sales ₹1.05Cr." },
      { role: "user", text: "now add a baseline comparison" },
    ]);
    expect(prompt).toContain("- make the funnel tile weekly");
    expect(prompt).toContain("- now add a baseline comparison");
    expect(prompt).not.toContain("₹1.05Cr");
  });
});

describe("parseSkillDraft", () => {
  it("parses raw JSON", () => {
    const draft = parseSkillDraft('{"name": "Weekly funnel with baseline", "prompt": "Show the funnel weekly vs baseline."}');
    expect(draft).toEqual({ name: "Weekly funnel with baseline", prompt: "Show the funnel weekly vs baseline." });
  });

  it("strips markdown fences", () => {
    const draft = parseSkillDraft('```json\n{"name": "A", "prompt": "B"}\n```');
    expect(draft).toEqual({ name: "A", prompt: "B" });
  });

  it("returns null for prose, empty fields, or garbage — never invents", () => {
    expect(parseSkillDraft("Sure! Here is your skill…")).toBeNull();
    expect(parseSkillDraft('{"name": "", "prompt": "x"}')).toBeNull();
    expect(parseSkillDraft('{"name": "x"}')).toBeNull();
    expect(parseSkillDraft(null)).toBeNull();
  });

  it("caps runaway lengths", () => {
    const draft = parseSkillDraft(JSON.stringify({ name: "n".repeat(300), prompt: "p".repeat(5000) }))!;
    expect(draft.name.length).toBeLessThanOrEqual(80);
    expect(draft.prompt.length).toBeLessThanOrEqual(2000);
  });
});

describe("parseSkillSaveAsk", () => {
  it("detects the imperative chat forms, with and without a name", async () => {
    const { parseSkillSaveAsk } = await import("./skillify-core.js");
    expect(parseSkillSaveAsk("save this as a skill called test")).toEqual({ name: "test" });
    expect(parseSkillSaveAsk("Create a skill named weekly funnel report")).toEqual({ name: "weekly funnel report" });
    expect(parseSkillSaveAsk("please save this conversation as a skill")).toEqual({});
  });

  it("detects the slash commands, name optional", async () => {
    const { parseSkillSaveAsk } = await import("./skillify-core.js");
    expect(parseSkillSaveAsk("/createskill test")).toEqual({ name: "test" });
    expect(parseSkillSaveAsk("/skillify")).toEqual({});
  });

  it("never triggers on questions or ordinary asks", async () => {
    const { parseSkillSaveAsk } = await import("./skillify-core.js");
    expect(parseSkillSaveAsk("how do I save a skill?")).toBeNull();
    expect(parseSkillSaveAsk("what skills do I have")).toBeNull();
    expect(parseSkillSaveAsk("net sales by store last 7 days")).toBeNull();
  });
});
