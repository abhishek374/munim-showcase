"""/data/v3/sales/categories and /data/v3/products/movers derive a web/stores
`channel` column from sales_sku_day.store_id. That column is a Parquet-
dictionary categorical, and `Series.where(cond, "stores")` on a categorical is
a setitem of a value outside its categories — pandas 2.2 raises TypeError
("Cannot setitem on a Categorical with a new category"), so both routes 500'd
on every call (found 7-Sep-2026 by the categorical-dtype audit). Fixed with
np.where over the same two values.

Runs against the worktree's real data/v3 files; skipped when absent, same
rule as test_web_flow_perf_regression.py.

Run from artifacts/data-service:
    python -m pytest tests/test_v3_channel_split.py -q
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.bigframe import whole  # noqa: E402  — a test may materialise; see tests/bigframe.py

import v3  # noqa: E402

_DATA_V3_DIR = os.environ.get("DATA_V3_DIR") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "..", "..", "data", "v3")
_REQUIRED = ("sales_sku_day.parquet", "dim_sku.parquet")
_HAVE_DATA = all(os.path.exists(os.path.join(_DATA_V3_DIR, f)) for f in _REQUIRED)


@unittest.skipUnless(_HAVE_DATA, f"data/v3 files not present at {_DATA_V3_DIR}")
class ChannelSplitTest(unittest.TestCase):
    def test_sales_categories_splits_web_and_stores(self):
        out = v3.v3_sales_categories(days=7)
        rows = out["rows"] if isinstance(out, dict) else out
        self.assertTrue(rows)
        channels = {r["channel"] for r in rows}
        self.assertEqual(channels, {"web", "stores"})
        # web rows are exactly the store_id == 'web' rows of sales_sku_day
        ssd = whole("sales_sku_day")
        latest = ssd.date.max()
        start = (v3.pd.Timestamp(latest) - v3.pd.Timedelta(days=6)).date().isoformat()
        w = ssd[(ssd.date >= start) & (ssd.date <= latest)]
        expected_web = float(w[w.store_id == "web"].net_sales_inr.sum())
        got_web = sum(float(r["netSales"]) for r in rows if r["channel"] == "web")
        self.assertAlmostEqual(got_web, expected_web, places=2)

    def test_products_movers_channel_filter(self):
        for channel in ("all", "stores", "web"):
            out = v3.v3_products_movers(channel=channel, rank_days=30, limit=8, lookback_days=65)
            self.assertIsInstance(out, dict, channel)
            self.assertIn("sellers", out, channel)
            self.assertTrue(out["sellers"], channel)


if __name__ == "__main__":
    unittest.main()
