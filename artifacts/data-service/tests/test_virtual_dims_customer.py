"""Pure tests for virtual_dims/customer.py — pandas only, no FastAPI, no data files.

Run from artifacts/data-service:
    python -m unittest discover -s tests -t . -p "test_*.py"
"""

import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from virtual_dims.customer import (  # noqa: E402
    LAPSE_DAYS, customer_type_from_first_purchase, lapse_days, visit_gaps,
)


def _visits(rows):
    return pd.DataFrame(rows, columns=["customer_id", "date", "sales"])


def _dim(pairs):
    """A dim_customer stand-in: what semantic/dim_customer.sql publishes."""
    return pd.DataFrame(pairs, columns=["customer_id", "first_purchase_date"])


def _dim_from(df):
    """The dimension the publish step would derive from these visits."""
    first = df.groupby(df["customer_id"].astype(str))["date"].min()
    return _dim(list(first.items()))


def _classify(df, dim=None):
    return customer_type_from_first_purchase(df, "date", dim if dim is not None else _dim_from(df))


class CustomerTypeFromFirstPurchaseTests(unittest.TestCase):
    def test_first_visit_is_fresh_every_later_visit_is_repeat(self):
        df = _visits([
            ("c1", "2026-01-05", 100),
            ("c1", "2026-02-10", 50),
            ("c1", "2026-03-01", 75),
            ("c2", "2026-02-10", 200),
        ])
        out = _classify(df)
        self.assertEqual(out.customer_type.tolist(), ["fresh", "repeat", "repeat", "fresh"])

    def test_row_order_does_not_matter(self):
        df = _visits([
            ("c1", "2026-03-01", 75),
            ("c1", "2026-01-05", 100),
        ])
        out = _classify(df)
        self.assertEqual(out.customer_type.tolist(), ["repeat", "fresh"])

    def test_two_visits_on_first_day_are_both_fresh(self):
        # Two bills on the first-ever day are still the first purchase day —
        # the rule is date-level, matching the customer × day grain of the fact.
        df = _visits([("c1", "2026-01-05", 100), ("c1", "2026-01-05", 20)])
        out = _classify(df)
        self.assertEqual(out.customer_type.tolist(), ["fresh", "fresh"])

    def test_categorical_customer_id_is_handled(self):
        df = _visits([("c1", "2026-01-05", 1), ("c1", "2026-01-06", 1), ("c2", "2026-01-06", 1)])
        df["customer_id"] = df["customer_id"].astype("category")
        out = _classify(df)
        self.assertEqual(out.customer_type.tolist(), ["fresh", "repeat", "fresh"])

    def test_the_dimension_survives_a_windowed_frame(self):
        # The trap the old fact-scanning rule had to guard against: cut the
        # history and the earliest surviving visit looked like a first
        # purchase. Reading the dimension removes the trap — the same rows
        # classify the same way windowed or not, as long as the dimension is
        # the published one and not one re-derived from the window.
        df = _visits([("c1", "2026-01-05", 1), ("c1", "2026-02-10", 1)])
        dim = _dim_from(df)
        full = _classify(df, dim)
        windowed = _classify(df[df.date >= "2026-02-01"], dim)
        self.assertEqual(full[full.date == "2026-02-10"].customer_type.item(), "repeat")
        self.assertEqual(windowed.customer_type.item(), "repeat")

    def test_a_customer_missing_from_the_dimension_reads_repeat(self):
        # Same answer DuckDB gives for a LEFT JOIN miss, so the two engines
        # agree rather than one inventing a first purchase.
        df = _visits([("c9", "2026-01-05", 1)])
        self.assertEqual(_classify(df, _dim([])).customer_type.tolist(), ["repeat"])

    def test_missing_columns_raise(self):
        with self.assertRaises(KeyError):
            customer_type_from_first_purchase(pd.DataFrame({"x": [1]}), "date", _dim([]))

    def test_input_frame_is_not_mutated(self):
        df = _visits([("c1", "2026-01-05", 1)])
        _classify(df)
        self.assertNotIn("customer_type", df.columns)


class VisitGapsAndLapseTests(unittest.TestCase):
    """The lapse/reactivation rule behind agg_customer_week — pure pandas."""

    def test_gap_and_reactivation_flags(self):
        df = _visits([
            ("c1", "2026-01-01", 1),
            ("c1", "2026-02-01", 1),      # 31-day gap: repeat, not reactivated
            ("c1", "2026-06-01", 1),      # 120-day gap: reactivated
            ("c2", "2026-03-01", 1),
        ])
        g = visit_gaps(df, "date")
        self.assertEqual(g.customer_type.tolist(), ["fresh", "repeat", "repeat", "fresh"])
        self.assertEqual(g.reactivated.tolist(), [False, False, True, False])
        self.assertTrue(pd.isna(g.gap_days.iloc[0]))
        self.assertEqual(g.gap_days.iloc[2], 120)

    def test_gap_agrees_with_the_dimension_rule(self):
        # The two rules reach fresh/repeat differently — visit_gaps from the
        # fact's own ordering, customer_type_from_first_purchase from the
        # published dimension — and must never disagree.
        df = _visits([("c1", "2026-03-01", 1), ("c1", "2026-01-05", 1), ("c2", "2026-01-05", 1)])
        expected = _classify(df).sort_values(["customer_id", "date"]).customer_type.tolist()
        self.assertEqual(visit_gaps(df, "date").customer_type.tolist(), expected)

    def test_lapse_days_mid_history_and_at_the_end(self):
        df = _visits([
            ("c1", "2026-01-01", 1),
            ("c1", "2026-06-01", 1),      # lapsed 2026-04-01 (Jan-1 + 90d), reactivated Jun-1
            ("c2", "2026-02-01", 1),      # never came back
        ])
        g = visit_gaps(df, "date")
        lapses = lapse_days(g, "2026-08-31").sort_values(["customer_id", "day"])
        self.assertEqual(
            [(r.customer_id, r.day.strftime("%Y-%m-%d")) for r in lapses.itertuples()],
            [("c1", "2026-04-01"), ("c1", "2026-08-30"), ("c2", "2026-05-02")],
        )
        # as_of before c1's second lapse would mature: only the two earlier events
        early = lapse_days(g, "2026-08-01")
        self.assertEqual(len(early), 2)

    def test_exactly_lapse_days_gap_is_not_a_reactivation(self):
        second = (pd.Timestamp("2026-01-01") + pd.Timedelta(days=LAPSE_DAYS)).strftime("%Y-%m-%d")
        df = _visits([("c1", "2026-01-01", 1), ("c1", second, 1)])
        g = visit_gaps(df, "date")
        self.assertFalse(g.reactivated.iloc[1])
        self.assertEqual(len(lapse_days(g, "2026-01-01")), 0)


if __name__ == "__main__":
    unittest.main()
