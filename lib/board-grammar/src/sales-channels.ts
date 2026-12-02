/**
 * The channel model — which sales channels a board tile or pulse card breaks
 * "Overall" into. Written once here because the web tiles (Sales Live, Sales
 * Deep Dive, Product Catalogue) and the API's pulse cards must make the SAME
 * call. Full rule: docs/features/boards.md, "Channels".
 *
 * A channel is a group of stores (dim_store rows that carry sales):
 *   - every PHYSICAL store together is one channel, "Retail stores" (key
 *     `stores`), the payloads' existing roll-up;
 *   - each ONLINE store is a channel of its own, named from the data
 *     (dim_store.store_name / brand.json stores[].name). One online store keeps
 *     the payloads' existing key `web`; several are keyed `online:<store id>`
 *     (hourly/today carries a roll-up per such key; `web` stays their sum).
 *
 * Legacy (no brand folder — live Munim, retail + web): unchanged. Retail stores
 * and Website, always broken out.
 *
 * Brand mode: with exactly ONE channel the breakdown repeats Overall, so it is
 * not drawn — tiles show Overall alone with `overallNote` ("Overall = Online
 * store (Shopify), the only channel connected"). With several, Overall plus
 * each channel.
 */

export interface ChannelStore {
  storeId: string
  storeName: string
  /** "physical" | "online" | anything else (a stocking location — not a channel). */
  storeType: string
}

export interface SalesChannel {
  /** The key the payloads use: `stores`, `web`, or `online:<store id>`. */
  key: string
  label: string
  kind: "physical" | "online"
}

export interface SalesChannelModel {
  /** Every channel with sales, in display order (retail first). */
  channels: SalesChannel[]
  /** Draw the per-channel breakdown next to Overall? */
  breakdown: boolean
  /** One-channel brand: names what Overall is. Null otherwise. */
  overallNote: string | null
}

/** The channel key of one online store when a brand has several. */
export function onlineChannelKey(storeId: string): string {
  return `online:${storeId}`
}

/** "shopify" → "Shopify"; null/blank → null. */
export function sourceLabel(source: string | null | undefined): string | null {
  const s = (source ?? "").trim()
  if (!s) return null
  return s
    .split(/[\s_-]+/)
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(" ")
}

/**
 * The channel model for a set of stores.
 *
 * @param stores  the stores that carry sales (a payload's store rows, or
 *                dim_store); stores of any other type are ignored.
 * @param brand   null in legacy mode; otherwise the brand's `source`.
 */
export function salesChannelModel(
  stores: ChannelStore[],
  brand: { source?: string | null } | null,
): SalesChannelModel {
  const seen = new Set<string>()
  const uniq = stores.filter((s) => (seen.has(s.storeId) ? false : (seen.add(s.storeId), true)))
  const physical = uniq.filter((s) => s.storeType === "physical")
  const online = uniq.filter((s) => s.storeType === "online")

  if (!brand) {
    // Legacy: the board as it has always been — Retail stores and Website.
    const channels: SalesChannel[] = [
      ...(physical.length ? [{ key: "stores", label: "Retail stores", kind: "physical" as const }] : []),
      ...(online.length ? [{ key: "web", label: "Website", kind: "online" as const }] : []),
    ]
    return { channels, breakdown: true, overallNote: null }
  }

  const channels: SalesChannel[] = [
    ...(physical.length ? [{ key: "stores", label: "Retail stores", kind: "physical" as const }] : []),
    ...(online.length === 1
      ? [{ key: "web", label: online[0]!.storeName || "Online store", kind: "online" as const }]
      : online.map((s) => ({ key: onlineChannelKey(s.storeId), label: s.storeName || s.storeId, kind: "online" as const }))),
  ]
  if (channels.length === 1) {
    const src = sourceLabel(brand.source)
    const only = channels[0]!
    return {
      channels,
      breakdown: false,
      overallNote: `Overall = ${only.label}${src && only.kind === "online" ? ` (${src})` : ""}, the only channel connected`,
    }
  }
  return { channels, breakdown: channels.length > 1, overallNote: null }
}

/** The channels to draw next to Overall — empty when Overall stands alone. */
export function breakdownChannels(m: SalesChannelModel): SalesChannel[] {
  return m.breakdown ? m.channels : []
}
