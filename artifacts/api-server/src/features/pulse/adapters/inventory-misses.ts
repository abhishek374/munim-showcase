/**
 * adapt(raw) -> the misses half of InventoryModel, from `inventory/stockouts`.
 *
 * The endpoint already separates `out` (nothing on hand) from `thin` (some, but
 * not enough), and carries `riskPerDayInr` — which is the exposure this card
 * shows, computed once by the data service rather than a second time here.
 * Re-deriving it would be the drift this seam exists to prevent.
 */

import type { InventoryModel } from "../cards/inventory-health.js";
import { pick, type ResolvedSource } from "../card-models.js";

interface StockoutsResponse {
  date: string;
  out: StockoutRow[];
  thin: StockoutRow[];
}

interface StockoutRow {
  skuId: string;
  name: string;
  storeId: string;
  storeName?: string;
  onHand: number;
  vel7: number;
  cover15?: number;
  riskPerDayInr: number;
}

const MISS_FLOOR = 10_000;
const MISS_MAX = 5;
const COVER_TARGET_DAYS = 7;

export function adaptInventoryMisses(
  sources: ResolvedSource[],
): Pick<InventoryModel, "latest" | "misses" | "missFloor" | "missMax"> {
  const raw = pick(sources, "inventory/stockouts") as StockoutsResponse;

  const tagged = [
    ...(raw.out ?? []).map((r) => ({ r, out: true })),
    ...(raw.thin ?? []).map((r) => ({ r, out: false })),
  ];

  const misses = tagged
    .filter(({ r }) => r.riskPerDayInr >= MISS_FLOOR)
    .sort((a, b) => b.r.riskPerDayInr - a.r.riskPerDayInr)
    .slice(0, MISS_MAX)
    .map(({ r, out }) => ({
      sku: r.name,
      store: r.storeName ?? r.storeId,
      status: out ? "Out of stock" : "Thin cover",
      // For a thin row the useful number is how long the stock lasts; for an
      // empty one there is nothing to measure, so it says so.
      age: out ? "nothing on hand" : `${(r.cover15 ?? 0).toFixed(1)}d cover`,
      demandPerDay: r.vel7,
      exposure: r.riskPerDayInr,
      move: Math.max(Math.round(r.vel7 * COVER_TARGET_DAYS - r.onHand), 1),
    }));

  return { latest: raw.date, misses, missFloor: MISS_FLOOR, missMax: MISS_MAX };
}
