/**
 * Fill a board's items from the insight ledger — pure.
 *
 * HANDOFF-actions-across-boards.md §17 item 3: the client still computes
 * every BoardActionItem exactly as before; this only looks each one up in
 * the ledger (same board + same id the provider derived) and, where the
 * ledger holds a rendered investigation, replaces `why` and `drivers` with
 * it. An item with no ledger row, or a row not yet investigated, keeps the
 * provider's declarative §5.1 text — the correct common case, not a
 * degraded one. Holistic-scan rows are items the client never computed, so
 * they are appended as full BoardActionItems.
 */
import { inr } from "@/features/boards/components/BoardChrome"
import type { InsightRowDto } from "../ledger-api"
import { compareActions, type ActionInsight, type BoardActionItem } from "../types"

function insightOf(row: InsightRowDto, selfTitle: string | null, byKey: Map<string, InsightRowDto>): ActionInsight {
  const investigated = row.why != null
  return {
    source: row.source,
    status: row.status,
    verdict: row.verdict,
    investigated,
    explainable: Boolean(row.target) && !investigated && row.status !== "resolved",
    investigatedAt: row.investigatedAt,
    ledgerKey: row.ledgerKey,
    sharedWith: row.itemRefs.map((r) => r.title).filter((t) => t !== selfTitle),
    relatedTo: row.relatedKeys.flatMap((k) => byKey.get(k)?.itemRefs.map((r) => r.title) ?? []),
    // A row with a target can always be re-run on request (HANDOFF §20),
    // investigated or resolved; a holistic pattern has no one target to re-run.
    reinvestigable: Boolean(row.target) && row.source !== "holistic-scan",
    reviewVerdict: row.reviewVerdict ?? null,
    entity: row.entity ?? null,
    firstSeenAt: row.firstSeenAt,
    resolvedAt: row.resolvedAt ?? null,
  }
}

/**
 * One action per real-world thing (HANDOFF §18.3). Items that map onto the
 * same ledger row — a declining SKU on Product Catalogue and its dead stock
 * on Inventory & Cash, or a transfer and a stock-out of one SKU on the same
 * board — are one entity the ledger already merged; the cross-board pane
 * shows the first of them (the input is ranked) and the rest ride on it as
 * `insight.sharedWith`. Items with no ledger row are untouched.
 */
/** Rows the server authored in full — appended to the pane, never matched to a provider item. */
function isAuthored(source: InsightRowDto["source"]): boolean {
  return source === "holistic-scan" || source === "lookback-scan"
}

export function collapseSharedRows(items: BoardActionItem[]): BoardActionItem[] {
  let folded = false
  // Pass 1 — one ledger row, one action: items the ledger already merged by
  // entity (a transfer and a stock-out of one SKU, a store flagged twice).
  // Pass 2 — one ENTITY, one action, across sources (6-Sep): a category's
  // look-back cover gap and the holistic scan's read of that same category,
  // a store's one-day miss and its 7-day look-back. Holistic rows only ever
  // merge here, by entity — two holistic patterns with no entity stay apart.
  const collapse = (input: BoardActionItem[], keyOf: (it: BoardActionItem) => string | null | undefined): BoardActionItem[] => {
    const kept = new Map<string, BoardActionItem>()
    const out: BoardActionItem[] = []
    for (const item of input) {
      const key = keyOf(item)
      if (!key) {
        out.push(item)
        continue
      }
      const lead = kept.get(key)
      if (!lead) {
        kept.set(key, item)
        out.push(item)
        continue
      }
      // The hidden row must not take its instruction with it (5-Sep): a
      // stock-out kept over the transfer that fixes it used to show the generic
      // "transfer from a store holding idle cover" while the row naming the
      // units and the store vanished. Fold what the hidden row knew into the
      // one that stays.
      const merged = foldHiddenRow(lead, item)
      if (merged !== lead) {
        kept.set(key, merged)
        out[out.indexOf(lead)] = merged
        folded = true
      }
    }
    return out
  }
  const byRow = collapse(items, (it) => (it.insight?.source === "holistic-scan" ? null : it.insight?.ledgerKey))
  const byEntity = collapse(byRow, (it) => it.insight?.entity)
  // The input is already ranked; a fold can only move a row's rupees up
  // (a summed dead-stock pair), so re-rank only when one happened.
  return folded ? byEntity.sort(compareActions) : byEntity
}

/** The hidden row's title, remembered on the kept one so the panel can say "also read as …". */
function remember(lead: BoardActionItem, hidden: BoardActionItem): BoardActionItem {
  if (!lead.insight) return lead
  const sharedWith = lead.insight.sharedWith.includes(hidden.title) ? lead.insight.sharedWith : [...lead.insight.sharedWith, hidden.title]
  return { ...lead, insight: { ...lead.insight, sharedWith } }
}

/** What a kept row inherits from a same-entity row the pane will not show. */
function foldHiddenRow(lead: BoardActionItem, hidden: BoardActionItem): BoardActionItem {
  const kind = (it: BoardActionItem) => it.id.split(":")[0]
  // A transfer's title IS the instruction: "{sku}: move 398 units, A → B";
  // its body is what it frees. That becomes the kept row's action line.
  if (kind(hidden) === "transfer" && kind(lead) !== "transfer") {
    const move = hidden.title.slice(hidden.title.indexOf(": ") + 2)
    if (move) {
      const body = hidden.body ? ` — ${hidden.body.charAt(0).toLowerCase()}${hidden.body.slice(1).replace(/\.$/, "")}` : ""
      return { ...lead, action: `${move.charAt(0).toUpperCase()}${move.slice(1)}${body}` }
    }
  }
  // Two dead-stock rows of one SKU at two stores: one row, the ₹ summed,
  // the second store named, so the total is never smaller than the truth.
  if (kind(hidden) === "dead-stock" && kind(lead) === "dead-stock") {
    const store = / at (.+?) is dead/.exec(hidden.title)?.[1]
    return {
      ...lead,
      impactRupees: lead.impactRupees + hidden.impactRupees,
      body: store ? `${lead.body} Also dead at ${store} (${inr(hidden.impactRupees)}) — ${inr(lead.impactRupees + hidden.impactRupees)} across both.` : lead.body,
    }
  }
  // The holistic scan read the same entity across several numbers: its
  // sentence and its next step are the richer read (it saw the surplus the
  // arithmetic did not), so they join the measured row — which keeps its own
  // numbers, band and rupees as the lead.
  if (hidden.insight?.source === "holistic-scan" && lead.insight?.source !== "holistic-scan") {
    return remember({ ...lead, body: `${lead.body} Read across the whole board: ${hidden.body}`, action: hidden.action || lead.action }, hidden)
  }
  // A measured row hiding behind a holistic lead (the pattern ranked higher):
  // the measured title is the fact worth keeping in view.
  if (lead.insight?.source === "holistic-scan" && hidden.insight?.source !== "holistic-scan") {
    return remember({ ...lead, body: `${lead.body} Measured: ${hidden.title}.` }, hidden)
  }
  // Any other pair about one entity (a store's one-day miss and its 7-day
  // look-back): the hidden finding is stated on the kept row.
  if (lead.insight?.entity && hidden.insight?.entity === lead.insight.entity) {
    return remember({ ...lead, body: `${lead.body} Also: ${hidden.title}.` }, hidden)
  }
  return lead
}

export function applyInsights(
  items: BoardActionItem[],
  rows: InsightRowDto[] | undefined,
  board: { slug: string; title: string },
): BoardActionItem[] {
  if (!rows?.length) return items
  const byItem = new Map<string, InsightRowDto>()
  const byKey = new Map(rows.map((r) => [r.ledgerKey, r]))
  for (const row of rows) {
    for (const ref of row.itemRefs) if (ref.boardSlug === board.slug) byItem.set(ref.itemId, row)
  }

  const filled = items.map((item): BoardActionItem => {
    const row = byItem.get(item.id)
    if (!row || isAuthored(row.source)) return item
    const insight = insightOf(row, item.title, byKey)
    // `action` (HANDOFF §19.4): the ledger carries a recommendation only when
    // a checked driver explains part of the move (a stock-out → transfer/PO,
    // a basket → pricing). A null never replaces the item's own specific
    // line with a generic one — the provider's text stands.
    const filledItem = insight.investigated
      ? { ...item, why: row.why ?? item.why, drivers: row.drivers?.length ? row.drivers : item.drivers, action: row.action ?? item.action, insight }
      : { ...item, insight }
    // T4: the cluster rides along; the body is closed with its line only by
    // the list that folds root and symptoms together (cluster-view.ts).
    return row.cluster ? { ...filledItem, cluster: row.cluster } : filledItem
  })

  const holistic = rows
    .filter((row) => isAuthored(row.source) && row.title && row.body && row.action && row.severity)
    .flatMap((row): BoardActionItem[] => {
      const ref = row.itemRefs.find((r) => r.boardSlug === board.slug)
      if (!ref) return []
      // A holistic row is complete on arrival (its own why, nothing to
      // re-run). A look-back row is a measured item whose why arrives when
      // the pass investigates its window — until then it can be explained on
      // request like any flagged row.
      const base = insightOf(row, row.title, byKey)
      const insight: ActionInsight = row.source === "holistic-scan" ? { ...base, investigated: true, explainable: false } : base
      return [
        {
          id: ref.itemId,
          boardSlug: board.slug,
          boardTitle: board.title,
          sourceTileKey: ref.sourceTileKey,
          severity: row.severity!,
          impactRupees: row.impactInr ?? 0,
          title: row.title!,
          body: row.body!,
          action: row.action!,
          contextLine: row.contextLine ?? undefined,
          why: row.why ?? undefined,
          drivers: row.drivers ?? undefined,
          insight,
          ...(row.cluster ? { cluster: row.cluster } : {}),
        },
      ]
    })

  return holistic.length ? [...filled, ...holistic] : filled
}
