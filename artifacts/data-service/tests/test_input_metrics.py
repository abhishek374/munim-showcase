"""Pure tests for metrics/input_metrics.py — pandas only, no FastAPI, no data
files.

Covers the two pieces of math the input-metrics scorecard depends on:
  1. the weekday-matched baseline join (_weekday_baseline), which MUST match
     scripts/gen_aggregates.py's agg_trading_day.baseline_inr convention
     exactly (median of the trailing 4 same-weekday values, per store,
     shifted so a day is never its own baseline) — else the board and the
     sales baseline would silently disagree on what "baseline" means.
  2. the in-stock-rate ratio math (100 - stockout_skus/ranged_skus x 100,
     via the shared pct_ratio helper), including its honest-None edge case
     when there are no ranged SKUs to divide by.

Run from artifacts/data-service:
    python -m unittest discover -s tests -t . -p "test_*.py"
"""
import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from metrics.input_metrics import _weekday_baseline, pct_ratio  # noqa: E402


class WeekdayBaselineTests(unittest.TestCase):
    def test_matches_trailing_4_same_weekday_median(self):
        # 5 Mondays for one store: baseline of the Nth is the median of the
        # (up to 4) Mondays strictly before it.
        dates = ["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02"]
        df = pd.DataFrame({"store_id": ["s1"] * 5, "date": dates, "v": [100, 200, 300, 400, 999]})
        out = _weekday_baseline(df, "v")
        self.assertTrue(pd.isna(out.iloc[0]))  # no prior Monday at all
        self.assertTrue(pd.isna(out.iloc[1]))  # only 1 prior -> below min_periods=2
        self.assertEqual(out.iloc[2], 150.0)  # median(100, 200)
        self.assertEqual(out.iloc[3], 200.0)  # median(100, 200, 300)
        self.assertEqual(out.iloc[4], 250.0)  # median(100, 200, 300, 400) -- the 5th's own 999 never enters it

    def test_never_uses_the_days_own_value(self):
        df = pd.DataFrame({"store_id": ["s1"], "date": ["2026-01-05"], "v": [12345]})
        out = _weekday_baseline(df, "v")
        self.assertTrue(pd.isna(out.iloc[0]))

    def test_groups_are_isolated_by_store_and_weekday(self):
        # Two stores, Mondays and Tuesdays interleaved: a store's baseline
        # must never see the other store's numbers, and Monday must never
        # see Tuesday's -- exactly the (store_id, weekday) grouping
        # gen_aggregates.py's own baseline_inr column uses.
        df = pd.DataFrame({
            "store_id": ["s1", "s2", "s1", "s2", "s1", "s2", "s1", "s2", "s1", "s2"],
            "date": ["2026-01-05", "2026-01-05", "2026-01-06", "2026-01-06",
                     "2026-01-12", "2026-01-12", "2026-01-13", "2026-01-13",
                     "2026-01-19", "2026-01-19"],
            "v": [10, 900, 20, 800, 30, 700, 40, 600, 999, 999],
        })
        out = _weekday_baseline(df, "v")
        # s1's 3rd Monday (2026-01-19, index 8) -> median of its own prior
        # Mondays only (10, 30) = 20.0, never touching s2's or Tuesday's values.
        self.assertEqual(out.iloc[8], 20.0)


class InStockRateTests(unittest.TestCase):
    """in_stock_rate = 100 - pct_ratio(stockout_skus, ranged_skus) — the exact
    expression compute_metric_table() uses."""

    def test_zero_stockouts_is_fully_in_stock(self):
        rate = 100 - pct_ratio(pd.Series([0]), pd.Series([50])).iloc[0]
        self.assertEqual(rate, 100.0)

    def test_some_stockouts(self):
        rate = 100 - pct_ratio(pd.Series([5]), pd.Series([50])).iloc[0]
        self.assertEqual(rate, 90.0)

    def test_no_ranged_skus_is_honest_none_not_a_false_100(self):
        # A store×window with zero ranged-and-selling SKUs must not read as a
        # perfect 100% in-stock -- that would be silently inventing a signal
        # where there is no denominator to support one.
        rate = 100 - pct_ratio(pd.Series([0]), pd.Series([0])).iloc[0]
        self.assertTrue(pd.isna(rate))


if __name__ == "__main__":
    unittest.main()
