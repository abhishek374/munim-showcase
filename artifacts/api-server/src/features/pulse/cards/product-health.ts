/**
 * Product & Drops — card 1 of 6, "Catalogue health".
 *
 * The spec's `ph` card: accent-red bar, then `chanCols` (Overall / Retail /
 * Web) with one row per metric. Breadth rather than volume — the top two rows
 * are the same network total the Morning Brief reports, and everything under
 * them asks whether the catalogue is selling wide or narrow.
 *
 * Thresholds come from the spec's own legend and are applied through
 * `vsTarget` / `vsBand` rather than by hand, so the paint and the legend cannot
 * drift apart: % sold ≥95, SKUs to 80% ≥60, new-SKU inside 8–15%.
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
import { shortDate, vsBand, vsTarget, type HealthChannel, type ProductModel } from "./product-shared.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "product-catalogue:catalogue-health";

/**
 * Only the tolerance is a constant. Every threshold comes from the model, which
 * reads product/catalog's own `targets` — the same numbers ProductTiles.tsx
 * applies on the board. The design note's "95%" is not what the board uses.
 */
const TOL = 5;
const FALLBACK = { pctSoldMin: 30, skusTo80Min: 60, newSkuLo: 8, newSkuHi: 15, isWeekend: false };

function columnsFor(channels: HealthChannel[], width: number): Column[] {
  const first = 196;
  const rest = (width - first) / Math.max(channels.length, 1);
  return [
    { label: "", width: first, align: "left" },
    ...channels.map((c) => ({ label: c.label, width: rest, mono: true })),
  ];
}

export function productHealthRead(m: ProductModel): string {
  const o = m.health.find((c) => c.label === "Overall");
  if (!o) return "No catalogue sales yesterday.";
  return (
    `${inr(o.sales)} of catalogue sold yesterday, ${pct(o.vsForecast)} against forecast. ` +
    `${o.pctCatalogueSold?.toFixed(0)}% of live SKUs sold, and ${o.skusTo80} of them carry 80% of the day. ` +
    // Only say nothing launched when that is what the share shows.
    ((o.newSkuYestPct ?? 0) > 0
      ? `SKUs under 30 days old made ${o.newSkuYestPct?.toFixed(0)}% of sales.`
      : `Nothing has launched inside 30 days, so new-SKU contribution is ${o.newSkuYestPct?.toFixed(0)}%.`)
  );
}

export function renderProductHealth(m: ProductModel): Buffer {
  const o = m.health.find((c) => c.label === "Overall");
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(m.health, inner);

  const row = (
    label: string,
    pick: (c: HealthChannel) => string,
    tone?: (c: HealthChannel) => string,
    sub?: string,
  ): TableRow => ({
    cells: [
      { text: label, color: C.ink, sub },
      ...m.health.map((c) => ({
        text: pick(c),
        color: tone ? tone(c) : C.ink,
        weight: tone ? 400 : 600,
      })),
    ],
  });

  const one = (v: number | null, digits = 0) => (v == null ? "—" : `${v.toFixed(digits)}%`);

  // Null = a brand with no catalogue targets of its own: the figures stand
  // without a verdict colour (never the design partner's chain targets).
  const t = m.healthTargets === null ? null : (m.healthTargets ?? FALLBACK);

  // No "vs forecast" and no "vs last month/day". Both were already on the
  // Morning Brief, which goes out at the same hour — this card's job is
  // BREADTH: is the catalogue selling wide or narrow. Sales stays only as the
  // denominator the breadth rows are shares of.
  const rows: TableRow[] = [
    row("Sales", (c) => inr(c.sales)),
    row(
      "% catalogue sold",
      (c) => one(c.pctCatalogueSold),
      t ? (c) => vsTarget(c.pctCatalogueSold, t.pctSoldMin, TOL, C.pos, C.warn, C.neg) : undefined,
    ),
    row(
      "SKUs to 80%",
      (c) => String(c.skusTo80),
      t ? (c) => vsTarget(c.skusTo80, t.skusTo80Min, TOL, C.pos, C.warn, C.neg) : undefined,
    ),
    row(
      "New-SKU · yest",
      (c) => one(c.newSkuYestPct),
      t ? (c) => vsBand(c.newSkuYestPct, t.newSkuLo, t.newSkuHi, C.pos, C.warn, C.neg) : undefined,
    ),
    row(
      "New-SKU · 7 days",
      (c) => one(c.newSku7dPct),
      t ? (c) => vsBand(c.newSku7dPct, t.newSkuLo, t.newSkuHi, C.pos, C.warn, C.neg) : undefined,
    ),
  ];

  // Named after the rows they judge, so a reader can map legend to table
  // without decoding "to-80% min 60".
  const legend: LegendEntry[] = [
    ...(m.healthNote
      ? [{ term: "Overall", definition: `${m.healthNote.replace(/^Overall\s*=\s*/, "")}.` }]
      : []),
    ...(t
      ? [{
          term: "Green meets target",
          definition: `${t.pctSoldMin}% of ranged SKUs sold on a ${t.isWeekend ? "weekend" : "weekday"}, ${t.skusTo80Min}+ SKUs carrying 80% of the day, new SKUs ${t.newSkuLo}–${t.newSkuHi}% of sales.`,
        }]
      : [{ term: "No targets", definition: "No catalogue targets are set for this business, so no figure is coloured as a verdict." }]),
  ];

  // The alert is derived, never authored: it names whichever breadth measure is
  // actually failing on the day rather than restating the design's example.
  // One-channel brand: Overall IS the web channel (channel model).
  const web = m.health.find((c) => c.label === "Web") ?? (m.healthNote ? o : undefined);
  const faults: string[] = [];
  if (t && web && (web.pctCatalogueSold ?? 100) < t.pctSoldMin) {
    faults.push(`web breadth is thin (${web.pctCatalogueSold?.toFixed(0)}% sold, ${web.skusTo80} SKUs to 80%)`);
  }
  if (t && (o?.newSkuYestPct ?? 0) < t.newSkuLo) {
    faults.push("nothing has launched inside 30 days");
  }
  const alert = !t
    ? "No targets to judge breadth against — see cards 3 to 6 for what moved"
    : faults.length
      ? `${faults.join(" — and ")} — see cards 3 to 6`
      : "Breadth and newness both inside target — see cards 3 to 6";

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
    "Catalogue health",
    `${shortDate(m.latest)} · 1 of 6 · ${inr(o?.sales ?? 0)} yesterday`,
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
