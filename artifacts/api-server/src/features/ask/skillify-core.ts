/**
 * /skillify's pure halves — split from skillify.ts so tests (and any other
 * caller) can import them without dragging in the Gemini client, whose
 * module throws at import time when no credentials are configured.
 */

export interface SkillDraft {
  name: string;
  prompt: string;
}

export interface TurnLike {
  role: string;
  text: string;
}

/** Pure: the compression prompt. */
export function buildSkillifyPrompt(turns: TurnLike[]): string {
  const userAsks = turns.filter((t) => t.role === "user" && t.text.trim()).map((t) => `- ${t.text.trim()}`);
  return [
    "A user of Munim (a retail analytics assistant) wants to save this conversation's request",
    "sequence as a reusable SKILL they can replay later, possibly on a different tile, board,",
    "store, or date range.",
    "",
    "THE USER'S REQUESTS, in order:",
    ...userAsks,
    "",
    "Write the skill as JSON with exactly two fields:",
    '  "name": 3-6 words, imperative, what the skill does (e.g. "Weekly store chart with baseline").',
    '  "prompt": ONE reusable instruction, second person, that reproduces the OUTCOME of this',
    "  sequence in a single ask. Generalize incidental specifics (a particular store, this week's",
    "  dates) into their kind, but KEEP specifics that look like the point of the request",
    "  (a metric, a threshold, a comparison). No preamble, no markdown fences — raw JSON only.",
  ].join("\n");
}

/**
 * Pure: tolerant parse of the model's reply. Accepts raw JSON or a fenced
 * block; null when unusable — a skill is never invented from garbage.
 */
export function parseSkillDraft(text: string | undefined | null): SkillDraft | null {
  if (!text) return null;
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(stripped) as { name?: unknown; prompt?: unknown };
    const name = typeof parsed.name === "string" ? parsed.name.trim().slice(0, 80) : "";
    const prompt = typeof parsed.prompt === "string" ? parsed.prompt.trim().slice(0, 2000) : "";
    if (!name || !prompt) return null;
    return { name, prompt };
  } catch {
    return null;
  }
}

/**
 * Detects "save this as a skill (called X)" typed IN CHAT — deterministic,
 * in code, never the model's judgment. Must start with an imperative
 * (save/create/make) or the /skillify | /createskill command so that a
 * QUESTION about skills ("how do I save a skill?") never triggers a save.
 */
export function parseSkillSaveAsk(question: string): { name?: string } | null {
  const q = question.trim();
  const cmd = /^\/(?:skillify|createskill)\b\s*(.*)$/i.exec(q);
  if (cmd) {
    const name = cmd[1]?.trim().replace(/^["'“‘]|["'”’]$/g, "").slice(0, 80);
    return name ? { name } : {};
  }
  if (!/^(?:please\s+)?(?:save|create|make)\b.{0,60}?\bskill\b/i.test(q)) return null;
  const named = /\bskill\b[^"'“‘\w]*(?:called|named|as)?\s+["'“‘]?([A-Za-z][\w -]{0,60}?)["'”’]?\s*[.!]?$/i.exec(q);
  const name = named?.[1]?.trim();
  // "so far" / "later on" style trailers are intent, not a name.
  if (name && !/^(it|this|that|them|now|please|later|again)$/i.test(name)) {
    return { name: name.slice(0, 80) };
  }
  return {};
}
