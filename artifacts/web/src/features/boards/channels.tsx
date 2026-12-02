/**
 * The channel model on the web — the board side of `salesChannelModel`
 * (@workspace/board-grammar; rule in docs/features/boards.md, "Channels").
 *
 * Legacy (GET /api/brand → null, and the public demo): Retail stores + Website,
 * exactly as before. Brand mode: the channels come from the data (the stores
 * that carry sales, named by dim_store); one channel means Overall stands
 * alone with `OverallNote` naming it.
 */
import { useContext, useMemo } from "react"
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query"
import { getGetBrandQueryKey, getGetBrandQueryOptions } from "@workspace/api-client-react"
import { salesChannelModel, type ChannelStore, type SalesChannel, type SalesChannelModel } from "@workspace/board-grammar"
import { isDemoMode } from "@/lib/demo-mode"
import { v3MetaQueryOptions } from "@/features/analytics/api-v3"

/** Only ever handed to a disabled query, so it never fetches. */
const NO_PROVIDER_CLIENT = new QueryClient()

/** GET /api/brand's source, or null = legacy (also: the public demo, and a
 *  renderer mounted outside a QueryClientProvider — its tests, a lone card). */
function useBrandSource(): { source: string | null } | null {
  const client = useContext(QueryClientContext)
  const demo = isDemoMode()
  const q = useQuery(
    getGetBrandQueryOptions({
      query: { queryKey: getGetBrandQueryKey(), enabled: client != null && !demo, staleTime: Infinity, retry: false },
    }),
    client ?? NO_PROVIDER_CLIENT,
  )
  const brand = client && !demo ? (q.data?.brand ?? null) : null
  return brand ? { source: brand.source ?? null } : null
}

export type { SalesChannel, SalesChannelModel }

/** The channel model for these stores (a payload's store rows, or v3 meta's). */
export function useChannelModel(stores: ChannelStore[] | undefined): SalesChannelModel {
  const brand = useBrandSource()
  const key = (stores ?? []).map((s) => `${s.storeId}:${s.storeType}:${s.storeName}`).join("|")
  const src = brand ? (brand.source ?? "") : null
  return useMemo(() => salesChannelModel(stores ?? [], src === null ? null : { source: src || null }), [key, src])
}

/** The channel model over v3 meta's stores — for a tile that has no store
 *  list of its own. Safe outside a QueryClientProvider (reads as legacy). */
export function useMetaChannelModel(): SalesChannelModel {
  const client = useContext(QueryClientContext)
  const meta = useQuery({ ...v3MetaQueryOptions(), enabled: client != null }, client ?? NO_PROVIDER_CLIENT)
  return useChannelModel(client ? meta.data?.stores : undefined)
}

/** Series hue per channel: Overall ink, Retail s1, the first online channel s2, more online s3… */
export function channelHue(m: SalesChannelModel, key: string): string {
  if (key === "all") return "var(--ink)"
  if (key === "stores") return "var(--s1)"
  const online = m.channels.filter((c) => c.kind === "online").findIndex((c) => c.key === key)
  return `var(--s${Math.min(2 + Math.max(online, 0), 5)})`
}

/** The small muted line under a tile body: "Overall = Online store (Shopify), the only channel connected". */
export function OverallNote({ model, className }: { model: SalesChannelModel; className?: string }) {
  if (!model.overallNote) return null
  return (
    <div
      className={className ?? "px-4 md:px-5 pb-2 text-[11px]"}
      style={{ color: "var(--mut2)" }}
      data-testid="overall-channel-note"
    >
      {model.overallNote}
    </div>
  )
}
