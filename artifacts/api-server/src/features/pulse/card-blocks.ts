/**
 * Pulse card blocks — the reusable pieces every card is assembled from.
 *
 * This is the beginning of the pulse equivalent of the boards' COMPONENT_REGISTRY:
 * a card should be a list of blocks with filled slots, never bespoke drawing.
 * Each block takes a top `y` and returns the `y` it finished at, so a card is
 * composed by threading one number through a sequence of calls.
 *
 * Shapes and spacing follow Claude Design -> "Munim boards redesign" ->
 * Pulse Prototype.dc.html. Type sizes are scaled up from it per the ruling that
 * a WhatsApp card needs larger type than the prototype's 8.5px table.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, FONT_MONO, FONT_SANS, PAD, T, font, roundRect, rule, truncate } from "./card-canvas.js";
import { cardDomain } from "./brand.js";
import { currentFreshness, dataAsOfStamp } from "../../lib/freshness.js";

// ── Header ───────────────────────────────────────────────────────────────────

export const HEADER_H = 70;

/**
 * Dark title bar with the `gg` mark, the card's name, and a meta line
 * ("Sat 8 Aug · 2 of 2 · worst pace first").
 */
export function drawHeader(
  ctx: SKRSContext2D,
  title: string,
  meta: string,
  /** Card 1 of a run uses the accent red; card 2 uses the dark ink bar. */
  background: string = C.headerBg,
  /**
   * The square mark's letters. Pulse cards keep "gg"; null draws no mark and
   * starts the title at the left edge (the Ask answer image for a brand with
   * no name to take initials from).
   */
  mark: string | null = "gg",
): number {
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, CARD_W, HEADER_H);

  const m = 40;
  if (mark) {
    ctx.fillStyle = "rgba(255,255,255,0.16)";
    ctx.beginPath();
    ctx.roundRect(PAD, (HEADER_H - m) / 2, m, m, 11);
    ctx.fill();
    ctx.fillStyle = C.headerFg;
    ctx.font = font(700, 17);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(mark, PAD + m / 2, HEADER_H / 2 + 1);
  }

  const textX = mark ? PAD + m + 14 : PAD;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = C.headerFg;
  ctx.font = font(600, T.headerTitle);
  ctx.fillText(truncate(ctx, title, CARD_W - textX - PAD), textX, 34);

  ctx.fillStyle = "rgba(255,255,255,0.78)";
  ctx.font = font(400, T.headerMeta);
  ctx.fillText(truncate(ctx, meta, CARD_W - textX - PAD), textX, 55);

  return HEADER_H;
}

// ── Table ────────────────────────────────────────────────────────────────────

export interface Column {
  label: string;
  /** Logical px. The caller is responsible for the widths summing to the band. */
  width: number;
  align?: "left" | "right";
  /** Numeric columns use the tabular mono face so digits line up. */
  mono?: boolean;
  /** Override the cell size — the name column is mono but set smaller. */
  size?: number;
}

export interface Cell {
  text: string;
  color?: string;
  weight?: number;
  /**
   * A second line under the value, always muted and smaller — "% with rupees
   * beneath". Use it only where the sub-line changes a decision: it costs the
   * whole row's height, for every row in the table.
   */
  sub?: string;
}

export interface TableRow {
  /**
   * When set, this row is a heading spanning the table rather than data — it
   * lets one table carry two sections whose columns still line up.
   */
  section?: string;
  cells: Cell[];
  /** A totals row: heavier top rule and a heavier face. */
  total?: boolean;
  /** The per-store average: set apart from the body, lighter than the total. */
  average?: boolean;
}

export const ROW_H = 31;
/** Two lines of column label — "Gap to target" needs the second one. */
export const HEAD_H = 44;

export const SECTION_ROW_H = 30;
/** A row carrying any sub-line is taller — the whole row, not just that cell. */
export const ROW_H_SUB = 45;

function rowHeight(r: TableRow): number {
  if (r.section) return SECTION_ROW_H;
  return r.cells.some((c) => c?.sub) ? ROW_H_SUB : ROW_H;
}

export function tableHeight(rows: TableRow[], headH: number = HEAD_H): number {
  return headH + rows.reduce((a, r) => a + rowHeight(r), 0);
}

/** Header height for single-line column labels. */
export const HEAD_H_1LINE = 28;

/**
 * Fit a column label into its width, wrapping onto a second line rather than
 * ellipsising. A clipped header ("Needs/d" colliding with its neighbour) makes
 * the column unreadable in a way a clipped value does not, because there is no
 * other place on the card that says what the column is.
 */
function wrapLabel(ctx: SKRSContext2D, label: string, maxWidth: number): string[] {
  if (ctx.measureText(label).width <= maxWidth) return [label];
  const words = label.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (ctx.measureText(next).width > maxWidth && line) {
      lines.push(line);
      line = w;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 2);
}

/**
 * The unit strip that lets every numeric cell drop its own "₹" and scale
 * suffix. Sits directly above the table.
 */
export function drawUnitNote(ctx: SKRSContext2D, x: number, y: number, text: string): number {
  ctx.font = font(400, T.unitNote);
  ctx.fillStyle = C.mut2;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, x, y + 15);
  return y + 22;
}

/**
 * Fixed-layout table. Cells are clipped to their column, never wrapped — a
 * WhatsApp image cannot scroll sideways, so overflow has to be resolved here.
 */
export function drawTable(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  columns: Column[],
  rows: TableRow[],
  headH: number = HEAD_H,
): number {
  // Column header — bottom-aligned so one- and two-line labels share a baseline
  ctx.textBaseline = "alphabetic";
  ctx.font = font(500, T.tableHead);
  ctx.fillStyle = C.mut2;
  let cx = x;
  for (const col of columns) {
    const right = (col.align ?? "right") === "right";
    ctx.textAlign = right ? "right" : "left";
    const lines = wrapLabel(ctx, col.label, col.width - 6);
    const baseline = y + headH - 9 - (lines.length - 1) * 19;
    lines.forEach((line, i) => {
      ctx.fillText(line, right ? cx + col.width : cx, baseline + i * 19);
    });
    cx += col.width;
  }
  let cursor = y + headH;

  const bandW = columns.reduce((a, c) => a + c.width, 0);
  for (const row of rows) {
    if (row.section) {
      ctx.font = font(500, T.sectionLabel, FONT_MONO);
      ctx.fillStyle = C.mut2;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      let lx = x;
      for (const ch of row.section.toUpperCase()) {
        ctx.fillText(ch, lx, cursor + SECTION_ROW_H - 8);
        lx += ctx.measureText(ch).width + 1.1;
      }
      cursor += SECTION_ROW_H;
      continue;
    }
    // The spec gives every row the same 1px rule and marks the summary rows by
    // weight alone, so the table keeps one texture from top to bottom.
    rule(ctx, x, cursor, bandW, C.rule, 1);
    const rowH = rowHeight(row);
    const hasSub = row.cells.some((c) => c?.sub);

    cx = x;
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const cell = row.cells[i];
      if (cell) {
        const right = (col.align ?? "right") === "right";
        // A summary row is marked by weight, not by size: growing the type would
        // overflow columns sized for the body rows, which is what pushed every
        // total into an ellipsis on the first pass.
        const weight = cell.weight ?? (row.total || row.average ? 600 : col.mono ? 400 : 500);
        const size = col.size ?? (col.mono ? T.tableCell : T.tableName);
        ctx.font = font(weight, size, col.mono ? FONT_MONO : FONT_SANS);
        ctx.fillStyle = cell.color ?? C.ink;
        ctx.textAlign = right ? "right" : "left";
        // With sub-lines present the main value sits above centre, leaving the
        // lower third for the sub — otherwise it is bottom-aligned as usual.
        const mainBaseline = hasSub ? cursor + rowH - 24 : cursor + rowH - 10;
        const text = truncate(ctx, cell.text, col.width - 6);
        ctx.fillText(text, right ? cx + col.width : cx, mainBaseline);

        if (cell.sub) {
          ctx.font = font(400, T.cellSub, col.mono ? FONT_MONO : FONT_SANS);
          ctx.fillStyle = C.mut2;
          ctx.fillText(
            truncate(ctx, cell.sub, col.width - 6),
            right ? cx + col.width : cx,
            cursor + rowH - 8,
          );
        }
      }
      cx += col.width;
    }
    cursor += rowH;
  }

  return cursor;
}

// ── Caption ──────────────────────────────────────────────────────────────────

/**
 * The one-line read under a table. `segments` lets a phrase carry colour
 * without the caller measuring anything — they are laid out inline and wrapped
 * at the content band.
 */
export interface CaptionSegment {
  text: string;
  color?: string;
  weight?: number;
}

export function drawCaption(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  maxWidth: number,
  segments: CaptionSegment[],
): number {
  const lineH = 27;
  let cx = x;
  let cy = y + 20;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  for (const seg of segments) {
    // Split on spaces so a long caption can break between words.
    const words = seg.text.split(/(\s+)/);
    ctx.font = font(seg.weight ?? 400, T.caption);
    ctx.fillStyle = seg.color ?? C.mut;
    for (const w of words) {
      if (!w) continue;
      const width = ctx.measureText(w).width;
      if (cx + width > x + maxWidth && w.trim()) {
        cx = x;
        cy += lineH;
      }
      ctx.fillText(w, cx, cy);
      cx += width;
    }
  }
  return cy + 8;
}

// ── Legend ───────────────────────────────────────────────────────────────────

export interface LegendEntry {
  /** The column name, set in bold ink. */
  term: string;
  /** What it means, in running text. */
  definition: string;
  /**
   * A phrase inside `definition` to lift into the accent colour — the part a
   * reader would otherwise misread (e.g. that a gap is still-needed sales, not
   * a shortfall already booked).
   */
  accent?: string;
}

/**
 * Definitions for the columns whose meaning is not obvious from the header.
 *
 * It earns its space — a WhatsApp image has no tooltip and no legend panel to
 * open, so a column like "vs fcst" is either explained on the card or guessed
 * at — but it is a footnote and is set like one: small, light, and quiet enough
 * that the eye reaches the table first. The term is only barely heavier than
 * its definition, and neither is set in the body ink.
 */
export function drawLegend(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  maxWidth: number,
  entries: LegendEntry[],
): number {
  const lineH = 17;
  let cy = y + 12;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  for (const entry of entries) {
    let cx = x;
    const emit = (text: string, weight: number, color: string, size = T.legendBody) => {
      ctx.font = font(weight, size);
      ctx.fillStyle = color;
      for (const word of text.split(/(\s+)/)) {
        if (!word) continue;
        const w = ctx.measureText(word).width;
        if (cx + w > x + maxWidth && word.trim()) {
          cx = x;
          cy += lineH;
        }
        ctx.fillText(word, cx, cy);
        cx += w;
      }
    };

    // Even the term sits in the muted grey — it is a label on a footnote, not
    // a heading. Weight alone separates it from its definition.
    emit(entry.term, 600, C.mut2, T.legendTerm);
    emit(" ", 400, C.mut2);

    // Split the definition around the accent phrase so it can carry its own
    // colour without the caller having to measure anything.
    if (entry.accent && entry.definition.includes(entry.accent)) {
      const [before, ...rest] = entry.definition.split(entry.accent);
      emit(before, 400, C.mut2);
      emit(entry.accent, 400, C.mut);
      emit(rest.join(entry.accent), 400, C.mut2);
    } else {
      emit(entry.definition, 400, C.mut2);
    }
    cy += lineH + 3;
  }
  return cy - lineH + 3;
}

// ── Footer ───────────────────────────────────────────────────────────────────

export const FOOTER_H = 40;

export function drawFooter(ctx: SKRSContext2D, cardH: number, sentLabel: string): void {
  const y = cardH - FOOTER_H;
  rule(ctx, PAD, y, CARD_W - PAD * 2, C.rule);

  ctx.font = font(400, T.footer, FONT_MONO);
  ctx.fillStyle = C.mut2;
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  // A brand with freshness (d2c contract §1) stamps how far its data reaches:
  // a card read on WhatsApp hours later must say what it is as of. The shop
  // domain gives way when both do not fit. Legacy: unchanged.
  const fresh = currentFreshness();
  const left = fresh ? `${sentLabel} · data as of ${dataAsOfStamp(fresh)}` : sentLabel;
  ctx.fillText(left, PAD, y + 25);
  const room = CARD_W - PAD * 2 - ctx.measureText(left).width - 16;
  if (!fresh || ctx.measureText(cardDomain()).width <= room) {
    ctx.textAlign = "right";
    ctx.fillText(cardDomain(), CARD_W - PAD, y + 25);
  }
}

// ── Section label ────────────────────────────────────────────────────────────

/** The small tracked-out caps that introduce each block of a composed card. */
export function drawSectionLabel(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  text: string,
  maxWidth = CARD_W - PAD * 2,
): number {
  ctx.font = font(500, T.sectionLabel, FONT_MONO);
  ctx.fillStyle = C.mut2;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";

  // Canvas has no letter-spacing, so tracking is drawn a glyph at a time. Wrap
  // by WORD, measuring the tracked width — wrapping per character let a long
  // final word run off the card, which is what clipped "...OUTSIDE ITS".
  const TRACK = 1.1;
  const LINE_H = 20;
  const tracked = (word: string) => ctx.measureText(word).width + TRACK * word.length;

  let cx = x;
  let cy = y + 13;
  for (const word of text.toUpperCase().split(" ")) {
    const w = tracked(word);
    const spaceW = tracked(" ");
    if (cx > x && cx + w > x + maxWidth) {
      cx = x;
      cy += LINE_H;
    }
    for (const ch of word) {
      ctx.fillText(ch, cx, cy);
      cx += ctx.measureText(ch).width + TRACK;
    }
    cx += spaceW;
  }
  return cy + 9;
}

/** Height drawSectionLabel will occupy, without drawing it. */
export function sectionLabelHeight(ctx: SKRSContext2D, text: string, maxWidth = CARD_W - PAD * 2): number {
  ctx.font = font(500, T.sectionLabel, FONT_MONO);
  const TRACK = 1.1;
  const tracked = (word: string) => ctx.measureText(word).width + TRACK * word.length;
  let cx = 0;
  let lines = 1;
  for (const word of text.toUpperCase().split(" ")) {
    const w = tracked(word);
    if (cx > 0 && cx + w > maxWidth) {
      cx = 0;
      lines++;
    }
    cx += w + tracked(" ");
  }
  return 13 + (lines - 1) * 20 + 9;
}

// ── Hero ─────────────────────────────────────────────────────────────────────

export interface Hero {
  label: string;
  value: string;
  /** e.g. "+4.7% vs forecast by now" — drawn as a tinted pill beside the value. */
  delta?: string;
  deltaColor?: string;
  deltaBg?: string;
}

export function drawHero(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  hero: Hero,
  maxWidth: number = CARD_W - PAD * 2,
): number {
  const labelBottom = drawSectionLabel(ctx, x, y, hero.label, maxWidth);

  ctx.font = font(600, T.hero);
  ctx.fillStyle = C.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const baseline = labelBottom + T.hero * 0.78;
  const value = truncate(ctx, hero.value, maxWidth);
  ctx.fillText(value, x, baseline);

  if (hero.delta) {
    const valueW = ctx.measureText(value).width;
    ctx.font = font(500, T.pill, FONT_MONO);
    const textW = ctx.measureText(hero.delta).width;
    const padX = 12;
    const pillH = 30;
    const pillX = x + valueW + 16;
    const pillY = baseline - pillH + 8;
    ctx.fillStyle = hero.deltaBg ?? "rgba(31,107,79,0.1)";
    roundRect(ctx, pillX, pillY, textW + padX * 2, pillH, 8);
    ctx.fillStyle = hero.deltaColor ?? C.pos;
    ctx.textBaseline = "middle";
    ctx.fillText(hero.delta, pillX + padX, pillY + pillH / 2 + 1);
    ctx.textBaseline = "alphabetic";
  }
  return baseline + 12;
}

// ── Tiles ────────────────────────────────────────────────────────────────────

export interface Tile {
  label: string;
  value: string;
  delta?: string;
  deltaColor?: string;
}

const TILE_H = 92;
const TILE_LABEL_LINE_H = 20;

/** Each tile's label lines: one (truncated) by default, or up to `labelLines` wrapped. */
function tileLabelLines(ctx: SKRSContext2D, tiles: Tile[], labelLines: number): string[][] {
  const w = tileWidth(tiles.length) - 28;
  ctx.font = font(400, T.tileLabel);
  return tiles.map((t) => {
    if (labelLines <= 1) return [truncate(ctx, t.label, w)];
    const lines = wrapText(ctx, t.label, w);
    const kept = lines.slice(0, labelLines).map((l) => truncate(ctx, l, w));
    if (lines.length > labelLines) kept[labelLines - 1] = truncate(ctx, `${lines.slice(labelLines - 1).join(" ")}`, w);
    return kept;
  });
}

function tileWidth(n: number): number {
  return (CARD_W - PAD * 2 - 12 * (n - 1)) / n;
}

/** Height drawTiles will take for these tiles, without drawing. */
export function tilesHeight(ctx: SKRSContext2D, tiles: Tile[], opts: { labelLines?: number } = {}): number {
  if (!tiles.length) return 0;
  const most = Math.max(...tileLabelLines(ctx, tiles, opts.labelLines ?? 1).map((l) => l.length));
  return TILE_H + (most - 1) * TILE_LABEL_LINE_H;
}

/**
 * A row of equal-width bordered boxes — the channel split under the hero.
 * `labelLines` > 1 wraps a long label instead of truncating it, and every
 * tile in the row grows by the extra lines (the default draws exactly as before).
 */
export function drawTiles(ctx: SKRSContext2D, x: number, y: number, tiles: Tile[], opts: { labelLines?: number } = {}): number {
  if (!tiles.length) return y;
  const gap = 12;
  const w = tileWidth(tiles.length);
  const labels = tileLabelLines(ctx, tiles, opts.labelLines ?? 1);
  const extra = (Math.max(...labels.map((l) => l.length)) - 1) * TILE_LABEL_LINE_H;
  const h = TILE_H + extra;

  tiles.forEach((t, i) => {
    const tx = x + i * (w + gap);
    ctx.fillStyle = C.surface;
    roundRect(ctx, tx, y, w, h, 10);
    ctx.strokeStyle = C.rule2;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(tx + 0.5, y + 0.5, w - 1, h - 1, 10);
    ctx.stroke();

    const innerW = w - 28;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.font = font(400, T.tileLabel);
    ctx.fillStyle = C.mut;
    labels[i]!.forEach((line, li) => ctx.fillText(line, tx + 14, y + 26 + li * TILE_LABEL_LINE_H));

    ctx.font = font(600, T.tileValue);
    ctx.fillStyle = C.ink;
    ctx.fillText(truncate(ctx, t.value, innerW), tx + 14, y + 58 + extra);

    if (t.delta) {
      ctx.font = font(400, T.tileDelta, FONT_MONO);
      ctx.fillStyle = t.deltaColor ?? C.pos;
      ctx.fillText(truncate(ctx, t.delta, innerW), tx + 14, y + 80 + extra);
    }
  });
  return y + h;
}

// ── Hourly bands ─────────────────────────────────────────────────────────────

export type BarState = "ok" | "bad" | "warn";

export interface Bar {
  /** 0..1 of the band's tallest bar. */
  p: number;
  state: BarState;
  /**
   * Printed above the bar. Each band is scaled to its OWN tallest hour, so bar
   * heights are comparable within a band but not across the three — a printed
   * value on the recent bars is what lets a reader bridge that.
   */
  label?: string;
}

export interface Band {
  label: string;
  note: string;
  bars: Bar[];
  from: string;
  to: string;
  /** Logical px for the tallest bar in this band. */
  height: number;
}

const BAR_COLOR: Record<BarState, string> = {
  ok: "#cbd8c9",
  bad: C.neg,
  warn: "#c9a24a",
};

/** Space above the bars reserved for printed values, when any bar has one. */
const BAR_LABEL_H = 15;

export function bandHeight(b: Band): number {
  const labelled = b.bars.some((x) => x.label) ? BAR_LABEL_H : 0;
  return 20 + labelled + 6 + b.height + 17;
}

/**
 * One small bar-per-hour chart. A bar is flagged — coloured and marked with a
 * caret — when the hour fell outside the range its own history sets, which is
 * the only thing on the card that says "look here" rather than "here is a
 * number".
 */
export function drawBand(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  band: Band,
  width: number = CARD_W - PAD * 2,
): number {
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.font = font(600, T.bandLabel);
  ctx.fillStyle = C.ink;
  ctx.fillText(band.label, x, y + 16);
  const labelW = ctx.measureText(band.label).width;
  ctx.font = font(400, T.bandNote, FONT_MONO);
  ctx.fillStyle = C.mut;
  ctx.fillText(band.note, x + labelW + 10, y + 16);

  const bandW = width;
  const gap = 7;
  const n = band.bars.length || 1;
  const barW = (bandW - gap * (n - 1)) / n;
  const labelled = band.bars.some((b) => b.label) ? BAR_LABEL_H : 0;
  const baseY = y + 20 + labelled + 6 + band.height;

  band.bars.forEach((bar, i) => {
    const h = Math.max(9, Math.round(bar.p * band.height));
    const bx = x + i * (barW + gap);
    ctx.fillStyle = BAR_COLOR[bar.state];
    roundRect(ctx, bx, baseY - h, barW, h, 4);

    if (bar.state !== "ok") {
      // Caret above the bar, in the bar's own colour.
      ctx.fillStyle = BAR_COLOR[bar.state];
      ctx.beginPath();
      ctx.moveTo(bx + barW / 2, baseY - h - 11);
      ctx.lineTo(bx + barW / 2 - 5, baseY - h - 3);
      ctx.lineTo(bx + barW / 2 + 5, baseY - h - 3);
      ctx.closePath();
      ctx.fill();
    }

    if (bar.label) {
      ctx.font = font(500, T.barLabel, FONT_MONO);
      ctx.fillStyle = bar.state === "ok" ? C.mut2 : BAR_COLOR[bar.state];
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(bar.label, bx + barW / 2, baseY - h - (bar.state === "ok" ? 5 : 15));
    }
  });

  ctx.font = font(400, T.bandAxis, FONT_MONO);
  ctx.fillStyle = C.mut2;
  ctx.textAlign = "left";
  ctx.fillText(band.from, x, baseY + 14);
  ctx.textAlign = "right";
  ctx.fillText(band.to, x + bandW, baseY + 14);

  return baseY + 17;
}

// ── Rails ────────────────────────────────────────────────────────────────────

export interface Rail {
  label: string;
  labelColor?: string;
  labelWeight?: number;
  value: string;
  /** Trailing note, e.g. "gap to target +₹5.2L · +4.7%". */
  note: string;
  noteColor?: string;
}

export const RAIL_H = 37;
export const RAIL_SECTION_H = 30;

/** A heading inside a rail list, so one table can carry two sections. */
export interface RailSection {
  section: string;
}

export type RailItem = Rail | RailSection;

function isSection(r: RailItem): r is RailSection {
  return (r as RailSection).section !== undefined;
}

export function railsHeight(items: RailItem[]): number {
  return items.reduce((a, r) => a + (isSection(r) ? RAIL_SECTION_H : RAIL_H), 0);
}

/**
 * Label / value / note rows, optionally split into sections.
 *
 * Two sections in one table rather than two tables: the columns line up, so
 * "sold so far" and "projected by close" can be read down a single edge.
 */
export function drawRails(ctx: SKRSContext2D, x: number, y: number, rails: RailItem[]): number {
  const bandW = CARD_W - PAD * 2;
  let cursor = y;
  for (const item of rails) {
    if (isSection(item)) {
      ctx.font = font(500, T.sectionLabel, FONT_MONO);
      ctx.fillStyle = C.mut2;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      let lx = x;
      for (const ch of item.section.toUpperCase()) {
        ctx.fillText(ch, lx, cursor + RAIL_SECTION_H - 8);
        lx += ctx.measureText(ch).width + 1.1;
      }
      cursor += RAIL_SECTION_H;
      continue;
    }
    const r = item;
    rule(ctx, x, cursor, bandW, C.rule, 1);
    const baseline = cursor + RAIL_H - 12;

    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    ctx.font = font(r.labelWeight ?? 400, T.railLabel);
    ctx.fillStyle = r.labelColor ?? C.mut;
    ctx.fillText(r.label, x, baseline);

    ctx.textAlign = "right";
    ctx.font = font(600, T.railValue, FONT_MONO);
    ctx.fillStyle = C.ink;
    ctx.fillText(r.value, x + 250, baseline);

    ctx.textAlign = "right";
    ctx.font = font(400, T.railNote, FONT_MONO);
    ctx.fillStyle = r.noteColor ?? C.pos;
    ctx.fillText(r.note, x + bandW, baseline);

    cursor += RAIL_H;
  }
  return cursor;
}

// ── Alert ────────────────────────────────────────────────────────────────────

/**
 * The tinted hand-off strip at the foot of a card ("… — see card 2").
 *
 * Wraps rather than truncating: this line is the only pointer from card 1 to
 * card 2, so losing its tail loses the hand-off.
 */
export function drawAlert(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  text: string,
  background: string,
  color: string,
): number {
  const bandW = CARD_W - PAD * 2;
  const inner = bandW - 28;
  ctx.font = font(500, T.caption);
  const lines = wrapText(ctx, text, inner);
  const h = 22 + lines.length * 24;

  ctx.fillStyle = background;
  roundRect(ctx, x, y, bandW, h, 10);
  ctx.fillStyle = color;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  lines.forEach((line, i) => ctx.fillText(line, x + 14, y + 30 + i * 24));
  return y + h;
}

/** Greedy word wrap against the current ctx.font. */
export function wrapText(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Height drawAlert will occupy, without drawing it. */
export function alertHeight(ctx: SKRSContext2D, text: string): number {
  ctx.font = font(500, T.caption);
  return 22 + wrapText(ctx, text, CARD_W - PAD * 2 - 28).length * 24;
}

// ── Bar list ─────────────────────────────────────────────────────────────────

export interface BarListItem {
  label: string;
  /** Already-formatted display value (₹/count/pct — whatever the caller uses). */
  value: string;
  /** 0..1 of the list's own max — the caller normalizes across its own points. */
  p: number;
}

export const BAR_LIST_ROW_H = 30;

export function barListHeight(items: BarListItem[]): number {
  return items.length * BAR_LIST_ROW_H;
}

/**
 * One horizontal bar per entity, ranked-list style — the answer card's chart
 * view (a custom Ask Munim question rendered as ranked bars rather than a
 * table). `accent` is the bar fill, matching the card's own header colour.
 */
export function drawBarList(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  items: BarListItem[],
  accent: string,
  width: number = CARD_W - PAD * 2,
): number {
  const labelW = 150;
  const valueW = 90;
  const trackW = width - labelW - valueW;
  let cursor = y;

  for (const item of items) {
    const rowY = cursor + BAR_LIST_ROW_H / 2;

    ctx.font = font(400, T.railNote);
    ctx.fillStyle = C.mut;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(truncate(ctx, item.label, labelW - 10), x, rowY);

    const trackY = cursor + (BAR_LIST_ROW_H - 16) / 2;
    ctx.fillStyle = C.panel;
    roundRect(ctx, x + labelW, trackY, trackW, 16, 5);
    ctx.fillStyle = accent;
    roundRect(ctx, x + labelW, trackY, Math.max(6, item.p * trackW), 16, 5);

    ctx.font = font(600, T.railValue, FONT_MONO);
    ctx.fillStyle = C.ink;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(truncate(ctx, item.value, valueW - 6), x + width, rowY);

    cursor += BAR_LIST_ROW_H;
  }
  ctx.textBaseline = "alphabetic";
  return cursor;
}

// ── Panel ────────────────────────────────────────────────────────────────────

/** Inner padding a panel reserves on each side. */
export const PANEL_PAD = 10;

/**
 * A bordered region. Cards are composed of a few of these so the reader gets
 * a small number of bounded things to look at rather than one continuous
 * column of rules — the table, the charts and the notes each become an object.
 *
 * Drawn BEFORE its contents, since it is only a background and a stroke.
 */
export function drawPanel(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string = C.surface,
): void {
  ctx.fillStyle = fill;
  roundRect(ctx, x, y, w, h, 12);
  ctx.strokeStyle = C.rule2;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 12);
  ctx.stroke();
}
