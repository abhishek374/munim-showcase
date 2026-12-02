"""Pure tests for virtual_dims/dates.py — no FastAPI, no data files.

The `week` dimension has two spellings of one rule (Python and SQL) and a
third, older one in v3's pandas builders. These pin all three to each other:
if they ever disagree, a weekly rollup over a day-grain fact and the published
`agg_customer_week.week_ending` would name different buckets, and a
"week on week" answer would silently compare unlike weeks.

Run from artifacts/data-service:
    python -m pytest tests/test_virtual_dims_dates.py -q
"""

import os
import sys
import unittest
from datetime import date as Date, datetime as DateTime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from virtual_dims.dates import (  # noqa: E402
    WEEK_ENDS_ON, week_ending, week_ending_sql,
)


class WeekEndingRuleTests(unittest.TestCase):
    def test_known_dates_land_on_the_saturday_that_ends_their_week(self):
        # 2026-08-08 is a Saturday; the week it ends runs Sun 2026-08-02 .. Sat.
        cases = {
            "2026-08-02": "2026-08-08",  # Sunday — the first day of that week
            "2026-08-03": "2026-08-08",  # Monday
            "2026-08-05": "2026-08-08",  # Wednesday
            "2026-08-07": "2026-08-08",  # Friday
            "2026-08-08": "2026-08-08",  # Saturday — its own week-ending date
            "2026-08-09": "2026-08-15",  # the next Sunday starts the next week
        }
        for day, want in cases.items():
            self.assertEqual(week_ending(day), want, day)

    def test_a_saturday_is_its_own_week_ending_date(self):
        sat = Date(2026, 8, 8)
        self.assertEqual(sat.weekday(), WEEK_ENDS_ON)
        self.assertEqual(week_ending(sat), sat.isoformat())

    def test_the_boundary_is_between_saturday_and_sunday_not_anywhere_else(self):
        """Every day of one whole week shares a label; the next day does not."""
        sunday = Date(2026, 8, 2)
        labels = [week_ending(sunday + timedelta(days=i)) for i in range(7)]
        self.assertEqual(set(labels), {"2026-08-08"})
        self.assertEqual(week_ending(sunday + timedelta(days=7)), "2026-08-15")

    def test_every_day_of_a_year_is_labelled_with_a_saturday_at_most_six_days_ahead(self):
        day = Date(2025, 1, 1)
        for _ in range(400):
            label = Date.fromisoformat(week_ending(day))
            self.assertEqual(label.weekday(), WEEK_ENDS_ON, day)
            self.assertTrue(0 <= (label - day).days <= 6, day)
            day += timedelta(days=1)

    def test_the_label_sorts_in_calendar_order_as_a_plain_string(self):
        """Why week-ENDING ISO dates and not "2026-W32": the grouped result is
        ordered by a plain ORDER BY on the key, with no second sort column."""
        days = [Date(2025, 12, 20) + timedelta(days=i) for i in range(40)]
        labels = [week_ending(d) for d in days]
        self.assertEqual(sorted(set(labels)), sorted(set(labels), key=Date.fromisoformat))

    def test_it_accepts_every_shape_a_v3_date_column_takes(self):
        want = "2026-08-08"
        for value in (Date(2026, 8, 5),
                      DateTime(2026, 8, 5, 17, 42, 3),
                      "2026-08-05",
                      "2026-08-05T17:42:03",
                      "2026-08-05 17:42:03.123"):
            self.assertEqual(week_ending(value), want, repr(value))


class WeekEndingSqlTests(unittest.TestCase):
    """The SQL twin, run in DuckDB against the Python one. duckdb is a hard
    dependency of the service, so this stays a pure test — no data files."""

    @staticmethod
    def _labels(values, expr="d"):
        import duckdb

        rows = ", ".join(f"('{v}')" for v in values)
        sql = (f"SELECT d, {week_ending_sql(expr)} AS w "
               f"FROM (VALUES {rows}) AS t(d) ORDER BY 1")
        return {d: w for d, w in duckdb.sql(sql).fetchall()}

    def test_sql_agrees_with_python_on_every_day_of_a_year(self):
        days = [(Date(2025, 1, 1) + timedelta(days=i)).isoformat() for i in range(400)]
        got = self._labels(days)
        self.assertEqual(got, {d: week_ending(d) for d in days})

    def test_sunday_is_the_case_a_sign_preserving_modulo_gets_wrong(self):
        """(5 - 6) % 7 is -1 in DuckDB and 6 in pandas — a Sunday is the ONE
        row a naive expression would file in the previous week."""
        got = self._labels(["2026-08-02", "2026-08-09"])
        self.assertEqual(got, {"2026-08-02": "2026-08-08", "2026-08-09": "2026-08-15"})

    def test_a_timestamp_column_buckets_like_its_calendar_day(self):
        got = self._labels(["2026-08-05 23:59:59", "2026-08-08 00:00:01"])
        self.assertEqual(set(got.values()), {"2026-08-08"})

    def test_it_matches_the_pandas_rule_the_weekly_tables_are_built_with(self):
        """v3._saturday_week_ending is the third spelling — the one
        agg_customer_week.week_ending and sku_weekly_sales were published
        with. A `week` grouping must land in the same bucket they did."""
        import pandas as pd

        days = pd.to_datetime([Date(2025, 3, 1) + timedelta(days=i) for i in range(200)])
        s = pd.Series(days)
        pandas_rule = s + pd.to_timedelta((WEEK_ENDS_ON - s.dt.weekday) % 7, unit="D")
        self.assertEqual(
            [d.strftime("%Y-%m-%d") for d in pandas_rule],
            [week_ending(d.date()) for d in s],
        )


if __name__ == "__main__":
    unittest.main()
