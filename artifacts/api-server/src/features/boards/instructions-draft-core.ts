/**
 * Board-instructions auto-draft — pure halves (prompt build, parse),
 * importable without Gemini credentials. The LLM half is
 * instructions-draft.ts.
 *
 * The draft is written FROM the board's own state: its tiles, their source
 * questions, grain and description. It proposes standing rules the owner can
 * edit — conventions, not facts; preferences, not numbers.
 */
export interface BoardishForDraft {
  title: string;
  description?: string | null;
  grain?: string | null;
  /** Ask-added tiles: title + the question each answers. */
  cards: { title: string; question?: string | null }[];
  /** Built-in spec tiles, when the board has them. */
  specTiles?: { title: string; question: string }[];
}

const MAX_DRAFT_CHARS = 2000;

export function buildInstructionsDraftPrompt(b: BoardishForDraft): string {
  const tiles = [
    ...(b.specTiles ?? []).map((t) => `  - [built-in] "${t.title}" — asks: ${t.question}`),
    ...b.cards.map((c) => `  - "${c.title}"${c.question ? ` — asks: ${c.question}` : ""}`),
  ].join("\n");
  return [
    `You are drafting STANDING INSTRUCTIONS for an analytics board — the rules an`,
    `assistant should follow on every future question asked about this board.`,
    ``,
    `THE BOARD: "${b.title}"${b.grain ? ` (grain: ${b.grain})` : ""}`,
    b.description ? `Description: ${b.description}` : "",
    `Its tiles:`,
    tiles || "  (no tiles yet)",
    ``,
    `Write 3-7 short rules, one per line, each starting with "— ". Derive them from`,
    `what the board plainly IS: its grain and default windows, how its views rank`,
    `and compare (target/forecast if the tiles suggest targets exist, else say`,
    `nothing about targets), naming conventions visible in the tile titles, and a`,
    `tile-count discipline (prefer replacing over adding past ~10 tiles).`,
    ``,
    `Rules about the rules: statements of CONVENTION only — never data values,`,
    `never numbers from the tiles, never invented business facts. Plain text,`,
    `no headings, no code fences, at most ${MAX_DRAFT_CHARS} characters.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Tolerant cleanup — null when the model produced nothing usable. */
export function parseInstructionsDraft(text: string | undefined | null): string | null {
  if (!text) return null;
  const cleaned = text
    .replace(/^```[a-z]*\n?/i, "")
    .replace(/\n?```\s*$/i, "")
    .trim()
    .slice(0, MAX_DRAFT_CHARS)
    .trim();
  return cleaned.length >= 10 ? cleaned : null;
}
