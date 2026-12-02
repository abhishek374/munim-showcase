/**
 * Server-side flagging for Inventory & Cash (`inventory-aging:summary`).
 *
 * The client provider (web features/actions/providers/inventory-aging.ts)
 * translates /inventory/summary into BoardActionItems inside a React hook —
 * a background job can't call that. This is the same translation for the
 * fields the ledger needs (id, severity, impact, title), reading the SAME
 * materialized snapshot the board reads (read-through, canonical key from
 * board-catalog.ts) so the two can never disagree about what is flagged.
 *
 * The id derivation and the severity rules are copied, not shared: the two
 * packages have no common pure lib today, and Phase 1b's server-side
 * scanner (§10.2) is the thing that will subsume both. Until then a change
 * to either side must be mirrored — the ScannedActionItem doc comment says
 * why the itemId equality matters.
 *
 * Entity extraction (§18.3) reads the additive `skuId` / `storeId` keys the
 * data service emits per item (v3.py), with the `skuName` / `storeName` keys
 * and, behind those, the headline patterns that same file owns as fallbacks —
 * a snapshot materialized before the keys existed still resolves, just on a
 * name-keyed entity instead of an id-keyed one.
 */
import { storeTarget } from "../investigation-target.js";
import type { ActionSeverity, FlaggedEntity, InvestigationTarget, ScannedActionItem } from "../types.js";

export const INVENTORY_AGING = { slug: "inventory-aging", title: "Inventory & Cash", tile: "inventory-aging:summary" } as const;

/** Must match the board catalog's query for this endpoint (board-catalog.ts) and the client's `useV3InventorySummary(20)`. */
const SUMMARY_QUERY = "limit=20";

export interface SummaryItem {
  kind: "stockout" | "transfer" | "dead-stock" | "return-exposure";
  headline: string;
  line: string;
  action: string;
  impactInr: number;
  skuId?: string;
  skuName?: string;
  storeId?: string;
  storeName?: string;
  fromStoreId?: string;
  fromStoreName?: string;
  toStoreId?: string;
  toStoreName?: string;
}

const KIND_SEVERITY: Record<Exclude<SummaryItem["kind"], "return-exposure">, ActionSeverity> = {
  stockout: "act_today",
  "dead-stock": "needs_look",
  transfer: "worth_knowing",
};
const RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR = 25_000;

export function severityOf(it: SummaryItem): ActionSeverity {
  return it.kind === "return-exposure"
    ? it.impactInr >= RETURN_EXPOSURE_ACT_TODAY_FLOOR_INR
      ? "act_today"
      : "needs_look"
    : KIND_SEVERITY[it.kind];
}

/** Headline patterns are owned by data-service/v3.py's /inventory/summary. */
const HEADLINE = {
  stockout: /^(.+) is out at (.+)$/,
  "dead-stock": /^(.+) at (.+) is dead network-wide$/,
  transfer: /^(.+): move \d+ units, (.+) → (.+)$/,
  "return-exposure": /^(.+) (?:returns are piling back into stock|is a high-return SKU)$/,
} as const;

function names(it: SummaryItem): { sku: string | null; store: string | null } {
  const m = HEADLINE[it.kind].exec(it.headline);
  const sku = it.skuName ?? m?.[1] ?? null;
  const store =
    it.storeName ?? (it.kind === "stockout" || it.kind === "dead-stock" ? (m?.[2] ?? null) : null);
  return { sku, store };
}

/**
 * Every item this tile emits is about a SKU (out somewhere, dead somewhere,
 * moving between stores, coming back as returns), so the SKU is the entity —
 * the store an item also names is where it is happening, not what it is
 * about. Two dead-stock lines for one SKU at two stores are one frozen SKU;
 * a transfer of a SKU into the store it is out at is the same stock-out.
 */
export function entityOf(it: SummaryItem): FlaggedEntity | null {
  const { sku } = names(it);
  if (!sku) return null;
  return { kind: "sku", id: it.skuId ?? `name:${sku}`, label: sku };
}

/**
 * Store-scoped kinds (a stock-out AT a store, dead stock AT a store)
 * investigate that store's own daily net sales. SKU-only kinds (a transfer,
 * a return-exposure line) have no v3 SKU-grain dated fact to investigate on
 * — see `skuTarget` in investigation-target.ts for why they stay
 * lifecycle-only until one exists.
 */
export function targetOf(it: SummaryItem): InvestigationTarget | null {
  const { store } = names(it);
  if ((it.kind === "stockout" || it.kind === "dead-stock") && store) return storeTarget(store);
  return null;
}

export function translate(items: SummaryItem[]): ScannedActionItem[] {
  return items.map((it) => ({
    boardSlug: INVENTORY_AGING.slug,
    boardTitle: INVENTORY_AGING.title,
    sourceTileKey: INVENTORY_AGING.tile,
    itemId: `${it.kind}:${it.headline}`,
    severity: severityOf(it),
    impactRupees: it.impactInr,
    title: it.headline,
    entity: entityOf(it),
    target: targetOf(it),
  }));
}

export async function scanInventoryAging(): Promise<ScannedActionItem[]> {
  // Loaded here, not at module top: snapshot.ts reaches the materialization
  // layer and the DB, and the pure tests import `translate` from this file.
  const { boardEndpointJson } = await import("./snapshot.js");
  const data = await boardEndpointJson<{ items?: SummaryItem[]; empty?: boolean }>("inventory/summary", SUMMARY_QUERY);
  return translate(data.empty ? [] : (data.items ?? []));
}
