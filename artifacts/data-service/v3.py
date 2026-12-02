"""
Munim Data Service — v3 dataset endpoints (Sales Board).

Serves the data/v3 star schema: trading-day/hour aggregates that carry actuals,
demand forecast and weekday baseline TOGETHER, plus the forecast rollups,
monthly targets and the store dimension. These back the Sales Board revamp
(Network Pulse → Sales), whose mockup was built on exactly this dataset.

ONE UNIVERSE (8-Sep-2026): data/v3 is the only data the service serves. The
legacy flat-CSV universe (data/*.csv, reader.DataCache, the original /data/*
endpoints and the semantic manifest that described them) was retired
completely — its actuals never reconciled with v3 (median divergence
~250-290%, verified 2026-08-18), which is why the old rule was "a board must
take EVERY number from one universe or the other, never both". That rule is
now enforced by construction: every board, pulse, Ask metric and prompt
snapshot resolves through this module's _V3Cache / get_table (files in
data/v3 plus the _DERIVED tables below). If a table name isn't v3, the metric
executor 400s — there is no fallback universe to fall into.

Legacy table NAMES that live on as v3 derived tables (so stored specs, board
tile declarations and the eval bank kept resolving): sku_weekly_sales,
drop_sellthrough, sales_category_day (the old order_lines grain),
agg_customer_week (the old customer_cohorts), campaign_send (per-recipient
campaigns). Each is built from v3 files by one rule, documented at its
builder.

Forecast semantics: horizon="backtest" rows are out-of-sample rolling-origin
CV predictions (an honest history of "what the model would have said");
horizon="forward" is the 28-day forecast past the last day of data. Store and
network rows are bottom-up sums of the SKU-level model, coherent by
construction. See scripts/forecast_model.py.
"""

import functools
import math
import os
import threading
from datetime import datetime, date as Date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException, Query

import brand as _brand
import sql_reduce
from display_names import catalogue_labels
from virtual_dims.customer import (
    CUSTOMER_TYPE_FRESH, CUSTOMER_TYPE_REPEAT, LAPSE_DAYS, lapse_days, visit_gaps,
)
from virtual_dims.dates import SATURDAY_WEEK_ENDING_SQL, WEEK_ENDS_ON

# The demo's universe. A brand folder (brand.py: MUNIM_BRAND_DIR, or the
# request's brand under MUNIM_BRANDS_ROOT) replaces it with <brand>/v3.
DEMO_V3_DIR = Path(os.getenv("DATA_V3_DIR", str(Path(__file__).parent.parent.parent / "data" / "v3")))


def v3_dir() -> Path:
    """The v3 folder of the CURRENT brand (multi-brand: chosen per request).

    `v3.V3_DIR` still reads as this (module __getattr__ below) for the scripts
    and tests that name it; a test that sets `v3.V3_DIR` pins it."""
    pinned = globals().get("V3_DIR")
    if pinned is not None:
        return Path(pinned)
    return _brand.v3_dir(DEMO_V3_DIR)


def __getattr__(name):
    if name == "V3_DIR":
        return v3_dir()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

_FILES = {
    "agg_trading_day": "agg_trading_day.parquet",
    "agg_trading_hour": "agg_trading_hour.parquet",
    "forecast_network_day": "forecast_network_day.parquet",
    "forecast_store_day": "forecast_store_day.parquet",
    "targets": "targets.parquet",
    "dim_store": "dim_store.parquet",
    "sales_sku_day": "sales_sku_day.parquet",
    "dim_sku": "dim_sku.parquet",
    # The identified-customer visit-day fact. `fact_customer_visit` is the
    # name (8-Sep: promoted from the private `_customer_visits.parquet` to a
    # first-class fact); `customer_visits` stays as an alias so stored metric
    # specs, the eval bank and virtual-dimension bindings keep resolving.
    "fact_customer_visit": "fact_customer_visit.parquet",
    "customer_visits": "fact_customer_visit.parquet",
    "inventory_snapshot": "inventory_snapshot.parquet",
    "dim_vendor": "dim_vendor.parquet",
    "inventory_targets": "inventory_targets.parquet",
    "stock_movement": "stock_movement.parquet",
    # Campaigns (8-Sep: the legacy campaigns.csv universe retired onto these)
    "dim_campaign": "dim_campaign.parquet",
    "agg_campaign": "agg_campaign.parquet",
    "comms_send": "comms_send.parquet",
}

_TTL_SECONDS = float(os.getenv("CACHE_TTL_HOURS", "24")) * 3600


def _inr_short(value: float) -> str:
    """₹ in lakh/crore — mirrors pilotstore's BoardChrome.tsx inr() thresholds
    exactly, so server-rendered copy (this module) and client-rendered copy
    (every TS action provider) never disagree on how a rupee amount reads."""
    abs_value = abs(value)
    if abs_value >= 1_00_00_000:
        return f"₹{value / 1_00_00_000:,.2f}Cr"
    if abs_value >= 1_00_000:
        return f"₹{value / 1_00_000:,.1f}L"
    if abs_value >= 1_000:
        return f"₹{value / 1_000:,.1f}k"
    return f"₹{value:,.0f}"


def _v3_path(table: str) -> "Path | None":
    """Resolve a v3 table name to its file — declared in _FILES, or discovered by
    convention (`<table>.parquet`) in V3_DIR. Making every file in data/v3
    addressable by name is what lets the shared v4 metric executor read the
    whole universe, not just the tables the board endpoints happen to name.

    Parquet is the ONLY served format since 8-Sep-2026. The `.csv` half of this
    convention went with the thirteen files `scripts/csv_to_parquet.py`
    converted: after that there was no reader left to name — not `_V3Cache`,
    not `engine.relation()`, not `semantic_sql.source()`, not
    `manifest.data_files` — and leaving it would have meant a stray CSV in the
    directory could silently shadow nothing and resolve as a table again."""
    if table in _FILES:
        return v3_dir() / _FILES[table]
    p = v3_dir() / f"{table}.parquet"
    return p if p.exists() else None


def _v3_partitions(table: str) -> "list[Path]":
    """The Parquet parts of a PARTITIONED v3 table — `data/v3/<table>/*.parquet`,
    sorted — or [] when the table is not a directory. The first partitioned
    table is `sales_line` (9-Sep-2026): 4.8M bill lines, 66MB, published as
    one file per month because one file would pass GitHub's 100MB limit and
    because this is the layout Phase 1 moves every fact to (architecture doc
    §5.3, one folder per table). A partitioned table has no single `path`:
    `table_files` is the seam, `_v3_path` stays None for it, and `_V3Cache`
    refuses it the way it refuses any fact — it is read in SQL or not at all.

    A directory whose name starts with `_` or `.` is not a table
    (`_intermediate/` is the generators' hand-off scratch)."""
    if not table or table[0] in "_." or "/" in table or "\\" in table:
        return []
    d = v3_dir() / table
    if not d.is_dir():
        return []
    return sorted(p for p in d.glob("*.parquet") if p.is_file())


# A table this size or larger must not be decoded into pandas at runtime.
#
# _V3Cache's whole reason to exist was "decode the table once, hold it for the
# process lifetime, reduce it per request" — which is exactly the compute model
# Phase 0 removed. What it still legitimately serves is the SMALL end of the
# universe: the CSV dimensions (dim_sku 126 rows, dim_store 13, targets 216),
# the small aggregates (agg_trading_day, footfall, agg_stockout_day) and the
# four derived frames under 52K rows. Every fact — fact_web_event 3.3M,
# customer_visits 1.0M, inventory_snapshot 748K, fact_order_line 621K,
# sales_sku_day 546K, fact_site_probe_minute 518K — is read through
# `engine.relation()` and reduced in SQL.
#
# The guard is a ROW COUNT, not a list of names, so a table that grows past
# the line is caught the day it does rather than the day someone notices the
# RSS. It refuses at LOAD time with a message naming the alternative; the
# alternative always exists, because every table has a relation.
# `tests/test_no_fact_table_in_pandas.py` asserts the same number from the
# outside, by walking the board catalog.
PANDAS_ROW_LIMIT = 100_000


class TableTooLargeForPandas(RuntimeError):
    """A v3 table above PANDAS_ROW_LIMIT was asked for as a pandas frame."""


# Parquet date columns round-trip as python datetime.date, not str — every
# date-typed column here must be castable against ISO string bounds
# (df.date >= "2026-08-01" etc.), so every one of them is normalised to str at
# load time, once. sent_date (comms_send is a category of date objects,
# dim_campaign/agg_campaign plain strings) gets the same treatment so a
# campaign dateRange compares like any other.
_DATE_STR_COLUMNS = ("date", "snapshot_date", "sent_date")


def normalise_dates(df: pd.DataFrame) -> pd.DataFrame:
    """Slice the date-typed columns to ISO strings, in place, and return df.

    Named rather than inlined in `_V3Cache.get` because it is the CONTRACT,
    not an implementation detail: what a caller of `v3.get_table` (and, through
    `engine.registered_view`, what DuckDB) sees is the loaded frame AFTER this.
    `scripts/csv_to_parquet.py` calls it to prove that the 8-Sep-2026 CSV ->
    Parquet conversion reproduced each frame byte for byte, and it stays a
    no-op on the converted files: these columns are already sliced strings in
    them, and `str.slice(0, 10)` of a 10-character string is itself.
    """
    for col in _DATE_STR_COLUMNS:
        if col in df.columns:
            df[col] = df[col].astype(str).str.slice(0, 10)
    return df


class _V3Cache:
    """Day-rollover, then TTL, then file-signature staleness — parquet-aware.

    Small tables only: see PANDAS_ROW_LIMIT above.
    """

    def __init__(self):
        self._frames: dict[str, pd.DataFrame] = {}
        self._loaded_at: dict[str, datetime] = {}
        self._file_signatures: dict[str, tuple[int, int]] = {}
        self._lock = threading.Lock()
        self._current_date: Date | None = None

    def get(self, table: str) -> pd.DataFrame:
        path = _v3_path(table)
        if path is None:
            if _v3_partitions(table):
                raise TableTooLargeForPandas(
                    f"v3 table {table!r} is partitioned (data/v3/{table}/) — read it in SQL "
                    f"(sql_reduce.frame, or engine.relation({table!r})) instead of "
                    f"v3.get_table({table!r})"
                )
            raise HTTPException(status_code=404, detail=f"Unknown v3 table {table!r}")
        with self._lock:
            today = Date.today()
            if self._current_date != today:
                self._frames.clear()
                self._loaded_at.clear()
                self._file_signatures.clear()
                self._current_date = today
            now = datetime.now()
            stale = (
                table not in self._frames
                or self._file_signatures.get(table) != self._signature(path)
                or (now - self._loaded_at[table]).total_seconds() > _TTL_SECONDS
            )
            if stale:
                if not path.exists():
                    raise HTTPException(status_code=503, detail=f"v3 data file missing: {path.name}")
                # One format, one reader (8-Sep-2026): the thirteen CSV
                # dimensions were converted in place by
                # `scripts/csv_to_parquet.py`, so there is no `pd.read_csv`
                # branch here any more and no CSV parsing or line-ending
                # behaviour left to differ between a Windows checkout and the
                # image. `docs/features/v3-table-dtypes.md`.
                df = pd.read_parquet(path)
                # return the decode's freed pages to the OS — pyarrow's pool
                # otherwise keeps them resident (see metrics/web_flow.py's
                # _release_arrow_pool for the measurement)
                try:
                    import pyarrow as _pa
                    _pa.default_memory_pool().release_unused()
                except Exception:
                    pass
                normalise_dates(df)
                if len(df) >= PANDAS_ROW_LIMIT:
                    raise TableTooLargeForPandas(
                        f"v3 table {table!r} has {len(df):,} rows, at or over the "
                        f"{PANDAS_ROW_LIMIT:,}-row limit for a pandas frame — read it in SQL "
                        f"(sql_reduce.frame, or engine.relation({table!r})) instead of "
                        f"v3.get_table({table!r})"
                    )
                self._frames[table] = df
                self._loaded_at[table] = now
                self._file_signatures[table] = self._signature(path)
            # No defensive .copy() here (T4) — a full inventory-board load
            # fires ~10 concurrent requests, and copying a multi-thousand-row
            # frame per call added up. Every call site that assigns a column
            # onto the returned frame in place MUST .copy() first; call sites
            # that only filter/groupby/merge are already safe since those
            # pandas operations return new frames.
            return self._frames[table]

    @staticmethod
    def _signature(path: "Path") -> tuple[int, int] | None:
        try:
            stat = path.stat()
            return stat.st_size, stat.st_mtime_ns
        except FileNotFoundError:
            return None


# One frame cache per brand (multi-brand): a table name never resolves to another brand's frame.
_cache = _brand.scoped(_V3Cache)


# ── Derived tables ────────────────────────────────────────────────────────────
# Not every v3 table is a file: a derived table is BUILT from v3 files, and the
# executor's v4-first resolution then re-points a legacy table NAME onto the v3
# universe without touching any stored metric spec — the Phase-2 move the
# executor's own docstring promises.
#
# sku_weekly_sales: the legacy CSV carries a PRE-v3 SKU catalogue — its
# sku_ids and names exist nowhere in dim_sku, so answers built from it can
# never join the catalogue (images, prices) and disagree with every board
# tile, which all read the v3 star. Deriving the same shape (Saturday
# week_ending × sku, units_sold) from sales_sku_day × dim_sku makes every
# existing plan serve the one true catalogue.


# Saturday week-ending, in SQL — the ONE definition now lives in
# virtual_dims/dates.py, because the `week` virtual dimension compiles the same
# rule over every dated table and the two must not be able to disagree about
# which Saturday a Wednesday belongs to. Aliased here so the builders below
# read unchanged.
_SATURDAY_WEEK_ENDING_SQL = SATURDAY_WEEK_ENDING_SQL


def _build_sku_weekly_sales() -> pd.DataFrame:
    out = sql_reduce.frame("derived sku_weekly_sales", "sales_sku_day", lambda ssd: (f"""
        SELECT {_SATURDAY_WEEK_ENDING_SQL.format(col='date')} AS week_ending, sku_id,
               CAST(sum(units) AS BIGINT) AS units_sold
        FROM read_parquet({ssd}) GROUP BY 1, 2 ORDER BY 1, 2
    """, []))
    sku = _cache.get("dim_sku")
    sku = sku[sku["is_current"].astype(bool)][["sku_id", "sku_name", "category"]].drop_duplicates("sku_id")
    out = out.merge(sku, on="sku_id", how="left")
    return out[["week_ending", "sku_id", "sku_name", "category", "units_sold"]]


# campaign_send: the per-recipient campaign fact. comms_send carries who was
# messaged (arm = treated | holdout, delivered/opened/clicked); joining each
# recipient to their identified-customer visits in the CONVERSION WINDOW after
# sent_date gives the converted flag and 30-day revenue per recipient. Every
# campaign rate (purchase rate per arm, avg basket per arm, delivery/open
# rate, revenue per 1000 sent) is a plain ratio over this table, so it can be
# re-cut by campaign, channel, offer type or date with no per-metric code.
#
# The holdout-differenced headline numbers (lift pp, incremental revenue,
# iROI) are the SAME rule applied offline by scripts/gen_aggregates.py into
# agg_campaign.parquet — that file is what the incremental_revenue / roi /
# incremental_lift_pp specs read. tests/test_campaigns_v3.py asserts the two
# agree for every campaign, so a change to the rule on one side that isn't
# mirrored on the other fails a test instead of shipping two truths.
CAMPAIGN_CONVERSION_WINDOW_DAYS = 30


def _campaign_send_sql() -> str:
    """campaign_send as ONE statement, and the reason it is not a frame.

    It is the only derived table that is not small: 319,596 rows, 38.7 MB of
    pandas — one row per recipient, not per campaign. Every other derived
    table (78 to 51,840 rows) is handed to DuckDB as a registered frame,
    which is honest because the frame is what pandas built. This one is above
    `engine.PANDAS_ROW_LIMIT`, so building it in pandas to hand it to SQL
    would be the whole-table decode this work exists to remove — 38.7 MB
    resident for the process lifetime so that a COUNT can run.

    So it is a VIEW: nothing is materialised, and a `SUM(converted) WHERE
    arm = 'treated'` is a scan of two Parquet files with the predicate pushed
    into it.

    The pandas body this replaces looped over campaigns, and inside each
    loop summed the identified-customer visits landing in that campaign's
    30-day window and mapped them onto the recipients by customer_id. The
    three things that were easy to get wrong there and are stated once here:

      * `converted` is "did this recipient visit at all in the window", not
        "did they spend more than zero" — `groupby.sum()` of an all-null
        group is 0.0, and the pandas code tested `.notna()`, not `> 0`.
      * a recipient with no visit gets revenue 0.0, not NULL.
      * the window is anchored on the campaign's own send date. The pandas
        code took `.first()` of each campaign's sent_date; comms_send carries
        exactly one send date per campaign, which `tests/test_campaigns_v3.py`
        now asserts rather than assumes, so `min()` is the same value.
    """
    import engine

    cs = engine.relation("comms_send")
    cv = engine.relation("customer_visits")
    dim = engine.relation("dim_campaign")
    return f"""
    WITH cs AS (
      SELECT CAST(campaign_id AS VARCHAR) AS campaign_id,
             CAST(customer_id AS VARCHAR) AS customer_id,
             CAST(arm AS VARCHAR) AS arm,
             CAST(channel AS VARCHAR) AS channel,
             substr(CAST(sent_date AS VARCHAR), 1, 10) AS sent_date,
             CAST(delivered AS TINYINT) AS delivered,
             CAST(opened AS TINYINT) AS opened,
             CAST(clicked AS TINYINT) AS clicked
      FROM {cs}
    ),
    first_sent AS (SELECT campaign_id, min(sent_date) AS sd FROM cs GROUP BY 1),
    spent AS (
      SELECT f.campaign_id AS campaign_id,
             CAST(v.customer_id AS VARCHAR) AS customer_id,
             count(*) AS visits,
             coalesce(sum(v.sales), 0.0) AS rev
      FROM first_sent f
      JOIN {cv} v
        ON CAST(substr(CAST(v.date AS VARCHAR), 1, 10) AS DATE)
             BETWEEN CAST(f.sd AS DATE)
                 AND CAST(f.sd AS DATE) + {CAMPAIGN_CONVERSION_WINDOW_DAYS}
      GROUP BY 1, 2
    )
    SELECT cs.campaign_id, cs.customer_id, cs.arm, cs.channel, cs.sent_date,
           cs.delivered, cs.opened, cs.clicked,
           CAST(CASE WHEN s.visits IS NULL THEN 0 ELSE 1 END AS TINYINT) AS converted,
           CAST(coalesce(s.rev, 0.0) AS DOUBLE) AS revenue_30d_inr,
           d.campaign_name, d.offer_type
    FROM cs
    LEFT JOIN spent s
           ON s.campaign_id = cs.campaign_id AND s.customer_id = cs.customer_id
    LEFT JOIN {dim} d ON CAST(d.campaign_id AS VARCHAR) = cs.campaign_id
    """


def _agg_meta_ad_day_sql() -> str:
    """agg_meta_ad_day: one row per ad per day — Meta's own record (spend,
    impressions, link clicks, Meta's purchase count) beside the REAL orders it
    brought, joined through bridge_order_meta_ad (utm_content = ad_id) to
    fact_order_line. Attributed sales are never stored anywhere else, so
    return on ad spend on joined orders and Meta's own count cannot disagree
    with the order ledger (scripts/gen_meta_ads.py, reconciliation note).

      * attributed_* is the order's whole net sales / gross margin, credited to
        the ad on the purchase day (last click with a utm_content, the only
        attribution the Pixel can see).
      * A day an ad spent but sold nothing reads 0 attributed, not NULL.
    """
    import engine

    f = engine.relation("fact_meta_ad_day")
    b = engine.relation("bridge_order_meta_ad")
    o = engine.relation("fact_order_line")
    d = engine.relation("dim_meta_ad")
    return f"""
    WITH ord AS (
      SELECT CAST(order_id AS VARCHAR) AS order_id,
             sum(net_sales_inr) AS ns,
             sum(net_sales_inr - cogs_inr) AS gm
      FROM {o} GROUP BY 1
    ),
    att AS (
      SELECT CAST(b.ad_id AS VARCHAR) AS ad_id, CAST(b.attributed_date AS DATE) AS date,
             count(*) AS orders, sum(ord.ns) AS ns, sum(ord.gm) AS gm
      FROM {b} b JOIN ord ON ord.order_id = CAST(b.order_id AS VARCHAR)
      GROUP BY 1, 2
    )
    SELECT CAST(f.date AS DATE) AS date,
           d.campaign_id, d.campaign_name, d.campaign_type,
           d.adset_id, d.adset_name, CAST(f.ad_id AS VARCHAR) AS ad_id, d.ad_name,
           d.promoted_category,
           CAST(f.spend_inr AS DOUBLE) AS spend_inr,
           f.impressions, f.link_clicks, f.meta_purchases,
           CAST(f.meta_purchase_value_inr AS DOUBLE) AS meta_purchase_value_inr,
           CAST(coalesce(att.orders, 0) AS BIGINT) AS attributed_orders,
           CAST(coalesce(att.ns, 0.0) AS DOUBLE) AS attributed_net_sales_inr,
           CAST(coalesce(att.gm, 0.0) AS DOUBLE) AS attributed_gross_margin_inr
    FROM {f} f
    JOIN {d} d ON d.ad_id = f.ad_id
    LEFT JOIN att ON att.ad_id = CAST(f.ad_id AS VARCHAR) AND att.date = CAST(f.date AS DATE)
    """


# Derived tables defined as SQL rather than built as a frame: {name: (sql
# builder, source tables)}. `engine.relation` turns one of these into a
# DuckDB VIEW, so nothing is materialised until a query reduces it.
def _order_facts_sql() -> str:
    """order_facts — one row per order with the customer's order sequence,
    discount code and UTM (semantic/order_facts.sql, derived_facts.py)."""
    import derived_facts  # noqa: PLC0415 — derived_facts -> semantic_sql -> v3

    return derived_facts.statement("order_facts")


SQL_VIEWS: "dict[str, tuple]" = {
    "campaign_send": (_campaign_send_sql, ("comms_send", "customer_visits", "dim_campaign")),
    "order_facts": (_order_facts_sql, ("sales_line", "fact_order_line", "fact_order")),
    "agg_meta_ad_day": (_agg_meta_ad_day_sql, ("fact_meta_ad_day", "bridge_order_meta_ad", "fact_order_line", "dim_meta_ad")),
}


# agg_customer_week: the weekly customer-base cohorts (legacy customer_cohorts
# table, 8-Sep moved onto v3). One row per Saturday week_ending, network
# grain, every count derived from the identified-customer visit fact with the
# customer-domain rules in virtual_dims/customer.py — the SAME fresh/repeat
# rule the customer_type virtual dimension uses, plus its LAPSE_DAYS lapse
# rule — so "new customers this week" here and a fresh-vs-repeat split on
# v4_customer_day can never disagree about who is new.
#   active_loyalty_base — distinct customers with a purchase in the trailing
#                         LAPSE_DAYS ending on week_ending
#   new_customers       — customers whose first-ever visit fell in the week
#   repeat_customers    — distinct customers with a repeat visit in the week
#   lapsed_customers    — customers who lapsed in the week (last purchase
#                         turned LAPSE_DAYS old with nothing since)
#   reactivated_customers — customers who bought in the week after a gap
#                         longer than LAPSE_DAYS
#   *_cohort            — the active base split by dim_customer's stored
#                         occasion_breadth_segment (diwali_only, rakhi_only,
#                         multi_occasion)
# The fact starts 2025-02-15, so the first LAPSE_DAYS of weeks are left-
# censored: every customer's first observed visit reads as new. State that
# when quoting early-2025 weeks.


def _saturday_week_ending(days: pd.Series) -> pd.Series:
    """The pandas spelling of virtual_dims.dates — same rule, vectorised."""
    return days + pd.to_timedelta((WEEK_ENDS_ON - days.dt.weekday) % 7, unit="D")


def _build_agg_customer_week() -> pd.DataFrame:
    # Two columns of the visits fact, read through SQL — NOT
    # `_cache.get("customer_visits")`, which parked all 25 columns of
    # 1,024,736 rows in `_V3Cache` for the process lifetime so that this
    # builder could produce 78 rows. `PANDAS_ROW_LIMIT` refuses that now.
    #
    # The gap/lapse rules themselves stay in numpy (virtual_dims/customer.py):
    # they are a per-customer ordered scan with a shift, and the 78 weekly
    # windows are searchsorted slices over the sorted day array — the version
    # this replaced measured 6 s as masked datetime comparisons and well under
    # 1 s coded, and neither number is what the SQL was avoiding. What the SQL
    # avoids is the RESIDENCY: this frame is transient and freed when the 78
    # rows are memoised, where the cached fact never was.
    #
    # Every row, not DISTINCT: `visit_gaps` is per VISIT, and two visits by
    # one customer on one day is a repeat row with gap 0. Deduplicating here
    # would quietly change `repeat_customers`.
    cv = sql_reduce.frame("derived agg_customer_week visits", "customer_visits", lambda v: (
        f"SELECT CAST(customer_id AS VARCHAR) AS customer_id, "
        f"substr(CAST(date AS VARCHAR), 1, 10) AS date FROM read_parquet({v})", []))
    dc = _cache.get("dim_customer")
    gaps = visit_gaps(cv, "date")
    last_day = gaps["day"].max()
    lapses = lapse_days(gaps, last_day)
    gaps["week_ending"] = _saturday_week_ending(gaps["day"])
    lapses["week_ending"] = _saturday_week_ending(lapses["day"])
    weeks = pd.date_range(gaps["week_ending"].min(), _saturday_week_ending(pd.Series([last_day])).iloc[0], freq="7D")

    segment = pd.Series(dc["occasion_breadth_segment"].astype(str).to_numpy(), index=dc["customer_id"].astype(str))
    new = gaps[gaps["customer_type"] == CUSTOMER_TYPE_FRESH].groupby("week_ending")["customer_id"].nunique()
    repeat = gaps[gaps["customer_type"] == CUSTOMER_TYPE_REPEAT].groupby("week_ending")["customer_id"].nunique()
    reactivated = gaps[gaps["reactivated"]].groupby("week_ending")["customer_id"].nunique()
    lapsed = lapses.groupby("week_ending")["customer_id"].nunique()

    # The trailing-window scans: visits sorted by day once, each week's window
    # is a searchsorted slice, and "distinct customers in the slice" is a
    # bincount over integer customer codes (78 weeks × 1M rows ran 6 s as
    # masked datetime comparisons + np.unique, well under 1 s this way).
    codes, labels = pd.factorize(gaps["customer_id"])
    order = np.argsort(gaps["day"].to_numpy(), kind="stable")
    day_i = gaps["day"].to_numpy()[order].astype("datetime64[D]").astype("int64")
    code_s = codes[order]
    seg_codes, seg_labels = pd.factorize(segment.reindex(pd.Index(labels).astype(str)).fillna(""))
    seg_index = {str(s): i for i, s in enumerate(seg_labels)}
    rows = []
    for we in weeks:
        end_i = int(np.datetime64(we, "D").astype("int64"))
        lo = np.searchsorted(day_i, end_i - LAPSE_DAYS, side="right")  # day > end - LAPSE_DAYS
        hi = np.searchsorted(day_i, end_i, side="right")  # day <= end
        present = np.bincount(code_s[lo:hi], minlength=len(labels)) > 0
        cohorts = np.bincount(seg_codes[present], minlength=len(seg_labels))
        rows.append({
            "week_ending": we.strftime("%Y-%m-%d"),
            "active_loyalty_base": int(present.sum()),
            "repeat_customers": int(repeat.get(we, 0)),
            "new_customers": int(new.get(we, 0)),
            "lapsed_customers": int(lapsed.get(we, 0)),
            "reactivated_customers": int(reactivated.get(we, 0)),
            "diwali_only_cohort": int(cohorts[seg_index["diwali_only"]]) if "diwali_only" in seg_index else 0,
            "rakhi_only_cohort": int(cohorts[seg_index["rakhi_only"]]) if "rakhi_only" in seg_index else 0,
            "multi_occasion_cohort": int(cohorts[seg_index["multi_occasion"]]) if "multi_occasion" in seg_index else 0,
        })
    return pd.DataFrame(rows)


# sales_category_day: sales_sku_day rolled up to date × store × category
# through dim_sku (current rows) — the category grain the legacy
# order_lines.csv used to serve (8-Sep), and the same SKU fact the Sales
# board's category card reads. Its total IS agg_trading_day's, day for day and
# store for store — since 8-Sep the aggregate is derived from this same fact
# (derived_sales.py), and tests/test_derived_sales.py asserts the equality. The
# ~78%-of-net-sales gap noted here before was the stale aggregate, not a grain
# difference.


def _build_sales_category_day() -> pd.DataFrame:
    sku = _cache.get("dim_sku")
    cat = sku[sku["is_current"].astype(bool)][["sku_id", "category"]].drop_duplicates("sku_id")
    values, params = _sku_category_cte(cat)
    out = sql_reduce.frame("derived sales_category_day", "sales_sku_day", lambda ssd: (f"""
        WITH c(sku_id, category) AS ({values})
        SELECT substr(CAST(s.date AS VARCHAR), 1, 10) AS date, s.store_id,
               coalesce(c.category, ?) AS category,
               -- Rupees to the paisa (batch-1 a08, 5-Oct-2026): Ask's category
               -- breakdown sums these rows over 30 days, and rounding each
               -- (day, store, category) row to the rupee first put 24 of 31
               -- PilotStore categories ₹1-3 off the per-line truth (Bottle
               -- 85,922 for 85,924.34) while the total was right.
               round(sum(s.net_sales_inr), 2) AS net_sales_inr,
               round(sum(s.gross_sales_inr), 2) AS gross_sales_inr,
               round(sum(s.discount_inr), 2) AS discount_inr,
               round(sum(s.cogs_inr), 2) AS cogs_inr,
               CAST(sum(s.units) AS BIGINT) AS units
        FROM read_parquet({ssd}) s LEFT JOIN c ON c.sku_id = s.sku_id
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    """, [*params, UNCATEGORISED]))
    out["store_id"] = out["store_id"].astype(str)
    st = _cache.get("dim_store")
    st = st[st["is_current"].astype(bool)][["store_id", "store_name"]].drop_duplicates("store_id")
    st["store_id"] = st["store_id"].astype(str)
    return out.merge(st, on="store_id", how="left")


# drop_sellthrough: each drop's LATEST position in drop_daily (drop × store ×
# SKU) with names and status attached — the shape the legacy
# drop_sellthrough.csv had (8-Sep), so the Product board tile, the dictionary
# seed and R4/R6 keep resolving the same name.


def _build_drop_sellthrough() -> pd.DataFrame:
    pos = sql_reduce.frame("derived drop_sellthrough", "drop_daily", lambda dd: (f"""
        SELECT drop_id, store_id, sku_id,
               substr(CAST(as_of_date AS VARCHAR), 1, 10) AS as_of_date,
               units_received, units_sold_cum AS units_sold, sellthrough_pct, cash_at_risk_inr
        FROM read_parquet({dd})
        QUALIFY as_of_date = max(as_of_date) OVER (PARTITION BY drop_id)
        ORDER BY drop_id, store_id, sku_id
    """, []))
    head = _cache.get("agg_drop_status")[["drop_id", "drop_name", "status"]].copy()
    head["drop_id"] = head["drop_id"].astype(str)
    sku = _cache.get("dim_sku")
    sku = sku[sku["is_current"].astype(bool)][["sku_id", "sku_name", "category"]].drop_duplicates("sku_id")
    st = _cache.get("dim_store")
    st = st[st["is_current"].astype(bool)][["store_id", "store_name"]].drop_duplicates("store_id")
    st["store_id"] = st["store_id"].astype(str)
    out = pos.merge(head, on="drop_id", how="left").merge(sku, on="sku_id", how="left").merge(st, on="store_id", how="left")
    return out[[
        "drop_id", "drop_name", "status", "as_of_date", "store_id", "store_name", "sku_id", "sku_name", "category",
        "units_received", "units_sold", "sellthrough_pct", "cash_at_risk_inr",
    ]]


_DERIVED: "dict[str, tuple]" = {
    "sku_weekly_sales": (_build_sku_weekly_sales, ("sales_sku_day", "dim_sku")),
    "agg_customer_week": (_build_agg_customer_week, ("customer_visits", "dim_customer")),
    "sales_category_day": (_build_sales_category_day, ("sales_sku_day", "dim_sku", "dim_store")),
    "drop_sellthrough": (_build_drop_sellthrough, ("drop_daily", "agg_drop_status", "dim_sku", "dim_store")),
}

# The four Sales aggregates (agg_trading_day/hour/period, agg_store_league_day)
# are DEFINED by SQL in derived_sales.py — see docs/features/derived-sales-tables.md.
# Registering them here is a fallback, not the serving path: get_table() below
# prefers the published Parquet whenever the file exists, so a normal runtime
# reads data/v3 exactly as it did before, and only a runtime that has the code
# without the file falls through to the definition. Imported last so the module
# can import v3 (for table_path) without a cycle at class-definition time.
import derived_inventory  # noqa: E402  — deliberate late import, see above
import derived_sales  # noqa: E402  — deliberate late import, see above

derived_sales.register(_DERIVED)
derived_inventory.register(_DERIVED)  # agg_inventory_day, 9-Sep-2026

# Rebuilds only when a source frame was reloaded (day rollover / TTL / file
# change in _V3Cache) — keyed by the identity of the cached source frames.
_derived_memo: "dict[str, tuple[tuple[int, ...], pd.DataFrame]]" = _brand.scoped(dict)  # per brand


def _source_key(table: str):
    """A derived table's memo key for one source: the source FILE's (size,
    mtime_ns) when it has one, else the identity of the loaded frame.

    The file signature is a stat; `id(_cache.get(t))` is a full decode of a
    table the builder may never want in pandas at all — derived_sales.py's
    statements read `fact_order_line` (621K rows) in SQL, and keying on the
    frame would drag it into memory purely to take its id."""
    sig = table_signature(table)
    if sig is not None:
        return sig
    if not has_table(table):
        return None  # an optional source this universe does not have (fact_order in legacy)
    return id(_cache.get(table))


def _derived_get(table: str) -> pd.DataFrame:
    fn, sources = _DERIVED[table]
    key = tuple(_source_key(t) for t in sources)
    hit = _derived_memo.get(table)
    if hit is not None and hit[0] == key:
        return hit[1]
    frame = fn()
    _derived_memo[table] = (key, frame)
    return frame


def has_table(table: str) -> bool:
    """True if `table` resolves to the v3 (=v4) universe — a file in data/v3,
    or a table derived from them. The shared metric executor uses this to
    decide v4-first vs legacy-fallback resolution."""
    # An `upload_` name is a session table (uploads.py), never the universe —
    # even if a file of that name were ever dropped into data/v3. Its
    # allowlist is the uploads registry, checked with the owner.
    if isinstance(table, str) and table.startswith("upload_"):
        return False
    return (table in _DERIVED or table in SQL_VIEWS or _v3_path(table) is not None
            or bool(_v3_partitions(table)))


def _published(table: str) -> "Path | None":
    """The table's file, if it is actually on disk."""
    path = _v3_path(table)
    return path if path is not None and path.exists() else None


def get_table(table: str) -> pd.DataFrame:
    """Load a v3 (=v4) table by name for the shared metric executor.

    A PUBLISHED file always wins over a derived definition. The five legacy-name
    derived tables have no file and never will; the four Sales aggregates
    (derived_sales.py) have one, are served from it, and fall through to their
    definition only on a runtime whose file is missing.

    A SQL_VIEWS table has no pandas form at all — asking for one is the
    whole-table decode the view exists to avoid, so it raises instead of
    quietly building 320,000 rows.
    """
    if table in SQL_VIEWS and _published(table) is None:
        raise HTTPException(
            status_code=500,
            detail=(f"v3 table {table!r} is defined as SQL, not as a frame — read it through "
                    f"engine.relation({table!r}) rather than get_table()"),
        )
    if table in _DERIVED and _published(table) is None:
        return _derived_get(table)
    return _cache.get(table)


def table_path(table: str) -> "Path | None":
    """The on-disk file for a v3 table, or None (not a real file — derived, or
    unresolvable). Lets a caller that wants to read the file DIRECTLY (e.g. a
    pyarrow column-projected/filtered read, bypassing _V3Cache's whole-table
    load) find the same path get_table() would load, without duplicating
    _FILES/_v3_path's resolution rules.

    Published-file-first, like get_table: a name that is BOTH in _DERIVED and on
    disk (the Sales aggregates) resolves to its file, so the DuckDB metric path
    keeps reading the Parquet rather than falling back to pandas."""
    return _v3_path(table)


def table_files(table: str) -> "list[Path]":
    """Every file that makes up a v3 table, for a reader that scans files
    (pyarrow dataset, DuckDB read_parquet): [table_path(table)] for a
    single-file table, the sorted partition list for a directory table
    (`_v3_partitions`, since 9-Sep-2026 — `sales_line/` was the first), and
    [] when the table isn't a file at all (derived) or nothing exists. Every
    SQL reader (engine.parquet_source, semantic_sql.source) asks THIS, so
    moving a fact to one partition per day (architecture doc §5.3, Phase 1)
    changes no caller."""
    path = table_path(table)
    if path is not None:
        return [path] if path.exists() else []
    return _v3_partitions(table)


def table_signature(table: str) -> "tuple[int, int] | None":
    """(size, mtime_ns) of a v3 table's file — the same staleness signature
    _V3Cache uses to decide whether to reload, exposed for a caller that wants
    to key ITS OWN cache off "has this file changed" WITHOUT forcing the full
    table into _V3Cache (get_table(t) would load and hold the whole frame in
    memory forever just to read its id()). None when the table isn't a real
    file (derived) or doesn't exist yet. A partitioned table's signature is
    (total bytes, newest mtime_ns) over its parts — one stat per part, no
    data read — so adding or rewriting a partition changes it."""
    path = _v3_path(table)
    if path is not None:
        return _V3Cache._signature(path)
    sigs = [s for s in (_V3Cache._signature(p) for p in _v3_partitions(table)) if s is not None]
    if not sigs:
        return None
    return sum(s[0] for s in sigs), max(s[1] for s in sigs)


def frame_signature(table: str):
    """A staleness key for ANY v3 table, file-backed or not.

    `table_signature` answers only for a real file and returns None otherwise —
    which is a trap for a cache keyed on it, since two consecutive Nones
    compare equal and the entry never expires. A derived table's freshness is
    its SOURCES' freshness, which is exactly the memo key `_derived_get`
    already builds, so return that. Used by engine.py to decide when a
    registered DuckDB view over a derived/CSV frame has to be re-registered.
    """
    if table in SQL_VIEWS and _published(table) is None:
        _, sources = SQL_VIEWS[table]
        return ("view",) + tuple(str(_source_key(t)) for t in sources)
    if table in _DERIVED and _published(table) is None:
        fn, sources = _DERIVED[table]
        return ("derived",) + tuple(str(_source_key(t)) for t in sources)
    return table_signature(table)


# ── Admission control for Pandas-heavy endpoints ────────────────────────────
#
# FastAPI runs sync `def` handlers in a threadpool (default 40 threads). A
# full board load fires ~10 concurrent requests, each doing Pandas-heavy
# work over the same shared inventory/sales frames — uncontrolled, that
# blew the Data Service RSS to ~550MB locally and got the process SIGKILLed
# in production (.agents/memory/v3-board-load-performance.md). `heavy` bounds
# how many of these run at once; a request that can't get a slot within the
# timeout backs off with 503 + Retry-After instead of piling onto an
# already-overloaded process.
V3_HEAVY_CONCURRENCY = int(os.getenv("V3_HEAVY_CONCURRENCY", "2"))
V3_HEAVY_QUEUE_TIMEOUT_S = float(os.getenv("V3_HEAVY_QUEUE_TIMEOUT_S", "20"))
_heavy_semaphore = threading.BoundedSemaphore(V3_HEAVY_CONCURRENCY)


def heavy(fn):
    """Decorator: gate a Pandas-heavy endpoint behind the heavy-work semaphore."""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        if not _heavy_semaphore.acquire(timeout=V3_HEAVY_QUEUE_TIMEOUT_S):
            raise HTTPException(
                status_code=503,
                detail="Data Service is at capacity for heavy computations — retry shortly",
                headers={"Retry-After": "5"},
            )
        try:
            return fn(*args, **kwargs)
        finally:
            _heavy_semaphore.release()

    return wrapper


router = APIRouter(prefix="/data/v3", tags=["v3"])

GRAINS = ("network", "channel", "store")
HORIZONS = ("forward", "backtest", "all")


def _records(df: pd.DataFrame, mapping: dict[str, str]) -> list[dict]:
    """Project + rename to camelCase; NaN and ±inf → None.

    inf appears in ratio columns (atv, baseline_index) on planted-outage days
    where the divisor is zero — and inf is not JSON-compliant, so one bad day
    in the history would 500 the whole response.
    """

    def clean(v):
        if v is None:
            return None
        if isinstance(v, float) and not math.isfinite(v):
            return None
        return None if pd.isna(v) else v

    out = df[list(mapping)].rename(columns=mapping)
    return [{k: clean(v) for k, v in row.items()} for row in out.to_dict(orient="records")]


_TRADING_COLS = {
    "date": "date", "store_id": "storeId", "grain_level": "grain",
    "net_sales_inr": "netSales", "gross_sales_inr": "grossSales",
    "discount_inr": "discount", "cogs_inr": "cogs",
    "units": "units", "bills": "bills",
    "forecast_net_sales_inr": "forecastNetSales",
    "atv": "atv", "upt": "upt", "gross_margin_pct": "grossMarginPct",
    "baseline_inr": "baseline", "baseline_index": "baselineIndex",
    "sales_index": "salesIndex",
    # Gross profit per store-day = net_sales_inr - cogs_inr, precomputed once
    # in agg_trading_day (semantic/agg_trading_day.sql) — same weekday-matched baseline
    # convention as baseline_inr above, applied to gross_profit_inr instead of
    # net_sales_inr. One computation, shared by the board tile, the pulse card
    # (network/profit-pulse below) and Ask Munim's semantic layer.
    "gross_profit_inr": "grossProfit", "baseline_profit_inr": "baselineProfit",
    "baseline_profit_index": "baselineProfitIndex",
}

_FORECAST_COLS = {
    "date": "date", "horizon": "horizon",
    "forecast_units": "forecastUnits",
    "forecast_net_sales_inr": "forecastNetSales",
    "lower_80_units": "lower80Units", "upper_80_units": "upper80Units",
    # the 80% band in net sales (4-Oct-2026), the forward chart's range
    "lower_80_net_sales_inr": "lower80NetSales", "upper_80_net_sales_inr": "upper80NetSales",
    # orders with their own 80% band, and the AOV forecast (network) — 4-Oct-2026,
    # present when the folder has order data
    "forecast_orders": "forecastOrders", "lower_80_orders": "lower80Orders", "upper_80_orders": "upper80Orders",
    "forecast_aov_inr": "forecastAov",
}


def _forecast_cols(df: pd.DataFrame) -> dict:
    """_FORECAST_COLS present in this frame: a folder built before 4-Oct-2026
    has no net-sales band columns."""
    return {k: v for k, v in _FORECAST_COLS.items() if k in df.columns}


@router.get("/meta")
def v3_meta():
    """Date coverage and current stores — what a board needs to label itself."""
    atd = _cache.get("agg_trading_day")
    fnd = _cache.get("forecast_network_day")
    stores = _cache.get("dim_store")
    cur = stores[stores.is_current.astype(bool)]
    fwd = fnd[fnd.horizon == "forward"]
    return {
        "latest": atd.date.max(),
        "dateRange": {"from": atd.date.min(), "to": atd.date.max()},
        "forwardWindow": {"from": fwd.date.min(), "to": fwd.date.max()},
        "stores": _records(cur, {
            "store_id": "storeId", "store_name": "storeName", "zone": "zone",
            "store_format": "storeFormat", "sqft": "sqft", "store_type": "storeType",
        }),
    }


@router.get("/trading/day")
def v3_trading_day(
    grain: str = Query("network"),
    days: int | None = Query(None, ge=1, le=550),
    store_id: str | None = Query(None),
):
    """Daily trading rows: actuals + forecast + weekday baseline in one row.

    grain=network → one row per day; channel → per channel rollup (web/STORES);
    store → per physical store. days counts back from the latest day of data.
    """
    if grain not in GRAINS:
        raise HTTPException(status_code=400, detail=f"grain must be one of {GRAINS}")
    df = _cache.get("agg_trading_day")
    df = df[df.grain_level == grain]
    if store_id:
        df = df[df.store_id == store_id]
        if df.empty:
            raise HTTPException(status_code=404, detail=f"No rows for store {store_id!r} at grain {grain!r}")
    latest = df.date.max()
    if days is not None:
        start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
        df = df[df.date >= start]
    df = df.sort_values(["date", "store_id"], ascending=[False, True])
    return {"latest": latest, "grain": grain, "rows": _records(df, _TRADING_COLS)}


@router.get("/trading/hour")
def v3_trading_hour(
    date: str | None = Query(None, description="ISO date; defaults to the latest day"),
    grain: str = Query("network"),
    store_id: str | None = Query(None),
    days: int | None = Query(None, ge=1, le=30, description="Trailing N days ending at the latest day"),
):
    """Hourly rows (10:00–20:00). One day by default; `days` returns a trailing
    window ending at the latest day so a client can draw yesterday against a
    multi-day hourly norm. Overrides `date` when both are given."""
    if grain not in GRAINS:
        raise HTTPException(status_code=400, detail=f"grain must be one of {GRAINS}")
    df = _cache.get("agg_trading_hour")
    if days is not None:
        day = df.date.max()
        start = (Date.fromisoformat(day) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
        df = df[(df.date >= start) & (df.grain_level == grain)]
    else:
        day = date or df.date.max()
        df = df[(df.date == day) & (df.grain_level == grain)]
    if store_id:
        df = df[df.store_id == store_id]
    if df.empty:
        raise HTTPException(status_code=404, detail=f"No hourly rows for {day} at grain {grain!r}")
    df = df.sort_values(["date", "store_id", "hour"])
    return {"date": day, "grain": grain, "rows": _records(df, {
        "date": "date", "hour": "hour", "store_id": "storeId",
        "net_sales_inr": "netSales", "bills": "bills", "units": "units",
    })}


@router.get("/forecast/network")
def v3_forecast_network(horizon: str = Query("forward")):
    """Network demand forecast. forward = next 30 days; backtest = honest CV history."""
    if horizon not in HORIZONS:
        raise HTTPException(status_code=400, detail=f"horizon must be one of {HORIZONS}")
    df = _cache.get("forecast_network_day")
    if horizon != "all":
        df = df[df.horizon == horizon]
    df = df.sort_values("date")
    return {"horizon": horizon, "rows": _records(df, _forecast_cols(df))}


@router.get("/forecast/accuracy")
def v3_forecast_accuracy():
    """How accurate the forecast has been: the backtest rows against what sold,
    over the last 7 and 30 days — network WAPE / MAPE / bias / band vs the
    same-weekday-last-week benchmark, and per-SKU WAPE by sales group. The
    Sales Deep Dive's Forecast accuracy tile; the registry metrics
    (forecast_wape …) call the same functions (metrics/forecast_accuracy.py)."""
    from metrics import forecast_accuracy
    from metrics.errors import MetricUnsupported

    try:
        return forecast_accuracy.tile()
    except MetricUnsupported as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.get("/forecast/monthly")
def v3_forecast_monthly():
    """The current year by month and the next 12 months — network and channel,
    expected net sales (actual to date + forecast) with an 80% range, the
    year and next-12-month totals and the monthly backtest by months ahead.
    The Sales Deep Dive's "Next 12 months" view; the registry metrics
    (forecast_month_net_sales …) read the same table (metrics/forecast_month.py)."""
    from metrics import forecast_month
    from metrics.errors import MetricUnsupported

    try:
        return forecast_month.tile()
    except MetricUnsupported as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.get("/forecast/stores")
def v3_forecast_stores(horizon: str = Query("forward"), store_id: str | None = Query(None)):
    """Per-store demand forecast — bottom-up from the SKU model, sums to network."""
    if horizon not in HORIZONS:
        raise HTTPException(status_code=400, detail=f"horizon must be one of {HORIZONS}")
    df = _cache.get("forecast_store_day")
    if horizon != "all":
        df = df[df.horizon == horizon]
    if store_id:
        df = df[df.store_id == store_id]
        if df.empty:
            raise HTTPException(status_code=404, detail=f"No forecast rows for store {store_id!r}")
    df = df.sort_values(["date", "store_id"])
    cols = _forecast_cols(df)
    cols["store_id"] = "storeId"
    return {"horizon": horizon, "rows": _records(df, cols)}


# ── Sales board: sales_sku_day, reduced ─────────────────────────────────────
# These three routes each want a different rollup of the SAME 545,772-row fact
# and each used to decode all of it. `dim_sku` is 126 rows of CSV, so the SKU
# to category map rides into the statement as a VALUES CTE rather than becoming
# a second file for DuckDB to read.
UNCATEGORISED = "(uncategorised)"


def _sku_category_cte(sku: pd.DataFrame) -> "tuple[str, list]":
    """dim_sku's 126 categories as a literal CTE the statement can join to.

    An EMPTY dimension returns an empty relation rather than None: every row
    then misses the LEFT JOIN and coalesces to UNCATEGORISED, which is exactly
    what the retired pandas body's `fillna(UNCATEGORISED)` produced. There is
    no second path to signal any more, so there is nothing for a None to mean.
    """
    rows = [(str(r.sku_id), str(r.category)) for r in sku.itertuples()
            if isinstance(getattr(r, "category", None), str)]
    if not rows:
        return ("SELECT NULL::VARCHAR, NULL::VARCHAR WHERE FALSE", [])
    return ("VALUES " + ", ".join("(?, ?)" for _ in rows),
            [x for pair in rows for x in pair])


def _category_channel_day(cat: pd.DataFrame, start: "str | None") -> pd.DataFrame:
    """One row per (day, category, channel) — /sales/categories' whole body."""
    values, params = _sku_category_cte(cat)
    where, args = [], [UNCATEGORISED]
    if start is not None:
        where.append("s.date >= CAST(? AS DATE)")
        args.append(start)
    return sql_reduce.frame("sales categories by day", "sales_sku_day", lambda ssd: (f"""
        WITH cat(sku_id, category) AS ({values})
        SELECT substr(CAST(s.date AS VARCHAR), 1, 10) AS date,
               coalesce(c.category, ?) AS category,
               CASE WHEN s.store_id = 'web' THEN 'web' ELSE 'stores' END AS channel,
               -- Rupees to the paisa, not to the rupee: the card sums these rows
               -- over windows of up to 30 days, and rounding each (day, category)
               -- row first moved small categories' averages and prices by ₹1
               -- (PilotStore Keychain: ₹254 shown for a true ₹253, 4-Oct-2026).
               round(sum(s.net_sales_inr), 2) AS net_sales_inr,
               round(sum(s.gross_sales_inr), 2) AS gross_sales_inr,
               round(sum(s.discount_inr), 2) AS discount_inr,
               round(sum(s.cogs_inr), 2) AS cogs_inr,
               CAST(sum(s.units) AS BIGINT) AS units
        FROM read_parquet({ssd}) s LEFT JOIN cat c ON c.sku_id = s.sku_id
        {'WHERE ' + ' AND '.join(where) if where else ''}
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    """, [*params, *args]))


def _channel_where(channel: str) -> "tuple[str, list]":
    """The /products/movers channel switch, as SQL. 'web' is store_id='web'
    (the v3.1 decision); 'stores' is everything else."""
    if channel == "web":
        return "store_id = 'web'", []
    if channel == "stores":
        return "store_id <> 'web'", []
    return "TRUE", []


def _movers_latest_date(channel: str) -> "str | None":
    """max(date) for the channel, or None when it has no rows at all."""
    where, _ = _channel_where(channel)
    out = sql_reduce.frame("movers latest date", "sales_sku_day", lambda ssd: (
        f"SELECT CAST(max(date) AS VARCHAR) AS d FROM read_parquet({ssd}) WHERE {where}", []))
    if not len(out) or out.iloc[0]["d"] is None:
        return None
    return str(out.iloc[0]["d"])[:10]


def _movers_sku_totals(channel: str, start: str, end: "str | None") -> pd.Series:
    """Net sales per SKU over a window, one channel — the ranking side."""
    where, _ = _channel_where(channel)
    clauses, params = [where, "date >= CAST(? AS DATE)"], [start]
    if end is not None:
        clauses.append("date <= CAST(? AS DATE)")
        params.append(end)
    out = sql_reduce.frame("movers sku totals", "sales_sku_day", lambda ssd: (f"""
        SELECT sku_id, CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr
        FROM read_parquet({ssd}) WHERE {' AND '.join(clauses)}
        GROUP BY 1 ORDER BY 1
    """, params))
    return out.set_index("sku_id").net_sales_inr


_WITHDRAWN_STATUSES = ("draft", "archived", "deleted")


def _withdrawn_skus(sku: pd.DataFrame) -> "set[str]":
    """Current SKUs whose product is off sale (Shopify draft / archived /
    deleted). Empty when dim_sku carries no product_status (legacy)."""
    if "product_status" not in sku.columns:
        return set()
    cur = sku[sku["is_current"].astype(bool)] if "is_current" in sku.columns else sku
    st = cur["product_status"].astype("string").str.strip().str.lower()
    return set(cur.loc[st.isin(_WITHDRAWN_STATUSES), "sku_id"].astype(str))


def _money(v) -> float:
    return round(float(v), 2) if v is not None and not pd.isna(v) else 0.0


def _movers_daily(channel: str, ids: "list[str]", start: str) -> pd.DataFrame:
    """Daily rows for the ranked SKUs — the lookback series the card charts."""
    where, _ = _channel_where(channel)
    id_sql, id_params = sql_reduce.in_list(list(ids))
    return sql_reduce.frame("movers daily rows", "sales_sku_day", lambda ssd: (f"""
        SELECT substr(CAST(date AS VARCHAR), 1, 10) AS date, sku_id,
               round(sum(net_sales_inr), 2) AS net_sales_inr,
               CAST(sum(units) AS BIGINT) AS units
        FROM read_parquet({ssd})
        WHERE {where} AND sku_id IN {id_sql} AND date >= CAST(? AS DATE)
        GROUP BY 1, 2 ORDER BY 1, 2
    """, [*id_params, start]))


def _top_sku_totals(start: str) -> pd.DataFrame:
    """Net sales and units per SKU from `start` to the end of the data."""
    return sql_reduce.frame("products top sku totals", "sales_sku_day", lambda ssd: (f"""
        SELECT sku_id, CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr,
               CAST(sum(units) AS BIGINT) AS units
        FROM read_parquet({ssd}) WHERE date >= CAST(? AS DATE)
        GROUP BY 1 ORDER BY 1
    """, [start]))


@router.get("/sales/categories")
@heavy
def v3_sales_categories(days: int | None = Query(None, ge=1, le=550)):
    """Daily sales per category and channel — the category card's raw rows.

    One row per (date, category, channel), channel ∈ {web, stores} (web is
    store_id='web', the v3.1 decision). The frontend aggregates windows through
    the shared row grammar and picks the channel filter — Everything sums both,
    Retail keeps stores, Website keeps web — so a category's "Last 30 days"
    means exactly what the snapshot's does.
    """
    sku = _cache.get("dim_sku")
    cat = sku[sku.is_current.astype(bool)][["sku_id", "category"]].drop_duplicates("sku_id")
    latest = _sales_latest_date()
    start = None
    if days is not None:
        start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
    g = _category_channel_day(cat, start)
    g = g.sort_values(["date", "category", "channel"], ascending=[False, True, True])
    return {"latest": latest, "rows": _records(g, {
        "date": "date", "category": "category", "channel": "channel",
        "net_sales_inr": "netSales", "gross_sales_inr": "grossSales",
        "discount_inr": "discount", "cogs_inr": "cogs", "units": "units",
    })}


@router.get("/products/top")
def v3_products_top(
    days: int = Query(7, ge=1, le=120),
    limit: int = Query(10, ge=1, le=50),
):
    """Top SKUs network-wide over the trailing window, ranked by net sales."""
    sku = _cache.get("dim_sku")
    latest = _sales_latest_date()
    start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
    g = _top_sku_totals(start)
    total = float(g.net_sales_inr.sum()) or 1.0
    g = g.sort_values("net_sales_inr", ascending=False).head(limit)
    names = sku[sku.is_current.astype(bool)][["sku_id", "sku_name", "category"]].drop_duplicates("sku_id")
    g = g.merge(names, on="sku_id", how="left")
    g["share_pct"] = g.net_sales_inr / total * 100
    return {"latest": latest, "windowDays": days, "from": start, "to": latest, "rows": _records(g, {
        "sku_id": "skuId", "sku_name": "name", "category": "category",
        "net_sales_inr": "netSales", "units": "units", "share_pct": "sharePct",
    })}


SEGMENTS = ("First-time", "Regular", "Returning")


@router.get("/products/movers")
@heavy
def v3_products_movers(
    channel: str = Query("all"),
    rank_days: int = Query(30, alias="rankDays", ge=1, le=90),
    limit: int = Query(8, ge=1, le=20),
    lookback_days: int = Query(65, alias="lookbackDays", ge=30, le=550),
):
    """Best and worst products: three lists over one window set.

    `channel` ∈ {all, stores, web} and `rankDays` ∈ {1,7,30} choose WHICH
    products appear (the ranking window is a switch, not the columns). Returns
    the top sellers and the biggest fallers for that window+channel, plus the
    daily rows of the union over `lookbackDays` so the frontend builds the same
    Single-day / Average-per-day / Total columns as every other card.
    """
    sku = _cache.get("dim_sku")

    latest = _movers_latest_date(channel)
    if latest is None:
        raise HTTPException(status_code=503, detail="No sales_sku_day rows for this channel")
    L = Date.fromisoformat(latest)
    rank_from = (L - pd.Timedelta(days=rank_days - 1).to_pytimedelta()).isoformat()
    prev_from = (L - pd.Timedelta(days=2 * rank_days - 1).to_pytimedelta()).isoformat()
    prev_to = (L - pd.Timedelta(days=rank_days).to_pytimedelta()).isoformat()
    cur = _movers_sku_totals(channel, rank_from, None)
    prev = _movers_sku_totals(channel, prev_from, prev_to)
    sellers = cur.sort_values(ascending=False).head(limit).index.tolist()
    # Fallers: biggest % drop, only among products with a real prior base
    # (above the median prior sales) so a tiny base can't fake a collapse.
    faller_ids: list[str] = []
    faller_drop: dict[str, float] = {}
    if len(prev):
        thr = float(prev[prev > 0].median()) if (prev > 0).any() else 0.0
        base = prev[prev > thr]
        # A product taken off sale (Shopify draft / archived / deleted) did not
        # "fall": it was withdrawn. PilotStore's 30-day fallers were 6 of 8 such
        # products, every window ₹0 (4-Oct-2026). Legacy has no status column.
        base = base[~base.index.isin(_withdrawn_skus(sku))]
        cur_al = cur.reindex(base.index).fillna(0.0)
        drop = (cur_al - base) / base
        drop = drop.sort_values()
        for sid in drop.index[:limit]:
            faller_ids.append(sid)
            faller_drop[sid] = float(drop[sid] * 100)
    ids = list(dict.fromkeys(sellers + faller_ids))
    lookback_from = (L - pd.Timedelta(days=lookback_days - 1).to_pytimedelta()).isoformat()
    daily = _movers_daily(channel, ids, lookback_from)
    names = sku[sku.is_current.astype(bool)][["sku_id", "sku_name", "category", "image_path"]].drop_duplicates("sku_id")
    name_map = {r.sku_id: (r.sku_name, r.category, r.image_path) for r in names.itertuples()}

    # One catalogue-wide label per SKU (dim_sku.display_name), the same on every list.
    label = catalogue_labels(sku)

    def meta(sid: str):
        n, c, img = name_map.get(sid, (sid, "", None))
        return label.get(str(sid), n), c, img

    return {
        "latest": latest,
        "rankDays": rank_days,
        "channel": channel,
        # The window each list is ranked against, and every product's sales in
        # it — a faller's row shows what it fell from (ADDITIVE, 4-Oct-2026).
        "prior": {"from": prev_from, "to": prev_to},
        "sellers": [{"skuId": s, "name": meta(s)[0], "category": meta(s)[1], "image": meta(s)[2],
                     "priorSales": _money(prev.get(s, 0))} for s in sellers],
        "fallers": [{"skuId": s, "name": meta(s)[0], "category": meta(s)[1], "image": meta(s)[2], "dropPct": faller_drop[s],
                     "priorSales": _money(prev.get(s, 0))} for s in faller_ids],
        "daily": _records(daily, {
            "date": "date", "sku_id": "skuId", "net_sales_inr": "netSales", "units": "units",
        }),
    }


@router.get("/customers/segments")
@heavy
def v3_customer_segments(
    from_: str = Query(..., alias="from", description="ISO start date, inclusive"),
    to: str = Query(..., description="ISO end date, inclusive"),
):
    """Identified customers over one window, split by visit type.

    Computed per window from the visit-day fact — NEVER from a daily rollup:
    distinct customer counts are not additive across days, and the same person
    can be First-time on the 2nd and Regular on the 20th (so customer mix does
    not add to 100% on any window longer than a day; sales mix does).
    spendEach is the window's sales ÷ its distinct customers, never ÷ days.
    """
    # Four numbers per segment out of a 1,024,736-row fact: the window and the
    # segment split go into the scan and what comes back is four rows. The
    # distinct-customer counts stay DISTINCT per segment and for the total —
    # they are not additive, which is the whole point of the docstring above,
    # so the total is its own count_distinct rather than a sum of the parts.
    rows = sql_reduce.frame("customer segments window", "customer_visits", lambda cv: (f"""
        SELECT coalesce(CAST(seg AS VARCHAR), '') AS seg,
               sum(sales) AS sales,
               count(DISTINCT customer_id) AS customers
        FROM read_parquet({cv})
        WHERE substr(CAST(date AS VARCHAR), 1, 10) >= ?
          AND substr(CAST(date AS VARCHAR), 1, 10) <= ?
        GROUP BY 1
        UNION ALL
        SELECT '__all__' AS seg, sum(sales) AS sales, count(DISTINCT customer_id) AS customers
        FROM read_parquet({cv})
        WHERE substr(CAST(date AS VARCHAR), 1, 10) >= ?
          AND substr(CAST(date AS VARCHAR), 1, 10) <= ?
    """, [from_, to, from_, to]))
    by_seg = {str(r["seg"]): r for _, r in rows.iterrows()}
    total = by_seg.get("__all__")
    if total is None or not int(total["customers"]):
        raise HTTPException(status_code=404, detail=f"No customer visits between {from_} and {to}")
    tot_sales = float(total["sales"] or 0.0)
    tot_cust = int(total["customers"])
    out = []
    for seg in SEGMENTS:
        g = by_seg.get(seg)
        if g is None or not int(g["customers"]):
            continue
        sales = float(g["sales"] or 0.0)
        cust = int(g["customers"])
        out.append({
            "seg": seg,
            "sales": sales,
            "customers": cust,
            "spendEach": sales / cust if cust else None,
            "salesMixPct": sales / tot_sales * 100 if tot_sales else None,
            "customerMixPct": cust / tot_cust * 100 if tot_cust else None,
        })
    return {
        "from": from_,
        "to": to,
        "segments": out,
        "all": {"sales": tot_sales, "customers": tot_cust,
                "spendEach": tot_sales / tot_cust if tot_cust else None},
    }


@router.get("/hourly/today")
@heavy
def v3_hourly_today(now_hour: int | None = Query(None, alias="nowHour", ge=0, le=23)):
    """The intraday read — ported verbatim from the accepted Hourly board
    mockup (scripts/build_board_today.py in the handoff).

    - The data's latest day plays the role of "today", cut at nowHour: hours
      before it have happened, the rest are still to come.
    - There is NO hourly forecast (the model runs at store × SKU × DAY). The
      day's plan is spread across hours by the shape the last EIGHT of the
      same weekday took AT THAT STORE — per store, because a mall store and a
      neighbourhood store do not fill at the same time of day.
    - The 80% interval is day-grain; the same shape spreads it, so the hourly
      band sums back to exactly the day band the model produced.
    - Index = sold so far ÷ what the shape says should have landed by now;
      projected close = the day's plan × that index. Checkable on a calculator.

    nowHour omitted: the fixed 16 in legacy mode, the brand's wall-clock hour
    with a brand folder (brand.now_hour).

    Freshness (a brand whose capabilities.json carries `freshness`, d2c
    contract §1): the cut is the hours of the day that have BOTH happened and
    been synced. A day before today has happened in full, so it is cut at 24
    when it is synced in full; an hour that has happened but is after the
    data's `data_through` is marked `unsynced` (actual None, never 0). The
    response adds `asOf`, `dayComplete`, `requestedHour` and `notSyncedFrom`.
    Legacy and freshness-less brands: unchanged.

    Live (a brand whose freshness carries `live`, d2c munim-export.md "Live"):
    the live slice's day (today) plays "today" instead of the settled data's
    latest day. Its actuals are v3/live_sales_hourly.parquet (the same rule as
    native_sales_hourly, hourly, provisional), cut at the whole hours the
    slice covers; its plan and band are the forecast's own row for the day
    (forecast_store_day: the settled export has no agg_trading_day row for
    it); shape, yesterday and the 7-day average read the settled hours as
    before. The response adds `live` ({day, through}).
    """
    if now_hour is None:
        now_hour = _brand.now_hour()
    atd = _cache.get("agg_trading_day")
    stores_dim = _cache.get("dim_store")
    stores_dim = stores_dim[stores_dim.is_current.astype(bool)]
    fsd = _cache.get("forecast_store_day")

    fresh = _brand.freshness()
    d, hs, live = hourly_store_rows(fresh)
    requested_hour, happened = now_hour, None
    if fresh is not None:
        # the requested hour is the wall clock's; a past day has happened in full
        happened = now_hour if fresh.happened_hours(d) < 24 else 24
        now_hour = min(happened, fresh.live_hours(d))
    hours = sorted(int(h) for h in hs.hour.unique())
    names = dict(zip(stores_dim.store_id, stores_dim.store_name))
    stype = dict(zip(stores_dim.store_id, stores_dim.store_type))

    d_ts = pd.Timestamp(d)
    same_wd = [(d_ts - pd.Timedelta(days=7 * k)).date().isoformat() for k in range(1, 9)]
    hist8 = hs[hs.date.isin(same_wd)]
    per = hist8.groupby(["store_id", "date", "hour"], as_index=False).net_sales_inr.sum()
    tot = per.groupby(["store_id", "date"]).net_sales_inr.transform("sum")
    per["shr"] = (per.net_sales_inr / tot).where(tot > 0, 0.0)
    shape = per.groupby(["store_id", "hour"]).shr.mean()
    shape = shape / shape.groupby("store_id").transform("sum")

    day_store = atd[(atd.grain_level == "store") & (atd.date == d)].set_index("store_id")
    plan_d = day_store.forecast_net_sales_inr.to_dict()
    fd = fsd[fsd.date == d].set_index("store_id")
    if live is not None and not plan_d and "forecast_net_sales_inr" in fd.columns:
        # the live day has no settled row: its plan is the forecast's own row for the day
        current = set(stores_dim.store_id)
        plan_d = {s: float(v) for s, v in fd.forecast_net_sales_inr.items() if s in current}
    band = {
        s: (float(fd.loc[s].lower_80_units / fd.loc[s].forecast_units),
            float(fd.loc[s].upper_80_units / fd.loc[s].forecast_units))
        for s in fd.index
        if s in plan_d and float(fd.loc[s].forecast_units) > 0
    }

    def hourly_of(sid: str, date: str) -> dict[int, float]:
        rows = hs[(hs.store_id == sid) & (hs.date == date)].groupby("hour").net_sales_inr.sum()
        return {int(h): float(v) for h, v in rows.items()}

    per_store = {}
    for sid, plan in plan_d.items():
        try:
            sh = {int(h): float(v) for h, v in shape.loc[sid].items()}
        except KeyError:
            sh = {}
        lo, hi = band.get(sid, (1.0, 1.0))
        per_store[sid] = {
            "plan": float(plan),
            "shape": sh,
            "act": hourly_of(sid, d),
            "lo": lo,
            "hi": hi,
            "hist": {k: hourly_of(sid, (d_ts - pd.Timedelta(days=k)).date().isoformat()) for k in range(1, 8)},
        }

    members = {
        "all": list(per_store),
        "stores": [s for s in per_store if stype.get(s) == "physical"],
        "web": [s for s in per_store if stype.get(s) == "online"],
    }

    def roll(keys: list[str]):
        mem = [per_store[k] for k in keys]
        plan = sum(m["plan"] for m in mem)
        act_h = {h: sum(m["act"].get(h, 0.0) for m in mem) for h in hours}
        exp_h = {h: sum(m["plan"] * m["shape"].get(h, 0.0) for m in mem) for h in hours}
        lo_h = {h: sum(m["plan"] * m["lo"] * m["shape"].get(h, 0.0) for m in mem) for h in hours}
        hi_h = {h: sum(m["plan"] * m["hi"] * m["shape"].get(h, 0.0) for m in mem) for h in hours}
        avg_h = {
            h: float(sum(sum(m["hist"][k].get(h, 0.0) for m in mem) for k in range(1, 8)) / 7)
            for h in hours
        }
        sofar = sum(v for h, v in act_h.items() if h < now_hour)
        expnow = sum(v for h, v in exp_h.items() if h < now_hour)
        # Same hours YESTERDAY (hist k=1), cut at the same clock — the honest
        # "vs same time yesterday" baseline for the live summary band.
        yest_h = {h: sum(m["hist"][1].get(h, 0.0) for m in mem) for h in hours}
        yest_sofar = sum(v for h, v in yest_h.items() if h < now_hour)
        idx = (sofar / expnow) if expnow > 0 else None
        projected = plan * idx if idx is not None else None
        return {
            "plan": plan,
            "hours": [
                {
                    "hour": h,
                    "actual": act_h[h] if h < now_hour else None,
                    "expected": exp_h[h],
                    "lo": lo_h[h],
                    "hi": hi_h[h],
                    "avg7": avg_h[h],
                    # happened, but after the data's data_through: not synced yet, not ₹0
                    **({"unsynced": now_hour <= h < happened} if happened is not None else {}),
                }
                for h in hours
            ],
            "soldSoFar": sofar,
            "expectedByNow": expnow,
            "yesterdaySoFar": yest_sofar,
            "index": idx,
            "projectedClose": projected,
        }

    # The channel model (docs/features/boards.md, "Channels"): each ONLINE
    # store is a channel of its own. With several (website, Amazon, Flipkart …)
    # each also gets its own roll-up, keyed "online:<store id>"; `web` stays
    # their sum. One online store (legacy, a Shopify-only brand) adds nothing.
    if len(members["web"]) > 1:
        for sid in list(members["web"]):
            members[f"online:{sid}"] = [sid]
    channels = {k: roll(v) for k, v in members.items() if v}

    store_rows = []
    for sid, m in per_store.items():
        sofar = sum(v for h, v in m["act"].items() if h < now_hour)
        expnow = sum(m["plan"] * v for h, v in m["shape"].items() if h < now_hour)
        idx = (sofar / expnow) if expnow > 0 else None
        projected = m["plan"] * idx if idx is not None else None
        store_rows.append({
            "storeId": sid,
            "storeName": names.get(sid, sid),
            "storeType": stype.get(sid, "physical"),
            "soldSoFar": sofar,
            "expectedByNow": expnow,
            "index": idx,
            "plan": m["plan"],
            "projectedClose": projected,
            "gapAtClose": (projected - m["plan"]) if projected is not None else None,
        })
    store_rows.sort(key=lambda r: r["index"] if r["index"] is not None else 9)

    out = {"date": d, "nowHour": now_hour, "hours": hours, "channels": channels, "stores": store_rows}
    if live is not None:
        out["live"] = {"day": d, "through": fresh.live_through.isoformat()}
    if fresh is not None:
        out.update({
            "asOf": fresh.as_of(),
            "requestedHour": requested_hour,
            "dayComplete": now_hour >= 24,
            # hours that happened but are not in the data yet (None when the data is current)
            "notSyncedFrom": fresh.unsynced_from(),
        })
    return out


def hourly_store_rows(fresh=None):
    """(the hourly board's "today", store-grain hourly rows incl. a live day's, live or None):
    the rows v3_hourly_today reads, shared with metrics.hourly_pace so both see the same day."""
    if fresh is None:
        fresh = _brand.freshness()
    d = _cache.get("agg_trading_day").date.max()
    hs = _cache.get("agg_trading_hour")
    hs = hs[hs.grain_level == "store"].copy()
    live = _live_store_hours(fresh, d)
    if live is not None:
        d, live_rows = live
        hs = pd.concat([hs, live_rows], ignore_index=True)
    return d, hs, live


def _live_store_hours(fresh, settled_day: str) -> "tuple[str, pd.DataFrame] | None":
    """(live day, its store-grain hourly rows in agg_trading_hour's columns) when the
    brand has a live slice reaching a day after the settled data's latest day; else None.
    Rows: every live day after `settled_day` (normally just today), hours with a sale."""
    if fresh is None or fresh.live_day is None or fresh.live_day <= str(settled_day):
        return None
    path = _brand.live_table("live_sales_hourly")
    if path is None:
        return None
    raw = pd.read_parquet(path)
    ts = pd.to_datetime(raw["period_start"])
    rows = pd.DataFrame({
        "date": ts.dt.strftime("%Y-%m-%d"),
        "hour": ts.dt.hour.astype("int64"),
        "net_sales_inr": raw["net_sales_inr"].astype(float),
        "bills": raw["orders"].astype("int64"),
        "units": raw["ordered_quantity"].astype("int64"),
        "store_id": raw["store_id"] if "store_id" in raw.columns else "web",
        "grain_level": "store",
    })
    rows = rows[rows.date > str(settled_day)]
    return fresh.live_day, rows


# ── /products/status: three reduced reads, not two whole facts ───────────────
# The card wants the store-SKU pairs at zero on the newest snapshot, each
# pair's 28-day sales rate, and today's sellers. Every pandas body below is
# the contract the statement above it was compiled from.
def _status_zero_pairs(store_id: "str | None") -> pd.DataFrame:
    """(store_id, sku_id) sitting at zero on hand on the newest snapshot day."""
    where, params = ["qty_on_hand = 0"], []
    if store_id:
        where.append("store_id = ?")
        params.append(store_id)
    out = sql_reduce.frame("products status zero pairs", "inventory_snapshot", lambda inv: (f"""
        SELECT store_id, sku_id FROM read_parquet({inv})
        WHERE snapshot_date = (SELECT max(snapshot_date) FROM read_parquet({inv}))
          AND {' AND '.join(where)}
        ORDER BY store_id, sku_id
    """, params))
    return out


def _status_sales_28d(start: str, end: str, store_id: "str | None") -> pd.DataFrame:
    """Net sales per (store, SKU) over the trailing 28 days."""
    where, params = ["date >= CAST(? AS DATE)", "date <= CAST(? AS DATE)"], [start, end]
    if store_id:
        where.append("store_id = ?")
        params.append(store_id)
    out = sql_reduce.frame("products status 28d rate", "sales_sku_day", lambda ssd: (f"""
        SELECT store_id, sku_id, CAST(sum(net_sales_inr) AS BIGINT) AS sales28
        FROM read_parquet({ssd}) WHERE {' AND '.join(where)}
        GROUP BY 1, 2 ORDER BY 1, 2
    """, params))
    return out


def _status_sales_on_day(day: str, store_id: "str | None") -> pd.DataFrame:
    """Sales and units per SKU on one day — the card's "today's sellers"."""
    where, params = ["date = CAST(? AS DATE)"], [day]
    if store_id:
        where.append("store_id = ?")
        params.append(store_id)
    out = sql_reduce.frame("products status day movers", "sales_sku_day", lambda ssd: (f"""
        SELECT sku_id, CAST(sum(net_sales_inr) AS BIGINT) AS sales,
               CAST(sum(units) AS BIGINT) AS units
        FROM read_parquet({ssd}) WHERE {' AND '.join(where)}
        GROUP BY 1 ORDER BY 1
    """, params))
    return out


@router.get("/products/status")
@heavy
def v3_products_status(
    store_id: str | None = Query(None, description="Scope to one store; omit for the network"),
    now_hour: int | None = Query(None, alias="nowHour", ge=0, le=23),
):
    """Out-of-stock lines with the money on their face, plus today's sellers.

    SKU sales are DAY grain — the one block that is not live, and it says so.
    "Missed so far" = the store's own 28-day rate for that line ÷ 28, times the
    share of the trading day already gone: an upper bound on one line, an
    order of magnitude on the total. Never scaled to look intraday.
    """
    if now_hour is None:
        now_hour = _brand.now_hour()
    sku = _cache.get("dim_sku")
    d = _sales_latest_date()
    w28_start = (pd.Timestamp(d) - pd.Timedelta(days=27)).date().isoformat()
    fresh = _brand.freshness()
    if fresh is not None:
        # the share of the day gone is the share that happened AND is synced (hourly/today)
        happened = now_hour if fresh.happened_hours(d) < 24 else 24
        now_hour = min(happened, fresh.synced_hours(d))

    day_share = min(max((now_hour - 10) / 11.0, 0.0), 1.0)
    names = sku[sku.is_current.astype(bool)][["sku_id", "sku_name", "category", "list_price", "image_path"]].drop_duplicates("sku_id")
    _labels = catalogue_labels(sku[sku.is_current.astype(bool)].drop_duplicates("sku_id"))
    names = names.assign(sku_name=names["sku_id"].map(lambda s: _labels.get(s, s)))

    rate = _status_sales_28d(w28_start, d, store_id)
    rate = rate[rate.sales28 > 0]
    zero = _status_zero_pairs(store_id)
    outs = zero.merge(rate, on=["store_id", "sku_id"])
    outs["day_rate"] = outs.sales28 / 28.0
    outs["missed_now"] = outs.day_rate * day_share

    by_sku = (
        outs.groupby("sku_id", as_index=False)
        .agg(missedNow=("missed_now", "sum"), missedDay=("day_rate", "sum"), stores=("store_id", "nunique"))
        .merge(names, on="sku_id", how="left")
        .sort_values("missedDay", ascending=False)
        .head(10)
    )

    movers = (
        _status_sales_on_day(d, store_id)
        .merge(names, on="sku_id", how="left")
        .sort_values("sales", ascending=False)
        .head(8)
    )

    return {
        **({"asOf": fresh.as_of(), "notSyncedFrom": fresh.unsynced_from()} if fresh is not None else {}),
        "date": d,
        "nowHour": now_hour,
        "daySharePct": round(day_share * 100, 1),
        "missedNowTotal": float(outs.missed_now.sum()),
        "missedDayTotal": float(outs.day_rate.sum()),
        "linesAtZero": int(outs.sku_id.nunique()),
        "storeSkuPairs": int(len(outs)),
        "outs": _records(by_sku, {
            "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
            "missedNow": "missedNow", "missedDay": "missedDay", "stores": "stores",
        }),
        "movers": _records(movers, {
            "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
            "sales": "sales", "units": "units",
        }),
    }


@router.get("/targets")
def v3_targets(month: str | None = Query(None, description="YYYY-MM; omit for all months")):
    """Monthly sales targets per store, in INR."""
    df = _cache.get("targets")
    df = df.assign(month=df.month.astype(str))
    if month:
        df = df[df.month == month]
        if df.empty:
            raise HTTPException(status_code=404, detail=f"No targets for month {month!r}")
    df = df.sort_values(["month", "store_id"])
    return {"rows": _records(df, {"store_id": "storeId", "month": "month", "target_inr": "target"})}


# ── Campaigns — /data/v3/campaigns/* ─────────────────────────────────────────
# The Campaign Readout / R7 surface, on the v3 universe. Header numbers come
# from agg_campaign (holdout-differenced lift, incremental revenue, iROI —
# the same columns the campaigns.* semantic specs aggregate); per-arm
# breakdowns come from the campaign_send derived table above. Nothing here
# is computed a second way: a rate the semantic layer defines as a ratio of
# two campaign_send columns is that same ratio here.
#
# Match rate: comms_send is keyed on identified customers, so every recipient
# is "matched" by construction and the legacy matched/recipients rate has no
# v3 source. It is reported as null (never fabricated as 100%), and the
# semantic metric campaign_match_rate is declared not_computable.


def _campaign_status(sent_date: str, latest_visit: str) -> str:
    """'active' while the conversion window is still open on the latest data
    day, 'completed' once it has closed — the only lifecycle the data knows."""
    close = Date.fromisoformat(sent_date) + timedelta(days=CAMPAIGN_CONVERSION_WINDOW_DAYS)
    return "active" if Date.fromisoformat(latest_visit) <= close else "completed"


def _campaign_headers() -> pd.DataFrame:
    """agg_campaign with a derived status, newest send first."""
    ac = _cache.get("agg_campaign").copy()
    if ac.empty:
        raise HTTPException(status_code=422, detail="agg_campaign is empty")
    # One value; the whole fact used to be decoded to read it.
    latest_visit = str(sql_reduce.frame(
        "customer visits latest date", "customer_visits",
        lambda cv: (f"SELECT max(substr(CAST(date AS VARCHAR), 1, 10)) AS d "
                    f"FROM read_parquet({cv})", []),
    ).iloc[0]["d"])
    ac["status"] = [_campaign_status(str(d), latest_visit) for d in ac["sent_date"]]
    return ac.sort_values("sent_date", ascending=False)


def _campaign_send_totals(campaign_id: str) -> "dict[str, dict]":
    """Recipients / delivered / opened / converted / revenue for ONE campaign,
    per arm and overall, as one grouped statement over the campaign_send view.

    This route used to read the whole 319,596-row recipient table into pandas
    to answer for a single campaign. campaign_send is a DuckDB view now
    (`v3.SQL_VIEWS`), so the campaign filter and the arm grouping go into the
    scan and what comes back is three rows.
    """
    import engine

    rows = engine.run_sql(
        f"SELECT arm, count(*) AS n, sum(delivered) AS delivered, sum(opened) AS opened, "
        f"sum(converted) AS converted, sum(revenue_30d_inr) AS revenue "
        f"FROM {engine.relation('campaign_send')} WHERE campaign_id = ? GROUP BY 1",
        [campaign_id],
    )
    out = {"__all__": {"n": 0, "delivered": 0, "opened": 0, "converted": 0, "revenue": 0.0}}
    for _, r in rows.iterrows():
        entry = {"n": int(r["n"]), "delivered": int(r["delivered"] or 0),
                 "opened": int(r["opened"] or 0), "converted": int(r["converted"] or 0),
                 "revenue": float(r["revenue"] or 0.0)}
        out[str(r["arm"])] = entry
        for k in out["__all__"]:
            out["__all__"][k] += entry[k]
    return out


def _arm_breakdown(totals: dict, arm: str) -> dict:
    g = totals.get(arm) or {"n": 0, "converted": 0, "revenue": 0.0}
    n, conv, rev = g["n"], g["converted"], g["revenue"]
    return {
        "count": n,
        "purchaseRate": conv / n if n else None,
        "avgBasket": rev / conv if conv else None,
        "totalRevenue": rev,
    }


@router.get("/campaigns")
def v3_campaigns():
    """Campaign list for selectors and Ask's dimension resolver — id + name
    plus the header attributes; attribution numbers live on /attribution."""
    ac = _campaign_headers()
    return [
        {
            "id": str(c["campaign_id"]),
            "name": str(c["campaign_name"]),
            "sentDate": str(c["sent_date"]),
            "channel": str(c["channel"]),
            "recipientCount": int(c["targeted"]),
            "offerType": str(c["offer_type"]),
            "status": c["status"],
        }
        for _, c in ac.iterrows()
    ]


@router.get("/campaigns/attribution")
def v3_campaigns_attribution():
    """Holdout-based attribution per campaign, newest first — the R7 / digest
    campaign card. liftPp, incrementalRevenue and roi are agg_campaign's own
    columns (lift_pp, incremental_revenue_inr, iroi); matchRatePct is null on
    the v3 universe (see the section comment)."""
    ac = _campaign_headers()
    rows = []
    for _, c in ac.iterrows():
        cost = float(c["cost_inr"])
        if int(c["treated"]) <= 0 or int(c["holdout"]) <= 0 or cost <= 0:
            raise HTTPException(
                status_code=422,
                detail=f"Campaign {c['campaign_id']} has non-positive counts/cost — cannot attribute",
            )
        incremental = int(round(float(c["incremental_revenue_inr"])))
        rows.append({
            "campaignId": str(c["campaign_id"]),
            "campaignName": str(c["campaign_name"]),
            "sentDate": str(c["sent_date"]),
            "status": c["status"],
            "liftPp": round(float(c["lift_pp"]), 1),
            "incrementalRevenue": incremental,
            "roi": round(incremental / cost, 1),
            "matchRatePct": None,
        })
    return rows


@router.get("/campaigns/{campaign_id}")
def v3_campaign_detail(campaign_id: str):
    """Full readout for one campaign: treated/holdout breakdown, funnel rates
    and unit economics, from campaign_send + agg_campaign."""
    ac = _campaign_headers()
    row = ac[ac["campaign_id"].astype(str) == campaign_id]
    if row.empty:
        raise HTTPException(status_code=404, detail="Campaign not found")
    c = row.iloc[0]
    totals = _campaign_send_totals(campaign_id)
    recipients = totals["__all__"]["n"]
    delivered = totals["__all__"]["delivered"]
    treated = _arm_breakdown(totals, "treated")
    incremental = float(c["incremental_revenue_inr"])
    cost = float(c["cost_inr"])
    return {
        "id": str(c["campaign_id"]),
        "name": str(c["campaign_name"]),
        "sentDate": str(c["sent_date"]),
        "channel": str(c["channel"]),
        "offerType": str(c["offer_type"]),
        "status": c["status"],
        "recipientCount": recipients,
        "deliveryRate": delivered / recipients if recipients else None,
        "openRate": totals["__all__"]["opened"] / delivered if delivered else None,
        "matchRate": None,
        "treated": treated,
        "holdout": _arm_breakdown(totals, "holdout"),
        "liftPp": round(float(c["lift_pp"]), 2),
        "incrementalRevenue": int(round(incremental)),
        "roi": incremental / cost if cost else None,
        "revenuePerThousandSent": treated["totalRevenue"] / recipients * 1000 if recipients else None,
        "costPerIncrementalRupee": cost / incremental if incremental else None,
    }


# ═══════════════════════════════════════════════════════════════════════════
# Inventory & Cash board — /data/v3/inventory/*
#
# Ported from the signed-off mockup `Inventory Board.dc.html` (handoff:
# claude/inventory-board-handoff.md). Runs at SKU × STORE, physical stores
# only (web has no shelf inventory). Two new data sources this board needed
# beyond the Sales/Products universe:
#   - dated inventory snapshots — already in data/v3/inventory_snapshot.parquet
#     (daily, full history; `days_since_last_sale` precomputed there)
#   - a perishable/occasion flag — already on dim_sku (`occasion_tag` non-null
#     = perishable; `is_evergreen` — the "new source" the handoff flagged was
#     never actually missing)
#   - supplier lead times — genuinely new: dim_vendor (vendor_id →
#     lead_time_days), joined via dim_sku.vendor_id
#
# STATED ASSUMPTION (guideline 1.3 — name it, don't hide it): a SKU's target
# stock level is its trailing-30-day velocity × TARGET_COVER_DAYS. The
# founder has not set a per-category target cover; 21 days (3 weeks) is a
# placeholder used consistently across every card that needs a "target" —
# change one constant to retune the whole board.
# ═══════════════════════════════════════════════════════════════════════════

# Business-set goals — DEFAULTS below, overridden at request time from
# data/v3/inventory_targets.parquet (metric,value rows) when that file is
# present. Editing it retunes the board with no code change; since the 8-Sep
# one-format conversion it is Parquet, so that edit is a two-line pandas script
# rather than opening a CSV. Only genuinely tunable GOALS live in the file —
# internal detection thresholds
# (STOCKOUT_MIN_VELOCITY, the dead-stock floors, the index band) stay as code
# constants since they define what a word like "dead" MEANS, not a target.
TARGET_COVER_DAYS = 21.0
SURPLUS_BUFFER = 1.3
MIN_SINK_COVER_DAYS = 10.0
STOCKOUT_MIN_VELOCITY = 0.05  # units/day — "ranged and selling" gate (guideline 1.4)
DEAD_MIN_SHELF_DAYS = 60  # evergreen
DEAD_MIN_SHELF_DAYS_PERISHABLE = 30  # occasion-tagged stock ages against its event, not the 90-day rule
DEAD_NETWORK_VELOCITY_FLOOR = 0.5  # units/day network-wide — below this, "works elsewhere" is not true
RETURN_EXPOSURE_WINDOW_DAYS = 28  # trailing window for the returns-exposure card, matching stock_movement's writeoff/transfer default
RETURN_EXPOSURE_STUCK_RESTOCK_FLOOR_PCT = 75.0  # restock rate must clear this to read as "piling back up" — the network baseline is ~62% (fact_returns' own disposition mix), so this flags a genuine outlier, not the normal case
INDEX_BAND_PCT = 30.0  # inventory-to-sales index colours past ±30%

# Scorecard/ageing-card targets shown to the reader — same override story.
SCORECARD_TARGETS = {
    "stockoutRatePct": 2.0, "frozenCapitalPct": 8.0, "agedPct": 10.0,
    "daysCover": [55, 65], "gmroi": 2.0, "avgStockAgeDays": 60.0,
}

class _InvTargets:
    """One brand's inventory targets (multi-brand: each brand's own inventory_targets)."""

    def __init__(self):
        self.loaded_date: "Date | None" = None
        self.target_cover_days = TARGET_COVER_DAYS
        self.surplus_buffer = SURPLUS_BUFFER
        self.min_sink_cover_days = MIN_SINK_COVER_DAYS
        self.scorecard = {k: (list(v) if isinstance(v, list) else v) for k, v in SCORECARD_TARGETS.items()}


_inv_targets = _brand.scoped(_InvTargets)


def _ensure_targets_loaded() -> None:
    """Pull the cover-days / surplus-buffer / min-sink-cover targets and the
    scorecard targets from the CURRENT brand's inventory_targets, once per day
    (same rollover policy as _V3Cache). Missing rows keep the code default
    (the module constants above) — the file only needs to carry the metrics
    someone actually wants to change."""
    t = _inv_targets.instance()
    today = Date.today()
    if t.loaded_date == today:
        return
    t.loaded_date = today
    try:
        df = _cache.get("inventory_targets")
    except HTTPException:
        return  # file not present — defaults stand, nothing to name here
    vals = dict(zip(df.metric, df.value.astype(float)))
    sc = t.scorecard
    t.target_cover_days = vals.get("target_cover_days", t.target_cover_days)
    t.surplus_buffer = vals.get("surplus_buffer", t.surplus_buffer)
    t.min_sink_cover_days = vals.get("min_sink_cover_days", t.min_sink_cover_days)
    sc["stockoutRatePct"] = vals.get("stockout_rate_target_pct", sc["stockoutRatePct"])
    sc["frozenCapitalPct"] = vals.get("frozen_capital_target_pct", sc["frozenCapitalPct"])
    sc["agedPct"] = vals.get("aged_target_pct", sc["agedPct"])
    sc["daysCover"] = [
        vals.get("days_cover_lo", sc["daysCover"][0]),
        vals.get("days_cover_hi", sc["daysCover"][1]),
    ]
    sc["gmroi"] = vals.get("gmroi_target", sc["gmroi"])
    sc["avgStockAgeDays"] = vals.get("avg_stock_age_target_days", sc["avgStockAgeDays"])


def _tgt() -> _InvTargets:
    """The current brand's inventory targets, loaded."""
    _ensure_targets_loaded()
    return _inv_targets.instance()


inv_router = APIRouter(prefix="/data/v3/inventory", tags=["v3-inventory"])


def _phys_store_ids() -> set[str]:
    """The stores that hold stock. Legacy: dim_store's "physical" stores (the
    eleven shops), exactly as before. A brand folder: its stocking locations —
    brand.json stores typed physical/stocking plus dim_store's current rows of
    those types (the exporter writes a Shopify brand's inventory locations as
    "stocking"). A brand with no location holds no stock here; its web
    channel is never one."""
    declared = _brand.physical_store_ids()
    st = _cache.get("dim_store")
    st = st[st.is_current.astype(bool)]
    if declared is None:
        return set(st[st.store_type == "physical"].store_id)
    return declared | set(st[st.store_type.isin(_brand.STOCKING_TYPES)].store_id.astype(str))


# ── Inventory: reduced reads ────────────────────────────────────────────────
# inventory_snapshot is 748,440 rows (34 MB in pandas) and sales_sku_day is
# 545,772 (29 MB); every Inventory endpoint wanted ~1,400 rows of the first and
# a per-(store, sku) sum of a trailing window of the second. Under
# METRIC_ENGINE=duckdb each of the readers below is ONE statement over the
# Parquet file (docs/features/metric-frame-caching.md, "Engine"); the pandas
# body underneath is the contract and still runs on the default engine.
#
# Row order is stated explicitly in every statement because the pandas bodies
# inherited the file's order (both facts are written sorted by their date, then
# store_id, then sku_id) and a downstream `sort_values` breaks its ties with it.
def _sales_latest_date() -> str:
    """max(date) of sales_sku_day as an ISO string — the anchor every Inventory
    window ends at. A whole-table decode to read one value was the single most
    expensive line on the board."""
    out = sql_reduce.frame(
        "sales_sku_day latest date", "sales_sku_day",
        lambda ssd: (f"SELECT CAST(max(date) AS VARCHAR) AS d FROM read_parquet({ssd})", []))
    return str(out.iloc[0]["d"])[:10]


def _latest_snapshot(phys: set[str]) -> pd.DataFrame:
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame("inventory latest snapshot", "inventory_snapshot", lambda inv: (f"""
        SELECT substr(CAST(snapshot_date AS VARCHAR), 1, 10) AS snapshot_date,
               store_id, sku_id, qty_on_hand, stock_value_inr, days_since_last_sale
        FROM read_parquet({inv})
        WHERE snapshot_date = (SELECT max(snapshot_date) FROM read_parquet({inv}))
          AND store_id IN {ids}
        ORDER BY store_id, sku_id
    """, params))
    return out


def _velocity_window(latest: str, days: int, phys: set[str]) -> pd.DataFrame:
    """Units sold per (store, sku) over the trailing `days` ending `latest`,
    physical stores — the 7/15/30-day velocity columns of _inventory_base."""
    start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame(f"inventory velocity {days}d", "sales_sku_day", lambda ssd: (f"""
        SELECT store_id, sku_id, CAST(sum(units) AS BIGINT) AS u{days}
        FROM read_parquet({ssd})
        WHERE date >= CAST(? AS DATE) AND date <= CAST(? AS DATE) AND store_id IN {ids}
        GROUP BY 1, 2 ORDER BY 1, 2
    """, [start, latest, *params]))
    return out


def _snapshot_latest_date() -> str:
    """max(snapshot_date) of inventory_snapshot as an ISO string."""
    out = sql_reduce.frame(
        "inventory snapshot latest date", "inventory_snapshot",
        lambda inv: (f"SELECT CAST(max(snapshot_date) AS VARCHAR) AS d FROM read_parquet({inv})", []))
    return str(out.iloc[0]["d"])[:10]


def _physical_cogs_window(latest: str, days: int, phys: set[str]) -> float:
    """Total cogs_inr over the trailing `days` ending `latest`, physical stores
    — the days-of-cover denominator on /stat-band, and nothing else."""
    start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame(f"physical cogs {days}d", "sales_sku_day", lambda ssd: (f"""
        SELECT CAST(coalesce(sum(cogs_inr), 0) AS BIGINT) AS cogs FROM read_parquet({ssd})
        WHERE date >= CAST(? AS DATE) AND date <= CAST(? AS DATE) AND store_id IN {ids}
    """, [start, latest, *params]))
    return float(out.iloc[0]["cogs"])


def _sales_window_by_sku(latest: str, days: int, phys: set[str]) -> pd.DataFrame:
    """Net sales and cogs per SKU over the trailing `days`, physical stores —
    the sales side of the inventory-to-sales index. Grouped to SKU here rather
    than to category because the SKU→category map is dim_sku, a CSV: summing
    per SKU first and rolling up in pandas is the same number (a sum is a sum)
    without teaching SQL about a dimension table."""
    start = (Date.fromisoformat(latest) - pd.Timedelta(days=days - 1).to_pytimedelta()).isoformat()
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame(f"sales by sku {days}d", "sales_sku_day", lambda ssd: (f"""
        SELECT sku_id,
               CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr,
               CAST(sum(cogs_inr) AS BIGINT) AS cogs_inr
        FROM read_parquet({ssd})
        WHERE date >= CAST(? AS DATE) AND date <= CAST(? AS DATE) AND store_id IN {ids}
        GROUP BY 1 ORDER BY 1
    """, [start, latest, *params]))
    return out


def _snapshot_months(phys: set[str]) -> "list[str]":
    """Every YYYY-MM that inventory_snapshot covers for the physical network,
    ascending — the month columns /scorecard and /ageing-gmroi pick from."""
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame("inventory snapshot months", "inventory_snapshot", lambda inv: (f"""
        SELECT DISTINCT substr(CAST(snapshot_date AS VARCHAR), 1, 7) AS month
        FROM read_parquet({inv}) WHERE store_id IN {ids} ORDER BY 1
    """, params))
    return [str(m) for m in out.month]


def _snapshot_sku_day_window(phys: set[str], start: "str | None", end: "str | None") -> pd.DataFrame:
    """One row per (snapshot_date, sku_id) over the physical network — the
    shape /scorecard and /ageing-gmroi read.

    The four value columns carry the per-ROW predicates the callers used to
    apply themselves, so rolling stores up to the SKU loses nothing:
      stock_value_inr  every row's capital
      aged_value_inr   the rows at days_since_last_sale >= 60
      live_value_inr   the rows with stock on hand (the age denominator)
      age_weighted_inr sum(days_since_last_sale x stock_value_inr) on those rows

    ~126 SKUs x the days asked for, against 1,386 rows per day in the file.
    """
    ids, params = sql_reduce.in_list(sorted(phys))
    where = [f"store_id IN {ids}"]
    args = list(params)
    if start is not None:
        where.append("snapshot_date >= CAST(? AS DATE)")
        args.append(start)
    if end is not None:
        where.append("snapshot_date <= CAST(? AS DATE)")
        args.append(end)
    out = sql_reduce.frame("inventory snapshot by sku-day", "inventory_snapshot", lambda inv: (f"""
        SELECT substr(CAST(snapshot_date AS VARCHAR), 1, 10) AS snapshot_date, sku_id,
               CAST(sum(stock_value_inr) AS BIGINT) AS stock_value_inr,
               CAST(coalesce(sum(stock_value_inr) FILTER (WHERE days_since_last_sale >= 60), 0)
                    AS BIGINT) AS aged_value_inr,
               CAST(coalesce(sum(stock_value_inr) FILTER (WHERE qty_on_hand > 0), 0)
                    AS BIGINT) AS live_value_inr,
               CAST(coalesce(sum(days_since_last_sale * stock_value_inr) FILTER (WHERE qty_on_hand > 0), 0)
                    AS BIGINT) AS age_weighted_inr
        FROM read_parquet({inv}) WHERE {' AND '.join(where)}
        GROUP BY 1, 2 ORDER BY 1, 2
    """, args))
    return out


def _sales_sku_day_window(phys: set[str], start: "str | None", end: "str | None") -> pd.DataFrame:
    """One row per (date, sku_id) over the physical network — the sales side of
    /scorecard and /ageing-gmroi, at the grain their category rollups need."""
    ids, params = sql_reduce.in_list(sorted(phys))
    where = [f"store_id IN {ids}"]
    args = list(params)
    if start is not None:
        where.append("date >= CAST(? AS DATE)")
        args.append(start)
    if end is not None:
        where.append("date <= CAST(? AS DATE)")
        args.append(end)
    out = sql_reduce.frame("sales by sku-day", "sales_sku_day", lambda ssd: (f"""
        SELECT substr(CAST(date AS VARCHAR), 1, 10) AS date, sku_id,
               CAST(sum(units) AS BIGINT) AS units,
               CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr,
               CAST(sum(cogs_inr) AS BIGINT) AS cogs_inr
        FROM read_parquet({ssd}) WHERE {' AND '.join(where)}
        GROUP BY 1, 2 ORDER BY 1, 2
    """, args))
    return out


def _returns_latest_date() -> str:
    """max(return_date) of fact_returns — the anchor the exposure window ends
    at. return_date is VARCHAR in the file (and `str` in pandas), so no cast."""
    out = sql_reduce.frame(
        "returns latest date", "fact_returns",
        lambda fr: (f"SELECT max(return_date) AS d FROM read_parquet({fr})", []))
    return str(out.iloc[0]["d"])


def _returns_window_by_sku(start: str, end: str) -> pd.DataFrame:
    """Returns in [start, end] rolled to one row per SKU.

    `restock_qty` comes back NULL — not 0 — for a SKU with no restock
    disposition, because the pandas body it replaces got there by a left merge
    against a restock-only groupby and then `.fillna(0.0)`: whether the column
    is int64 or float64 is decided by whether ANY SKU is missing, and the
    caller still makes that decision the same way.
    """
    out = sql_reduce.frame("returns window by sku", "fact_returns", lambda fr: (f"""
        SELECT sku_id,
               CAST(sum(qty) AS BIGINT) AS returned_qty,
               CAST(sum(refund_value_inr) AS BIGINT) AS refund_value_inr,
               CAST(count(return_id) AS BIGINT) AS return_events,
               CAST(sum(qty) FILTER (WHERE disposition = 'restock') AS BIGINT) AS restock_qty
        FROM read_parquet({fr}) WHERE return_date >= ? AND return_date <= ?
        GROUP BY 1 ORDER BY 1
    """, [start, end]))
    out["restock_qty"] = out.restock_qty.fillna(0.0)
    return out


def _ordered_qty_by_sku(start: str, end: str) -> pd.DataFrame:
    """Units ordered per SKU over an order_date window — the denominator of the
    return rate, and the ONLY thing the Inventory board wants from
    fact_order_line (620,705 rows, 89 MB decoded)."""
    out = sql_reduce.frame("ordered qty by sku", "fact_order_line", lambda fol: (f"""
        SELECT sku_id, CAST(sum(ordered_quantity) AS BIGINT) AS sold_qty_28d
        FROM read_parquet({fol})
        WHERE CAST(order_date AS VARCHAR) >= ? AND CAST(order_date AS VARCHAR) <= ?
        GROUP BY 1 ORDER BY 1
    """, [start, end]))
    return out


_INVENTORY_BASE_TABLES = (
    "sales_sku_day", "dim_sku", "dim_store", "inventory_snapshot", "inventory_targets",
)
_inventory_base_cache: dict[str, object] = _brand.scoped(lambda: {"key": None, "value": None})  # per brand
_inventory_base_lock = threading.Lock()


def _inventory_base_signature() -> tuple:
    """(table, (size, mtime_ns) | None) for every table _inventory_base reads —
    the memo key. A missing file (inventory_targets is optional) signs as
    (table, None), same as any other change forcing a recompute."""
    sig = []
    for table in _INVENTORY_BASE_TABLES:
        path = _v3_path(table)
        stat = None
        if path is not None:
            try:
                st = path.stat()
                stat = (st.st_size, st.st_mtime_ns)
            except OSError:
                stat = None
        sig.append((table, stat))
    return tuple(sig)


def _inventory_base() -> tuple[pd.DataFrame, str]:
    """SKU × store, latest snapshot, joined to 7/15/30-day velocity and dim_sku.

    The one dataframe every Inventory endpoint builds on. Memoised per data
    version (keyed on _inventory_base_signature()) — the full Inventory board
    fires ~10 requests at once and each used to rebuild this ~1,400-row join
    from scratch. The cached frame is now SHARED across requests: callers
    must .copy() before mutating it in place (a plain filter/groupby/merge is
    fine — those already return new frames).
    """
    _ensure_targets_loaded()
    with _inventory_base_lock:
        key = _inventory_base_signature()
        if _inventory_base_cache["key"] == key:
            return _inventory_base_cache["value"]  # type: ignore[return-value]

        sku = _cache.get("dim_sku")
        sku = sku[sku.is_current.astype(bool)]
        phys = _phys_store_ids()
        latest = _sales_latest_date()

        snap = _latest_snapshot(phys)
        m = snap
        for days in (7, 15, 30):
            m = m.merge(_velocity_window(latest, days, phys), on=["store_id", "sku_id"], how="left")
        for days in (7, 15, 30):
            m[f"u{days}"] = m[f"u{days}"].fillna(0.0)
        m["vel7"] = m.u7 / 7.0
        m["vel15"] = m.u15 / 15.0
        m["vel30"] = m.u30 / 30.0

        # The SKU attributes carried onto the inventory frame. character_ip,
        # subcategory, price_band and lifecycle_archetype were added 2026-08-26:
        # registry metrics never receive the executor's one-hop `join`, so a
        # question like "stock value for Marvel" or "which price band has the
        # most cash tied up" resolved the join path correctly and then failed
        # at execution. Carrying the columns on the frame answers those
        # natively — no join needed — and costs one wider merge on a memoised
        # ~1,400-row build.
        m = m.merge(
            sku[[
                "sku_id", "sku_name", "category", "is_evergreen", "occasion_tag",
                "unit_cost", "list_price", "vendor_id",
                "character_ip", "subcategory", "price_band", "lifecycle_archetype",
                "image_path",
            ]],
            on="sku_id", how="left",
        )
        m["is_perishable"] = m.occasion_tag.notna()
        m["target_qty"] = m.vel30 * _tgt().target_cover_days
        m["cover30"] = (m.qty_on_hand / m.vel30).where(m.vel30 > 0, float("inf"))
        m["cover15"] = (m.qty_on_hand / m.vel15).where(m.vel15 > 0, float("inf"))
        m["dead_floor"] = m.is_perishable.map(
            {True: DEAD_MIN_SHELF_DAYS_PERISHABLE, False: DEAD_MIN_SHELF_DAYS}
        )
        # Ageing bucket, derived from days_since_last_sale with the same edges
        # agg_inventory_day uses — so "capital in stock by age bucket" through
        # the registry (physical-only, board-exact) can be sliced the same way
        # the v4_inventory_current fact already slices its web-inclusive total.
        m["age_bucket"] = pd.cut(
            m.days_since_last_sale,
            bins=[-1, 14, 30, 60, float("inf")],
            labels=["0-14", "15-30", "31-60", "60+"],
        ).astype(str)
        _inventory_base_cache["key"] = key
        _inventory_base_cache["value"] = (m, latest)
        return m, latest


def _band(row) -> str:
    if row.days_since_last_sale >= row.dead_floor:
        return "aged"
    if row.cover30 < _tgt().target_cover_days * (1 / _tgt().surplus_buffer):
        return "short"
    if row.cover30 <= _tgt().target_cover_days * _tgt().surplus_buffer * 2:
        return "healthy"
    return "surplus"


def _recommendation(row) -> str:
    if row.band == "aged":
        return "clear"
    if row.band == "short" and row.vel30 > 0:
        return "buy"
    if row.band == "surplus":
        return "reduce"
    return "hold"


def _store_names() -> dict:
    st = _cache.get("dim_store")
    st = st[st.is_current.astype(bool)]
    return dict(zip(st.store_id, st.store_name))


def frozen_rows(m: pd.DataFrame) -> pd.DataFrame:
    """Frozen stock: on-hand past its own ageing floor (evergreen 60d, occasion
    30d) at the latest snapshot. THE single definition of 'frozen' — the stat-band
    tile and the v4 metric registry (metric_registry.frozen_capital) both call
    this, so Ask and the board can never disagree on the number."""
    return m[m.days_since_last_sale >= m.dead_floor]


def stockout_rows(m: pd.DataFrame) -> pd.DataFrame:
    """Ranged-and-selling SKUs that are out of stock now (qty 0, 15-day velocity
    above the selling gate). THE single definition of a stock-out on a seller —
    shared by the stat-band tile and metric_registry.stockouts_on_sellers."""
    return m[(m.qty_on_hand == 0) & (m.vel15 > STOCKOUT_MIN_VELOCITY)]


def _value_weighted_age(rows: pd.DataFrame) -> float | None:
    """Average days_since_last_sale weighted by stock_value_inr — ₹-heavy stock
    moves the average more than a few forgotten units. Used for the freshness
    headline (stat-band) and its scorecard trend; None when there's no stock
    to weight."""
    total = float(rows.stock_value_inr.sum())
    if not total:
        return None
    return float((rows.days_since_last_sale * rows.stock_value_inr).sum() / total)


@inv_router.get("/stat-band")
@heavy
def v3_inventory_stat_band():
    """Card 1 — the five capital tiles."""
    m, latest = _inventory_base()
    phys = _phys_store_ids()

    total_stock_value = float(m.stock_value_inr.sum())
    daily_cogs = _physical_cogs_window(latest, 30, phys) / 30.0
    days_cover = total_stock_value / daily_cogs if daily_cogs else None

    frozen = frozen_rows(m)
    frozen_value = float(frozen.stock_value_inr.sum())
    frozen_perishable = float(frozen[frozen.is_perishable].stock_value_inr.sum())
    frozen_evergreen = float(frozen[~frozen.is_perishable].stock_value_inr.sum())

    # Stock age / freshness: no receipt date exists in the data, so age is
    # proxied by days_since_last_sale (already the board's "aged" signal,
    # DEAD_MIN_SHELF_DAYS below) over on-hand stock only — nothing to age
    # if there's nothing on the shelf. Split evergreen/perishable since they
    # carry different refresh floors (60d vs 30d), same split as frozenCapital.
    on_hand = m[m.qty_on_hand > 0]
    avg_age = _value_weighted_age(on_hand)
    avg_age_evergreen = _value_weighted_age(on_hand[~on_hand.is_perishable])
    avg_age_perishable = _value_weighted_age(on_hand[on_hand.is_perishable])

    outs = stockout_rows(m)
    stockout_risk_per_day = float((outs.vel15 * outs.list_price).sum())

    # Freeable by transfer — same greedy algorithm as /transfers, summed.
    transfers = _compute_transfers(m)
    freeable = float(transfers.value_released_inr.sum()) if len(transfers) else 0.0

    return {
        "date": latest,
        "capitalInStock": {"value": total_stock_value, "daysCover": days_cover, "targetBand": _tgt().scorecard["daysCover"]},
        "frozenCapital": {
            "value": frozen_value, "perishable": frozen_perishable, "evergreen": frozen_evergreen,
            "pctOfStock": frozen_value / total_stock_value * 100 if total_stock_value else None,
            "target": _tgt().scorecard["frozenCapitalPct"],
        },
        "stockAge": {
            "avgDays": avg_age, "evergreenAvgDays": avg_age_evergreen, "perishableAvgDays": avg_age_perishable,
            "evergreenTargetDays": DEAD_MIN_SHELF_DAYS, "perishableTargetDays": DEAD_MIN_SHELF_DAYS_PERISHABLE,
        },
        "stockoutsOnSellers": {"count": int(len(outs)), "riskPerDay": stockout_risk_per_day},
        "freeableByTransfer": {"value": freeable, "moves": int(len(transfers))},
    }


_transfers_cache: dict[str, object] = _brand.scoped(lambda: {"key": None, "value": None})  # per brand
_transfers_lock = threading.Lock()


def _compute_transfers(m: pd.DataFrame) -> pd.DataFrame:
    """Greedy per-SKU transfer algorithm — printed in card 5's legend.

    Source: cover above target × surplus_buffer AND ≥14 days since last sale
    (idle, not just comfortably stocked). Sink: below min_sink_cover_days at
    30-day velocity AND actually selling. Move surplus source→sink toward the
    sink's target, biggest surplus source first. Value = units moved × the
    sink's own unit margin (list price − unit cost), capped at units moved —
    never the source's margin, since the rupee is only freed once the unit
    sells at the destination.

    Memoised by id(m): /stat-band, /summary and metric_registry's
    transfer_freeable each call this on the SAME _inventory_base() frame, and
    the greedy loop below is a per-SKU Python loop (not a vectorised
    groupby), not free. m only changes object identity when
    _inventory_base()'s own signature-keyed cache is invalidated (a fresh
    dataVersion), so id(m) is a valid cache key — a burst of these 3
    call sites for one dataVersion now runs the algorithm once, not 3x.
    """
    key = id(m)
    with _transfers_lock:
        if _transfers_cache["key"] == key:
            return _transfers_cache["value"]  # type: ignore[return-value]

    sources = m[(m.qty_on_hand > m.target_qty * _tgt().surplus_buffer) & (m.days_since_last_sale >= 14)].copy()
    sources["surplus"] = (sources.qty_on_hand - sources.target_qty * _tgt().surplus_buffer).clip(lower=0)
    sinks = m[(m.qty_on_hand < m.vel30 * _tgt().min_sink_cover_days) & (m.vel30 > STOCKOUT_MIN_VELOCITY)].copy()
    sinks["need"] = (m.vel30 * _tgt().target_cover_days - m.qty_on_hand).clip(lower=0)

    moves = []
    for sku_id, s_rows in sources.groupby("sku_id"):
        sk_sinks = sinks[sinks.sku_id == sku_id]
        if sk_sinks.empty:
            continue
        avail = dict(zip(s_rows.store_id, s_rows.surplus))
        src_lookup = {r.store_id: r for r in s_rows.itertuples()}
        for sink in sk_sinks.sort_values("need", ascending=False).itertuples():
            need = sink.need
            for src_store in sorted(avail, key=lambda s: -avail[s]):
                if need < 1 or avail[src_store] < 1:
                    continue
                mv = min(avail[src_store], need)
                if mv < 1:
                    continue
                avail[src_store] -= mv
                need -= mv
                src = src_lookup[src_store]
                gp = mv * max(float(sink.list_price - sink.unit_cost), 0.0)
                moves.append({
                    "sku_id": sku_id,
                    "sku_name": sink.sku_name,
                    "category": sink.category,
                    "image_path": sink.image_path,
                    "from_store_id": src_store,
                    "to_store_id": sink.store_id,
                    "units": int(mv),
                    "src_cover_before": src.cover30,
                    "src_cover_after": (src.qty_on_hand - mv) / src.vel30 if src.vel30 > 0 else float("inf"),
                    "dst_cover_before": sink.cover30,
                    "dst_cover_after": (sink.qty_on_hand + mv) / sink.vel30 if sink.vel30 > 0 else float("inf"),
                    "dst_vel15": sink.vel15,
                    "value_released_inr": gp,
                })
    if not moves:
        result = pd.DataFrame(columns=[
            "sku_id", "sku_name", "category", "image_path", "from_store_id", "to_store_id", "units",
            "src_cover_before", "src_cover_after", "dst_cover_before", "dst_cover_after",
            "dst_vel15", "value_released_inr",
        ])
    else:
        result = pd.DataFrame(moves).sort_values("value_released_inr", ascending=False).reset_index(drop=True)
    with _transfers_lock:
        _transfers_cache["key"] = key
        _transfers_cache["value"] = result
    return result


@inv_router.get("/transfers")
@heavy
def v3_inventory_transfers(page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=200)):
    """Card 5 — transfer opportunity, ranked by rupees released. Paged."""
    m, latest = _inventory_base()
    moves = _compute_transfers(m)
    names = _store_names()
    total = len(moves)
    start = (page - 1) * page_size
    page_df = moves.iloc[start:start + page_size]
    rows = _records(page_df, {
        "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
        "from_store_id": "fromStoreId", "to_store_id": "toStoreId", "units": "units",
        "src_cover_before": "srcCoverBefore", "src_cover_after": "srcCoverAfter",
        "dst_cover_before": "dstCoverBefore", "dst_cover_after": "dstCoverAfter",
        "dst_vel15": "dstVel15", "value_released_inr": "valueReleasedInr",
    })
    for r, orig in zip(rows, page_df.itertuples()):
        r["fromStoreName"] = names.get(orig.from_store_id, orig.from_store_id)
        r["toStoreName"] = names.get(orig.to_store_id, orig.to_store_id)
    return {
        "date": latest, "page": page, "pageSize": page_size, "total": total,
        "totalValueReleasedInr": float(moves.value_released_inr.sum()) if total else 0.0,
        "rows": rows,
    }


@inv_router.get("/stockouts")
@heavy
def v3_inventory_stockouts(section: str = Query("all", description="'out' | 'thin' | 'all'")):
    """Card 4 — stock-outs & urgent replenishment, SKU×store, ₹/day unserved."""
    m, latest = _inventory_base()
    vendors = _cache.get("dim_vendor")
    lead = dict(zip(vendors.vendor_id, vendors.lead_time_days))
    names = _store_names()

    gated = m[m.vel7 > STOCKOUT_MIN_VELOCITY].copy()  # guideline 1.4: ranged + selling
    out = gated[gated.qty_on_hand == 0].copy()
    thin = gated[(gated.qty_on_hand > 0) & (gated.cover15 < 7)].copy()
    out["riskPerDayInr"] = out.vel15 * out.list_price
    thin["riskPerDayInr"] = 0.0  # not yet a stockout — no unserved rupees yet, only urgency

    def to_rows(df: pd.DataFrame) -> list[dict]:
        df = df.sort_values("riskPerDayInr", ascending=False) if "riskPerDayInr" in df else df.sort_values("cover15")
        rows = _records(df, {
            "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
            "store_id": "storeId",
            "qty_on_hand": "onHand", "vel7": "vel7", "vel15": "vel15", "cover15": "cover15",
            "riskPerDayInr": "riskPerDayInr", "vendor_id": "vendorId",
        })
        for r, orig in zip(rows, df.itertuples()):
            r["storeName"] = names.get(orig.store_id, orig.store_id)
            r["move"] = "Transfer" if orig.qty_on_hand == 0 else "Refill"
            r["supplierLeadDays"] = lead.get(orig.vendor_id)
        return rows

    payload = {"date": latest}
    if section in ("out", "all"):
        payload["out"] = to_rows(out)
    if section in ("thin", "all"):
        payload["thin"] = to_rows(thin)
    payload["outTotalRiskPerDayInr"] = float(out.riskPerDayInr.sum())
    payload["outCount"] = int(len(out))
    payload["thinCount"] = int(len(thin))
    return payload


@inv_router.get("/cover")
@heavy
def v3_inventory_cover(store_id: str | None = Query(None)):
    """Card 6 — current stock · days of cover, network-level with a per-SKU
    store drill (guideline: excess and target/gap/recommendation live HERE,
    not on a separate card)."""
    m, latest = _inventory_base()
    m = m.copy()
    m["band"] = m.apply(_band, axis=1)

    # Network-level: roll SKU up across stores.
    net = (
        m.groupby(["sku_id", "sku_name", "category"], as_index=False)
        .agg(
            qty_on_hand=("qty_on_hand", "sum"),
            stock_value_inr=("stock_value_inr", "sum"),
            vel7=("vel7", "sum"),
            vel30=("vel30", "sum"),
            days_since_last_sale=("days_since_last_sale", "min"),
            image_path=("image_path", "first"),
        )
    )
    net["target_qty"] = net.vel30 * _tgt().target_cover_days
    net["gap"] = net.qty_on_hand - net.target_qty
    net["cover30"] = (net.qty_on_hand / net.vel30).where(net.vel30 > 0, float("inf"))
    is_perishable = m.groupby("sku_id").is_perishable.first()
    dead_floor = m.groupby("sku_id").dead_floor.first()
    net = net.merge(is_perishable.rename("is_perishable"), on="sku_id").merge(dead_floor.rename("dead_floor"), on="sku_id")
    net["band"] = net.apply(lambda r: _band(pd.Series({
        "days_since_last_sale": r.days_since_last_sale, "dead_floor": r.dead_floor, "cover30": r.cover30,
    })), axis=1)
    net["recommendation"] = net.apply(lambda r: _recommendation(pd.Series({"band": r.band, "vel30": r.vel30})), axis=1)
    net = net.sort_values("stock_value_inr", ascending=False)

    result = {
        "date": latest,
        "bandCounts": net.band.value_counts().to_dict(),
        "rows": _records(net, {
            "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
            "qty_on_hand": "onHand", "stock_value_inr": "invValue", "vel7": "vel7", "vel30": "vel30",
            "cover30": "cover", "target_qty": "target", "gap": "gap", "band": "band",
            "recommendation": "recommendation",
        }),
    }
    if store_id:
        drill = m[m.store_id == store_id].copy()
        drill["gap"] = drill.qty_on_hand - drill.target_qty
        drill["recommendation"] = drill.apply(
            lambda r: _recommendation(pd.Series({"band": r.band, "vel30": r.vel30})), axis=1
        )
        drill = drill.sort_values("stock_value_inr", ascending=False)
        names = _store_names()
        result["storeDrill"] = {
            "storeId": store_id, "storeName": names.get(store_id, store_id),
            "bandCounts": drill.band.value_counts().to_dict(),
            "rows": _records(drill, {
                "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
                "qty_on_hand": "onHand", "stock_value_inr": "invValue", "vel7": "vel7", "vel30": "vel30",
                "cover30": "cover", "target_qty": "target", "gap": "gap", "band": "band",
                "recommendation": "recommendation",
            }),
        }
    return result


def dead_rows(m: pd.DataFrame) -> pd.DataFrame:
    """The dead-stock predicate, as ROWS — the one definition of "dead".

    Extracted from v3_inventory_dead_stock so the metric registry can compute
    dead stock over a filterable/groupable frame instead of reading a finished
    scalar off this endpoint. Both callers use THIS, so the tile and Ask can't
    diverge (the same shape frozen_capital already uses via frozen_rows).

    Adds two columns the callers need: `netVel30` (30-day velocity summed
    across the network, which decides transfer-vs-markdown) and `dead_kind`
    ("store" = moving elsewhere, so transfer; "network" = moving nowhere, so
    markdown/kill).
    """
    net_vel = m.groupby("sku_id", as_index=False).vel30.sum().rename(columns={"vel30": "netVel30"})
    m = m.merge(net_vel, on="sku_id", how="left")
    candidates = m[(m.qty_on_hand > 0) & (m.days_since_last_sale >= m.dead_floor) & (m.vel30 < 0.03)].copy()
    candidates["dead_kind"] = candidates.netVel30.map(
        lambda v: "store" if v >= DEAD_NETWORK_VELOCITY_FLOOR else "network"
    )
    return candidates


@inv_router.get("/dead-stock")
@heavy
def v3_inventory_dead_stock(store_id: str | None = Query(None)):
    """Card 7 — dead stock at SKU×store: store-dead (transfer) vs
    network-dead (markdown/kill). Availability screen: a SKU stocked out for
    the whole window never had the chance to sell, so it is never "dead"."""
    m, latest = _inventory_base()
    # dead_rows FIRST, store filter SECOND: netVel30 is "does this SKU move
    # anywhere in the network", so it must be summed over every store. Filtering
    # before would make a store-scoped call compare the SKU only against itself
    # and reclassify every store-dead line as network-dead.
    candidates = dead_rows(m)
    if store_id:
        candidates = candidates[candidates.store_id == store_id]
    store_dead = candidates[candidates.dead_kind == "store"].sort_values("stock_value_inr", ascending=False)
    network_dead = candidates[candidates.dead_kind == "network"].sort_values("stock_value_inr", ascending=False)
    names = _store_names()

    def rows(df):
        r = _records(df, {
            "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
            "store_id": "storeId",
            "days_since_last_sale": "daysOnShelf", "qty_on_hand": "onHand", "stock_value_inr": "invValue",
            "vel30": "storeVel30", "netVel30": "networkVel30", "is_perishable": "isPerishable",
        })
        for row, orig in zip(r, df.itertuples()):
            row["storeName"] = names.get(orig.store_id, orig.store_id)
        return r

    return {
        "date": latest,
        "storeDead": {"rows": rows(store_dead), "value": float(store_dead.stock_value_inr.sum())},
        "networkDead": {"rows": rows(network_dead), "value": float(network_dead.stock_value_inr.sum())},
    }


def return_exposure_rows() -> pd.DataFrame:
    """Return-driven inventory exposure, one row per SKU — the shared predicate
    for both the board card and the return_exposure_value registry metric (one
    computation, never two).

    Ties fact_returns' reverse-logistics economics (web channel — PilotStore has
    no order-line-level fact for physical stores, same scope fact_returns
    itself carries) to the SAME SKU's current on-hand capital, read off THIS
    module's own `_inventory_base()` frame (physical network, latest
    snapshot) — never a second read/join of inventory_snapshot.

    Two facets in one number, matching how the founder framed the ask:
      - refund_value_inr: cash paid out on this SKU's returns, trailing
        RETURN_EXPOSURE_WINDOW_DAYS days — a margin hit regardless of what
        happens to the stock (the "high returns" type).
      - restock_value_inr: of THOSE returns, the ones disposed 'restock' go
        back onto the shelf rather than exiting the system (unlike
        writeoff/rtv, which leave inventory for good) — valued at the SKU's
        own current unit cost. A SKU whose restock_rate_pct clears
        RETURN_EXPOSURE_STUCK_RESTOCK_FLOOR_PCT is flagged `stuck`: a
        disproportionate share of what customers send back is cycling right
        back into stock instead of being resolved (the "stuck" type).
    exposure_inr sums both — never the same rupee twice, since one is money
    already out the door and the other is capital sitting in the warehouse.

    KNOWN LIMITATION (guideline 1.3): this cannot be the strict "dead stock"
    predicate (`dead_rows`, which requires 60+/30+ days since last sale) —
    structurally, a SKU with a return in the trailing window necessarily sold
    recently, so it can never also be "dead" by that definition. `stuck` here
    reads the disposition mix directly instead: capital that came back
    through the returns pipe and stayed, not a claim that any specific
    on-hand unit today is the one that was returned (the ledger tracks
    disposition, not unit identity through to the current snapshot).
    """
    m, _ = _inventory_base()

    latest_return = _returns_latest_date()
    start = (Date.fromisoformat(latest_return) - pd.Timedelta(days=RETURN_EXPOSURE_WINDOW_DAYS - 1).to_pytimedelta()).isoformat()
    by_sku = _returns_window_by_sku(start, latest_return)
    by_sku["restock_rate_pct"] = (by_sku.restock_qty / by_sku.returned_qty * 100).round(1)

    # fact_order_line is 620,705 rows / 89 MB in pandas, and this is the only
    # thing the Inventory board ever wanted from it: units ordered per SKU in
    # the return window. One sum, not a decode.
    sold = _ordered_qty_by_sku(start, latest_return)
    by_sku = by_sku.merge(sold, on="sku_id", how="left")
    by_sku["return_rate_pct"] = (by_sku.returned_qty / by_sku.sold_qty_28d.replace(0, pd.NA) * 100).round(1)

    # SKU meta + network on-hand value + a qty-weighted unit cost, all off the
    # SAME frame every other Inventory & Cash tile reads.
    meta = m.groupby("sku_id", as_index=False).agg(
        sku_name=("sku_name", "first"), category=("category", "first"),
        image_path=("image_path", "first"), is_perishable=("is_perishable", "first"),
    )

    def _stock(g: pd.DataFrame) -> pd.Series:
        on_hand = g.qty_on_hand.sum()
        weighted_cost = (g.unit_cost * g.qty_on_hand).sum() / on_hand if on_hand > 0 else g.unit_cost.mean()
        return pd.Series({"on_hand_qty": on_hand, "on_hand_value_inr": g.stock_value_inr.sum(), "unit_cost": weighted_cost})

    stock = (
        m.groupby("sku_id").apply(_stock, include_groups=False).reset_index()
        if len(m)
        # No stocking location (a brand whose data holds no stock): every SKU
        # reads 0 on hand below rather than failing on a column-less frame.
        else pd.DataFrame(columns=["sku_id", "on_hand_qty", "on_hand_value_inr", "unit_cost"])
    )

    out = by_sku.merge(meta, on="sku_id", how="left").merge(stock, on="sku_id", how="left")
    for col in ("on_hand_qty", "on_hand_value_inr", "unit_cost"):
        out[col] = out[col].fillna(0.0)
    out["restock_value_inr"] = (out.restock_qty * out.unit_cost).round(0)
    out["exposure_inr"] = out.refund_value_inr + out.restock_value_inr
    out["stuck"] = out.restock_rate_pct >= RETURN_EXPOSURE_STUCK_RESTOCK_FLOOR_PCT
    return out.sort_values("exposure_inr", ascending=False)


def _median_return_rate_pct() -> float:
    """The comparison a "high-return SKU" line is read against (guideline §1.1:
    a number never prints without what it should have been): the median
    return rate across every SKU that had a return in the window. Not a
    catalogue-wide rate — SKUs with zero returns are not in this frame."""
    df = return_exposure_rows()
    rates = df.return_rate_pct.dropna() if len(df) else df
    return float(rates.median()) if len(rates) else 0.0


@inv_router.get("/return-exposure")
@heavy
def v3_inventory_return_exposure():
    """Card — returns tying up capital. Ranked SKU list combining refund cost
    (the "high returns" type) with the rupee value of returns that went back
    onto the shelf rather than exiting the system (the "stuck" type), per
    Abhishek's framing: one tile, not one per return-type."""
    df = return_exposure_rows()
    rows = _records(df, {
        "sku_id": "skuId", "sku_name": "name", "category": "category", "image_path": "image",
        "is_perishable": "isPerishable", "returned_qty": "returnedQty", "return_events": "returnEvents",
        "return_rate_pct": "returnRatePct", "refund_value_inr": "refundValueInr",
        "restock_qty": "restockQty", "restock_rate_pct": "restockRatePct", "restock_value_inr": "restockValueInr",
        "on_hand_qty": "onHandQty", "on_hand_value_inr": "onHandValueInr",
        "exposure_inr": "exposureInr", "stuck": "stuck",
    })
    return {
        "windowDays": RETURN_EXPOSURE_WINDOW_DAYS,
        "rows": rows,
        "total": len(rows),
        "totalExposureInr": float(df.exposure_inr.sum()) if len(df) else 0.0,
        "gaps": [
            "Returns are web-channel only (fact_returns' own scope) but on-hand value is network-wide across physical stores for the same SKU — PilotStore has no per-channel stock split, so this reads the shared catalogue, not web-channel stock specifically.",
            "'Stuck' means a SKU's returns disproportionately come back to shelf (restock) rather than exiting via writeoff/RTV — not that the specific on-hand units today are traceably the same ones customers returned.",
        ],
    }


@inv_router.get("/index")
@heavy
def v3_inventory_index(sales_window: int = Query(7, alias="salesWindow")):
    """Card 8 — inventory-to-sales index by category. salesWindow ∈ {7,15,30},
    default 7 — the picker changes the SALES side of the index, not stock."""
    if sales_window not in (7, 15, 30):
        raise HTTPException(status_code=400, detail="salesWindow must be 7, 15 or 30")
    m, latest = _inventory_base()
    sku = _cache.get("dim_sku")
    sku = sku[sku.is_current.astype(bool)][["sku_id", "category"]].drop_duplicates("sku_id")
    phys = _phys_store_ids()

    sales_w = _sales_window_by_sku(latest, sales_window, phys).merge(sku, on="sku_id", how="left")
    sales_by_cat = sales_w.groupby("category", as_index=False).agg(
        net_sales_inr=("net_sales_inr", "sum"), cogs_inr=("cogs_inr", "sum"),
    )

    inv_by_cat = (
        m.groupby("category", as_index=False)
        .agg(stock_value_inr=("stock_value_inr", "sum"), vel30=("vel30", "sum"))
    )
    idx = inv_by_cat.merge(sales_by_cat, on="category", how="left")
    idx["net_sales_inr"] = idx.net_sales_inr.fillna(0.0)
    idx["cogs_inr"] = idx.cogs_inr.fillna(0.0)
    # Days of cover per category, on the SAME sales window as the index —
    # so a reader can go from "over-stocked" straight to "how many days".
    idx["days_cover"] = (idx.stock_value_inr / (idx.cogs_inr / sales_window)).where(idx.cogs_inr > 0, None)
    inv_total = idx.stock_value_inr.sum()
    sales_total = idx.net_sales_inr.sum()
    idx["inv_share_pct"] = idx.stock_value_inr / inv_total * 100 if inv_total else 0.0
    idx["sales_share_pct"] = idx.net_sales_inr / sales_total * 100 if sales_total else 0.0
    idx["index"] = (idx.inv_share_pct / idx.sales_share_pct.replace(0, pd.NA) * 100).astype(float)
    idx["verdict"] = idx["index"].apply(
        lambda v: "over-stocked" if pd.notna(v) and v > 100 + INDEX_BAND_PCT
        else ("under-stocked" if pd.notna(v) and v < 100 - INDEX_BAND_PCT else "in line")
    )
    idx = idx.sort_values("stock_value_inr", ascending=False)

    return {
        "date": latest, "salesWindowDays": sales_window, "bandPct": INDEX_BAND_PCT,
        "rows": _records(idx, {
            "category": "category", "inv_share_pct": "invSharePct", "sales_share_pct": "salesSharePct",
            "index": "index", "verdict": "verdict", "days_cover": "daysCover",
        }),
    }


def _period_scorecard_row(inv_p: pd.DataFrame, ssd_p: pd.DataFrame, m_now: pd.DataFrame, label: str, start: str, end: str) -> dict:
    """One scorecard row (a week or a month) — stock-out rate, frozen %, aged %,
    days of cover, GMROI. Stock-out rate and aged % need a snapshot; GMROI and
    days-of-cover need the period's sales — the two data shapes this metric
    set spans are why this helper takes both.

    `inv_p` / `ssd_p` are `_snapshot_sku_day_window` / `_sales_sku_day_window`
    frames: the physical network rolled up to (day, SKU), with the per-row
    predicates (aged, on-hand) already carried as their own value columns. The
    numbers below are the same sums they always were, one grain up.
    """
    inv_win = inv_p[(inv_p.snapshot_date >= start) & (inv_p.snapshot_date <= end)]
    ssd_win = ssd_p[(ssd_p.date >= start) & (ssd_p.date <= end)]
    if inv_win.empty:
        return {"label": label, "from": start, "to": end}
    last_snap = inv_win[inv_win.snapshot_date == inv_win.snapshot_date.max()]
    avg_inv = inv_win.groupby("snapshot_date").stock_value_inr.sum().mean()
    n_days = ssd_win.date.nunique() or 1
    cogs = float(ssd_win.cogs_inr.sum())
    net_sales = float(ssd_win.net_sales_inr.sum())
    margin = net_sales - cogs
    daily_cogs = cogs / n_days
    days_cover = avg_inv / daily_cogs if daily_cogs else None
    turns = (cogs * (365 / n_days)) / avg_inv if avg_inv else None
    gmroi = (margin * (365 / n_days)) / avg_inv if avg_inv else None
    aged_val = float(last_snap.aged_value_inr.sum())
    aged_pct = aged_val / last_snap.stock_value_inr.sum() * 100 if last_snap.stock_value_inr.sum() else None
    live_val = float(last_snap.live_value_inr.sum())
    avg_stock_age_days = float(last_snap.age_weighted_inr.sum() / live_val) if live_val else None

    # Stock-out rate: share of ranged×selling SKU-store pairs at zero, on the period's last day.
    last_day = ssd_win.date.max() if not ssd_win.empty else None
    stockout_rate = None
    if last_day:
        gated = m_now  # latest-only proxy; see gap note in the endpoint docstring
        n_ranged = int((gated.vel7 > STOCKOUT_MIN_VELOCITY).sum())
        n_out = int(((gated.vel7 > STOCKOUT_MIN_VELOCITY) & (gated.qty_on_hand == 0)).sum())
        stockout_rate = n_out / n_ranged * 100 if n_ranged else None

    return {
        "label": label, "from": start, "to": end,
        "stockoutRatePct": stockout_rate, "frozenCapitalPct": aged_pct, "agedPct": aged_pct,
        "daysCover": days_cover, "gmroi": gmroi, "turns": turns,
        "avgStockAgeDays": avg_stock_age_days,
    }


@inv_router.get("/scorecard")
@heavy
def v3_inventory_scorecard():
    """Card 3 — working-capital goals. Last 3 weeks + last 2 month-closes +
    a Target row. Colour only on a miss (frontend decides against targets
    below)."""
    m, latest = _inventory_base()
    phys = _phys_store_ids()

    latest_ts = pd.Timestamp(latest)
    all_months = _snapshot_months(phys)[-3:]
    # Only the last three weeks and the last three months are ever read, so
    # that — not the whole 540-day fact — is what the two frames cover.
    window_start = min((latest_ts - pd.Timedelta(days=20)).date().isoformat(),
                       f"{all_months[0]}-01" if all_months else latest)
    inv_p = _snapshot_sku_day_window(phys, window_start, None)
    ssd_p = _sales_sku_day_window(phys, window_start, None)

    weeks = []
    for k in range(3):
        end = (latest_ts - pd.Timedelta(days=7 * k)).date().isoformat()
        start = (latest_ts - pd.Timedelta(days=7 * k + 6)).date().isoformat()
        weeks.append(_period_scorecard_row(inv_p, ssd_p, m, f"Week of {start}", start, end))
    weeks.reverse()

    months = []
    for mo in all_months:
        mstart = f"{mo}-01"
        mend = min(latest, (pd.Timestamp(mstart) + pd.offsets.MonthEnd(0)).date().isoformat())
        months.append(_period_scorecard_row(inv_p, ssd_p, m, mo, mstart, mend))

    return {
        "date": latest,
        "weeks": weeks,
        "months": months,
        "targets": dict(_tgt().scorecard),
        "gaps": [
            "Stock-out rate is read off the latest snapshot for every period shown, not each period's own "
            "close — a true trailing stock-out rate needs a daily ranged/selling flag we do not persist yet.",
        ],
    }


@inv_router.get("/ageing-gmroi")
@heavy
def v3_inventory_ageing_gmroi(category: str | None = Query(None)):
    """Card 9 — ageing, turns & GMROI monthly snapshot. Metrics as rows,
    months as columns (current running + up to 2 closed + Target)."""
    _ensure_targets_loaded()
    sku = _cache.get("dim_sku")
    sku = sku[sku.is_current.astype(bool)][["sku_id", "category"]].drop_duplicates("sku_id")
    phys = _phys_store_ids()
    # Running month first, then the closed months descending (most recent
    # close next to the running month, oldest last) — a reader wants "where
    # are we now" before "how did we get here".
    all_months = _snapshot_months(phys)[-3:][::-1]
    # Only these three months are ever read; the frames start at the oldest of
    # them rather than at the fact's first day (540 snapshot days).
    window_start = f"{all_months[-1]}-01" if all_months else None
    inv_p = _snapshot_sku_day_window(phys, window_start, None)
    ssd_p = _sales_sku_day_window(phys, window_start, None).merge(sku, on="sku_id", how="left")
    if category:
        sku_ids = sku[sku.category == category].sku_id
        inv_p = inv_p[inv_p.sku_id.isin(sku_ids)]
        ssd_p = ssd_p[ssd_p.category == category]

    latest = _sales_latest_date()
    inv_p = inv_p.assign(month=inv_p.snapshot_date.str.slice(0, 7))
    ssd_p = ssd_p.assign(month=ssd_p.date.str.slice(0, 7))

    cols = []
    for mo in all_months:
        inv_m = inv_p[inv_p.month == mo]
        ssd_m = ssd_p[ssd_p.month == mo]
        avg_inv = float(inv_m.groupby("snapshot_date").stock_value_inr.sum().mean())
        n_days = ssd_m.date.nunique() or 1
        cogs = float(ssd_m.cogs_inr.sum())
        net_sales = float(ssd_m.net_sales_inr.sum())
        margin = net_sales - cogs
        last_snap = inv_m[inv_m.snapshot_date == inv_m.snapshot_date.max()]
        aged_val = float(last_snap.aged_value_inr.sum())
        aged_pct = aged_val / float(last_snap.stock_value_inr.sum()) * 100 if len(last_snap) else None
        # Aged-but-still-selling — read aged value alongside velocity, per guideline.
        sold_in_month = ssd_m.groupby("sku_id").units.sum()[lambda s: s > 0].index
        still_selling_val = float(last_snap[last_snap.sku_id.isin(sold_in_month)].aged_value_inr.sum())
        cols.append({
            "month": mo, "running": mo == latest[:7],
            "inventoryInr": avg_inv,
            "daysCover": avg_inv / (cogs / n_days) if cogs else None,
            "agedPct": aged_pct,
            "agedValueInr": aged_val,
            "agedStillSellingInr": still_selling_val,
            "turns": (cogs * (365 / n_days)) / avg_inv if avg_inv else None,
            "gmroi": (margin * (365 / n_days)) / avg_inv if avg_inv else None,
        })

    # Per-category breakdown for each month — the card's collapsible drill.
    # Same metrics as the snapshot, split by category, so a bad month rolls
    # up to the category that caused it. Keyed by month; the frontend's month
    # picker chooses which to show (defaulting to the most recent CLOSED month).
    cats_by_month: dict[str, list[dict]] = {}
    for mo in all_months:
        inv_m = inv_p[inv_p.month == mo]
        ssd_m = ssd_p[ssd_p.month == mo]
        n_days = ssd_m.date.nunique() or 1
        last_snap = inv_m[inv_m.snapshot_date == inv_m.snapshot_date.max()]
        cat_rows = []
        for cat in sorted(inv_m.merge(sku, on="sku_id", how="left").category.dropna().unique()):
            cat_sku_ids = set(sku[sku.category == cat].sku_id)
            inv_c = inv_m[inv_m.sku_id.isin(cat_sku_ids)]
            ssd_c = ssd_m[ssd_m.category == cat] if "category" in ssd_m.columns else ssd_m[ssd_m.sku_id.isin(cat_sku_ids)]
            snap_c = last_snap[last_snap.sku_id.isin(cat_sku_ids)]
            avg_inv_c = float(inv_c.groupby("snapshot_date").stock_value_inr.sum().mean()) if len(inv_c) else 0.0
            cogs_c = float(ssd_c.cogs_inr.sum())
            margin_c = float(ssd_c.net_sales_inr.sum()) - cogs_c
            aged_c = float(snap_c.aged_value_inr.sum())
            snap_c_val = float(snap_c.stock_value_inr.sum())
            cat_rows.append({
                "category": cat,
                "inventoryInr": avg_inv_c,
                "turns": (cogs_c * (365 / n_days)) / avg_inv_c if avg_inv_c else None,
                "gmroi": (margin_c * (365 / n_days)) / avg_inv_c if avg_inv_c else None,
                "daysCover": avg_inv_c / (cogs_c / n_days) if cogs_c else None,
                "agedPct": aged_c / snap_c_val * 100 if snap_c_val else None,
            })
        cats_by_month[mo] = sorted(cat_rows, key=lambda r: r["inventoryInr"], reverse=True)

    return {
        "date": latest, "category": category,
        "months": cols,
        "categoriesByMonth": cats_by_month,
        "targets": {
            "daysCover": _tgt().scorecard["daysCover"],
            "agedPct": _tgt().scorecard["agedPct"],
            "gmroi": _tgt().scorecard["gmroi"],
            "turns": 2.5,
        },
    }


@inv_router.get("/summary")
@heavy
def v3_inventory_summary(limit: int = Query(6, ge=1, le=20)):
    """Card 2 — "What needs you today". Ranked by size of the gap, daily
    bleed first. NOTE: the mockup's Acknowledge/Done/Incorrect/Snooze status
    chips are stateful (must persist per user until the gap closes) and are
    not built here — this endpoint returns the ranked read only. Named gap,
    not a silent omission."""
    m, latest = _inventory_base()
    names = _store_names()
    items = []

    outs = m[(m.qty_on_hand == 0) & (m.vel15 > STOCKOUT_MIN_VELOCITY)].copy()
    outs["riskPerDayInr"] = outs.vel15 * outs.list_price
    # skuName / storeName / fromStoreName / toStoreName are ADDITIVE keys
    # (4-Sep): the api-server's actions-across-boards scan needs the entity
    # an item is about without parsing the headline. The board tile ignores
    # them. A snapshot materialized before this change lacks them; the scan
    # falls back to the headline patterns above, so keep those stable too.
    # skuId / storeId / fromStoreId / toStoreId (also 4-Sep, HANDOFF §18.3)
    # are the STABLE identifiers the scan merges on across providers —
    # sku_name is not unique (three current SKUs share "Belly Pot Candle -
    # Pink"), so the name keys above are display only.
    for r in outs.sort_values("riskPerDayInr", ascending=False).head(3).itertuples():
        items.append({
            "kind": "stockout",
            "headline": f"{r.sku_name} is out at {names.get(r.store_id, r.store_id)}",
            "line": f"About {_inr_short(r.riskPerDayInr)} of sales lost each day it stays empty, at the rate it was selling.",
            "action": "Move stock from a store that is not selling it, or raise a PO.",
            "impactInr": float(r.riskPerDayInr),
            "skuId": r.sku_id,
            "skuName": r.sku_name,
            "storeId": r.store_id,
            "storeName": names.get(r.store_id, r.store_id),
        })

    transfers = _compute_transfers(m)
    for r in transfers.head(2).itertuples():
        items.append({
            "kind": "transfer",
            "headline": f"{r.sku_name}: move {r.units} units, {names.get(r.from_store_id, r.from_store_id)} → {names.get(r.to_store_id, r.to_store_id)}",
            "line": f"Moving it adds about {_inr_short(r.value_released_inr)} of profit, with no new buying.",
            "action": "Raise the transfer.",
            "impactInr": float(r.value_released_inr),
            "skuId": r.sku_id,
            "skuName": r.sku_name,
            "fromStoreId": r.from_store_id,
            "fromStoreName": names.get(r.from_store_id, r.from_store_id),
            "toStoreId": r.to_store_id,
            "toStoreName": names.get(r.to_store_id, r.to_store_id),
        })

    net_vel = m.groupby("sku_id").vel30.sum()
    dead = m[(m.qty_on_hand > 0) & (m.days_since_last_sale >= m.dead_floor)].copy()
    dead["networkVel30"] = dead.sku_id.map(net_vel)
    dead = dead[dead.networkVel30 < DEAD_NETWORK_VELOCITY_FLOOR]
    for r in dead.sort_values("stock_value_inr", ascending=False).head(2).itertuples():
        items.append({
            "kind": "dead-stock",
            "headline": f"{r.sku_name} at {names.get(r.store_id, r.store_id)} is dead network-wide",
            "line": f"{_inr_short(r.stock_value_inr)} of stock sitting unsold. No sale here for {int(r.days_since_last_sale)} days, and no other store is selling it either.",
            "action": f"Mark it down at {names.get(r.store_id, r.store_id)} this week, or stop the line.",
            "impactInr": float(r.stock_value_inr),
            "skuId": r.sku_id,
            "skuName": r.sku_name,
            "storeId": r.store_id,
            "storeName": names.get(r.store_id, r.store_id),
        })

    exposure = return_exposure_rows()
    for r in exposure.head(2).itertuples():
        if r.stuck:
            headline = f"{r.sku_name} returns are piling back into stock"
            line = f"In the last {RETURN_EXPOSURE_WINDOW_DAYS} days, {_inr_short(r.refund_value_inr)} was refunded and {_inr_short(r.restock_value_inr)} of returns went back into stock ({r.restock_rate_pct:.0f}% of returns)."
            action = "Check why people return it (quality, fit, listing) before you reorder. Mark down or bundle the returned units."
        else:
            headline = f"{r.sku_name} is a high-return SKU"
            # The ₹ printed is the one the item is ranked by (exposure = refunded +
            # restocked), so the row and its rank never disagree (5-Sep).
            line = f"{_inr_short(r.exposure_inr)} at stake in the last {RETURN_EXPOSURE_WINDOW_DAYS} days, {_inr_short(r.refund_value_inr)} of it refunded. {r.return_rate_pct if pd.notna(r.return_rate_pct) else 0:.0f}% of units sold come back, against {_median_return_rate_pct():.0f}% for a typical product with returns."
            action = "Check the return reasons (quality, fit, listing) before the next reorder."
        items.append({
            "kind": "return-exposure",
            "headline": headline,
            "line": line,
            "action": action,
            "impactInr": float(r.exposure_inr),
            "skuId": r.sku_id,
            "skuName": r.sku_name,
        })

    items.sort(key=lambda i: i["impactInr"], reverse=True)
    items = items[:limit]
    return {
        "date": latest,
        "items": items,
        "empty": len(items) == 0,
        "gaps": [
            "Acknowledge / Done / Incorrect / Snooze status per item is not persisted yet — every load re-ranks from scratch.",
        ],
    }
