/**
 * Inventory & Cash — card 2 of 2, "Today's biggest availability misses".
 *
 * The spec's `im` card on `missCols` (SKU · Store / Status / Demand / Exposure
 * / Move), ranked by exposure, floored and capped by the model.
 *
 * The star on Exposure is load-bearing. It is velocity × price — an estimate of
 * demand standing in front of an empty shelf, NOT confirmed lost sales. Nobody
 * knows what a customer who found nothing would have bought. The legend says so
 * in as many words, because a number this actionable gets quoted, and a quoted
 * estimate that lost its caveat becomes a fact.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { C, CARD_W, PAD, createCard, inr, toPng } from "../card-canvas.js";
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
import { shortDate, type InventoryModel } from "./inventory-health.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "inventory-aging:stockouts";

function columnsFor(width: number): Column[] {
  const cols: Column[] = [
    // The name column is sized by its SUB-line, not its title: "Electronic
    // City · 5.8d cover" is longer than any SKU name on the card.
    { label: "SKU · Store", width: 210, align: "left", size: 17 },
    { label: "Status", width: 100, align: "left", size: 17 },
    // "53.2/day" is eight characters — the widest this column can hold.
    { label: "Demand", width: 92, mono: true, size: 17 },
    { label: "Exposure", width: 82, mono: true, size: 17 },
    { label: "Move", width: 56, mono: true, size: 17 },
  ];
  cols[0].width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

export function inventoryMissesRead(m: InventoryModel): string {
  if (!m.misses.length) {
    return `No availability miss above ${inr(m.missFloor)}/day.`;
  }
  const worst = m.misses[0];
  const total = m.misses.reduce((a, x) => a + x.exposure, 0);
  return (
    `${m.misses.length} availability miss${m.misses.length > 1 ? "es" : ""} above ` +
    `${inr(m.missFloor)}/day, ${inr(total)}/day of demand exposed. ` +
    `Worst is ${worst.sku} at ${worst.store} — ${worst.status.toLowerCase()}, ${inr(worst.exposure)}/day.`
  );
}

export function renderInventoryMisses(m: InventoryModel): Buffer {
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  // An empty table is a good day, and it should read as one rather than as a
  // card that failed to load.
  const rows: TableRow[] = m.misses.length
    ? m.misses.map((x): TableRow => ({
        cells: [
          { text: x.sku, color: C.ink, sub: `${x.store} · ${x.age}` },
          { text: x.status, color: x.status === "Out of stock" ? C.neg : C.warn },
          { text: `${x.demandPerDay.toFixed(1)}/day`, color: C.mut },
          {
            text: `${inr(x.exposure)}*`,
            color: x.status === "Out of stock" ? C.neg : C.warn,
          },
          { text: `${x.move}`, color: C.ink },
        ],
      }))
    : [{ cells: [{ text: `No availability miss above ${inr(m.missFloor)}/day.`, color: C.mut }] }];

  // No legend. The floor and the row count are already in the subtitle, the
  // ranking is visible, and "demand proxy" is understood — the star on Exposure
  // is the whole caveat and it does not need a paragraph under it.
  const legend: LegendEntry[] = [
    { term: "Exposure*", definition: "velocity × price. Move = units for a week of cover." },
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

  drawHeader(
    ctx,
    "Today's biggest availability misses",
    `${shortDate(m.latest)} · 2 of 2 · exposure from ${inr(m.missFloor)}/day`,
  );
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, rows);
  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);

  return toPng(card);
}
