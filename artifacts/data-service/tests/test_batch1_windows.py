"""Ask batch-1 fixes, data-service half (5-Oct-2026, PilotStore, data to 1 Oct).

1. a13: a relative window ends on the tenant's latest data day, not on the
   table's own last row (fact_returns ended 30 Sep, so "the last 30 days" read
   1-30 Sep). date_window.anchor_day.
2. f03: {"mtd": true, "minDays": 7} reads the last complete month when the
   current month has fewer than 7 days, and window_meta says so.
3. a18: the `week_7d` dimension — 7-day blocks ending on the window's end.
4. a08: sales_category_day keeps paisa (category rows were ₹1-3 off).

    python -m pytest tests/test_batch1_windows.py -q
"""
import sys
from pathlib import Path

import duckdb
import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import date_window  # noqa: E402
from date_window import anchor_day, resolve_window, window_meta  # noqa: E402


@pytest.fixture
def edge():
    """Install a tenant data edge for the test, then clear it."""
    def install(day):
        date_window.set_data_edge_provider(lambda: day)
    yield install
    date_window.set_data_edge_provider(None)


# ── 1. the anchor ────────────────────────────────────────────────────────────

def test_a13_returns_window_ends_on_the_latest_data_day(edge):
    edge("2026-10-01")
    # fact_returns' last row is 30 Sep; the business's last data day is 1 Oct
    anchor = anchor_day("2026-09-30")
    assert anchor == "2026-10-01"
    assert resolve_window(anchor, {"lastNDays": 30}) == ("2026-09-02", "2026-10-01")


def test_anchor_keeps_a_table_ahead_of_the_edge_or_far_behind_it(edge):
    edge("2026-10-01")
    assert anchor_day("2026-10-31") == "2026-10-31"     # a forecast runs ahead
    assert anchor_day("2026-10-02") == "2026-10-02"     # next morning's snapshot
    assert anchor_day("2026-10-01") == "2026-10-01"
    assert anchor_day("2026-09-17") == "2026-10-01"     # 14 days behind: quiet, anchored
    assert anchor_day("2026-09-16") == "2026-09-16"     # 15 days behind: a stale source
    assert anchor_day(None) is None


def test_no_edge_provider_changes_nothing():
    date_window.set_data_edge_provider(None)
    assert anchor_day("2026-09-30") == "2026-09-30"


# ── 2. "this month" with fewer than 7 days of data ───────────────────────────

def test_f03_this_month_on_day_one_is_the_last_full_month():
    dr = {"mtd": True, "minDays": 7}
    assert resolve_window("2026-10-01", dr) == ("2026-09-01", "2026-09-30")
    meta = window_meta("2026-10-01", dr)
    assert meta["start"] == "2026-09-01" and meta["end"] == "2026-09-30"
    assert meta["shiftedFromMtd"] == {"month": "2026-10", "days": 1, "latest": "2026-10-01"}


def test_this_month_with_seven_days_is_month_to_date():
    dr = {"mtd": True, "minDays": 7}
    assert resolve_window("2026-10-07", dr) == ("2026-10-01", "2026-10-07")
    assert "shiftedFromMtd" not in window_meta("2026-10-07", dr)
    # plain mtd is unchanged (boards)
    assert resolve_window("2026-10-01", {"mtd": True}) == ("2026-10-01", "2026-10-01")


def test_min_days_needs_mtd():
    with pytest.raises(date_window.DateRangeError):
        date_window.normalize_date_range({"lastNDays": 7, "minDays": 7})


# ── 3. week_7d: 7-day blocks ending on the window's end ──────────────────────

def test_a18_four_weeks_are_four_full_blocks_ending_on_the_latest_day(edge, monkeypatch):
    import engine
    import metric_sql

    edge("2026-10-01")
    days = pd.date_range("2026-08-20", "2026-10-01", freq="D")
    con = duckdb.connect()
    df = pd.DataFrame({"date": days.strftime("%Y-%m-%d"), "net_sales_inr": 100.0})
    con.register("t_df", df)
    monkeypatch.setattr(engine, "run_sql", lambda sql, params=None: con.execute(sql, params or []).df())

    class P:
        join_cols: dict = {}
        src = "t_df"

    expr = metric_sql._week_7d_expr(P(), "date", {"lastNDays": 28})
    out = con.execute(
        f"SELECT {expr.replace(metric_sql._q('date'), 'date')} AS wk, count(*) AS n, sum(net_sales_inr) AS v "
        f"FROM t_df WHERE date BETWEEN '2026-09-04' AND '2026-10-01' GROUP BY 1 ORDER BY 1").df()
    assert out["wk"].tolist() == ["2026-09-10", "2026-09-17", "2026-09-24", "2026-10-01"]
    assert out["n"].tolist() == [7, 7, 7, 7]


# ── 4. a08: category rows carry paisa ────────────────────────────────────────

def test_a08_category_rows_sum_paisa_not_rupees(monkeypatch, tmp_path):
    import sql_reduce
    import v3

    # Bottle sells ₹2,864.14 on each of 30 days in two SKUs (₹1,432.07 each):
    # rounding each (day, store, category) row to the rupee loses ₹0.14 a day.
    days = pd.date_range("2026-09-02", "2026-10-01", freq="D").date
    rows = [{"date": d, "store_id": "web", "sku_id": sku, "units": 1, "gross_sales_inr": 1432.07,
             "discount_inr": 0.0, "net_sales_inr": 1432.07, "cogs_inr": 0.0}
            for d in days for sku in ("b1", "b2")]
    path = tmp_path / "sales_sku_day.parquet"
    pd.DataFrame(rows).to_parquet(path)
    monkeypatch.setattr(sql_reduce, "sources", lambda tables: [f"'{path.as_posix()}'"])

    sku = pd.DataFrame({"sku_id": ["b1", "b2"], "category": ["Bottle", "Bottle"], "is_current": [True, True]})
    store = pd.DataFrame({"store_id": ["web"], "store_name": ["Online"], "is_current": [True]})

    class FakeCache:
        def get(self, name):
            return {"dim_sku": sku, "dim_store": store}[name]

    monkeypatch.setattr(v3, "_cache", FakeCache())
    out = v3._build_sales_category_day()
    assert round(out["net_sales_inr"].sum(), 2) == round(2864.14 * 30, 2)  # 85,924.20, not 85,920
    assert out["net_sales_inr"].iloc[0] == pytest.approx(2864.14)
