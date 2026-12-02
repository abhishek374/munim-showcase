/**
 * Sales · Morning Brief — card 1 of 2, "Morning Brief · Overall".
 *
 * The spec's `bn` card: accent-red bar, a hero for yesterday's network sales,
 * then `chanCols` — an empty first column and Overall / Retail / Web — with one
 * row per metric. Same transposed shape as `Live · Network now`, so the blocks
 * are shared; only the metric rows differ.
 *
 * Provenance: the Sales Deep Dive board (`network-pulse`, renamed from "Network
 * Pulse" — the slug did not change). The stat band and the sales snapshot are
 * where these numbers live on the board.
 *
 * One source note that matters. "vs forecast" reads `forecast_net_sales_inr`
 * off `agg_trading_day`, NOT off `forecast_store_day` — the two disagree
 * (10,977,171 against 10,733,890 on 8 Aug 2026) and only the former reproduces
 * the board's own "+6.7% vs expected". `forecast_store_day` is still the right
 * source for the month's CALENDAR SHAPE, which is what card 2's pace uses.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, pct, signTone, toPng } from "../card-canvas.js";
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
  HEAD_H_1LINE,
  PANEL_PAD,
  type Column,
  type LegendEntry,
  type TableRow,
} from "../card-blocks.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "network-pulse:snapshot";

export interface BriefChannel {
  /** "Overall" | "Retail" | "Web". */
  label: string;
  sales: number;
  vsForecast: number | null;
  /** Mean daily sales over the seven days ending yesterday. */
  last7Avg: number | null;
  vsSameWeekdays: number | null;
  mtd: number;
  target: number;
  targetAchievedPct: number | null;
}

export interface MorningBriefOverallModel {
  /** The data's latest day — never the clock. */
  latest: string;
  prevDay: string;
  /** Share of the month the forecast expects to have landed, 0–100. */
  monthElapsedPct: number;
  channels: BriefChannel[];
  /** Card 2's rows, read here only for the hand-off strip. */
  rows: Array<{ name: string; vsTargetPct: number | null }>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

function columnsFor(channels: BriefChannel[], width: number): Column[] {
  const first = 188;
  const rest = (width - first) / Math.max(channels.length, 1);
  return [
    { label: "", width: first, align: "left" },
    ...channels.map((c) => ({ label: c.label, width: rest, mono: true })),
  ];
}

/** The one-sentence read that goes out as WhatsApp message text. */
export function morningBriefRead(m: MorningBriefOverallModel): string {
  const overall = m.channels.find((c) => c.label === "Overall");
  if (!overall) return "No trading data for yesterday.";
  const behind = m.rows.filter((r) => (r.vsTargetPct ?? 0) < 0);
  const tail = behind.length
    ? `${behind.length} of ${m.rows.length} stores are behind target pace, worst ${behind[0]?.name}.`
    : `All ${m.rows.length} stores are ahead of target pace.`;
  return (
    `${inr(overall.sales)} yesterday, ${pct(overall.vsForecast)} against forecast. ` +
    `${inr(overall.mtd)} month to date, ${overall.targetAchievedPct?.toFixed(0)}% of target ` +
    `with ${m.monthElapsedPct.toFixed(0)}% of the month gone. ${tail}`
  );
}

export function renderMorningBriefOverall(m: MorningBriefOverallModel): Buffer {
  const overall = m.channels.find((c) => c.label === "Overall");
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(m.channels, inner);

  const metricRow = (
    label: string,
    pick: (c: BriefChannel) => string,
    tone?: (c: BriefChannel) => string,
    sub?: string,
  ): TableRow => ({
    cells: [
      { text: label, color: C.ink, sub },
      ...m.channels.map((c) => ({
        text: pick(c),
        color: tone ? tone(c) : C.ink,
        weight: tone ? 400 : 600,
      })),
    ],
  });

  const rows: TableRow[] = [
    metricRow("Yesterday's sales", (c) => inr(c.sales)),
    metricRow("vs forecast", (c) => pct(c.vsForecast), (c) => signTone(c.vsForecast)),
    // A level, not a ratio. "vs previous day" was here and read +105% on a
    // Saturday, which is arithmetically right and tells nobody anything; the
    // seven-day mean is the baseline yesterday should actually be read against.
    metricRow("Last 7-day avg", (c) => (c.last7Avg == null ? "—" : inr(c.last7Avg))),
    metricRow("vs avg 4 same wkdys", (c) => pct(c.vsSameWeekdays), (c) => signTone(c.vsSameWeekdays)),
    metricRow("MTD", (c) => inr(c.mtd)),
    // The sub-line rides on the LABEL, not on a value: the month-elapsed figure
    // is the yardstick for all three columns, not a property of any one.
    metricRow(
      "Target achieved",
      (c) => (c.targetAchievedPct == null ? "—" : `${c.targetAchievedPct.toFixed(0)}%`),
      // Ahead of pace is measured against the month elapsed, not against zero.
      (c) => signTone((c.targetAchievedPct ?? 0) - m.monthElapsedPct),
      `month ${m.monthElapsedPct.toFixed(0)}% elapsed`,
    ),
  ];

  const legend: LegendEntry[] = [
    {
      term: "Target achieved",
      definition: `booked vs target; above ${m.monthElapsedPct.toFixed(0)}% is ahead of pace.`,
      accent: "ahead of pace",
    },
  ];

  const behind = m.rows.filter((r) => (r.vsTargetPct ?? 0) < 0);
  const alert = behind.length
    ? `${behind.length} of ${m.rows.length} stores behind target — ` +
      behind
        .slice(0, 3)
        .map((r) => `${r.name} ${pct(r.vsTargetPct)}`)
        .join(", ") +
      " — see card 2"
    : `All ${m.rows.length} stores are ahead of target pace — see card 2`;

  // ── Measure, then draw ───────────────────────────────────────────────────
  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;

  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(rows, HEAD_H_1LINE);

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
    "Morning Brief · Overall",
    `${shortDate(m.latest)} · 1 of 2 · ${inr(overall?.sales ?? 0)} yesterday`,
    C.acc,
  );
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows, HEAD_H_1LINE);

  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);

  drawAlert(ctx, PAD, alertTop, alert, "rgba(154,98,18,0.1)", C.warn);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
