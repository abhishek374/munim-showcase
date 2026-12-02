/**
 * Shopify-comparable metrics for a brand folder (4-Oct-2026) — the numbers a
 * Shopify merchant reads in their own admin, defined as Shopify defines them
 * wherever Shopify has a definition, every difference stated on the metric.
 *
 *   fact_order            NEW table: Shopify's Total sales breakdown (gross
 *                         sales, discounts, returns, net sales, shipping
 *                         charges, taxes, total sales), COD vs prepaid, sales
 *                         channel, free shipping, the order-cohort return rate,
 *                         returning customer rate and weekly new / returning
 *                         customer counts
 *   fact_order_discount   NEW table: discount codes for the fraud watch (codes
 *                         used and NEW codes per day), orders and value by kind
 *   fact_returns          + returned_units, product_unit_return_rate
 *   sales_sku_day         + abc_net_sales, abc_sku_count (Shopify's ABC grade)
 *   fact_order_line       + cost_coverage, net_sales_with_cost, net_sales_without_cost
 *
 * The data: the d2c exporter's fact_order / fact_order_discount and
 * fact_returns.refund_tax_inr (d2c docs/architecture/munim-export.md); the
 * functions: data-service metrics/shopify_sales.py (METRICS.md "Shopify sales,
 * orders, customers and codes"). The metric keys a board tile names are listed
 * in d2c .agents/specs/shopify-metrics-keys.md.
 *
 * Brand mode only, like customer-return.ts and shopify-sessions.ts: the legacy
 * universe has no order-grain fact, so legacy mode returns `base` itself and
 * the legacy planner prompt, SEMANTIC.md and the Python schema parser stay
 * byte-identical. The capability gate (capability-gate.ts) then hides any of
 * these the brand's capabilities.json does not list as yes / partial.
 *
 * STILL SETTLING: every function reports `settlingFrom` / `settling` in
 * meta.window and on each dated row (capabilities.json freshness.settling_from,
 * d2c's per-tenant orders settling window, 15 days by default). An answer or a
 * tile marks those days "still settling", never final.
 */
import type { LoadedBrand } from "../../../lib/brand-profile.js";
import type { ColumnDef, MetricDef, SemanticLayer, TableDef } from "./schema.js";

const SHOPIFY_REPORTS = "https://help.shopify.com/en/manual/reports-and-analytics/shopify-reports/report-types/default-reports/";
const SHOPIFYQL = "https://shopify.dev/docs/api/shopifyql/2026-10/schemas";
const RETURNING_RATE_SRC = "https://community.shopify.com/t/how-is-the-returning-customer-rate-calculated-in-analytics/217973";

const SETTLING =
  "Days from capabilities.json freshness.settling_from on (the store's orders settling window, 15 days unless the tenant sets another) may still change — a late refund, cancellation or edit re-lands an order. The result carries settling: true on those rows and in meta.window; say 'still settling' for them, never present them as final";
const BREAKDOWN_DIMS = "Dimensions: date, week, month (the period each component is dated in), sales_channel, payment_method; filters: sales_channel, payment_method (eq / in)";

const reg = (fn: string) => ({ kind: "registry" as const, fn });
const simple = (table: string, aggregation: "SUM" | "COUNT_DISTINCT", column: string, filters?: { column: string; op: "eq"; value: string | boolean }[]) =>
  ({ kind: "simple" as const, table, aggregation, column, ...(filters ? { filters } : {}) });

// ── fact_order ────────────────────────────────────────────────────────────────
const ORDER_COLUMNS: ColumnDef[] = [
  { name: "order_id", type: "string", meaning: "Shopify order id — one row per counted order (not test, not cancelled), the same orders fact_order_line holds" },
  { name: "order_date", type: "date", meaning: "The order's shop-local day" },
  { name: "order_created_at", type: "date", meaning: "The order's shop-local timestamp" },
  { name: "customer_id", type: "string", meaning: "Shopify customer id; NULL for a guest checkout" },
  { name: "sales_channel", type: "string", meaning: "Shopify's sales channel that created the order (sourceName mapped to a name: Online Store, GoKwik checkout, Draft Orders, Point of Sale, 'App <id>' for an app not yet named)" },
  { name: "source_name", type: "string", meaning: "Shopify's raw sourceName (web, pos, shopify_draft_order, an app's id)" },
  { name: "payment_method", type: "enum", meaning: "cod when any payment gateway is cash on delivery, else prepaid", enumValues: ["cod", "prepaid"] },
  { name: "payment_gateway", type: "string", meaning: "The order's first payment gateway as Shopify names it (Gokwik UPI, PhonePe PG, …)" },
  { name: "units", type: "number", meaning: "Units ordered (before refunds)" },
  { name: "gross_sales_inr", type: "number", meaning: "Line price × quantity before discounts, ex tax, INR" },
  { name: "discount_inr", type: "number", meaning: "Line and order-level discounts, ex tax, INR (shipping discounts are inside shipping_inr)" },
  { name: "net_sales_inr", type: "number", meaning: "gross − discounts, ex tax, before returns, INR — Munim's net sales; the sum of the order's fact_order_line rows" },
  { name: "shipping_inr", type: "number", meaning: "Shipping charged after shipping discounts, ex tax, INR (0 = free shipping)" },
  { name: "shipping_discount_inr", type: "number", meaning: "Discounts applied to shipping, INR" },
  { name: "tax_inr", type: "number", meaning: "All tax on the order — lines and shipping — INR" },
  { name: "total_sales_inr", type: "number", meaning: "net_sales_inr + shipping_inr + tax_inr — what the customer paid at the order (Shopify's order total), before any refund" },
  { name: "has_shipping", type: "boolean", meaning: "The order has a shipping line (false for a digital / gift-card-only order)" },
  { name: "is_free_shipping", type: "boolean", meaning: "The order has a shipping line and paid 0 for shipping" },
  { name: "gift_card_only", type: "boolean", meaning: "Every line of the order is a gift card" },
  { name: "discount_code", type: "string", meaning: "The order's first discount code (NULL when none)" },
];

const BREAKDOWN_GOTCHAS = [
  SETTLING,
  "Each component is dated as Shopify dates it: sales, discounts, shipping and tax on the ORDER day; returns and the tax refunded with them on the REFUND day — so a day's returns belong to earlier days' orders",
  "net_sales is Munim's net sales (gross − discounts, BEFORE returns) — the figure every Munim board shows; Shopify's own 'Net sales' line is net_sales − returns. Never subtract returns from net_sales yourself and call it net sales: show returns beside it",
  "Cancelled and test orders are dropped from every component (Shopify keeps a cancelled order's sale and books the cancellation as a reversal on the cancel day, so Shopify's gross sales read higher by the cancelled orders)",
  "Shipping refunds are not netted from shipping charges (the export has no per-refund shipping amount)",
];

function bd(name: string, displayName: string, fn: string, formula: string, gotchas: string[] = []): MetricDef {
  return {
    name,
    displayName,
    formulaDescription: `${formula} ${BREAKDOWN_DIMS}. Shopify: Total sales breakdown (${SHOPIFY_REPORTS} → Sales reports / Finance summary; ShopifyQL sales schema ${SHOPIFYQL}).`,
    unit: "INR",
    baselineRule: "vs the same window one period earlier",
    spec: reg(fn),
    extraDimensions: ["date"],
    gotchas,
  };
}

const ORDER_METRICS: MetricDef[] = [
  bd("gross_sales", "Gross Sales (₹)", "shopify_gross_sales",
    "SUM(gross_sales_inr) by order day: line price × quantity before discounts, ex tax. Same as v4_trading_day.gross_sales for the same days. Shopify's Gross sales; differs only by cancelled orders (dropped here, reversed later in Shopify)."),
  bd("discounts", "Discounts (₹)", "shopify_discounts",
    "SUM(discount_inr) by order day: line and order-level discounts, ex tax. Shopify's Discounts (shown there as a negative); shipping discounts are inside shipping charges, as in Shopify."),
  bd("returns", "Returns (₹)", "shopify_returns",
    "SUM(fact_returns.refund_value_inr) by REFUND day: the ex-tax value of refunded lines on counted orders — Shopify's Returns (sales reversals of returned / refunded items), dated when the refund happens. Includes orders GoKwik refunded itself (tagged Refund_credited, no Shopify refund): the whole order's net value, dated on the order's last update, fact_returns.source = 'GoKwik' (older exports: 'GoKwik tag'). Equals fact_returns.return_value_inr for the same window. A MATURING column: it sits beside net sales and is small; days inside the settling window are flagged settling.",
    ["Returns here are refunds of order lines, whether or not the goods came back (Shopify's 'returns' line counts the same refunds); Shopify's cancellations and order edits are not here because cancelled orders are dropped from sales instead"]),
  bd("net_sales", "Net Sales (₹)", "shopify_net_sales",
    "SUM(net_sales_inr) by order day: gross − discounts, ex tax, BEFORE returns — Munim's net sales, equal to v4_trading_day.net_sales. DIFFERENT from Shopify's 'Net sales' (gross − discounts − returns): Munim keeps returns as their own column (the founder's rule, 4-Oct-2026: no net-sales-after-returns metric)."),
  bd("shipping_charges", "Shipping Charges (₹)", "shopify_shipping_charges",
    "SUM(shipping_inr) by order day: shipping charged after shipping discounts, ex tax. Shopify's Shipping charges, except that shipping refunds are not netted."),
  bd("taxes", "Taxes (₹)", "shopify_taxes",
    "SUM(tax_inr) by order day − SUM(fact_returns.refund_tax_inr) by refund day: tax charged on lines and shipping, less tax refunded. Shopify's Taxes. Munim's other sales figures are all ex tax; this is the only tax figure."),
  bd("total_sales", "Total Sales (₹)", "shopify_total_sales",
    "gross sales − discounts − returns + shipping charges + taxes, each dated as above — Shopify's Total sales. It subtracts returns because Shopify's total sales does; for the sales figure Munim boards show, use net_sales."),
  {
    name: "sales_breakdown",
    displayName: "Total Sales Breakdown",
    formulaDescription: `Shopify's Total sales breakdown as ONE call: rows (component, value) for gross_sales, discounts, returns, net_sales, shipping_charges, taxes, total_sales, in that waterfall order, each computed as the metric of the same name. Add date / week / month / sales_channel / payment_method as a dimension for one waterfall per period or channel. Shopify: ${SHOPIFY_REPORTS} → Sales reports (Total sales breakdown), Finance summary.`,
    unit: "INR",
    baselineRule: "vs the same window one period earlier, component by component",
    spec: reg("shopify_sales_breakdown"),
    extraDimensions: ["component", "date"],
    gotchas: BREAKDOWN_GOTCHAS,
  },
  {
    name: "orders",
    displayName: "Orders",
    formulaDescription: "COUNT(DISTINCT order_id) by order day — the same orders as fact_order_line.orders. Group by payment_method for COD vs prepaid, sales_channel for sales by channel.",
    unit: "orders",
    baselineRule: "vs weekday-matched trailing period",
    spec: simple("fact_order", "COUNT_DISTINCT", "order_id"),
    // an order belongs to one day: the distinct count adds up across days (default-comparison.ts)
    defaultComparison: "additive",
    productProxies: [
      {
        table: "sales_sku_day",
        metric: "sku_units",
        dimensions: ["category_std", "product_title"],
        note: "units sold by category and product (an order can hold several products, so these are units, not orders)",
        levers: {
          units: { table: "sales_sku_day", metric: "sku_units" },
          value: { table: "sales_sku_day", metric: "sku_net_sales" },
          demand: { table: "fact_order_line", metric: "orders", by: "first_order_utm_source" },
        },
      },
    ],
  },
  {
    name: "order_net_sales",
    displayName: "Net Sales by Payment Method / Channel (₹)",
    formulaDescription: "SUM(net_sales_inr) by order day — the plain declarative net sales (equal to net_sales), for any fact_order dimension: payment_method (COD vs prepaid), sales_channel (Shopify's 'Net sales by sales channel', before returns), payment_gateway, is_free_shipping.",
    unit: "INR",
    baselineRule: "vs weekday-matched trailing period",
    spec: simple("fact_order", "SUM", "net_sales_inr"),
    productProxies: [
      {
        table: "sales_sku_day",
        metric: "sku_net_sales",
        dimensions: ["category_std", "product_title"],
        note: "net sales by category and product (the same sales, at product grain)",
        levers: {
          units: { table: "sales_sku_day", metric: "sku_units" },
          value: { table: "sales_sku_day", metric: "sku_net_sales" },
          demand: { table: "fact_order_line", metric: "orders", by: "first_order_utm_source" },
        },
      },
    ],
  },
  {
    name: "aov",
    displayName: "Average Order Value (₹)",
    formulaDescription: "SUM(net_sales_inr) ÷ COUNT(DISTINCT order_id): net sales ex tax per order. Group by payment_method for COD vs prepaid AOV. Shopify's AOV is (gross − discounts) ÷ orders, i.e. the same before returns.",
    unit: "INR",
    baselineRule: "vs weekday-matched trailing period",
    spec: {
      kind: "ratio",
      numerator: simple("fact_order", "SUM", "net_sales_inr"),
      denominator: simple("fact_order", "COUNT_DISTINCT", "order_id"),
    },
  },
  {
    name: "order_share",
    displayName: "Share of Orders (%)",
    formulaDescription: `Each payment method's (COD vs prepaid) or sales channel's orders ÷ all orders in the window × 100. Needs exactly one of payment_method / sales_channel as a dimension (add date, week or month for the share within each period). Rows also carry orders, net_sales, net_sales_share_pct and aov. Shopify: Finance reports → Net payments by method (${SHOPIFY_REPORTS}); Shopify splits payments, this splits orders.`,
    unit: "%",
    baselineRule: "vs the same window one period earlier",
    spec: reg("shopify_order_share"),
    extraDimensions: ["date"],
    gotchas: ["payment_method is cod when ANY gateway on the order is cash on delivery; a store that takes no COD reads 100% prepaid — say so rather than reporting a COD share of 0 as a finding"],
  },
  {
    name: "order_return_rate",
    displayName: "Order Return Rate (%)",
    formulaDescription: "Of the orders PLACED in the window (by order day), the share with at least one refunded line so far × 100 — an order cohort. Group by payment_method for the COD vs prepaid return rate, sales_channel, or date / week / month. Rows carry orders, returned_orders, returned_value_inr. DIFFERENT from fact_returns.return_rate (orders with a return logged in the window ÷ orders placed in it) and from product_unit_return_rate (units).",
    unit: "%",
    baselineRule: "vs an earlier window whose orders have finished settling",
    spec: reg("shopify_order_return_rate"),
    extraDimensions: ["date"],
    gotchas: [
      "MATURING: orders inside the settling window have had less time to be refunded, so their rate is low and will rise (rows flag settling: true) — compare only windows whose orders have settled",
      SETTLING,
    ],
  },
  {
    name: "free_shipping_order_share",
    displayName: "Free-Shipping Share of Orders (%)",
    formulaDescription: "Orders that paid 0 for shipping ÷ orders with a shipping line × 100, by order day (gift-card-only and other no-shipping orders are left out of both sides). Group by order_date, sales_channel or payment_method. No Shopify report; Shopify's Shipping charges is shipping_charges.",
    unit: "%",
    baselineRule: "vs the same window one period earlier",
    spec: {
      kind: "ratio",
      scale: 100,
      numerator: simple("fact_order", "COUNT_DISTINCT", "order_id", [{ column: "is_free_shipping", op: "eq", value: true }]),
      denominator: simple("fact_order", "COUNT_DISTINCT", "order_id", [{ column: "has_shipping", op: "eq", value: true }]),
    },
  },
  {
    name: "returning_customer_rate",
    displayName: "Returning Customer Rate, Period (%)",
    formulaDescription: `Customers with an order in the period who had ordered before (an earlier order in the synced history) ÷ customers with an order in the period × 100 — Shopify's Returning customer rate (Overview / Customers reports, ${SHOPIFY_REPORTS}; formula ${RETURNING_RATE_SRC}). Group by week or month for the trend. Rows carry customers, returning_customers, first_time_customers. NOT customer_facts.repeat_rate, which is LIFETIME (customers with 2+ orders ÷ all customers ever).`,
    unit: "%",
    baselineRule: "vs the same period one step earlier",
    spec: reg("shopify_returning_customer_rate"),
    extraDimensions: ["date"],
    gotchas: [
      "Identified customers only: guest checkouts carry no customer id and are in neither side",
      "'Before' means in the order history synced from Shopify (history_from on each row): a customer whose earlier orders predate the sync reads as first-time — say so when quoting it",
      "Shopify divides by returning + first-time customers, so a customer whose first AND second orders both fall in the period counts in both; Munim counts each customer once (as returning). The rate reads slightly higher than Shopify's when that happens",
    ],
  },
  {
    name: "returning_customers",
    displayName: "Returning Customers (count)",
    formulaDescription: "COUNT(DISTINCT customer) with an order in the period that was not their first order in the synced history. Group by week for the weekly new vs returning counts (Saturday week-ending, Munim's week). Pair with first_time_customers; the two can add up to more than the period's customers (a customer new and back in the same week is in both).",
    unit: "customers",
    baselineRule: "vs the same period one step earlier",
    spec: reg("shopify_returning_customers"),
    extraDimensions: ["date"],
    gotchas: ["Identified customers only; 'before' = within the synced order history"],
  },
  {
    name: "first_time_customers",
    displayName: "First-Time Customers (count)",
    formulaDescription: "COUNT(DISTINCT customer) whose first order in the synced history falls in the period — Shopify's first-time customers. Group by week for weekly new customer counts. customer_cohorts.new_customers is the same rule on customer-days.",
    unit: "customers",
    baselineRule: "vs the same period one step earlier",
    spec: reg("shopify_first_time_customers"),
    extraDimensions: ["date"],
    gotchas: ["Identified customers only; 'first' = first within the synced order history"],
  },
];

const FACT_ORDER: TableDef = {
  name: "fact_order",
  layer: "raw",
  refresh: "hourly",
  description:
    "One row per Shopify order that counts as a sale (not test, not cancelled) — the order-level money Shopify's own reports use: gross sales, discounts and net sales (the sum of the order's lines, ex tax, tying out to fact_order_line), shipping charges, tax and the order total, plus the sales channel, payment method (COD / prepaid), customer and free-shipping flag. Written by the d2c exporter from Shopify's orders and shipping lines.",
  grain: "one row per order",
  useWhen:
    "Shopify's Total sales breakdown (gross sales, discounts, returns, net sales, shipping charges, taxes, total sales), COD vs prepaid (orders, share, net sales, AOV, return rate by payment_method), sales by Shopify sales channel, shipping charges and free-shipping share, the order-cohort return rate, Shopify's returning customer rate and weekly new vs returning customer counts. For product / SKU splits use fact_order_line or sales_sku_day; for refund reasons fact_returns.",
  gotchas: [
    "order_date is the day column; a dateRange filters order_date",
    "sales_channel here is Shopify's channel (Online Store, GoKwik checkout, …) — NOT fact_order_line.sales_channel, which is always 'online' (online vs physical store)",
    "A store that moved its checkout to an app (GoKwik) shows its orders moving from 'Online Store' to that app's channel from the go-live day: the same storefront, a different checkout — not a new source of demand",
    "Money is ex tax except tax_inr and total_sales_inr; total_sales_inr is the order total BEFORE refunds (the total_sales metric subtracts returns)",
    SETTLING,
  ],
  sampleQuestions: [
    "Show the total sales breakdown for last month",
    "What share of orders were COD last week, and how does their AOV compare with prepaid?",
    "What is our returning customer rate this month?",
    "Net sales by sales channel over the last 30 days",
  ],
  realSource: "data/v3/fact_order.parquet",
  dateColumn: "order_date",
  dimensions: ["order_date", "sales_channel", "source_name", "payment_method", "payment_gateway", "is_free_shipping", "has_shipping", "gift_card_only", "discount_code", "customer_id"],
  columns: ORDER_COLUMNS,
  metrics: ORDER_METRICS,
};

// ── fact_order_discount ──────────────────────────────────────────────────────
const DISCOUNT_COLUMNS: ColumnDef[] = [
  { name: "order_id", type: "string", meaning: "FK to fact_order.order_id" },
  { name: "order_date", type: "date", meaning: "The order's shop-local day" },
  { name: "discount_index", type: "number", meaning: "Shopify's index of the discount application on the order" },
  { name: "discount_type", type: "enum", meaning: "How the discount was applied: code (a customer entered it), automatic, manual (staff on a draft / edit), script", enumValues: ["code", "automatic", "manual", "script"] },
  { name: "discount_kind", type: "enum", meaning: "The owner's split: free_shipping (any shipping discount), manual, automatic, script, else a code's value type — percentage or fixed_amount", enumValues: ["percentage", "fixed_amount", "free_shipping", "manual", "automatic", "script"] },
  { name: "code", type: "string", meaning: "The code as entered (NULL for automatic / manual)" },
  { name: "code_key", type: "string", meaning: "The code upper-cased and trimmed — codes are case-insensitive at Shopify, so count codes on this" },
  { name: "title", type: "string", meaning: "The discount's title (an automatic / manual discount's name)" },
  { name: "value_type", type: "enum", meaning: "percentage or fixed_amount", enumValues: ["percentage", "fixed_amount"] },
  { name: "value", type: "number", meaning: "The discount's configured value (percent, or amount)" },
  { name: "target_type", type: "string", meaning: "line_item or shipping_line" },
  { name: "allocated_inr", type: "number", meaning: "Amount the discount took off this order as Shopify states it (tax included when prices include tax), INR" },
  { name: "allocated_ex_tax_inr", type: "number", meaning: "The same, ex tax — adds up to fact_order_line.discount_inr (plus shipping discounts); use this beside net sales" },
  { name: "allocated_to_lines_inr", type: "number", meaning: "Part of allocated_inr on product lines, INR" },
  { name: "allocated_to_shipping_inr", type: "number", meaning: "Part of allocated_inr on shipping, INR" },
  { name: "sales_channel", type: "string", meaning: "The order's Shopify sales channel (fact_order.sales_channel)" },
  { name: "payment_method", type: "enum", meaning: "The order's payment method", enumValues: ["cod", "prepaid"] },
];

const CODE_FILTER = [{ column: "discount_type", op: "eq" as const, value: "code" }];

const FACT_ORDER_DISCOUNT: TableDef = {
  name: "fact_order_discount",
  layer: "raw",
  refresh: "hourly",
  description:
    "One row per discount application on a counted Shopify order — codes, automatic discounts, manual (staff) discounts and shipping discounts — with its kind, code and the amount it took off. Written by the d2c exporter from Shopify's discount allocations (canonical order_discounts).",
  grain: "one row per order × discount application",
  useWhen:
    "Discount codes and discount types: how many distinct codes were used per day, how many codes were used for the FIRST time per day (the fraud watch: a burst of new codes is a leak), orders and discount value by kind (percentage, fixed amount, free shipping, manual, automatic) or by code. For the share of orders carrying a code use order_facts.discount_code_order_share; for total discounts beside sales use fact_order.discounts.",
  gotchas: [
    "Count codes on code_key (case-insensitive), never on code",
    "These are codes USED on orders. Codes CREATED in Shopify admin are not in the data (that needs Shopify's Discounts API, a scope the app does not have) — a code created and never used is invisible here",
    "An order can carry several discounts: SUM(allocated_*) is right, but COUNT(*) is applications, not orders — count orders with COUNT_DISTINCT order_id",
    "allocated_inr includes tax where prices include tax; use allocated_ex_tax_inr beside Munim's ex-tax sales",
  ],
  sampleQuestions: [
    "How many new discount codes were used each day this month?",
    "How many distinct codes were used per day over the last two weeks?",
    "Discount value by type last month",
  ],
  realSource: "data/v3/fact_order_discount.parquet",
  dateColumn: "order_date",
  dimensions: ["order_date", "discount_type", "discount_kind", "code_key", "value_type", "target_type", "sales_channel", "payment_method"],
  columns: DISCOUNT_COLUMNS,
  metrics: [
    {
      name: "codes_used",
      displayName: "Discount Codes Used (distinct)",
      formulaDescription: "COUNT(DISTINCT code_key) over discount_type = 'code' applications, by order day — group by order_date for codes used per day. Not additive across days: a window's distinct codes come from one call over the window.",
      unit: "codes",
      baselineRule: "vs the trailing 28 days' daily average (a swing is the fraud signal)",
      spec: simple("fact_order_discount", "COUNT_DISTINCT", "code_key", CODE_FILTER),
    },
    {
      name: "new_codes",
      displayName: "New Discount Codes (first used)",
      formulaDescription: "Codes (case-insensitive) whose FIRST use in the synced orders falls on each day / in the window — the fraud watch's 'codes added per day', read from orders. Dimensions: date, week, month; rows carry the codes themselves and history_from.",
      unit: "codes",
      baselineRule: "vs the trailing 28 days' daily average",
      spec: reg("shopify_new_discount_codes"),
      extraDimensions: ["date"],
      gotchas: [
        "'New' = first USED in the synced history, not created in Shopify admin (that count needs the Discounts API scope, which the app does not have); a code used before the history began reads as new on its first day in it (history_from)",
      ],
    },
    {
      name: "discount_orders",
      displayName: "Orders with a Discount",
      formulaDescription: "COUNT(DISTINCT order_id) of orders carrying a discount — group by discount_kind for orders by type (percentage, fixed_amount, free_shipping, manual, automatic), by code_key for orders per code. An order with two kinds is in both groups.",
      unit: "orders",
      baselineRule: "vs the same window one period earlier",
      spec: simple("fact_order_discount", "COUNT_DISTINCT", "order_id"),
    },
    {
      name: "discount_value",
      displayName: "Discount Value (₹)",
      formulaDescription: "SUM(allocated_ex_tax_inr): what discounts took off, ex tax — group by discount_kind for value by type, code_key for value per code (Shopify's Sales by discount code splits it the same way). Line discounts add up to fact_order.discounts; shipping discounts are extra (they sit inside shipping charges there).",
      unit: "INR",
      baselineRule: "vs the same window one period earlier",
      spec: simple("fact_order_discount", "SUM", "allocated_ex_tax_inr"),
    },
  ],
};

// ── additions to existing tables ─────────────────────────────────────────────
const RETURN_METRICS: MetricDef[] = [
  {
    name: "returned_units",
    displayName: "Returned Units",
    formulaDescription: "SUM(qty) of refunded order lines, by refund day — Shopify's returned quantity. Group by sku_id or reason_code.",
    unit: "units",
    baselineRule: "vs weekday-matched trailing period",
    spec: simple("fact_returns", "SUM", "qty"),
  },
  {
    name: "product_unit_return_rate",
    displayName: "Product Return Rate, Units (%)",
    formulaDescription: `Returned units (by refund day) ÷ units sold (by order day) × 100, by product — Shopify's returned quantity rate (Order reports → Top returned products / Reversed quantity rate, ${SHOPIFY_REPORTS}). Dimension: product_id (rows carry product_title), sku_id or category; rows also carry units_sold, returned_units, returned_value_inr, top_reasons ('reason (units)', top three) and reasons_recorded_pct. Ranked by returned units. Ungrouped: the store's unit return rate.`,
    unit: "%",
    baselineRule: "vs the store-wide unit return rate over the same window",
    spec: reg("shopify_product_unit_return_rate"),
    extraDimensions: ["product_id", "category"],
    gotchas: [
      "Each side on its own date, as Shopify's reports do: a product sold little in the window but refunded from older orders can read above 100% — say so; use a long window for a product's true rate",
      "Refunds count whether or not the goods came back (refund lines); Shopify's returned quantity since May 2026 counts physical returns only",
      "Reasons exist only when the store records returns in Shopify (Returns with a reason); reasons_recorded_pct says how much of the returned quantity has one — with none, every reason reads 'other'",
      SETTLING,
    ],
  },
];

// GoKwik refunds (founder decision, 4-Oct-2026; d2c tables.py GOKWIK_REFUND_TAG).
const GOKWIK_RETURNS =
  "source = 'GoKwik' rows (older exports: 'GoKwik tag') are orders GoKwik refunded itself (tagged Refund_credited) that Shopify records no refund for — since the brand moved its payments to GoKwik (early Aug 2026 for PilotStore) every refund is one of these: every line of the order counts as returned at its net value (the tagged order's value, not a recorded refund amount), dated on the order's last update (Shopify does not date a tag — date_basis says so), with no reason or disposition. Say so when quoting returns from those months. They are not in fact_order_line's refund columns (those tie out to source = 'Shopify refund' only), and an order Shopify did refund is never also counted from its tag. Filter on source to split them; restock_rate reads them as not restocked";
const RETURN_SOURCE_COLUMNS: ColumnDef[] = [
  { name: "source", type: "enum", meaning: "Where the return comes from: a Shopify refund line, or an order GoKwik tagged Refund_credited with no Shopify refund", enumValues: ["Shopify refund", "GoKwik", "GoKwik tag"] },
  { name: "date_basis", type: "string", meaning: "What return_date is: 'refund processed' (Shopify), or 'order updated_at (tag date not available)' (GoKwik)" },
  { name: "refund_tax_inr", type: "number", meaning: "Tax refunded with the line, INR (the line's tax for a GoKwik-tagged order)" },
];

const ABC_METRICS: MetricDef[] = [
  {
    name: "abc_net_sales",
    displayName: "ABC Grade — Net Sales (₹)",
    formulaDescription: `Shopify's ABC analysis (Inventory reports → ABC analysis by product, ${SHOPIFY_REPORTS}): variants ranked by net sales over the window (default the last 28 days, Shopify's); the ones making up the first 80% of net sales are grade A, the next 15% B, the last 5% C. Dimension sku_id (Shopify's variant grade; rows carry rank, net_sales, share_pct, cumulative_pct, abc_grade), product_id (grade products instead) or abc_grade (each grade's net sales and item count). Sales only — no stock or cost needed.`,
    unit: "INR",
    baselineRule: "n/a — a ranking",
    spec: reg("shopify_abc_net_sales"),
    extraDimensions: ["product_id", "abc_grade"],
    gotchas: [
      "The grade is a property of the WINDOW, not of the SKU: the same SKU can be A over 28 days and B over 90 — name the window",
      "An item that starts below the 80% line is A even if it carries the total past it; variants with no net sales in the window are not graded",
    ],
  },
  {
    name: "abc_sku_count",
    displayName: "ABC Grade — Item Count",
    formulaDescription: "How many variants (dimension abc_grade) — or products (abc_grade + product_id) — fall in each ABC grade over the window (default the last 28 days). Same grading as abc_net_sales.",
    unit: "count",
    baselineRule: "n/a — a ranking",
    spec: reg("shopify_abc_sku_count"),
    extraDimensions: ["product_id", "abc_grade"],
  },
];

const COST_METRICS: MetricDef[] = [
  {
    name: "cost_coverage",
    displayName: "Cost Coverage (%)",
    formulaDescription: `Net sales on lines whose variant has a unit cost recorded ÷ all net sales × 100, gift cards left out — Shopify's Net sales with cost recorded as a share (Profit reports, ${SHOPIFY_REPORTS}). Munim shows profit, margin and COGS only when this is 95% or more. Dimensions: date, week, month.`,
    unit: "%",
    baselineRule: "vs the 95% Munim needs before it shows margin",
    spec: reg("shopify_cost_coverage"),
    extraDimensions: ["date"],
    gotchas: ["Uses the variant's CURRENT unit cost (Shopify uses the cost at the time of sale): entering costs today covers past sales too"],
  },
  {
    name: "net_sales_with_cost",
    displayName: "Net Sales with Cost Recorded (₹)",
    formulaDescription: "SUM(net_sales_inr) on lines whose variant has a unit cost, gift cards left out — Shopify's Net sales with cost recorded. Dimensions: date, week, month.",
    unit: "INR",
    baselineRule: "n/a — a coverage figure",
    spec: reg("shopify_net_sales_with_cost"),
    extraDimensions: ["date"],
  },
  {
    name: "net_sales_without_cost",
    displayName: "Net Sales without Cost Recorded (₹)",
    formulaDescription: "SUM(net_sales_inr) on lines with no unit cost, gift cards left out — Shopify's Net sales without cost recorded: the sales a margin figure would count as free. Dimensions: date, week, month.",
    unit: "INR",
    baselineRule: "n/a — a coverage figure",
    spec: reg("shopify_net_sales_without_cost"),
    extraDimensions: ["date"],
  },
];

/** Every metric this module adds, by table — the check:metric-registry list and the keys file. */
export const SHOPIFY_METRICS: Readonly<Record<string, readonly MetricDef[]>> = {
  fact_order: ORDER_METRICS,
  fact_order_discount: FACT_ORDER_DISCOUNT.metrics,
  fact_returns: RETURN_METRICS,
  sales_sku_day: ABC_METRICS,
  fact_order_line: COST_METRICS,
};

function addMetrics(table: TableDef, metrics: readonly MetricDef[], extra?: Partial<Pick<TableDef, "gotchas" | "sampleQuestions">>): TableDef {
  const have = new Set(table.metrics.map((m) => m.name));
  return {
    ...table,
    metrics: [...table.metrics, ...metrics.filter((m) => !have.has(m.name)).map((m) => structuredClone(m))],
    ...(extra?.gotchas ? { gotchas: [...(table.gotchas ?? []), ...extra.gotchas] } : {}),
    ...(extra?.sampleQuestions ? { sampleQuestions: [...(table.sampleQuestions ?? []), ...extra.sampleQuestions] } : {}),
  };
}

/** The base layer plus the Shopify metrics; legacy (no brand) returns `base` itself. */
export function applyShopifyMetrics(base: SemanticLayer, brand: LoadedBrand | null): SemanticLayer {
  if (!brand) return base;
  const tables = { ...base.tables };
  if (!tables.fact_order) tables.fact_order = structuredClone(FACT_ORDER);
  if (!tables.fact_order_discount) tables.fact_order_discount = structuredClone(FACT_ORDER_DISCOUNT);
  if (tables.fact_returns) {
    const ret = addMetrics(tables.fact_returns, RETURN_METRICS, {
      sampleQuestions: ["Which products have the highest return rate in units over the last 90 days?"],
      gotchas: [GOKWIK_RETURNS],
    });
    tables.fact_returns = {
      ...ret,
      dimensions: [...ret.dimensions, ...RETURN_SOURCE_COLUMNS.map((c) => c.name).filter((n) => n !== "refund_tax_inr" && !ret.dimensions.includes(n))],
      columns: [...ret.columns, ...RETURN_SOURCE_COLUMNS.filter((c) => !ret.columns.some((x) => x.name === c.name))],
    };
  }
  if (tables.sales_sku_day) {
    tables.sales_sku_day = addMetrics(tables.sales_sku_day, ABC_METRICS, {
      sampleQuestions: ["Which SKUs are grade A in the ABC analysis?"],
    });
  }
  if (tables.fact_order_line) {
    tables.fact_order_line = addMetrics(tables.fact_order_line, COST_METRICS);
  }
  // The same orders and the same net sales are registered on several tables,
  // and the planner picks among them freely (three different tables in three
  // runs of one question). The product drill and its levers are declared once,
  // on fact_order, and shared with every metric that counts the same thing —
  // so an investigation reaches the product whichever table it lands on.
  const unitsProxies = ORDER_METRICS.find((m) => m.name === "orders")?.productProxies;
  const salesProxies = ORDER_METRICS.find((m) => m.name === "order_net_sales")?.productProxies;
  for (const [tableKey, same] of Object.entries(SAME_AS_ORDERS_OR_SALES)) {
    const table = tables[tableKey];
    if (!table) continue;
    tables[tableKey] = {
      ...table,
      metrics: table.metrics.map((m) => {
        if (m.productProxies?.length) return m;
        const proxies = same.orders.includes(m.name) ? unitsProxies : same.sales.includes(m.name) ? salesProxies : undefined;
        return proxies ? { ...m, productProxies: structuredClone(proxies) } : m;
      }),
    };
  }
  return { ...base, tables };
}

/** Metrics on other tables that count the same orders, or the same net sales, as fact_order's. */
const SAME_AS_ORDERS_OR_SALES: Readonly<Record<string, { orders: string[]; sales: string[] }>> = {
  fact_order: { orders: [], sales: ["net_sales"] },
  v4_trading_day: { orders: ["bills"], sales: ["net_sales"] },
  fact_order_line: { orders: ["orders"], sales: [] },
  order_facts: { orders: ["order_count"], sales: [] },
  sales_sku_day: { orders: ["sku_units"], sales: ["sku_net_sales"] },
};
