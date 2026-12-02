/**
 * Every store · current status — the intraday per-store table.
 *
 * Columns are the reference card's own: Store / Sold / vs fcst / EOD proj /
 * Gap to target. The board tile supplies the *definitions* — so the pulse and
 * the board cannot disagree about what a number means — but not the layout:
 * a board tile is built for a wide screen and this is a phone image.
 *
 * Every figure comes from v3 and nothing else:
 *   Sold          `agg_trading_hour` at grain=store, hours up to the cutoff
 *   vs fcst       Sold against the store's own intraday shape by this hour
 *   EOD proj      Sold / the share the shape says should have landed by now
 *   Gap to target EOD proj measured against the day's target
 *
 * The day's target is the month's target from `targets.csv` distributed across
 * the month by `forecast_store_day`'s calendar shape — the same weighting the
 * board's pace tile uses, so the daily and monthly views agree on "target".
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, T, createCard, inr, pct, signTone, toPng } from "../card-canvas.js";
import {
  FOOTER_H,
  drawFooter,
  drawHeader,
  drawLegend,
  drawTable,
  tableHeight,
  type Column,
  type LegendEntry,
  type TableRow,
} from "../card-blocks.js";
import { cardBrand } from "../brand.js";

/**
 * Provenance — the board tile this card was copied from.
 *
 * "Every store, right now" on Sales Live Tracking (`sales-hourly`), not the
 * Sales Deep Dive board: Deep Dive is day-grain, and these are intraday
 * columns struck at the same hour.
 */
export const SOURCE_TILE_KEY = "sales-hourly:stores-now";

export interface StatusRow {
  storeId?: string;
  name: string;
  /** Net sales so far today, through the cutoff hour. */
  sold: number;
  /** % above/below where the store's own shape says it should be by now. */
  vsFcst: number | null;
  /** Projected end-of-day sales. */
  eodProj: number;
  /** Projected end-of-day sales minus the day's target. */
  gapToTarget: number;
  /** The day's target — carried for the read, not shown as its own column. */
  dayTarget: number;
}

export interface EveryStoreStatusModel {
  /** The data's latest day — never the clock. */
  latest: string;
  /** Hour the snapshot was taken at, 24h. */
  cutoffHour: number;
  /** Worst first. */
  rows: StatusRow[];
  average: StatusRow;
  total: StatusRow;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

function clock(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/**
 * Widths sum to exactly the 560px content band. Each is sized to the widest
 * value it can hold — `inr()` caps that at six characters, and the signed
 * percentage at seven — because a fixed-layout table cannot recover from an
 * overflow except by an ellipsis, and an ellipsised number is worse than none.
 */
const COLUMNS: Column[] = [
  // 182 is set by the longest store name ("Electronic City"), not by taste.
  { label: "Store", width: 182, align: "left", mono: true, size: T.tableName },
  { label: "Sold", width: 90, mono: true },
  { label: "vs fcst", width: 90, mono: true },
  { label: "EOD proj", width: 98, mono: true },
  { label: "Gap to target", width: 100, mono: true },
];

function toTableRow(r: StatusRow, kind: "body" | "average" | "total" = "body"): TableRow {
  // A gap is a projected surplus or shortfall, so it carries a sign and takes
  // the same tone as vs fcst — the two always point the same way, and a reader
  // who sees them disagree would be right to distrust the card.
  const gap = r.gapToTarget;
  return {
    average: kind === "average",
    total: kind === "total",
    cells: [
      // The average row's LABEL is muted; the total's is not. Both are 600.
      { text: r.name, color: kind === "average" ? C.mut : C.ink },
      { text: inr(r.sold) },
      { text: pct(r.vsFcst), color: signTone(r.vsFcst) },
      { text: inr(r.eodProj) },
      { text: `${gap >= 0 ? "+" : ""}${inr(gap)}`, color: signTone(gap) },
    ],
  };
}

/** The one-sentence read that goes out as WhatsApp message text beside the image. */
export function everyStoreStatusRead(m: EveryStoreStatusModel): string {
  const worst = m.rows[0];
  const best = m.rows[m.rows.length - 1];
  if (!worst || !best) return "No store targets are set for today.";

  const lead =
    (worst.vsFcst ?? 0) < 0
      ? `${worst.name} is behind its own shape for the day at ${pct(worst.vsFcst)}`
      : `${worst.name} has the thinnest lead at ${pct(worst.vsFcst)}`;

  return (
    `${lead}, projecting ${inr(worst.eodProj)} by close. ` +
    `${best.name} leads at ${pct(best.vsFcst)}. ` +
    `Retail is tracking ${inr(m.total.eodProj)} against a ${inr(m.total.dayTarget)} day.`
  );
}

export function renderEveryStoreStatus(m: EveryStoreStatusModel): Buffer {
  const rows: TableRow[] = [
    ...m.rows.map((r) => toTableRow(r)),
    toTableRow(m.average, "average"),
    toTableRow(m.total, "total"),
  ];

  const legend: LegendEntry[] = [
    {
      term: "vs fcst",
      definition: "sold against the store's own shape by this hour.",
    },
    {
      term: "EOD proj",
      definition: "sold ÷ the share the shape says has landed.",
    },
    {
      term: "Gap to target",
      definition: "projection against target — a forecast, not a booked shortfall.",
      accent: "not a booked shortfall",
    },
  ];

  const headerH = 70;
  const tableTop = headerH + 12;
  const legendTop = tableTop + tableHeight(rows) + 14;

  // Two-pass: lay the legend out on a throwaway context to learn its height,
  // since it is the only block that wraps.
  const band = CARD_W - PAD * 2;
  const probe = createCard(10);
  const legendBottom = drawLegend(probe.ctx, PAD, legendTop, band, legend);
  const cardH = Math.round(legendBottom + 16 + FOOTER_H);

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;

  drawHeader(
    ctx,
    "Every store · current status",
    `by ${clock(m.cutoffHour)} · worst-first · 2 of 2 · ${shortDate(m.latest)}`,
  );
  drawTable(ctx, PAD, tableTop, COLUMNS, rows);
  drawLegend(ctx, PAD, legendTop, band, legend);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${clock(m.cutoffHour)}`);

  return toPng(card);
}
