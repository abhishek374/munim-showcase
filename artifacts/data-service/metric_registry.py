"""
v4 metric-function registry (assembly + dispatch).

The algorithmic board metrics as first-class, parameterised, registered
functions. ONE computation per number: a board tile and Ask's /data/metric
executor both call THESE, so the two can never disagree (Option B / §4a of the
migration spec — reuse the board's own computation, no second implementation).

The functions live in per-board modules under metrics/ (metrics/inventory.py,
…). This file assembles them into REGISTRY and dispatches. Each entry is
inspectable — id, params, inputs, formula, consuming board — and mirrored for
review in METRICS.md.

Capabilities the executor layers on top (main.py):
  • ephemeral run — a parameterised call executed for one answer and NOT
    registered (run → return, no persistence);
  • approve-first registration — turning an ad-hoc metric into a permanent named
    entry here is a human-approved step, never something the model does alone.
"""
from __future__ import annotations

from metrics import basket as _basket
from metrics import first_order as _first
from metrics import forecast_accuracy as _fcst
from metrics import forecast_month as _fmon
from metrics import hourly_pace as _hpace
from metrics import input_metrics as _inputs
from metrics import inventory as _inv
from metrics import launch_pace as _launch
from metrics import meta_ads as _meta
from metrics import peak_week as _peak
from metrics import pricing as _pricing
from metrics import sales as _sales
from metrics import shopify_sales as _ssales
from metrics import shopify_sessions as _shop
from metrics import shopify_web as _sweb
from metrics import stock_movement as _mv
from metrics import web_flow as _web

# Shopify-comparable metrics for a brand folder (4-Oct-2026, metrics/shopify_sales.py,
# METRICS.md "Shopify sales, orders, customers and codes"). Brand mode only: they read the
# d2c export's fact_order / fact_order_discount; legacy has neither and refuses them.
_BOARD_SHOPIFY = "ask-only (brand tiles are built from d2c .agents/specs/shopify-metrics-keys.md)"
_ORDER_PARAMS = ["date", "week", "month", "sales_channel", "payment_method"]
_BREAKDOWN_INPUTS = ["fact_order", "fact_returns"]
_SHOPIFY_SALES = {
    "shopify_gross_sales": {
        "fn": _ssales.gross_sales, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_order.gross_sales_inr) by order date: line price × quantity before discounts, ex tax (Shopify's Gross sales; cancelled and test orders excluded).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_discounts": {
        "fn": _ssales.discounts, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_order.discount_inr) by order date: line and order-level discounts, ex tax (Shopify's Discounts; shipping discounts are inside shipping charges).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_returns": {
        "fn": _ssales.returns, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_returns.refund_value_inr) by REFUND date: the ex-tax value of refunded lines (Shopify's Returns), plus orders GoKwik refunded itself (tag Refund_credited, no Shopify refund: the whole order, dated on its last update; source 'GoKwik tag'). Days from capabilities.json freshness.settling_from on are flagged settling.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_net_sales": {
        "fn": _ssales.net_sales, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_order.net_sales_inr) by order date: gross - discounts, ex tax, BEFORE returns — Munim's net sales (= v4_trading_day.net_sales); returns sit beside it.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_shipping_charges": {
        "fn": _ssales.shipping_charges, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_order.shipping_inr) by order date: shipping charged after shipping discounts, ex tax (Shopify's Shipping charges; shipping refunds are not netted).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_taxes": {
        "fn": _ssales.taxes, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "SUM(fact_order.tax_inr) by order date - SUM(fact_returns.refund_tax_inr) by refund date (Shopify's Taxes: tax charged on lines and shipping, less tax refunded).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_total_sales": {
        "fn": _ssales.total_sales, "unit": "INR", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "gross sales - discounts - returns + shipping charges + taxes (Shopify's Total sales), each dated as Shopify dates it.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_sales_breakdown": {
        "fn": _ssales.sales_breakdown, "unit": "INR", "params": ["component", *_ORDER_PARAMS], "inputs": _BREAKDOWN_INPUTS,
        "formula": "Shopify's Total sales breakdown as rows (component, value): gross sales, discounts, returns, net sales, shipping charges, taxes, total sales.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_order_share": {
        "fn": _ssales.order_share, "unit": "%", "params": _ORDER_PARAMS, "inputs": ["fact_order"],
        "formula": "Orders of each payment method (cod / prepaid) or sales channel ÷ all orders × 100 in the window; rows carry orders, net sales, net-sales share and AOV.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_order_return_rate": {
        "fn": _ssales.order_return_rate, "unit": "%", "params": _ORDER_PARAMS, "inputs": _BREAKDOWN_INPUTS,
        "formula": "Orders placed in the window with at least one refunded line so far ÷ orders placed in the window × 100 (an order cohort: still maturing for orders inside the settling window).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_returning_customer_rate": {
        "fn": _ssales.returning_customer_rate, "unit": "%", "params": _ORDER_PARAMS, "inputs": ["fact_order"],
        "formula": "Customers with an order in the period who had ordered before (an earlier order in the synced history) ÷ customers with an order in the period × 100 (Shopify's Returning customer rate). Identified customers only.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_returning_customers": {
        "fn": _ssales.returning_customers, "unit": "customers", "params": _ORDER_PARAMS, "inputs": ["fact_order"],
        "formula": "COUNT(DISTINCT customer) with an order in the period that was not their first order in the synced history.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_first_time_customers": {
        "fn": _ssales.first_time_customers, "unit": "customers", "params": _ORDER_PARAMS, "inputs": ["fact_order"],
        "formula": "COUNT(DISTINCT customer) whose first order in the synced history falls in the period.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_product_unit_return_rate": {
        "fn": _ssales.product_unit_return_rate, "unit": "%", "params": ["product_id", "sku_id", "category"],
        "inputs": ["fact_order_line", "fact_returns", "dim_sku"],
        "formula": "SUM(returned units, by refund date) ÷ SUM(units sold, by order date) × 100, by product (Shopify's returned quantity rate); rows carry returned value and the top return reasons.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_abc_net_sales": {
        "fn": _ssales.abc_net_sales, "unit": "INR", "params": ["sku_id", "product_id", "abc_grade"],
        "inputs": ["sales_sku_day", "dim_sku"],
        "formula": "Net sales per variant ranked with Shopify's ABC grade (A = first 80% of net sales, B = next 15%, C = last 5%; default the last 28 days); by abc_grade, each grade's net sales.",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_abc_sku_count": {
        "fn": _ssales.abc_sku_count, "unit": "count", "params": ["abc_grade", "product_id"],
        "inputs": ["sales_sku_day", "dim_sku"],
        "formula": "Variants (or products) in each ABC grade over the window (default the last 28 days).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_cost_coverage": {
        "fn": _ssales.cost_coverage, "unit": "%", "params": ["date", "week", "month"], "inputs": ["fact_order_line"],
        "formula": "Net sales on lines with a unit cost recorded ÷ all net sales × 100, gift cards left out (Shopify's net sales with / without cost recorded, as a share).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_net_sales_with_cost": {
        "fn": _ssales.net_sales_with_cost, "unit": "INR", "params": ["date", "week", "month"], "inputs": ["fact_order_line"],
        "formula": "SUM(net_sales_inr) on lines whose variant has a unit cost (cogs_inr not null), gift cards left out (Shopify's Net sales with cost recorded).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_net_sales_without_cost": {
        "fn": _ssales.net_sales_without_cost, "unit": "INR", "params": ["date", "week", "month"], "inputs": ["fact_order_line"],
        "formula": "SUM(net_sales_inr) on lines with no unit cost recorded, gift cards left out (Shopify's Net sales without cost recorded).",
        "board": _BOARD_SHOPIFY,
    },
    "shopify_new_discount_codes": {
        "fn": _ssales.new_discount_codes, "unit": "codes", "params": ["date", "week", "month"],
        "inputs": ["fact_order_discount"],
        "formula": "Discount codes (case-insensitive) whose first use in the synced orders falls in the window / on each day.",
        "board": _BOARD_SHOPIFY,
    },
}


REGISTRY = {
    "capital_in_stock": {
        "fn": _inv.capital_in_stock,
        "unit": "INR",
        "params": ["store_id", "category", "is_perishable", "age_bucket"],
        "inputs": ["inventory_snapshot", "dim_sku", "dim_store"],
        "formula": "SUM(stock_value_inr) at the latest snapshot, physical stores only.",
        "board": "inventory-aging:stat-band",
    },
    "frozen_capital": {
        "fn": _inv.frozen_capital,
        "unit": "INR",
        "params": ["store_id", "category", "is_perishable"],
        "inputs": ["inventory_snapshot", "dim_sku", "dim_store"],
        "formula": (
            "SUM(stock_value_inr) where days_since_last_sale >= the ageing floor "
            "(evergreen 60d, occasion 30d) at the latest snapshot, physical stores. "
            "Group by is_perishable for the perishable/evergreen split."
        ),
        "board": "inventory-aging:stat-band",
    },
    "transfer_freeable": {
        "fn": _inv.transfer_freeable,
        "unit": "INR",
        "params": ["store_id", "to_store_id"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku"],
        "formula": (
            "SUM(value_released_inr) over the greedy per-SKU transfer plan "
            "(source idle-surplus → sink under-cover-and-selling); no new spend."
        ),
        "board": "inventory-aging:transfers",
    },
    "stockouts_on_sellers": {
        "fn": _inv.stockouts_on_sellers,
        "unit": "count",
        "params": ["store_id", "category"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku"],
        "formula": "COUNT of ranged-and-selling SKUs at qty 0 (15-day velocity above the selling gate), latest snapshot, physical.",
        "board": "inventory-aging:stat-band",
    },
    "stockout_risk_per_day": {
        "fn": _inv.stockout_risk_per_day,
        "unit": "INR/day",
        "params": ["store_id", "category"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku"],
        "formula": "SUM(15-day velocity × list_price) over stock-out-on-seller rows — rupees/day of unserved demand.",
        "board": "inventory-aging:stat-band",
    },
    "stockout_lost_sales": {
        "fn": _inv.stockout_lost_sales,
        "unit": "INR",
        "params": ["store_id", "sku_id", "category"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku", "dim_store"],
        "formula": (
            "SUM over SKU×store pairs at zero on hand in the window of: the store's OWN in-stock "
            "sell-through (units/day on in-stock days, 28d before the window + the window) × days at zero "
            "× realised price at that store. Sellers only (15-day gate); an estimate assuming displaced, "
            "not substituted, demand — never a verified cause."
        ),
        "board": "ask-only (actions-across-boards §19.3 investigation estimate; no board tile yet)",
    },
    "dead_stock_value": {
        "fn": _inv.dead_stock_value,
        "unit": "INR",
        "params": ["dead_kind"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku"],
        "formula": "SUM(stock_value_inr) of SKU×store rows with stock on hand, past the ageing floor, barely moving; split store-dead (sells elsewhere) vs network-dead.",
        "board": "inventory-aging:dead-stock",
    },
    "return_exposure_value": {
        "fn": _inv.return_exposure_value,
        "unit": "INR",
        "params": ["sku_id", "category", "stuck"],
        "inputs": ["fact_returns", "fact_order_line", "inventory_snapshot", "dim_sku"],
        "formula": (
            "SUM(refund_value_inr + restock_value_inr) per SKU, trailing 28 days — refund "
            "cost plus the value of returns disposed 'restock' (valued at the SKU's own "
            "unit cost). Filter stuck=True for SKUs whose restock rate clears 75% (well "
            "above the ~62% network baseline)."
        ),
        "board": "inventory-aging:return-exposure",
    },
    "days_of_cover": {
        "fn": _inv.days_of_cover,
        "unit": "days",
        "params": [],
        "inputs": ["inventory_snapshot", "sales_sku_day"],
        "formula": "capital in stock ÷ trailing daily COGS — network days of cover.",
        "board": "inventory-aging:stat-band",
    },
    "inventory_to_sales_index": {
        "fn": _inv.inventory_to_sales_index,
        "unit": "index",
        "params": ["category"],
        "inputs": ["inventory_snapshot", "sales_sku_day", "dim_sku"],
        "formula": "inventory share ÷ sales share × 100 per category (>100 over-stocked, <100 starved); 7-day sales window.",
        "board": "inventory-aging:index",
    },
    "gmroi": {
        "fn": _inv.gmroi,
        "unit": "ratio",
        "params": [],
        "inputs": ["inventory_snapshot", "sales_sku_day"],
        "formula": "annualised gross margin ÷ average inventory at cost (ratio of sums), latest week.",
        "board": "inventory-aging:scorecard",
    },
    "turns": {
        "fn": _inv.turns,
        "unit": "ratio",
        "params": [],
        "inputs": ["inventory_snapshot", "sales_sku_day"],
        "formula": "annualised COGS ÷ average inventory at cost, latest week.",
        "board": "inventory-aging:scorecard",
    },
    "aged_pct": {
        "fn": _inv.aged_pct,
        "unit": "%",
        "params": [],
        "inputs": ["inventory_snapshot"],
        "formula": "aged stock value (≥60d) ÷ total stock value × 100, latest week close.",
        "board": "inventory-aging:scorecard",
    },
    "avg_stock_age_days": {
        "fn": _inv.avg_stock_age_days,
        "unit": "days",
        "params": [],
        "inputs": ["inventory_snapshot"],
        "formula": (
            "value-weighted average days_since_last_sale over on-hand stock, latest week "
            "close — freshness proxy (no receipt date is recorded, so this reads recency "
            "of movement, not shelf-arrival age)."
        ),
        "board": "inventory-aging:stat-band",
    },
    "stockout_rate": {
        "fn": _inv.stockout_rate,
        "unit": "%",
        "params": [],
        "inputs": ["inventory_snapshot", "sales_sku_day"],
        "formula": "ranged-and-selling SKU×store pairs at zero ÷ ranged-and-selling pairs × 100.",
        "board": "inventory-aging:scorecard",
    },
    "target_v4": {
        "fn": _sales.target_v4,
        "unit": "INR",
        "params": ["store_id", "month"],
        "inputs": ["targets", "agg_trading_day"],
        "formula": "SUM(target_inr), month defaults to the latest trading month if the caller doesn't pass one.",
        "board": "ask-only (no board tile yet)",
    },
    "vs_target": {
        "fn": _sales.vs_target,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["agg_trading_day", "targets"],
        "formula": (
            "MTD net_sales_inr (store grain, latest trading month) ÷ that store's "
            "full-month target_inr × 100. v1: not day-of-month prorated."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "mtd_pace_v4": {
        "fn": _sales.mtd_pace_v4,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["agg_trading_day", "targets"],
        "formula": (
            "round(MTD net_sales_inr / round(target_inr * day_of_month / days_in_month) * 100) "
            "— same day-of-month proration as analytics/routes/network.ts's mtdPace."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "funnel_revenue_exposure": {
        "fn": _web.funnel_revenue_exposure,
        "unit": "INR",
        "params": ["stage", "device_type", "utm_source", "new_vs_returning", "landing_page"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "ESTIMATED recoverable exposure, per stage, counterfactual: eligible sessions (actual) "
            "× max(baseline stage rate - actual stage rate, 0) × product of every LATER stage's "
            "baseline rate × baseline orders-per-purchasing-session × baseline AOV (fact_order_line's "
            "online_aov, same source the L0 revenue identity uses). dimension=['stage'] ranks all four "
            "stages independently — NOT additive across stages, each stage's figure assumes every "
            "other stage holds at baseline, so summing them double-counts the same eventual purchase. "
            "dimension=['device_type'|'utm_source'|'new_vs_returning'] breaks down ONE stage by segment "
            "(filters=[{column:'stage', value:...}] picks which; defaults to checkout_to_purchase). "
            "Positive only. date_range.lastNDays sets the window (default 1 day)."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "product_journey_role": {
        "fn": _web.product_journey_role,
        "unit": "sessions",
        "params": ["sku_id", "role"],
        "inputs": ["fact_web_event_item", "fact_web_event"],
        "formula": (
            "COUNT of sessions where a SKU played role ∈ {entry, cart_initiator, direct_purchase, "
            "substitute} — entry/cart_initiator are the first-touched SKU per session by event "
            "timestamp; substitute is viewed/added in a session that purchased a DIFFERENT sku. "
            "Journey association, not causal influence — see the table's useWhen caveat."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "journey_path_sessions": {
        "fn": _web.journey_path_sessions,
        "unit": "sessions",
        "params": ["path", "event"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Sessions per full stage path (dimension=['path'], top 20 by sessions), where each "
            "session's events are mapped to stages — land (session_start), search (search_submitted), "
            "product (product_view), cart (add/remove_from_cart), checkout (checkout_start, "
            "payment_attempt, purchase_failed), purchase — in time order with consecutive duplicate "
            "stages collapsed, ending in 'exit' unless it purchased. filters=[{column:'event', value:...}] "
            "(a name or 'a,b', up to 3, AND) keeps only the SEGMENT: sessions containing all of them; "
            "event names are the raw event_name values plus the column-derived ones "
            "(search_suggestion_click, search_without_suggestions, client_error, payment_retry, "
            "payment_failed_technical, payment_failed_card_auth). Window: date_range.lastNDays ∈ "
            "{7, 14, 28} (default 7) ending at the latest tracked date; fact_web_event directly, never "
            "the native_* hourly mirrors."
        ),
        "board": "web-flow:journeys",
    },
    "journey_event_reach": {
        "fn": _web.journey_event_reach,
        "unit": "%",
        "params": ["event"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Sessions containing ALL of the segment's events (filters=[{column:'event', value:...}], "
            "up to 3, AND — required) ÷ all sessions in the window × 100. Same 7/14/28-day windows and "
            "event names as journey_path_sessions."
        ),
        "board": "web-flow:journeys",
    },
    "journey_stage_transitions": {
        "fn": _web.journey_stage_transitions,
        "unit": "sessions",
        "params": ["from_stage", "to_stage", "event"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Distinct sessions per stage → next-stage step (dimension=['from_stage','to_stage']) over "
            "the same collapsed stage paths journey_path_sessions uses — the Sankey's links. A session "
            "that repeats a step counts once on it; to_stage='exit' is a session that ended without "
            "purchasing. Same event filter and 7/14/28-day windows."
        ),
        "board": "web-flow:journeys",
    },
    "journey_event_purchase_rate": {
        "fn": _web.journey_event_purchase_rate,
        "unit": "%",
        "params": ["contains_event", "event"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Sessions with a Pixel purchase ÷ sessions × 100, split by whether the session contained "
            "the segment in filters=[{column:'event', value:...}] (up to 3 events, AND — required) — "
            "dimension=['contains_event'] returns a 'with' and a 'without' row; no dimension returns "
            "the 'with' rate. An association between the event(s) and buying, never a causal lift. "
            "Same 7/14/28-day windows and event names as journey_path_sessions."
        ),
        "board": "web-flow:journeys",
    },
    "product_stock_context": {
        "fn": _web.product_stock_context,
        "unit": "touches",
        "params": ["sku_id", "item_action", "stock_status"],
        "inputs": ["fact_web_event_item", "fact_web_event", "inventory_snapshot"],
        "formula": (
            "COUNT of event-item touches (viewed/added/purchased) by network stock_status ∈ "
            "{in_stock, out_of_stock, unknown}, resolved via an AS-OF join to inventory_snapshot — "
            "the latest snapshot dated AT OR BEFORE the event's own date, per SKU, never the current/"
            "latest snapshot applied retroactively. 'unknown' means no snapshot exists that early "
            "(a SKU launched after snapshot history starts) — never silently defaulted to in or out."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "web_kpi_today_cumulative": {
        "fn": _web.web_kpi_today_cumulative,
        "unit": "varies by metric",
        "params": ["metric", "hour"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "The latest tracked date's CUMULATIVE (midnight-through-hour) value of one heartbeat KPI — "
            "pass filters=[{column:'metric', value:...}, {column:'hour', value:0-23}] (hour required). "
            "Pairs with web_kpi_baseline's matching 'hour' filter for a same-hour comparison — comparing "
            "this against a full-day baseline, or a single hour-bucket against this, is the part-vs-whole "
            "mistake that shipped once (44 orders judged against a 558 full-day baseline)."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "web_conversion_window": {
        "fn": _web.web_conversion_window,
        "unit": "%",
        "params": [],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "Website conversion over ONE window: purchasing sessions ÷ sessions across the window's days "
            "(Pixel-observed, the same daily series the heartbeat baseline reads). Honours the full dateRange "
            "grammar — {lastNDays: n, offsetPeriods: k, offsetDays: d} — so 'this week', 'the 28 days before "
            "it' and 'the four prior weeks' are one function called with different windows."
        ),
        "board": "web-flow",
    },
    "web_kpi_baseline": {
        "fn": _web.web_kpi_baseline,
        "unit": "varies by metric",
        "params": ["metric", "hour"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "MEDIAN over the same weekday, trailing 4 occurrences before as_of — pass "
            "filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}]. "
            "Add {column:'hour', value:0-23} for a same-hour intraday baseline (cumulative-through-hour on "
            "comparable weekdays) — pair with web_kpi_today_cumulative's matching hour for the live heartbeat. "
            "as_of defaults to the latest tracked date; date_range.lastNDays shifts it back."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "net_sales_gap_contribution": {
        "fn": _web.net_sales_gap_contribution,
        "unit": "INR",
        "params": ["term"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "Log-mean (Divisia) exact decomposition of the online_net_sales gap (actual - weekday "
            "baseline) across sessions × website_conversion_rate × orders_per_purchasing_session × "
            "online_aov — dimension=['term'] returns all 4, summing EXACTLY to the total gap (unlike "
            "a naive one-at-a-time swap, which leaves an interaction residual)."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "sku_entry_sessions": {
        "fn": _web.sku_entry_sessions,
        "unit": "sessions",
        "params": ["sku_id", "category"],
        "inputs": ["fact_web_event_item", "fact_web_event", "dim_sku"],
        "formula": "COUNT of sessions where this SKU was the first product viewed (real first-touch by event timestamp). date_range.lastNDays sets the window (default 30 days).",
        "board": "ask-only (no board tile yet)",
    },
    "sku_view_to_cart_rate": {
        "fn": _web.sku_view_to_cart_rate,
        "unit": "%",
        "params": ["sku_id"],
        "inputs": ["fact_web_event_item", "fact_web_event"],
        "formula": "adds / views × 100, per SKU. With no dimension: the rate of the SKUs in scope, recomputed as SUM(adds) / SUM(views) × 100 (every SKU, or the category / SKU filtered to) — never a sum of per-SKU rates.",
        "board": "ask-only (no board tile yet)",
    },
    "sku_cart_to_purchase_rate": {
        "fn": _web.sku_cart_to_purchase_rate,
        "unit": "%",
        "params": ["sku_id"],
        "inputs": ["fact_web_event_item", "fact_web_event"],
        "formula": "purchases / adds × 100, per SKU. With no dimension: the rate of the SKUs in scope, recomputed as SUM(purchases) / SUM(adds) × 100 — never a sum of per-SKU rates.",
        "board": "ask-only (no board tile yet)",
    },
    "sku_purchase_rate_vs_category_gap": {
        "fn": _web.sku_purchase_rate_vs_category_gap,
        "unit": "pp",
        "params": ["sku_id"],
        "inputs": ["fact_web_event_item", "fact_web_event", "dim_sku"],
        "formula": "this SKU's cart_to_purchase_rate minus its own category's median rate — an in-category benchmark, not network-wide. One value per SKU with no total across SKUs: needs dimension=['sku_id'] or a filter on one sku_id.",
        "board": "ask-only (no board tile yet)",
    },
    "search_query_sessions": {
        "fn": _web.search_query_sessions,
        "unit": "sessions",
        "params": ["search_query"],
        "inputs": ["fact_web_event"],
        "formula": (
            "COUNT of distinct sessions that searched this query in the window (session grain) — the "
            "denominator search_to_cart_rate/search_to_purchase_rate/search_post_search_view_rate all "
            "divide by, so the Search tile's volume column and its rate columns can never disagree. "
            "date_range.lastNDays sets the window (default 7)."
        ),
        "board": "web-flow:search (opportunity table)",
    },
    "search_post_search_view_rate": {
        "fn": _web.search_post_search_view_rate,
        "unit": "%",
        "params": ["search_query"],
        "inputs": ["fact_web_event"],
        "formula": (
            "% of a query's search sessions with a product_view AFTERWARD in the same session. NOT "
            "click-through rate — no result-impression/click events exist, so which displayed result (if "
            "any) was clicked can't be proven; this measures post-search behavior, a real weaker claim. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "search_to_cart_rate": {
        "fn": _web.search_to_cart_rate,
        "unit": "%",
        "params": ["search_query"],
        "inputs": ["fact_web_event"],
        "formula": "% of a query's search sessions with an add_to_cart afterward, same session. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.",
        "board": "web-flow:search (opportunity table)",
    },
    "search_to_purchase_rate": {
        "fn": _web.search_to_purchase_rate,
        "unit": "%",
        "params": ["search_query"],
        "inputs": ["fact_web_event"],
        "formula": "% of a query's search sessions with a purchase afterward, same session. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.",
        "board": "web-flow:search (opportunity table)",
    },
    "search_revenue_exposure": {
        "fn": _web.search_revenue_exposure,
        "unit": "INR",
        "params": ["search_query"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "This query's search-to-purchase rate gap vs its own trailing 28-day baseline, × search "
            "sessions in the window, × baseline AOV. Positive only. Estimate, not guaranteed lost revenue."
        ),
        "board": "web-flow:search (opportunity table)",
    },
    "search_suggestion_ctr": {
        "fn": _web.search_suggestion_ctr,
        "unit": "%",
        "params": ["search_query"],
        "inputs": ["fact_web_event"],
        "formula": (
            "sessions that clicked an autocomplete SUGGESTION / sessions shown suggestions × 100, per query "
            "(fact_web_event.suggestion_clicked / suggestions_shown on search_submitted rows). Suggestion "
            "click-through only — a results-PAGE click is still not captured in this dataset. "
            "date_range.lastNDays sets the window (default 7). With no dimension: the CTR across the queries in scope, recomputed as SUM(sessions that clicked) / SUM(sessions shown suggestions) × 100."
        ),
        "board": "web-flow:search (opportunity table)",
    },
    "search_query_diagnosis": {
        "fn": _web.search_query_diagnosis,
        "unit": "code",
        "params": ["search_query", "diagnosis"],
        "inputs": ["fact_web_event"],
        "formula": (
            "First failing stage per query, as a code: 1 assortment_relevance_gap (zero-result rate ≥ 50%), "
            "2 suggestions_relevance_problem (suggestion CTR < 0.75 × population median), 3 "
            "product_pricing_proposition_problem (search→cart < 0.75 × median), 4 checkout_payment_problem "
            "(post-search cart→purchase < 0.75 × median), 0 performing_well, 5 insufficient_evidence (< 30 search "
            "sessions). dimension=['search_query'(,'diagnosis')] → code per query; dimension=['diagnosis'] → "
            "COUNT of queries per bucket. Medians are over the whole population in the same window, computed "
            "before any search_query filter."
        ),
        "board": "web-flow:search (opportunity table)",
    },
    "sku_view_sessions": {
        "fn": _web.sku_view_sessions,
        "unit": "sessions",
        "params": ["sku_id", "category"],
        "inputs": ["fact_web_event_item", "fact_web_event", "dim_sku"],
        "formula": (
            "COUNT of sessions that viewed this SKU in the window — the denominator sku_view_to_cart_rate "
            "uses, from the same frame. date_range.lastNDays sets the window (default 30)."
        ),
        "board": "web-flow:product (performance snapshot)",
    },
    "sku_purchase_sessions": {
        "fn": _web.sku_purchase_sessions,
        "unit": "sessions",
        "params": ["sku_id", "category"],
        "inputs": ["fact_web_event_item", "fact_web_event", "dim_sku"],
        "formula": (
            "COUNT of sessions that purchased this SKU in the window (Pixel-observed item_action='purchased') — the "
            "numerator sku_cart_to_purchase_rate uses. Authoritative per-SKU orders/₹ are fact_order_line.orders / "
            "sku_net_sales. date_range.lastNDays sets the window (default 30)."
        ),
        "board": "web-flow:product (performance snapshot)",
    },
    "product_opportunity_score": {
        "fn": _web.product_opportunity_score,
        "unit": "INR",
        "params": ["sku_id", "category", "opportunity", "signal"],
        "inputs": ["fact_web_event_item", "fact_web_event", "dim_sku", "inventory_snapshot", "fact_order_line"],
        "formula": (
            "3-Sep multi-signal redesign. 4 independent signals per SKU, each a RATIO vs its own benchmark "
            "(never a raw count): views_trend (evidence SHARE of total network views vs baseline share — "
            "corrected for site-wide growth), v2c_level (view→cart vs category median), c2p_level (cart→purchase "
            "vs category median), c2p_trend (evidence cart→purchase vs this SKU's OWN baseline-window rate). "
            "investigate_checkout_friction / improve_page_price_offer / recover each require their OWN defining "
            "signal bad AND ≥2 of the 4 signals bad total — a second, independent signal must corroborate, not "
            "just the one that names the label (fixes the old design converging almost every top SKU on "
            "improve_page_price_offer, whose only gate was views≥median, a size test, not a quality test). "
            "replenish (stock fact) and promote (upside: converts fine, low exposure) are not gated the same way. "
            "₹ = rate gap × relevant evidence-window session count × trailing-28d AOV. date_range.lastNDays picks "
            "the EVIDENCE window (default 30; 1='yesterday', 7='7d' — floored to 3 days, never a literal single "
            "day) and recomputes both the ranking and every number shown, each against its own trailing-28-day "
            "baseline immediately before it. dimension=['sku_id'(,'opportunity')] → the ₹ table; ['opportunity'] "
            "→ indicative per-pattern sum; ['sku_id','signal'] → the per-signal index breakdown (or "
            "'signals_bad_count') instead of ₹, so two SKUs sharing a label can show different underlying "
            "evidence. Grouping by sku_id decorates rows with _image/_name (dim_sku)."
        ),
        "board": "web-flow:product (opportunities table)",
    },
    "mobile_error_session_rate_by_period": {
        "fn": _web.mobile_error_session_rate_by_period,
        "unit": "%",
        "params": ["period", "browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": (
            "mobile_error_session_rate per calendar day, then the MEAN of daily values per period — "
            "dimension=['period'] → yesterday / last_7d_avg / last_30d_avg / last_month_avg / current_month_avg / "
            "last_same_weekday. Segment filters only (period is the sole grouping)."
        ),
        "board": "web-flow:mobile-experience (period rows)",
    },
    "mobile_page_load_p75_by_period": {
        "fn": _web.mobile_page_load_p75_by_period,
        "unit": "ms",
        "params": ["period", "browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": "daily p75 of page_load_ms, mean of the daily p75s per period — same periods/filters as mobile_error_session_rate_by_period.",
        "board": "web-flow:mobile-experience (period rows)",
    },
    "mobile_interaction_latency_median_by_period": {
        "fn": _web.mobile_interaction_latency_median_by_period,
        "unit": "ms",
        "params": ["period", "browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": "daily median of interaction_latency_ms (tap events only), mean of the daily medians per period — same periods/filters.",
        "board": "web-flow:mobile-experience (period rows)",
    },
    "mobile_conversion_loss_by_period": {
        "fn": _web.mobile_conversion_loss_by_period,
        "unit": "pp",
        "params": ["period", "browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": "daily mobile_conversion_loss (clean − errored session conversion, pp), mean per period; days with no errored sessions excluded, not read as 0. Association, not causation.",
        "board": "web-flow:mobile-experience (period rows)",
    },
    "payment_failure_rate_by_period": {
        "fn": _web.payment_failure_rate_by_period,
        "unit": "%",
        "params": ["period", "payment_gateway", "payment_method", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "attempt-grain daily failure rate (payment_failure_rate_by_segment's frame), mean per period — "
            "dimension=['period','payment_gateway'] gives each gateway its OWN rate, never blended; ['period'] alone "
            "is overall. Periods: yesterday / last_7d_avg / last_30d_avg / last_month_avg / current_month_avg / last_same_weekday."
        ),
        "board": "web-flow:payments (period rows)",
    },
    "payment_attempt_to_purchase_rate_by_period": {
        "fn": _web.payment_attempt_to_purchase_rate_by_period,
        "unit": "%",
        "params": ["period", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": "daily purchase sessions / payment_attempt sessions × 100 (payment_success_rate's definition), mean per period. Overall across gateways by design.",
        "board": "web-flow:payments (period rows)",
    },
    "checkout_to_purchase_rate_by_period": {
        "fn": _web.checkout_to_purchase_rate_by_period,
        "unit": "%",
        "params": ["period", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": "daily purchase sessions / checkout_start sessions × 100 (checkout_to_purchase_rate's definition), mean per period. Overall across gateways by design.",
        "board": "web-flow:payments (period rows)",
    },
    "site_probe_percentile": {
        "fn": _web.site_probe_percentile,
        "unit": "ms",
        "params": ["probe_type", "percentile"],
        "inputs": ["fact_site_probe_minute"],
        "formula": (
            "response_time_ms QUANTILE (0.5 median / 0.75 p75 / 0.95 p95, filters=[{column:'percentile',"
            " value:...}], default p75) — never AVG, which hides the worst mobile experiences behind a "
            "healthy mean. dimension=['probe_type'] finds the slowest endpoint by comparison."
        ),
        "board": "web-flow:site-health (window columns)",
    },
    "site_probe_uptime": {
        "fn": _web.site_probe_uptime,
        "unit": "%",
        "params": ["probe_type", "scope"],
        "inputs": ["fact_site_probe_minute"],
        "formula": (
            "SUM(is_available)/COUNT(*) × 100 — the same formula as the semantic layer's site_uptime_pct "
            "ratio metric, exposed with a scope filter so the Site Health board tile reads its 'Site "
            "uptime' (scope='site', all 4 probes blended, default) and 'Checkout uptime' (scope='checkout') "
            "rows from one function. dimension=['probe_type'] breaks uptime down per probe instead, "
            "ignoring scope. Windowed like site_probe_percentile (date_range: lastNDays | mtd | start/end; "
            "no date_range = the whole 90-day probe log)."
        ),
        "board": "web-flow:site-health (window columns)",
    },
    "mobile_page_load_percentile": {
        "fn": _web.mobile_page_load_percentile,
        "unit": "ms",
        "params": ["browser", "os", "device_type", "utm_source", "event_name", "page_type", "percentile"],
        "inputs": ["fact_web_event"],
        "formula": (
            "page_load_ms QUANTILE (0.5 median / 0.75 p75 / 0.95 p95 via filters=[{column:'percentile', "
            "value:...}], default p75) — never AVG. Every device unless filtered ('mobile_' names the domain, "
            "not a baked-in device filter); dimension=['browser'|'os'|'device_type'] finds the slowest segment. "
            "date_range.lastNDays narrows the window (default: whole 120-day tracked window)."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "mobile_interaction_latency_percentile": {
        "fn": _web.mobile_interaction_latency_percentile,
        "unit": "ms",
        "params": ["browser", "os", "device_type", "utm_source", "event_name", "percentile"],
        "inputs": ["fact_web_event"],
        "formula": (
            "interaction_latency_ms QUANTILE over the rows that carry it (add_to_cart/checkout_start/"
            "payment_attempt — the tap-response moments); every other event is null and excluded, never read "
            "as 0. Same percentile filter/dimensions as mobile_page_load_percentile."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "mobile_error_session_rate": {
        "fn": _web.mobile_error_session_rate,
        "unit": "%",
        "params": ["browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": "sessions with >=1 had_error=1 event / sessions × 100 (session grain — three failing taps count once).",
        "board": "ask-only (no board tile yet)",
    },
    "mobile_error_segment_conversion_rate": {
        "fn": _web.mobile_error_segment_conversion_rate,
        "unit": "%",
        "params": ["had_error", "browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": (
            "purchasing sessions / sessions × 100 for sessions WITH vs WITHOUT an error — dimension=['had_error'] "
            "returns both rows (1 = had an error). ASSOCIATION only, not a causal claim."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "mobile_conversion_loss": {
        "fn": _web.mobile_conversion_loss,
        "unit": "pp",
        "params": ["browser", "os", "device_type", "utm_source"],
        "inputs": ["fact_web_event"],
        "formula": (
            "conversion_rate(sessions without an error) − conversion_rate(sessions with an error), percentage "
            "points, per slice from ONE session frame (never a difference of two separately-summed rates). "
            "Positive = error sessions convert worse. Association, not causation."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "payment_failure_rate_by_segment": {
        "fn": _web.payment_failure_rate_by_segment,
        "unit": "%",
        "params": ["payment_gateway", "payment_method", "failure_reason", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "failed payment attempts / ALL payment attempts × 100, attempt grain (a retrying session contributes "
            "two attempts). dimension=['failure_reason'] splits the same overall rate by reason (rows sum to the "
            "overall rate; the denominator stays ALL attempts, never 'share of failures')."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "payment_revenue_exposure": {
        "fn": _web.payment_revenue_exposure,
        "unit": "INR",
        "params": ["payment_gateway", "payment_method", "device_type"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "ESTIMATED recoverable exposure at the payment_attempt → purchase step: sessions that attempted "
            "payment (actual) × max(trailing-28-day baseline attempt-to-purchase rate − actual rate, 0) × baseline "
            "orders-per-purchasing-session × baseline AOV (fact_order_line, same window). Positive only. Same "
            "counterfactual as funnel_revenue_exposure, one step narrower than its checkout_to_purchase stage. "
            "date_range.lastNDays sets the window (default 1 day)."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "payment_funnel_stage_sessions": {
        "fn": _web.payment_funnel_stage_sessions,
        "unit": "count",
        "params": ["stage", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Sessions reaching each stage of the checkout_start → payment_attempt → outcome sub-funnel: "
            "checkout_started, payment_attempted (first attempt only), first_attempt_succeeded / "
            "first_attempt_failed_technical (gateway_timeout, network_error) / first_attempt_failed_card_auth "
            "(card_declined, insufficient_funds, otp_timeout) — a mutually exclusive partition of payment_attempted "
            "by the first attempt's outcome, recovered_via_retry (first-attempt failures that retried and "
            "purchased), purchase_completed (first_attempt_succeeded + recovered_via_retry). NOT additive across "
            "stages. No 'reached gateway page' / 'entered card details' event exists in this data — see the "
            "function's own docstring for why those checkpoints are not invented. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage."
        ),
        "board": "web-flow:payments (stage funnel)",
    },
    "payment_funnel_stage_rate": {
        "fn": _web.payment_funnel_stage_rate,
        "unit": "%",
        "params": ["stage", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "Each stage's own rate = sessions / that stage's own eligible base × 100 (payment_attempted over "
            "checkout_started; the three first-attempt-outcome stages and purchase_completed over "
            "payment_attempted; recovered_via_retry over first-attempt failures only). Same stage set as "
            "payment_funnel_stage_sessions. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage."
        ),
        "board": "web-flow:payments (stage funnel)",
    },
    "payment_funnel_stage_baseline_rate": {
        "fn": _web.payment_funnel_stage_baseline_rate,
        "unit": "%",
        "params": ["stage", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "payment_funnel_stage_rate's same ratio, computed over the trailing 28-day (BASELINE_TRAILING_DAYS) "
            "window immediately before the actual window — each stage judged against its OWN history, never an "
            "all-stages blend. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage."
        ),
        "board": "web-flow:payments (stage funnel)",
    },
    "net_sales_identity": {
        "fn": _web.net_sales_identity,
        "unit": "mixed",
        "params": ["term"],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "The RCA tile's L0 identity table in full: raw actual and baseline VALUE per term "
            "(sessions, website_conversion_rate, orders_per_purchasing_session, online_aov) plus each "
            "term's ₹ contribution (net_sales_gap_contribution's own number — same underlying "
            "computation, so the two can never disagree), and the identity's own totalActual/"
            "totalBaseline/gap. date_range.lastNDays picks the actual window (default 7); baseline is "
            "the 28 days immediately before it."
        ),
        "board": "web-flow:rca (net-sales identity table)",
    },
    "funnel_stage_table": {
        "fn": _web.funnel_stage_table,
        "unit": "mixed",
        "params": [],
        "inputs": ["fact_web_event", "fact_order_line"],
        "formula": (
            "The RCA tile's L1 funnel-stage table: for each of session_to_view / view_to_cart / "
            "cart_to_checkout / checkout_to_purchase — actualRatePct, baselineRatePct (trailing 28 "
            "days), and impactInr (funnel_revenue_exposure's own per-stage counterfactual, sign-"
            "flipped to a loss — negative when underperforming baseline, 0 when at or above it). Same "
            "window discipline as net_sales_identity — call both with the same date_range."
        ),
        "board": "web-flow:rca (funnel-stage table)",
    },
    "site_health_now": {
        "fn": _web.site_health_now,
        "unit": "status",
        "params": [],
        "inputs": ["fact_site_probe_minute"],
        "formula": (
            "allUp = true iff every probed page's LATEST recorded minute has is_available=1 (http_status "
            "< 500) — a right-now verdict, not a rolled-up uptime %. downProbes names any probe_type "
            "whose latest minute failed."
        ),
        "board": "web-flow:stat-band (heartbeat context line)",
    },
    "payment_funnel_stage_gap": {
        "fn": _web.payment_funnel_stage_gap,
        "unit": "pp",
        "params": ["stage", "device_type", "browser", "os"],
        "inputs": ["fact_web_event"],
        "formula": (
            "payment_funnel_stage_rate − payment_funnel_stage_baseline_rate, in percentage points, SIGN-FLIPPED "
            "for first_attempt_failed_technical / first_attempt_failed_card_auth so the MOST NEGATIVE value across "
            "every stage row always identifies the worst-performing stage, regardless of whether that stage's "
            "healthy direction is up or down. dimension=['stage'], sort ascending, to find it — the mechanism for "
            "highlighting one worst stage instead of a single blended rate. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage."
        ),
        "board": "web-flow:payments (stage funnel)",
    },
    "transfer_volume": {
        "fn": _mv.transfer_volume,
        "unit": "count",
        "params": ["store_id", "sku_id", "counterparty_store_id"],
        "inputs": ["stock_movement"],
        "formula": (
            "SUM(qty) over transfer_in events in the window (default trailing 28 days) — counted "
            "once per transfer via the transfer_in leg, whose matching transfer_out at the donor "
            "store carries the same magnitude by construction. store_id = recipient; "
            "counterparty_store_id = donor."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "writeoff_value_inr": {
        "fn": _mv.writeoff_value_inr,
        "unit": "INR",
        "params": ["store_id", "sku_id", "reason"],
        "inputs": ["stock_movement"],
        "formula": "SUM(|value_inr|) over writeoff events in the window (default trailing 28 days).",
        "board": "ask-only (no board tile yet)",
    },
    "writeoff_rate": {
        "fn": _mv.writeoff_rate,
        "unit": "%",
        "params": ["store_id", "sku_id"],
        "inputs": ["stock_movement", "sales_sku_day"],
        "formula": (
            "SUM(|qty| of writeoff events) ÷ SUM(units sold), same window (default trailing 28 "
            "days) and same store_id/sku_id slice on both sides, × 100."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "receipts_vs_expected": {
        "fn": _mv.receipts_vs_expected,
        "unit": "%",
        "params": ["store_id", "sku_id"],
        "inputs": ["stock_movement", "sales_sku_day"],
        "formula": (
            "SUM(qty of receipt events, excludes inter-store transfers) ÷ SUM(units sold), same "
            "window (default trailing 28 days) and same store_id/sku_id slice on both sides, × 100. "
            "100% = replenishing exactly what is selling; a sustained reading under 100% flags "
            "under-replenishment (stockout risk), over 100% flags over-buying."
        ),
        "board": "ask-only (no board tile yet)",
    },
    "days_since_last_price_change": {
        "fn": _pricing.days_since_last_price_change,
        "unit": "days",
        "params": ["sku_id", "price_type", "reason"],
        "inputs": ["fact_price_change", "sales_sku_day"],
        "formula": (
            "Per SKU: dataset 'today' (sales_sku_day's latest tracked date) minus that SKU's "
            "most recent recorded fact_price_change event (after any price_type/reason filter), "
            "then averaged across SKUs. SKUs with no recorded price change are excluded, not "
            "zero-filled or treated as infinitely stale."
        ),
        "board": "ask-only (no board tile yet)",
    },
    # ── Input metrics (the founder's daily-question scorecard) ──────────────
    # One computation (metrics/input_metrics.compute_metric_table), reused by
    # both these registry entries and GET /data/v3/inputs/scorecard.
    "footfall": {
        "fn": _inputs.footfall,
        "unit": "count",
        "params": ["store_id"],
        "inputs": ["footfall"],
        "formula": "SUM(visitors) over the window (default trailing 7 days), per physical store or network.",
        "board": "wip:input-scorecard",
    },
    "conversion_rate": {
        "fn": _inputs.conversion_rate,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["agg_trading_day", "footfall"],
        "formula": "SUM(bills) ÷ SUM(visitors) × 100 over the window, recomputed from windowed sums, never averaged daily.",
        "board": "wip:input-scorecard",
    },
    "avg_bill_value_v4": {
        "fn": _inputs.avg_bill_value_v4,
        "unit": "INR",
        "params": ["store_id"],
        "inputs": ["agg_trading_day"],
        "formula": "SUM(net_sales_inr) ÷ SUM(bills) over the window — the window's own ATV, not an average of daily ATVs.",
        "board": "wip:input-scorecard",
    },
    "items_per_bill": {
        "fn": _inputs.items_per_bill,
        "unit": "ratio",
        "params": ["store_id"],
        "inputs": ["agg_trading_day"],
        "formula": "SUM(units) ÷ SUM(bills) over the window — the window's own UPT.",
        "board": "wip:input-scorecard",
    },
    "in_stock_rate": {
        "fn": _inputs.in_stock_rate,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["agg_stockout_day"],
        "formula": "100 − (SUM(stockout_skus) ÷ SUM(ranged_skus) × 100) over the window — the inverse of the Inventory board's own stockout_rate metric, same underlying counts.",
        "board": "wip:input-scorecard",
    },
    "new_sku_share_v4": {
        "fn": _inputs.new_sku_share_v4,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["sales_sku_day", "dim_sku"],
        "formula": "SUM(net_sales_inr) of SKUs launched within 30 days of the sale date ÷ SUM(net_sales_inr), over the window — same 30-day floor the Product Catalogue board's new-SKU share uses.",
        "board": "wip:input-scorecard",
    },
    "repeat_customer_share": {
        "fn": _inputs.repeat_customer_share,
        "unit": "%",
        "params": [],
        "inputs": ["customer_visits"],
        "formula": (
            "SUM(sales) of visits the customer_type virtual dimension marks 'repeat' ÷ SUM(sales) of all "
            "identified visits, over the window. NETWORK grain only — fact_customer_visit.parquet carries no "
            "store_id, so there is no honest per-store split; also a revenue share, not a bills share, since "
            "the visits table has no bill count."
        ),
        "board": "wip:input-scorecard",
    },
    "repeat_customer_count_share": {
        "fn": _inputs.repeat_customer_count_share,
        "unit": "%",
        "params": [],
        "inputs": ["fact_customer_visit"],
        "formula": (
            "COUNT(DISTINCT customer_id) of identified customers who bought in the window AND had bought on an "
            "earlier day (before the window or earlier inside it) ÷ COUNT(DISTINCT customer_id) who bought in the "
            "window. A share of CUSTOMERS, one count per customer; repeat_customer_share is the share of SALES. "
            "Customer-day grain (fact_customer_visit), network only."
        ),
        "board": None,
    },
    "customers_came_back": {
        "fn": _inputs.customers_came_back,
        "unit": "customers",
        "params": [],
        "inputs": ["fact_customer_visit"],
        "formula": (
            "Of the COUNT(DISTINCT customer_id) who bought in the window (the cohort; default the last complete "
            "calendar month), the COUNT(DISTINCT customer_id) who bought again in the period right after it — the "
            "next calendar month(s) for a calendarMonths window, else the next equal run of days — clamped to the "
            "latest day on record. One row: cohort_customers, came_back, came_back_pct and both windows' dates. "
            "NOT_COMPUTABLE when the window ends on the latest day, or when the brand's orders carry no customer id."
        ),
        "board": None,
    },
    # Basket (2-Oct-2026) — what sits in the same order as an anchor category,
    # from sales_line bills × dim_sku's current category (metrics/basket.py).
    # The anchor is a `category` filter; attach_rate alone defaults to
    # "Greeting Cards" in legacy mode.
    "attach_rate": {
        "fn": _basket.attach_rate,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["sales_line", "dim_sku"],
        "formula": (
            "COUNT(DISTINCT order) containing a line of the anchor category ÷ COUNT(DISTINCT order) × 100 "
            "over sales_line in the window (an order = a bill, txn_id). Anchor = the category filter "
            "(legacy default Greeting Cards); store_id filter or group by store_id."
        ),
        "board": None,
    },
    "category_co_occurrence": {
        "fn": _basket.category_co_occurrence,
        "unit": "orders",
        "params": [],
        "inputs": ["sales_line", "dim_sku"],
        "formula": (
            "For the orders containing the anchor category (the category filter, required): per OTHER "
            "category, COUNT(DISTINCT order) that also contain it, and that count ÷ the anchor's orders × 100. "
            "Ranked by orders."
        ),
        "board": None,
    },
    "aov_with_category": {
        "fn": _basket.aov_with_category,
        "unit": "INR",
        "params": [],
        "inputs": ["sales_line", "dim_sku"],
        "formula": (
            "AVG per-order net sales (and units) of orders containing the anchor category (the category "
            "filter, required) vs orders not containing it, in the window; the difference in ₹ and %."
        ),
        "board": None,
    },
    "aov_basket_mix": {
        "fn": _basket.aov_basket_mix,
        "unit": "INR",
        "params": ["store_id"],
        "inputs": ["sales_line", "dim_sku"],
        "formula": (
            "Orders containing the anchor (category or product_title filter, required), split into the anchor "
            "ALONE ('X only': every line is the anchor) vs the anchor with the partner (with_category / "
            "with_product_title filter: 'X + Y'), 'X + other, no Y' and 'X + anything else': orders, AVG "
            "per-order net sales and units, and each mix's difference from 'X only' in ₹ and %."
        ),
        "board": None,
    },
    # B9 (7-Oct-2026): the measures Ask's composer kept hand-writing as custom formulas
    # (Claude outputs/planner-variance/readout.md §2) — registered so the planner takes them.
    "spend_per_customer_60d": {
        "fn": _first.spend_per_customer_60d,
        "unit": "INR",
        "params": sorted(_first.SPEND_DIMS),
        "inputs": ["customer_facts", "sales_line", "fact_order_line"],
        "formula": (
            "Per identified customer: SUM(net sales of the first order and every order within 60 calendar days of it) "
            "— then AVG over the customers of each first-order group (default the first order's discount code; the "
            "no-code customers are the baseline row). Also over customers watched the full 60 days only "
            "(value_full_60d). Groups under 10 customers (min_customers) are left out."
        ),
        "board": None,
    },
    "repeat_rate_by_first_product": {
        "fn": _first.repeat_rate_by_first_product,
        "unit": "%",
        "params": ["product_title"],
        "inputs": ["customer_facts", "sales_line", "fact_order_line", "dim_sku"],
        "formula": (
            "Of the customers whose FIRST order held the product title (once per distinct product in it), "
            "COUNT(with orders_count >= 2) ÷ COUNT × 100; products with fewer than 30 such customers "
            "(min_customers) are left out; the store-wide repeat rate is on every row."
        ),
        "board": None,
    },
    "repeat_order_unit_share": {
        "fn": _first.repeat_order_unit_share,
        "unit": "%",
        "params": ["product_title", "category"],
        "inputs": ["sales_line", "fact_order_line", "dim_sku"],
        "formula": (
            "SUM(units in customers' 2nd-or-later orders) ÷ SUM(all units) × 100 per product title (or category) "
            "in the window — high sells to repeat buyers, low to first-time buyers; products under 100 units "
            "(min_units) are left out; the store-wide share is on every row."
        ),
        "board": None,
    },
    "days_to_n_units": {
        "fn": _launch.days_to_n_units,
        "unit": "days",
        "params": ["product_title"],
        "inputs": ["product_facts", "sales_line", "dim_sku"],
        "formula": (
            "Per product title launched in the window (product_facts launch: the title's first sale in the "
            "data we have; history-start launches left out): the first day its running units reach N "
            "(n_units filter, default 100) minus the launch day, in calendar days."
        ),
        "board": None,
    },
    "peak_week": {
        "fn": _peak.peak_week,
        "unit": "INR",
        "params": [],
        "inputs": ["agg_trading_day"],
        "formula": (
            "Within the period: the best 7 consecutive days and the best Monday–Sunday week (each wholly inside "
            "it) by SUM(net_sales_inr) over agg_trading_day's store rows (rank_by orders / units), with orders, "
            "units, the runner-up and the period's mean 7-day total."
        ),
        "board": None,
    },
    # Meta Ads (sample, 28-Sep-2026) — the live demo's "where is ad money burning".
    "meta_spend_below_breakeven": {
        "fn": _meta.meta_spend_below_breakeven,
        "unit": "INR",
        "params": ["adset_name", "campaign_name", "campaign_type"],
        "inputs": ["fact_meta_ad_day", "bridge_order_meta_ad", "fact_order_line", "dim_meta_ad", "business_targets"],
        "formula": (
            "SUM(spend_inr) in the window (default last 30 days) on adsets whose ROAS on joined "
            "orders (attributed net sales ÷ spend) is under business_targets.meta_roas_breakeven "
            "AND that were under it on at least 6 spending days."
        ),
        "board": None,
    },
    "meta_adset_days_below_breakeven": {
        "fn": _meta.meta_adset_days_below_breakeven,
        "unit": "days",
        "params": ["adset_name"],
        "inputs": ["fact_meta_ad_day", "bridge_order_meta_ad", "fact_order_line", "dim_meta_ad", "business_targets"],
        "formula": (
            "Per adset, COUNT of spending days in the window (default last 30 days) whose ROAS on "
            "joined orders was under business_targets.meta_roas_breakeven; ungrouped, adset-days."
        ),
        "board": None,
    },
    # Shopify sessions (brand mode, 2-Oct-2026) — the fact_web_event session
    # metrics' definitions for a brand folder with no Pixel: schema.ts points
    # the SAME metric names at these in brand mode only. Window clamped to the
    # days the sessions cover (metrics/shopify_sessions.py).
    "shopify_sessions": {
        "fn": _shop.sessions,
        "unit": "sessions",
        "params": ["event_date", "week", "month", "referrer_source", "device_type", "landing_page_path"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly"],
        "formula": "SUM(sessions) over the window's hours, segment_type='overall' (ShopifyQL sessions; a window sums hours).",
        "board": "web-flow:stat-band",
    },
    "shopify_cart_sessions": {
        "fn": _shop.cart_sessions,
        "unit": "sessions",
        "params": ["event_date", "week", "month", "referrer_source", "device_type", "landing_page_path"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly"],
        "formula": "SUM(sessions_with_cart_additions) over the window's hours, segment_type='overall'.",
        "board": None,
    },
    "shopify_checkout_sessions": {
        "fn": _shop.checkout_sessions,
        "unit": "sessions",
        "params": ["event_date", "week", "month", "referrer_source", "device_type", "landing_page_path"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly"],
        "formula": "SUM(sessions_that_reached_checkout) over the window's hours, segment_type='overall'.",
        "board": None,
    },
    "shopify_website_conversion_rate": {
        "fn": _shop.website_conversion_rate,
        "unit": "%",
        "params": ["event_date", "week", "month"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly", "fact_order_line"],
        "formula": "COUNT(DISTINCT order_id) ÷ SUM(sessions) × 100 over the same session-covered days.",
        "board": "web-flow:stat-band",
    },
    "shopify_cart_to_purchase_rate": {
        "fn": _shop.cart_to_purchase_rate,
        "unit": "%",
        "params": ["event_date", "week", "month"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly", "fact_order_line"],
        "formula": "COUNT(DISTINCT order_id) ÷ SUM(sessions_with_cart_additions) × 100 over the same session-covered days.",
        "board": None,
    },
    # Why net sales moved, brand mode (20-Nov-2026): the RCA tile's L0 identity from
    # Shopify sessions and the orders — the brand semantic layer points
    # fact_order_line.net_sales_identity / net_sales_gap_contribution at these.
    "shopify_net_sales_identity": {
        "fn": _shop.net_sales_identity,
        "unit": "mixed",
        "params": ["term"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly", "fact_order_line"],
        "formula": (
            "Online net sales = sessions × website conversion (orders ÷ sessions, a raw fraction) × online AOV, "
            "actual (the last lastNDays covered days, default 7, ending on the sessions' last day) vs baseline (the "
            "28 days before, sessions scaled to the window's length); each term's ₹ contribution is a log-mean "
            "(Divisia) split that sums exactly to the gap."
        ),
        "board": "web-flow:rca",
    },
    "shopify_net_sales_gap_contribution": {
        "fn": _shop.net_sales_gap_contribution,
        "unit": "INR",
        "params": ["term"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly", "fact_order_line"],
        "formula": (
            "Each of sessions, website conversion and online AOV's ₹ share of the online net sales gap vs the "
            "trailing 28 days — shopify_net_sales_identity's own split; no dimension = the whole gap."
        ),
        "board": None,
    },
    # The Hourly board's expected curve as metrics (7-Oct-2026; metrics/hourly_pace.py).
    "hourly_pacing": {
        "fn": _hpace.hourly_pacing,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["agg_trading_hour", "agg_trading_day", "forecast_store_day", "dim_store"],
        "formula": "Sold so far ÷ expected by now × 100 on the latest day (the Hourly board's index: plan spread by the last 8 same weekdays' shape).",
        "board": None,
    },
    "billing_gap": {
        "fn": _hpace.billing_gap,
        "unit": "bills",
        "params": ["hour", "store_id"],
        "inputs": ["agg_trading_hour", "agg_trading_day", "forecast_store_day", "dim_store"],
        "formula": "Expected bills (mean of the last 8 same weekdays at that store and hour) − actual bills, for the latest day's hours so far.",
        "board": None,
    },
    "shopify_session_to_cart_rate": {
        "fn": _shop.session_to_cart_rate,
        "unit": "%",
        "params": ["event_date", "week", "month", "referrer_source", "device_type", "landing_page_path"],
        "inputs": ["native_session_funnel_daily", "native_session_funnel_hourly"],
        "formula": "SUM(sessions_with_cart_additions) ÷ SUM(sessions) × 100 over the session-covered days; splits by referrer source / device / landing page.",
        "board": None,
    },
    # Pixel-defined web metrics from Shopify's own session data (7-Oct-2026), brand mode only
    # (metrics/shopify_web.py; the semantic layer points the fact_web_event names here).
    "shopify_viewing_sessions": {
        "fn": _sweb.viewing_sessions,
        "unit": "sessions",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily'],
        "formula": 'SUM(sessions) of human sessions that viewed a product page (Shopify session flags).',
        "board": None,
    },
    "shopify_session_to_view_rate": {
        "fn": _sweb.session_to_view_rate,
        "unit": "%",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily'],
        "formula": 'Product-view sessions ÷ sessions × 100 (Shopify session flags).',
        "board": None,
    },
    "shopify_view_to_cart_rate": {
        "fn": _sweb.view_to_cart_rate,
        "unit": "%",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily'],
        "formula": 'Sessions that viewed a product AND added to cart ÷ product-view sessions × 100.',
        "board": None,
    },
    "shopify_search_query_sessions": {
        "fn": _sweb.search_query_sessions,
        "unit": "sessions",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily'],
        "formula": 'Sessions that searched (store total; no split by query).',
        "board": None,
    },
    "shopify_search_to_cart_rate": {
        "fn": _sweb.search_to_cart_rate,
        "unit": "%",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily'],
        "formula": 'Search sessions that added to cart ÷ search sessions × 100 (store total).',
        "board": None,
    },
    "shopify_search_to_purchase_rate": {
        "fn": _sweb.search_to_purchase_rate,
        "unit": "%",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_session_flags_daily', 'fact_order_line'],
        "formula": "Search sessions that completed checkout ÷ search sessions × 100; refused where Shopify's checkout records under half of orders (GoKwik).",
        "board": None,
    },
    "shopify_journey_event_reach": {
        "fn": _sweb.journey_event_reach,
        "unit": "%",
        "params": [],
        "inputs": ['native_session_flags_daily', 'fact_order_line'],
        "formula": "Sessions that did all the segment's events ÷ sessions × 100 (filters event, up to 3).",
        "board": None,
    },
    "shopify_journey_event_purchase_rate": {
        "fn": _sweb.journey_event_purchase_rate,
        "unit": "%",
        "params": ['contains_event'],
        "inputs": ['native_session_flags_daily', 'fact_order_line'],
        "formula": "Completed-checkout rate of sessions with vs without the segment; refused where Shopify's checkout records under half of orders.",
        "board": None,
    },
    "shopify_search_post_search_view_rate": {
        "fn": _sweb.search_post_search_view_rate,
        "unit": "%",
        "params": ['event_date', 'week', 'month'],
        "inputs": ['native_search_funnel_daily'],
        "formula": 'Search sessions that clicked a result ÷ search sessions × 100 (Shopify search_conversions; includes bots).',
        "board": None,
    },
    "shopify_mobile_page_load_percentile": {
        "fn": _sweb.mobile_page_load_percentile,
        "unit": "ms",
        "params": ['device_type', 'event_date'],
        "inputs": ['native_web_vitals_daily'],
        "formula": 'Largest Contentful Paint at p50/p75/p90; a window is the page-load-weighted mean of daily percentiles.',
        "board": None,
    },
    "shopify_mobile_interaction_latency_percentile": {
        "fn": _sweb.mobile_interaction_latency_percentile,
        "unit": "ms",
        "params": ['device_type', 'event_date'],
        "inputs": ['native_web_vitals_daily'],
        "formula": 'Interaction to Next Paint at p50/p75/p90; a window is the page-load-weighted mean of daily percentiles.',
        "board": None,
    },
    "shopify_mobile_page_load_p75_by_period": {
        "fn": _sweb.mobile_page_load_p75_by_period,
        "unit": "ms",
        "params": ['period'],
        "inputs": ['native_web_vitals_daily'],
        "formula": 'LCP p75 per period, the mean of daily values.',
        "board": None,
    },
    "shopify_mobile_interaction_latency_median_by_period": {
        "fn": _sweb.mobile_interaction_latency_median_by_period,
        "unit": "ms",
        "params": ['period'],
        "inputs": ['native_web_vitals_daily'],
        "formula": 'INP median per period, the mean of daily values.',
        "board": None,
    },
    "shopify_unique_clients": {
        "fn": _sweb.unique_clients,
        "unit": "visitors",
        "params": ['event_date'],
        "inputs": ['native_visitors', 'fact_order_line'],
        "formula": 'Distinct human visitors for one day or a trailing 7/14/28/30/90-day window (never summed across days).',
        "board": None,
    },
    # Forecast accuracy (3-Oct-2026) — the stored backtest forecast against what
    # sold, both modes (metrics/forecast_accuracy.py). Window defaults to the
    # last 30 days ending at the latest day with an actual and a forecast.
    "forecast_wape": {
        "fn": _fcst.forecast_wape,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "sales_sku_day"],
        "formula": "SUM(|forecast - actual|) ÷ SUM(actual) × 100, daily net sales, backtest forecast rows; default window the last 30 days.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_mape": {
        "fn": _fcst.forecast_mape,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "sales_sku_day"],
        "formula": "MEAN(|forecast - actual| ÷ actual) × 100 over days with sales (zero-sale days excluded), daily net sales.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_bias": {
        "fn": _fcst.forecast_bias,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "sales_sku_day"],
        "formula": "SUM(forecast - actual) ÷ SUM(actual) × 100, daily net sales: + = forecast too high, - = too low.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_band_coverage": {
        "fn": _fcst.forecast_band_coverage,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "sales_sku_day"],
        "formula": "Share of days whose actual net sales fell inside the stored 80% net-sales band (lower_80_net_sales_inr..upper_80_net_sales_inr), the same measure as forecast_wape and forecast_horizon_band_coverage.",
        "board": "network-pulse:forecast-accuracy",
    },
    "naive_forecast_wape": {
        "fn": _fcst.naive_forecast_wape,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "sales_sku_day"],
        "formula": "WAPE of 'same weekday last week' (actual net sales 7 days earlier) over the same days — the benchmark.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_sku_wape_p25": {
        "fn": _fcst.forecast_sku_wape_p25,
        "unit": "%",
        "params": ["sku_group"],
        "inputs": ["forecast_sku_day", "sales_sku_day"],
        "formula": "25th percentile across SKUs of each SKU's WAPE (units) over the window; sku_group = top10 / bottom10 / rest by net sales.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_sku_wape_median": {
        "fn": _fcst.forecast_sku_wape_median,
        "unit": "%",
        "params": ["sku_group"],
        "inputs": ["forecast_sku_day", "sales_sku_day"],
        "formula": "Median across SKUs of each SKU's WAPE (units) over the window; sku_group = top10 / bottom10 / rest by net sales.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_sku_wape_p75": {
        "fn": _fcst.forecast_sku_wape_p75,
        "unit": "%",
        "params": ["sku_group"],
        "inputs": ["forecast_sku_day", "sales_sku_day"],
        "formula": "75th percentile across SKUs of each SKU's WAPE (units) over the window; sku_group = top10 / bottom10 / rest.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_sku_wape_p90": {
        "fn": _fcst.forecast_sku_wape_p90,
        "unit": "%",
        "params": ["sku_group"],
        "inputs": ["forecast_sku_day", "sales_sku_day"],
        "formula": "90th percentile across SKUs of each SKU's WAPE (units) over the window — the worst-forecast tenth.",
        "board": "network-pulse:forecast-accuracy",
    },
    # Accuracy by days ahead (4-Oct-2026): the network forecast made 1, 7, 14 or
    # 30 days before each day — replayed (forecast_network_horizon) and as
    # published (forecast_vintage/). Window: target days in the last 90.
    "forecast_horizon_wape": {
        "fn": _fcst.forecast_horizon_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "sales_sku_day"],
        "formula": "SUM(|forecast made N days ahead - actual|) ÷ SUM(actual) × 100, daily network net sales, target days in the last 90; N = days_ahead (1, 7, 14, 30; scalar = 30).",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_horizon_bias": {
        "fn": _fcst.forecast_horizon_bias,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "sales_sku_day"],
        "formula": "SUM(forecast made N days ahead - actual) ÷ SUM(actual) × 100: + = too high, - = too low; target days in the last 90.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_horizon_band_coverage": {
        "fn": _fcst.forecast_horizon_band_coverage,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "sales_sku_day"],
        "formula": "Share of target days in the last 90 whose net sales fell inside the 80% band of the forecast made N days ahead.",
        "board": "network-pulse:forecast-accuracy",
    },
    "naive_horizon_wape": {
        "fn": _fcst.naive_horizon_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "sales_sku_day"],
        "formula": "WAPE of the same weekday in the last week known N days ahead (7 x ceil(N/7) days back) — the benchmark at each lead time.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_live_wape": {
        "fn": _fcst.forecast_live_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_vintage", "sales_sku_day"],
        "formula": "WAPE of the forecasts actually published (stored vintages) N days before each day, network net sales, target days in the last 90.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_live_band_coverage": {
        "fn": _fcst.forecast_live_band_coverage,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_vintage", "sales_sku_day"],
        "formula": "Share of scored days inside the published forecast's 80% band, N days ahead (stored vintages).",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_live_scored_days": {
        "fn": _fcst.forecast_live_scored_days,
        "unit": "count",
        "params": ["days_ahead"],
        "inputs": ["forecast_vintage", "sales_sku_day"],
        "formula": "Number of days in the last 90 that a published forecast made N days earlier can be scored on.",
        "board": "network-pulse:forecast-accuracy",
    },
    # The orders forecast's accuracy, in orders (4-Oct-2026): forecast_orders
    # against agg_trading_day.bills (metrics/forecast_accuracy.py).
    "forecast_orders_wape": {
        "fn": _fcst.forecast_orders_wape,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "agg_trading_day"],
        "formula": "SUM(|forecast orders - actual orders|) ÷ SUM(actual orders) × 100, daily, backtest rows (each day's forecast made the evening before); default window the last 30 days.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_bias": {
        "fn": _fcst.forecast_orders_bias,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "agg_trading_day"],
        "formula": "SUM(forecast orders - actual orders) ÷ SUM(actual orders) × 100: + = forecast too high, - = too low.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_band_coverage": {
        "fn": _fcst.forecast_orders_band_coverage,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "agg_trading_day"],
        "formula": "Share of days whose actual orders fell inside the stored 80% orders band (lower_80_orders..upper_80_orders).",
        "board": "network-pulse:forecast-accuracy",
    },
    "naive_orders_wape": {
        "fn": _fcst.naive_orders_wape,
        "unit": "%",
        "params": ["store_id"],
        "inputs": ["forecast_network_day", "forecast_store_day", "agg_trading_day"],
        "formula": "WAPE of 'same weekday last week' (actual orders 7 days earlier) over the same days — the benchmark.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_horizon_wape": {
        "fn": _fcst.forecast_orders_horizon_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "agg_trading_day"],
        "formula": "SUM(|orders forecast made N days ahead - actual|) ÷ SUM(actual) × 100, daily network orders, target days in the last 90; N = days_ahead (1, 7, 14, 30; scalar = 30).",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_horizon_bias": {
        "fn": _fcst.forecast_orders_horizon_bias,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "agg_trading_day"],
        "formula": "SUM(orders forecast made N days ahead - actual) ÷ SUM(actual) × 100: + = too high, - = too low; target days in the last 90.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_horizon_band_coverage": {
        "fn": _fcst.forecast_orders_horizon_band_coverage,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "agg_trading_day"],
        "formula": "Share of target days in the last 90 whose orders fell inside the 80% band of the orders forecast made N days ahead.",
        "board": "network-pulse:forecast-accuracy",
    },
    "naive_orders_horizon_wape": {
        "fn": _fcst.naive_orders_horizon_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_network_horizon", "agg_trading_day"],
        "formula": "WAPE of the same weekday's orders in the last week known N days ahead (7 x ceil(N/7) days back) — the orders benchmark at each lead time.",
        "board": "network-pulse:forecast-accuracy",
    },
    "forecast_orders_live_wape": {
        "fn": _fcst.forecast_orders_live_wape,
        "unit": "%",
        "params": ["days_ahead"],
        "inputs": ["forecast_vintage", "agg_trading_day"],
        "formula": "WAPE of the orders forecasts actually published (stored vintages) N days before each day, network orders, target days in the last 90.",
        "board": "network-pulse:forecast-accuracy",
    },
    # The monthly forecast (4-Oct-2026): the current year by month + the next 12
    # months, network and channel (forecast_month, forecast_monthly.py).
    "forecast_month_net_sales": {
        "fn": _fmon.forecast_month_net_sales,
        "unit": "INR",
        "params": ["month", "channel", "year"],
        "inputs": ["forecast_month"],
        "formula": "Expected net sales per month: actual to date + the forecast for the rest (daily engine for 30 days, then the monthly projection); scalar = the next 12 months.",
        "board": "network-pulse:forecast-months",
    },
    "forecast_month_lower_80": {
        "fn": _fmon.forecast_month_lower_80,
        "unit": "INR",
        "params": ["month", "channel", "year"],
        "inputs": ["forecast_month"],
        "formula": "Low end of the 80% range of a month's expected net sales (actual + forecast x exp(-1.28 sigma), sigma from the monthly backtest, floored).",
        "board": "network-pulse:forecast-months",
    },
    "forecast_month_upper_80": {
        "fn": _fmon.forecast_month_upper_80,
        "unit": "INR",
        "params": ["month", "channel", "year"],
        "inputs": ["forecast_month"],
        "formula": "High end of the 80% range of a month's expected net sales (actual + forecast x exp(+1.28 sigma)).",
        "board": "network-pulse:forecast-months",
    },
    "forecast_year_net_sales": {
        "fn": _fmon.forecast_year_net_sales,
        "unit": "INR",
        "params": ["channel"],
        "inputs": ["forecast_month"],
        "formula": "The current calendar year's expected net sales: actual months + the current month's actual and forecast + the forecast months to December.",
        "board": "network-pulse:forecast-months",
    },
    "forecast_month_backtest_wape": {
        "fn": _fmon.forecast_month_backtest_wape,
        "unit": "%",
        "params": ["months_ahead"],
        "inputs": ["forecast_month_backtest"],
        "formula": "WAPE of monthly net sales forecast N months ahead in the rolling-origin backtest (last 12 month-end origins); scalar = 1 month ahead.",
        "board": "network-pulse:forecast-months",
    },
    **_SHOPIFY_SALES,
    # The orders forecast itself (4-Oct-2026): expected orders and AOV over the
    # coming days (forecast_network_day / forecast_store_day) and by month.
    "forecast_orders": {
        "fn": _fmon.forecast_orders,
        "unit": "orders",
        "params": ["date", "store_id", "days_ahead"],
        "inputs": ["forecast_network_day", "forecast_store_day"],
        "formula": "Expected orders: SUM(forecast_orders) over the days — default the next 30 days after the last day of sales (forward rows); an explicit window selects its days; days_ahead filter (lte) keeps the first N.",
        "board": "network-pulse:forecast-months",
    },
    "forecast_aov": {
        "fn": _fmon.forecast_aov,
        "unit": "INR",
        "params": ["date", "days_ahead"],
        "inputs": ["forecast_network_day"],
        "formula": "Expected AOV: the network AOV forecast (net sales per order, forecast as its own series), averaged over the days weighted by forecast orders; default the next 30 days.",
        "board": "network-pulse:forecast-months",
    },
    "forecast_month_orders": {
        "fn": _fmon.forecast_month_orders,
        "unit": "orders",
        "params": ["month", "channel", "year"],
        "inputs": ["forecast_month"],
        "formula": "Expected orders per month: actual orders to date + the orders forecast for the rest (daily engine for 30 days, then the monthly projection); scalar = the next 12 months.",
        "board": "network-pulse:forecast-months",
    },
}


def run(fn: str, dimension=None, filters=None, date_range=None):
    """Execute a registered metric. Returns (value_or_series, error_or_None)."""
    entry = REGISTRY.get(fn)
    if entry is None:
        return None, f"unknown registry metric {fn!r}"
    return entry["fn"](dimension=dimension, filters=filters, date_range=date_range), None
