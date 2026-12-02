"""agg_inventory_day is the latest inventory_snapshot rolled up — and stays so.

Runs against the committed data/v3; skips whole when it is absent.
"""
import os
import sys

import pandas as pd
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import derived_inventory  # noqa: E402
import v3  # noqa: E402

pytestmark = pytest.mark.skipif(
    v3.table_path("inventory_snapshot") is None or v3.table_path("agg_inventory_day") is None,
    reason="no published inventory_snapshot / agg_inventory_day in this checkout")


def test_published_equals_the_definition():
    published = pd.read_parquet(v3.table_path("agg_inventory_day"))
    fresh = derived_inventory.build()
    assert list(published.columns) == list(fresh.columns)
    key = ["store_id", "is_perishable", "age_bucket"]
    a = published.sort_values(key).reset_index(drop=True)
    b = fresh.sort_values(key).reset_index(drop=True)
    pd.testing.assert_frame_equal(a, b, check_dtype=False)


def test_it_sums_to_the_latest_snapshot():
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415

    snap = engine.parquet_from("inventory_snapshot")
    agg = engine.parquet_from("agg_inventory_day")
    total, agg_total, skus = duckdb.connect().execute(f"""
        SELECT (SELECT sum(stock_value_inr) FROM {snap}
                 WHERE snapshot_date = (SELECT max(snapshot_date) FROM {snap})),
               (SELECT sum(stock_value_inr) FROM {agg}),
               (SELECT count(DISTINCT sku_id) FROM {snap}
                 WHERE snapshot_date = (SELECT max(snapshot_date) FROM {snap}) AND stock_value_inr > 0)
    """).fetchone()
    assert agg_total == total, f"agg {agg_total:,} vs snapshot {total:,}"
    assert set(pd.read_parquet(v3.table_path("agg_inventory_day")).age_bucket) <= {"0-14", "15-30", "31-60", "60+"}
