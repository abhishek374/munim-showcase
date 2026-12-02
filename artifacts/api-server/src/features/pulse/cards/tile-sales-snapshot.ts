/**
 * Sales snapshot — the board tile itself, delivered as a pulse card.
 *
 * Every other card in the registry is a DESIGNED card that happens to draw on a
 * tile's data. This one is the tile: same windows, same channels, same columns,
 * because the request was "I clicked this table and I want this table".
 *
 * The model is the aggregated grid — windows x channels — computed by
 * @workspace/board-grammar, the same functions the board calls in the browser.
 * That sharing is the whole point: the digest mounts SalesSnapshotTile and this
 * draws a PNG, and neither aggregates on its own, so the two cannot disagree.
 *
 * On width: nine data columns at 600 logical px is tight, and the guidelines
 * recommend narrowing for WhatsApp. That is a RECOMMENDATION, not a rule — the
 * ruling is that a reader can zoom, and a faithful copy beats a tidier one that
 * dropped a column they wanted. The layout control offers the narrowed variant;
 * it does not impose it.
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import { isFlagSetIn, salesVocabulary, type SnapshotModel } from "@workspace/board-grammar";
import { getCapabilities } from "../../../lib/capabilities.js";
import { brandChannelModel } from "../../../lib/brand-profile.js";
import {
  C,
  CARD_W,
  PAD,
  T,
  createCard,
  deltaTone,
  font,
  inr,
  pct,
  toPng,
  FONT_MONO,
} from "../card-canvas.js";
import {
  FOOTER_H,
  drawFooter,
  drawHeader,
  drawTable,
  tableHeight,
  HEAD_H_1LINE,
  type Column,
  type TableRow,
} from "../card-blocks.js";
import { cardBrand } from "../brand.js";

export const SOURCE_TILE_KEY = "network-pulse:snapshot";

// The model is the shared grid — see @workspace/board-grammar. Re-exported
// under the card's own name so the registry reads naturally.
export type { SnapshotWindow, SnapshotSection } from "@workspace/board-grammar";
export type TileSalesSnapshotModel = SnapshotModel;

/** What the reader had on screen when they made the pulse. */
export interface SnapshotPresentation {
  /** Section labels they had collapsed. */
  collapsed?: string[];
}

const money = (v: number | null | undefined): string => (v == null ? "-" : inr(v));
const count = (v: number | null | undefined): string =>
  v == null ? "-" : Math.round(v).toLocaleString("en-IN");
const avgBill = (v: number | null | undefined): string =>
  v == null ? "-" : `Rs ${Math.round(v).toLocaleString("en-IN")}`;

function channelTriple(a: SnapshotModel["sections"][number]["windows"][number]["network"]): Array<{ text: string }> {
  return [{ text: money(a?.sales) }, { text: count(a?.bills) }, { text: avgBill(a?.avgBill) }];
}

/**
 * Rows for the table, honouring what the reader collapsed.
 *
 * A collapsed section keeps its first window — the tile does exactly that, so
 * the card reads as the tile did rather than as a bare heading.
 */
export function snapshotRows(
  model: TileSalesSnapshotModel,
  presentation?: SnapshotPresentation,
  retail: boolean = showRetail(),
  web: boolean = showWeb(),
): TableRow[] {
  const collapsed = new Set(presentation?.collapsed ?? []);
  const rows: TableRow[] = [];

  for (const section of model.sections) {
    const windows = collapsed.has(section.label) ? section.windows.slice(0, 1) : section.windows;
    if (windows.length === 0) continue;

    rows.push({ section: section.label, cells: [] });
    for (const w of windows) {
      rows.push({
        cells: [
          { text: w.label, sub: w.note || undefined },
          {
            text: money(w.network?.sales),
            // Cell's sub-line is always muted, so the tone rides on the value.
            color: deltaTone(w.network?.vsExpectedPct ?? null),
            sub:
              w.network?.vsExpectedPct == null
                ? undefined
                : `${pct(w.network.vsExpectedPct)} vs expected`,
          },
          { text: count(w.network?.bills) },
          { text: avgBill(w.network?.avgBill) },
          ...(retail ? channelTriple(w.retail) : []),
          ...(web ? channelTriple(w.web) : []),
        ],
      });
    }
  }
  return rows;
}

const LABEL_W = 148;
const CHANNEL_BAND_H = 18;

/**
 * Whether the Retail stores group is drawn: always in legacy mode; not for a
 * brand whose capabilities say it has no physical stores (brand contract §1 —
 * hidden, never a column of dashes). The board tile makes the same choice.
 */
function showRetail(): boolean {
  return isFlagSetIn(getCapabilities(), "has_physical_stores");
}

/**
 * Whether the Website group is drawn: always in legacy mode; not for a
 * one-channel brand, whose Website columns would repeat the total's — the
 * board tile drops them the same way (channel model, `breakdown`).
 */
function showWeb(): boolean {
  return brandChannelModel()?.breakdown ?? true;
}

/** The layout the card draws: which channel groups, and in whose words. */
export interface SnapshotLayout {
  retail: boolean;
  web: boolean;
}

function currentLayout(): SnapshotLayout {
  return { retail: showRetail(), web: showWeb() };
}

/**
 * The band labels. The words follow the tile: Network for the chain (legacy,
 * the demo); "All channels" for a brand with no physical stores.
 */
export function channelGroups(l: SnapshotLayout): string[] {
  const v = salesVocabulary(!l.retail);
  return [v.total, ...(l.retail ? ["Retail stores"] : []), ...(l.web ? ["Website"] : [])];
}

function dataWidth(l: SnapshotLayout): number {
  return (CARD_W - PAD * 2 - LABEL_W) / (channelGroups(l).length * 3);
}

/** Column labels: Sales / Bills / Avg bill for the chain, Sales / Orders / AOV for an online brand. */
export function dataColumns(l: SnapshotLayout): Column[] {
  const width = dataWidth(l);
  const v = salesVocabulary(!l.retail);
  const cols: Column[] = [{ label: "Window", width: LABEL_W, align: "left" }];
  for (let group = 0; group < channelGroups(l).length; group += 1) {
    for (const label of ["Sales", v.orders, v.avgOrder]) {
      cols.push({ label, width, align: "right", mono: true, size: T.tableHead });
    }
  }
  return cols;
}

/** The channel band above the column labels — Network | Retail stores | Website. */
function drawChannelBand(ctx: SKRSContext2D, y: number, l: SnapshotLayout): number {
  const groups = channelGroups(l);
  const width = dataWidth(l);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "center";
  ctx.font = font(600, T.tableHead, FONT_MONO);
  ctx.fillStyle = C.mut;
  groups.forEach((label, i) => {
    const centre = PAD + LABEL_W + width * 3 * i + width * 1.5;
    ctx.fillText(label, centre, y + 12);
  });
  ctx.textAlign = "left";
  return y + CHANNEL_BAND_H;
}

export function renderTileSalesSnapshot(
  model: TileSalesSnapshotModel,
  presentation?: SnapshotPresentation,
): Buffer {
  const layout = currentLayout();
  const rows = snapshotRows(model, presentation, layout.retail, layout.web);
  const headerH = 64;
  const height =
    headerH + CHANNEL_BAND_H + tableHeight(rows, HEAD_H_1LINE) + FOOTER_H + PAD;

  const card = createCard(height);
  const { ctx } = card;

  drawHeader(ctx, "Sales snapshot", model.latest);
  const bandBottom = drawChannelBand(ctx, headerH, layout);
  drawTable(ctx, PAD, bandBottom, dataColumns(layout), rows, HEAD_H_1LINE);
  drawFooter(ctx, height, `Sent by ${cardBrand()} · ${model.latest}`);

  return toPng(card);
}
