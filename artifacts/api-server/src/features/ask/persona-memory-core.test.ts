/**
 * The pure half of durable memory: the trivial-thread gate, the digest, the
 * code-side merge, and the renderings. Pure module — no mocks needed.
 */
import { describe, expect, it } from "vitest";
import {
  MEMORY_MIN_NEW_MESSAGES,
  PERSONA_LIMITS,
  applyPersonaUpdate,
  buildThreadDigest,
  emptyPersona,
  isEmptyPersona,
  normalizePersona,
  renderDurableMemoryBlock,
  renderPersonaForUser,
  shouldFoldThread,
  type UserPersona,
} from "./persona-memory-core.js";

const user = (text: string) => ({ role: "user", text, answer: null });
const munim = (text: string, answered = true) => ({ role: "munim", text, answer: answered ? { answer: text } : null });

describe("shouldFoldThread — the trivial-thread gate", () => {
  it("a lone question with one answer is trivial", () => {
    expect(shouldFoldThread([user("revenue yesterday"), munim("₹4.2L")], 0)).toBe(false);
  });

  // T2b abstention audit (27-Sep): the extraction call is never made for a
  // thread that cannot show a pattern, so it can never write a persona.
  it("an empty thread, a thread of greetings, or one just under the threshold never folds — no extraction, no persona update", () => {
    expect(shouldFoldThread([], 0)).toBe(false);
    expect(shouldFoldThread([user("hi")], 0)).toBe(false);
    expect(shouldFoldThread([user("hi"), munim("Hello! Ask me about sales.", false), user("thanks"), munim("Any time.", false)], 0)).toBe(false);
    expect(shouldFoldThread([user("q1"), munim("a1"), user("q2")], 0)).toBe(false);
    // A folded count past the end of the thread is an empty fresh slice.
    expect(shouldFoldThread([user("q1"), munim("a1"), user("q2"), munim("a2")], 10)).toBe(false);
  });

  it("two full exchanges with a real answer is the smallest thread that counts", () => {
    expect(MEMORY_MIN_NEW_MESSAGES).toBe(4);
    expect(shouldFoldThread([user("q1"), munim("a1"), user("q2"), munim("a2")], 0)).toBe(true);
  });

  it("four messages that never reached the planner (no answer payload) do not count", () => {
    // e.g. a web thread seeded with prose replies only.
    expect(shouldFoldThread([user("q1"), munim("a1", false), user("q2"), munim("a2", false)], 0)).toBe(false);
  });

  it("only messages since the last fold count — leaving an already-folded thread again is free", () => {
    const msgs = [user("q1"), munim("a1"), user("q2"), munim("a2")];
    expect(shouldFoldThread(msgs, 4)).toBe(false);
    // Grew by one exchange since: still under the threshold of NEW messages.
    expect(shouldFoldThread([...msgs, user("q3"), munim("a3")], 4)).toBe(false);
    // Two new exchanges: folds again.
    expect(shouldFoldThread([...msgs, user("q3"), munim("a3"), user("q4"), munim("a4")], 4)).toBe(true);
  });
});

describe("buildThreadDigest — the extraction call's input", () => {
  it("uses the rolling summary as-is and only the tail it does not cover", () => {
    const messages = [user("m0"), munim("m1"), user("m2"), munim("m3"), user("m4"), munim("m5")];
    const digest = buildThreadDigest({ summary: "They asked about HSR.", summarizedMessageCount: 4, messages, contextLabel: null });
    expect(digest).toContain("SUMMARY OF THE CONVERSATION:\nThey asked about HSR.");
    expect(digest).toContain("MOST RECENT MESSAGES (after the summary):");
    expect(digest).toContain("User: m4");
    expect(digest).toContain("Munim: m5");
    expect(digest).not.toContain("User: m0"); // covered by the summary, not repeated
  });

  it("with no summary, sends the (short) thread itself, truncating Munim's prose harder than the user's", () => {
    const long = "x".repeat(1000);
    const digest = buildThreadDigest({ summary: null, summarizedMessageCount: 0, messages: [user(long), munim(long)], contextLabel: "Board: Inventory" });
    expect(digest.startsWith("Opened from: Board: Inventory")).toBe(true);
    const userLine = digest.split("\n").find((l) => l.startsWith("User:"))!;
    const munimLine = digest.split("\n").find((l) => l.startsWith("Munim:"))!;
    expect(userLine.length).toBeLessThanOrEqual(300 + "User: ".length);
    expect(munimLine.length).toBeLessThanOrEqual(200 + "Munim: ".length);
    expect(userLine.length).toBeGreaterThan(munimLine.length);
  });

  it("caps the tail so a resumed, never-summarised thread cannot become a big input", () => {
    const messages = Array.from({ length: 40 }, (_, i) => (i % 2 ? munim(`m${i}`) : user(`m${i}`)));
    const digest = buildThreadDigest({ summary: null, summarizedMessageCount: 0, messages, contextLabel: null });
    expect(digest.split("\n").filter((l) => /^(User|Munim):/.test(l))).toHaveLength(12);
  });
});

describe("applyPersonaUpdate — the code-side merge", () => {
  const existing: UserPersona = {
    role: "HSR Layout store manager",
    focusStores: ["HSR Layout"],
    focusTopics: ["revenue", "dead stock"],
    preferences: ["compares to same day last week"],
    notes: [],
    recentIntents: [{ at: "2026-09-01T00:00:00.000Z", intent: "was checking HSR weekend revenue" }],
  };
  const now = new Date("2026-09-05T10:00:00.000Z");

  it("merges the model's lists in, deduped case-insensitively, and pushes the intent onto the ring", () => {
    const merged = applyPersonaUpdate(
      existing,
      { focusStores: ["hsr layout", "Koramangala"], focusTopics: ["revenue", "dead stock", "footfall"], intent: "was comparing HSR with Koramangala" },
      now,
    );
    expect(merged.focusStores).toEqual(["hsr layout", "Koramangala"]);
    expect(merged.focusTopics).toEqual(["revenue", "dead stock", "footfall"]);
    expect(merged.recentIntents.map((i) => i.intent)).toEqual([
      "was comparing HSR with Koramangala",
      "was checking HSR weekend revenue",
    ]);
    expect(merged.recentIntents[0]!.at).toBe(now.toISOString());
  });

  it("a field the model omitted or emptied falls back to what was stored (one thread cannot wipe a list)", () => {
    const merged = applyPersonaUpdate(existing, { focusStores: [], preferences: null, role: null, intent: "x" }, now);
    expect(merged.role).toBe("HSR Layout store manager");
    expect(merged.focusStores).toEqual(["HSR Layout"]);
    expect(merged.preferences).toEqual(["compares to same day last week"]);
  });

  it("a new role replaces the old one", () => {
    expect(applyPersonaUpdate(existing, { role: "founder" }, now).role).toBe("founder");
  });

  it("caps every list and the intent ring", () => {
    const many = Array.from({ length: 20 }, (_, i) => `item ${i}`);
    let p = applyPersonaUpdate(emptyPersona(), { focusStores: many, focusTopics: many, preferences: many, notes: many, intent: "i1" }, now);
    expect(p.focusStores).toHaveLength(PERSONA_LIMITS.focusStores);
    expect(p.focusTopics).toHaveLength(PERSONA_LIMITS.focusTopics);
    expect(p.preferences).toHaveLength(PERSONA_LIMITS.preferences);
    expect(p.notes).toHaveLength(PERSONA_LIMITS.notes);
    for (const intent of ["i2", "i3", "i4", "i5"]) p = applyPersonaUpdate(p, { intent }, now);
    expect(p.recentIntents.map((i) => i.intent)).toEqual(["i5", "i4", "i3"]);
  });

  it("no intent → ring untouched", () => {
    expect(applyPersonaUpdate(existing, {}, now).recentIntents).toEqual(existing.recentIntents);
  });

  // T2b abstention audit (27-Sep): every PersonaUpdate field is nullable, so
  // the model can say "nothing learned" — and an empty update on an empty
  // persona leaves it empty, i.e. NO persona update and no model block.
  it("an empty or all-null update on an empty persona is no update: the persona stays empty and renders no block", () => {
    for (const update of [{}, { role: null, focusStores: null, focusTopics: null, preferences: null, notes: null, intent: null }, { role: "  ", focusStores: [], focusTopics: [""], preferences: [], notes: [], intent: "" }]) {
      const merged = applyPersonaUpdate(emptyPersona(), update, now);
      expect(merged).toEqual(emptyPersona());
      expect(isEmptyPersona(merged)).toBe(true);
      expect(renderDurableMemoryBlock(merged)).toBeUndefined();
    }
    // And on a stored persona, the same empty update changes nothing.
    expect(applyPersonaUpdate(existing, { role: null, focusStores: [], intent: null }, now)).toEqual(normalizePersona(existing));
  });
});

describe("normalizePersona — whatever is in the jsonb column", () => {
  it("coerces garbage to an empty persona", () => {
    expect(isEmptyPersona(normalizePersona(null))).toBe(true);
    expect(isEmptyPersona(normalizePersona("nope"))).toBe(true);
    expect(isEmptyPersona(normalizePersona({ focusStores: "HSR" }))).toBe(true);
  });

  it("drops malformed intents and over-long strings", () => {
    const p = normalizePersona({
      role: " founder ".padEnd(500, "!"),
      recentIntents: [{ at: "not a date", intent: "x" }, { at: "2026-09-01T00:00:00.000Z", intent: "ok" }, "junk"],
    });
    expect(p.role!.length).toBe(PERSONA_LIMITS.role);
    expect(p.recentIntents).toEqual([{ at: "2026-09-01T00:00:00.000Z", intent: "ok" }]);
  });
});

describe("renderings", () => {
  it("an empty persona renders NO model block (zero prompt tokens) and an honest user line", () => {
    expect(renderDurableMemoryBlock(emptyPersona())).toBeUndefined();
    expect(renderPersonaForUser(emptyPersona())).toContain("don't remember anything about you yet");
  });

  it("the model block carries the anti-bias contract with the facts", () => {
    const block = renderDurableMemoryBlock({
      role: "HSR Layout store manager",
      focusStores: ["HSR Layout"],
      focusTopics: ["dead stock"],
      preferences: ["compares to same day last week"],
      notes: [],
      recentIntents: [{ at: "2026-09-01T00:00:00.000Z", intent: "was checking HSR weekend revenue" }],
    })!;
    expect(block).toContain("WHAT MUNIM REMEMBERS ABOUT THIS USER");
    expect(block).toContain("Role: HSR Layout store manager");
    expect(block).toContain("Stores they keep asking about: HSR Layout");
    expect(block).toContain("was checking HSR weekend revenue");
    // The instruction that keeps memory from becoming scope.
    expect(block).toContain("ONLY to resolve genuine ambiguity");
    expect(block).toContain("never narrowed to these stores");
  });

  it("the user rendering names the forget command", () => {
    const text = renderPersonaForUser({ ...emptyPersona(), focusStores: ["HSR Layout"] });
    expect(text).toContain("Stores you ask about: HSR Layout");
    expect(text).toContain("forget me");
  });
});
