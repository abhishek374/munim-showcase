/**
 * Ask Munim — store metadata (single source of truth: /data/v3/stores).
 *
 * Extracted out of pipeline-steps.ts so metric-tool.ts can import the real
 * store_id set for filter-value validation without a circular import
 * (pipeline-steps.ts already imports FROM metric-tool.ts).
 */
import { DATA_SVC } from "./config.js";
import { getBrand } from "../../lib/brand-profile.js";
import { brandStoreList, contextHygieneOn } from "./close-context.js";
import { brandProxy, brandState } from "../../lib/brand-context.js";

interface DSStore {
  id: string;
  name: string;
  location: string;
  zone: string;
  sqft: number;
  staff: number;
  baselineSales: number | null;
}

/** Per brand (multi-brand): each brand's own stores. */
const storeState = brandState(() => ({ listCache: null as string | null }));
/** id → display name — the v4 executor and every store_id filter key by this. The current brand's. */
export const storeNameById: Map<string, string> = brandProxy(() => new Map<string, string>(), new Map<string, string>());

/**
 * Build the STORES section of the system prompt from /data/v3/stores.
 * Cached after first success. Throws when the Data Service is unavailable —
 * the caller surfaces this as an explicit error instead of answering with a
 * stale/parallel copy of store metadata.
 */
export async function getStoreListContext(): Promise<string> {
  const st0 = storeState();
  if (st0.listCache) return st0.listCache;
  const r = await fetch(`${DATA_SVC}/data/v3/stores`);
  if (!r.ok) throw new Error(`Data Service /data/v3/stores returned HTTP ${r.status}`);
  const stores = (await r.json()) as DSStore[];
  if (!Array.isArray(stores) || stores.length === 0) {
    // A brand folder whose selling stores are not physical (a Shopify-only
    // brand: one "web" store) gets no rows here, because /data/v3/stores lists
    // physical stores only. Its stores come from brand.json instead. Without
    // this every Ask in brand mode failed before planning (2-Oct brand eval).
    const brand = getBrand();
    if (brand && brand.brand.stores.length > 0) {
      for (const st of brand.brand.stores) storeNameById.set(st.id, st.name);
      // ASK_CONTEXT_HYGIENE (fix 5, s2/po): "Online store (store_id: web)" read as the web channel while
      // the context split orders by channel; one store holds every order, channels are parts of it.
      st0.listCache = contextHygieneOn()
        ? brandStoreList(brand.brand.display_name, brand.brand.stores)
        : `  (store_id is the EXACT value to use in any store_id filter. ${brand.brand.display_name} has no physical ` +
          `stores: every sale is in the store(s) below.)\n` +
          brand.brand.stores.map((s) => `  ${s.name} (store_id: ${s.id}; ${s.type})`).join("\n");
      return st0.listCache;
    }
    throw new Error("Data Service /data/v3/stores returned no stores");
  }
  for (const st of stores) storeNameById.set(st.id, st.name);
  // "baseline" is an overloaded word in this product. The figure below is the
  // FLAT planning baseline from store config (one all-days number per store).
  // It is NOT the weekday-matched baseline (v4_trading_day.baseline, a
  // Saturday-vs-Saturdays median via baseline_inr) that above/below-baseline
  // performance claims use. Leaving it labeled just "baseline" caused answers
  // to mix the two: prose said "5 of 11 above [weekday] baseline" beside a
  // table where all 11 beat their flat baseline — both numbers real, the
  // comparison incoherent.
  st0.listCache =
    `  (Each store's figure below is its FLAT planning baseline — an all-days ` +
    `planning number. For any above/below-baseline performance claim, use the ` +
    `weekday-matched v4_trading_day.baseline metric instead, and label which ` +
    `baseline any shown figure is. store_id is the EXACT value to use in any ` +
    `store_id filter — never guess one from the store name (a fresh question ` +
    `about "Malleshwaram" with no store_id in prior context has no other way ` +
    `to know it's "s6", not "malleshwaram").)\n` +
    stores
      .map(
        (s) =>
          `  ${s.name} (store_id: ${s.id}; ${s.zone}, ${s.sqft} sqft, ${s.staff} staff)` +
          (s.baselineSales ? ` — flat planning baseline ₹${Math.round(s.baselineSales / 1000)}K/day` : ""),
      )
      .join("\n");
  return st0.listCache;
}

/**
 * Warm the store cache if it hasn't been loaded yet this process. Callers
 * that only need storeNameById (not the prompt text) should still call this
 * first so the cache is warm — dimension-resolver.ts's store_id/store_name
 * filter resolution does exactly that.
 */
export async function ensureStoresLoaded(): Promise<void> {
  if (storeNameById.size === 0) await getStoreListContext();
}
