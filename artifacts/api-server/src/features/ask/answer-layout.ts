/**
 * The answer layout (ASK_ANSWER_LAYOUT, founder 20-Nov-2026): "recommendation
 * first, then the insights, then the data to support it".
 *
 * The house style, from the communication practice it follows:
 *   - Minto's Pyramid Principle — the governing thought comes first; the
 *     points under it are grouped, at most three or four, strongest first,
 *     each independent of the others, and each supports the top line.
 *   - BLUF (bottom line up front) — the opening sentence carries the
 *     conclusion and the action, so a reader who stops there still knows what
 *     to do.
 *   - Variance commentary (management reporting) — every figure is said with
 *     its comparison: what happened, against what, and what it means.
 *   - Layering — the prose is the front page; the table under it is the data,
 *     so the prose never repeats the table cell by cell.
 *
 * Code enforces what code can (a table leads with its label column); the
 * prompt rule below asks for the rest, and the web and WhatsApp renderers lay
 * the lines out (line 1 bold, "• " lines as a list).
 */

import { actionPart, factPart } from "./capability-honesty.js";
import { proseFigures } from "./window-line.js";

/** Rule 5 of the answer prompt, in place of the "2–5 sentences" paragraph. */
export const PYRAMID_ANSWER_RULE = `5. WRITE "answer" AS A PYRAMID — the recommendation first, then the insights, then the data:
   LINE 1 — the bottom line: ONE sentence, at most 30 words, that says how things stand
   (the verdict, with the one figure that proves it) and what the owner should do about it.
   Confident and plain: "Sales are running 29% ahead of last month — keep the DIY-kit push
   going into the gifting season." No hedging openers ("It appears that", "Based on the
   data"), no restating the question.
   THEN 2–4 INSIGHT LINES, each on its own line starting with "• " and ending with a full stop:
   one idea per line, strongest first. Each line gives the figure AND its comparison(s) and
   what it means ("• Month to date ₹16.5L, +29.0% on the same days of October — the best
   pace this quarter."). Where a figure has more than one comparison gathered (last week,
   last month, target), say the ones that matter, not only one.
   The table under the answer carries the full data: no line repeats the table cell by cell.
   The action in line 1 must follow from the figures or an open action item — never a generic
   tip. When the figures give no action, line 1 says what to watch instead.
   Name every comparison by what it is: "on the same days of October (1–8 Oct)", "on the same
   weekday last week" — never "ahead of September" for a part of a month.
   ONE action, in line 1 only: the insight lines are the evidence for it, never further advice —
   no insight line (the last one included) tells the owner to do, push, focus on or review anything.
   A figure that is unavailable is not an insight: no line about a board or figure that could
   not be read, unless the question asked for exactly that.
   A single-number answer: line 1, then at most two insight lines.
   Separate the lines with a single newline; no markdown headers, no bold markers.`;

/** The most insight lines under line 1 (Minto: three or four points under the governing thought). */
export const MAX_INSIGHT_LINES = 4;

/** The scorecard's headline (scorecard.ts): month to date against the same days last month. */
export interface PyramidHeadline {
  /** The month-to-date figure line 1 must state (or its change). */
  mtd: number;
  /** Its change on the same days last month, in percent; null when last month had none. */
  pct: number | null;
  /** The headline built from those figures, without a full stop. */
  text: string;
}

const CODE_PARA = /^(?:Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|_Data as of|Next, ask:)/;

/** True when `line` states the headline's month-to-date figure or its change. */
function statesHeadline(line: string, h: PyramidHeadline): boolean {
  const figs = proseFigures(line);
  if (figs.some((n) => Math.abs(n - h.mtd) <= h.mtd * 0.012)) return true;
  return h.pct !== null && figs.some((n) => Math.abs(n - Math.abs(h.pct!)) <= 0.051);
}

/**
 * The pyramid's shape, enforced in code (20-Nov-2026 prod: five bullets, an
 * action tacked onto the last one, line 1 on the day rather than the month):
 *   - every insight line keeps its facts and loses any action clause; a line
 *     that is only an action goes (the one action sits in line 1);
 *   - at most four insight lines, the first four (strongest first);
 *   - with a scorecard headline, line 1 must state month to date against last
 *     month — when it does not, the headline is built from the scorecard's own
 *     figures, line 1's action follows it, and the old line 1 becomes the
 *     first insight line.
 * Only the first prose paragraph is the pyramid; the code's paragraphs keep their place.
 */
/**
 * Insight lines in the executed ranking's order (24-Nov-2026 dev, "top products last month":
 * #1, then "#5 rounded out the top five", then a total, then #2 and #3). A line ranks by the
 * ranked entity it names first (the longest name at a position, so "DIY Block set Anime" is not
 * read as a shorter name); lines naming none keep their slots, and the named lines are sorted,
 * stably, into the remaining slots. `ranked` is the entity labels, largest first.
 */
export function bulletsInRankOrder(bullets: string[], ranked: string[]): string[] {
  if (bullets.length < 2 || ranked.length < 2) return bullets;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = ranked
    .slice(0, 50)
    .map((label, rank) => ({ rank, len: label.trim().length, re: new RegExp(`(?<![\\p{L}\\p{N}])${escape(label.trim())}(?![\\p{L}\\p{N}])`, "iu") }))
    .filter((n) => n.len > 0);
  const rankOf = (line: string): number | null => {
    let best: { pos: number; len: number; rank: number } | null = null;
    for (const n of names) {
      const pos = line.search(n.re);
      if (pos < 0) continue;
      if (!best || pos < best.pos || (pos === best.pos && n.len > best.len)) best = { pos, len: n.len, rank: n.rank };
    }
    return best ? best.rank : null;
  };
  const ranks = bullets.map(rankOf);
  const slots = ranks.flatMap((r, i) => (r === null ? [] : [i]));
  if (slots.length < 2) return bullets;
  const sorted = slots.map((i) => ({ i, r: ranks[i]! })).sort((x, y) => x.r - y.r || x.i - y.i);
  const out = [...bullets];
  slots.forEach((slot, k) => (out[slot] = bullets[sorted[k]!.i]!));
  return out;
}

/** The code's close ("This week, push …", capability-honesty groundedClose) rides on the last line; it is not that line's fact. */
const TRAILING_CLOSE = /\s+(This week, (?:push|look into) [\s\S]*)$/;

export function shapePyramid(text: string, headline?: PyramidHeadline | null, ranked?: string[]): string {
  const paras = text.split(/\n{2,}/);
  const at = paras.findIndex((p) => p.trim() && !CODE_PARA.test(p.trim()));
  if (at < 0) return text;
  const lines = paras[at]!.split("\n").map((l) => l.trim()).filter(Boolean);
  const isBullet = (l: string) => /^•\s*/.test(l);
  let lead = lines[0] && !isBullet(lines[0]) ? lines[0] : null;
  const rest = lead ? lines.slice(1) : lines;
  let bullets = rest.filter(isBullet).map((l) => factPart(l.replace(/^•\s*/, ""))).filter((l): l is string => Boolean(l));
  const other = rest.filter((l) => !isBullet(l));
  if (headline && lead && !statesHeadline(lead, headline)) {
    // line 1 is "verdict — action" (rule 5): the action is what follows its last spaced dash, read
    // from that structure rather than from a verb list; without a dash, the action is the one the list finds
    const dash = lead.lastIndexOf(" — ");
    const action = dash > 0 ? lead.slice(dash + 3).replace(/[.!?]+$/, "").trim() : actionPart(lead);
    const fact = dash > 0 ? `${lead.slice(0, dash).replace(/[\s,;:]+$/, "")}.` : factPart(lead);
    lead = action ? `${headline.text} — ${action.charAt(0).toLowerCase()}${action.slice(1)}.` : `${headline.text}.`;
    if (fact && proseFigures(fact).length) bullets = [fact, ...bullets];
  }
  if (!bullets.length && !lead) return text;
  if (ranked?.length && bullets.length > 1) {
    const last = bullets.length - 1;
    const close = TRAILING_CLOSE.exec(bullets[last]!)?.[1] ?? null;
    if (close) bullets[last] = bullets[last]!.slice(0, bullets[last]!.length - close.length).trimEnd();
    bullets = bulletsInRankOrder(bullets, ranked);
    if (close) bullets[bullets.length - 1] = `${bullets.at(-1)} ${close}`;
  }
  bullets = bullets.slice(0, MAX_INSIGHT_LINES);
  paras[at] = [...(lead ? [lead] : []), ...bullets.map((b) => `• ${b}`), ...other].join("\n");
  return paras.join("\n\n");
}

/** True when a cell reads as a number (₹, %, commas, K/L/Cr, signs) rather than a label. */
function numericCell(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "string") return false;
  const t = v.trim();
  if (!t || t === "—" || t === "-") return true;
  return /^[+\-−]?₹?\s?[+\-−]?\d[\d,]*(?:\.\d+)?\s?(?:%|x|K|L|Cr|pp)?$/i.test(t);
}

/**
 * A table leads with the column that NAMES its rows (core rule 7: "never lead
 * with a metric"). When the first column is numeric and another column is
 * mostly text, that column moves to the front; the rest keep their order.
 */
export function labelColumnFirst<T extends Record<string, unknown>>(rows: T[]): T[] {
  if (!rows.length) return rows;
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r)))).filter((c) => !c.startsWith("_"));
  if (cols.length < 2) return rows;
  const texty = (c: string) => rows.filter((r) => !numericCell(r[c])).length > rows.length / 2;
  if (texty(cols[0]!)) return rows;
  const label = cols.find((c) => texty(c));
  if (!label) return rows;
  const order = [label, ...cols.filter((c) => c !== label)];
  return rows.map((r) => {
    const out: Record<string, unknown> = {};
    for (const c of order) if (c in r) out[c] = r[c];
    for (const k of Object.keys(r)) if (!(k in out)) out[k] = r[k];
    return out as T;
  });
}

/**
 * The pyramid's line breaks, restored after the code repairs: several repair
 * steps split the answer into sentences and rejoin them with spaces, which
 * would run the "• " lines into one paragraph. Every "• " starts its own line
 * and the bullets sit under line 1 with single newlines; the code paragraphs
 * (Window:, Convention:, _Data as of …) keep their blank line before them.
 */
export function layoutAnswer(text: string): string {
  if (!text.includes("•")) return text;
  return text
    .replace(/[ \t]+•[ \t]+/g, "\n• ")
    .replace(/\n{2,}(?=• )/g, "\n")
    .replace(/^•[ \t]+/gm, "• ")
    // the code's own close ("Next, ask: …") is not part of the last insight
    .replace(/[ \t]+(Next, ask: )/g, "\n\n$1")
    .trim()
    // a repair removed line 1: the first insight leads, as a line rather than a bullet
    .replace(/^• /, "");
}

/**
 * An executed entity breakdown's labels, largest value first (metric-tool findBreakdown) — the
 * order bulletsInRankOrder reads. None for a breakdown by date or with no numeric `value`.
 */
export function rankedLabels(breakdown: { dimension: string; rows: Record<string, string | number>[] } | undefined): string[] {
  if (!breakdown || breakdown.rows.length < 2) return [];
  const { dimension, rows } = breakdown;
  if (rows.some((r) => typeof r["value"] !== "number")) return [];
  if (rows.some((r) => /^\d{4}-\d{2}(-\d{2})?/.test(String(r[dimension] ?? "")))) return [];
  return [...rows].sort((a, b) => (b["value"] as number) - (a["value"] as number)).map((r) => String(r[dimension] ?? "")).filter(Boolean);
}
