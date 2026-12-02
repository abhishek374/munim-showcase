# Canonical tables

Status: **built 1-Oct-2026** for Shopify (streams `orders`, `products`, `locations`,
`inventory_levels`, `shipping_config`, `customers`, and `sessions` from ShopifyQL; `discounts`
and `shop_policies` added 4-Oct-2026). This is the contract the Munim export
(`services/data/models/munim/`, see `munim-export.md`) and every metric build on. Change it in the same
commit as any column change in `services/data/connectors/shopify/normalise.py`.

## Where they live and how they are rebuilt

- One Parquet file per table per tenant: `DATA_DIR/canonical/tenant=<id>/<table>.parquet`
  (`tenancy.canonical_path`). Every row carries `tenant_id` and `source` (`'shopify'`).
  Read with `hive_partitioning = false`, or DuckDB adds a `tenant` column from the path.
- Each sync of a stream rebuilds **all** of that stream's tables from **all** of its raw
  (`raw/tenant=<id>/source=shopify/stream=<s>/dt=<date>/run=<run_id>.parquet`), so a table
  is always replayable from raw and a re-pull never double counts.
- Which raw rows count depends on the stream's **mode** (`StreamSpec.mode`):

| Mode | Streams | Pull | Canonical keeps |
|---|---|---|---|
| `incremental` | orders, customers, discounts | first sync: full history (Shopify bulk export); then `updated_at >= cursor - 2 days` | latest version of each record ever landed (by `updatedAt`, then pull time) |
| `full_refresh` | products, locations | everything, every sync | exactly the latest run (deleted at Shopify = gone) |
| `snapshot` | inventory_levels, shipping_config, shop_policies | everything, every sync | one snapshot per shop-local day (the day's latest run); history starts at the first sync |
| `window` | sessions | first sync: `backfill_days` (each partition caps its own depth); then whole days from `cursor - 3 days` to today | per (partition, day): exactly the rows of the latest run that read that day. A run lands a `_marker` row for every day it read, so a day that came back empty still replaces older rows; a run's rows for a day it did not mark never make it that day's owner |

Cadence (`StreamSpec.every_hours`, read by the API scheduler): `orders` and `sessions` every 6
hours, every other stream daily. See `docs/architecture/connectors.md` section 11.

- Ids are Shopify's numeric ids (the tail of the GraphQL gid) as text. Join on them as text.
- Money is `DECIMAL(18,2)` in the shop currency (`currency` column, INR for Indian stores).
  Shopify prices are **tax-inclusive** when `taxes_included` is true (normal in India);
  every amount below says whether it includes tax.
- Dates (`*_date`) are local dates in the shop's IANA timezone (`manifest.accounts.shopify.timezone`).
  Timestamps (`*_at`) are `TIMESTAMPTZ`.
- The manifest (`DATA_DIR/manifest/tenant=<id>.json`) has, per table: `rows`, `minDate`,
  `maxDate`, `dateColumn`, `coverageStart` (first complete day), `mode`, `status`
  (`fresh`/`stale`), `settlingDays`, `pullLookbackDays`, `lastPullAt`; and per stream
  (`streams["shopify/<stream>"]`): `status` (`fresh`/`stale`/`skipped`), `version`,
  `notes` (e.g. customer ids refused, scope not granted).

## Orders stream (`incremental`, settling 15 days by default (per tenant: `services/data/settling.py`), 2-day re-read overlap)

The order is read once with its lines, shipping lines, refunds (with lines) and returns
(with lines); every table below comes from that one record, latest version wins. A refund
or a return bumps the order's `updatedAt`, so it is re-read by the next daily pull.

### `orders`: one row per order. Key `order_id`. Date `order_date`.

| Column | Meaning |
|---|---|
| order_id, order_name | Shopify numeric id; `#1001` |
| has_line_detail | the raw record carried line items (false only for orders landed before 1-Oct-2026 and not re-read; a version bump re-backfills them) |
| created_at, order_date | creation time; its local date (**the date sales are reported on**) |
| processed_at, updated_at, cancelled_at, cancel_reason, closed_at | as Shopify; `cancel_reason` lower-case |
| is_test | Shopify test order |
| financial_status, fulfillment_status | lower-case `displayFinancialStatus` / `displayFulfillmentStatus` |
| currency, taxes_included | shop currency; prices include tax |
| source_name | `web`, `pos`, an app id… |
| payment_method | `cod` if any gateway name looks like cash on delivery, else `prepaid` (a dimension) |
| payment_gateways, tags, discount_codes | lists as Shopify returns them |
| customer_id | Shopify customer id **only** (no name, email, phone or address). NULL for guest checkouts, and for every order when Shopify refuses protected customer data (manifest `streams["shopify/orders"].notes.customer_id` says so) |
| gross | subtotal + discounts (incl. tax), before refunds |
| discounts, subtotal, tax, shipping, total | Shopify `total*Set` at order time, before refunds. `subtotal` = lines after discounts (incl. tax when `taxes_included`); `total` = what the customer paid (incl. tax and shipping) |
| refunded, refunded_shipping | totals refunded so far (incl. tax) |
| current_subtotal, current_tax, current_discounts, current_shipping, current_total | after refunds, returns and edits (Shopify `current*Set`) |
| utm_source … utm_term | from `customAttributes` (GoKwik writes UTMs there; `utm_content` = Meta ad id, `utm_term` = ad set id) |
| net_sales | Σ `order_lines.net_sales` (see below). NULL when `has_line_detail` is false |
| line_tax, line_count, units | Σ line tax; number of lines; Σ quantity ordered |

### `order_lines`: one row per order line. Key `(order_id, line_id)`. Date `order_date`.

| Column | Meaning |
|---|---|
| line_id, line_index | Shopify line id; position in the order (1-based) |
| order_date, created_at, cancelled_at, is_test | copied from the order, so lines filter without a join |
| sku, product_id, variant_id | NULL when the product/variant was deleted |
| title, name, vendor | product title; "title - variant"; vendor at order time |
| quantity, current_quantity | ordered; after refunds/removals |
| is_gift_card, requires_shipping | |
| original_total | quantity × unit price before any discount (incl. tax when `taxes_included`) |
| discount | every discount allocated to the line (line-level and order-level codes/automatics) |
| discounted_total | original_total − discount |
| tax | Σ the line's tax lines |
| **net_sales** | **THE net sales definition (founder, 1-Oct-2026)**: discounted_total − tax (tax only subtracted when prices include it). Gift-card lines count (is_gift_card marks them). Before refunds. Excludes shipping |

### `order_discounts`: one row per order × discount application. Key `(order_id, discount_index)`. Date `order_date`.

discount_index, discount_type (`code`/`automatic`/`manual`/`script`), code, title,
allocation_method, target_type (`line_item`/`shipping_line`), target_selection, value_type
(`percentage`/`fixed_amount`), value, allocated_amount, allocated_to_lines,
allocated_to_shipping. Built from the allocations on lines and shipping lines, so a
discount that allocated nothing does not appear.

### `shipping_lines`: one row per order × shipping line. Key `(order_id, shipping_index)`. Date `order_date`.

shipping_line_id (may be NULL), order_date, cancelled_at, is_test, title, code,
shipping_source, carrier_identifier, is_removed, currency, taxes_included, original_price,
discount, discounted_price, tax. Gotcha: the full-history bulk export can only read
Shopify's `shippingLine` summary (one line per order); daily pulls read up to two shipping
lines. Multi-shipping-line orders are rare in D2C.

### `refunds`: one row per refund. Key `refund_id`. Date `refund_date`.

| Column | Meaning |
|---|---|
| order_id, order_name, order_date, order_cancelled_at, is_test | from the order |
| created_at, processed_at | `processed_at` falls back to `created_at` |
| refund_date | local date of `processed_at`: **refunds are dated when processed**, not on the order's date |
| amount | money returned (Shopify `totalRefundedSet`: incl. tax and any refunded shipping) |
| lines_subtotal, lines_tax, line_count | Σ over its refund lines |
| has_line_detail | its lines were read (always true from 1-Oct-2026) |
| note | merchant's refund note |

Gotcha (`.agents/memory/shopify-gokwik-domain.md`): stores on GoKwik often refund outside
Shopify, so Shopify refunds can be incomplete. Reconcile against the payment gateway.

### `refund_lines`: one row per refund line. Key `refund_line_id`. Date `refund_date`.

refund_id, order_id, line_id (join to `order_lines`), order_date, refund_date, is_test,
quantity, restock_type (`return`/`cancel`/`no_restock`/`legacy_restock`), currency,
taxes_included, price (unit), subtotal (incl. tax when `taxes_included`), tax,
net_sales_refunded (= subtotal − tax; the refund in net-sales terms).

### `returns`: one row per return. Key `return_id`. Date `return_date`.

order_id, order_date, is_test, name (`#1001-R1`), status (`open`/`closed`/`declined`/`canceled`/`requested`),
created_at, return_date (local date of `created_at`), closed_at, total_quantity.

### `return_lines`: one row per return line. Key `return_line_id`. Date `return_date`.

return_id, order_id, line_id (via the fulfilment line; NULL for unverified/unfulfilled
items), return_date, is_test, quantity, reason (Shopify's standard reason handle, e.g.
`size-too-small`), reason_name, reason_note (customer's text, NULL when empty).

## Products stream (`full_refresh`, bulk export daily)

### `products`: one row per product. Key `product_id`. No date axis.

product_title, handle, product_type, vendor, tags, status (`active`/`archived`/`draft`),
created_at, updated_at, published_at, variant_count, **image_url** (the featured media's
preview image URL on Shopify's CDN; NULL when the product has no media), pulled_at.

### `variants`: one row per variant. Key `variant_id`. No date axis.

product_id plus the product columns (product_title, handle, product_type, vendor, tags,
product_status), sku, variant_title, price (selling price, incl. tax when the shop's
prices do), compare_at_price (MRP / strike-through price; NULL when unset),
inventory_policy (`deny` = stop selling at 0, `continue` = oversell), barcode, taxable,
position, inventory_item_id (join to `inventory_level_snapshot`), tracked,
requires_shipping, **unit_cost** (the merchant's cost; **NULL when not entered, never 0**:
a 0 would read as 100% margin), created_at, updated_at, **image_url** (the variant's own
image URL; NULL when it has none, in which case the product's `products.image_url` is the
picture to show), pulled_at.

Images are URLs only (never downloaded). The variant image comes from `ProductVariant.image`,
deprecated in favour of the `media` connection, which a bulk export cannot nest under
variants; Shopify still serves it in 2026-07. Raw landed before 2-Oct-2026 has no image
fields: the column is NULL until the next daily products sync replaces it.

## Locations stream (`full_refresh`)

### `locations`: one row per location (inactive included). Key `location_id`. No date axis.

name, is_active, fulfills_online_orders, has_active_inventory, city, province,
province_code, country_code, zip, created_at, deactivated_at. Which locations count as
"stocking" for a brand is a configuration decision (Munim's `_phys_store_ids`), not a column.

## Inventory levels stream (`snapshot`, daily)

### `inventory_level_snapshot`: one row per day × inventory item × location. Key `(snapshot_date, inventory_item_id, location_id)`. Date `snapshot_date`.

snapshot_date (shop-local day of the pull), snapshot_at, inventory_item_id, sku, tracked,
location_id, available, on_hand, committed, incoming (Shopify inventory quantity names).
Gotchas: **history starts at the first sync** (Shopify has no past levels; accepted);
`available` can be negative for `continue` variants; merchants keep placeholder counts
(3,600, 2,000…), so flag round numbers before summing stock value. A day the sync did not
run has no snapshot (no carry-forward is invented).

## Shipping config stream (`snapshot`, daily)

### `shipping_rules`: one row per day × rule. Key `(snapshot_date, rule_kind, rule_id)`. Date `snapshot_date`.

| rule_kind | What it is | Columns used |
|---|---|---|
| `delivery_method` | a rate in a delivery profile zone | profile_id, profile_name, is_default_profile, zone_name, name, active, rate, currency, min_subtotal / max_subtotal (order-value conditions), min_weight / max_weight |
| `free_shipping_automatic` | an automatic free-shipping discount | name (title), active, status, min_subtotal, min_quantity, max_shipping_price, starts_at, ends_at (rate = 0) |
| `free_shipping_code` | a free-shipping discount code | as above |

The free-shipping threshold a merchant advertises (a popup) is not in Shopify; compare it
with these rows. Only the first 10 zones per location group and 10 rates per zone are read
(manifest note when truncated).

## Customers stream (`incremental`, ids and counts only)

### `customers`: one row per customer. Key `customer_id`. Date `created_date`.

created_at, created_date, updated_at, number_of_orders (Shopify's lifetime count, which
includes orders before the order backfill window). Nothing else about the person is read.
When Shopify refuses protected customer data the stream lands nothing and the manifest
says why; repeat-purchase metrics are then not computable.

## Discounts stream (`incremental` by the discount's `updatedAt`, paged; scope `read_discounts`)

Without `read_discounts` the stream is skipped (manifest `notes.access` says so in plain
words) and these tables do not exist. Codes **used** per day come from `order_discounts`;
codes **created** per day come from here.

### `discounts`: one row per discount (code and automatic). Key `discount_id`. Date `created_date`.

method (`code` | `automatic`), discount_type (`basic` | `buy_x_get_y` | `free_shipping` | `app`),
value_type (`percentage` | `fixed_amount`, basic only), value_percentage (0..1), value_amount,
title, summary (not for app discounts), status (`active` | `expired` | `scheduled`),
discount_classes (comma list: ORDER, PRODUCT, SHIPPING), created_at, created_date (shop-local),
updated_at, starts_at, ends_at, usage_count (Shopify's `asyncUsageCount`: as of the discount's
last update, and it can lag), usage_limit, applies_once_per_customer, codes_count and
codes_count_precision (a code discount can hold thousands of generated codes).

**For the Munim exporter:** discount codes created per day = `discounts` where
`method = 'code'`, counted by `created_date` (or `sum(codes_count)` for generated codes);
type mix by `discount_type` × `value_type`. No metric is registered yet.

### `discount_codes`: one row per discount × code (the first 5 codes). Key `(discount_id, code)`. Date `created_date`.

code, usage_count, created_at, created_date (the discount's). Joins to `order_discounts.code`.

## Shop policies stream (`snapshot`, daily; scope `read_legal_policies`)

Feeds the policy-derived settling window (`services/data/settling.py`): structured rules when
any profile has them on, else the refund policy text when it states exactly one window
(`connectors/shopify/policy.py`), plus 7 delivery days. Config overrides it; none found = 15.

### `shop_policies`: one row per day × policy. Key `(snapshot_date, policy_id)`. Date `snapshot_date`.

policy_type (`REFUND_POLICY`, `SHIPPING_POLICY`, `PRIVACY_POLICY`, ...), title, body (HTML), url, updated_at.

### `return_rules`: one row per day × return-policy profile. Key `(snapshot_date, profile_id)`. Date `snapshot_date`.

profile_name (null for the default), is_default, rules_on (false = Shopify's return rules are
off for the profile), can_accept_returns, return_window_days (-1 = unlimited; counted from
`return_window_starting_from`, normally delivery), return_window_starting_from. Read with
Admin API 2026-10 (this one document only); when that fails the table is empty and the
manifest note `return_rules` says why.

## Sessions stream (`window`, ShopifyQL, settling 3 days)

Store visits from ShopifyQL's `sessions` dataset (`connectors/shopify/shopifyql.py`). Needs
`read_reports` **and protected customer data level 2**; without level 2 Shopify refuses the
whole field, the stream is `skipped` with Shopify's reason in `notes.access`, and every visit
metric is `not_computable` saying why. Rules that hold for every table:

- **Humans only.** Every query filters `human_or_bot_session = 'human'`; bots appear only as
  `all_sessions` / `bot_sessions` on `sessions_daily`.
- **Never sum hours into a day.** A session that crosses an hour is counted in each hour, so
  days come from their own query. Summing days into a window is the convention (a session
  across midnight counts on both days; small).
- **Completed checkout is not orders.** With GoKwik, `sessions_that_completed_checkout` sees a
  sliver of orders. Conversion is orders (canonical `orders`) ÷ `sessions`.
- **Today is partial** until the next pull; the last 3 days are re-read every pull and are
  labelled provisional.
- Ids and dimension values are Shopify's text; empty strings are NULL.

### `sessions_daily`: one row per shop-local day. Key `day`. Date `day`. Backfill 365 days.

sessions, sessions_with_cart_additions, sessions_that_reached_checkout,
sessions_that_completed_checkout (all humans), pageviews, bounce_rate (as Shopify returns it;
NULL with a manifest note if Shopify does not accept the column), all_sessions (humans +
bots), bot_sessions (= all − human). Days before the store had traffic are 0 (Shopify fills
the time series).

### `sessions_hourly`: one row per day × hour. Key `(day, hour)`. Date `day`. Backfill 90 days.

hour (0-23, shop time), hour_start_local (naive timestamp, shop time), the four funnel counts.
**Do not sum to a day** (use `sessions_daily`); for "by hour of day" shapes and intraday reads.
ShopifyQL labels each hour by its UTC instant (an IST day starts "previous day 18:30Z"); the
connector converts it to the shop's day and hour. Raw partition `hours` (the older `hourly`
held UTC hours and is ignored). A past day with fewer hours than it has is noted as
`sessions.hours.incomplete` on the stream.

### `sessions_landing_daily`: one row per day × landing page × UTM. Date `day`. Backfill 35 days.

landing_page_type, landing_page_path, utm_source, utm_medium, utm_campaign, utm_content
(= Meta ad id when tagged), utm_term (= ad set id), the four funnel counts. Each session has
one landing page and one UTM set, so a day's rows add up to that day's `sessions_daily`
unless the day had more than 1,000 combinations: only the top 1,000 by sessions are kept and
the manifest notes it (`notes["sessions.landing.truncated"]`).

### `sessions_channel_daily`: one row per day × referrer × UTM source/medium × device. Date `day`. Backfill 35 days.

referrer_source, referrer_domain, utm_source, utm_medium, device_type (Shopify's
`session_device_type`), the four funnel counts. Same top-1,000-per-day rule. Under GoKwik,
referrer credit for *orders* is lost; for *sessions* it is intact.

### `sessions_flags_daily`: one row per day × which steps sessions took. Date `day`. Backfill 90 days.

viewed_product, viewed_collection, searched, added_to_cart, started_checkout,
completed_checkout (yes/no: the session did it at least once), sessions. Humans only. Every
combination is a row (at most 64 a day), so "sessions that did X and Y" is a sum. On a GoKwik
store `completed_checkout` sees almost no purchases (PilotStore 1-Oct-2026: 6 sessions against
~145 orders), so purchase-linked session rates are gated on the share Shopify's checkout
records (`capabilities.CHECKOUT_TRACKED_MIN`).

### `search_funnel_daily`: one row per day. Backfill 365 days.

sessions_with_searches, search_sessions_with_clicks (clicked a result),
search_sessions_with_cart_additions, search_sessions_that_completed_checkout — ShopifyQL
`search_conversions`, which has no bot filter (includes bots) and no split by query.

### `web_vitals_daily`: one row per day × device. Backfill 90 days.

page_loads, lcp_p50_ms / p75 / p90, inp_p50_ms / p75 / p90 (ShopifyQL `web_performance`).
Percentiles do not combine across days; Munim's window figure is the page-load-weighted mean.

### `visitors_windows`: one row per window end × window length. Date `window_end`.

online_store_visitors over the trailing 7 / 14 / 28 / 30 / 90 days ending the last whole day,
read whole every pull (a distinct count never adds up across days). The day's own figure is
`sessions_daily.online_store_visitors`.

### Mapping to Munim's web board (`web-flow`)

Munim's web board is built on event-level tables (`fact_web_event`, `fact_web_event_item`,
synthetic today) and counts distinct sessions per window. ShopifyQL gives aggregates, so these
tables feed the session-aggregate numbers and nothing event-level is pretended.

| Munim | From here | Notes |
|---|---|---|
| `sessions` (`fact_web_event` distinct `munim_session_id`) | `sessions_daily.sessions` | humans only; window = sum of days |
| `cart_sessions` | `sessions_with_cart_additions` | |
| `checkout_sessions` | `sessions_that_reached_checkout` | meaningless after a GoKwik go-live |
| `purchase_sessions`, `website_conversion_rate` | **orders** ÷ `sessions` (metric `orders_per_session`) | not `sessions_that_completed_checkout` |
| `cart_to_purchase_rate` | orders ÷ cart sessions (metric `cart_to_order_rate`) | |
| `native_session_funnel_hourly`, `segment_type = 'overall'` | `sessions_hourly` (`period_start` = `hour_start_local`) | Munim's own rule: do not sum hours |
| `native_session_funnel_hourly`, `segment_type = 'device'` / `'referrer_source'` | `sessions_channel_daily` by `device_type` / `utm_source` | **daily**, not hourly (an hourly breakdown is one more partition if a tile needs it) |
| `funnel_revenue_exposure` segments `device_type`, `utm_source`, `landing_page` | `sessions_channel_daily`, `sessions_landing_daily` | `new_vs_returning` is not available (no client id) |
| `net_sales_identity` (sessions × conversion × AOV) | `sessions_daily` + `orders` | |
| stat band "sessions today to hour H" | latest pull of today in `sessions_daily` (as of the pull, not hour H) | hourly rows cannot be summed |
| `view_sessions` / `session_to_view_rate` (product view stage) | none | needs events |

Unfillable without a web pixel (event-level): search (`native_search_daily`, all `search_*`),
SKU views and carts (`fact_web_event_item`, `product_opportunity_score`, `sku_*`), payment
attempts and failures (`payment_*`), mobile experience (`mobile_*`: errors, page load,
latency), journeys (`journey_*`), unique clients and new vs returning visitors, and the
product-view stage. Site health (`fact_site_probe_minute`) is a probe, not Shopify. Those
metrics stay `not_computable` (`needs` the `web_pixel_events` stream) and the board hides
them.

## Capability gating

Every registry metric declares the source streams it needs
(`metric_registry.REGISTRY[m]["needs"] = [{"source": "shopify", "stream": "orders"}]`).
Before computing, `metric_registry.run` checks the manifest: the source must be connected
(`accounts.<source>`), the stream synced (`streams["<source>/<stream>"]`, or for old
manifests a table from it) and not `skipped`. Otherwise the answer is
`{"status": "not_computable", "unblocker": "...", "missing": {"source", "stream"}}`,
never a 0. A metric built on a stream nobody has built yet (Shopify web-pixel events,
ShopifyQL sessions, Meta insights) is declared with that stream and stays honestly
not computable for a Shopify-only brand; the board hides it rather than showing zeros.

## Tenancy

Every table above is written under `tenant=<id>` and every row carries that `tenant_id`;
metrics filter on it again. `tests/test_shopify_streams.py::test_every_new_table_is_tenant_scoped`
pulls every stream for one tenant and checks no other tenant gets a file or a row.
