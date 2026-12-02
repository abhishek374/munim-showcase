/**
 * Live · Network now (card 1 of 2 in the Sales · Live run).
 *
 * Structure is the pulse spec's `ln` card: accent-red title bar, a hero with a
 * vs-forecast pill, a channel tile pair, an hourly band per channel, a
 * projection rail per channel, the definitions block, and the hand-off strip
 * that points at card 2.
 *
 * Every figure comes from v3 and nothing else:
 *   sold        `agg_trading_hour` at grain=store, hours up to the cutoff
 *   vs fcst     sold against `forecast_store_day` shaped by the intraday curve
 *   EOD proj    sold / the share the curve says should have landed by now
 *   gap         that projection against the day's target from `targets.csv`
 *
 * Note that "vs fcst" is measured against the FORECAST and "gap to target"
 * against the TARGET. They are different numbers on purpose: the forecast is
 * what the business expects, the target is what it committed to.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, lakh, pct, signTone, toPng } from "../card-canvas.js";
import {
  FOOTER_H,
  bandHeight,
  drawAlert,
  drawBand,
  drawFooter,
  drawHeader,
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

/**
 * The per-hour bar labels' unit: lakh for the eleven-store network, thousands
 * when the busiest hour is under a lakh — "0.1"/"0.0" in lakh said nothing for
 * a business doing ₹7k an hour.
 */
function hourUnit(channels: Channel[]): { label: string; fmt: (v: number) => string } {
  const peak = Math.max(0, ...channels.flatMap((c) => c.bars.map((b) => b.value)));
  return peak >= 1_00_000
    ? { label: "₹L per hour", fmt: (v) => lakh(v) }
    : { label: "₹k per hour", fmt: (v) => (v / 1_000).toFixed(1) };
}

/** Provenance: "Sales so far today" on Sales Live Tracking (`sales-hourly`). */
export const SOURCE_TILE_KEY = "sales-hourly:now-band";

export interface ChannelBar {
  hour: number;
  value: number;
  state: BarState;
}

export interface Channel {
  /** "Overall" | "Retail" | "Website". */
  label: string;
  sold: number;
  vsFcst: number | null;
  eodProj: number;
  dayTarget: number;
  gapToTarget: number;
  bars: ChannelBar[];
}

export interface LiveNetworkModel {
  /** The data's latest day — never the clock. */
  latest: string;
  cutoffHour: number;
  fromHour: number;
  /** Overall first, then each channel. */
  channels: Channel[];
  /**
   * Whether card 2 (every store) exists to hand off to. False for a brand with
   * no physical stores; absent (older models) reads as true.
   */
  storesCard?: boolean;
  /** One-channel brand: "Overall = Online store (Shopify), the only channel
   *  connected" (channel model). Null / absent otherwise. */
  overallNote?: string | null;
}

function clock(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

function find(m: LiveNetworkModel, label: string): Channel | undefined {
  return m.channels.find((c) => c.label === label);
}

/** The one-sentence read that goes out as WhatsApp message text. */
export function liveNetworkRead(m: LiveNetworkModel): string {
  const overall = find(m, "Overall");
  if (!overall) return "No trading data for today yet.";
  const flagged = overall.bars.filter((b) => b.state !== "ok");
  const hours =
    flagged.length === 0
      ? "Every hour so far is inside its usual range."
      : `${flagged.length} hour${flagged.length > 1 ? "s" : ""} outside the usual range (${flagged
          .map((b) => clock(b.hour))
          .join(", ")}).`;
  return (
    `${inr(overall.sold)} sold by ${clock(m.cutoffHour)}, ${pct(overall.vsFcst)} against forecast. ` +
    `Projecting ${inr(overall.eodProj)} by close, ${pct(
      (overall.gapToTarget / overall.dayTarget) * 100,
    )} on the day's target. ${hours}`
  );
}

/**
 * Metrics down, channels across.
 *
 * The transposed shape is what makes the card fit: a row per channel needed a
 * separate hero and tile pair to carry "sold so far", where a row per METRIC
 * puts sold, vs-forecast, projection and gap in four lines that share one set
 * of columns. Nothing is repeated, and the channels stay comparable because
 * they sit side by side rather than one under the other.
 */
function columnsFor(channels: Channel[], width: number): Column[] {
  const first = 164;
  const rest = (width - first) / Math.max(channels.length, 1);
  return [
    { label: "", width: first, align: "left" },
    ...channels.map((c) => ({ label: c.label, width: rest, mono: true })),
  ];
}

/** The tallest hour in a channel — the scale its band is drawn against. */
function peakOf(c: Channel): number {
  return Math.max(...c.bars.map((b) => b.value), 0);
}

/**
 * Sections a card copy may hide via cardSpec.presentation.hideSections:
 *   "hourly" — the hourly-bands panel, "notes" — the definitions panel,
 *   "alert" — the hand-off strip. The numbers panel is the card and never
 * hides. Additive: with no flag the card draws exactly as before.
 */
export const LIVE_NETWORK_SECTIONS = [
  { id: "hourly", label: "Hourly bars" },
  { id: "notes", label: "Definitions" },
  { id: "alert", label: "Hand-off strip" },
] as const;

export interface LiveNetworkPresentation {
  hideSections?: string[];
}

export function renderLiveNetworkNow(m: LiveNetworkModel, p?: LiveNetworkPresentation): Buffer {
  const hidden = new Set(Array.isArray(p?.hideSections) ? p.hideSections : []);
  const overall = find(m, "Overall");
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(m.channels, inner);

  const rows: TableRow[] = [
    { section: `Sales so far · to ${clock(m.cutoffHour)}`, cells: [] },
    {
      cells: [
        { text: "Sold", color: C.ink },
        ...m.channels.map((c) => ({ text: inr(c.sold), weight: 600 })),
      ],
    },
    {
      cells: [
        { text: "% of forecast", color: C.mut },
        ...m.channels.map((c) => ({ text: pct(c.vsFcst), color: signTone(c.vsFcst) })),
      ],
    },
    { section: "End-of-day projection vs daily target", cells: [] },
    {
      cells: [
        { text: "Projection", color: C.ink },
        ...m.channels.map((c) => ({ text: inr(c.eodProj), weight: 600 })),
      ],
    },
    {
      cells: [
        { text: "Gap to target", color: C.mut },
        ...m.channels.map((c) => ({
          text: `${c.gapToTarget >= 0 ? "+" : ""}${inr(c.gapToTarget)}`,
          color: signTone(c.gapToTarget),
        })),
      ],
    },
  ];

  // Every bar is labelled, in lakh to one decimal with no symbol: the band's
  // own note carries the unit once, and "6.9" clears its neighbours where
  // "₹6.9L" would not at seven bars to a row.
  const unit = hourUnit(m.channels);
  const bands: Band[] = m.channels.map((c, i) => ({
    label: c.label,
    note: `${inr(c.sold)} today · ${unit.label}`,
    // The 0..1 fraction is computed HERE, not carried in the model: it is bar
    // geometry, and a React rendition of this card would have no use for it.
    // The model carries values; each rendition scales them its own way.
    bars: c.bars.map((b) => ({
      p: peakOf(c) ? b.value / peakOf(c) : 0,
      state: b.state,
      label: unit.fmt(b.value),
    })),
    from: clock(m.fromHour),
    to: clock(m.cutoffHour),
    height: i === 0 ? 36 : 28,
  }));

  const legend: LegendEntry[] = [
    ...(m.overallNote
      ? [{ term: "Overall", definition: `${m.overallNote.replace(/^Overall\s*=\s*/, "")}.` }]
      : []),
    {
      term: "Daily target",
      definition: "keeps the month in shot; does not rise when yesterday missed.",
    },
    {
      term: "Gap to target",
      definition: "projection against target — a forecast, not a booked shortfall.",
      accent: "not a booked shortfall",
    },
  ];

  const storesCard = m.storesCard !== false;
  const behind = m.channels.filter((c) => c.label !== "Overall" && c.gapToTarget < 0).length;
  const alert = storesCard
    ? behind > 0
      ? `${behind} channel${behind > 1 ? "s" : ""} projected below target — see card 2`
      : "Every channel is projected above its daily target — see card 2 for stores"
    : // One channel and no card 2: the strip states the day's own verdict.
      overall && overall.gapToTarget < 0
      ? `Projected ${inr(-overall.gapToTarget)} below the daily target`
      : "Projected at or above the daily target";

  // ── Measure, then draw ───────────────────────────────────────────────────
  // Three panels: the numbers, the shape of the day, and the notes. Each is a
  // bounded object, so the card reads as three things rather than one column.
  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;

  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(rows, HEAD_H_1LINE);

  const bandsCaption = `Hourly sales · last ${bands[0]?.bars.length ?? 0} hours · caret = outside usual range`;
  const captionH = sectionLabelHeight(probe.ctx, bandsCaption, inner);
  let bandsH = captionH;
  bands.forEach((b, i) => {
    bandsH += bandHeight(b) + (i < bands.length - 1 ? 6 : 0);
  });
  // Hidden panels take zero height AND zero gap — the layout below is a
  // running sum of tops, so a skipped panel simply never advances the cursor.
  const panelBTop = panelATop + panelAH + (hidden.has("hourly") ? 0 : GAP);
  const panelBH = hidden.has("hourly") ? 0 : PANEL_PAD * 2 + bandsH;

  const panelCTop = panelBTop + panelBH + (hidden.has("notes") ? 0 : GAP);
  const legendTop = panelCTop + PANEL_PAD;
  const legendBottom = drawLegend(probe.ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  const panelCH = hidden.has("notes") ? 0 : legendBottom - panelCTop + PANEL_PAD;

  const alertTop = panelCTop + panelCH + (hidden.has("alert") ? 0 : GAP);
  const alertH = hidden.has("alert") ? 0 : alertHeight(probe.ctx, alert);
  const cardH = Math.round(alertTop + alertH + 12 + FOOTER_H);

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;

  drawHeader(
    ctx,
    // "Network" is the chain's word; a brand with no physical stores reads "Sales".
    storesCard ? "Live · Network now" : "Live · Sales now",
    `by ${clock(m.cutoffHour)}${storesCard ? " · 1 of 2" : ""} · ${inr(overall?.sold ?? 0)} sold`,
    C.acc,
  );

  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows, HEAD_H_1LINE);

  if (!hidden.has("hourly")) {
    drawPanel(ctx, PAD, panelBTop, band, panelBH);
    drawSectionLabel(ctx, PAD + PANEL_PAD, panelBTop + PANEL_PAD, bandsCaption, inner);
    let y = panelBTop + PANEL_PAD + captionH;
    for (const b of bands) y = drawBand(ctx, PAD + PANEL_PAD, y, b, inner) + 6;
  }

  if (!hidden.has("notes")) {
    drawPanel(ctx, PAD, panelCTop, band, panelCH, C.panel);
    drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  }

  if (!hidden.has("alert")) {
    drawAlert(ctx, PAD, alertTop, alert, "rgba(154,98,18,0.1)", C.warn);
  }
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${clock(m.cutoffHour)}`);

  return toPng(card);
}
