"""drop_daily is a receipt/sale ledger that never sells what it did not receive
(16-Sep-2026). Until then scripts/gen_facts.py recorded the launch allocation
as units_received and never a replenishment, while units_sold_cum ran on the
real sales of the drop's SKUs — so every drop read 442% (Rakhi 2026) to 2,667%
(Summer Refresh 2025) sold. It now re-orders and expedites receipts
(gen_facts.materialise_drop_daily), and the rows are dense: one per open
position per day, so a drop's latest day holds every position — drop_sellthrough
(the latest day per drop) used to miss the 10-26% of positions that did not sell
on it, and disagreed with agg_drop_status (each position's own last row).

None of these figures are in the goldens (they pin only drops.days_into_cycle),
so this file is the gate.

Run from artifacts/data-service:
    python -m pytest tests/test_drop_ledger.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))


@pytest.fixture(scope="module")
def q():
    import v3  # noqa: PLC0415

    if v3.table_path("drop_daily") is None or v3.table_path("agg_drop_status") is None:
        pytest.skip("no drop tables in this checkout")
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415

    con = duckdb.connect()
    names = ("drop_daily", "agg_drop_status", "sales_sku_day", "bridge_drop_sku", "dim_drop", "dim_sku")
    src = {n: engine.parquet_from(n) for n in names}
    return lambda sql: con.execute(sql.format(**src)).fetchall()


def test_no_position_ever_sells_more_than_it_received(q):
    [(over, above_100)] = q("""
        SELECT count(*) FILTER (WHERE units_sold_cum > units_received),
               count(*) FILTER (WHERE sellthrough_pct > 100)
        FROM {drop_daily}""")
    assert (over, above_100) == (0, 0)


def test_ledger_columns_are_running_totals(q):
    [(bad,)] = q("""
        SELECT count(*) FROM (
            SELECT units_received - lag(units_received) OVER w AS d_rec,
                   units_sold_cum - lag(units_sold_cum) OVER w AS d_sold
            FROM {drop_daily}
            WINDOW w AS (PARTITION BY drop_id, sku_id, store_id ORDER BY as_of_date))
        WHERE d_rec < 0 OR d_sold < 0""")
    assert bad == 0


def test_every_drop_is_at_most_fully_sold(q):
    rows = q("SELECT drop_id, sellthrough_pct, units_sold, units_received FROM {agg_drop_status}")
    assert len(rows) == 10
    for drop_id, pct, sold, received in rows:
        assert 0 <= pct <= 100, (drop_id, pct)
        assert sold <= received, drop_id


def test_units_sold_is_still_the_sales_fact(q):
    """Replenishment moves units_received only: a drop's units sold is exactly
    the SKU fact's units for its SKUs over launch .. range end + 21 days."""
    rows = q("""
        WITH win AS (
            SELECT d.drop_id, b.sku_id, d.launch_date::DATE AS lo,
                   least(d.range_end_date::DATE + 21, (SELECT max(date) FROM {sales_sku_day})) AS hi
            FROM {dim_drop} d JOIN {bridge_drop_sku} b USING (drop_id)),
        fact AS (
            SELECT w.drop_id, sum(s.units) AS units
            FROM win w JOIN {sales_sku_day} s
              ON s.sku_id::VARCHAR = w.sku_id AND s.date BETWEEN w.lo AND w.hi
            GROUP BY 1)
        SELECT a.drop_id, a.units_sold, f.units
        FROM {agg_drop_status} a JOIN fact f USING (drop_id)""")
    assert len(rows) == 10
    for drop_id, sold, units in rows:
        assert sold == units, drop_id


def test_drop_sellthrough_agrees_with_agg_drop_status():
    """The derived latest-day table and the per-position aggregate are the same
    positions, so the Product board tile and the drop picker cannot disagree."""
    import v3  # noqa: PLC0415

    if v3.table_path("drop_daily") is None:
        pytest.skip("no drop tables in this checkout")
    pos = v3.get_table("drop_sellthrough").groupby("drop_id")[["units_received", "units_sold", "cash_at_risk_inr"]].sum()
    status = v3.get_table("agg_drop_status").set_index("drop_id")
    for drop_id, r in status.iterrows():
        assert pos.loc[drop_id, "units_received"] == r["units_received"], drop_id
        assert pos.loc[drop_id, "units_sold"] == r["units_sold"], drop_id
        assert pos.loc[drop_id, "cash_at_risk_inr"] == r["cash_at_risk_inr"], drop_id
