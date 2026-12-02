/**
 * Ask v2 retrieval (step 4) — business-function tags.
 *
 * Every metric and table carries one or more business functions, the way an
 * owner files a question: sales, customers and retention, product and
 * catalogue, marketing and acquisition, inventory, web funnel, finance and
 * discounts. The router's one call also returns the question's function(s)
 * (router-roles.ts), and retrieval boosts — or narrows to — the nodes of that
 * function, falling back wide when nothing fits (knowledge-graph.ts).
 *
 * Tables are declared (TABLE_FUNCTIONS, one line each; a table missing here
 * falls back to a name rule, and the unit test fails so it gets declared).
 * A metric, column or gotcha takes the functions its NAME or text clearly
 * names (a discount metric is finance even on a sales table), else its
 * table's. Pure and deterministic.
 */

export const BUSINESS_FUNCTIONS = ["sales", "customers", "product", "marketing", "inventory", "web_funnel", "finance"] as const;
export type BusinessFunction = (typeof BUSINESS_FUNCTIONS)[number];

export const FUNCTION_LABELS: Record<BusinessFunction, string> = {
  sales: "sales (net sales, orders, bills, AOV, trends, stores, days, hours, forecasts, targets)",
  customers: "customers and retention (new vs repeat, repeat rate, cohorts, first orders, lapsed customers, lifetime value)",
  product: "product and catalogue (products, SKUs, categories / product types, launches, baskets, products bought together)",
  marketing: "marketing and acquisition (UTM source / medium, ads, campaigns, ROAS, acquisition channel)",
  inventory: "inventory (stock, cover, stockouts, ageing, sell-through, transfers, write-offs)",
  web_funnel: "web funnel (sessions, conversion, cart, checkout, payment, search, site speed)",
  finance: "finance and discounts (discounts, discount codes, refunds, returns, margin, cost, profit)",
};

/** Per REAL table (entity-graph names). The first function is the table's main one. */
export const TABLE_FUNCTIONS: Readonly<Record<string, readonly BusinessFunction[]>> = {
  agg_trading_day: ["sales"],
  agg_trading_hour: ["sales"],
  agg_trading_period: ["sales"],
  agg_store_league_day: ["sales"],
  sales_line: ["sales"],
  sales_sku_day: ["sales", "product"],
  sales_category_day: ["sales", "product"],
  sku_weekly_sales: ["product", "sales"],
  fact_order_line: ["sales"],
  order_facts: ["sales", "customers"],
  native_sales_hourly: ["sales"],
  forecast_store_day: ["sales"],
  forecast_network_day: ["sales"],
  forecast_sku_day: ["sales", "inventory"],
  targets: ["sales"],
  business_targets: ["sales"],
  dim_store: ["sales"],
  dim_date: ["sales"],
  dim_occasion: ["sales"],
  footfall: ["sales"],
  customer_facts: ["customers"],
  dim_customer: ["customers"],
  fact_customer_visit: ["customers"],
  agg_customer_week: ["customers"],
  bridge_client_customer: ["customers", "web_funnel"],
  dim_sku: ["product"],
  product_facts: ["product"],
  sku_cohort: ["product"],
  sku_attribute: ["product"],
  agg_attribute_day: ["product"],
  sku_channel_availability: ["product", "inventory"],
  dim_vendor: ["product"],
  dim_drop: ["product"],
  agg_drop_status: ["product", "inventory"],
  bridge_drop_sku: ["product"],
  drop_daily: ["product", "inventory"],
  drop_sellthrough: ["product", "inventory"],
  fact_price_change: ["finance", "product"],
  inventory_snapshot: ["inventory"],
  agg_inventory_day: ["inventory"],
  agg_stockout_day: ["inventory"],
  stock_movement: ["inventory"],
  inventory_targets: ["inventory"],
  dim_campaign: ["marketing"],
  agg_campaign: ["marketing"],
  comms_send: ["marketing"],
  campaign_send: ["marketing"],
  dim_meta_ad: ["marketing"],
  fact_meta_ad_day: ["marketing"],
  agg_meta_ad_day: ["marketing"],
  bridge_order_meta_ad: ["marketing"],
  fact_web_event: ["web_funnel"],
  fact_web_event_item: ["web_funnel", "product"],
  native_session_funnel_hourly: ["web_funnel"],
  native_search_daily: ["web_funnel"],
  fact_site_probe_minute: ["web_funnel"],
  fact_returns: ["finance", "product"],
};

/** Words that name a function outright, wherever they appear (metric / column names, gotcha text). */
const NAME_RULES: { fn: BusinessFunction; re: RegExp }[] = [
  { fn: "finance", re: /\b(discount\w*|markdown|refund\w*|returns?|margin|profit|cogs|gmroi|cost)\b|discount_|refund_|_cost\b|margin_|profit_/i },
  { fn: "customers", re: /\b(repeat|customer\w*|lapsed|cohort\w*|loyal\w*|reactivat\w*|first[_ ]order|first[_ ]purchase|second[_ ]order)\b|repeat_|customer_|first_order|first_purchase/i },
  { fn: "marketing", re: /\b(utm\w*|meta|roas|campaign\w*|ads?|adset|spend|acquisition|instagram|facebook|google)\b|utm_|meta_|campaign_|_ad_|ad_id/i },
  { fn: "product", re: /\b(launch\w*|sku\w*|product\w*|category|categories|catalog\w*|basket|co_occurrence|attach)\b|sku_|product_|launch_|category_/i },
  { fn: "inventory", re: /\b(stock\w*|inventory|cover|writeoff|transfer\w*|aged|ageing|sell[- ]?through)\b|stock_|inventory_|writeoff_|transfer_/i },
  { fn: "web_funnel", re: /\b(session\w*|funnel|search\w*|conversion|checkout|payment\w*|mobile|cart|views?|uptime|probe)\b|session_|funnel_|search_|checkout_|payment_|cart_|mobile_/i },
];

function uniq(fns: Iterable<BusinessFunction>): BusinessFunction[] {
  return BUSINESS_FUNCTIONS.filter((f) => new Set(fns).has(f));
}

/** The functions a name or a line of text names outright ([] when none). */
export function functionsForText(text: string): BusinessFunction[] {
  return uniq(NAME_RULES.filter((r) => r.re.test(text)).map((r) => r.fn));
}

/** A REAL table's functions: declared, else what its name says, else sales. */
export function functionsForTable(real: string): BusinessFunction[] {
  const declared = TABLE_FUNCTIONS[real];
  if (declared) return [...declared];
  const named = functionsForText(real.replace(/_/g, " "));
  return named.length ? named : ["sales"];
}

/** A metric's functions: what its name says (plus its table's main function), else its table's. */
export function functionsForMetric(real: string, metricName: string): BusinessFunction[] {
  const table = functionsForTable(real);
  const named = functionsForText(metricName.replace(/_/g, " "));
  return named.length ? uniq([...named, table[0]!]) : table;
}

/** A column's (or gotcha's) functions: its table's, plus what its own name says. */
export function functionsForPart(real: string, name: string): BusinessFunction[] {
  return uniq([...functionsForTable(real), ...functionsForText(name.replace(/_/g, " "))]);
}

/** Validate a model's list: known functions only, at most two, in the order given. */
export function parseFunctions(v: unknown): BusinessFunction[] {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const out: BusinessFunction[] = [];
  for (const x of arr) {
    const f = typeof x === "string" ? (x.trim().toLowerCase().replace(/[\s-]+/g, "_") as BusinessFunction) : null;
    if (f && (BUSINESS_FUNCTIONS as readonly string[]).includes(f) && !out.includes(f)) out.push(f);
  }
  return out.slice(0, 2);
}
