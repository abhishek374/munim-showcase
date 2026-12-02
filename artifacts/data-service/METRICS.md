# v4 metric-function registry

The algorithmic board metrics as first-class, registered Python functions
(`metric_registry.py`). **One computation per number:** a board tile and Ask's
`/data/metric` executor both call the same function, so they can never disagree.
This is Option B / §4a of `.agents/specs/v3-semantic-migration-and-parity-tests.md`.

## How it fits together

```
board tile endpoint ─┐
                     ├─► metric_registry.REGISTRY[fn]() ─► one number
Ask /data/metric ────┘        (reuses v3._inventory_base, v3.frozen_rows, …)
   spec {kind:"registry", fn:"…"}
```

- A registered function takes `dimension` (group-by cols) + `filters`, returns a
  scalar float or a `[{dim…, value}]` series. **Slice by passing a
  dimension/filter — never write a metric per dimension value.**
- Ask resolves a question → a `MetricSpec {kind:"registry", fn}` in
  `schema.ts` → the executor calls `metric_registry.run(fn, …)`.
- **Ephemeral runs:** the executor can run a parameterised call for one answer
  without registering it (run → return, no persistence). **Registering** a new
  named metric here is an approve-first step — never done by the model alone.

## Layout

Functions live in per-board modules under `metrics/` (`metrics/inventory.py`, …);
`metric_registry.py` assembles and dispatches them. Add a domain = add a module.

## Registered metrics (`metrics/inventory.py`)

| id | unit | params | consuming board | formula |
|---|---|---|---|---|
| `capital_in_stock` | INR | store_id, category, is_perishable, age_bucket | inventory-aging:stat-band | SUM(stock_value_inr), latest snapshot, physical stores |
| `frozen_capital` | INR | store_id, category, is_perishable | inventory-aging:stat-band | SUM(stock_value_inr) where days_since_last_sale ≥ ageing floor (evergreen 60d, occasion 30d), latest, physical |
| `transfer_freeable` | INR | store_id, to_store_id | inventory-aging:transfers | SUM(value_released_inr) over the greedy per-SKU transfer plan |
| `stockouts_on_sellers` | count | store_id, category | inventory-aging:stat-band | COUNT ranged-and-selling SKUs at qty 0 (15-day velocity > gate) |
| `stockout_risk_per_day` | INR/day | store_id, category | inventory-aging:stat-band | SUM(15-day velocity × list_price) over stock-out-on-seller rows |
| `stockout_lost_sales` | INR | store_id, sku_id, category | ask-only (actions §19.3 estimate) | SUM over pairs at zero in the window of own in-stock velocity × zero days × realised price — an estimate (displaced demand, no substitution), never a verified cause |
| `days_of_cover` | days | — | stat-band | capital in stock ÷ trailing daily COGS |
| `dead_stock_value` | INR | dead_kind | dead-stock | SUM(stock_value) of on-hand, past-floor, barely-moving rows; store-dead vs network-dead |
| `inventory_to_sales_index` | index | category | index | inventory share ÷ sales share × 100, 7-day window |
| `gmroi` | ratio | — | scorecard | annualised margin ÷ avg inventory (ratio of sums), latest week |
| `turns` | ratio | — | scorecard | annualised COGS ÷ avg inventory, latest week |
| `aged_pct` | % | — | scorecard | aged value (≥60d) ÷ total stock × 100 |
| `stockout_rate` | % | — | scorecard | ranged-selling pairs at zero ÷ ranged-selling pairs × 100 |

The tile-backed metrics (dead_stock, days_of_cover, index, gmroi, turns,
aged_pct, stockout_rate) call the board tile's own endpoint function and read the
number off it — same computation, so parity is by construction. Pass explicit
args when calling an endpoint function off-HTTP (FastAPI `Query()` defaults are
not resolved outside the request path).

All **13 metrics verified board-exact** — `checks/v4-parity.mjs` runs 15/15
(scalars + grouped splits). capital ₹19.80 Cr, frozen ₹98,78,817, days-cover
51.5, GMROI 8.33, turns 7.68, aged 4.39%, stock-out rate 0.18%, dead
₹98,78,817, index[Drinkware] 110.5.

## Customers who came back (`metrics/input_metrics.py`, 2-Oct-2026)

| id | unit | params | consuming board | formula |
|---|---|---|---|---|
| `customers_came_back` | customers | — | ask-only | Of the distinct customers who bought in the window (the cohort; default the last complete calendar month), the distinct customers who bought again in the period right after it (the next calendar month(s) for a `calendarMonths` window, else the next equal run of days), clamped to the latest day on record |

- **Question it answers:** "how many of last month's customers came back?" — a
  cohort read no mask→group→aggregate spec can express (it needs one window's
  customers and their visits in the next). Without it Ask answered with
  in-month repeat customers instead (2-Oct brand eval, f08).
- **Returns** one row: `cohort_customers`, `came_back`, `came_back_pct`,
  `cohort_from/to`, `follow_up_from/to`, and `follow_up_partial` when the data
  ends inside the follow-up period (September up to the 20th, say). `value` =
  `came_back`. Network grain; a dimension or filter is refused, not ignored.
- **Not computable** when the window ends on the latest day (nothing after it
  yet), or when the brand's `capabilities.json` says `has_customer_ids: false`.
- **Semantic layer:** brand mode only, as `v4_customer_day.customers_came_back`
  (`semantic-layer/customer-return.ts`), so the legacy planner prompt stays
  byte-identical. The capability gate makes it available iff
  `flags.has_customer_ids` is true, unless `capabilities.json` lists the metric
  itself (`capability-gate.ts` FLAG_DERIVED). The d2c exporter should add it to
  the subset sheet.
- Truth (munim-demo brand, 2-Oct): August cohort 881; 192 came back in
  September up to the 20th (`eval/ask-munim/checks/shopify_brand_truth.py`, f08).

## Basket metrics (`metrics/basket.py`, 2-Oct-2026)

| id | unit | params | consuming board | formula |
|---|---|---|---|---|
| `attach_rate` | % | `store_id` | ask-only | Orders containing a line of the anchor category ÷ all orders × 100 over `sales_line` bills (order = bill, `txn_id`) × `dim_sku`'s current category. Anchor = the `category` filter; legacy default Greeting Cards |
| `category_co_occurrence` | orders | — | ask-only | For the orders containing the anchor category (required `category` filter): per OTHER category, orders that also contain it, and that ÷ the anchor's orders × 100; ranked |
| `aov_with_category` | INR | — | ask-only | Average per-order net sales and units of orders WITH the anchor category vs WITHOUT it (required `category` filter); the difference in ₹ and % |

- **Questions they answer:** "what share of orders have a greeting card", "what
  else is in the basket when an order has a DIY kit", "how much bigger is an
  order with a DIY kit". `order_lines.attach_rate` was `not_computable` until
  now (its table, `sales_category_day`, has no bill id); these read the bills.
- **Anchor matching** is case- and space-insensitive against `dim_sku`
  categories; an unknown category is refused naming the real ones (never "0%").
  A `store_id` filter (`eq` / `in`) narrows the orders. Window: the dateRange,
  else all history, anchored on `sales_line`'s latest day.
- **Returns** rows (`attach_rate`: one per store, or one), each with `value`.
- **Semantic layer:** `order_lines.attach_rate`, `order_lines.category_co_occurrence`,
  `order_lines.aov_with_category` — base layer, both modes.
- **Goldens:** `tests/test_derived_facts.py` pins legacy values; the registry
  grid pins the unfiltered calls (including the "needs the anchor" refusals).

## Composer metrics (B9, 7-Oct-2026: `metrics/first_order.py`, `launch_pace.py`, `peak_week.py`, `basket.aov_basket_mix`)

The measures Ask's composer kept hand-writing as custom formulas (Claude outputs/planner-variance/readout.md §2).
Brand mode only in the semantic layer (`semantic-layer/composer-metrics.ts`); the functions run in both modes.

| id | unit | params | consuming board | formula |
|---|---|---|---|---|
| `spend_per_customer_60d` | INR | first-order facts (default `first_order_discount_code`), `min_customers` | ask-only | Per customer: net sales of the first order + every order within 60 calendar days; AVG per group; the no-code customers are the `is_baseline` row; `value_full_60d` over customers watched 60 days; groups under 10 customers left out |
| `repeat_rate_by_first_product` | % | `product_title`, `category`, `min_customers` | ask-only | Of customers whose FIRST order held the product (once per distinct title), % with orders_count ≥ 2; min 30 customers; store rate on every row |
| `repeat_order_unit_share` | % | `product_title` / `category`, `min_units` | ask-only | Units in 2nd-or-later orders ÷ all units × 100 per product in the window; min 100 units; store share on every row |
| `days_to_n_units` | days | `product_title`, `category`, `n_units` (default 100) | ask-only | Per title launched in the window (product_facts launch: the title's first sale in our data): first day running units reach N − launch day |
| `peak_week` | INR | `rank_by` (net_sales / orders / units), `store_id` | ask-only | Best 7 consecutive days and best Mon–Sun week wholly inside the period, from agg_trading_day store rows; runner-up and the period's mean 7-day total |
| `aov_basket_mix` | INR | anchor `category` / `product_title`, partner `with_category` / `with_product_title`, `store_id` | ask-only | Orders holding the anchor: 'X only' vs 'X + Y', 'X + other, no Y', 'X + anything else' — AOV, units, gap vs 'X only' |

- `order_facts.sales_channel` (brand: fact_order's Shopify channel name; legacy NULL, fact_order is an optional source).
- **Tests:** `tests/test_composer_metrics.py` (DuckDB over a copy of the PilotStore brand folder, against the accuracy-run truth).
- **Capabilities:** an older brand contract gives each its sibling's status (`capability-gate.ts` SIBLING_DERIVED); d2c assesses them from the data once its vendored metric map is refreshed.

## Forecast accuracy (`metrics/forecast_accuracy.py`, 3-Oct-2026)

| id | unit | params | consuming board | formula |
|---|---|---|---|---|
| `forecast_wape` | % | `store_id` | network-pulse:forecast-accuracy | Σ\|forecast − actual\| ÷ Σ actual × 100, daily net sales, the forecast tables' `backtest` rows vs `sales_sku_day` |
| `forecast_mape` | % | `store_id` | network-pulse:forecast-accuracy | mean(\|forecast − actual\| ÷ actual) × 100 over days with sales (zero-sale days excluded and counted) |
| `forecast_bias` | % | `store_id` | network-pulse:forecast-accuracy | Σ(forecast − actual) ÷ Σ actual × 100 (+ = too high) |
| `forecast_band_coverage` | % | `store_id` | network-pulse:forecast-accuracy | share of days with lower_80_net_sales_inr ≤ actual net sales ≤ upper_80_net_sales_inr (net sales, like the error and the by-days-ahead band, since 4-Oct-2026; units before) |
| `naive_forecast_wape` | % | `store_id` | network-pulse:forecast-accuracy | WAPE of "same weekday last week" over the same days — the benchmark |
| `forecast_sku_wape_p25` / `_median` / `_p75` / `_p90` | % | `sku_group` | network-pulse:forecast-accuracy | percentile across SKUs of each SKU's WAPE (units) over the window; groups top10 / bottom10 (3+ selling days) / rest by net sales |
| `forecast_orders_wape` / `_bias` / `_band_coverage` | % | `store_id` | network-pulse:forecast-accuracy | the ORDERS forecast (`forecast_orders`, 4-Oct-2026) scored in orders against `agg_trading_day.bills`, same rules as the net-sales three |
| `naive_orders_wape` | % | `store_id` | network-pulse:forecast-accuracy | "same weekday last week" in orders — the orders benchmark |

- **What is scored:** the stored backtest — legacy, the LightGBM model's 12
  rolling-origin folds (each day forecast 1–28 days ahead); brand, the
  exporter's seasonal naive (median of the last four same weekdays, the
  evening before). `GET /data/v3/forecast/accuracy` returns both windows for
  the tile from the same functions.
- **Window:** `lastNDays: 30` when none is named, anchored on the latest day
  with both a sale and a backtest forecast, clamped to the backtest's first
  day (echoed in `meta.window` with `clampedToCoverage`).
- **Goldens:** `tests/test_forecast_accuracy.py` (hand-computed rules, legacy
  pins, a synthetic brand folder end to end); the registry grid pins every
  window × dimension. Offline backtest at exact horizons and against naive
  baselines: `scripts/backtest_forecast.py` (repo root).

### Accuracy by days ahead (4-Oct-2026)

| metric | unit | params | board | formula |
|---|---|---|---|---|
| `forecast_horizon_wape` | % | `days_ahead` | network-pulse:forecast-accuracy | WAPE of the network forecast made N days before each day (`forecast_network_horizon`, the backtest replayed at every lead), target days in the last 90; scalar = 30 days ahead |
| `forecast_horizon_bias` | % | `days_ahead` | network-pulse:forecast-accuracy | Σ(forecast − actual) ÷ Σ actual × 100 at that lead |
| `forecast_horizon_band_coverage` | % | `days_ahead` | network-pulse:forecast-accuracy | share of target days inside the net-sales 80% band made N days ahead |
| `naive_horizon_wape` | % | `days_ahead` | network-pulse:forecast-accuracy | WAPE of the same weekday in the last week known at the origin (7 × ⌈N/7⌉ days back) |
| `forecast_live_wape` / `_band_coverage` / `_scored_days` | % / % / count | `days_ahead` | network-pulse:forecast-accuracy | the same over the forecasts actually PUBLISHED (`forecast_vintage/`), scored as their days arrive; 0 scored days = not yet |
| `forecast_orders_horizon_wape` / `_bias` / `_band_coverage`, `naive_orders_horizon_wape` | % | `days_ahead` | network-pulse:forecast-accuracy | the same four for the ORDERS forecast, in orders (`forecast_network_horizon.forecast_orders` vs network `agg_trading_day.bills`) |
| `forecast_orders_live_wape` | % | `days_ahead` | network-pulse:forecast-accuracy | WAPE of the published orders forecasts (vintages with `forecast_orders`; none before 4-Oct-2026) |

### The monthly forecast (`metrics/forecast_month.py`, 4-Oct-2026)

| metric | unit | params | board | formula |
|---|---|---|---|---|
| `forecast_month_net_sales` | INR | `month`, `channel`, `year` | network-pulse:forecast-months | expected net sales per month (actual to date + forecast) from `forecast_month`; grouped by month = the current year + next 12; scalar = next 12 months |
| `forecast_month_lower_80` / `_upper_80` | INR | `month`, `channel`, `year` | network-pulse:forecast-months | the month's 80% range (actual + forecast × exp(∓1.28σ)); totals add the months' ranges |
| `forecast_year_net_sales` | INR | `channel` | network-pulse:forecast-months | the current calendar year, actual + forecast |
| `forecast_month_backtest_wape` | % | `months_ahead` | network-pulse:forecast-months | WAPE of the monthly projection N months ahead over the last 12 month-end origins (`forecast_month_backtest`); scalar = 1 month |
| `forecast_month_orders` | orders | `month`, `channel`, `year` | network-pulse:forecast-months | expected orders per month (`forecast_month.expected_orders`: actual orders to date + the orders forecast), like `forecast_month_net_sales` |
| `forecast_orders` | orders | `date`, `store_id`, `days_ahead` | network-pulse:forecast-months | expected orders: Σ `forecast_orders` over the forward days (the next 30) or a named window; `days_ahead` lte N = the next N days |
| `forecast_aov` | INR | `date`, `days_ahead` | network-pulse:forecast-months | expected AOV: the network AOV forecast (`forecast_aov_inr`), weighted by forecast orders |

`GET /data/v3/forecast/monthly` (the Next 12 months view) and the `byDaysAhead`
block of `GET /data/v3/forecast/accuracy` call the same functions.
Tests: `tests/test_forecast_v3.py` (tile = registry in brand mode, live
vintages scored only on days that have passed, monthly coherence and
causality, the frozen test's checksum); `tests/test_forecast_orders.py` (the
orders / AOV forecast: published columns, causality, net sales untouched,
orders = `agg_trading_day.bills` on legacy) and `tests/test_forecast_accuracy.py`
(the band in net sales, orders accuracy hand-computed).

## Customer, order and product facts (`derived_facts.py`, 2-Oct-2026)

Not registry functions: three tables the derived build makes from Munim's own
facts (`semantic/customer_facts.sql`; `semantic/order_facts.sql`, a SQL view;
`semantic/product_facts.sql`; plus the product grain on `dim_sku`), queried
with declarative specs in `schema.ts`: `customer_facts.customer_count`,
`repeat_rate` (lifetime: customers with 2+ orders ÷ customers × 100, the
default when no window is named), `repeat_rate_30d|60d|90d|180d` (SUM ÷ COUNT of the 0/1 flag × 100, so a
right-censored NULL drops out of both sides), `median_days_to_second_order`;
`order_facts.order_count`, `avg_order_value`, `discount_code_order_share`;
`product_facts.products_launched`, `launch_units_30d`,
`typical_launch_units_30d` (MEDIAN), `launch_net_sales_30d`,
`typical_launch_net_sales_30d`. See `docs/features/derived-sales-tables.md`.

## Shopify sales, orders, customers and codes (`metrics/shopify_sales.py`, 4-Oct-2026)

Brand mode only: they read the d2c export's order-grain facts (`fact_order`, one row
per counted order; `fact_order_discount`, one row per discount application) and
`fact_returns.refund_tax_inr`. Semantic layer: `semantic-layer/shopify-metrics.ts`
(brand only, so the legacy prompt is byte-identical). Keys for board tiles: d2c
`.agents/specs/shopify-metrics-keys.md`. Definitions are Shopify's where Shopify has
one (Shopify Help, Reports and analytics → default reports; ShopifyQL 2026-10 schemas);
each difference is stated on the metric.

| id | unit | params | semantic key | formula |
|---|---|---|---|---|
| `shopify_gross_sales` | INR | date, week, month, sales_channel, payment_method | fact_order.gross_sales | SUM(gross_sales_inr) by order day, ex tax |
| `shopify_discounts` | INR | same | fact_order.discounts | SUM(discount_inr) by order day, ex tax |
| `shopify_returns` | INR | same | fact_order.returns | SUM(fact_returns.refund_value_inr) by REFUND day, ex tax; settling flag |
| `shopify_net_sales` | INR | same | fact_order.net_sales | gross - discounts, before returns (= v4_trading_day.net_sales) |
| `shopify_shipping_charges` | INR | same | fact_order.shipping_charges | shipping after shipping discounts, ex tax |
| `shopify_taxes` | INR | same | fact_order.taxes | order tax (lines + shipping) - tax refunded (refund day) |
| `shopify_total_sales` | INR | same | fact_order.total_sales | gross - discounts - returns + shipping + taxes (Shopify's Total sales) |
| `shopify_sales_breakdown` | INR | component + same | fact_order.sales_breakdown | the seven components as rows, waterfall order |
| `shopify_order_share` | % | same (needs payment_method or sales_channel) | fact_order.order_share | orders of a group ÷ all orders; rows carry net sales and AOV |
| `shopify_order_return_rate` | % | same | fact_order.order_return_rate | orders placed in the window with a refund so far ÷ orders placed (maturing) |
| `shopify_returning_customer_rate` | % | same | fact_order.returning_customer_rate | customers who had ordered before ÷ customers with an order in the period |
| `shopify_returning_customers` / `shopify_first_time_customers` | customers | same | fact_order.returning_customers / first_time_customers | weekly with `week` |
| `shopify_product_unit_return_rate` | % | product_id, sku_id, category | fact_returns.product_unit_return_rate | returned units (refund day) ÷ units sold (order day); top reasons |
| `shopify_abc_net_sales` / `shopify_abc_sku_count` | INR / count | sku_id, product_id, abc_grade | sales_sku_day.abc_net_sales / abc_sku_count | Shopify ABC: A first 80% of net sales, B next 15%, C last 5%; default last 28 days (`virtual_dims/product.py`) |
| `shopify_cost_coverage`, `shopify_net_sales_with_cost`, `shopify_net_sales_without_cost` | % / INR | date, week, month | fact_order_line.cost_coverage / net_sales_with_cost / net_sales_without_cost | net sales on lines with a unit cost, gift cards out |
| `shopify_new_discount_codes` | codes | date, week, month | fact_order_discount.new_codes | codes (case-insensitive) first USED in the synced orders that day |

- **Still settling.** Every function reports `settlingFrom` / `settling` in
  `meta.window` (capabilities.json `freshness.settling_from`, d2c's orders settling
  window, 15 days by default) and flags each dated row `settling: true|false`.
  `returns` is a maturing column beside net sales; the founder's rule (4-Oct-2026) is
  no "net sales after returns" metric, so `net_sales` stays before returns.
- **GoKwik refunds** (founder decision, 4-Oct-2026): an order GoKwik refunded itself (tag
  `Refund_credited`) with no Shopify refund is in `fact_returns` as `source = 'GoKwik tag'`, every
  line at its net value, dated on the order's `updated_at` (`date_basis` says so; Shopify does
  not date tags). It is never counted twice: an order Shopify refunded keeps only Shopify's lines.
- Declarative siblings on the same tables: `fact_order.orders`, `order_net_sales`,
  `aov`, `free_shipping_order_share`; `fact_order_discount.codes_used`,
  `discount_orders`, `discount_value`; `fact_returns.returned_units`.
- **Goldens:** `tests/test_shopify_sales.py` (a hand-built brand folder, every figure
  worked by hand), `tests/test_virtual_dims_product.py`; legacy refuses each function
  with the export it needs. The committed golden fixtures do not move.

## Adding a metric

1. Write a function `fn(dimension=None, filters=None, date_range=None)` that
   **reuses the board's own helpers** (e.g. `v3._inventory_base`), never a second
   copy of the math.
2. Add an entry to `REGISTRY` with `params`, `inputs`, `formula`, `board`.
3. Point the board tile's computation at the same shared helper the function uses
   (so tile and metric stay one implementation).
4. In `schema.ts`, give the metric `spec: { kind: "registry", fn: "<id>" }`.

## Backlog (remaining Phase 3)

Register, reusing the board helpers already in `v3.py`: `days_of_cover`
(`_inventory_base` cover cols), `transfer_freeable` (`_compute_transfers`),
`dead_stock_value` (`_band`), `inventory_to_sales_index`, GMROI/turns; then the
sales/hourly metrics; then split `v3.py` into per-board modules under a `metrics/`
package; then the composition layer + ephemeral/approve-first surfaces.

## Session uploads (T11, 27-Sep-2026)

An attached CSV/XLSX becomes a DuckDB table `upload_<12 hex>` for one owner
and one TTL (`uploads.py`; default 24 h, refreshed on use, swept lazily; a
process restart forgets it and the api-server re-registers). It is **not**
the universe: `v3.has_table` says no, the manifest and data version never
change, and no metric is ever registered over one. Routes:
`POST /data/v3/uploads` `{owner, name, hash, columns, rows, ttlMinutes?}` →
201 `{table, owner, name, hash, rowCount, columns:[{name,type}], expiresAt,
reused}` (same owner + hash → `reused: true`; > 50,000 rows / 64 columns /
1,000,000 cells → 413); `GET`/`DELETE /data/v3/uploads/{table}?owner=`
(404 unknown or expired, 403 wrong owner); `GET /data/v3/profile/{table}?owner=`
works for an upload. On `POST /data/metric` the optional top-level `owner`
unlocks three forms — a filter `{"column","op":"in","valueFrom":{"upload","column"}}`
(call `filters`, `populationFilters`, or a rawSpec's `spec.filters`; compiled
to `IN (SELECT DISTINCT … FROM upload_x WHERE … IS NOT NULL)`, cast toward the
left column's type, ≤ 5,000 distinct values), the upload as `spec.table` under
`raw: true` (same row cap and timeout; a dateRange 400s unless a column is
named `date`), and the upload as a `join` right table on a key both sides
carry (mismatched key types compare as text; only a key that matches nothing
is refused). Any unresolvable `upload_` reference is a 400 `unknown upload
table upload_x — attach the file again`. Tests: `tests/test_uploads.py`.
