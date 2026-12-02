"""agg_customer_week (8-Sep-2026): the weekly customer cohorts derived in v3.py
from fact_customer_visit + dim_customer with virtual_dims/customer.py's rules —
the replacement for the retired customer_cohorts.csv.

Reads the real data/v3 files and checks the table against the fact it is
built from (internal consistency), and that the customer_cohorts.* semantic
specs run through main._run_spec exactly as POST /data/metric would.
"""
import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.bigframe import whole  # noqa: E402  — a test may materialise; see tests/bigframe.py

import main  # noqa: E402
import v3  # noqa: E402
from virtual_dims.customer import LAPSE_DAYS, visit_gaps  # noqa: E402

COLUMNS = [
    "active_loyalty_base", "repeat_customers", "new_customers", "lapsed_customers",
    "reactivated_customers", "diwali_only_cohort", "rakhi_only_cohort", "multi_occasion_cohort",
]


class AggCustomerWeekShape(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.week = v3.get_table("agg_customer_week")
        cls.cv = whole("customer_visits")

    def test_one_row_per_saturday_week(self):
        w = pd.to_datetime(self.week["week_ending"])
        self.assertTrue((w.dt.weekday == 5).all())
        self.assertTrue((w.diff().dropna() == pd.Timedelta(days=7)).all())
        self.assertEqual(list(self.week.columns), ["week_ending", *COLUMNS])
        self.assertEqual(w.max().strftime("%Y-%m-%d"), "2026-08-08")

    def test_new_customers_sum_to_every_identified_customer(self):
        # Every customer has exactly one first-ever visit — the same rule as
        # customer_type = fresh on the visit fact.
        self.assertEqual(int(self.week["new_customers"].sum()), int(self.cv["customer_id"].nunique()))
        fresh = visit_gaps(self.cv, "date")
        self.assertEqual(int(self.week["new_customers"].sum()), int((fresh["customer_type"] == "fresh").sum()))

    def test_active_base_matches_a_direct_trailing_window_count(self):
        row = self.week.iloc[-1]
        end = pd.Timestamp(row["week_ending"])
        days = pd.to_datetime(self.cv["date"])
        active = self.cv.loc[(days > end - pd.Timedelta(days=LAPSE_DAYS)) & (days <= end), "customer_id"].nunique()
        self.assertEqual(int(row["active_loyalty_base"]), int(active))

    def test_occasion_cohorts_are_a_partition_of_the_active_base(self):
        # diwali_only + rakhi_only + multi_occasion never exceed the base
        # (the other two stored segments, 'occasional' and 'new', make up the rest).
        s = self.week
        self.assertTrue(((s.diwali_only_cohort + s.rakhi_only_cohort + s.multi_occasion_cohort) <= s.active_loyalty_base).all())
        self.assertTrue((s[COLUMNS] >= 0).all().all())

    def test_lapsed_and_reactivated_are_coupled_by_one_rule(self):
        # A customer who reactivates must have lapsed first — so cumulative
        # reactivations never exceed cumulative lapses at any week.
        cum_lapsed = self.week["lapsed_customers"].cumsum()
        cum_react = self.week["reactivated_customers"].cumsum()
        self.assertTrue((cum_react <= cum_lapsed).all())
        # Nobody can lapse inside the first LAPSE_DAYS of history.
        first = pd.Timestamp(self.week["week_ending"].iloc[0])
        early = self.week[pd.to_datetime(self.week["week_ending"]) < first + pd.Timedelta(days=LAPSE_DAYS - 7)]
        self.assertEqual(int(early["lapsed_customers"].sum()), 0)
        self.assertEqual(int(early["reactivated_customers"].sum()), 0)


class CustomerCohortSpecs(unittest.TestCase):
    def test_every_cohort_spec_returns_the_week_row(self):
        week = v3.get_table("agg_customer_week")
        target = week.iloc[-2]
        window = {"start": target["week_ending"], "end": target["week_ending"]}
        for col in COLUMNS:
            spec = {"kind": "simple", "table": "agg_customer_week", "aggregation": "MAX", "column": col}
            with self.subTest(metric=col):
                self.assertEqual(int(main._run_spec(spec, [], [], window)), int(target[col]))

    def test_trend_by_week_ending(self):
        spec = {"kind": "simple", "table": "agg_customer_week", "aggregation": "MAX", "column": "active_loyalty_base"}
        rows = main._run_spec(spec, ["week_ending"], [], {"lastNDays": 28})
        self.assertEqual(len(rows), 4)
        self.assertTrue(all(r["value"] > 0 for r in rows))


if __name__ == "__main__":
    unittest.main()
