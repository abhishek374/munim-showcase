/**
 * Board-action provider — Inventory & Cash (`inventory-aging:summary`).
 *
 * The thinnest of the three: the data service already returns a headline, a
 * line, an action and a rupee impact per item, so this is a translation, not a
 * computation. That is the shape the other two boards are converging on.
 *
 * The board's items carry no driver breakdown, so these expand to a context
 * line and a "why" (`docs/ACTIONS-RENDERING-GUIDELINES.md` §5.1) only — the
 * WHAT MOVED IT panel is omitted rather than filled with a restatement of the
 * headline.
 */
import { inr } from "@/features/boards/components/BoardChrome"
import { useV3InventorySummary, type V3InventorySummaryItem } from "@/features/analytics/api-v3"
import { useActionInsights } from "../ledger-api"
import type { ActionSeverity, BoardActionItem } from "../types"
import { applyInsights } from "./with-insights"

const SLUG = "inventory-aging"
const TITLE = "Inventory & Cash"
const TILE = `${SLUG}:summary`

/**
 * A stock-out is money bleeding today; dead stock is money already spent. A
 * transfer is an opportunity the board found, not a problem — it stays out of
 * the two urgent bands. This mirrors the tile's own bar colours.
 *
 * return-exposure is the one kind whose severity isn't fixed by kind alone —
 * a SKU losing real money to returns right now reads as urgent the same way a
 * stockout does; a smaller one is a watch item, same as dead stock. See
 * RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR below.
 */
const KIND_SEVERITY: Record<Exclude<V3InventorySummaryItem["kind"], "return-exposure">, ActionSeverity> = {
  stockout: "act_today",
  "dead-stock": "needs_look",
  transfer: "worth_knowing",
}

/** Trailing-28-day exposure at/above this reads as act-today, same order of
 * magnitude as this board's other act-today stockout items. Below it, a
 * return-exposure item is a watch item like dead stock. */
const RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR = 25_000

/** "How we measured" — plain voice, docs/ACTIONS-RENDERING-GUIDELINES.md §0. */
const KIND_CONTEXT: Record<V3InventorySummaryItem["kind"], string> = {
  stockout: "How we measured: stock on hand is zero, but it was still selling",
  "dead-stock": "How we measured: no sale here for a while, and no other store is selling it",
  transfer: "How we measured: stock you already own, in a store where it sells slowly",
  "return-exposure": "How we measured: refunds and returns already booked, not a forecast",
}

/**
 * The "why" paragraph — the comparison's basis, never a cause (§5.1), in the
 * plain voice of §0.
 */
const KIND_WHY: Record<V3InventorySummaryItem["kind"], string> = {
  stockout:
    "We flag a product when this store has none left but it was still selling. Every day it stays empty, those sales are lost.",
  "dead-stock":
    "We check two things: this store has not sold it for a while, and no other store is selling it either. So it is not just slow in one place.",
  transfer:
    "You already own these units. Another store would sell them faster, so moving them needs no new buying.",
  "return-exposure":
    "These are refunds and returns already booked in the period, not a forecast. Where returned units went back on the shelf, their value is counted too.",
}

export function useInventoryAgingActions(limit = 20, enabled = true): { items: BoardActionItem[]; isLoading: boolean; isError: boolean; error?: unknown } {
  const q = useV3InventorySummary(limit, enabled)
  // The insight ledger (HANDOFF §17): an RCA-fed `why`/`drivers` where the
  // background pass has one, the declarative text below where it hasn't.
  // Not part of isLoading — the ledger enhances the list, it never gates it.
  const insights = useActionInsights(SLUG)
  const d = q.data
  const items = (d?.empty ? [] : (d?.items ?? [])).map((it): BoardActionItem => ({
    // The summary endpoint returns no per-item key. The headline names the SKU
    // and the store, so it is the stable identity available here — deliberately
    // not the array index, which reorders as impact changes overnight and would
    // move a follow-up flag onto a different item.
    id: `${it.kind}:${it.headline}`,
    boardSlug: SLUG,
    boardTitle: TITLE,
    sourceTileKey: TILE,
    severity: it.kind === "return-exposure"
      ? (it.impactInr >= RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR ? "act_today" : "needs_look")
      : KIND_SEVERITY[it.kind],
    impactRupees: it.impactInr,
    title: it.headline,
    body: it.line,
    action: it.action,
    contextLine: `${KIND_CONTEXT[it.kind]} · ${inr(it.impactInr)} at stake`,
    why: KIND_WHY[it.kind],
  }))
  return {
    items: applyInsights(items, insights.data?.rows, { slug: SLUG, title: TITLE }),
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
  }
}
