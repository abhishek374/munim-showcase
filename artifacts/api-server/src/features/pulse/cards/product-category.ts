/**
 * Product & Drops — card 6 of 6, "Category performance".
 *
 * The spec's `pk` card on `catCols` (Category / Yest / Share / 7D shr / Δ 7D /
 * Web%): the categories that sold yesterday, biggest first, capped at
 * CATEGORY_TOP with a closing "and K more" row. The spec drew every category
 * — fine for the eleven-store chain's eight, but a Shopify brand's free-text
 * product types made it 72 rows and 10,674 px tall, half of them at ₹0
 * (2-Oct-2026). Δ 7D is painted green on the best row
 * and red on the worst and muted everywhere else — the spec's rule, and a good
 * one: on eight categories a sign-coloured column is a wall of green and red
 * that says nothing about which end to look at.
 *
 * Web% carries its 7-day figure as a sub-line, so a category's channel mix can
 * be read as a level and a trend in one cell.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, pct, toPng } from "../card-canvas.js";
import {
  FOOTER_H,
  drawAlert,
  drawFooter,
  drawHeader,
  drawLegend,
  drawPanel,
  drawTable,
  alertHeight,
  tableHeight,
  PANEL_PAD,
  type Column,
  type LegendEntry,
  type TableRow,
} from "../card-blocks.js";
import { shortDate, type CategoryRow, type ProductModel } from "./product-shared.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "product-catalogue:categories";

/**
 * Numerics run a size down, as on the contributor cards: six columns is only
 * affordable at 18, and the widths below are the real maxima — ₹20.7L and
 * −9.6% are six characters, Web%'s sub-line ("7D 14%") is what sets its width
 * rather than the "15%" above it.
 */
const CELL = 18;
/** Rows drawn before the "and K more" line. */
export const CATEGORY_TOP = 12;

function columnsFor(width: number): Column[] {
  // Sized for the widest real values at CELL ("₹51.7k", "68.9%", "7D 100%"):
  // at 66 / 56 / 58 the top row read "₹51…" and "68…".
  const cols: Column[] = [
    { label: "Category", width: 214, align: "left", mono: false, size: 18 },
    { label: "Yest sales", width: 74, mono: true, size: CELL },
    { label: "Yest share", width: 62, mono: true, size: CELL },
    { label: "7-day share", width: 62, mono: true, size: CELL },
    { label: "Δ 7 day", width: 80, mono: true, size: CELL },
    { label: "Web share", width: 76, mono: true, size: CELL },
  ];
  cols[0].width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

export function productCategoryRead(m: ProductModel): string {
  const ranked = m.categories.filter((c) => c.delta7Pct != null);
  if (!ranked.length) return "No category sales yesterday.";
  const best = ranked.reduce((a, b) => ((b.delta7Pct ?? 0) > (a.delta7Pct ?? 0) ? b : a));
  const worst = ranked.reduce((a, b) => ((b.delta7Pct ?? 0) < (a.delta7Pct ?? 0) ? b : a));
  return (
    `${best.name} leads at ${pct(best.delta7Pct)} against its last 7 days, ` +
    `${worst.name} drags at ${pct(worst.delta7Pct)}. ` +
    `${m.categories.length} categories, ${inr(m.categories.reduce((a, c) => a + c.yest, 0))} in total.`
  );
}

/**
 * What the card draws: categories with sales yesterday, biggest first, the
 * top CATEGORY_TOP of them; `more` sold yesterday but did not fit, `idle`
 * sold nothing yesterday (dropped — a ₹0 row with a 0% web share says
 * nothing).
 */
export function categoryRows(m: ProductModel): { shown: CategoryRow[]; more: number; idle: number } {
  const selling = m.categories.filter((c) => c.yest > 0).sort((a, b) => b.yest - a.yest);
  return {
    shown: selling.slice(0, CATEGORY_TOP),
    more: Math.max(selling.length - CATEGORY_TOP, 0),
    idle: m.categories.length - selling.length,
  };
}

export function renderProductCategory(m: ProductModel): Buffer {
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);
  const { shown, more, idle } = categoryRows(m);

  const ranked = shown.filter((c) => c.delta7Pct != null);
  const best = ranked.length
    ? ranked.reduce((a, b) => ((b.delta7Pct ?? 0) > (a.delta7Pct ?? 0) ? b : a))
    : null;
  const worst = ranked.length
    ? ranked.reduce((a, b) => ((b.delta7Pct ?? 0) < (a.delta7Pct ?? 0) ? b : a))
    : null;

  const toRow = (c: CategoryRow): TableRow => ({
    cells: [
      { text: c.name, color: C.ink },
      { text: inr(c.yest) },
      { text: `${c.sharePct.toFixed(1)}%`, color: C.mut },
      { text: `${c.shr7Pct.toFixed(1)}%`, color: C.mut },
      {
        text: pct(c.delta7Pct),
        // Best and worst only — see the note at the top of the file.
        color: c === best ? C.pos : c === worst ? C.neg : C.mut,
        // The rupee impact beneath: −9.6% on Drinkware is −₹1.8L, and a per cent
        // alone does not say which of two declines to chase first.
        sub: `${c.deltaRupees >= 0 ? "+" : ""}${inr(c.deltaRupees)}`,
      },
      {
        text: `${c.webYestPct.toFixed(0)}%`,
        color: C.mut,
        sub: `7D ${c.web7Pct.toFixed(0)}%`,
      },
    ],
  });

  const rows: TableRow[] = shown.map(toRow);
  if (more > 0 || idle > 0) {
    // Short enough for the name column (a row's cells are clipped to it).
    // (The header already says the list is "categories with sales".)
    rows.push({ cells: [{ text: more > 0 ? `+${more} more with sales` : `${idle} with no sales yesterday`, color: C.mut }] });
  }

  const legend: LegendEntry[] = [
    {
      term: "Yest share · 7-day share",
      definition: "of catalogue sales, yesterday and across the 7 days before it.",
    },
    {
      term: "Δ 7 day · Web share",
      definition:
        "vs the 7 days before it, rupees beneath. Best green, worst red.",
      accent: "Best green, worst red",
    },
  ];

  const alert =
    best && worst
      ? `${best.name} leads (${pct(best.delta7Pct)}), ${worst.name} drags (${pct(worst.delta7Pct)})`
      : "No category movement to report";

  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;

  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(rows);
  const panelBTop = panelATop + panelAH + GAP;
  const legendTop = panelBTop + PANEL_PAD;
  const legendBottom = drawLegend(probe.ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  const panelBH = legendBottom - panelBTop + PANEL_PAD;
  const alertTop = panelBTop + panelBH + GAP;
  const cardH = Math.round(alertTop + alertHeight(probe.ctx, alert) + 12 + FOOTER_H);

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;

  drawHeader(
    ctx,
    "Category performance",
    `${shortDate(m.latest)} · 6 of 6 · ${
      more > 0 ? `top ${shown.length} of ${shown.length + more} categories with sales` : idle > 0 ? "every category with sales" : "all categories"
    }`,
  );
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows);
  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  drawAlert(ctx, PAD, alertTop, alert, "rgba(31,107,79,0.1)", C.pos);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
