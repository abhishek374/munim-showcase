/**
 * Pulse card drawing foundation.
 *
 * Everything about *how* a pulse card is painted lives here; individual cards
 * describe *what* to paint. Three problems this module exists to fix, all of
 * which the previous inline approach in report-renderer.ts had:
 *
 *  1. **Resolution.** Cards were drawn on a 1x canvas, so a 600px-wide PNG was
 *     blown up by the phone and every glyph edge went soft. We now draw on a
 *     `SCALE`x backing store and scale the context once, so all drawing code
 *     keeps using logical coordinates while the output is 3x denser.
 *
 *  2. **Typeface.** No font was ever registered, so `ctx.font = "...sans-serif"`
 *     silently fell back to whatever the host had. Cards looked nothing like the
 *     app. We register Outfit + Spline Sans Mono here, once, at module load.
 *
 *  3. **Palette.** The old chrome was WhatsApp green on #FFFFFF. The design
 *     (Claude Design "Munim boards redesign" -> Pulse Prototype.dc.html) uses the
 *     app's own paper palette. Tokens below are lifted from that file so the
 *     card, the board and the digest cannot drift apart.
 *
 * Geometry: ONE logical width for every card. A card may grow taller; it must
 * never grow wider, because a WhatsApp image cannot be scrolled sideways.
 */

import { createCanvas, GlobalFonts, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { logger } from "../../lib/logger.js";

// ── Geometry ─────────────────────────────────────────────────────────────────

/** Logical width of every pulse card, in CSS-ish px. */
export const CARD_W = 600;

/**
 * Backing-store multiplier. The PNG is CARD_W * SCALE wide (1800px), which is
 * comfortably above the ~294 CSS px a WhatsApp bubble gives it on a phone, so
 * the image is downsampled rather than stretched.
 */
export const SCALE = 3;

/** Side padding — the usable content band is CARD_W - 2 * PAD. */
export const PAD = 20;

// ── Palette (from Pulse Prototype.dc.html) ───────────────────────────────────

export const C = {
  surface: "#fffdf9",
  panel: "#f6f1e9",
  ink: "#22201d",
  mut: "#6d6862",
  mut2: "#a29c93",
  pos: "#1f6b4f",
  neg: "#b3271b",
  /** The design's --acc. Same hue as `neg`, but used for emphasis, not sign. */
  acc: "#b3271b",
  warn: "#9a6212",
  rule: "#efe9df",
  rule2: "#e2dbcf",
  /** The heavier rule the design uses above a totals row. */
  ruleTotal: "#d3cbbd",
  headerBg: "#22201d",
  headerFg: "#ffffff",
} as const;

// ── Fonts ────────────────────────────────────────────────────────────────────

export const FONT_SANS = "MunimSans";
export const FONT_MONO = "MunimMono";

/**
 * Neither Outfit nor Spline Sans Mono contains U+20B9 (₹) — verified against
 * their cmaps, so this is the fonts themselves and not a subsetting artifact.
 * In the browser the app never notices, because the browser silently falls back
 * for that one glyph; a canvas has no such chain and draws tofu instead.
 *
 * Noto Sans Mono's latin-ext subset does carry ₹, so it is registered purely as
 * a fallback family and appended to every font string. @napi-rs/canvas does NOT
 * fall back automatically across registered fonts — the family must be named
 * explicitly in the shorthand — but when it is, fallback is per glyph, so the
 * digits stay Spline and only the rupee sign comes from Noto.
 */
const FONT_FALLBACK = "MunimRupee";

/**
 * A second fallback, for Greek. The cards use Δ for deltas, and U+0394 is in
 * neither Outfit nor the latin-ext subset — Google splits Greek into its own
 * subset. Chained after the rupee family so a glyph missing from both brand
 * faces is looked for here before it becomes a blank box.
 */
const FONT_FALLBACK_2 = "MunimGreek";

const SANS_WEIGHTS = [300, 400, 500, 600, 700];
const MONO_WEIGHTS = [400, 500, 600, 700];

let fontsReady = false;

/**
 * Register the brand faces under one family alias each, so ordinary CSS font
 * shorthand (`600 22px MunimSans`) selects a real face rather than letting the
 * rasteriser synthesise a fake bold.
 *
 * Resolution goes through `createRequire` rather than a path relative to this
 * file, because the server ships as a single bundled `dist/index.mjs` where
 * `import.meta.url` no longer sits next to node_modules.
 *
 * Failure is logged, never thrown: a missing font should degrade a card's looks,
 * not take the API server down at import time.
 */
function registerFonts(): void {
  if (fontsReady) return;
  fontsReady = true;

  const require_ = createRequire(import.meta.url);
  const load = (pkg: string, file: string, alias: string): boolean => {
    try {
      const path = require_.resolve(pkg + "/files/" + file);
      if (!existsSync(path)) return false;
      return Boolean(GlobalFonts.registerFromPath(path, alias));
    } catch {
      return false;
    }
  };

  let ok = 0;
  for (const w of SANS_WEIGHTS) {
    if (load("@fontsource/outfit", `outfit-latin-${w}-normal.woff2`, FONT_SANS)) ok++;
  }
  for (const w of MONO_WEIGHTS) {
    if (load("@fontsource/spline-sans-mono", `spline-sans-mono-latin-${w}-normal.woff2`, FONT_MONO)) ok++;
  }
  if (!load("@fontsource/noto-sans-mono", "noto-sans-mono-latin-ext-400-normal.woff2", FONT_FALLBACK)) {
    logger.warn("pulse: rupee fallback font missing — ₹ will render as a blank box");
  }
  if (!load("@fontsource/noto-sans-mono", "noto-sans-mono-greek-400-normal.woff2", FONT_FALLBACK_2)) {
    logger.warn("pulse: greek fallback font missing — Δ will render as a blank box");
  }

  const expected = SANS_WEIGHTS.length + MONO_WEIGHTS.length;
  if (ok === 0) {
    logger.error({ expected }, "pulse: no brand fonts registered — cards will render in a fallback face");
  } else if (ok < expected) {
    logger.warn({ ok, expected }, "pulse: some brand font weights failed to register");
  }
}

registerFonts();

/**
 * Build a canvas font shorthand. The rupee fallback is appended to every string
 * — forgetting it on one call is exactly how a stray tofu box reaches a
 * subscriber, so no caller is trusted to remember.
 */
export function font(weight: number, size: number, family: string = FONT_SANS): string {
  return `${weight} ${size}px ${family}, ${FONT_FALLBACK}, ${FONT_FALLBACK_2}`;
}

/**
 * Type ramp, in logical px on a CARD_W-wide card.
 *
 * These sit deliberately ABOVE the prototype's own sizes. The prototype was
 * drawn at a 294px bubble width where the table ran at 8.5px; read on a real
 * phone that is too small, which is the "font should be larger" note. Apparent
 * size on the phone is (size / CARD_W), so the only way to grow the type is to
 * spend width — which is why the table below is capped at six columns.
 */
export const T = {
  headerTitle: 25,
  headerMeta: 17,
  hero: 41,
  sectionLabel: 15,
  unitNote: 17,
  tableHead: 17,
  /** Row label (store/category name) — mono, matching the reference card. */
  tableName: 19,
  /** Numeric cells — mono, tabular. */
  tableCell: 20,
  /** Hero pill, channel tiles, hourly bands and the projection rails. */
  pill: 16,
  tileLabel: 17,
  tileValue: 30,
  tileDelta: 16,
  bandLabel: 18,
  bandNote: 16,
  bandAxis: 14,
  barLabel: 12,
  cellSub: 13,
  railLabel: 18,
  railValue: 20,
  railNote: 16,
  /**
   * The definitions block is background, not content. It repeats verbatim every
   * run, so it gets the smallest size and the dullest colour on the card — a
   * reader should be able to look past it without effort and find it only when
   * they go looking.
   */
  legendTerm: 13,
  legendBody: 13,
  caption: 18,
  footer: 15,
} as const;

// ── Canvas lifecycle ─────────────────────────────────────────────────────────

export interface Card {
  canvas: Canvas;
  ctx: SKRSContext2D;
  /** Logical height this card was created with. */
  height: number;
}

/**
 * Create a card canvas of `logicalHeight`, pre-scaled and painted with the
 * page colour. Every drawing call afterwards uses logical coordinates.
 */
export function createCard(logicalHeight: number): Card {
  const canvas = createCanvas(CARD_W * SCALE, Math.round(logicalHeight * SCALE));
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = C.surface;
  ctx.fillRect(0, 0, CARD_W, logicalHeight);
  return { canvas, ctx, height: logicalHeight };
}

export function toPng(card: Card): Buffer {
  return card.canvas.toBuffer("image/png");
}

// ── Primitives ───────────────────────────────────────────────────────────────

export function roundRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fill();
}

/**
 * A horizontal rule. `weight` is in logical px; at SCALE=3 a weight of 1 lands
 * on exactly 3 device pixels, so rules stay crisp instead of half-covering a
 * device pixel and going grey.
 */
export function rule(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  color: string = C.rule,
  weight = 1,
): void {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, weight);
}

export function truncate(ctx: SKRSContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxWidth) t = t.slice(0, -1);
  return t + "…";
}

// ── Number formatting (Indian short scale, as the boards use) ────────────────

/**
 * ₹84.5L / ₹1.17Cr / ₹57.3k — the board's own `inr()` shorthand.
 *
 * Crore carries TWO decimals below ₹10Cr, which is what the Sales Deep Dive
 * board prints and what the card spec's own figures use (₹1.05Cr, ₹9.47Cr).
 * That makes the widest result SEVEN characters, not six.
 *
 * An earlier pass capped this at six to buy a larger type size, and it was
 * wrong: it rendered ₹1.17Cr as "₹1.2Cr", so a reader holding the card next to
 * the board saw two different numbers for the same thing. Agreeing with the
 * board outranks a point of type size — size the columns for seven characters
 * instead.
 */
export function inr(value: number): string {
  const v = Math.round(value);
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (a >= 1_00_00_000) {
    const cr = a / 1_00_00_000;
    return `${sign}₹${cr >= 10 ? cr.toFixed(1) : cr.toFixed(2)}Cr`;
  }
  if (a >= 1_00_000) {
    const l = a / 1_00_000;
    // Promote before rounding: 99.98L is a crore wearing the wrong unit.
    if (l >= 99.95) return `${sign}₹${(a / 1_00_00_000).toFixed(2)}Cr`;
    return `${sign}₹${l.toFixed(1)}L`;
  }
  if (a >= 1_000) return `${sign}₹${(a / 1_000).toFixed(1)}k`;
  return `${sign}₹${a}`;
}

/**
 * A bare number in lakh, for tables that declare "₹ lakh" once in a unit note.
 *
 * Repeating "₹" and a scale suffix in every cell costs about three characters,
 * and on a phone card characters are the budget that decides type size: dropping
 * them is what lets the table run at 26px instead of 20px. Mixing scales
 * (₹5.7L next to ₹1.42Cr) also makes a column impossible to scan down, which
 * one shared unit fixes.
 */
export function lakh(value: number, digits?: number): string {
  const v = value / 1_00_000;
  // Adaptive precision keeps every cell to at most four characters: a decimal
  // is worth showing at ₹9.9L and noise at ₹845L. This is what caps the column
  // widths, which is what buys the type size.
  const d = digits ?? (Math.abs(v) >= 100 ? 0 : 1);
  return v.toFixed(d);
}

/**
 * `withSymbol: false` drops the trailing "%" for table cells whose column header
 * already carries the unit — the same character budget argument as `lakh()`.
 */
export function pct(
  value: number | null | undefined,
  digits = 1,
  withSymbol = true,
): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const s = value > 0 ? "+" : value < 0 ? "−" : "";
  const a = Math.abs(value);
  // A decimal place on a swing of 100%+ is noise, and it costs a character in
  // every row of the column that holds it.
  const d = a >= 100 ? 0 : digits;
  return `${s}${a.toFixed(d)}${withSymbol ? "%" : ""}`;
}

/** Green above, red below, muted at zero — the boards' delta tone. */
export function deltaTone(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return C.mut2;
  if (value > 0.05) return C.pos;
  if (value < -0.05) return C.neg;
  return C.mut;
}

/**
 * Binary sign tone: red below zero, green at or above it, with no neutral band.
 *
 * This is what the pulse spec does (`v.startsWith('−') ? red : green`) and it
 * differs from `deltaTone` on purpose — on a card, +0.0% sitting grey between a
 * red row and a green row reads as a third state that does not exist.
 */
export function signTone(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return C.mut2;
  return value < 0 ? C.neg : C.pos;
}
