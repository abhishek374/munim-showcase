/**
 * The board-action provider registry.
 *
 * A board appears in "Actions across boards" when, and only when, it has a
 * provider here. That is deliberate: the surface is a roll-up of exceptions
 * boards already state (§6), so a board with no "what needs you today" tile
 * contributes nothing rather than having one invented for it.
 *
 * Not every board has one today. `sales-hourly` (Sales Live Tracking) has a
 * "what needs you today" tile but no rule items behind it, so it has no
 * provider: its tile shows the board summary only (ActionsTodayTile
 * SummaryOnly), and it is absent from the roll-up rather than an empty group.
 *
 * Registered client-side because that is where the exceptions are computed
 * today — two boards read the data service, one derives from v3 trading rows.
 * Every provider is a hook over queries the boards already run, so opening this
 * pane reuses TanStack's cache rather than refetching.
 */
import type { BoardActionItem } from "../types"
import { useCapabilitiesState, useScanItemFilter } from "@/features/boards/capabilities"
import { useNetworkPulseActions } from "./network-pulse"
import { useProductCatalogueActions } from "./product-catalogue"
import { useInventoryAgingActions } from "./inventory-aging"
import { useWebFlowActions } from "./web-flow"

export interface BoardActionsResult {
  items: BoardActionItem[]
  isLoading: boolean
  /**
   * The board's query failed (a 503 from /api/v3, say). The pane shows what
   * the OTHER boards returned and names this one as unread, instead of
   * sitting on "Reading your boards…" — an errored board is not a loading
   * board, and must not block the ones that answered.
   */
  isError?: boolean
  /** The failed query's error, for the tile's error state (plain-language
   *  `detail` from /api/v3 when the server sent one). */
  error?: unknown
}

export const ACTION_PROVIDER_SLUGS = ["network-pulse", "product-catalogue", "inventory-aging", "web-flow"] as const

export type ActionProviderSlug = (typeof ACTION_PROVIDER_SLUGS)[number]

export function hasActionProvider(slug: string): slug is ActionProviderSlug {
  return (ACTION_PROVIDER_SLUGS as readonly string[]).includes(slug)
}

/**
 * One hook per board, for a tile scoped to a SINGLE board: calling just that
 * board's hook keeps a built-in board from fetching three other boards'
 * summaries. Call through a stable slug (ActionsTodayTile keys on it).
 */
export const PROVIDER_HOOKS: Record<ActionProviderSlug, () => BoardActionsResult> = {
  "network-pulse": () => useGated(useNetworkPulseActions()),
  "product-catalogue": () => useGatedBoard("product-catalogue", (on) => useProductCatalogueActions(on)),
  "inventory-aging": () => useGatedBoard("inventory-aging", (on) => useInventoryAgingActions(20, on)),
  "web-flow": () => useGatedBoard("web-flow", (on) => useWebFlowActions(on), "web-flow:summary"),
}

/**
 * A board this brand's data cannot feed is never READ, not just hidden: its
 * summary endpoint fails on such a brand's tables (no web events, placeholder
 * stock), so the query is disabled outright. Until the capabilities answer,
 * the provider reports loading rather than firing a request that may fail —
 * in legacy mode that is one cached round trip, then everything runs as before.
 * (Sales Deep Dive's provider reads the core trading endpoints every brand
 * has, so it is not gated here.)
 */
function useGatedBoard(
  slug: ActionProviderSlug,
  provider: (enabled: boolean) => BoardActionsResult,
  /** The board's "what needs you today" tile, when it can be hidden while the
   *  board shows (a Shopify brand's Web Flow keeps its stat band only). */
  actionsTile?: string,
): BoardActionsResult {
  const { loaded, view } = useCapabilitiesState()
  const enabled =
    loaded && !(view?.hiddenBoards ?? []).includes(slug) && !(actionsTile && (view?.hiddenTiles ?? []).includes(actionsTile))
  const r = useGated(provider(enabled))
  if (!loaded) return { items: [], isLoading: true, isError: false }
  return r
}

/**
 * Brand capability gating (boards/capabilities.ts): an item whose tile or
 * metrics this brand's data cannot feed is dropped — the same rule the
 * server's scans apply, so the tile, the pane and the ledger agree. The
 * result is returned untouched in legacy mode.
 */
function useGated(r: BoardActionsResult): BoardActionsResult {
  const filter = useScanItemFilter()
  const items = filter(r.items)
  return items === r.items ? r : { ...r, items }
}

/**
 * Every provider, keyed by slug.
 *
 * Called unconditionally — hooks cannot be called in a loop over a filtered
 * list without breaking the rules of hooks, so all four run and the caller
 * filters the *results* by which boards are pinned. The cost is four cached
 * queries, not four page loads.
 */
export function useAllBoardActions(): Record<ActionProviderSlug, BoardActionsResult> {
  return {
    "network-pulse": useGated(useNetworkPulseActions()),
    "product-catalogue": useGatedBoard("product-catalogue", (on) => useProductCatalogueActions(on)),
    "inventory-aging": useGatedBoard("inventory-aging", (on) => useInventoryAgingActions(20, on)),
    "web-flow": useGatedBoard("web-flow", (on) => useWebFlowActions(on), "web-flow:summary"),
  }
}

export { useNetworkPulseActions, useProductCatalogueActions, useInventoryAgingActions, useWebFlowActions }
