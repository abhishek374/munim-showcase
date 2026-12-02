/**
 * Sales · Morning Brief — card 2 of 2, "Store scorecard".
 *
 * The spec's `bs` card, on `briefCols`:
 *   Store · Yest · vs prev · MTD · % tgt · vs tgt
 *
 * `vs tgt` is the one cell on any card so far that carries a sub-line: the
 * percentage sits above the rupee difference, per the spec's own legend —
 * "against the sales it should have booked by today — % with rupees beneath".
 *
 * Provenance: the Sales Deep Dive board's month-pace tile. `vs tgt` is that
 * tile's calendar-weighted pace — month-to-date against the share of the target
 * the FORECAST expects booked by today, never a flat 1/31 a day — so the card
 * and the board's "August vs target pace" agree by construction.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, T, createCard, inr, pct, signTone, toPng } from "../card-canvas.js";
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
import { shortDate } from "./morning-brief-overall.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "network-pulse:store-pace";

export interface BriefStoreRow {
  storeId?: string;
  name: string;
  yest: number;
  vsPrevDay: number | null;
  mtd: number;
  /** MTD as a share of the store's whole-month target, 0–100. */
  pctOfTarget: number | null;
  /** MTD against what the calendar says should be booked by today. */
  vsTargetPct: number | null;
  /** The same gap in rupees — the sub-line under `vs tgt`. */
  vsTargetRupees: number;
}

export interface MorningBriefScorecardModel {
  latest: string;
  monthElapsedPct: number;
  /** Worst against target first. */
  rows: BriefStoreRow[];
  average: BriefStoreRow;
  total: BriefStoreRow;
}

/**
 * Widths sum to the panel's inner band. `vs tgt` is widest because it carries
 * two lines; `% tgt` is narrowest because " of target" is stripped — the spec
 * does the same, and the legend says what the bare number means.
 */
function columnsFor(width: number): Column[] {
  // Sized to real maxima, not to taste. `Yest` and `MTD` must hold the total
  // row's ₹1.02Cr / ₹8.45Cr (seven characters); `vs tgt` must hold its rupee
  // sub-line; `% tgt` never exceeds three. Six columns of crore-scale values is
  // the densest table in the set, so the name column runs a few points smaller
  // than the numbers — "Sadashivanagar" is what it has to hold.
  // Absolute, not fractions of the band, so the arithmetic is checkable:
  //   Yest / MTD  90  seven chars (the total row's ₹1.02Cr, ₹8.45Cr)
  //   vs prev     78  six  chars (+93.6% — a decimal survives below 100%)
  //   vs tgt      78  six  chars; its rupee sub-line is set smaller and fits
  //   % tgt       44  three chars
  const cols: Column[] = [
    { label: "Store", width: 160, align: "left", mono: true, size: 16 },
    { label: "Yest", width: 90, mono: true },
    { label: "vs prev", width: 78, mono: true },
    { label: "MTD", width: 90, mono: true },
    { label: "% tgt", width: 44, mono: true },
    { label: "vs tgt", width: 78, mono: true },
  ];
  // Absorb any rounding into the name column so the table stays flush.
  const drift = width - cols.reduce((a, c) => a + c.width, 0);
  cols[0].width += drift;
  return cols;
}

function toTableRow(
  r: BriefStoreRow,
  kind: "body" | "average" | "total" = "body",
): TableRow {
  return {
    average: kind === "average",
    total: kind === "total",
    cells: [
      { text: r.name, color: kind === "average" ? C.mut : C.ink },
      { text: inr(r.yest) },
      { text: pct(r.vsPrevDay), color: signTone(r.vsPrevDay) },
      { text: inr(r.mtd), color: C.mut },
      { text: r.pctOfTarget == null ? "—" : `${r.pctOfTarget.toFixed(0)}%`, color: C.mut },
      {
        text: pct(r.vsTargetPct),
        color: signTone(r.vsTargetPct),
        sub: `${r.vsTargetRupees >= 0 ? "+" : ""}${inr(r.vsTargetRupees)}`,
      },
    ],
  };
}

/** The one-sentence read that goes out as WhatsApp message text. */
export function morningBriefScorecardRead(m: MorningBriefScorecardModel): string {
  const worst = m.rows[0];
  const best = m.rows[m.rows.length - 1];
  if (!worst || !best) return "No store targets are set for this month.";
  const behind = m.rows.filter((r) => (r.vsTargetPct ?? 0) < 0).length;
  const standing = behind
    ? `${behind} of ${m.rows.length} stores are behind target pace`
    : `all ${m.rows.length} stores are ahead of target pace`;
  return (
    `${worst.name} is furthest from target at ${pct(worst.vsTargetPct)} ` +
    `(${worst.vsTargetRupees >= 0 ? "+" : ""}${inr(worst.vsTargetRupees)}), ` +
    `${best.name} furthest ahead at ${pct(best.vsTargetPct)}. Overall ${standing}.`
  );
}

export function renderMorningBriefScorecard(m: MorningBriefScorecardModel): Buffer {
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  const rows: TableRow[] = [
    ...m.rows.map((r) => toTableRow(r)),
    toTableRow(m.average, "average"),
    toTableRow(m.total, "total"),
  ];

  const legend: LegendEntry[] = [
    {
      term: "MTD · % tgt",
      definition: "month to date, and its share of the monthly target.",
    },
    {
      term: "vs tgt",
      definition: `vs the ${m.monthElapsedPct.toFixed(0)}% the forecast's calendar expects by today, not a flat share.`,
      accent: "not a flat share",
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

  drawHeader(ctx, "Store scorecard", `${shortDate(m.latest)} · 2 of 2 · by vs-target`);
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows);

  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);

  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
