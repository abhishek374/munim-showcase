/**
 * Reference-tile resolution (Abhishek's planning-stage redesign, 1-Sep).
 *
 * "Make a tile similar to Sales Snapshot but monthly" names an existing tile
 * as the TEMPLATE. Before this module, that reference never reached the
 * planner (it plans from question text alone) and reached the answer model
 * only as one line in a tile list — so the model improvised a thin new shape
 * instead of deriving from the named tile. Result: a Date+value strip where
 * the user expected Sales Snapshot's full Network/Retail/Website grammar.
 *
 * The fix is deterministic and generic: match the question against the
 * board's OWN tile titles in code (no model judgment), then inject the
 * matched tile's full structure — component contract for built-in spec
 * tiles, real columns + source question for ask-added tiles — into BOTH the
 * planner prompt and the answer prompt, with one directive: this structure
 * is the base; change only what the question asks.
 */

export interface CandidateTile {
  key: string;
  title: string;
  /** "spec" = built-in (has a component contract), "ask" = ask-added card. */
  source: "spec" | "ask";
  /** Spec tiles: the question the tile answers. Ask cards: sourceQuestion. */
  question?: string | null;
  /** Ask cards: the stored table's column names. */
  columns?: string[];
  /** Spec tiles: the rendered component contract (renderContractForContext). */
  contract?: string;
  subtitle?: string | null;
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "snapshots" ⊇ "snapshot" — strip a trailing s for tolerant matching. */
const sing = (w: string): string => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w);

/**
 * The tile the question names, or null. A full-title substring wins; else
 * every significant title token (≥2 of them) must appear. One generic word
 * ("sales") never matches — that guard is what keeps this deterministic
 * matcher safe to run on every ask.
 */
export function findReferencedTile<T extends CandidateTile>(question: string, tiles: T[]): T | null {
  const q = norm(question);
  if (!q) return null;
  let best: { t: T; score: number } | null = null;
  for (const t of tiles) {
    const title = norm(t.title);
    if (!title) continue;
    let score = 0;
    if (q.includes(title) || q.includes(sing(title))) {
      score = 100 + title.length;
    } else {
      const toks = title.split(" ").filter((w) => w.length > 3);
      if (toks.length >= 2 && toks.every((w) => q.includes(sing(w)))) score = toks.join(" ").length;
    }
    if (score > 0 && (!best || score > best.score)) best = { t, score };
  }
  return best?.t ?? null;
}

/**
 * The context block for a matched reference — consumed by BOTH stages: the
 * planner (emit metric calls that can FILL this structure at the requested
 * grain) and the answer model (mirror the structure, change only what was
 * asked).
 */
export function buildReferenceBlock(t: CandidateTile): string {
  const lines = [
    `REFERENCE TILE — the user NAMED an existing tile as the template: "${t.title}".`,
    t.subtitle ? `About it: ${t.subtitle}` : "",
    t.question ? `It answers: ${t.question}` : "",
    t.columns?.length ? `Its current columns: ${t.columns.join(" | ")}` : "",
    t.contract ? `Its component contract (the grammar to reproduce):\n${t.contract}` : "",
    ``,
    `This tile's structure is the BASE. The user wants a variant of it — same`,
    `columns, same grouping, same channel/entity split — changing ONLY what the`,
    `question asks (a different grain, window, or metric). Never simplify it to`,
    `fewer columns or a different shape than the reference.`,
    `PLANNER: emit metric calls that can fill this exact structure at the`,
    `requested grain (e.g. the same per-channel split, grouped by month instead`,
    `of day). If a dimension the reference shows cannot be computed at the`,
    `requested grain, keep every other part of the structure and say plainly`,
    `which column is missing and why — do not silently drop the rest.`,
  ];
  return lines.filter(Boolean).join("\n");
}
