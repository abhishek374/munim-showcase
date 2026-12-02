/**
 * An Ask Munim table or chart answer, rendered as a PNG for WhatsApp.
 *
 * SECOND WhatsApp adaptation, alongside render.ts's text renderer — not a
 * replacement for it. Founder direction, 2026-09-06: a monospace table wraps
 * unreadably on a phone-width WhatsApp bubble (padded columns assume a fixed
 * character budget the client's own line-wrapping does not respect), and a
 * table rendered as an image sidesteps that entirely. Prose-only answers
 * still go out as text via render.ts — an image of one sentence is silly,
 * and the whole point of a "digest == chat, only WhatsApp adapts" standing
 * rule (render.ts's own header comment) is that adaptation stays as small as
 * the transport actually requires.
 *
 * Reuses card-canvas.ts and card-blocks.ts — the exact drawing primitives
 * pulse/board cards are already rendered with — rather than inventing a
 * second canvas setup.
 *
 * Layout (9-Oct): the card's title + headline in the pulse header bar, a
 * stats strip, then the table with numeric columns right-aligned in the mono
 * face and rupees compact (₹2.68L, as the prose says it), and answer-table's
 * remainder row ("275 other products …") as a muted footnote, not a row.
 *
 * Pure — no database, no network, no LLM. One AskResult in, a PNG buffer and
 * a caption out.
 */
import type { SKRSContext2D } from "@napi-rs/canvas";
import type { AskResult, AskChartPoint } from "../ask/ask-service.js";
import { compactInr } from "../ask/compact-inr.js";
import { createCard, toPng, font, rule, truncate, C, CARD_W, FONT_MONO, PAD, T, type Card } from "../pulse/card-canvas.js";
import { drawHeader, drawTiles, tilesHeight, wrapText, HEADER_H, type Tile } from "../pulse/card-blocks.js";
import { logger } from "../../lib/logger.js";
import { getBrand } from "../../lib/brand-profile.js";
import { formatProseForWhatsApp, formatNumber } from "./render.js";

/** Meta's own cap for an image message's caption — a third of WA_TEXT_LIMIT. */
export const WA_IMAGE_CAPTION_LIMIT = 1024;

/**
 * WhatsApp Cloud rejects an image over 5 MB. A 600 × ~1000 logical card at
 * SCALE 3 lands near 300 KB, so this only trips on something pathological —
 * and then the caller sends text, which is still the whole answer.
 */
export const WA_IMAGE_MAX_BYTES = 4_500_000;

const MAX_TABLE_ROWS = 12;
const MAX_CHART_POINTS = 12;
/** Beyond this, columns get too narrow to read on a 600px-wide card. */
const MAX_TABLE_COLUMNS = 6;
const MAX_STATS = 3;
const MAX_HEADLINE_LINES = 3;

const ROW_H = 34;
const COL_HEAD_LINE_H = 20;
const TOP_PAD = 18;
const BOTTOM_PAD = 18;
const HEADLINE_SIZE = 21;
const HEADLINE_LINE_H = 27;
const CAPTION_SIZE = 17;
const CAPTION_H = 28;
const FOOTNOTE_SIZE = 16;
const FOOTNOTE_LINE_H = 21;

export interface AnswerImage {
  png: Buffer;
  /** Formatted the same way render.ts's text bodies are — bolded numbers included. */
  caption: string;
}

/** True when the answer carries a table or chart worth drawing as an image. */
export function hasVisual(result: Pick<AskResult, "tableData" | "chartData">): boolean {
  return (
    (Array.isArray(result.tableData) && result.tableData.length > 0) ||
    (Array.isArray(result.chartData) && result.chartData.length > 0)
  );
}

/**
 * Render an answer's table or chart as a PNG, or null when there is neither
 * (the caller's cue to fall back to render.ts's text renderer).
 *
 * Table wins when an answer somehow carries both — the same precedence
 * render.ts's renderAnswerForWhatsApp uses, so the two renderers never
 * disagree about which visual an answer "is".
 *
 * A drawing failure or an oversized PNG also returns null: the text answer
 * is a plainer look, never a lost answer.
 */
export function renderAnswerImage(
  result: AskResult,
  /** The header's mark letters; omitted = the current brand's (brandMark). */
  opts: { mark?: string | null } = {},
): AnswerImage | null {
  const table =
    Array.isArray(result.tableData) && result.tableData.length > 0 ? result.tableData : null;
  const chart =
    !table && Array.isArray(result.chartData) && result.chartData.length > 0 ? result.chartData : null;
  if (!table && !chart) return null;

  try {
    const header = planHeader(result, opts.mark !== undefined ? opts.mark : brandMark());
    const plan = table ? planTable(table) : null;
    const stats = planStats(result, plan);
    const card = plan ? drawTableCard(header, stats, plan) : drawChart(header, stats, chart!);
    const png = toPng(card);
    if (png.length > WA_IMAGE_MAX_BYTES) {
      logger.warn({ bytes: png.length }, "whatsapp-cloud: answer image over the size cap — sending text");
      return null;
    }
    return { png, caption: buildCaption(result.answer) };
  } catch (err) {
    logger.warn({ err }, "whatsapp-cloud: answer image failed to draw — sending text");
    return null;
  }
}

function buildCaption(answer: string): string {
  const prose = typeof answer === "string" ? answer.trim() : "";
  if (!prose) return "";
  const formatted = formatProseForWhatsApp(prose);
  if (formatted.length <= WA_IMAGE_CAPTION_LIMIT) return formatted;
  // A clipped caption next to a complete image is a fair trade — the image
  // never loses data to this limit, only the prose sitting beside it does.
  return `${formatted.slice(0, WA_IMAGE_CAPTION_LIMIT - 1).trimEnd()}…`;
}

// ── Header ───────────────────────────────────────────────────────────────────

export interface ImageHeader {
  /** Letters for the square mark in the bar; null draws no mark. */
  mark: string | null;
  title: string;
  /** Small line under the title in the dark bar — the answer's period. */
  meta: string;
  /** The card's one-sentence reading of the data, drawn under the bar. */
  headline: string | null;
}

const clean = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/**
 * The card contract's title + headline (card-contract.ts — what the web card
 * heads itself with). Null when the answer names neither: the image then
 * starts at the table, as it always did.
 */
export function planHeader(result: Pick<AskResult, "card" | "spec" | "working">, mark: string | null = null): ImageHeader | null {
  const title = safeGlyphs(clean(result.card?.title) || clean(result.spec?.name));
  const headline = safeGlyphs(clean(result.card?.headline)) || null;
  if (!title && !headline) return null;
  const period = clean(result.working?.dateRange);
  const meta = period && !/^n\/?a$/i.test(period) ? friendlyWindow(period) || "Ask Munim" : "Ask Munim";
  return { mark: mark ? safeGlyphs(mark) : null, title: title || "Ask Munim", meta, headline };
}

// ── Glyphs the card fonts can draw ───────────────────────────────────────────

/**
 * Code points the image's fonts carry (card-canvas.ts registers them): the
 * Google "latin" subset Outfit and Spline Sans Mono ship with, plus the two
 * fallbacks — Noto Sans Mono latin-ext (₹, Latin Extended-A) and Greek.
 * Anything else (→, ⊠, emoji, Devanagari) would draw as a tofu box.
 */
const SUPPORTED_RANGES: [number, number][] = [
  [0x20, 0x7e],
  [0xa0, 0xff],
  [0x100, 0x17f],
  [0x2bb, 0x2bc],
  [0x2c6, 0x2c6],
  [0x2da, 0x2da],
  [0x2dc, 0x2dc],
  [0x370, 0x3ff],
  [0x2000, 0x206f],
  [0x2074, 0x2074],
  [0x20ac, 0x20ac],
  [0x20b9, 0x20b9],
  [0x2122, 0x2122],
  [0x2212, 0x2212],
];

export function isDrawable(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  return SUPPORTED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/** Text with every glyph the fonts lack replaced: arrows become "–", the rest "–" too (never a box). */
export function safeGlyphs(text: string): string {
  let out = "";
  for (const ch of text.replace(/\s*(?:→|⟶|➝|->|⇒|↦)\s*/g, " – ")) out += isDrawable(ch) ? ch : "–";
  return out.replace(/–(?:\s*–)+/g, "–");
}

// ── Friendly date windows ────────────────────────────────────────────────────

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
type Ymd = [number, number, number];
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function windowLabel(s: Ymd, e: Ymd, withYear: boolean): string {
  const yr = (y: number) => (withYear ? ` ${y}` : "");
  const day = (d: Ymd) => `${d[2]} ${MON[d[1] - 1]}`;
  if (s[0] === e[0] && s[1] === e[1] && s[2] === e[2]) return `${day(s)}${yr(s[0])}`;
  if (s[0] === e[0] && s[1] === e[1]) {
    return s[2] === 1 && e[2] === lastDay(e[0], e[1]) ? `${MON[s[1] - 1]}${yr(s[0])}` : `${s[2]}–${e[2]} ${MON[s[1] - 1]}${yr(s[0])}`;
  }
  if (s[0] === e[0]) return `${day(s)} – ${day(e)}${yr(e[0])}`;
  return `${day(s)} ${s[0]} – ${day(e)} ${e[0]}`;
}

/**
 * The working window as a reader says it: "2026-10-01 → 2026-10-01 ·
 * 2026-09-01 → 2026-09-30 (the last complete calendar month)" becomes
 * "1 Oct vs Sep 2026" — a single day as "1 Oct 2026", a whole month as its
 * name, the year once at the end when every window shares it. Text with no
 * ISO dates is passed through, minus a trailing aside, with safe glyphs.
 */
export function friendlyWindow(raw: string): string {
  const text = clean(raw);
  const re = /(\d{4})-(\d{2})-(\d{2})(?:\s*(?:→|->|–|—|to)\s*(\d{4})-(\d{2})-(\d{2}))?/g;
  const wins = [...text.matchAll(re)].map((m) => {
    const s: Ymd = [Number(m[1]), Number(m[2]), Number(m[3])];
    const e: Ymd = m[4] ? [Number(m[4]), Number(m[5]), Number(m[6])] : s;
    return { s, e };
  });
  if (!wins.length) return safeGlyphs(text.replace(/\s*\([^)]*\)\s*$/, ""));
  const years = new Set(wins.flatMap((w) => [w.s[0], w.e[0]]));
  return wins.map((w, i) => windowLabel(w.s, w.e, years.size > 1 || i === wins.length - 1)).join(" vs ");
}

/**
 * Period labels for column headers, short: no year when every period sits in
 * the same or adjacent years ("1 Oct 2026" → "1 Oct", "Sep 2026 daily avg" →
 * "Sep daily avg"). ISO windows are made friendly first.
 */
export function shortPeriods(periods: string[]): string[] {
  const friendly = periods.map((p) => (/\d{4}-\d{2}-\d{2}/.test(p) ? friendlyWindow(p) : safeGlyphs(p)));
  const years = friendly.flatMap((p) => [...p.matchAll(/\b(19|20)\d\d\b/g)].map((m) => Number(m[0])));
  if (!years.length || Math.max(...years) - Math.min(...years) > 1) return friendly;
  return friendly.map((p) => p.replace(/\s*\b(?:19|20)\d\d\b/g, "").replace(/\s+/g, " ").trim());
}

/**
 * "PilotStore" → "gg", "Little Box India" → "lb", "Bloom" → "b": the mark the
 * pulse header draws, taken from a brand's name — lower case, like the pulse
 * cards' "gg". Null for an empty name.
 */
export function initialsOf(name: string | null | undefined): string | null {
  const words = clean(name)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (!words.length) return null;
  return words.slice(0, 2).map((w) => w[0]!.toLowerCase()).join("");
}

/**
 * The current brand's mark: initials of the brand folder's short (else
 * display) name — the same brand config pulse cards print their name from
 * (pulse/brand.ts) — or of the demo's MUNIM_CARD_BRAND. Null when neither
 * exists: the image then draws no mark rather than another brand's.
 */
export function brandMark(): string | null {
  try {
    const b = getBrand()?.brand;
    if (b) return initialsOf(b.short_name || b.display_name);
  } catch {
    // An unknown brand id is the caller's problem, not the image's.
  }
  return initialsOf(process.env["MUNIM_CARD_BRAND"]);
}

// ── Numbers in cells ─────────────────────────────────────────────────────────

/**
 * A formatted cell as a number — the web table's parseCellNumber
 * (web/src/features/ask/table-sort.ts), kept strict on purpose: it
 * decides alignment and the stats strip, so "55–65" or "Jayanagar" stay null.
 */
export function parseCellNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const m = /^([−-]?)₹?\s*(-?[\d,]+(?:\.\d+)?)\s*(Cr|L|K)?\s*(?:%|days?|units?|SKUs?|bills?|stores?)?$/i.exec(v.trim());
  if (!m) return null;
  const n = (m[1] ? -1 : 1) * Number(m[2]!.replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const suffix = m[3]?.toUpperCase();
  return n * (suffix === "CR" ? 1e7 : suffix === "L" ? 1e5 : suffix === "K" ? 1e3 : 1);
}

const isMoney = (v: unknown): boolean => typeof v === "string" && v.includes("₹");
const isPercent = (v: unknown): boolean => typeof v === "string" && v.trim().endsWith("%");
const isBlank = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === "string" && /^(?:|—|-|–)$/.test(v.trim()));

/** answer-table.ts's remainder row label: "275 other products". */
const REMAINDER_RE = /^(\d[\d,]*)\s+other\s+(.+)$/i;
const TOTAL_RE = /^(?:grand\s+)?total$/i;

/**
 * Full-precision rupees inside running text ("₹24.56–₹25,529.40, median
 * ₹1,180.00") made readable for a footnote: whole rupees below a lakh,
 * compact from a lakh up.
 */
export function tidyMoneyText(text: string): string {
  return text.replace(/₹\s*([\d,]+(?:\.\d+)?)/g, (_m, digits: string) => {
    const n = Number(digits.replace(/,/g, ""));
    if (!Number.isFinite(n)) return `₹${digits}`;
    if (n >= 1e5) return compactInr(n);
    return `₹${Math.round(n).toLocaleString("en-IN")}`;
  });
}

// ── Table plan (pure — what gets drawn, decided before any drawing) ──────────

export interface TableColumnPlan {
  key: string;
  /**
   * The header as drawn (before upper-casing): the key, or — when several
   * columns share a metric (the caption names it once) — just the short
   * period ("1 Oct", "Sep daily avg"), or metric + period for another
   * metric ("Share 1 Oct").
   */
  label: string;
  /** Every filled body cell parses as a number → right-aligned, tabular mono. */
  numeric: boolean;
  /** Every filled body cell is rupees. */
  money: boolean;
  /** Every filled body cell is a percentage. */
  percent: boolean;
}

export interface TablePlan {
  columns: TableColumnPlan[];
  /** The metric shared by several period columns, named once above the table. */
  caption: string | null;
  /** Display text per shown row, one entry per column. */
  rows: string[][];
  /** Parsed number per shown row and column (null where not numeric). */
  values: (number | null)[][];
  /** Index into `rows` of a "Total" row, when the table carries one. */
  totalRow: number | null;
  /** The remainder row as one muted line ("275 other products · ₹24.56–₹25,529 · 275 ranked"). */
  footnote: string | null;
  /** How many entities the remainder row stands for, and their noun. */
  remainder: { count: number; noun: string } | null;
  hiddenRows: number;
  hiddenColumns: number;
  /** Columns left out because no body row has anything in them. */
  droppedColumns: string[];
}

function cellText(v: unknown, col: { numeric: boolean }): string {
  if (isBlank(v)) return "—";
  if (typeof v === "number") return formatNumber(v);
  // Rupee cells arrive at full precision (₹2,67,719.74); the image shows the
  // compact figure the answer's own prose uses (₹2.68L).
  if (col.numeric && isMoney(v)) {
    const n = parseCellNumber(v);
    if (n !== null) return compactInr(n);
  }
  return String(v);
}

/** "SKU Net Sales (₹) · Sep 2026 daily avg" → metric + period; no " · " → no period. */
function splitKey(key: string): { metric: string; period: string | null } {
  const i = key.indexOf(" · ");
  return i > 0 ? { metric: key.slice(0, i).trim(), period: key.slice(i + 3).trim() } : { metric: key.trim(), period: null };
}

/** "SKU Net Sales (₹)" → "SKU Net Sales"; "Share" stays. */
const bareMetric = (m: string) => m.replace(/\s*\((?:₹|%|rs\.?|inr|units?)\)\s*$/i, "").trim();

/**
 * Column labels. When two or more numeric columns carry the same metric over
 * different periods, that metric becomes the caption and its columns are
 * labelled by period alone; other period columns keep a short metric name
 * ("Share 1 Oct"). Periods lose the year when all of them share it.
 */
function labelColumns(
  keys: string[],
  numeric: boolean[],
): { labels: string[]; caption: string | null; primary: string | null; metricOf: (string | null)[]; periodOf: (string | null)[] } {
  const parts = keys.map(splitKey);
  const periodIx = parts.map((p, i) => (p.period !== null && numeric[i] ? i : -1)).filter((i) => i >= 0);
  const shortP = shortPeriods(periodIx.map((i) => parts[i]!.period!));
  const periodOf: (string | null)[] = keys.map(() => null);
  periodIx.forEach((ix, j) => (periodOf[ix] = shortP[j]!));

  const counts = new Map<string, number>();
  for (const i of periodIx) counts.set(parts[i]!.metric, (counts.get(parts[i]!.metric) ?? 0) + 1);
  const primary = periodIx.map((i) => parts[i]!.metric).find((m) => (counts.get(m) ?? 0) >= 2) ?? null;

  const labels = keys.map((k, i) => {
    const p = periodOf[i];
    if (p === null || p === undefined) return safeGlyphs(k);
    const metric = parts[i]!.metric;
    if (metric === primary) return p;
    return safeGlyphs(`${bareMetric(metric)} ${p}`);
  });
  return {
    labels,
    caption: primary ? safeGlyphs(primary) : null,
    primary,
    metricOf: parts.map((p, i) => (periodOf[i] !== null ? p.metric : null)),
    periodOf,
  };
}

/** A remainder cell for the footnote: rupees whole or compact, no median aside. */
function footValue(v: unknown): string {
  const s = typeof v === "number" ? formatNumber(v) : String(v).trim();
  return safeGlyphs(tidyMoneyText(s.replace(/,\s*median\b.*$/i, "")));
}

export function planTable(input: Record<string, string | number>[]): TablePlan {
  const keys = Object.keys(input[0]!).filter((k) => !k.startsWith("_"));
  const labelKey = keys[0]!;

  // The remainder row is a summary, not a ranked entity: it leaves the table
  // and becomes the footnote. Only the last row qualifies.
  const lastLabel = String(input[input.length - 1]?.[labelKey] ?? "").trim();
  const rem = input.length > 1 ? REMAINDER_RE.exec(lastLabel) : null;
  const body = rem ? input.slice(0, -1) : input;
  const remainderRow = rem ? input[input.length - 1]! : null;

  // A column with nothing in any body row (the "Note" column beside a
  // remainder) only spends width. Drop it; its remainder text survives in
  // the footnote.
  const droppedColumns = keys.filter((k, i) => i > 0 && body.every((r) => isBlank(r[k])));
  const kept = keys.filter((k) => !droppedColumns.includes(k));
  const hiddenColumns = Math.max(0, kept.length - MAX_TABLE_COLUMNS);
  const keysShown = kept.slice(0, MAX_TABLE_COLUMNS);

  const shown = body.slice(0, MAX_TABLE_ROWS);
  const hiddenRows = body.length - shown.length;

  const kinds = keysShown.map((key, i) => {
    const filled = shown.filter((r) => !isBlank(r[key]));
    const numeric = i > 0 && filled.length > 0 && filled.every((r) => parseCellNumber(r[key]) !== null);
    return {
      numeric,
      money: numeric && filled.every((r) => isMoney(r[key])),
      percent: numeric && filled.every((r) => isPercent(r[key])),
    };
  });
  const named = labelColumns(
    keysShown,
    kinds.map((k) => k.numeric),
  );
  const columns: TableColumnPlan[] = keysShown.map((key, i) => ({ key, label: named.labels[i]!, ...kinds[i]! }));

  const rows = shown.map((r) => columns.map((c) => safeGlyphs(cellText(r[c.key], c))));
  const values = shown.map((r) => columns.map((c) => (c.numeric ? parseCellNumber(r[c.key]) : null)));
  const totalIx = shown.findIndex((r) => TOTAL_RE.test(String(r[labelKey] ?? "").trim()));

  // The footnote names each figure's column when the table has more than one
  // numeric column: "1 Oct ₹17–₹1,523 · Sep daily avg ₹3–₹1,073 · share 26.8% / 13.7%".
  let footnote: string | null = null;
  if (remainderRow) {
    const numericShown = columns.filter((c) => c.numeric).length;
    const bits: string[] = [];
    const grouped = new Map<string, { at: number; values: string[] }>();
    keys.forEach((k, ki) => {
      const v = remainderRow[k];
      if (isBlank(v)) return;
      const ci = columns.findIndex((c) => c.key === k);
      const col = ci >= 0 ? columns[ci]! : null;
      if (ki === 0 || !col || !col.numeric || numericShown < 2) {
        bits.push(footValue(v));
        return;
      }
      const metric = named.metricOf[ci];
      if (metric && metric !== named.primary) {
        // Another metric over several periods: one entry, values in column order.
        const g = grouped.get(metric);
        if (g) g.values.push(footValue(v));
        else {
          grouped.set(metric, { at: bits.length, values: [footValue(v)] });
          bits.push("");
        }
        return;
      }
      bits.push(`${col.label} ${footValue(v)}`);
    });
    for (const [metric, g] of grouped) bits[g.at] = `${safeGlyphs(bareMetric(metric)).toLowerCase()} ${g.values.join(" / ")}`; // no-break spaces: one group, one line
    footnote = bits.filter(Boolean).join(" · ");
  }

  return {
    columns,
    caption: named.caption,
    rows,
    values,
    totalRow: totalIx >= 0 ? totalIx : null,
    footnote,
    remainder: rem ? { count: Number(rem[1]!.replace(/,/g, "")), noun: rem[2]!.trim() } : null,
    hiddenRows,
    hiddenColumns,
    droppedColumns,
  };
}

// ── Stats strip ──────────────────────────────────────────────────────────────

/** Measures a sum means nothing for: averages, rates, shares. */
const NON_ADDITIVE_RE = /\b(?:avg|average|mean|median|rate|ratio|aov|asp|per|share|margin|conversion)\b|%/i;

function compactFigure(n: number, money: boolean, percent: boolean): string {
  if (percent) return `${Number(n.toFixed(1))}%`;
  if (money) return compactInr(n);
  if (Math.abs(n) >= 1e4) return compactInr(n).replace("₹", "");
  return formatNumber(Number(n.toFixed(2)));
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type StatsBlock = Extract<NonNullable<AskResult["blocks"]>[number], { kind: "stats" }>;

/**
 * The stats strip. The answer's own stats win (a report-mode stats block, or
 * a top-level `stats` list) — those were validated against executed numbers.
 * Otherwise, like the web card's statsOf, a Total and Top for the table's
 * primary measure column, plus the entity count when a remainder row says how
 * many there are. Total is, in order: the answer's own stats; the
 * executor's whole-result total (`tableTotal`, remainder included); a Total
 * row; else the shown rows' sum, labelled "Top 10 total". A non-additive
 * measure (percentage, share, rate, average) is never totalled.
 */
export function planStats(result: Pick<AskResult, "blocks" | "tableTotal">, plan: TablePlan | null): Tile[] {
  const own =
    (result.blocks ?? []).find((b): b is StatsBlock => b.kind === "stats")?.stats ??
    (result as { stats?: { label: string; value: string }[] }).stats;
  if (Array.isArray(own) && own.length) {
    return own
      .filter((s) => clean(s?.label) && clean(s?.value))
      .slice(0, MAX_STATS)
      .map((s) => ({ label: safeGlyphs(clean(s.label)), value: safeGlyphs(clean(s.value)) }));
  }
  if (!plan) return [];

  // The primary measure: the column the executor totalled, else the first
  // numeric column that is not a percentage (a share column never leads).
  const known = result.tableTotal;
  const byTotal = known ? plan.columns.findIndex((c) => c.numeric && c.key === known.column) : -1;
  const firstPlain = plan.columns.findIndex((c) => c.numeric && !c.percent);
  const ci = byTotal >= 0 ? byTotal : firstPlain >= 0 ? firstPlain : plan.columns.findIndex((c) => c.numeric);
  if (ci < 0) return [];
  const col = plan.columns[ci]!;
  const entries = plan.rows
    .map((row, i) => ({ label: row[0] ?? "", value: plan.values[i]![ci] ?? null, i }))
    .filter((e): e is { label: string; value: number; i: number } => e.value !== null && e.i !== plan.totalRow);
  if (entries.length < 2) return [];

  const tiles: Tile[] = [];
  const totalFromRow = plan.totalRow !== null ? plan.values[plan.totalRow]![ci] : null;
  const additive = !col.percent && !NON_ADDITIVE_RE.test(col.key);
  if (additive && byTotal === ci && known && Number.isFinite(known.value)) {
    // The executor's sum over every row of the result, remainder included.
    tiles.push({ label: "Total", value: compactFigure(known.value, col.money, col.percent) });
  } else if (typeof totalFromRow === "number") {
    tiles.push({ label: "Total", value: compactFigure(totalFromRow, col.money, col.percent) });
  } else if (additive) {
    const sum = entries.reduce((a, e) => a + e.value, 0);
    const partial = plan.remainder !== null || plan.hiddenRows > 0;
    tiles.push({
      label: partial ? `Top ${entries.length} total` : "Total",
      value: compactFigure(sum, col.money, col.percent),
    });
  }
  const top = [...entries].sort((a, b) => b.value - a.value)[0]!;
  tiles.push({ label: "Top", value: compactFigure(top.value, col.money, col.percent), delta: top.label, deltaColor: C.mut });
  if (plan.remainder) {
    tiles.push({
      label: capitalise(plan.remainder.noun),
      value: (entries.length + plan.hiddenRows + plan.remainder.count).toLocaleString("en-IN"),
    });
  }
  return tiles.slice(0, MAX_STATS);
}

// ── Drawing: header, headline, stats ─────────────────────────────────────────

/** A throwaway context for measuring text before the real card's height is known. */
function measureCtx(): SKRSContext2D {
  return createCard(1).ctx;
}

function headlineLines(ctx: SKRSContext2D, headline: string): string[] {
  const width = CARD_W - 2 * PAD;
  ctx.font = font(500, HEADLINE_SIZE);
  const lines = wrapText(ctx, headline, width);
  if (lines.length <= MAX_HEADLINE_LINES) return lines;
  const kept = lines.slice(0, MAX_HEADLINE_LINES);
  kept[MAX_HEADLINE_LINES - 1] = truncate(ctx, `${kept[MAX_HEADLINE_LINES - 1]} ${lines[MAX_HEADLINE_LINES]}`, width);
  return kept;
}

/** Height of header bar + headline + stats strip, without drawing. */
function topHeight(ctx: SKRSContext2D, header: ImageHeader | null, stats: Tile[]): number {
  let h = 0;
  if (header) {
    h += HEADER_H;
    if (header.headline) h += 14 + headlineLines(ctx, header.headline).length * HEADLINE_LINE_H;
  }
  if (stats.length) h += 14 + tilesHeight(ctx, stats, { labelLines: 2 });
  return h;
}

/** Draw header bar, headline and stats strip; returns the y the visual starts at. */
function drawTop(ctx: SKRSContext2D, header: ImageHeader | null, stats: Tile[]): number {
  let y = 0;
  if (header) {
    y = drawHeader(ctx, header.title, header.meta, undefined, header.mark);
    if (header.headline) {
      const lines = headlineLines(ctx, header.headline);
      ctx.font = font(500, HEADLINE_SIZE);
      ctx.fillStyle = C.ink;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      y += 14;
      lines.forEach((line, i) => ctx.fillText(line, PAD, y + (i + 1) * HEADLINE_LINE_H - 6));
      y += lines.length * HEADLINE_LINE_H;
    }
  }
  if (stats.length) y = drawTiles(ctx, PAD, y + 14, stats, { labelLines: 2 });
  return y;
}

// ── Drawing: table ───────────────────────────────────────────────────────────

/**
 * Column widths: a numeric column gets what its widest compact figure needs;
 * label columns share the rest (the first, entity column twice a later one's
 * share). Falls back to the old proportional split when measured widths
 * would leave the labels too little room.
 */
/**
 * The narrowest width at which a header fits on at most two lines without
 * breaking a word: the best single break point, or the longest word.
 */
function twoLineWidth(ctx: SKRSContext2D, text: string): number {
  const words = text.split(" ").filter(Boolean);
  const w = (s: string) => ctx.measureText(s).width;
  let best = w(text);
  for (let k = 1; k < words.length; k++) {
    best = Math.min(best, Math.max(w(words.slice(0, k).join(" ")), w(words.slice(k).join(" "))));
  }
  return Math.max(best, ...words.map(w));
}

const MIN_LABEL_COL_W = 110;
const COL_GAP = 14;

/**
 * Column widths. A numeric column gets what its widest figure needs AND what
 * its header needs on two lines — a period or "daily avg" is never cut. The
 * label (entity) column takes what is left; it is the one that shrinks, and
 * its long names truncate instead.
 */
export function columnWidths(ctx: SKRSContext2D, plan: TablePlan, usable: number): number[] {
  const n = plan.columns.length;
  if (n <= 1) return [usable];

  const want = plan.columns.map((c, i) => {
    if (!c.numeric) return null;
    ctx.font = font(600, T.tableCell, FONT_MONO);
    const cells = Math.max(0, ...plan.rows.map((r) => ctx.measureText(r[i] ?? "").width));
    ctx.font = font(600, T.tableHead, FONT_MONO);
    const head = twoLineWidth(ctx, c.label.toUpperCase());
    return Math.max(64, Math.ceil(Math.max(cells, head)) + COL_GAP);
  });
  const fixed = want.reduce<number>((a, w) => a + (w ?? 0), 0);
  const labelCols = want.filter((w) => w === null).length;
  if (labelCols === 0) return want.map((w) => (w! * usable) / fixed);
  const left = usable - fixed;
  if (left < MIN_LABEL_COL_W * labelCols) {
    // Too many wide numbers: the label columns keep a floor and the numeric
    // ones share the rest in proportion (their cells may then truncate).
    const scale = (usable - MIN_LABEL_COL_W * labelCols) / fixed;
    return want.map((w) => (w === null ? MIN_LABEL_COL_W : w * scale));
  }
  const shares = plan.columns.map((_, i) => (want[i] !== null ? 0 : i === 0 ? 2 : 1));
  const shareSum = shares.reduce((a, s) => a + s, 0);
  return want.map((w, i) => w ?? (left * shares[i]!) / shareSum);
}

function drawTableCard(header: ImageHeader | null, stats: Tile[], plan: TablePlan): Card {
  const usable = CARD_W - 2 * PAD;
  const m = measureCtx();
  const colW = columnWidths(m, plan, usable);
  const colX = colW.reduce<number[]>((acc, w, i) => {
    acc.push(i === 0 ? PAD : acc[i - 1]! + colW[i - 1]!);
    return acc;
  }, []);

  // A long header wraps to two lines before anything is cut; numeric columns
  // were sized so theirs always fit (columnWidths).
  m.font = font(600, T.tableHead, FONT_MONO);
  const headLines = plan.columns.map((c, i) => {
    const lines = wrapText(m, c.label.toUpperCase(), colW[i]! - (c.numeric ? COL_GAP : 8) + 0.5);
    return lines.length <= 2 ? lines : [lines[0]!, lines.slice(1).join(" ")];
  });
  const captionH = plan.caption ? CAPTION_H : 0;
  const headLineCount = Math.max(...headLines.map((l) => l.length));
  const headH = 12 + headLineCount * COL_HEAD_LINE_H;

  m.font = font(400, FOOTNOTE_SIZE);
  const footLines = plan.footnote ? wrapText(m, plan.footnote, usable).slice(0, 3) : [];
  const moreBits: string[] = [];
  if (plan.hiddenRows > 0) moreBits.push(`+${plan.hiddenRows} more row${plan.hiddenRows === 1 ? "" : "s"}`);
  if (plan.hiddenColumns > 0) moreBits.push(`+${plan.hiddenColumns} more column${plan.hiddenColumns === 1 ? "" : "s"}`);
  const footerH = (footLines.length ? 8 + footLines.length * FOOTNOTE_LINE_H : 0) + (moreBits.length ? 26 : 0);

  const height = topHeight(m, header, stats) + TOP_PAD + captionH + headH + plan.rows.length * ROW_H + BOTTOM_PAD + footerH;

  const card = createCard(height);
  const { ctx } = card;
  ctx.textBaseline = "alphabetic";

  let y = drawTop(ctx, header, stats) + TOP_PAD;

  if (plan.caption) {
    // The metric the period columns share, said once.
    ctx.font = font(500, CAPTION_SIZE);
    ctx.fillStyle = C.mut;
    ctx.textAlign = "left";
    ctx.fillText(truncate(ctx, plan.caption, usable), PAD, y + CAPTION_SIZE);
    y += captionH;
  }

  ctx.font = font(600, T.tableHead, FONT_MONO);
  ctx.fillStyle = C.mut;
  plan.columns.forEach((c, i) => {
    const lines = headLines[i]!;
    // Bottom-aligned, so a one-line label sits on the rule beside a two-line one.
    const first = y + 14 + (headLineCount - lines.length) * COL_HEAD_LINE_H;
    lines.forEach((line, li) => {
      const ly = first + li * COL_HEAD_LINE_H;
      if (c.numeric) {
        ctx.textAlign = "right";
        ctx.fillText(truncate(ctx, line, colW[i]! - 8), colX[i]! + colW[i]! - 8, ly);
      } else {
        ctx.textAlign = "left";
        ctx.fillText(truncate(ctx, line, colW[i]! - 8), colX[i]!, ly);
      }
    });
  });
  ctx.textAlign = "left";
  y += headH;
  rule(ctx, PAD, y, usable, C.ruleTotal, 1.5);
  y += ROW_H - 12;

  plan.rows.forEach((row, ri) => {
    const bold = ri === plan.totalRow;
    plan.columns.forEach((c, i) => {
      const text = row[i] ?? "—";
      ctx.fillStyle = text === "—" ? C.mut2 : C.ink;
      if (c.numeric) {
        ctx.font = font(bold ? 700 : 600, T.tableCell, FONT_MONO);
        ctx.textAlign = "right";
        ctx.fillText(truncate(ctx, text, colW[i]! - 8), colX[i]! + colW[i]! - 8, y);
      } else {
        ctx.font = font(bold ? 700 : 500, T.tableName);
        ctx.textAlign = "left";
        ctx.fillText(truncate(ctx, text, colW[i]! - 10), colX[i]!, y);
      }
    });
    ctx.textAlign = "left";
    y += ROW_H - 12;
    rule(ctx, PAD, y, usable, C.rule, 1);
    y += 12;
  });

  if (footLines.length) {
    ctx.font = font(400, FOOTNOTE_SIZE);
    ctx.fillStyle = C.mut;
    footLines.forEach((line, i) => ctx.fillText(line, PAD, y + (i + 1) * FOOTNOTE_LINE_H - 2));
    y += 8 + footLines.length * FOOTNOTE_LINE_H;
  }
  if (moreBits.length) {
    ctx.font = font(400, T.footer);
    ctx.fillStyle = C.mut2;
    ctx.fillText(`${moreBits.join(", ")} — ask for the rest.`, PAD, y + 16);
  }

  return card;
}

// ── Chart ────────────────────────────────────────────────────────────────────

/**
 * Horizontal bars, not vertical columns: labels of unknown length (store
 * names, SKU titles) fit a fixed-width card far better running down the left
 * edge than rotated or truncated under a vertical bar.
 */
function drawChart(header: ImageHeader | null, stats: Tile[], points: AskChartPoint[]): Card {
  const shown = points.slice(0, MAX_CHART_POINTS);
  const hidden = points.length - shown.length;

  const labelW = 190;
  const valueW = 90;
  const barAreaW = CARD_W - 2 * PAD - labelW - valueW;
  const barH = 16;
  const rowGap = 28;

  const footerH = hidden > 0 ? 26 : 0;
  const height = topHeight(measureCtx(), header, stats) + TOP_PAD + shown.length * rowGap + BOTTOM_PAD + footerH;

  const card = createCard(height);
  const { ctx } = card;
  ctx.textBaseline = "alphabetic";

  const max = Math.max(...shown.map((p) => Math.abs(p.value)), 1);
  const barX = PAD + labelW;

  let y = drawTop(ctx, header, stats) + TOP_PAD;
  for (const p of shown) {
    const barY = y + (rowGap - barH) / 2;
    const w = Math.max(2, (Math.abs(p.value) / max) * barAreaW);

    ctx.font = font(500, T.tableName);
    ctx.fillStyle = C.ink;
    ctx.textAlign = "left";
    ctx.fillText(truncate(ctx, p.label, labelW - 10), PAD, y + rowGap / 2 + 6);

    ctx.fillStyle = p.value < 0 ? C.neg : C.pos;
    ctx.fillRect(barX, barY, w, barH);

    ctx.font = font(600, T.tableCell, FONT_MONO);
    ctx.fillStyle = C.ink;
    ctx.textAlign = "right";
    ctx.fillText(truncate(ctx, formatNumber(p.value), valueW - 8), CARD_W - PAD, y + rowGap / 2 + 6);
    ctx.textAlign = "left";

    y += rowGap;
  }

  if (footerH > 0) {
    ctx.font = font(400, T.footer);
    ctx.fillStyle = C.mut2;
    ctx.fillText(`+${hidden} more — ask for the rest.`, PAD, y + 16);
  }

  return card;
}
