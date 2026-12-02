"""product_stock_context's as-of join (pd.merge_asof by="sku_id") used to raise
pandas MergeError "incompatible merge keys" on the real data/v3 files: the
left frame's sku_id is a categorical over fact_web_event_item.parquet's
dictionary (120 SKUs), the right frame's a categorical over
inventory_snapshot.parquet's (116 SKUs), and merge_asof — unlike pd.merge —
refuses two categoricals with different category sets. Pre-existing (the
pre-7-Sep code raised identically); fixed by joining on plain strings.

Runs against the worktree's real data/v3 files; skipped when they are absent,
same rule as test_web_flow_perf_regression.py.

Run from artifacts/data-service:
    python -m pytest tests/test_product_stock_context.py -q
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from metrics import web_flow as w  # noqa: E402

_DATA_V3_DIR = os.environ.get("DATA_V3_DIR") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "..", "..", "data", "v3")
_REQUIRED = ("fact_web_event.parquet", "fact_web_event_item.parquet", "inventory_snapshot.parquet")
_HAVE_DATA = all(os.path.exists(os.path.join(_DATA_V3_DIR, f)) for f in _REQUIRED)

_BUCKETS = {"in_stock", "out_of_stock", "unknown"}


@unittest.skipUnless(_HAVE_DATA, f"data/v3 files not present at {_DATA_V3_DIR}")
class ProductStockContextTest(unittest.TestCase):
    def test_by_stock_status_does_not_raise_and_buckets_are_sane(self):
        rows = w.product_stock_context(dimension=["stock_status"])
        self.assertIsInstance(rows, list)
        self.assertTrue(rows, "expected at least one stock_status bucket")
        by_status = {r["stock_status"]: r["value"] for r in rows}
        self.assertTrue(set(by_status) <= _BUCKETS, by_status)
        # every touched (sku, event) lands in exactly one bucket, and the
        # buckets together are every item touch in the joined frame
        total = sum(by_status.values())
        self.assertGreater(total, 0)
        self.assertAlmostEqual(total, w.product_stock_context(), places=3)
        # the network is in stock for the overwhelming majority of touches;
        # SKUs with no snapshot history at all are an honest 'unknown', never
        # silently in_stock/out_of_stock
        self.assertGreater(by_status.get("in_stock", 0), 0)
        self.assertGreater(by_status.get("in_stock", 0), total * 0.5)

    def test_stock_status_filter_matches_dimension_row(self):
        rows = {r["stock_status"]: r["value"] for r in w.product_stock_context(dimension=["stock_status"])}
        for status, value in rows.items():
            filtered = w.product_stock_context(filters=[{"column": "stock_status", "value": status}])
            self.assertAlmostEqual(filtered, value, places=3, msg=status)

    def test_sku_dimension_rows_are_plain_sku_ids(self):
        rows = w.product_stock_context(dimension=["sku_id", "stock_status"])
        self.assertTrue(rows)
        for r in rows:
            self.assertIsInstance(r["sku_id"], str)
            self.assertIn(r["stock_status"], _BUCKETS)
            self.assertGreater(r["value"], 0)


if __name__ == "__main__":
    unittest.main()
