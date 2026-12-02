/**
 * Website sessions and conversion for a brand folder — Shopify's own session
 * counts, under the SAME metric names the Pixel defines in legacy mode.
 *
 * Legacy Munim reads its web funnel from the Pixel event stream
 * (`fact_web_event`, COUNT(DISTINCT munim_session_id) per stage). A Shopify
 * brand exported by d2c has no Pixel. It has `native_session_funnel_hourly`
 * (ShopifyQL sessions, cart sessions and checkout sessions per hour, kept by
 * Shopify for about 35 days) and its orders. With a brand loaded, the five
 * metrics below are redefined to read those, through the data service's
 * `shopify_*` registry functions (metrics/shopify_sessions.py), so there is
 * ONE metric list: boards, pulses, the planner and the capability map all keep
 * saying `fact_web_event.website_conversion_rate`.
 *
 * Coverage is enforced in the data service: a window is clamped to the days
 * the sessions cover (capabilities.json `sessions_from`..`sessions_to`) and
 * the clamp travels back as meta.window.clampedToCoverage, which the label
 * states (metric-tool.ts labelFor). A window wholly outside is NOT_COMPUTABLE.
 *
 * Legacy mode (no brand) returns the base layer itself, untouched. Kept out of
 * schema.ts so the Python schema parser (scripts/schema_specs.py) and the
 * goldens keep reading the legacy literals.
 */
import type { LoadedBrand } from "../../../lib/brand-profile.js";
import type { MetricDef, SemanticLayer, TableDef } from "./schema.js";

export const SHOPIFY_SESSION_TABLE = "fact_web_event";

const COVERAGE_NOTE =
  "Day totals come from Shopify's own daily session counts for the whole history the export holds (capabilities sessions_from); hourly rows only for about the last 35 days (an hour-of-day cut). A window is clamped to the days the sessions cover, and the answer must say which days those are";
const SEGMENT_NOTE =
  "Split by referrer_source / device_type / landing_page_path (Shopify's own session segments) only from capabilities sessions_segments_from — a split window is clamped to that; the values partition the day's sessions within one split";
// The grains every session metric takes (virtual week = ending Saturday, month = YYYY-MM).
const TIME_DIMS = ["event_date", "week", "month"];
// Shopify session segments: only a SESSION-only metric splits by them (orders carry no Shopify referrer).
const SEGMENT_DIMS = ["referrer_source", "device_type", "landing_page_path"];
const SUM_NOTE = "A window sums hourly session rows — a visit that spans an hour boundary counts in both hours, as in Shopify's own day totals";

const TABLE_DESCRIPTION =
  "Website sessions for this brand, from Shopify's own session counts (ShopifyQL; daily for the whole history, hourly for recent days, and daily by referrer source / device / landing page) — sessions, sessions with an add to cart, and sessions that reached checkout — plus conversion computed against the orders. From recent days also: which steps sessions took (viewed a product, searched, added to cart), search result clicks, page speed (LCP / INP by device) and distinct visitors. There is no Pixel event stream: payments, site errors, journey paths and per-query search are not available.";
const TABLE_USE_WHEN =
  "Sessions, cart sessions, checkout sessions, website conversion (orders ÷ sessions) and cart-to-purchase (orders ÷ cart sessions) over a window inside the session coverage; product-view and search sessions and their rates; page speed; distinct visitors. For orders and revenue themselves use fact_order_line.";

type Redefinition = Pick<MetricDef, "formulaDescription" | "spec" | "extraDimensions" | "gotchas"> &
  Partial<Pick<MetricDef, "baselineRule">>;

const DETAIL_NOTE =
  "From Shopify's session detail (d2c pulls it from 7-Oct-2026: about 90 days of session steps and page speed, a year of search clicks); a window is clamped to the days it covers and the answer must say which";
const FLAG_NOTE =
  "Human sessions; each count is of sessions that did the step at least once (Shopify's session flags), so rates are session-to-session";
const PURCHASE_NOTE =
  "A session's purchase is seen only when Shopify's checkout records the sale: where the checkout completes off Shopify (GoKwik) the metric is refused, and orders ÷ sessions (website_conversion_rate) is the conversion to use";
const SPEED_NOTE =
  "Shopify's page speed is Largest Contentful Paint (load) and Interaction to Next Paint (taps), per page load — not the Pixel's full load time or add-to-cart tap latency; percentiles are median / p75 / p90 (no p95), and a window's figure is the page-load-weighted mean of the daily percentiles";

/** The redefined metrics, keyed by their fact_web_event name. */
export const SHOPIFY_SESSION_METRICS: Readonly<Record<string, Redefinition>> = {
  sessions: {
    formulaDescription:
      "SUM(sessions) from Shopify's own hourly session counts (native_session_funnel_hourly, segment_type='overall'), over the days the sessions cover",
    spec: { kind: "registry", fn: "shopify_sessions" },
    extraDimensions: [...TIME_DIMS, ...SEGMENT_DIMS],
    gotchas: [COVERAGE_NOTE, SUM_NOTE],
  },
  cart_sessions: {
    formulaDescription:
      "SUM(sessions_with_cart_additions) from Shopify's hourly session counts (segment_type='overall'), over the days the sessions cover",
    spec: { kind: "registry", fn: "shopify_cart_sessions" },
    extraDimensions: [...TIME_DIMS, ...SEGMENT_DIMS],
    gotchas: [COVERAGE_NOTE, SUM_NOTE],
  },
  checkout_sessions: {
    formulaDescription:
      "SUM(sessions_that_reached_checkout) from Shopify's hourly session counts (segment_type='overall'), over the days the sessions cover",
    spec: { kind: "registry", fn: "shopify_checkout_sessions" },
    extraDimensions: [...TIME_DIMS, ...SEGMENT_DIMS],
    gotchas: [
      COVERAGE_NOTE,
      SUM_NOTE,
      "A store whose checkout runs off Shopify's native checkout (GoKwik and similar) under-reports checkout sessions — read orders, not this, for completed purchases",
    ],
  },
  website_conversion_rate: {
    formulaDescription:
      "COUNT(DISTINCT order_id) from the orders ÷ SUM(sessions) from Shopify's hourly session counts × 100, both over the same session-covered days — orders, not Shopify's completed-checkout sessions, so an off-Shopify checkout still counts",
    spec: { kind: "registry", fn: "shopify_website_conversion_rate" },
    extraDimensions: TIME_DIMS,
    baselineRule: "vs the same metric over an earlier window inside the session coverage",
    gotchas: [COVERAGE_NOTE, SUM_NOTE],
  },
  cart_to_purchase_rate: {
    formulaDescription:
      "COUNT(DISTINCT order_id) from the orders ÷ SUM(sessions_with_cart_additions) from Shopify's hourly session counts × 100, over the same session-covered days",
    spec: { kind: "registry", fn: "shopify_cart_to_purchase_rate" },
    extraDimensions: TIME_DIMS,
    baselineRule: "vs the same metric over an earlier window inside the session coverage",
    gotchas: [COVERAGE_NOTE, SUM_NOTE, "orders carry no Shopify referrer, so this rate is never split by referrer / device / landing page — for channel quality use session_to_cart_rate by referrer_source"],
  },
  session_to_cart_rate: {
    formulaDescription:
      "SUM(sessions_with_cart_additions) ÷ SUM(sessions) × 100 from Shopify's own session counts — the share of sessions that add to cart; splits by referrer_source / device_type / landing_page_path (channel or page quality)",
    spec: { kind: "registry", fn: "shopify_session_to_cart_rate" },
    extraDimensions: [...TIME_DIMS, ...SEGMENT_DIMS],
    baselineRule: "vs the same metric over an earlier window inside the session coverage",
    gotchas: [COVERAGE_NOTE, SEGMENT_NOTE],
  },
  // 7-Oct-2026 — the Pixel-defined metrics Shopify's own session data answers (metrics/shopify_web.py)
  viewing_sessions: {
    formulaDescription:
      "SUM(sessions) of human sessions that viewed at least one product page (Shopify session flags), over the covered days",
    spec: { kind: "registry", fn: "shopify_viewing_sessions" },
    extraDimensions: TIME_DIMS,
    gotchas: [DETAIL_NOTE, FLAG_NOTE],
  },
  session_to_view_rate: {
    formulaDescription: "Sessions that viewed a product page ÷ all sessions × 100 (Shopify session flags)",
    spec: { kind: "registry", fn: "shopify_session_to_view_rate" },
    extraDimensions: TIME_DIMS,
    baselineRule: "vs the same metric over an earlier window inside the coverage",
    gotchas: [DETAIL_NOTE, FLAG_NOTE],
  },
  view_to_cart_rate: {
    formulaDescription:
      "Sessions that viewed a product AND added to cart ÷ sessions that viewed a product × 100 (Shopify session flags)",
    spec: { kind: "registry", fn: "shopify_view_to_cart_rate" },
    extraDimensions: TIME_DIMS,
    baselineRule: "vs the same metric over an earlier window inside the coverage",
    gotchas: [DETAIL_NOTE, FLAG_NOTE],
  },
  search_query_sessions: {
    formulaDescription:
      "Sessions that ran at least one storefront search (Shopify session flags) — the store's total; Shopify does not split search sessions by query",
    spec: { kind: "registry", fn: "shopify_search_query_sessions" },
    extraDimensions: TIME_DIMS,
    gotchas: [DETAIL_NOTE, FLAG_NOTE, "No split by search_query: which queries convert is not available from Shopify"],
  },
  search_to_cart_rate: {
    formulaDescription:
      "Sessions that searched AND added to cart ÷ sessions that searched × 100 — the store's total, not per query",
    spec: { kind: "registry", fn: "shopify_search_to_cart_rate" },
    extraDimensions: TIME_DIMS,
    gotchas: [DETAIL_NOTE, FLAG_NOTE, "No split by search_query"],
  },
  search_to_purchase_rate: {
    formulaDescription:
      "Sessions that searched AND completed checkout ÷ sessions that searched × 100 — the store's total, not per query",
    spec: { kind: "registry", fn: "shopify_search_to_purchase_rate" },
    extraDimensions: TIME_DIMS,
    gotchas: [DETAIL_NOTE, FLAG_NOTE, PURCHASE_NOTE, "No split by search_query"],
  },
  search_post_search_view_rate: {
    formulaDescription:
      "Sessions that clicked a search result ÷ sessions that searched × 100 (Shopify's search click rate, which includes bot sessions) — the nearest reading to a product view after a search, store total",
    spec: { kind: "registry", fn: "shopify_search_post_search_view_rate" },
    extraDimensions: TIME_DIMS,
    gotchas: [DETAIL_NOTE, "A click on a search result, not a product view later in the session; includes bot sessions; no split by search_query"],
  },
  journey_event_reach: {
    formulaDescription:
      "Sessions that did ALL the segment's events ÷ all sessions × 100 — filters=[{column:'event', value}] (up to 3, AND); events: product_view, collection_view, search_submitted, add_to_cart, checkout_start, purchase",
    spec: { kind: "registry", fn: "shopify_journey_event_reach" },
    gotchas: [
      DETAIL_NOTE,
      FLAG_NOTE,
      "No payment, failed-purchase or remove-from-cart events; a segment with purchase follows the purchase rule: " + PURCHASE_NOTE,
    ],
  },
  journey_event_purchase_rate: {
    formulaDescription:
      "Completed-checkout rate of sessions WITH the segment vs WITHOUT it (dimension contains_event) — filters=[{column:'event', value}] (up to 3, AND); an association, never a causal lift",
    spec: { kind: "registry", fn: "shopify_journey_event_purchase_rate" },
    extraDimensions: ["contains_event"],
    gotchas: [DETAIL_NOTE, FLAG_NOTE, PURCHASE_NOTE],
  },
  mobile_page_load_percentile: {
    formulaDescription:
      "Largest Contentful Paint in ms at filters=[{column:'percentile', value:'median'|'p75'|'p90'}] (default p75), from Shopify's web performance data; device_type splits mobile / desktop",
    spec: { kind: "registry", fn: "shopify_mobile_page_load_percentile" },
    extraDimensions: ["device_type", "event_date"],
    gotchas: [DETAIL_NOTE, SPEED_NOTE],
  },
  mobile_interaction_latency_percentile: {
    formulaDescription:
      "Interaction to Next Paint in ms at filters=[{column:'percentile', value:'median'|'p75'|'p90'}] (default p75), over every interaction, from Shopify's web performance data; device_type splits mobile / desktop",
    spec: { kind: "registry", fn: "shopify_mobile_interaction_latency_percentile" },
    extraDimensions: ["device_type", "event_date"],
    gotchas: [DETAIL_NOTE, SPEED_NOTE],
  },
  mobile_page_load_p75_by_period: {
    formulaDescription:
      "Largest Contentful Paint p75 (ms) as period rows — the mean of the daily p75 over each period (yesterday, last_7d_avg, last_30d_avg, ...); filter device_type for one device",
    spec: { kind: "registry", fn: "shopify_mobile_page_load_p75_by_period" },
    extraDimensions: ["period"],
    gotchas: [DETAIL_NOTE, SPEED_NOTE],
  },
  mobile_interaction_latency_median_by_period: {
    formulaDescription:
      "Interaction to Next Paint median (ms) as period rows — the mean of the daily medians over each period; filter device_type for one device",
    spec: { kind: "registry", fn: "shopify_mobile_interaction_latency_median_by_period" },
    extraDimensions: ["period"],
    gotchas: [DETAIL_NOTE, SPEED_NOTE],
  },
  unique_clients: {
    formulaDescription:
      "Distinct human visitors (Shopify online_store_visitors) for one day (dimension event_date) or over a trailing 7 / 14 / 28 / 30 / 90-day window ending the last whole day — a distinct count, never summed across days",
    spec: { kind: "registry", fn: "shopify_unique_clients" },
    extraDimensions: ["event_date"],
    gotchas: [
      "Only those windows exist: a calendar month or any other span is refused rather than summed (a visitor on two days is one visitor)",
    ],
  },
};

export const SHOPIFY_IDENTITY_TABLE = "fact_order_line";

const IDENTITY_NOTE =
  "Three terms, not the Pixel identity's four: Shopify cannot count purchasing sessions where the checkout completes off Shopify (GoKwik), and with conversion read as orders ÷ sessions the orders-per-purchasing-session term is 1 by construction. Conversion's actual / baseline are RAW fractions (0.0233 = 2.33%). The window ends on the last day the sessions cover; the baseline is the 28 days before it, clamped to the coverage";

/**
 * Why net sales moved (20-Nov-2026): the Web Flow RCA tile's L0 identity,
 * keyed by its fact_order_line name, read from Shopify sessions and the orders
 * (metrics/shopify_sessions.py) — so the tile and Ask read one computation.
 */
export const SHOPIFY_IDENTITY_METRICS: Readonly<Record<string, Redefinition>> = {
  net_sales_identity: {
    formulaDescription:
      "The Web Flow 'Why net sales moved' table: online net sales = sessions × website conversion (orders ÷ sessions) × online AOV — for each term the actual and baseline value and its ₹ contribution, a log-mean (Divisia) split that sums exactly to the gap, plus totalActual / totalBaseline / gap and the window used. date_range.lastNDays picks the actual window (default 7, 1 = the last covered day); baseline = the 28 days before it, sessions scaled to the window's length",
    spec: { kind: "registry", fn: "shopify_net_sales_identity" },
    gotchas: [IDENTITY_NOTE],
  },
  net_sales_gap_contribution: {
    formulaDescription:
      "Each term's ₹ share of the online net sales gap vs the trailing 28 days — sessions, website conversion (orders ÷ sessions), online AOV; dimension=['term'] gives the three rows (they sum exactly to the gap), no dimension the gap itself. Same window as net_sales_identity",
    spec: { kind: "registry", fn: "shopify_net_sales_gap_contribution" },
    gotchas: [IDENTITY_NOTE],
  },
};

/**
 * The layer with the five session metrics read from Shopify's session counts.
 * Legacy (no brand) returns `base` itself. A redefined metric loses the
 * Pixel-only declarations that would send RCA or the anomaly gate to a Pixel
 * stage or a device slice this data does not have (drivers, anomalyProfile,
 * rcaProxies, alertPolicies); its name, display name and unit stay.
 */
export function applyShopifySessions(base: SemanticLayer, brand: LoadedBrand | null): SemanticLayer {
  if (!brand) return base;
  const table = base.tables[SHOPIFY_SESSION_TABLE];
  if (!table) return base;
  const metrics = table.metrics.map((m) => {
    const r = SHOPIFY_SESSION_METRICS[m.name];
    if (!r) return m;
    const { drivers: _d, anomalyProfile: _a, rcaProxies: _r, alertPolicies: _p, ...keep } = m;
    return { ...keep, ...r } as MetricDef;
  });
  // The table's anomaly profile slices by device_type / utm_source — Pixel columns.
  const { anomalyProfile: _tableProfile, ...tableKeep } = table;
  // The net-sales identity lives on fact_order_line; its other metrics stay as they are.
  const orders = base.tables[SHOPIFY_IDENTITY_TABLE];
  const identity: Record<string, TableDef> = {};
  if (orders) {
    identity[SHOPIFY_IDENTITY_TABLE] = {
      ...orders,
      metrics: orders.metrics.map((m) => {
        const r = SHOPIFY_IDENTITY_METRICS[m.name];
        return r ? ({ ...m, ...r } as MetricDef) : m;
      }),
    };
  }
  return {
    ...base,
    tables: {
      ...base.tables,
      ...identity,
      [SHOPIFY_SESSION_TABLE]: {
        ...tableKeep,
        description: TABLE_DESCRIPTION,
        useWhen: TABLE_USE_WHEN,
        // device_type, utm_source, page_type… are Pixel columns; the session
        // counts carry none (the five metrics take dimension=['event_date']).
        dimensions: [],
        gotchas: [COVERAGE_NOTE, SUM_NOTE, SEGMENT_NOTE],
        sampleQuestions: [
          "What was our website conversion rate last week?",
          "How many sessions did the site get yesterday?",
          "How has our conversion rate moved month by month this year?",
          "Which traffic sources bring the most sessions, and which add to cart most often?",
          "Which landing pages get the most sessions?",
        ],
        metrics,
      },
    },
  };
}
