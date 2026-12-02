"""The data layers — which layer every v3 table belongs to, what it is
derived from, and how often it refreshes. ONE declaration, read by the
manifest (published per table), by /data/version, and mirrored by the
TypeScript semantic layer (schema.ts TableDef.layer / derivedFrom / refresh —
`pnpm check:layers` fails when the two disagree).

Layers, in freshness order (10-Sep-2026, founder's framing):

  raw           what a source system emitted, stored as it arrived — the most
                up to date a table can be. Bill lines, web events, online
                order lines, the inventory snapshot, footfall counters.
  intermediate  a fact rebuilt from raw at a working grain — a day per SKU, a
                visit per customer-day, a forecast per SKU-day. Refreshes after
                its raw inputs do.
  aggregate     the pre-shaped rollups boards and Ask read first — store-day,
                hour, period, league, campaign. Cheapest to serve, last to
                refresh.
  dimension     reference tables (SKUs, stores, dates, targets, bridges). No
                freshness axis of their own.

Why a table carries its layer: the same measure often exists on all three
(net sales on agg_trading_day, sales_sku_day and sales_line). At run time the
aggregate is preferred for cost; when its refresh lags the question's window,
the tail comes from the layer below, and the two are unioned at the
boundary. Stage 1 (this file) DECLARES; the resolver that ROUTES on it is
stage 2 (docs/features/data-layers.md).

`DERIVED_FROM` is lineage as the generators and the derived_*.py definitions
actually compute it — a test pins it against derived_sales.SOURCES,
derived_inventory.SOURCES and v3._DERIVED so this file cannot drift from the
code that builds the tables.
"""
from __future__ import annotations

RAW = "raw"
INTERMEDIATE = "intermediate"
AGGREGATE = "aggregate"
DIMENSION = "dimension"
LAYER_ORDER = (RAW, INTERMEDIATE, AGGREGATE)  # freshest first

LAYERS: dict[str, str] = {
    # ── raw ──────────────────────────────────────────────────────────────────
    "sales_line": RAW,                 # bill lines (partitioned by month)
    "fact_web_event": RAW,
    "fact_web_event_item": RAW,
    "fact_order_line": RAW,
    "fact_site_probe_minute": RAW,
    "inventory_snapshot": RAW,
    "footfall": RAW,
    "stock_movement": RAW,
    "fact_returns": RAW,
    "fact_price_change": RAW,
    "comms_send": RAW,
    "fact_meta_ad_day": RAW,                   # Meta Ads (sample): spend + Meta's own results per ad per day
    # every published forward forecast, stored as it was published (append-only,
    # one partition per origin day; derived_forecast.append_vintage, 4-Oct-2026).
    # Raw in the layer sense: never rebuilt, the record of what was said.
    "forecast_vintage": RAW,
    # a Shopify brand's order-grain facts (the d2c export, 4-Oct-2026; metrics/shopify_sales.py):
    # one row per counted order, one per discount application. Brand folders only.
    "fact_order": RAW,
    "fact_order_discount": RAW,
    # ── intermediate ─────────────────────────────────────────────────────────
    "sales_sku_day": INTERMEDIATE,
    "fact_customer_visit": INTERMEDIATE,
    "forecast_sku_day": INTERMEDIATE,
    "drop_daily": INTERMEDIATE,
    "sku_channel_availability": INTERMEDIATE,
    "native_sales_hourly": INTERMEDIATE,          # the platform's own hourly report, rebuilt from events/orders
    "native_search_daily": INTERMEDIATE,
    "native_session_funnel_hourly": INTERMEDIATE,
    "native_session_funnel_daily": INTERMEDIATE,
    "order_facts": INTERMEDIATE,               # one row per order; SQL view (v3.SQL_VIEWS), never a file (derived_facts.py)
    # ── aggregate ────────────────────────────────────────────────────────────
    "agg_trading_day": AGGREGATE,
    "agg_trading_hour": AGGREGATE,
    "agg_trading_period": AGGREGATE,
    "agg_store_league_day": AGGREGATE,
    "agg_inventory_day": AGGREGATE,
    "agg_stockout_day": AGGREGATE,
    "agg_attribute_day": AGGREGATE,
    "agg_campaign": AGGREGATE,
    "agg_drop_status": AGGREGATE,
    "forecast_store_day": AGGREGATE,
    "forecast_network_day": AGGREGATE,
    "forecast_network_horizon": AGGREGATE,     # every origin's 1..30-day network forecast (accuracy by days ahead)
    "forecast_month": AGGREGATE,               # current year by month + next 12 months (forecast_monthly.py)
    "forecast_month_backtest": AGGREGATE,      # the monthly projection's rolling-origin backtest
    # runtime-derived relations (v3._DERIVED / SQL_VIEWS) — not files, same layer rules
    "sku_weekly_sales": AGGREGATE,
    "sales_category_day": AGGREGATE,
    "drop_sellthrough": AGGREGATE,
    "agg_customer_week": AGGREGATE,
    "campaign_send": INTERMEDIATE,
    "agg_meta_ad_day": AGGREGATE,              # SQL view: Meta record beside the joined orders
    # ── dimension ────────────────────────────────────────────────────────────
    "dim_sku": DIMENSION,
    "dim_store": DIMENSION,
    "dim_date": DIMENSION,
    "dim_customer": DIMENSION,
    # entity tables keyed by their own id, derived nightly (derived_facts.py, 2-Oct-2026):
    # one row per customer / per product, joinable one-hop like dim_customer / dim_sku
    "customer_facts": DIMENSION,
    "product_facts": DIMENSION,
    "dim_campaign": DIMENSION,
    "dim_drop": DIMENSION,
    "dim_occasion": DIMENSION,
    "dim_vendor": DIMENSION,
    "sku_attribute": DIMENSION,
    "sku_cohort": DIMENSION,
    "bridge_drop_sku": DIMENSION,
    "bridge_client_customer": DIMENSION,
    "dim_meta_ad": DIMENSION,
    "bridge_order_meta_ad": DIMENSION,         # order -> ad (utm_content), from instagram-session purchases
    "targets": DIMENSION,
    "business_targets": DIMENSION,
    "inventory_targets": DIMENSION,
}

# Lineage: table -> the tables it is computed from. Raw tables and most
# dimensions have none. Order is not meaningful.
DERIVED_FROM: dict[str, tuple[str, ...]] = {
    # intermediate
    "sales_sku_day": ("sales_line",),
    "fact_customer_visit": ("sales_line",),
    "forecast_sku_day": ("sales_sku_day", "dim_date", "dim_sku"),
    "drop_daily": ("sales_sku_day", "inventory_snapshot", "dim_drop", "bridge_drop_sku"),
    "sku_channel_availability": ("sales_sku_day",),
    "native_sales_hourly": ("fact_order_line",),
    "native_search_daily": ("fact_web_event",),
    "native_session_funnel_hourly": ("fact_web_event",),
    "native_session_funnel_daily": ("fact_web_event",),
    "campaign_send": ("comms_send", "fact_customer_visit", "dim_campaign"),
    "agg_meta_ad_day": ("fact_meta_ad_day", "bridge_order_meta_ad", "fact_order_line", "dim_meta_ad"),
    "order_facts": ("sales_line", "fact_order_line", "fact_order"),
    "customer_facts": ("order_facts", "sales_line", "dim_sku"),
    "product_facts": ("dim_sku", "sales_line"),
    # aggregate — the four Sales aggregates and agg_inventory_day are SQL
    # definitions (derived_sales.py / derived_inventory.py); the test pins these
    # tuples to their SOURCES.
    "agg_trading_day": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_trading_hour": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_trading_period": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"),
    "agg_store_league_day": ("sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day", "dim_store"),
    "agg_inventory_day": ("inventory_snapshot", "dim_sku"),
    "agg_stockout_day": ("inventory_snapshot", "sales_sku_day"),
    "agg_attribute_day": ("sales_sku_day", "sku_attribute"),
    "agg_campaign": ("comms_send", "fact_customer_visit", "dim_campaign"),
    "agg_drop_status": ("drop_daily", "dim_drop"),
    "forecast_store_day": ("forecast_sku_day",),
    "forecast_network_day": ("forecast_sku_day",),
    "forecast_network_horizon": ("sales_sku_day", "dim_date", "dim_occasion", "dim_sku"),
    "forecast_month": ("sales_sku_day", "dim_date", "dim_occasion", "dim_sku", "dim_store"),
    "forecast_month_backtest": ("sales_sku_day", "dim_date", "dim_occasion", "dim_sku", "dim_store"),
    "sku_weekly_sales": ("sales_sku_day", "dim_sku"),
    "sales_category_day": ("sales_sku_day", "dim_sku", "dim_store"),
    "drop_sellthrough": ("drop_daily", "agg_drop_status", "dim_sku", "dim_store"),
    "agg_customer_week": ("fact_customer_visit", "dim_customer"),
    # dimensions with a derived attribute
    "dim_customer": ("fact_customer_visit",),   # first_purchase_date := min visit date (derived_customer.py)
    "sku_cohort": ("sales_sku_day",),
}

# How often a table is expected to move once real sources land. Declarative
# today (the synthetic universe ends 2026-08-08 and moves only on a generator
# run); the value the refresh planner and the stage-2 resolver read.
REFRESH_DEFAULT = {RAW: "daily", INTERMEDIATE: "daily", AGGREGATE: "daily", DIMENSION: "on-change"}
REFRESH: dict[str, str] = {
    "fact_web_event": "hourly",
    "fact_web_event_item": "hourly",
    "fact_order_line": "hourly",
    "fact_order": "hourly",
    "fact_order_discount": "hourly",
    "fact_site_probe_minute": "hourly",
    "native_sales_hourly": "hourly",
    "native_session_funnel_hourly": "hourly",
    "native_session_funnel_daily": "daily",
    "agg_trading_hour": "hourly",
    "forecast_sku_day": "weekly",
    "forecast_store_day": "weekly",
    "forecast_network_day": "weekly",
    "forecast_network_horizon": "weekly",
    "forecast_month": "weekly",
    "forecast_month_backtest": "weekly",
    "forecast_vintage": "daily",
    "customer_facts": "daily",   # rebuilt from the order facts every publish
    "product_facts": "daily",
}


# Snapshot tables — SEMI-ADDITIVE. A row is the state of one entity ON one day
# (stock on hand at a store, for a SKU, on snapshot_date), so a measure adds up
# across entities but never across days: SUM(stock_value_inr) over every
# snapshot_date is 540 days of stock added together (₹13,435 Cr for a network
# holding ₹23.70 Cr). A /data/metric call on one of these with no date axis of
# its own therefore reads ONE snapshot — the latest, or the latest inside its
# dateRange — never a sum across dates (main.py `_snapshot_call`, rules in
# date_window.snapshot_date_range / snapshot_series_requested).
# table -> its snapshot date column. Mirrored by schema.ts TableDef.snapshot
# (`pnpm check:layers`) for whichever of these also carries a semantic
# TableDef; a table below with none still gets `_snapshot_call` treatment on
# a direct /data/metric hit (any real v3 table is nameable there) and gets
# `snapshot: true` published on it in the manifest.
#
# agg_stockout_day (16-Sep-2026): `stockout_skus`/`ranged_skus` are each
# day's own count of out-of-stock / ranged SKUs at a store — a state, not a
# flow — so "how many SKUs are out of stock this week" must read the latest
# day, never SUM 7 days of counts together. The one registered consumer,
# in_stock_rate (metrics/input_metrics.py compute_metric_table), reads this
# table directly through v3.get_table() and does its own windowed SUM as a
# RATE denominator (SKU-days out of stock ÷ SKU-days ranged) — it never goes
# through `_snapshot_call`, so marking this table here changes nothing about
# that metric; verified by the goldens and the full pytest run staying green.
#
# drop_daily is snapshot-shaped too (units_received and units_sold_cum are
# both non-decreasing running totals per drop_id/sku_id/store_id — never to be
# summed across as_of_date; tests/test_drop_ledger.py) but deliberately NOT here: each drop's positions
# stop on that drop's own last day, so "the table's latest day" (this dict's
# global-latest semantics) would silently drop every finished drop's numbers
# to zero rather than read them. drop_sellthrough and agg_drop_status (each
# drop's own latest position, built with a per-entity `tail(1)` /
# `QUALIFY … PARTITION BY drop_id`) are the surfaces that answer those
# questions correctly today, and neither is affected by this dict either way.
# Rakhi Gifting Range 2026 once read 442.1% sold (24,042 of 5,438) — not a
# sum-across-days artifact but the generator never recording replenishment.
# Fixed 16-Sep-2026 in scripts/gen_facts.py (materialise_drop_daily): receipts
# now cover every sale (69.7%, 24,042 of 34,489), and rows are dense, so a
# drop's latest day holds every position.
SNAPSHOTS: dict[str, str] = {
    "inventory_snapshot": "snapshot_date",
    "agg_stockout_day": "date",
}


def layer_of(table: str) -> str | None:
    return LAYERS.get(table)


def snapshot_column(table: str) -> str | None:
    """The snapshot date column of a semi-additive table, else None."""
    return SNAPSHOTS.get(table)


def derived_from(table: str) -> tuple[str, ...]:
    return DERIVED_FROM.get(table, ())


def refresh_of(table: str) -> str | None:
    layer = LAYERS.get(table)
    if layer is None:
        return None
    return REFRESH.get(table, REFRESH_DEFAULT[layer])


def describe(table: str) -> dict:
    """The manifest / version-endpoint fields for one table. `snapshot` is
    published only for a snapshot table, so no other entry changes."""
    out = {"layer": layer_of(table), "derivedFrom": list(derived_from(table)), "refresh": refresh_of(table)}
    if table in SNAPSHOTS:
        out["snapshot"] = True
    return out
