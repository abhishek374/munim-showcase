"""A snapshot table is semi-additive: sum across entities, never across dates.

15-Sep-2026, eval run 2026-09-15-threeway: three Ask chains added
inventory_snapshot up across all 540 snapshot dates — ₹76.44 Cr of "dead
stock" (truth ₹62.97 L on the latest snapshot), 694,727 units of one SKU at one
store (truth 1,096). Every one of those calls reached /data/metric with no
dateRange; the latest-snapshot flag the planner had set was lost on the way.

The data service now decides it in code (layers.SNAPSHOTS +
date_window.snapshot_date_range): a snapshot-table call with no dateRange and
no date of its own reads the LATEST snapshot. These tests replay the three
failing call shapes without the flag, and pin the explicit ways out.

Run from artifacts/data-service:
    python -m pytest tests/test_snapshot_default.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import date_window  # noqa: E402
import layers  # noqa: E402

_SNAP = {"kind": "simple", "table": "inventory_snapshot", "aggregation": "SUM"}


# ── the rule, on its own ─────────────────────────────────────────────────────
def test_no_date_range_on_a_snapshot_reads_the_latest_snapshot():
    assert date_window.snapshot_date_range(None, date_col="snapshot_date", series_columns=["sku_id"]) == {"lastNDays": 1}


def test_an_explicit_date_on_the_call_keeps_the_series():
    for touched in (["snapshot_date"], ["store_id", "month"], ["week"]):
        assert date_window.snapshot_date_range(None, date_col="snapshot_date", series_columns=touched) is None


def test_an_explicit_date_range_is_never_rewritten():
    dr = {"lastNDays": 7}
    assert date_window.snapshot_date_range(dr, date_col="snapshot_date", series_columns=[]) is dr


def test_a_series_is_requested_only_by_the_date_on_the_call():
    assert date_window.snapshot_series_requested("snapshot_date", ["snapshot_date"])
    assert date_window.snapshot_series_requested("snapshot_date", ["store_id", "week"])
    assert not date_window.snapshot_series_requested("snapshot_date", ["store_id", "sku_id"])
    assert not date_window.snapshot_series_requested(None, ["snapshot_date"])


def test_a_table_with_no_date_column_is_left_alone():
    assert date_window.snapshot_date_range(None, date_col=None, series_columns=[]) is None


def test_the_declaration_is_published_for_the_snapshot_only():
    assert layers.snapshot_column("inventory_snapshot") == "snapshot_date"
    assert layers.describe("inventory_snapshot")["snapshot"] is True
    assert layers.snapshot_column("agg_trading_day") is None
    assert "snapshot" not in layers.describe("agg_trading_day")


# ── through /data/metric, against the real data ──────────────────────────────
@pytest.fixture(scope="module")
def snap():
    import v3  # noqa: PLC0415

    if v3.table_path("inventory_snapshot") is None:
        pytest.skip("no inventory_snapshot in this checkout")
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415

    src = engine.parquet_from("inventory_snapshot")
    con = duckdb.connect()
    latest = str(con.execute(f"SELECT max(snapshot_date) FROM {src}").fetchone()[0])[:10]

    def q(sql):
        return con.execute(sql.format(src=src, latest=latest)).fetchall()

    return latest, q


@pytest.fixture(scope="module")
def client():
    from fastapi.testclient import TestClient  # noqa: PLC0415

    import main  # noqa: PLC0415

    return TestClient(main.app)


def test_pulse_02_dead_stock_by_sku_reads_the_latest_snapshot(client, snap):
    """H/pulse-02 turn 1: SUM(stock_value_inr) where days_since_last_sale > 90,
    by sku_id and as a total, no dateRange, no latestOnly."""
    latest, q = snap
    spec = {**_SNAP, "column": "stock_value_inr",
            "filters": [{"column": "days_since_last_sale", "op": "gt", "value": 90}]}
    truth = dict(q("SELECT sku_id, sum(stock_value_inr) FROM {src} "
                   "WHERE days_since_last_sale > 90 AND snapshot_date = DATE '{latest}' GROUP BY 1"))
    every_date = q("SELECT sum(stock_value_inr) FROM {src} WHERE days_since_last_sale > 90")[0][0]

    by_sku = client.post("/data/metric", json={"spec": spec, "dimension": ["sku_id"]}).json()
    assert by_sku["status"] == "ok"
    assert {r["sku_id"]: r["value"] for r in by_sku["series"]} == pytest.approx(truth)

    total = client.post("/data/metric", json={"spec": spec}).json()
    assert total["value"] == pytest.approx(sum(truth.values()))
    assert total["value"] < every_date / 50  # the trap it used to fall in
    # The default is disclosed: the window is the latest day, and it says so.
    assert total["meta"]["window"] == {"start": latest, "end": latest}
    assert total["meta"]["latestSnapshot"] is True
    assert total["meta"]["dateRange"] is None


def test_board_03_one_sku_at_one_store(client, snap):
    """H/board-03 turn 4: qty_on_hand and stock_value_inr filtered to
    store_id=s6, sku_id=sku-candles-11, no dateRange."""
    latest, q = snap
    filters = [{"column": "store_id", "op": "eq", "value": "s6"},
               {"column": "sku_id", "op": "eq", "value": "sku-candles-11"}]
    (units, value), = q("SELECT sum(qty_on_hand), sum(stock_value_inr) FROM {src} "
                        "WHERE store_id = 's6' AND sku_id = 'sku-candles-11' AND snapshot_date = DATE '{latest}'")
    for col, want in (("qty_on_hand", units), ("stock_value_inr", value)):
        r = client.post("/data/metric", json={"spec": {**_SNAP, "column": col}, "filters": filters}).json()
        assert r["status"] == "ok" and r["value"] == pytest.approx(float(want))


def test_w_board_02_filter_through_the_sku_join(client, snap):
    """W/board-02 turn 3: qty_on_hand by store_id, filtered on sku_name — a
    column only dim_sku has, so the call carries a one-hop join."""
    latest, q = snap
    name = "Fur Bag - Shoulder Bag"
    import engine  # noqa: PLC0415

    ids = [r[0] for r in q(f"SELECT DISTINCT sku_id FROM {engine.parquet_from('dim_sku')} WHERE sku_name = '{name}'")]
    if not ids:
        pytest.skip(f"no SKU named {name!r} in this checkout")
    marks = ", ".join(f"'{i}'" for i in ids)
    truth = dict(q("SELECT store_id, sum(qty_on_hand) FROM {src} "
                   f"WHERE sku_id IN ({marks}) AND snapshot_date = DATE '{{latest}}' GROUP BY 1"))
    r = client.post("/data/metric", json={
        "spec": {**_SNAP, "column": "qty_on_hand"},
        "dimension": ["store_id"],
        "filters": [{"column": "sku_name", "op": "eq", "value": name}],
        "join": {"table": "dim_sku", "on": "sku_id", "select": ["sku_name"]},
    }).json()
    assert r["status"] == "ok", r
    assert {x["store_id"]: x["value"] for x in r["series"]} == pytest.approx(truth)


def test_latest_only_without_a_date_range_agrees_with_the_default(client, snap):
    """The flag the planner sets and the code default are the same number."""
    spec = {**_SNAP, "column": "stock_value_inr"}
    plain = client.post("/data/metric", json={"spec": spec, "dimension": ["store_id"]}).json()
    flagged = client.post("/data/metric", json={"spec": {**spec, "latestOnly": True}, "dimension": ["store_id"]}).json()
    assert {r["store_id"]: r["value"] for r in plain["series"]} == pytest.approx(
        {r["store_id"]: r["value"] for r in flagged["series"]})


def test_a_date_dimension_still_returns_the_series(client, snap):
    """A caller that wants stock over time says so with the date on the call."""
    _, q = snap
    filters = [{"column": "store_id", "op": "eq", "value": "s6"}]
    days = q("SELECT count(DISTINCT snapshot_date) FROM {src} WHERE store_id = 's6'")[0][0]
    r = client.post("/data/metric", json={"spec": {**_SNAP, "column": "stock_value_inr"},
                                          "dimension": ["snapshot_date"], "filters": filters}).json()
    assert r["status"] == "ok" and len(r["series"]) == days
    assert "latestSnapshot" not in r["meta"]
    months = q("SELECT count(DISTINCT substr(CAST(snapshot_date AS VARCHAR), 1, 7)) FROM {src}")[0][0]
    r = client.post("/data/metric", json={"spec": {**_SNAP, "column": "stock_value_inr"}, "dimension": ["month"]}).json()
    assert r["status"] == "ok" and len(r["series"]) == months


def _on(q, day_sql):
    """SUM(stock_value_inr) on the snapshot of `day_sql` (a SQL date expression)."""
    return float(q("SELECT sum(stock_value_inr) FROM {src} WHERE snapshot_date = (" + day_sql + ")")[0][0])


def test_an_explicit_window_reads_the_latest_snapshot_inside_it(client, snap):
    """An explicit window is kept, and reads the LATEST snapshot inside it —
    never the sum of the snapshots in it. "Last 7 days" of stock is today's
    stock, not seven days of stock added together."""
    latest, q = snap
    spec = {**_SNAP, "column": "stock_value_inr"}
    week_sum = q("SELECT sum(stock_value_inr) FROM {src} WHERE snapshot_date > DATE '{latest}' - INTERVAL 7 DAY")[0][0]
    today = _on(q, "SELECT max(snapshot_date) FROM {src}")

    r = client.post("/data/metric", json={"spec": spec, "dateRange": {"lastNDays": 7}}).json()
    assert r["status"] == "ok" and r["value"] == pytest.approx(today)
    assert r["value"] < week_sum / 5  # the 7-snapshot sum it used to return
    assert r["meta"]["latestSnapshot"] is True
    assert r["meta"]["dateRange"] == {"lastNDays": 7}

    # the same day last week is THAT day's snapshot — the pulse baseline twin
    r = client.post("/data/metric", json={"spec": spec, "dateRange": {"lastNDays": 1, "offsetDays": 7}}).json()
    assert r["value"] == pytest.approx(_on(q, "SELECT DATE '{latest}' - INTERVAL 7 DAY"))

    # an explicit June window is June's last snapshot
    r = client.post("/data/metric", json={"spec": spec, "dateRange": {"start": "2026-06-01", "end": "2026-06-30"}}).json()
    assert r["value"] == pytest.approx(_on(q, "SELECT max(snapshot_date) FROM {src} WHERE snapshot_date <= DATE '2026-06-30'"))

    # a calendar month is its month-end snapshot
    r = client.post("/data/metric", json={"spec": spec, "dateRange": {"calendarMonths": 1}}).json()
    end = r["meta"]["window"]["end"]
    assert r["value"] == pytest.approx(_on(q, f"SELECT max(snapshot_date) FROM {{src}} WHERE snapshot_date <= DATE '{end}'"))


def test_an_explicit_window_by_store_and_through_the_join(client, snap):
    """The windowed rule holds under a dimension and a one-hop join, same as
    the no-dateRange default."""
    latest, q = snap
    truth = dict(q("SELECT store_id, sum(qty_on_hand) FROM {src} WHERE snapshot_date = DATE '{latest}' GROUP BY 1"))
    r = client.post("/data/metric", json={"spec": {**_SNAP, "column": "qty_on_hand"}, "dimension": ["store_id"],
                                          "dateRange": {"lastNDays": 30}}).json()
    assert {x["store_id"]: x["value"] for x in r["series"]} == pytest.approx(truth)
    plain = client.post("/data/metric", json={"spec": {**_SNAP, "column": "qty_on_hand"}, "dimension": ["store_id"]}).json()
    r = client.post("/data/metric", json={
        "spec": {**_SNAP, "column": "qty_on_hand"}, "dimension": ["store_id"], "dateRange": {"lastNDays": 30},
        "filters": [{"column": "sku_name", "op": "eq", "value": "Fur Bag - Shoulder Bag"}],
        "join": {"table": "dim_sku", "on": "sku_id", "select": ["sku_name"]},
    }).json()
    joined_plain = client.post("/data/metric", json={
        "spec": {**_SNAP, "column": "qty_on_hand"}, "dimension": ["store_id"],
        "filters": [{"column": "sku_name", "op": "eq", "value": "Fur Bag - Shoulder Bag"}],
        "join": {"table": "dim_sku", "on": "sku_id", "select": ["sku_name"]},
    }).json()
    assert r["status"] == "ok" and plain["status"] == "ok"
    assert {x["store_id"]: x["value"] for x in r["series"]} == pytest.approx(
        {x["store_id"]: x["value"] for x in joined_plain["series"]})


def test_a_window_with_a_date_dimension_is_still_a_series(client, snap):
    """With the date on the call, a windowed call is one row per snapshot."""
    latest, q = snap
    days = q("SELECT count(DISTINCT snapshot_date) FROM {src} WHERE snapshot_date > DATE '{latest}' - INTERVAL 7 DAY")[0][0]
    r = client.post("/data/metric", json={"spec": {**_SNAP, "column": "stock_value_inr"},
                                          "dimension": ["snapshot_date"], "dateRange": {"lastNDays": 7}}).json()
    assert r["status"] == "ok" and len(r["series"]) == days
    assert "latestSnapshot" not in r["meta"]


def test_a_ranked_change_compares_one_snapshot_with_one_snapshot(client, snap):
    """topKByChange on a snapshot table ranks the change between each
    window's latest snapshot — stock now vs stock 7 days ago — never the
    difference of two 7-snapshot sums."""
    latest, q = snap
    now = {s: float(v) for s, v in q("SELECT store_id, sum(stock_value_inr) FROM {src} "
                                     "WHERE snapshot_date = DATE '{latest}' GROUP BY 1")}
    then = {s: float(v) for s, v in q("SELECT store_id, sum(stock_value_inr) FROM {src} "
                                      "WHERE snapshot_date = DATE '{latest}' - INTERVAL 7 DAY GROUP BY 1")}
    for direction, sign in (("increase", -1), ("decrease", 1)):
        r = client.post("/data/metric", json={
            "spec": {**_SNAP, "column": "stock_value_inr"}, "dimension": ["store_id"],
            "dateRange": {"lastNDays": 7},
            "topKByChange": {"compareOffsetDays": 7, "k": 3, "direction": direction},
        }).json()
        assert r["status"] == "ok" and len(r["series"]) == 3, r
        assert r["meta"]["latestSnapshot"] is True
        for row in r["series"]:
            s = row["store_id"]
            assert row["value"] == pytest.approx(now[s])
            assert row["prior"] == pytest.approx(then[s])
            assert row["change"] == pytest.approx(now[s] - then[s])
        want = sorted(now, key=lambda s: (sign * (now[s] - then.get(s, 0.0)), s))[:3]
        assert [row["store_id"] for row in r["series"]] == want


def test_an_explicit_latest_only_ranked_change_matches_the_default(client, snap):
    """The planner's own latestOnly flag on a ranked call gives the same rows
    as the code default."""
    body = {"dimension": ["store_id"], "dateRange": {"lastNDays": 7},
            "topKByChange": {"compareOffsetDays": 7, "k": 5, "direction": "absolute"}}
    plain = client.post("/data/metric", json={"spec": {**_SNAP, "column": "qty_on_hand"}, **body}).json()
    flagged = client.post("/data/metric", json={"spec": {**_SNAP, "column": "qty_on_hand", "latestOnly": True}, **body}).json()
    assert plain["status"] == "ok" and plain["series"] == flagged["series"]


def test_other_tables_are_untouched(client):
    """A flow table with no dateRange still sums its whole history."""
    spec = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM", "column": "net_sales_inr",
            "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}
    r = client.post("/data/metric", json={"spec": spec}).json()
    assert r["status"] == "ok" and r["meta"]["window"] is None and "latestSnapshot" not in r["meta"]
