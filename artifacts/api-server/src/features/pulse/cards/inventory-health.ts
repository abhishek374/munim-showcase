/**
 * Inventory & Cash — card 1 of 2, "Working-capital health".
 *
 * The spec's `ia` card: accent-red bar, a hero for the stock-out rate, the
 * `wcCols` scorecard (Metric / Yest / 7-day avg / Last mo / Target), and a
 * seven-day trend band underneath.
 *
 * Every target comes from `inventory_targets.csv` by way of the model — never
 * from a constant in here. A threshold written into a renderer is a threshold
 * that silently stops agreeing with the board the day someone edits the file.
 *
 * Colour is applied against target ONLY. Inventory value and thin-cover rate
 * stay neutral however they move, because no budget or range-plan target exists
 * for them yet, and painting a number red against a threshold nobody agreed is
 * how a card starts lying politely.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, toPng } from "../card-canvas.js";
import {
  FOOTER_H,
  bandHeight,
  drawAlert,
  drawBand,
  drawFooter,
  drawHeader,
  drawHero,
  drawLegend,
  drawPanel,
  drawSectionLabel,
  drawTable,
  alertHeight,
  sectionLabelHeight,
  tableHeight,
  HEAD_H_1LINE,
  PANEL_PAD,
  type Band,
  type BarState,
  type Column,
  type LegendEntry,
  type TableRow,
} from "../card-blocks.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "inventory-aging:scorecard";

/** How a metric should be judged, decided by the model, not by the renderer. */
export type MetricTone = "neutral" | "lowerBetter" | "higherBetter" | "band";

export interface WcMetric {
  metric: string;
  /** Latest value. `null` where the metric could not be computed. */
  yest: number | null;
  avg7: number | null;
  lastMo: number | null;
  target: number | null;
  /** What the Target column prints — "max 2%", "55–65d", "budget". */
  targetLabel: string;
  tone: MetricTone;
  bandLo?: number;
  bandHi?: number;
  /** How to print the value. */
  fmt: "inr" | "pct" | "days" | "x";
  /** The line under the metric name. */
  sub: string;
}

export interface InventoryBar {
  date: string;
  value: number;
  state: BarState;
}

export interface InventoryModel {
  latest: string;
  prevDay: string;
  /**
   * The band's axis ends, as LABELS ready to print. They were ISO dates the
   * card re-parsed, which broke the moment the band became weekly and the
   * labels stopped being dates at all.
   */
  window7: [string, string];
  /** What the band is actually showing — weekly and daily are both possible. */
  bandCaption?: string;
  hero: {
    rate: number;
    deltaPp: number;
    pairs: number;
    ranged: number;
    target: number;
  };
  metrics: WcMetric[];
  band: InventoryBar[];
  band7Avg: number;
  misses: Array<{
    sku: string;
    store: string;
    status: string;
    age: string;
    demandPerDay: number;
    exposure: number;
    move: number;
  }>;
  missFloor: number;
  missMax: number;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

/** Percentage points — these metrics are rates, so a ratio between them lies. */
function pp(delta: number): string {
  const s = delta > 0 ? "+" : delta < 0 ? "−" : "";
  return `${s}${Math.abs(delta).toFixed(1)}pp`;
}

export function fmtValue(v: number | null, fmt: WcMetric["fmt"]): string {
  if (v == null) return "—";
  switch (fmt) {
    case "inr": return inr(v);
    case "pct": return `${v.toFixed(1)}%`;
    case "days": return `${v.toFixed(0)}d`;
    case "x": return `${v.toFixed(1)}×`;
  }
}

/**
 * Tone against target only. `neutral` metrics never take a colour — see the
 * note at the top of the file.
 */
function toneFor(m: WcMetric): string {
  if (m.tone === "neutral" || m.yest == null) return C.ink;
  if (m.tone === "band") {
    if (m.bandLo == null || m.bandHi == null) return C.ink;
    if (m.yest >= m.bandLo && m.yest <= m.bandHi) return C.pos;
    return C.warn;
  }
  if (m.target == null) return C.ink;
  const meets = m.tone === "lowerBetter" ? m.yest <= m.target : m.yest >= m.target;
  return meets ? C.pos : C.neg;
}

function columnsFor(width: number): Column[] {
  const cols: Column[] = [
    // Target holds "min 2.0x" (eight characters) — the widest label the
    // targets file can produce, not the shortest one on screen today.
    { label: "Metric", width: 176, align: "left", size: 18 },
    { label: "Yest", width: 90, mono: true, size: 18 },
    { label: "7-day avg", width: 88, mono: true, size: 18 },
    { label: "Last mo", width: 88, mono: true, size: 18 },
    { label: "Target", width: 94, mono: true, size: 18 },
  ];
  cols[0].width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

export function inventoryHealthRead(m: InventoryModel): string {
  const off = m.metrics.filter((x) => x.tone !== "neutral" && toneFor(x) === C.neg);
  const standing = off.length
    ? `${off.length} metric${off.length > 1 ? "s are" : " is"} off target: ${off.map((x) => x.metric).join(", ")}.`
    : "Every metric with a target is inside it.";
  return (
    `Stock-out rate ${m.hero.rate.toFixed(1)}% (${m.hero.pairs} of ${m.hero.ranged.toLocaleString("en-IN")} ranged pairs), ` +
    `${pp(m.hero.deltaPp)} on yesterday. ${standing}`
  );
}

export function renderInventoryHealth(m: InventoryModel): Buffer {
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  const rows: TableRow[] = m.metrics.map((x) => ({
    cells: [
      { text: x.metric, color: C.ink, sub: x.sub },
      { text: fmtValue(x.yest, x.fmt), color: toneFor(x), weight: 600 },
      { text: fmtValue(x.avg7, x.fmt), color: C.mut },
      { text: fmtValue(x.lastMo, x.fmt), color: C.mut },
      { text: x.targetLabel, color: C.mut2 },
    ],
  }));

  const peak = Math.max(...m.band.map((b) => b.value), 0);
  const bandDigits = peak < 1 ? 2 : 1;

  const bands: Band[] = [
    {
      label: "Stock-out rate",
      note: `7-day avg ${m.band7Avg.toFixed(bandDigits)}%`,
      // Enough precision that differing bar heights are explicable. At one
      // decimal every bar read "0.2%" while the bars were visibly different
      // heights, which makes the chart look broken rather than precise.
      // Bar fractions computed here, not carried in the model — see the note
      // in live-network-now.ts.
      bars: m.band.map((b) => ({
        p: peak ? b.value / peak : 0,
        state: b.state,
        label: `${b.value.toFixed(bandDigits)}%`,
      })),
      from: m.window7[0],
      to: m.window7[1],
      height: 40,
    },
  ];

  // One line. Everything else on the old legend was either obvious from the
  // table or the same sentence every day.
  const legend: LegendEntry[] = [
    {
      term: "Colour",
      definition: "against target only; value and thin-cover have none yet.",
    },
  ];

  // Silent when nothing is off target: a strip that says "all fine" every
  // morning is a strip nobody reads on the morning it doesn't.
  const off = m.metrics.filter((x) => x.tone !== "neutral" && toneFor(x) === C.neg);
  const alert = off.length
    ? `${off.map((x) => x.metric).join(", ")} off target — see card 2`
    : null;

  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;

  // No hero. The stock-out rate is row two of the table directly below, with
  // its own target beside it — a headline repeating a number six lines down is
  // just the card saying the same thing twice.
  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(rows, HEAD_H_1LINE);

  const bandsCaption = m.bandCaption ?? "Stock-out rate · recent trend";
  const panelBTop = panelATop + panelAH + GAP;
  const captionH = sectionLabelHeight(probe.ctx, bandsCaption, inner);
  const panelBH = PANEL_PAD * 2 + captionH + bandHeight(bands[0]);

  const panelCTop = panelBTop + panelBH + GAP;
  const legendTop = panelCTop + PANEL_PAD;
  const legendBottom = drawLegend(probe.ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  const panelCH = legendBottom - panelCTop + PANEL_PAD;

  const alertTop = panelCTop + panelCH + GAP;
  const cardH = Math.round(
    (alert ? alertTop + alertHeight(probe.ctx, alert) : panelCTop + panelCH) + 12 + FOOTER_H,
  );

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;

  drawHeader(
    ctx,
    "Working-capital health",
    `${shortDate(m.latest)} · 1 of 2 · stock-out ${m.hero.rate.toFixed(1)}%` +
      (m.hero.ranged > 0 ? ` of ${m.hero.ranged.toLocaleString("en-IN")} pairs` : ""),
    C.acc,
  );

  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows, HEAD_H_1LINE);

  drawPanel(ctx, PAD, panelBTop, band, panelBH);
  drawSectionLabel(ctx, PAD + PANEL_PAD, panelBTop + PANEL_PAD, bandsCaption, inner);
  drawBand(ctx, PAD + PANEL_PAD, panelBTop + PANEL_PAD + captionH, bands[0], inner);

  drawPanel(ctx, PAD, panelCTop, band, panelCH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);

  if (alert) drawAlert(ctx, PAD, alertTop, alert, "rgba(154,98,18,0.1)", C.warn);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
