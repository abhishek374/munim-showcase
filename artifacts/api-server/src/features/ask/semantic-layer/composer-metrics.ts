/**
 * B9 (7-Oct-2026): the measures Ask's composer kept HAND-WRITING as custom
 * formulas, registered so the planner takes them by name.
 *
 * Claude outputs/planner-variance/readout.md §2: the composer fails a custom
 * formula 0–3 times, then either salvages it or falls back to a registry metric
 * that measures something else (J5 B: lifetime spend for a 60-day question).
 * accuracy-report/report.txt names the questions (J5, J13, J9, J11, J3, s7,
 * s2). The model case is repeat_customer_count_share (fix 2, 7aa20ad7): s4 went
 * from PARTIAL to EXACT the moment it existed.
 *
 *   customer_facts  spend_per_customer_60d        J5  60-day spend per customer by first-order code (no-code baseline row)
 *                   repeat_rate_by_first_product  J3  repeat rate by first-order product, min 30 customers
 *                   repeat_order_unit_share       J13 a product's units in repeat orders vs first orders
 *   order_lines     aov_basket_mix                J9  "socks only" vs "socks + DIY kit" orders
 *   product_facts   days_to_n_units               J11 days from launch to the first N units
 *   v4_trading_day  peak_week                     s7  best 7 days and best Mon–Sun week in a period
 *   order_facts     + sales_channel dimension     s2  Shopify channel (Online Store, GoKwik checkout, …)
 *
 * Every number is the data service's registry function (metrics/first_order.py,
 * launch_pace.py, peak_week.py, basket.py) — one computation; the composer and
 * the planner read the same rows.
 *
 * Brand mode only, like customer-return.ts and shopify-metrics.ts: legacy (the
 * demo) returns `base` itself, so its planner prompt, SEMANTIC.md, the Python
 * schema parser and the goldens stay byte-identical. The capability gate then
 * decides availability: a brand contract that predates these metrics gives
 * each one its sibling's status (capability-gate.ts SIBLING_DERIVED).
 */
import type { LoadedBrand } from "../../../lib/brand-profile.js";
import type { ColumnDef, MetricDef, SemanticLayer, TableDef } from "./schema.js";

const reg = (fn: string) => ({ kind: "registry" as const, fn });

// ── customer_facts ───────────────────────────────────────────────────────────
export const SPEND_PER_CUSTOMER_60D: MetricDef = {
  name: "spend_per_customer_60d",
  displayName: "Spend per Customer, First 60 Days (₹)",
  formulaDescription:
    "Net sales (ex tax, before returns) per customer over their FIRST order and every order within 60 calendar days of it, averaged over the customers of each first-order group — default the first order's discount code (dimension first_order_discount_code; also first_order_utm_source / first_order_category / first_order_has_discount_code). The customers whose first order had NO code are a row of their own, '(no code)', is_baseline: true — the baseline a 'best code' answer compares against. Rows: customers, value (₹ per customer, all the group's customers), customers_full_60d and value_full_60d (only customers watched the whole 60 days — the like-for-like figure), avg_first_order_net (how much is the first basket alone), second_order_60d (customers with a second order inside the 60 days), total_net_60d. Ranked by value; groups under 10 customers are left out (groups_below_min_base; filter {column: 'min_customers', op: 'gte', value: N} to change the base). dateRange = customers acquired in the window.",
  unit: "₹",
  baselineRule: "The '(no code)' row of the same call: customers whose first order used no code",
  spec: reg("spend_per_customer_60d"),
  gotchas: [
    "PER CUSTOMER, not a total: rank codes by value (₹ per customer); total_net_60d is the code's size, never its quality",
    "a group acquired recently has had less than 60 days (customers_full_60d < customers): its value counts only the days so far — compare value_full_60d where both groups have it, and say when a code has no customer watched 60 days yet",
    "avg_first_order_net beside value shows how much of the 60 days is the first basket alone (a code with a minimum order value lifts the first order, not loyalty)",
  ],
};

export const REPEAT_RATE_BY_FIRST_PRODUCT: MetricDef = {
  name: "repeat_rate_by_first_product",
  displayName: "Repeat Rate by First-Order Product (%)",
  formulaDescription:
    "Of the customers whose FIRST order held the product (a customer counts once for each distinct product title in their first order), the % who ever placed a second order — by product_title. Rows: customers, repeat_customers, value (%), customers_full_60d / repeat_60d / repeat_rate_60d (second order within 60 days, among customers watched 60 days) and store_repeat_rate (every customer acquired in the window: the baseline). Ranked by value; products with fewer than 30 first-order customers are left out (products_below_min_base; filter {column: 'min_customers', op: 'gte', value: N} when the question names another minimum). dateRange = customers acquired in the window; filter product_title / category to one product or category.",
  unit: "%",
  baselineRule: "store_repeat_rate on every row: all customers acquired in the same window",
  spec: reg("repeat_rate_by_first_product"),
  extraDimensions: ["product_title"],
  gotchas: [
    "lifetime repeat (ever came back) — a product sold mostly to RECENT first-time buyers reads low because they have had less time; repeat_rate_60d over customers watched 60 days is the like-for-like reading",
    "the minimum base IS the definition: never crown a product from fewer customers than min_customers",
  ],
};

export const REPEAT_ORDER_UNIT_SHARE: MetricDef = {
  name: "repeat_order_unit_share",
  displayName: "Units Sold in Repeat Orders (%)",
  formulaDescription:
    "Of a product's units sold in the window, the % that went into customers' REPEAT (2nd or later) orders — by product_title (or category). Low = sells mostly to first-time buyers, high = mostly to repeat buyers. Rows: units, repeat_order_units, first_order_units, guest_units (orders with no customer id), value (%), first_order_unit_pct, store_value (the store-wide share: the baseline) and leans ('repeat' above it, 'first-time' at or below). Ranked most repeat-heavy first, so the most first-time-heavy products are the END of the list — name both ends. Products under 100 units are left out (products_below_min_units; filter {column: 'min_units', op: 'gte', value: N} — lower it for a short window).",
  unit: "%",
  baselineRule: "store_value on every row: the store-wide share of units in repeat orders",
  spec: reg("repeat_order_unit_share"),
  extraDimensions: ["product_title", "category"],
  gotchas: [
    "a share of UNITS, not of sales or customers; quote units beside each share so a small product is read as small",
  ],
};

// ── product_facts ────────────────────────────────────────────────────────────
export const DAYS_TO_N_UNITS: MetricDef = {
  name: "days_to_n_units",
  displayName: "Days from Launch to N Units",
  formulaDescription:
    "Per product title launched in the window (dateRange filters the launch day; '…launched in the last 90 days' = {lastNDays: 90}): calendar days from the launch to the first day its running units reach N — N = filter {column: 'n_units', op: 'eq', value: N}, default 100. The launch is product_facts' own: the title's FIRST SALE in the data we have (never the listing date). Rows, fastest first: product_title, launch_date (the first sale), reached_on, value (days), units_to_date, plus launches_in_window and not_reached (launches that have not reached N yet). Launches before the history began are left out.",
  unit: "days",
  baselineRule: "The other launches of the same window (the rows themselves)",
  spec: reg("days_to_n_units"),
  gotchas: [
    "the days count from the title's first sale in the data we have, not from its listing date",
    "a product re-listed under an existing title is not a launch: it shares the title's launch day (product_facts)",
  ],
};

// ── order_lines ──────────────────────────────────────────────────────────────
export const AOV_BASKET_MIX: MetricDef = {
  name: "aov_basket_mix",
  displayName: "Order Value: X Alone vs X with Y (₹)",
  formulaDescription:
    "Orders holding the ANCHOR — filter (list it FIRST) {column: 'category', op: 'eq', value: X} or {column: 'product_title', op: 'eq', value: X}, required — split by what else they hold: 'X only' (every line is X), 'X + Y' (X and the PARTNER — filter with_category or with_product_title, op eq — possibly with more), 'X + other, no Y' and 'X + anything else'. Without a partner the rows are 'X only' and 'X + anything else'. Each row: group, orders, avg_order_net_sales (₹ net per order, ex tax), avg_units, value; the mixed rows carry difference_inr / difference_pct vs 'X only' (signed) and gap_inr / gap_pct with mix_orders_are ('larger' / 'smaller'). Use it for 'X-only orders vs X + Y orders' and 'how much more is the order worth when X comes with Y'; find Y first with category_co_occurrence. Window: the dateRange, else all history.",
  unit: "₹",
  baselineRule: "The 'X only' row of the same call",
  // B8 (reading-lines.ts comparisonReadingLine): {anchor} is the call's first eq filter that is not a partner;
  // {partner|…} the with_category / with_product_title filter, else the words after the bar (retest-b9 J9)
  comparison: "orders holding only {anchor} against orders holding {anchor} with {partner|anything else}",
  spec: reg("aov_basket_mix"),
  gotchas: [
    "DIFFERENT from aov_with_category, which compares orders WITH X against orders WITHOUT X — 'X only vs X + Y' is this metric",
  ],
};

// ── v4_trading_day ───────────────────────────────────────────────────────────
export const PEAK_WEEK: MetricDef = {
  name: "peak_week",
  displayName: "Peak Week (₹)",
  formulaDescription:
    "The best week in the period (the dateRange — 'in August' = {start: '<year>-08-01', end: '<year>-08-31'} of the year the data's latest day is in, unless the question names another year), in BOTH readings, each wholly inside the period: best_7_days (the best 7 consecutive days) and best_mon_sun_week (the best Monday–Sunday calendar week). Each row: reading, start, end, value (net sales over those 7 days), net_sales, orders, units, weeks_compared, runner_up_start / runner_up_value, period_avg_week (the period's mean 7-day total: the baseline). Ranked by net sales; filter {column: 'rank_by', op: 'eq', value: 'orders' | 'units'} for another measure; store_id filters to stores.",
  unit: "₹",
  baselineRule: "period_avg_week on every row: the period's mean 7-day total",
  spec: reg("peak_week"),
  gotchas: [
    "give the reading: 'peak week' is the best Mon–Sun week unless the question means any 7 days; quote both when they differ",
  ],
};

// ── order_facts: the order's Shopify sales channel ───────────────────────────
const SALES_CHANNEL_COLUMN: ColumnDef = {
  name: "sales_channel",
  type: "string",
  meaning:
    "The order's Shopify sales channel as the export names it (Online Store, GoKwik checkout, Draft Orders, Point of Sale, …) — fact_order.sales_channel; NULL when the order is not in fact_order",
};
const WEB_CHANNEL =
  "'web channel' / 'website' / 'online store' in a question is the Online Store channel: filter or group by sales_channel (values as stored: 'Online Store' = Shopify's own web checkout, 'GoKwik checkout' = the GoKwik checkout app, 'Draft Orders', …) — the same reading as fact_order (close-context CHANNELS). When another checkout app takes most storefront orders, give the Online Store figure, say how many orders it covers and give the all-orders figure beside it. Never read store_id 'web' (every online order) as the Online Store channel";

const CUSTOMER_FACTS_METRICS = [SPEND_PER_CUSTOMER_60D, REPEAT_RATE_BY_FIRST_PRODUCT, REPEAT_ORDER_UNIT_SHARE];

/** Every metric this overlay adds, by table (check-metric-registry.ts reads it). */
export const COMPOSER_METRICS: Readonly<Record<string, readonly MetricDef[]>> = {
  customer_facts: CUSTOMER_FACTS_METRICS,
  product_facts: [DAYS_TO_N_UNITS],
  order_lines: [AOV_BASKET_MIX],
  v4_trading_day: [PEAK_WEEK],
};

const SAMPLES: Readonly<Record<string, string[]>> = {
  customer_facts: [
    "Which discount code brings customers who spend the most in their first 60 days?",
    "Which first-order product turns customers into repeat buyers most often?",
    "Which products sell mostly to first-time customers, and which mostly to repeat customers?",
  ],
  product_facts: ["Which products launched in the last 90 days reached 100 units fastest?"],
  order_lines: ["How much more is a socks + DIY kit order worth than a socks-only order?"],
  v4_trading_day: ["Which was our peak week in August?"],
};

// customer_facts' base gotcha told the planner to hand-write the first-product
// repeat rate as a custom query; in brand mode it is a metric now.
const FIRST_PRODUCT_GOTCHA = "no product here: a customer's FIRST-ORDER PRODUCT";
const FIRST_PRODUCT_NOW =
  "no product column here: a customer's FIRST-ORDER PRODUCT is repeat_rate_by_first_product (repeat rate by first product, min 30 customers); a product's units to first-time vs repeat buyers is repeat_order_unit_share; 60-day spend per customer by first-order code is spend_per_customer_60d. Never join customer_facts to dim_sku";

function addMetrics(table: TableDef, metrics: readonly MetricDef[], samples: string[]): TableDef {
  const have = new Set(table.metrics.map((m) => m.name));
  return {
    ...table,
    metrics: [...table.metrics, ...metrics.filter((m) => !have.has(m.name)).map((m) => structuredClone(m))],
    sampleQuestions: [...(table.sampleQuestions ?? []), ...samples.filter((q) => !(table.sampleQuestions ?? []).includes(q))],
  };
}

/** The base layer plus the B9 metrics and the order channel; legacy (no brand) returns `base` itself. */
export function applyComposerMetrics(base: SemanticLayer, brand: LoadedBrand | null): SemanticLayer {
  if (!brand) return base;
  const tables = { ...base.tables };
  for (const [name, metrics] of Object.entries(COMPOSER_METRICS)) {
    const t = tables[name];
    if (t) tables[name] = addMetrics(t, metrics, SAMPLES[name] ?? []);
  }
  const cf = tables.customer_facts;
  if (cf) {
    tables.customer_facts = {
      ...cf,
      gotchas: (cf.gotchas ?? []).map((g) => (g.startsWith(FIRST_PRODUCT_GOTCHA) ? FIRST_PRODUCT_NOW : g)),
    };
  }
  const of = tables.order_facts;
  if (of && !of.columns.some((c) => c.name === "sales_channel")) {
    tables.order_facts = {
      ...of,
      useWhen: `${of.useWhen} AOV / orders by Shopify sales channel: group by sales_channel.`,
      dimensions: [...of.dimensions, "sales_channel"],
      columns: [...of.columns, { ...SALES_CHANNEL_COLUMN }],
      gotchas: [...(of.gotchas ?? []), WEB_CHANNEL],
      sampleQuestions: [...(of.sampleQuestions ?? []), "What is our AOV on the web channel in the last 30 days?"],
    };
  }
  const fo = tables.fact_order;
  if (fo && !(fo.gotchas ?? []).includes(WEB_CHANNEL)) tables.fact_order = { ...fo, gotchas: [...(fo.gotchas ?? []), WEB_CHANNEL] };
  return { ...base, tables };
}
