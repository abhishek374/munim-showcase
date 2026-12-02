/**
 * Product & Drops — cards 3, 4 and 5.
 *
 * One renderer for three cards, because the spec gives them one shape
 * (`contribCols`, `gtClass:'w6'`) and changes only which rows go in and how
 * they are coloured:
 *
 *   3 of 6  Top contributors  top N by share of yesterday's catalogue sales
 *   4 of 6  Top gainers       Δ₹ ≥ the floor, most gained first, all green
 *   5 of 6  Top decliners     Δ₹ ≤ −floor, worst first, all red
 *
 * Sub-lines follow `contribCells`: the product's category (and, when the
 * name's distinguishing tail would be cut, that tail) rides under the product
 * name, and web share rides under Δ 7D. Every figure is the data service's
 * (`product/top-sellers` `contrib`): net sales, shares of the whole catalogue.
 *
 * Provenance: the Product Catalogue board's contribution tiles.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, pct, signTone, toPng } from "../card-canvas.js";
import {
  FOOTER_H,
  drawFooter,
  drawHeader,
  drawLegend,
  drawPanel,
  drawTable,
  tableHeight,
  PANEL_PAD,
  type Column,
  type LegendEntry,
  type TableRow,
} from "../card-blocks.js";
import { shortDate, type ContribRow, type ProductModel } from "./product-shared.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "product-catalogue:top-products";

export type ContribVariant = "contributors" | "gainers" | "decliners";

/**
 * Widths sum to the panel's inner band. Numeric cells run a size down from the
 * other cards: six columns plus product names as long as "Meadow Ceramic
 * Coaster Set" is the tightest table in the set, and the name column is where
 * the space has to come from.
 */
const CELL = 18;

function columnsFor(width: number): Column[] {
  // Numeric widths fit the widest real value at CELL: "₹51.7k" (6 mono
  // characters), "68.9%", the Δ sub-line "+₹14.6k", and Web share's sub-line
  // "7D 100%" — which was cut to "7D 10…" at 58.
  const cols: Column[] = [
    { label: "Product", width: 236, align: "left", mono: false, size: 17 },
    { label: "Yest sales", width: 74, mono: true, size: CELL },
    { label: "Yest share", width: 62, mono: true, size: CELL },
    { label: "7-day share", width: 62, mono: true, size: CELL },
    { label: "Δ 7 day", width: 80, mono: true, size: CELL },
    { label: "Web share", width: 76, mono: true, size: CELL },
  ];
  cols[0].width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

/**
 * The product cell. A Shopify title like "DIY Block Set Super Hero - Batman"
 * carries what tells it apart at the END, which is exactly what clipping cuts:
 * three rows read "DIY Block Set Super Hero - …". So a name with a " - " tail
 * shows its head on the main line and the tail first on the sub-line. And when
 * two listed rows still share a whole name (two products with one title), the
 * subcategory — for a Shopify brand, the product handle — is added to tell
 * them apart.
 */
export function productCell(r: ContribRow, duplicated: boolean): { text: string; sub: string } {
  const cut = r.name.lastIndexOf(" - ");
  const head = cut > 0 ? r.name.slice(0, cut) : r.name;
  const tail = cut > 0 ? r.name.slice(cut + 3) : "";
  // A duplicate's handle replaces its category on the sub-line: the handle's
  // tail is what tells the rows apart, and with the category after it, it was cut.
  const parts = (duplicated && r.subcategory ? [tail, r.subcategory] : [tail, r.stores]).filter(Boolean);
  return { text: head, sub: parts.join(" · ") };
}

function toTableRow(r: ContribRow, duplicated: boolean, forced?: string): TableRow {
  const tone = forced ?? signTone(r.delta7Pct);
  const product = productCell(r, duplicated);
  return {
    cells: [
      // No "category:" prefix — the legend says what the sub-line is.
      { text: product.text, color: C.ink, sub: product.sub },
      { text: inr(r.yest) },
      { text: `${r.sharePct.toFixed(1)}%`, color: C.mut },
      { text: `${r.shr7Pct.toFixed(1)}%`, color: C.mut },
      {
        // Per cent over rupees: the per cent says how far it moved, the rupees
        // say whether the move is worth anyone's morning.
        text: pct(r.delta7Pct),
        color: tone,
        sub: `${r.deltaRupees >= 0 ? "+" : ""}${inr(r.deltaRupees)}`,
      },
      {
        text: `${r.webYestPct.toFixed(0)}%`,
        color: C.mut,
        sub: `7D ${r.web7Pct.toFixed(0)}%`,
      },
    ],
  };
}

const VARIANTS: Record<
  ContribVariant,
  { title: string; index: string; rows: (m: ProductModel) => ContribRow[]; tone?: string; empty: (f: number) => string }
> = {
  contributors: {
    title: "Top contributors yesterday",
    index: "3 of 6",
    rows: (m) => m.topContrib,
    empty: () => "Nothing sold yesterday.",
  },
  gainers: {
    title: "Top gainers yesterday",
    index: "4 of 6",
    rows: (m) => m.gainers,
    tone: C.pos,
    empty: (f) => `No gainer of ${inr(f)} or more vs the 7 days before.`,
  },
  decliners: {
    title: "Top decliners yesterday",
    index: "5 of 6",
    rows: (m) => m.decliners,
    tone: C.neg,
    empty: (f) => `No decliner of ${inr(f)} or more vs the 7 days before.`,
  },
};

export function renderProductContributors(m: ProductModel, variant: ContribVariant): Buffer {
  const v = VARIANTS[variant];
  const data = v.rows(m);
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  // An empty result is a finding, not a failure — say so in the table rather
  // than shipping a card with a blank body.
  const nameCount = new Map<string, number>();
  for (const r of data) nameCount.set(r.name, (nameCount.get(r.name) ?? 0) + 1);
  const rows: TableRow[] = data.length
    ? data.map((r) => toTableRow(r, (nameCount.get(r.name) ?? 0) > 1, v.tone))
    : [{ cells: [{ text: v.empty(m.gainFloor), color: C.mut }] }];

  const legend: LegendEntry[] =
    variant === "contributors"
      ? [
          {
            term: "Yest share · 7-day share",
            definition: "of catalogue sales, yesterday and across the 7 days before it.",
          },
          {
            term: "Δ 7 day · Web share",
            definition:
              "vs the 7 days before it. Sub-lines: variant and category, 7-day web share.",
            accent: "the 7 days before it",
          },
        ]
      : [
          {
            term: "Filter",
            definition:
              variant === "gainers"
                ? `moves of ${inr(m.gainFloor)} or more, most gained first.`
                : `moves of ${inr(m.gainFloor)} or more, worst first.`,
          },
          {
            term: "Δ 7 day · Web share",
            definition:
              "vs the 7 days before it. Sub-lines: variant and category, 7-day web share.",
            accent: "the 7 days before it",
          },
        ];

  const subtitle =
    variant === "contributors"
      ? `${shortDate(m.latest)} · ${v.index} · top ${m.contribTop} by share`
      // Words, not "≥": the card face's Latin subset has no U+2265 and drew a
      // box in its place.
      : `${shortDate(m.latest)} · ${v.index} · moves of ${inr(m.gainFloor)}+ vs 7 day`;

  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;

  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(rows);
  const panelBTop = panelATop + panelAH + GAP;
  const legendTop = panelBTop + PANEL_PAD;
  const legendBottom = drawLegend(probe.ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  const panelBH = legendBottom - panelBTop + PANEL_PAD;
  const cardH = Math.round(panelBTop + panelBH + 12 + FOOTER_H);

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;

  drawHeader(ctx, v.title, subtitle);
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows);
  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
