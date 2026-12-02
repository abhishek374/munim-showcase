"""
sameWeekdayWindowDays / baselineWindow on a table whose date column is a
DATE (fact_order_line.order_date, a date32 Parquet column) rather than the
ISO strings agg_trading_day.date and every _V3Cache-normalised column carry.

Before 7-Sep the pandas body compared the raw column against an ISO string
(`df[dcol] >= "2026-08-07"`), which raises
    TypeError: '>=' not supported between instances of 'datetime.date' and 'str'
so every baselineWindow call — i.e. every RCA over a fact_order_line metric,
since metric-tool.ts withBaselineWindow adds baselineWindow to each simple
spec — 500'd. `_run_baseline_window` also hard-coded preAggregate.groupBy to
"date", which 400'd on any v3 fact whose day column has another name.

The fix moved: it is now `metric_sql._day_expr`, one `substr(CAST(col AS
VARCHAR), 1, 10)` that means the same thing for a DATE, a TIMESTAMP and a
string. The test moved with it. It used to monkeypatch `main._metric_table_df`
with a synthetic frame — there is no `_metric_table_df` any more, and a
fixture that feeds the executor a pandas frame would be testing a path that
does not exist. So the synthetic table is written to a real Parquet file
instead, once with a date32 column and once with a VARCHAR one, and pointed
at through `v3._v3_path`. The claim is unchanged: identical data, identical
number, whichever type the day column has.
"""
from __future__ import annotations

import datetime
import os
import sys

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import main  # noqa: E402
import v3  # noqa: E402

TABLE = "fake_fact_order_line"
DCOL = "order_date"
AS_OF = "2026-09-04"  # a Friday


def _rows():
    """Two rows per day from 2026-07-25 to 2026-09-04 so preAggregate (the
    per-day collapse) actually matters; daily totals are all distinct so
    the weekday median is a non-trivial check."""
    days = pd.date_range("2026-07-25", AS_OF, freq="D")
    out = []
    for i, d in enumerate(days):
        out.append((d.date(), float(i * 10)))
        out.append((d.date(), float(i * 10 + 1)))
    return out


def _write(path, as_date: bool):
    rows = _rows()
    day = ([d for d, _ in rows] if as_date
           else [d.isoformat() for d, _ in rows])
    table = pa.table({
        DCOL: pa.array(day, type=pa.date32() if as_date else pa.string()),
        "net_sales_inr": pa.array([v for _, v in rows], type=pa.float64()),
    })
    pq.write_table(table, path)
    return pd.DataFrame(rows, columns=[DCOL, "net_sales_inr"])


def _expected_same_weekday_median(df: pd.DataFrame, as_of: str, window_days: int = 28) -> float:
    """The rule the compiler implements: dates in [as_of - window, as_of),
    same weekday as as_of, per-day SUM, then MEDIAN across those days."""
    days = df[DCOL].astype(str)
    as_of_d = datetime.date.fromisoformat(as_of)
    start = (as_of_d - datetime.timedelta(days=window_days)).isoformat()
    window = df[(days >= start) & (days < as_of)]
    daily = window.groupby(window[DCOL].astype(str))["net_sales_inr"].sum()
    same_wd = daily[[datetime.date.fromisoformat(d).weekday() == as_of_d.weekday() for d in daily.index]]
    assert len(same_wd) == 4, same_wd
    return float(same_wd.median())


@pytest.fixture
def fake_table(monkeypatch, tmp_path):
    """Point `TABLE` at a real Parquet file the engine can read."""
    original = v3._v3_path
    counter = {"n": 0}

    def install(as_date: bool) -> pd.DataFrame:
        counter["n"] += 1
        path = tmp_path / f"{TABLE}-{counter['n']}.parquet"
        df = _write(path, as_date)
        monkeypatch.setattr(v3, "_v3_path", lambda t: path if t == TABLE else original(t))
        monkeypatch.setitem(main.METRIC_DATE_COLUMNS, TABLE, DCOL)
        # Keep the occasion-date exclusion out of the picture: the synthetic
        # window may overlap real dim_date peak/post dates.
        monkeypatch.setattr(main, "_EXCLUDED_OCCASION_DATES_CACHE", set())
        return df

    return install


SW_SPEC = {
    "kind": "simple", "table": TABLE, "column": "net_sales_inr",
    "aggregation": "MEDIAN",
    "preAggregate": {"groupBy": [DCOL], "aggregation": "SUM"},
    "sameWeekdayWindowDays": 28,
}


def test_same_weekday_window_on_date_object_column(fake_table):
    df = fake_table(as_date=True)
    got = main._run_simple(SW_SPEC, [], [], {"end": AS_OF}, strict_filters=True)
    assert got == _expected_same_weekday_median(df, AS_OF)


def test_same_weekday_window_string_and_date_columns_agree(fake_table):
    """A string-dated table (agg_trading_day etc.) and a DATE-typed one must
    produce the identical number for the identical data."""
    df = fake_table(as_date=False)
    as_strings = main._run_simple(SW_SPEC, [], [], {"end": AS_OF}, strict_filters=True)
    fake_table(as_date=True)
    as_dates = main._run_simple(SW_SPEC, [], [], {"end": AS_OF}, strict_filters=True)
    assert as_strings == as_dates == _expected_same_weekday_median(df, AS_OF)


def test_baseline_window_on_date_object_column(fake_table):
    """The exact shape Ask's withBaselineWindow / rca-engine sends for a
    fact_order_line metric: a plain SUM spec plus baselineWindow, no
    preAggregate — _run_baseline_window injects sameWeekdayWindowDays and a
    per-day collapse on the table's OWN date column."""
    df = fake_table(as_date=True)
    spec = {"kind": "simple", "table": TABLE, "column": "net_sales_inr",
            "aggregation": "SUM", "baselineWindow": 7}
    got = main._run_baseline_window(spec, [], {"lastNDays": 7}, strict_filters=True)
    as_of = datetime.date.fromisoformat(AS_OF)
    expected = sum(
        _expected_same_weekday_median(df, (as_of - datetime.timedelta(days=i)).isoformat())
        for i in range(7)
    )
    assert got == pytest.approx(expected)
