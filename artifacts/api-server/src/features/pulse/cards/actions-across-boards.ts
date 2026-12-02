/**
 * "Actions across boards" — the pulse card (HANDOFF-actions-across-boards.md
 * §21.1 (c) / §21.4, founder asks of 5-Sep-2026: push the actions to board
 * owners on WhatsApp, daily — but never the same thing again and again).
 *
 * WhatsApp-TEXT-first, like the two Web Flow cards: the message is the list
 * itself, band by band, the board it came from, the rupees it is ranked by and
 * its next step — reformatted for a phone, never trimmed (a phone fit reformats,
 * it does not drop rows). The PNG is the same list drawn as one sectioned table.
 *
 * Two copies of the pulse, one renderer, one model:
 *   mode "delta" (the daily one)  — only rows that are NEW since the last send,
 *                                    CHANGED (band or rupee bucket moved), or
 *                                    RECOVERED (sent before, gone now), plus one
 *                                    line counting what is still open unchanged.
 *                                    Nothing to say → the send gate skips the day.
 *   mode "all"   (Monday's roll-up) — everything open, the same list the pane
 *                                    shows, "new" rows marked.
 * What "since the last send" means is stored on the ledger row itself
 * (action_insight.last_sent_signature / last_sent_at, written by the send gate
 * after a confirmed send), so a restart never repeats yesterday's message.
 *
 * Every row is one the boards already state: the adapter runs the SAME
 * translate functions the api-server's flagging scans run over the SAME v3
 * endpoints (adapters/actions.ts), then joins the insight ledger — the board's
 * rows get their lifecycle and sent state, and the ledger's own rows (the
 * holistic scan's patterns, the look-back scan's window rows, an investigated
 * item's driver-derived action) ride along. Nothing is recomputed (§6).
 *
 * "Board subscribers": a pulse's recipients ARE the subscribers. Scope a copy
 * of this pulse to one board with presentation.boards = ["inventory-aging"]
 * and give it that board's owners as recipients.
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
import type { ActionSeverity } from "../../actions/types.js";
import { cardBrand } from "../brand.js";
import {
  ACTIONS_BAND_LABEL,
  boardsInScope,
  rankRows,
  rowsToSend,
  scopedRows,
  shortDate,
  type ActionsAcrossBoardsModel,
  type ActionsPresentation,
  type ActionsRow,
  type Delivery,
} from "@workspace/pulse-web-flow-text";

// The model, the scope and mode rules and the WhatsApp text live in
// @workspace/pulse-web-flow-text (28-Sep-2026), so the Pulse Digest draws the
// text this file sends rather than a copy of it. Re-exported for the
// importers that read them from here (pulse-registry.ts, send-gates.ts,
// adapters/actions.ts). What stays is what only the server can do: the merge
// the adapter runs while BUILDING the model, and the PNG.
export {
  actionsAcrossBoardsRead,
  actionsAcrossBoardsText,
  rankRows,
  rowsToSend,
  scopedRows,
  shortDate,
  type ActionsAcrossBoardsModel,
  type ActionsPresentation,
  type ActionsRow,
  type Delivery,
} from "@workspace/pulse-web-flow-text";

export const SOURCE_TILE_KEY = "network-pulse:needs-you";

/**
 * One entity, one row (§18.3, the pane's rule): when a board's own item, a
 * look-back row and a holistic pattern are about the same store, SKU or
 * category, the first in rank stays and the holistic read's sentence and
 * next step join it. Delivery follows the kept row; a merge that hides a
 * "new" row under an "unchanged" one still reads as new, so it is sent.
 */
export function mergeByEntity(rows: ActionsRow[]): ActionsRow[] {
  const kept = new Map<string, ActionsRow>();
  const out: ActionsRow[] = [];
  for (const r of rankRows(rows)) {
    if (!r.entity || r.delivery === "recovered") {
      out.push(r);
      continue;
    }
    const lead = kept.get(r.entity);
    if (!lead) {
      kept.set(r.entity, r);
      out.push(r);
      continue;
    }
    const merged: ActionsRow = {
      ...lead,
      action: r.source === "holistic-scan" && r.action ? r.action : lead.action,
      delivery: lead.delivery === "unchanged" && (r.delivery === "new" || r.delivery === "changed") ? r.delivery : lead.delivery,
    };
    kept.set(r.entity, merged);
    out[out.indexOf(lead)] = merged;
  }
  return out;
}

function columnsFor(width: number): Column[] {
  // "Inventory & Cash" and "₹7.24Cr" are the widest things the two right
  // columns hold; the item column takes whatever is left and truncates — the
  // WhatsApp text carries every title in full.
  const cols: Column[] = [
    { label: "Item", width: 300, align: "left", size: 16 },
    { label: "Board", width: 142, align: "left", size: 15 },
    { label: "₹", width: 98, mono: true, size: 16 },
  ];
  cols[0]!.width += width - cols.reduce((a, c) => a + c.width, 0);
  return cols;
}

const BAND_COLOR: Record<ActionSeverity, string> = { act_today: C.neg, needs_look: C.warn, worth_knowing: C.pos };

export function renderActionsAcrossBoards(m: ActionsAcrossBoardsModel, p?: ActionsPresentation): Buffer {
  const mode = p?.mode ?? "delta";
  const rows = rowsToSend(m, p);
  const open = scopedRows(m, p);
  const band = CARD_W - PAD * 2;
  const inner = band - PANEL_PAD * 2;
  const columns = columnsFor(inner);

  const tableRows: TableRow[] = [];
  const cell = (r: ActionsRow, prefix = ""): TableRow => ({
    cells: [
      { text: `${prefix}${r.title}`, color: C.ink, sub: r.action ?? undefined },
      { text: r.boardTitle, color: C.mut },
      { text: r.impactInr > 0 ? inr(r.impactInr) : "—", color: BAND_COLOR[r.severity] },
    ],
  });
  if (mode === "delta") {
    const groups: [Delivery, string][] = [
      ["new", "New"],
      ["changed", "Changed · moved band or size"],
      ["recovered", "Recovered · no longer flagged"],
    ];
    for (const [d, label] of groups) {
      const inGroup = rows.filter((r) => r.delivery === d);
      if (!inGroup.length) continue;
      tableRows.push({ section: `${label} · ${inGroup.length}`, cells: [] });
      for (const r of inGroup) tableRows.push(cell(r));
    }
    if (!tableRows.length) tableRows.push({ cells: [{ text: "Nothing new since the last send.", color: C.mut }] });
  } else if (!open.length) {
    tableRows.push({ cells: [{ text: "Nothing is outside its normal range today.", color: C.mut }] });
  } else {
    for (const sev of ["act_today", "needs_look", "worth_knowing"] as const) {
      const inBand = open.filter((r) => r.severity === sev);
      if (!inBand.length) continue;
      tableRows.push({ section: `${ACTIONS_BAND_LABEL[sev]} · ${inBand.length}`, cells: [] });
      for (const r of inBand) tableRows.push(cell(r, r.delivery === "new" ? "(new) " : ""));
    }
  }

  const unchanged = open.filter((r) => r.delivery === "unchanged").length;
  const legend: LegendEntry[] = [
    { term: "₹", definition: "the gap or the value at stake the board itself states — a rank, not a forecast of what is lost." },
    mode === "delta"
      ? { term: "Since last sent", definition: `new, changed or recovered rows only; ${unchanged} still open unchanged — the weekly roll-up carries them.` }
      : { term: "Order", definition: "band first, rupees within the band — the same rule as the in-app pane." },
  ];

  const probe = createCard(10);
  const headerH = 70;
  const GAP = 8;
  const panelATop = headerH + 12;
  const panelAH = PANEL_PAD * 2 + tableHeight(tableRows);
  const panelBTop = panelATop + panelAH + GAP;
  const legendTop = panelBTop + PANEL_PAD;
  const legendBottom = drawLegend(probe.ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  const panelBH = legendBottom - panelBTop + PANEL_PAD;
  const cardH = Math.round(panelBTop + panelBH + 12 + FOOTER_H);

  const card = createCard(cardH);
  const ctx: SKRSContext2D = card.ctx;
  const boardsShown = boardsInScope(m, p).length;
  const title = mode === "delta" ? "Actions across boards · what moved" : "Actions across boards";
  const count = mode === "delta" ? `${rows.length} to read` : `${open.length} item${open.length === 1 ? "" : "s"}`;
  drawHeader(ctx, title, `${shortDate(m.latest)} · ${boardsShown} board${boardsShown === 1 ? "" : "s"} · ${count}`);
  drawPanel(ctx, PAD, panelATop, band, panelAH);
  drawTable(ctx, PAD + PANEL_PAD, panelATop + PANEL_PAD, columns, tableRows);
  drawPanel(ctx, PAD, panelBTop, band, panelBH, C.panel);
  drawLegend(ctx, PAD + PANEL_PAD, legendTop, inner, legend);
  drawFooter(ctx, cardH, `Sent by ${cardBrand()} · ${shortDate(m.latest)}`);
  return toPng(card);
}
