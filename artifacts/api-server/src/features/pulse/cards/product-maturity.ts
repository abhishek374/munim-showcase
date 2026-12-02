/**
 * Product & Drops — card 2 of 6, "SKU maturity".
 *
 * Rebuilt to follow `product/sku-maturity`, which models maturity as a
 * SELL-THROUGH CURVE per launch cohort — where a cohort stood by day 0, 5, 15
 * and 30 after launch, and where it stands now — rather than as a split of
 * yesterday's units by launch age.
 *
 * The first draft did the latter, and on a catalogue whose newest SKU is two
 * months old it produced a five-row table reading 0%, 0%, 0%, 0%, 100%. The
 * endpoint's shape is what the board's own tile shows, and a pulse that agrees
 * with the board is worth more than a pulse that keeps its first idea.
 *
 * The whole catalogue rides as the last row: a cohort is only interesting
 * against the curve the catalogue usually follows.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, toPng } from "../card-canvas.js";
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
import { shortDate, type MaturityRow, type ProductModel } from "./product-shared.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "product-catalogue:sku-maturity";

const CELL = 18;

function columnsFor(width: number): Column[] {
  const cols: Column[] = [
    { label: "Launch cohort", width: 176, align: "left", size: 17 },
    { label: "Day 0", width: 62, mono: true, size: CELL },
    { label: "Day 5", width: 62, mono: true, size: CELL },
    { label: "Day 15", width: 62, mono: true, size: CELL },
    { label: "Day 30", width: 62, mono: true, size: CELL },
    { label: "To date", width: 62, mono: true, size: CELL },
    { label: "Web", width: 54, mono: true, size: CELL },
  ];
  cols[0].width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

const one = (v: number | null | undefined): string =>
  v == null || !Number.isFinite(v) ? "—" : `${v.toFixed(0)}%`;

export function productMaturityRead(m: ProductModel): string {
  const whole = m.maturity.find((r) => r.isWhole);
  const cohorts = m.maturity.filter((r) => !r.isWhole);
  if (!cohorts.length) return "No launch cohort inside the measurable window.";
  const behind = cohorts.filter((c) => whole && c.till < whole.till);
  return (
    `${cohorts.length} launch cohort${cohorts.length > 1 ? "s" : ""} tracked` +
    (whole ? `, against a catalogue selling through ${one(whole.till)} to date` : "") +
    `. ${behind.length ? `${behind.length} behind that curve.` : "None behind that curve."}`
  );
}

export function renderProductMaturity(m: ProductModel): Buffer {
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  const whole = m.maturity.find((r) => r.isWhole);

  const toRow = (r: MaturityRow): TableRow => ({
    // The benchmark is set apart the way a totals row is — every other row is
    // read against it.
    total: r.isWhole,
    cells: [
      { text: r.bucket, color: C.ink, sub: r.note },
      { text: one(r.d0), color: C.mut },
      { text: one(r.d5), color: C.mut },
      { text: one(r.d15), color: C.mut },
      { text: one(r.d30), color: C.mut },
      {
        text: one(r.till),
        // Against the catalogue's own curve, not against 100%.
        color: r.isWhole || !whole ? C.ink : r.till >= whole.till ? C.pos : C.neg,
      },
      { text: one(r.webPct), color: C.mut },
    ],
  });

  const rows: TableRow[] = m.maturity.length
    ? m.maturity.map(toRow)
    : [{ cells: [{ text: "No launch cohort inside the measurable window.", color: C.mut }] }];

  const legend: LegendEntry[] = [
    {
      term: "Day 0–30",
      definition: "sell-through that many days after launch; To date is now.",
    },
    {
      term: "Colour",
      definition: "to-date against the catalogue's curve, not against 100%.",
      accent: "not against 100%",
    },
  ];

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

  drawHeader(ctx, "SKU maturity", `${shortDate(m.latest)} · 2 of 6 · by launch cohort`);
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows);
  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
