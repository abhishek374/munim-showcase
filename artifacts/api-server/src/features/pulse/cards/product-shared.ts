/**
 * Shared model and helpers for the six Product & Drops cards.
 *
 * WINDOW NOTE, because it differs from the Morning Brief on purpose. The spec's
 * legend for these cards says "yesterday against the last 7 days, which always
 * EXCLUDE yesterday", so `7D` here is the seven days BEFORE the latest day. The
 * Morning Brief's "Last 7-day avg" includes it, matching the board's snapshot
 * tile. Same words, different window — every card states which it means.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function shortDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

/** One SKU's day, for the contributors / gainers / decliners trio. */
export interface ContribRow {
  sku: string;
  name: string;
  yest: number;
  sharePct: number;
  shr7Pct: number;
  delta7Pct: number | null;
  deltaRupees: number;
  webYestPct: number;
  web7Pct: number;
  /** The stores behind yesterday's number — the sub-line under the name. */
  stores: string;
  /**
   * The SKU's subcategory (a Shopify brand: the product handle). Shown only to
   * tell apart rows whose names are identical.
   */
  subcategory?: string | null;
}

export interface HealthTargets {
  pctSoldMin: number;
  skusTo80Min: number;
  newSkuLo: number;
  newSkuHi: number;
  isWeekend: boolean;
}

export interface HealthChannel {
  label: string;
  sales: number;
  vsForecast: number | null;
  vsLastMonthDay: number | null;
  pctCatalogueSold: number | null;
  skusTo80: number;
  newSkuYestPct: number | null;
  newSku7dPct: number | null;
}

/**
 * One launch cohort's sell-through curve, as `product/sku-maturity` models it:
 * where the cohort stood by day 0, 5, 15 and 30 after launch, and where it
 * stands now. This replaced a launch-age split of yesterday's units — the
 * endpoint is what the board's own tile shows, and the pulse agreeing with the
 * board outranks the pulse keeping its first draft.
 */
export interface MaturityRow {
  /** Cohort label — a launch date, or "Whole catalogue" for the benchmark. */
  bucket: string;
  /** SKU count, or the whole catalogue's note. */
  note: string;
  d0: number;
  d5: number;
  d15: number;
  d30: number;
  /** Sell-through to date. */
  till: number;
  webPct: number;
  /** The benchmark row every cohort is read against. */
  isWhole: boolean;
}

export interface CategoryRow {
  name: string;
  yest: number;
  sharePct: number;
  shr7Pct: number;
  delta7Pct: number | null;
  deltaRupees: number;
  webYestPct: number;
  web7Pct: number;
}

export interface ProductModel {
  latest: string;
  /** [from, to] of the seven days before `latest`. */
  window7: [string, string] | null;
  health: HealthChannel[];
  /** Read from the endpoint, never hardcoded in a renderer. */
  /** Null = the brand has no catalogue targets: no verdict colour, no target legend. */
  healthTargets?: HealthTargets | null;
  /** One-channel brand: the channel model's note naming what Overall is. */
  healthNote?: string | null;
  maturity: MaturityRow[];
  topContrib: ContribRow[];
  gainers: ContribRow[];
  decliners: ContribRow[];
  categories: CategoryRow[];
  gainFloor: number;
  contribTop: number;
}

/** `vsTarget(val, min, tol)` from the spec: meets / within tolerance / misses. */
export function vsTarget(
  value: number | null,
  min: number,
  tol: number,
  pos: string,
  warn: string,
  neg: string,
): string {
  if (value == null) return warn;
  if (value >= min) return pos;
  return value >= min - tol ? warn : neg;
}

/** `vsBand(val, lo, hi)`: inside the band is good, just under it is a warning. */
export function vsBand(
  value: number | null,
  lo: number,
  hi: number,
  pos: string,
  warn: string,
  neg: string,
): string {
  if (value == null) return warn;
  if (value >= lo && value <= hi) return pos;
  return value >= lo - 5 ? warn : neg;
}

/** Percentage points, for share-of-mix deltas where a ratio would mislead. */
export function pp(a: number | null, b: number | null): string {
  if (a == null || b == null) return "—";
  const d = a - b;
  const s = d > 0 ? "+" : d < 0 ? "−" : "";
  return `${s}${Math.abs(d).toFixed(1)}pp`;
}
