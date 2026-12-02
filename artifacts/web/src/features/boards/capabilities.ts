/**
 * What this brand's data can feed — the browser side of capability gating
 * (d2c brand contract §1: hidden, never zero).
 *
 * GET /api/capabilities answers `null` on a deployment with no brand
 * capabilities (legacy — live Munim): every hook here then says "visible", so
 * nothing on screen changes. Otherwise the server has already decided which
 * built-in boards and tiles are hidden (it owns the tile → metric
 * declarations); the bespoke Sales Deep Dive reads `useTileVisible` per tile,
 * the Retail column reads `useHasPhysicalStores`, and action items go through
 * `useScanItemFilter` — the same rule the server's scans apply
 * (@workspace/board-grammar `isScanItemVisibleIn`).
 *
 * While the request is in flight (or if it fails) the hooks also say
 * "visible": a brand deployment's server already drops hidden boards from the
 * board list and 404s their pages, so the page-level gate never depends on
 * this request; only the bespoke page's tiles do, for one render.
 */
import { useCallback, useContext, useMemo } from "react"
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query"
import {
  getGetCapabilitiesQueryKey,
  getGetCapabilitiesQueryOptions,
  setBaseUrl,
  type CapabilityView,
} from "@workspace/api-client-react"
import {
  capabilitiesFromView,
  hasTargetsIn,
  isConfigPageVisibleIn,
  isMetricAvailableIn,
  isScanItemVisibleIn,
  salesVocabulary,
  type SalesVocabulary,
  type ScanItemRef,
} from "@workspace/board-grammar"

// Same prefix every hand-written fetch in this package uses (see SuggestedFromAsk.tsx).
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")
if (BASE) setBaseUrl(BASE)

/**
 * The view plus whether it has answered. `loaded` is true once the request
 * succeeded OR failed (a failure is treated as legacy: nothing hidden). Use it
 * where a REQUEST must not fire before the answer is known.
 */
export function useCapabilitiesState(): { loaded: boolean; view: CapabilityView | null } {
  // A renderer mounted outside a QueryClientProvider (a pulse card rendered on
  // its own, its tests) has nobody to ask: it renders as legacy — nothing
  // hidden — instead of throwing "No QueryClient set".
  const client = useContext(QueryClientContext)
  // Fixed for the life of the deployment (one brand per process), so read once.
  const q = useQuery(
    getGetCapabilitiesQueryOptions({
      query: { queryKey: getGetCapabilitiesQueryKey(), staleTime: Infinity, retry: 1, enabled: client != null },
    }),
    client ?? NO_PROVIDER_CLIENT,
  )
  if (!client) return { loaded: true, view: null }
  return { loaded: q.isSuccess || q.isError, view: q.data ?? null }
}

/** Only ever handed to a disabled query, so it never fetches. */
const NO_PROVIDER_CLIENT = new QueryClient()

/** The brand's capability view, or null (legacy / not loaded yet). */
export function useCapabilities(): CapabilityView | null {
  return useCapabilitiesState().view
}

/** `isTileVisible("network-pulse:areas")` — always true in legacy mode. */
export function useTileVisible(): (tileKey: string) => boolean {
  const view = useCapabilities()
  const hidden = useMemo(() => new Set(view?.hiddenTiles ?? []), [view])
  return useCallback((tileKey: string) => !hidden.has(tileKey), [hidden])
}

/** False only when the brand says it has no physical stores — hides the Retail column / segment. */
export function useHasPhysicalStores(): boolean {
  const view = useCapabilities()
  return view?.flags ? view.flags["has_physical_stores"] === true : true
}

/** False only when the brand has no targets data — hides Config · Targets. True in legacy mode. */
export function useHasTargets(): boolean {
  const view = useCapabilities()
  return useMemo(() => hasTargetsIn(capabilitiesFromView(view)), [view])
}

/** Config sub-pages (sidebar + Config landing) this brand sees. Unfiltered in legacy mode. */
export function visibleConfigItems<T extends { href: string }>(items: readonly T[], view: CapabilityView | null): T[] {
  const caps = capabilitiesFromView(view)
  return items.filter((i) => isConfigPageVisibleIn(caps, i.href))
}

/**
 * Which brand-copy conditions hold — the browser twin of the API's
 * `brandCopyConditions` (board-specs.ts): `noStores` when the brand has no
 * physical stores, `noInventory` when it cannot see Inventory & Cash. Both
 * false in legacy mode, so every caller keeps its legacy copy.
 */
export function useBrandCopyConditions(): { noStores: boolean; noInventory: boolean } {
  const view = useCapabilities()
  return useMemo(
    () => ({
      // No flags (an answer that is not a capability view) reads as legacy:
      // the header now asks on every board, so it must never throw here.
      noStores: view?.flags ? view.flags["has_physical_stores"] !== true : false,
      noInventory: view ? (view.hiddenBoards ?? []).includes("inventory-aging") : false,
    }),
    [view],
  )
}

/**
 * The sales words for this brand — Orders / AOV / All channels with no
 * physical stores, the chain's Bills / Avg bill / Network otherwise (and in
 * legacy mode and the demo). Keyed off `useBrandCopyConditions().noStores`.
 */
export function useSalesVocabulary(): SalesVocabulary {
  const { noStores } = useBrandCopyConditions()
  return salesVocabulary(noStores)
}

/** `isMetricAvailable("v4_trading_day.gross_profit")` — always true in legacy mode. */
export function useMetricAvailable(): (key: string) => boolean {
  const view = useCapabilities()
  const caps = useMemo(() => capabilitiesFromView(view), [view])
  return useCallback((key: string) => isMetricAvailableIn(caps, key), [caps])
}

/** Drops action items this brand's data cannot stand behind. Identity in legacy mode. */
export function useScanItemFilter(): <T extends { boardSlug: string; id: string; sourceTileKey?: string | null }>(items: T[]) => T[] {
  const view = useCapabilities()
  const caps = useMemo(() => capabilitiesFromView(view), [view])
  const hidden = useMemo(() => new Set(view?.hiddenTiles ?? []), [view])
  const hiddenBoards = useMemo(() => new Set(view?.hiddenBoards ?? []), [view])
  return useCallback(
    <T extends { boardSlug: string; id: string; sourceTileKey?: string | null }>(items: T[]): T[] => {
      if (!caps) return items
      return items.filter((it) => {
        if (hiddenBoards.has(it.boardSlug)) return false
        const ref: ScanItemRef = { boardSlug: it.boardSlug, itemId: it.id, sourceTileKey: it.sourceTileKey }
        return isScanItemVisibleIn(caps, hidden, ref)
      })
    },
    [caps, hidden, hiddenBoards],
  )
}
