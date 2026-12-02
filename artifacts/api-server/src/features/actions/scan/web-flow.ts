/**
 * Server-side flagging scan — Web Flow (`web-flow:summary`).
 *
 * The same rows the browser's provider shows, produced by the SAME function
 * (`webFlowActions` in @workspace/board-grammar, bound here to the server's ₹
 * formatter), so the insight ledger's item ids, bands, rupees and titles
 * match the tile byte for byte — a Web Flow item can now hold a ledger row,
 * a review verdict and "Investigate again" like every other board's
 * (HANDOFF-actions-across-boards.md §21, the gap left open on 5-Sep).
 *
 * Targets: none yet. A product item is about one SKU's web funnel, a payment
 * item about the gateways, a mobile item about error sessions — the RCA
 * engine's store-week investigation is the wrong question for all three
 * (§17.1 item 2, §20 item 1), so the rows are lifecycle-only until a
 * web-funnel target exists. Rows still merge across boards by entity: the
 * product item carries its SKU.
 */
import { webFlowActions, WEB_FLOW_BOARD, type WebFlowSummaryItem } from "@workspace/board-grammar";
import { inr } from "../format.js";
import type { ScannedActionItem } from "../types.js";

export const WEB_FLOW = WEB_FLOW_BOARD;

const shared = webFlowActions(inr);

/** Pure: the summary's items as the scan sees them — one row each, the client's exact ids, bands, rupees and titles. */
export function translate(items: readonly WebFlowSummaryItem[] | undefined): ScannedActionItem[] {
  return (items ?? []).map((it): ScannedActionItem => {
    const row = shared.translateWebFlowItem(it);
    return {
      boardSlug: row.boardSlug,
      boardTitle: row.boardTitle,
      sourceTileKey: row.sourceTileKey,
      itemId: row.id,
      severity: row.severity,
      impactRupees: row.impactRupees,
      title: row.title,
      entity: it.kind === "product" ? { kind: "sku", id: it.sku, label: it.sku } : null,
      target: null,
    };
  });
}

/** The full rows (body, action, drivers) — what the actions pulse card prints. */
export function translateRows(items: readonly WebFlowSummaryItem[] | undefined) {
  return shared.translateWebFlowSummary(items);
}

export async function scanWebFlow(): Promise<ScannedActionItem[]> {
  // Loaded here, not at module top — see scan/inventory-aging.ts.
  const { boardEndpointJson } = await import("./snapshot.js");
  const summary = await boardEndpointJson<{ items?: WebFlowSummaryItem[] }>("web-flow/summary", "");
  return translate(summary.items);
}
