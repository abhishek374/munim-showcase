/**
 * An Ask Munim answer, rendered for a WhatsApp text message.
 *
 * WHY A NEW MODULE, given the standing rule that only WhatsApp adapts and
 * that adaptation should be reused rather than re-written: the existing
 * WhatsApp path has no text renderer to reuse. Everything pulse/digest sends
 * today is a PNG plus a <=1024-char caption (pulse/report-renderer.ts's
 * renderWaVariant + buildCaption), and the caption builders are registry-
 * driven — they take an R1..R7 id, not an AskResult. The only rows-to-text
 * code in the repo is ask-service.ts's buildActiveContextBlock, which writes
 * raw JSON per row for an LLM prompt and would be unreadable to a person.
 *
 * So this renders the SAME answer the web chat shows (the digest-equals-chat
 * rule is not violated: WhatsApp is precisely the surface allowed to adapt),
 * reshaped for a phone: prose, then the table or chart the answer already
 * carries, then the follow-ups.
 *
 * NOW ONE OF TWO ADAPTATIONS, not the only one. Founder direction, 2026-09-06:
 * a monospace table wraps unreadably on a phone-width bubble, so an answer
 * carrying a table or chart renders as a PNG instead (render-image.ts),
 * dm-handler.ts's actual send site. This module still handles prose-only
 * answers and is render-image.ts's own fallback when an image send fails —
 * "only WhatsApp adapts" still holds (nothing here duplicates web chat's
 * rendering), but "reused rather than re-written" no longer describes every
 * WhatsApp answer, only the ones without a visual.
 *
 * Pure — no database, no network, no LLM. One AskResult in, message bodies
 * out.
 */
import type { AskResult } from "../ask/ask-service.js";

/**
 * WhatsApp's own limit for a text message body is 4096 characters. Splitting
 * at 3900 leaves headroom for the "(1/3)" continuation marker without having
 * to recompute the split after adding it.
 */
export const WA_TEXT_LIMIT = 4096;
const SPLIT_AT = 3900;

/**
 * Rows shown inline. A phone screen fits far less than a browser table, and
 * the point of the "+N more" line is that the user can ask for the rest in
 * their own words — which the conversation already supports, because the full
 * table is in the stored answer and reaches the next turn through
 * activeContext.
 */
const MAX_TABLE_ROWS = 12;
const MAX_CHART_POINTS = 12;
const MAX_FOLLOW_UPS = 3;

export interface RenderOptions {
  /** Rows before "(+N more)". Overridable so a "show all" command can raise it. */
  maxRows?: number;
  /**
   * False when the follow-ups go out as their own interactive list message
   * (interactive.ts) instead of a "You could ask:" block. Default true.
   */
  followUps?: boolean;
}

/**
 * Render an answer as one or more WhatsApp message bodies.
 *
 * Returns an array because a long answer must be SENT as several messages —
 * the Cloud API rejects an over-length body outright rather than truncating,
 * so silently cutting the answer here would be the only alternative, and a
 * truncated number is worse than a second message.
 */
export function renderAnswerForWhatsApp(result: AskResult, opts: RenderOptions = {}): string[] {
  const sections: string[] = [];

  const prose = typeof result.answer === "string" ? result.answer.trim() : "";
  if (prose) sections.push(formatProseForWhatsApp(prose));

  const table = renderTable(result.tableData, opts.maxRows ?? MAX_TABLE_ROWS);
  if (table) sections.push(table);

  // Only when there is no table: an answer carrying both renders the table,
  // and repeating the same series as a label:value list underneath is noise
  // on a phone.
  if (!table) {
    const chart = renderChart(result.chartData);
    if (chart) sections.push(chart);
  }

  const followUps = opts.followUps === false ? null : renderFollowUpsForWhatsApp(result.followUps);
  if (followUps) sections.push(followUps);

  const body = sections.join("\n\n").trim();
  // An answer with no prose, no table and no chart should still say
  // something — silence on WhatsApp is indistinguishable from the bot being
  // broken.
  if (!body) return ["I got an empty answer for that one. Try rephrasing the question?"];

  return splitForWhatsApp(body);
}

/**
 * Split prose on a sentence boundary. A period/!/? is a boundary only when
 * followed by whitespace and then a capital letter or digit — "₹1.17Cr" has
 * no space after its dot, so a decimal never splits.
 */
function splitIntoSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9•])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A one-paragraph answer reads as a wall of text on a phone even at three or
 * four sentences — there is no scroll to make it feel shorter the way it does
 * in a browser. Two adaptations, both reversible (never changes what the
 * numbers say, only how the reply is laid out):
 *
 *  - Bold the rupee and percentage figures, so a dense sentence has visual
 *    anchors instead of every number reading the same as every word.
 *  - Break into short paragraphs, grouped by size rather than a fixed
 *    sentence count so a short opener ("Hello!") merges into the paragraph
 *    after it rather than standing alone as its own line.
 *
 * A prose block that already contains a blank line is left untouched — the
 * model occasionally paragraphs its own answer, and re-flowing an
 * intentional structure would be a regression, not an improvement.
 */
export function formatProseForWhatsApp(text: string): string {
  // The pyramid layout (ask/answer-layout.ts): line 1 is the bottom line, set
  // bold; the "• " insight lines keep their own lines, figures bolded.
  if (/^• /m.test(text)) return formatPyramidForWhatsApp(text);
  const bolded = text
    .replace(/₹\s?\d[\d,]*(?:\.\d+)?\s?(?:Cr|L|K)?\b/g, (m) => `*${m.trim()}*`)
    .replace(/[+-]?\d+(?:\.\d+)?%/g, (m) => `*${m}*`);

  if (bolded.includes("\n\n")) return bolded;

  const sentences = splitIntoSentences(bolded);
  if (sentences.length <= 2) return bolded;

  const MAX_PARAGRAPH = 140;
  const MIN_BEFORE_SPLIT = 40;
  const paragraphs: string[] = [];
  let current = "";
  for (const s of sentences) {
    const next = current ? `${current} ${s}` : s;
    if (current.length > MIN_BEFORE_SPLIT && next.length > MAX_PARAGRAPH) {
      paragraphs.push(current);
      current = s;
    } else {
      current = next;
    }
  }
  if (current) paragraphs.push(current);

  return paragraphs.join("\n\n");
}

/**
 * A table as aligned monospace text inside a WhatsApp code block.
 *
 * ``` renders as fixed-width in every WhatsApp client, which is what makes
 * column alignment survive the trip; without it proportional glyphs turn a
 * padded table back into ragged text.
 */
function renderTable(rows: AskResult["tableData"], maxRows: number): string | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const first = rows[0];
  if (!first || typeof first !== "object") return null;

  // Columns prefixed with "_" are internal plumbing the web table hides too.
  const columns = Object.keys(first).filter((k) => !k.startsWith("_"));
  if (columns.length === 0) return null;

  const shown = rows.slice(0, maxRows);
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return "—";
    if (typeof v === "number") return formatNumber(v);
    return String(v);
  };

  // Width per column = the widest of its header and its shown cells, capped so
  // one long free-text cell cannot push every other column off the screen.
  const MAX_COL = 18;
  const widths = columns.map((c) =>
    Math.min(MAX_COL, Math.max(c.length, ...shown.map((r) => cell(r[c]).length))),
  );

  const line = (values: string[]): string =>
    values
      .map((v, i) => {
        const w = widths[i]!;
        const clipped = v.length > w ? `${v.slice(0, w - 1)}…` : v;
        // The last column is not padded — trailing spaces are invisible and
        // only eat into the character budget.
        return i === values.length - 1 ? clipped : clipped.padEnd(w);
      })
      .join("  ")
      .trimEnd();

  const out = [line(columns), line(widths.map((w) => "─".repeat(w)))];
  for (const r of shown) out.push(line(columns.map((c) => cell(r[c]))));

  const hidden = rows.length - shown.length;
  const more = hidden > 0 ? `\n_+${hidden} more row${hidden === 1 ? "" : "s"} — ask for the rest._` : "";

  return "```\n" + out.join("\n") + "\n```" + more;
}

/**
 * The "You could ask:" block, shared between the text renderer above and
 * render-image.ts — an image answer still gets follow-ups as a short text
 * message of their own, since drawing them into the card would be one more
 * thing a viewer has to scroll a phone-width image to read.
 */
export function renderFollowUpsForWhatsApp(followUps: AskResult["followUps"]): string | null {
  const shown = (followUps ?? []).filter((f) => typeof f === "string" && f.trim()).slice(0, MAX_FOLLOW_UPS);
  if (shown.length === 0) return null;
  return `_You could ask:_\n${shown.map((f) => f.trim()).map((f) => `• ${f}`).join("\n")}`;
}

function renderChart(points: AskResult["chartData"]): string | null {
  if (!Array.isArray(points) || points.length === 0) return null;
  const shown = points.slice(0, MAX_CHART_POINTS);
  const lines = shown.map((p) => `• ${p.label}: ${formatNumber(p.value)}`);
  const hidden = points.length - shown.length;
  if (hidden > 0) lines.push(`_+${hidden} more._`);
  return lines.join("\n");
}

/**
 * Numbers, readably. Thousands separators and at most two decimals — the raw
 * float a metric call returns ("1234567.8900000001") is unreadable on a phone
 * and reads as a bug.
 */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return n.toLocaleString("en-IN");
  return n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
}

/**
 * Split a body into WhatsApp-sized parts.
 *
 * Splits at paragraph, then line, then hard-character boundaries, in that
 * order, so a table is far more likely to break between rows than mid-row.
 * Parts are numbered because WhatsApp does not group them and an unlabelled
 * second message reads as a separate, contradicting answer.
 */
export function splitForWhatsApp(body: string, limit: number = SPLIT_AT): string[] {
  if (body.length <= limit) return [body];

  const parts: string[] = [];
  let rest = body;

  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut =
      lastIndexBefore(window, "\n\n") ?? lastIndexBefore(window, "\n") ?? limit;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) parts.push(rest);

  const total = parts.length;
  return parts.map((p, i) => `${p}\n\n_(${i + 1}/${total})_`);
}

/** Index just past the last occurrence of `sep`, or null when there is none. */
function lastIndexBefore(window: string, sep: string): number | null {
  const i = window.lastIndexOf(sep);
  // Reject a break in the first fifth of the window: honouring it would emit a
  // nearly-empty part and push the real content into the next one, which for a
  // long unbroken block degenerates into many tiny messages.
  if (i <= window.length / 5) return null;
  return i + sep.length;
}

const boldFigures = (t: string) =>
  t
    .replace(/₹\s?\d[\d,]*(?:\.\d+)?\s?(?:Cr|L|K)?\b/g, (m) => `*${m.trim()}*`)
    .replace(/[+\-−]?\d+(?:\.\d+)?%/g, (m) => `*${m}*`);

/** Line 1 bold; "• " lines one per line with bolded figures; the code notes as they are. */
export function formatPyramidForWhatsApp(text: string): string {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return paras
    .map((para, i) => {
      if (i > 0 && !/^• /m.test(para)) return para;
      const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
      return lines
        .map((l, j) => (i === 0 && j === 0 && !l.startsWith("• ") ? `*${l.replace(/\*/g, "")}*` : boldFigures(l)))
        .join("\n");
    })
    .join("\n\n");
}
