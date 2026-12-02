"""capabilities.json: what one brand's export can feed (contract: .agents/specs/munim-brand-contract.md Â§1).

A metric's status starts from the Shopify subset sheet
(docs/architecture/metric-subset-shopify.csv, `shopify` = yes / partial / no) and is then
adjusted by this tenant's facts: sessions granted, customer ids present, unit-cost coverage,
history depth, stocking locations and the per-tenant `stock_reliable` flag. A metric missing
from the file counts as `no` in Munim, so every non-`no` row is written explicitly and `no`
rows carry the unblocker a person would act on.
"""
from __future__ import annotations

import csv
import json
import re
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import duck

from tenancy import sql_path

from . import contract

SUBSET_CSV = Path(__file__).resolve().parents[4] / "docs" / "architecture" / "metric-subset-shopify.csv"
# Every metric Munim's brand-mode semantic layer registers, with the tables (and simple-spec
# columns) it reads: Munim's semantic/metric_sources.json, vendored here and refreshed with
# `python -m models.munim.contract --munim-semantic <Munim>/artifacts/data-service/semantic`.
MUNIM_METRICS_FILE = Path(__file__).resolve().parent / "munim_metric_sources.json"

# Why a metric is not available, as a code Munim's capability gate acts on (6-Oct-2026):
#   data_missing  the brand's data has nothing to compute it from (a source not connected or empty)
#   cost_missing  unit costs are not entered for enough of sales
#   data_quality  the data is there but declared unreliable (stock_reliable = false)
#   history_short too few days of orders / stock snapshots yet
#   not_listed    nobody has assessed it (never written by this builder; Munim reads a missing entry so)
# The gate blocks a metric's raw columns only for the data reasons, never for not_listed.
REASON_RULES: tuple[tuple[str, str], ...] = (
    ("Stock counts are not reliable", "data_quality"),
    ("Unit costs are entered for", "cost_missing"),
    ("days of orders", "history_short"),
    ("days of stock snapshots", "history_short"),
    ("checkout records", "data_quality"),
)


def reason_of(gap: str) -> str:
    """The reason code of one unblocker clause (Munim brand_build.reason_of is the same rule)."""
    for needle, code in REASON_RULES:
        if needle in gap:
            return code
    return "data_missing"


def munim_metrics(path: Path = MUNIM_METRICS_FILE) -> dict[str, dict]:
    """{metric: {kind, tables, columns, ...}} for every metric Munim registers ({} when absent)."""
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8")).get("metrics") or {}


# Auto-assessed metrics (in Munim's map, not in the sheet): a simple / ratio spec's columns must be
# non-null on at least this share of rows, and not all zero, for the metric to count as fed.
AUTO_COLUMN_MIN_NONNULL = 0.5

# Cost coverage (share of non-gift-card net sales on lines with a unit cost) at or above which
# a cost metric is shown, as `partial` below 100%. Below it, margin would read high.
COST_PARTIAL_MIN = 0.95
# A session-level purchase rate (a session that searched / viewed X, then bought) needs Shopify's
# checkout to record the sale: completed-checkout sessions must be at least this share of orders.
# A GoKwik store's checkout completes off Shopify (PilotStore 1-Oct-2026: 6 sessions, ~145 orders).
CHECKOUT_TRACKED_MIN = 0.5
_SESSION_PURCHASE = {"fact_web_event.journey_event_purchase_rate", "fact_web_event.search_to_purchase_rate"}
BASELINE_MIN_DAYS = 14          # two same weekdays: Munim's baseline needs at least two
SNAPSHOT_HISTORY_MIN_DAYS = 28  # GMROI / turns need average stock over weeks of snapshots

_COST = {
    "v4_trading_day.gross_profit", "v4_trading_day.baseline_profit", "v4_trading_day.gross_margin_pct",
    "sales_sku_day.sku_cogs", "fact_returns.return_exposure_value",
    "v4_inventory_current.capital_in_stock", "v4_inventory_current.aged_stock_value",
    "v4_inventory_snapshot.frozen_capital", "v4_inventory_snapshot.days_of_cover",
    "v4_inventory_snapshot.dead_stock_value", "v4_inventory_snapshot.gmroi", "v4_inventory_snapshot.turns",
    "v4_inventory_snapshot.inventory_to_sales_index", "v4_inventory_snapshot.transfer_freeable",
}
_SESSIONS_EXTRA = {
    "fact_order_line.web_kpi_baseline", "fact_order_line.web_conversion_window",
    "fact_order_line.web_kpi_today_cumulative", "fact_order_line.net_sales_gap_contribution",
    "fact_order_line.net_sales_identity",
}
_CUSTOMERS = {"v4_input_metrics.repeat_customer_share", "v4_customer_day.customers_came_back",
              # Munim feat/shopify-metrics (4-Oct): Shopify's returning customer rate and counts
              "fact_order.returning_customer_rate", "fact_order.returning_customers",
              "fact_order.first_time_customers"}
# Munim tables whose every metric needs customer ids on orders (Munim 2-Oct joins)
_CUSTOMER_TABLES = {"v4_customer_day", "customer_facts", "customer_cohorts"}
# Metrics that read fact_returns: when it holds GoKwik-tagged refunds, say where they come from
_RETURN_VALUE = {"fact_order.returns", "fact_order.taxes", "fact_order.total_sales", "fact_order.sales_breakdown",
                 "fact_order.order_return_rate", "fact_returns.return_value_inr", "fact_returns.return_rate",
                 "fact_returns.return_count", "fact_returns.returned_units", "fact_returns.product_unit_return_rate"}
# Return reasons exist only when the store records returns with a reason in Shopify
_REASONS = {"fact_returns.product_unit_return_rate"}
_TARGETS = {"v4_trading_day.mtd_pace", "targets.target", "targets.vs_target"}
# Munim feat/forecast-orders (4-Oct): the orders forecast (and AOV) and its accuracy, in orders
ORDERS_FORECAST = {
    *(f"forecast_accuracy.{m}" for m in (
        "forecast_orders_wape", "forecast_orders_bias", "forecast_orders_band_coverage", "naive_orders_wape")),
    *(f"forecast_lead_accuracy.{m}" for m in (
        "forecast_orders_horizon_wape", "forecast_orders_horizon_bias", "forecast_orders_horizon_band_coverage",
        "naive_orders_horizon_wape", "forecast_orders_live_wape")),
    *(f"forecast_outlook.{m}" for m in ("forecast_orders", "forecast_aov", "forecast_month_orders")),
}
_FORECAST = {"v4_trading_day.forecast_net_sales"} | {
    # Munim feat/forecast-accuracy (3-Oct): the forecast's backtest scored against what sold
    f"forecast_accuracy.{m}" for m in (
        "forecast_wape", "forecast_mape", "forecast_bias", "forecast_band_coverage", "naive_forecast_wape",
        "forecast_sku_wape_p25", "forecast_sku_wape_median", "forecast_sku_wape_p75", "forecast_sku_wape_p90")} | {
    # Munim feat/forecast-v3 (4-Oct): accuracy by days ahead (replayed and as published)
    f"forecast_lead_accuracy.{m}" for m in (
        "forecast_horizon_wape", "forecast_horizon_bias", "forecast_horizon_band_coverage", "naive_horizon_wape",
        "forecast_live_wape", "forecast_live_band_coverage", "forecast_live_scored_days")} | {
    # Munim feat/forecast-v3 (4-Oct): the monthly forecast, this year + the next 12 months
    f"forecast_outlook.{m}" for m in (
        "forecast_month_net_sales", "forecast_month_lower_80", "forecast_month_upper_80", "forecast_year_net_sales",
        "forecast_month_backtest_wape")} | ORDERS_FORECAST
_BASELINE = {"v4_trading_day.baseline", "v4_trading_day.baseline_profit"}
_SNAPSHOT_HISTORY = {"v4_inventory_snapshot.gmroi", "v4_inventory_snapshot.turns"}
_MULTI_LOCATION = {"v4_inventory_snapshot.transfer_freeable"}

# The physical v3 tables each Munim semantic table reads: its `realSource` in Munim's
# semantic-layer/schema.ts, with derived tables (v3._DERIVED) resolved to their sources.
# A metric can be `yes`/`partial` only when the export wrote every one of them with rows,
# or Munim offers it and fails ("unknown table"), or computes it over nothing.
TABLE_SOURCES: dict[str, tuple[str, ...]] = {
    "v4_trading_day": ("agg_trading_day",),
    "v4_inventory_current": ("agg_inventory_day", "inventory_snapshot", "dim_sku"),
    "v4_inventory_snapshot": ("inventory_snapshot", "dim_sku", "sales_sku_day", "dim_store"),
    # Munim feat/brand-gaps (4dea72f9): the input frame no longer needs agg_stockout_day or footfall;
    # the metrics that do are listed in METRIC_EXTRA_SOURCES
    "v4_input_metrics": ("agg_trading_day", "sales_sku_day", "dim_sku"),
    "v4_stock_movement": ("stock_movement",),
    "targets": ("targets",),
    "business_targets": ("business_targets",),
    "order_lines": ("sales_sku_day", "dim_sku", "dim_store"),          # sales_category_day (derived)
    "sales_sku_day": ("sales_sku_day",),
    "sales_line": ("sales_line",),
    "stores": ("dim_store",),
    "campaigns": ("agg_campaign",),
    "hourly_billing": ("agg_trading_hour",),
    "drops": ("agg_drop_status",),
    "drop_sellthrough": ("drop_daily", "agg_drop_status", "dim_sku", "dim_store"),   # derived
    "v4_customer_day": ("fact_customer_visit",),
    "sku_weekly_sales": ("sales_sku_day", "dim_sku"),                  # derived
    "fact_web_event": ("fact_web_event",),
    "fact_web_event_item": ("fact_web_event_item", "fact_web_event"),
    "fact_order_line": ("fact_order_line",),
    "fact_returns": ("fact_returns",),
    "fact_site_probe_minute": ("fact_site_probe_minute",),
    "fact_price_change": ("fact_price_change",),
    "native_search_daily": ("native_search_daily",),
    "native_session_funnel_hourly": ("native_session_funnel_hourly",),
    "native_session_funnel_daily": ("native_session_funnel_daily",),
    "native_session_flags_daily": ("native_session_flags_daily",),
    "native_search_funnel_daily": ("native_search_funnel_daily",),
    "native_web_vitals_daily": ("native_web_vitals_daily",),
    "native_visitors": ("native_visitors",),
    "native_sales_hourly": ("native_sales_hourly",),
    # Munim feat/customer-order-product-facts (2-Oct): built by Munim's build_derived.py from
    # the base tables; order_facts is a SQL view over sales_line + fact_order_line (no file)
    "customer_facts": ("customer_facts",),
    "order_facts": ("sales_line", "fact_order_line"),
    "product_facts": ("product_facts",),
    "products": ("dim_sku",),
    # Munim feat/shopify-metrics (4-Oct): the order-grain facts this export writes, and the
    # weekly cohorts Munim derives at runtime from the visit fact (v3._DERIVED agg_customer_week)
    "fact_order": ("fact_order",),
    "fact_order_discount": ("fact_order_discount",),
    "customer_cohorts": ("fact_customer_visit", "dim_customer"),
    # Munim feat/forecast-accuracy (3-Oct): metrics only (realSource null), metrics/forecast_accuracy.py
    "forecast_accuracy": ("forecast_network_day", "forecast_store_day", "forecast_sku_day", "sales_sku_day"),
    # Munim feat/forecast-v3 (4-Oct): metrics only (realSource null). metrics/forecast_accuracy.py
    # (the replayed leads; the live ones add forecast_vintage below) and metrics/forecast_month.py
    "forecast_lead_accuracy": ("forecast_network_horizon", "sales_sku_day"),
    "forecast_outlook": ("forecast_month",),
}
# Registry metrics whose Munim function reads more than its semantic table (metrics/*.py).
METRIC_EXTRA_SOURCES: dict[str, tuple[str, ...]] = {
    **{f"fact_order_line.{m}": ("fact_web_event",) for m in (       # metrics/web_flow.py: sessions
        "web_kpi_baseline", "web_conversion_window", "web_kpi_today_cumulative")},
    "fact_returns.return_exposure_value": ("inventory_snapshot", "dim_sku"),   # v3.return_exposure_rows
    "targets.vs_target": ("agg_trading_day",),
    "v4_input_metrics.footfall": ("footfall",),
    "v4_input_metrics.conversion_rate": ("footfall",),
    "v4_input_metrics.in_stock_rate": ("agg_stockout_day",),
    "v4_input_metrics.repeat_customer_share": ("fact_customer_visit", "dim_customer"),
    # Munim fix/brand-eval-findings (5a4fa51f): of one window's customers, who bought again next
    "v4_customer_day.customers_came_back": ("dim_customer",),   # + v4_customer_day's fact_customer_visit
    "v4_trading_day.mtd_pace": ("targets",),
    # Munim 2-Oct basket metrics (metrics/basket.py) count orders on sales_line
    **{f"order_lines.{m}": ("sales_line",) for m in ("attach_rate", "category_co_occurrence", "aov_with_category")},
    # Munim feat/shopify-metrics (metrics/shopify_sales.py). The breakdown also reads
    # fact_returns, which the export always writes and which may rightly have no rows (a store
    # with no refunds has returns of 0), so it is not a required source of fact_order.*.
    "fact_returns.product_unit_return_rate": ("fact_order_line", "dim_sku"),
    **{f"sales_sku_day.{m}": ("dim_sku",) for m in ("abc_net_sales", "abc_sku_count")},
    # Munim B9 (7-Oct-2026, composer-metrics.ts): the measures Ask's composer kept hand-writing.
    # The customer ones read the orders (order_facts = sales_line + fact_order_line) beside
    # customer_facts; the product ones dim_sku's titles too. peak_week reads agg_trading_day only.
    "customer_facts.spend_per_customer_60d": ("sales_line", "fact_order_line"),
    **{f"customer_facts.{m}": ("sales_line", "fact_order_line", "dim_sku")
       for m in ("repeat_rate_by_first_product", "repeat_order_unit_share")},
    "product_facts.days_to_n_units": ("sales_line", "dim_sku"),
    "order_lines.aov_basket_mix": ("sales_line",),
}
# Munim feat/forecast-v3: these read other tables than their semantic table's sources
METRIC_SOURCES_OVERRIDE_FORECAST: dict[str, tuple[str, ...]] = {
    # the forecasts actually published: forecast_vintage/ (one file per origin, append-only)
    **{f"forecast_lead_accuracy.{m}": ("forecast_vintage", "sales_sku_day")
       for m in ("forecast_live_wape", "forecast_live_band_coverage", "forecast_live_scored_days")},
    "forecast_outlook.forecast_month_backtest_wape": ("forecast_month_backtest",),
    # Munim feat/forecast-orders: orders accuracy scores forecast_orders against agg_trading_day.bills
    **{f"forecast_accuracy.{m}": ("forecast_network_day", "forecast_store_day", "agg_trading_day")
       for m in ("forecast_orders_wape", "forecast_orders_bias", "forecast_orders_band_coverage",
                 "naive_orders_wape")},
    **{f"forecast_lead_accuracy.{m}": ("forecast_network_horizon", "agg_trading_day")
       for m in ("forecast_orders_horizon_wape", "forecast_orders_horizon_bias",
                 "forecast_orders_horizon_band_coverage", "naive_orders_horizon_wape")},
    "forecast_lead_accuracy.forecast_orders_live_wape": ("forecast_vintage", "agg_trading_day"),
    # the daily orders / AOV forecast reads the forecast tables, not forecast_month
    "forecast_outlook.forecast_orders": ("forecast_network_day", "forecast_store_day"),
    "forecast_outlook.forecast_aov": ("forecast_network_day",),
}


# Metrics Munim computes from a different table than their semantic table's realSource
# (Munim feat/brand-gaps 4dea72f9: the session funnel from native_session_funnel_hourly when a
# brand has no pixel events). These replace the table's sources entirely.
METRIC_SOURCES_OVERRIDE: dict[str, tuple[str, ...]] = {
    # day grain (6-Oct-2026): the whole history from native_session_funnel_daily; hours only
    # where a question needs the hour (Munim reads the hourly table then)
    **{f"fact_web_event.{m}": ("native_session_funnel_daily",)
       for m in ("sessions", "cart_sessions", "checkout_sessions", "session_to_cart_rate")},
    **{f"fact_web_event.{m}": ("native_session_funnel_daily", "fact_order_line")
       for m in ("website_conversion_rate", "cart_to_purchase_rate")},
    # 20-Nov-2026: Web Flow "Why net sales moved" — the net-sales identity (sessions × orders ÷
    # sessions × AOV) from Shopify's daily sessions and the orders (Munim metrics/shopify_sessions.py)
    **{f"fact_order_line.{m}": ("native_session_funnel_daily", "fact_order_line")
       for m in ("net_sales_gap_contribution", "net_sales_identity")},
    # 7-Oct-2026: the Pixel-defined web metrics Shopify's own session data can feed (Munim
    # metrics/shopify_web.py): which steps sessions took, the search funnel, page speed, visitors
    **{f"fact_web_event.{m}": ("native_session_flags_daily",)
       for m in ("viewing_sessions", "session_to_view_rate", "view_to_cart_rate", "journey_event_reach",
                 "journey_event_purchase_rate", "search_query_sessions", "search_to_cart_rate",
                 "search_to_purchase_rate")},
    "fact_web_event.search_post_search_view_rate": ("native_search_funnel_daily",),
    "fact_web_event.unique_clients": ("native_visitors",),
    **{f"fact_web_event.{m}": ("native_web_vitals_daily",)
       for m in ("mobile_page_load_percentile", "mobile_page_load_p75_by_period",
                 "mobile_interaction_latency_percentile", "mobile_interaction_latency_median_by_period")},
    **METRIC_SOURCES_OVERRIDE_FORECAST,
}


def metric_sources(metric: str) -> tuple[str, ...] | None:
    """Every physical table a metric reads (the override first, then the exporter's table map,
    then Munim's own map of the metric), or None when nothing maps it."""
    if metric in METRIC_SOURCES_OVERRIDE:
        return METRIC_SOURCES_OVERRIDE[metric]
    base = TABLE_SOURCES.get(metric.split(".", 1)[0])
    if base is not None:
        return base + METRIC_EXTRA_SOURCES.get(metric, ())
    m = munim_metrics().get(metric)
    return tuple(m["tables"]) if m and m.get("tables") else None


def subset_rows() -> list[dict]:
    """The sheet's rows plus one auto row for every metric Munim registers that the sheet does not
    list: such a metric is assessed from the data like a `yes` row (its tables written with rows,
    its columns fed), never refused for not being listed. The sheet stays the override."""
    rows = load_subset()
    listed = {r["metric"] for r in rows}
    for metric, m in sorted(munim_metrics().items()):
        if metric in listed or m.get("kind") == "not_computable":
            continue
        rows.append({"metric": metric, "munim_source": f"auto: {m.get('kind')}", "shopify": "yes",
                     "data_needed": "", "note": "", "auto": True, "columns": list(m.get("columns") or [])})
    return rows


def load_subset(path: Path = SUBSET_CSV) -> list[dict]:
    """The subset sheet with `data_needed` and `note` in plain words: Munim shows an unblocker
    to the owner in a refusal, so each one stands alone (a sheet row's "as above" is the row
    before's text; a bracket code such as [PIX] is spelled out)."""
    with open(path, encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    prev = {"data_needed": "", "note": ""}
    for r in rows:
        for col in ("data_needed", "note"):
            text = (r.get(col) or "").strip()
            # "as above" (alone, or inside a longer text) is the row before's text
            text = _BACK_REFERENCE.sub(lambda _m, p=prev[col]: p, text).strip(" ;,")
            r[col] = plain_words(text)
            prev[col] = r[col]
    return rows


# Shorthand the subset sheet uses, and what an owner reads instead (4-Oct-2026).
SOURCE_CODES = {
    "FOOT": "a door counter at each store",
    "PIX": "Munim's website event tracker (a pixel on the store's pages)",
    "PG": "a payment gateway connection",
    "CRM": "WhatsApp or email campaign sends with a holdout group",
    "CFG": "a drop calendar set up in Munim",
    "POS": "a point-of-sale system",
    "PROBE": "a website uptime monitor",
    "CAT": "catalogue attributes",
}
_BACK_REFERENCE = re.compile(r"(?i)\(?\b(?:same as above|as above|see above|ditto)\b\)?\.?")
_CODE = re.compile(r"\[([A-Z]+)\]")
NO_SHOPIFY_SOURCE = "Not available from Shopify"


def plain_words(text: str) -> str:
    """`text` with every bracket code spelled out ("[PIX][PG]" -> "Munim's website event
    tracker ... and a payment gateway connection"); unknown codes are dropped, never shown."""
    names = [SOURCE_CODES[c] for c in _CODE.findall(text) if c in SOURCE_CODES]
    rest = " ".join(_CODE.sub(" ", text).split()).strip(" +;,")
    if not names:
        return rest
    needs = " and ".join(dict.fromkeys(names))
    return f"{rest[:1].upper()}{rest[1:]}; needs {needs}" if rest else f"Needs {needs}"


def tenant_facts(v3_dir: Path) -> dict:
    """Measured from the exported folder itself, so the file can never claim more than it holds."""
    con = duck.connect()

    def q(sql: str):
        return con.execute(sql).fetchone()

    def p(name: str) -> str:
        return f"read_parquet('{sql_path(v3_dir / f'{name}.parquet')}')"

    try:
        days_lo, days_hi = q(f"SELECT min(order_date), max(order_date) FROM {p('fact_order_line')}")
        costed, total = q(f"""SELECT sum(net_sales_inr) FILTER (WHERE cogs_inr IS NOT NULL), sum(net_sales_inr)
                              FROM {p('fact_order_line')} WHERE NOT is_gift_card""")
        customer_lines = q(f"SELECT count(customer_id) FROM {p('fact_order_line')}")[0]
        ret_cols = {c[0] for c in con.execute(f"DESCRIBE SELECT * FROM {p('fact_returns')}").fetchall()}
        gokwik = (q(f"SELECT count(DISTINCT order_id), coalesce(round(sum(refund_value_inr), 2), 0) "
                    f"FROM {p('fact_returns')} WHERE source IN ('GoKwik', 'GoKwik tag')") if "source" in ret_cols else (0, 0))
        # Munim batch-3 (5-Oct-2026): the day GoKwik refunds start — the first GoKwik-gateway order or
        # GoKwik-tagged return, whichever is earlier — so Munim says "from then on" and shows the line
        # only for windows on or after it
        firsts = []
        if "source" in ret_cols:
            firsts.append(q(f"SELECT min(CAST(return_date AS DATE)) FROM {p('fact_returns')} "
                            f"WHERE source IN ('GoKwik', 'GoKwik tag')")[0])
        order_cols = {c[0] for c in con.execute(f"DESCRIBE SELECT * FROM {p('fact_order')}").fetchall()}
        if "payment_gateway" in order_cols:
            firsts.append(q(f"SELECT min(CAST(order_date AS DATE)) FROM {p('fact_order')} "
                            f"WHERE lower(payment_gateway) LIKE '%gokwik%'")[0])
        firsts = [d for d in firsts if d is not None]
        gokwik_since = min(firsts).isoformat() if firsts else None
        reasons = (q(f"SELECT count(reason_detail) FROM {p('fact_returns')}")[0]
                   if "reason_detail" in {c[0] for c in con.execute(f"DESCRIBE SELECT * FROM {p('fact_returns')}").fetchall()}
                   else 0)
        snap_days = q(f"SELECT count(DISTINCT snapshot_date) FROM {p('inventory_snapshot')}")[0]
        locations = q(f"SELECT count(*) FROM {p('dim_store')} WHERE store_type = 'stocking' AND is_current")[0]
        targets = q(f"SELECT count(*) FROM {p('targets')}")[0]
        # Munim's build_derived.py writes the forecast (forecast_engine.py); without it
        # (--no-derived) there is none
        forecast = (q(f"SELECT count(*) FROM {p('forecast_store_day')}")[0]
                    if (v3_dir / "forecast_store_day.parquet").exists() else 0)
        # coverage from the day table (the whole history Shopify keeps) when the export has it,
        # else from the hourly table (~35 days); hours keep their own window for hour questions
        def span(table, where="true"):
            return (q(f"""SELECT count(*), min(period_start)::DATE, max(period_start)::DATE,
                                 count(DISTINCT period_start::DATE)
                          FROM {p(table)} WHERE {where}""")
                    if (v3_dir / f"{table}.parquet").exists() else (0, None, None, 0))
        hourly = span("native_session_funnel_hourly")
        daily = span("native_session_funnel_daily", "segment_type = 'overall'")
        sessions, s_lo, s_hi, s_days = daily if daily[0] else hourly
        segments = (q(f"""SELECT min(period_start)::DATE FROM {p('native_session_funnel_daily')}
                          WHERE segment_type <> 'overall'""")[0]
                    if daily[0] else None)
        # how much of the orders Shopify's own checkout records, over the days the session flags
        # cover (None without them): gates the session-level purchase rates
        checkout_tracked = None
        if (v3_dir / "native_session_flags_daily.parquet").exists():
            done, f_lo, f_hi = q(f"""SELECT sum(sessions) FILTER (WHERE completed_checkout),
                                            min(period_start)::DATE, max(period_start)::DATE
                                     FROM {p('native_session_flags_daily')}""")
            if f_lo is not None:
                n_orders = q(f"""SELECT count(DISTINCT order_id) FROM {p('fact_order_line')}
                                 WHERE order_date BETWEEN DATE '{f_lo}' AND DATE '{f_hi}'""")[0]
                checkout_tracked = round(float(done or 0) / n_orders, 4) if n_orders else None
        written = {t: con.execute(f"SELECT count(*) FROM {src}").fetchone()[0]
                   for t, src in contract.table_sources(v3_dir).items()}
    finally:
        con.close()
    history = (days_hi - days_lo).days + 1 if days_lo and days_hi else 0
    return {
        "history_days": history,
        "first_day": days_lo.isoformat() if days_lo else None,
        "last_day": days_hi.isoformat() if days_hi else None,
        "cost_coverage": round(float(costed or 0) / float(total), 4) if total else 0.0,
        "has_customer_ids": customer_lines > 0,
        "has_return_reasons": reasons > 0,
        "gokwik_tag_return_orders": int(gokwik[0]),
        "gokwik_tag_return_value": float(gokwik[1]),
        "gokwik_since": gokwik_since,
        "has_sessions": sessions > 0,
        "sessions_from": s_lo.isoformat() if s_lo else None,
        "sessions_to": s_hi.isoformat() if s_hi else None,
        "sessions_days": s_days,
        "sessions_hourly_from": hourly[1].isoformat() if hourly[1] else None,
        "sessions_segments_from": segments.isoformat() if segments else None,
        "checkout_tracked_share": checkout_tracked,
        "written": written,
        "snapshot_days": snap_days,
        "stocking_locations": locations,
        "has_targets": targets > 0,
        "has_forecast": forecast > 0,
    }


def metric_status(row: dict, facts: dict, stock_reliable: bool) -> dict:
    """One metric's {status, unblocker?} for this tenant."""
    parts = assess(row, facts, stock_reliable)
    if "outcome" in parts:
        return parts["outcome"]
    empty = {t for t in parts["sources"] if not facts.get("written", {}).get(t)}
    return compose(parts, empty=empty, has_forecast=bool(facts["has_forecast"]))


def compose(parts: dict, *, empty: set[str], has_forecast: bool) -> dict:
    """A metric's status from its assessed parts and which of its source tables have no rows.
    Munim's brand_build.reconcile_capabilities is this function, line for line: it applies a
    deferred export's `derived.metrics` once its own build has written the derived tables."""
    missing = [t for t in parts["sources"] if t in empty]
    gaps = (["The export has no " + ", ".join(missing)] if missing else []) + list(parts["pre"])
    if parts.get("forecast_gap") and not has_forecast:
        gaps.append(parts["forecast_gap"])
    gaps += parts["post"]
    if gaps:
        gaps = list(dict.fromkeys(gaps))
        return {"status": "no", "unblocker": "; ".join(gaps), "reason": reason_of(gaps[0]),
                "reasons": list(dict.fromkeys(reason_of(g) for g in gaps))}
    return dict(parts["ok"])


def assess(row: dict, facts: dict, stock_reliable: bool) -> dict:
    """The parts of one metric's status: `{"outcome"}` when no table can change it (a `no` row
    of the sheet, an unmapped table), else its source tables, the gaps before and after the
    forecast gap (in the order the unblocker lists them), the forecast gap if it applies, and
    `ok`: the status when there is no gap."""
    metric, base = row["metric"], row["shopify"]
    table = metric.split(".", 1)[0]
    if base not in ("yes", "partial"):
        return {"outcome": {"status": "no", "unblocker": row["data_needed"] or "Not available from Shopify",
                            "reason": "data_missing", "reasons": ["data_missing"]}}

    sources = metric_sources(metric)
    if sources is None:
        return {"outcome": {"status": "no", "unblocker": f"Munim table {table} is not mapped by the exporter",
                            "reason": "not_listed", "reasons": ["not_listed"]}}
    pre: list[str] = []
    post: list[str] = []
    # an auto row (not in the sheet): each column its spec reads must be fed (facts["columns"])
    for col in row.get("columns") or []:
        cov = (facts.get("columns") or {}).get(col)
        if cov is not None and not cov:
            pre.append(f"The export has no values in {col}")
    stock = table in ("v4_inventory_current", "v4_inventory_snapshot") or metric == "v4_input_metrics.in_stock_rate"
    if stock and not stock_reliable:
        pre.append("Stock counts are not reliable")
    if (table == "fact_web_event" or metric in _SESSIONS_EXTRA) and not facts["has_sessions"]:
        pre.append("Needs Shopify sessions (protected customer data level 2)")
    tracked = facts.get("checkout_tracked_share")
    if metric in _SESSION_PURCHASE and tracked is not None and tracked < CHECKOUT_TRACKED_MIN:
        pre.append(f"Shopify's checkout records {tracked:.0%} of orders (the checkout completes off Shopify, "
                   "e.g. GoKwik), so a session's purchase cannot be seen")
    if (table in _CUSTOMER_TABLES or metric in _CUSTOMERS) and not facts["has_customer_ids"]:
        pre.append("Needs customer ids on orders (Shopify protected customer data)")
    if metric in _TARGETS and not facts["has_targets"]:
        pre.append("Upload monthly sales targets in the Business profile (targets-template.csv)")
    forecast_gap = f"Needs {BASELINE_MIN_DAYS} days of orders" if metric in _FORECAST else None
    if metric in _BASELINE and facts["history_days"] < BASELINE_MIN_DAYS:
        post.append(f"Needs {BASELINE_MIN_DAYS} days of orders")
    if metric in _SNAPSHOT_HISTORY and facts["snapshot_days"] < SNAPSHOT_HISTORY_MIN_DAYS:
        post.append(f"Needs {SNAPSHOT_HISTORY_MIN_DAYS} days of stock snapshots")
    if metric in _MULTI_LOCATION and facts["stocking_locations"] < 2:
        post.append("Needs two or more stocking locations")
    status = base
    if metric in _COST:
        cov = facts["cost_coverage"]
        if cov < COST_PARTIAL_MIN:
            post.append(f"Unit costs are entered for {cov:.0%} of sales; needs {COST_PARTIAL_MIN:.0%}")
        elif cov < 1:
            status = "partial"
    return {"sources": list(sources), "pre": pre, "forecast_gap": forecast_gap, "post": post,
            "ok": _ok_outcome(row, facts, metric, status)}


def _ok_outcome(row: dict, facts: dict, metric: str, status: str) -> dict:
    notes: list[str] = []
    if metric in _REASONS and not facts.get("has_return_reasons", True) and status == "yes":
        status = "partial"
        notes.append("Return reasons are not recorded: the store does not log returns with a reason in "
                     "Shopify, so every reason reads 'other'")
    out = {"status": status}
    if row.get("auto"):
        out["auto"] = True   # assessed from the data: not in the subset sheet
    if status == "partial" and row.get("note") and not notes:
        notes.append(row["note"])
    n_gk = facts.get("gokwik_tag_return_orders", 0)
    if metric in _RETURN_VALUE and n_gk:
        notes.append(f"Includes {n_gk} orders GoKwik refunded (tagged Refund_credited, ₹"
                     f"{facts['gokwik_tag_return_value']:,.0f} net) that Shopify records no refund for: each counts "
                     "as fully returned, dated on the order's last update because Shopify does not date the tag "
                     "(source 'GoKwik')")
    if notes:
        out["note"] = "; ".join(notes)
    if metric in _RETURN_VALUE and n_gk and facts.get("gokwik_since"):
        # the day the GoKwik note starts to hold (Munim: the returns line names it)
        out["since"] = facts["gokwik_since"]
    return out


def build(brand_id: str, v3_dir: Path, *, stock_reliable: bool, tables: dict[str, int],
          generated_at: datetime | None = None, targets_file: str | None = None,
          targets_parse_error: str | None = None, derived_by: str | None = None) -> dict:
    """`derived_by="munim"`: v3_dir holds the base tables only and Munim builds the derived ones
    when it installs the delivery (export.py "derived on Munim"). The statuses are then written
    as if every derived table had rows and the forecast existed, and `derived.metrics` carries,
    for each metric a derived table can change, the parts Munim recomposes them from once its
    build is done (compose(); Munim's brand_build.reconcile_capabilities). The result after
    Munim's step equals what build() gives over the same folder with the derived tables in it."""
    # has_targets means exactly: the export wrote a non-empty Munim `targets` table.
    facts = tenant_facts(v3_dir)
    facts["columns"] = column_feeds(v3_dir, subset_rows())
    if derived_by == "munim":
        return _build_deferred(brand_id, v3_dir, facts, stock_reliable=stock_reliable, tables=tables,
                               generated_at=generated_at, targets_file=targets_file,
                               targets_parse_error=targets_parse_error)
    return _doc(brand_id, facts, {r["metric"]: metric_status(r, facts, stock_reliable) for r in subset_rows()},
                stock_reliable=stock_reliable, tables=tables, generated_at=generated_at, targets_file=targets_file,
                targets_parse_error=targets_parse_error)


# The tables Munim's scripts/build_derived.py writes (its BUILDERS, plus the forecast vintages it
# appends) that the export does not. dim_sku and dim_customer are built by both: the export's
# base version has the same rows. Keep in step with Munim's build_derived.BUILDERS.
MUNIM_DERIVED = (
    "forecast_sku_day", "forecast_store_day", "forecast_network_day", "forecast_network_horizon",
    "forecast_month", "forecast_month_backtest", "forecast_vintage",
    "agg_trading_day", "agg_trading_hour", "agg_trading_period", "agg_store_league_day",
    "agg_inventory_day", "customer_facts", "product_facts",
)
FORECAST_FLAG_TABLE = "forecast_store_day"      # has_forecast = this table has rows (tenant_facts)


def _build_deferred(brand_id: str, v3_dir: Path, facts: dict, **kw) -> dict:
    assumed = {**facts, "written": {**facts["written"], **{t: 1 for t in MUNIM_DERIVED}}, "has_forecast": True}
    statuses: dict[str, dict] = {}
    pending: dict[str, dict] = {}
    derived = set(MUNIM_DERIVED)
    for r in subset_rows():
        parts = assess(r, assumed, kw["stock_reliable"])
        if "outcome" in parts:
            statuses[r["metric"]] = parts["outcome"]
            continue
        empty_base = [t for t in parts["sources"] if t not in derived and not facts["written"].get(t)]
        statuses[r["metric"]] = compose(parts, empty=set(empty_base), has_forecast=True)
        if derived.intersection(parts["sources"]) or parts["forecast_gap"]:
            pending[r["metric"]] = {**parts, "empty_base": empty_base}
    doc = _doc(brand_id, assumed, statuses, **kw)
    doc["derived"] = {"by": "munim", "status": "pending", "tables": list(MUNIM_DERIVED),
                      "forecast_flag_table": FORECAST_FLAG_TABLE, "metrics": pending}
    return doc


def apply_derived(doc: dict, rows: dict[str, int]) -> dict:
    """What Munim does to a deferred capabilities.json once its build wrote the derived tables
    (`rows`: rows per derived table, 0 or absent = none). The reference for Munim's
    brand_build.reconcile_capabilities; tests check that it gives build()'s own result."""
    d = doc.get("derived") or {}
    if d.get("by") != "munim" or d.get("status") != "pending":
        return doc
    out = json.loads(json.dumps(doc))
    has_forecast = (rows.get(d["forecast_flag_table"]) or 0) > 0
    out["flags"]["has_forecast"] = has_forecast
    empty_derived = {t for t in d["tables"] if not rows.get(t)}
    for metric, parts in d["metrics"].items():
        out["metrics"][metric] = compose(parts, empty=set(parts["empty_base"]) | empty_derived,
                                         has_forecast=has_forecast)
    out["derived"] = {"by": "munim", "status": "built", "tables": {t: int(rows.get(t) or 0) for t in d["tables"]}}
    return out


def column_feeds(v3_dir: Path, rows: list[dict]) -> dict[str, bool]:
    """{"table.column": fed?} for the columns auto rows read, over the tables this folder holds:
    fed = non-null on AUTO_COLUMN_MIN_NONNULL of rows and not all zero. A column of a table the
    folder does not hold (a derived table Munim builds) is left out: its table decides."""
    wanted = {c for r in rows if r.get("auto") for c in r.get("columns") or []}
    sources = contract.table_sources(v3_dir)
    out: dict[str, bool] = {}
    con = duck.connect()
    try:
        for col in sorted(wanted):
            table, _, name = col.partition(".")
            if table not in sources:
                continue
            try:
                n, nn, nz = con.execute(
                    f"SELECT count(*), count({name}), count(*) FILTER (WHERE TRY_CAST({name} AS DOUBLE) <> 0 "
                    f"OR (TRY_CAST({name} AS DOUBLE) IS NULL AND {name} IS NOT NULL)) FROM {sources[table]}").fetchone()
            except duckdb.Error:
                out[col] = False   # the column is not in the file
                continue
            out[col] = bool(n) and nn / n >= AUTO_COLUMN_MIN_NONNULL and nz > 0
    finally:
        con.close()
    return out


def review(metrics: dict[str, dict]) -> dict:
    """The after-export review (6-Oct-2026): how many metrics are available, how many are blocked
    for each reason, and which were assessed from the data because the sheet does not list them —
    so a block without a data reason, or data that has arrived, is seen at every refresh."""
    blocked: dict[str, list[str]] = {}
    for k, v in sorted(metrics.items()):
        if v.get("status") not in ("yes", "partial"):
            blocked.setdefault(v.get("reason") or "unknown", []).append(k)
    return {"available": sum(1 for v in metrics.values() if v.get("status") in ("yes", "partial")),
            "blocked": {r: len(ks) for r, ks in sorted(blocked.items())},
            "blocked_metrics": blocked,
            "auto_available": sorted(k for k, v in metrics.items() if v.get("auto") and v.get("status") in ("yes", "partial"))}


def _doc(brand_id: str, facts: dict, metrics: dict, *, stock_reliable: bool, tables: dict[str, int],
         generated_at: datetime | None, targets_file: str | None, targets_parse_error: str | None) -> dict:
    usable = {
        **{t: n > 0 for t, n in tables.items()},
        "inventory_snapshot": stock_reliable and tables.get("inventory_snapshot", 0) > 0,
        "agg_inventory_day": stock_reliable and tables.get("inventory_snapshot", 0) > 0,
        "native_session_funnel_hourly": facts["has_sessions"],
        "native_session_funnel_daily": facts["has_sessions"],
        # never written: no raw-column reads; the session metrics come from the funnel table
        "fact_web_event": False,
        "fact_web_event_item": False,
        "fact_customer_visit": facts["has_customer_ids"],
        "dim_customer": facts["has_customer_ids"],
    }
    when = (generated_at or datetime.now(timezone.utc)).replace(microsecond=0)
    return {
        "version": 1,
        "brand_id": brand_id,
        "generated_at": when.isoformat().replace("+00:00", "Z"),
        "flags": {
            "stock_reliable": stock_reliable,
            "has_physical_stores": False,
            "has_sessions": facts["has_sessions"],
            "has_customer_ids": facts["has_customer_ids"],
            "has_forecast": facts["has_forecast"],
            "has_targets": facts["has_targets"],
        },
        "cost_coverage": facts["cost_coverage"],
        "history_days": facts["history_days"],
        "data_window": {"from": facts["first_day"], "to": facts["last_day"]},
        # coverage of has_sessions: the day table's whole history when exported, else the hourly
        # table (~35 days); hour-of-day questions and channel / landing-page splits start later
        "sessions_from": facts["sessions_from"],
        "sessions_hourly_from": facts["sessions_hourly_from"],
        "sessions_segments_from": facts["sessions_segments_from"],
        "sessions_to": facts["sessions_to"],
        "sessions_days": facts["sessions_days"],
        # completed-checkout sessions ÷ orders over the session-flag days: below
        # CHECKOUT_TRACKED_MIN the checkout completes off Shopify (GoKwik), so session purchases are unseen
        "checkout_tracked_share": facts.get("checkout_tracked_share"),
        # the owner's targets upload (owner_profile.json files.targets_file); on a parse error the
        # file is kept as context only and `targets` stays empty
        "targets_file": targets_file,
        "targets_parse_error": targets_parse_error,
        "tables": dict(sorted(usable.items())),
        "metrics": metrics,
        "review": review(metrics),
    }
