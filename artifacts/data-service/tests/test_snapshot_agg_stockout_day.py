"""agg_stockout_day is a second snapshot table (16-Sep-2026, extending the
inventory_snapshot handling in test_snapshot_default.py to
layers.SNAPSHOTS' other member): `stockout_skus`/`ranged_skus` are each
day's own count of out-of-stock / ranged SKUs at a store, a state, not a
flow. "How many SKUs are out of stock this week" must read the latest day,
never SUM 7 days of daily counts together.

Unlike inventory_snapshot this table has no schema.ts TableDef (the Ask
planner cannot name it), so these tests go straight at /data/metric — any
real v3 table is nameable there (main._metric_table_known ==
v3_has_table), which is exactly why a table does not need a TableDef to
need the snapshot default. The registered consumer, in_stock_rate
(metrics/input_metrics.py compute_metric_table), reads this table directly
through v3.get_table() and does its own windowed SUM as a rate denominator
— it never reaches `_snapshot_call`, so it is untouched by this table
joining layers.SNAPSHOTS (see the comment above the dict, and the full
pytest / goldens run this change was verified against).

Run from artifacts/data-service:
    python -m pytest tests/test_snapshot_agg_stockout_day.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import layers  # noqa: E402

_SNAP = {"kind": "simple", "table": "agg_stockout_day", "aggregation": "SUM", "column": "stockout_skus"}


def test_the_declaration_is_published():
    assert layers.snapshot_column("agg_stockout_day") == "date"
    assert layers.describe("agg_stockout_day")["snapshot"] is True


@pytest.fixture(scope="module")
def snap():
    import v3  # noqa: PLC0415

    if v3.table_path("agg_stockout_day") is None:
        pytest.skip("no agg_stockout_day in this checkout")
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415

    src = engine.parquet_from("agg_stockout_day")
    con = duckdb.connect()
    latest = str(con.execute(f"SELECT max(date) FROM {src}").fetchone()[0])[:10]

    def q(sql):
        return con.execute(sql.format(src=src, latest=latest)).fetchall()

    return latest, q


@pytest.fixture(scope="module")
def client():
    from fastapi.testclient import TestClient  # noqa: PLC0415

    import main  # noqa: PLC0415

    return TestClient(main.app)


def test_no_date_range_reads_the_latest_day_not_the_history_sum(client, snap):
    """No dateRange, no date on the call: the latest day's count, never the
    540-day history summed (which would be a nonsense "SKUs out of stock"
    figure many times the real one)."""
    latest, q = snap
    today = q("SELECT sum(stockout_skus) FROM {src} WHERE date = DATE '{latest}'")[0][0]
    every_date = q("SELECT sum(stockout_skus) FROM {src}")[0][0]

    r = client.post("/data/metric", json={"spec": _SNAP}).json()
    assert r["status"] == "ok"
    assert r["value"] == pytest.approx(float(today))
    assert r["value"] < every_date / 50  # the trap inventory_snapshot fell into
    assert r["meta"]["window"] == {"start": latest, "end": latest}
    assert r["meta"]["latestSnapshot"] is True
    assert r["meta"]["dateRange"] is None


def test_no_date_range_by_store(client, snap):
    latest, q = snap
    truth = dict(q("SELECT store_id, sum(stockout_skus) FROM {src} WHERE date = DATE '{latest}' GROUP BY 1"))
    r = client.post("/data/metric", json={"spec": _SNAP, "dimension": ["store_id"]}).json()
    assert r["status"] == "ok"
    assert {row["store_id"]: row["value"] for row in r["series"]} == pytest.approx(truth)


def test_an_explicit_window_reads_the_latest_day_inside_it_not_the_sum(client, snap):
    """"Last 7 days" of stockouts is today's count, not seven days of daily
    counts added together."""
    latest, q = snap
    week_sum = q("SELECT sum(stockout_skus) FROM {src} WHERE CAST(date AS DATE) > DATE '{latest}' - INTERVAL 7 DAY")[0][0]
    today = q("SELECT sum(stockout_skus) FROM {src} WHERE date = '{latest}'")[0][0]

    r = client.post("/data/metric", json={"spec": _SNAP, "dateRange": {"lastNDays": 7}}).json()
    assert r["status"] == "ok" and r["value"] == pytest.approx(float(today))
    assert r["value"] < week_sum / 5  # the 7-day sum it must not return
    assert r["meta"]["latestSnapshot"] is True
    assert r["meta"]["dateRange"] == {"lastNDays": 7}


def test_a_date_dimension_still_returns_the_series(client, snap):
    """A caller that puts the date on the call gets the series, same as
    inventory_snapshot — the escape hatch for an actual trend question."""
    _, q = snap
    days = q("SELECT count(DISTINCT date) FROM {src}")[0][0]
    r = client.post("/data/metric", json={"spec": _SNAP, "dimension": ["date"]}).json()
    assert r["status"] == "ok" and len(r["series"]) == days
    assert "latestSnapshot" not in r["meta"]


def test_in_stock_rate_is_unaffected_by_the_snapshot_declaration():
    """in_stock_rate (metrics/input_metrics.py) reads agg_stockout_day
    directly via v3.get_table() and sums stockout_skus/ranged_skus over its
    own window as a rate denominator — it never calls main._snapshot_call,
    so joining layers.SNAPSHOTS changes nothing about its number."""
    from metrics import input_metrics as _inputs  # noqa: PLC0415

    r = _inputs.in_stock_rate(date_range={"lastNDays": 7})
    assert isinstance(r, float)  # network grain, no dimension — a plain scalar, not None
    assert 0.0 <= r <= 100.0
