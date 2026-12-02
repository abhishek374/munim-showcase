"""Pure tests for date_window.py — no pandas, no FastAPI, no data.

Run from artifacts/data-service:
    python -m unittest discover -s tests -t . -p "test_*.py"
"""

import os
import sys
import unittest
from datetime import date as Date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from date_window import (  # noqa: E402
    DateRangeError,
    last_complete_month,
    normalize_date_range,
    resolve_window,
    shift_days,
    window_meta,
)

LATEST = "2026-09-01"  # a Tuesday
# The real dataset's edge on 10-Sep-2026, and the case that motivated
# calendarMonths: "last month" here is JULY, not a week-old August.
EDGE = "2026-08-08"


class ResolveWindowTests(unittest.TestCase):
    def test_no_range(self):
        self.assertIsNone(resolve_window(LATEST, None))
        self.assertIsNone(resolve_window(LATEST, {}))

    def test_last_n_days_ends_on_latest(self):
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 1}), ("2026-09-01", "2026-09-01"))
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 7}), ("2026-08-26", "2026-09-01"))

    def test_same_day_last_week(self):
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 1, "offsetDays": 7}), ("2026-08-25", "2026-08-25"))

    def test_offset_days_keeps_window_length(self):
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 7, "offsetDays": 7}), ("2026-08-19", "2026-08-25"))
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 7, "offsetDays": 3}), ("2026-08-23", "2026-08-29"))

    def test_offset_periods_is_whole_periods(self):
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 7, "offsetPeriods": 1}), ("2026-08-19", "2026-08-25"))
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 7, "offsetPeriods": 0}), ("2026-08-26", "2026-09-01"))
        # offsetPeriods 1 on a 1-day window == offsetDays 1
        self.assertEqual(resolve_window(LATEST, {"lastNDays": 1, "offsetPeriods": 1}), ("2026-08-31", "2026-08-31"))

    def test_offsets_add_up(self):
        self.assertEqual(shift_days({"lastNDays": 7, "offsetPeriods": 1, "offsetDays": 2}), 9)
        self.assertEqual(
            resolve_window(LATEST, {"lastNDays": 7, "offsetPeriods": 1, "offsetDays": 2}),
            ("2026-08-17", "2026-08-23"),
        )

    def test_explicit_window_shifted(self):
        self.assertEqual(
            resolve_window(LATEST, {"start": "2026-08-08", "end": "2026-08-08", "offsetDays": 7}),
            ("2026-08-01", "2026-08-01"),
        )
        self.assertEqual(resolve_window(LATEST, {"start": "2026-08-08"}), ("2026-08-08", None))
        self.assertEqual(resolve_window(LATEST, {"end": "2026-08-08", "offsetDays": 1}), (None, "2026-08-07"))

    def test_mtd(self):
        self.assertEqual(resolve_window(LATEST, {"mtd": True}), ("2026-09-01", "2026-09-01"))
        self.assertEqual(resolve_window("2026-08-20", {"mtd": True}), ("2026-08-01", "2026-08-20"))

    def test_latest_may_carry_a_time(self):
        self.assertEqual(
            resolve_window("2026-09-01 00:00:00", {"lastNDays": 1, "offsetDays": 7}),
            ("2026-08-25", "2026-08-25"),
        )


class CalendarMonthTests(unittest.TestCase):
    """calendarMonths — the N COMPLETE calendar months ending with the last
    complete month before the latest day on record."""

    def test_last_month_is_the_last_complete_month(self):
        # The bug this closes: "last month" on a data edge of 8 August is JULY.
        self.assertEqual(resolve_window(EDGE, {"calendarMonths": 1}), ("2026-07-01", "2026-07-31"))

    def test_three_months_is_may_to_july(self):
        self.assertEqual(resolve_window(EDGE, {"calendarMonths": 3}), ("2026-05-01", "2026-07-31"))

    def test_offset_months_shifts_whole_months(self):
        # "vs the month before" — June, not "31 days earlier".
        self.assertEqual(
            resolve_window(EDGE, {"calendarMonths": 1, "offsetMonths": 1}), ("2026-06-01", "2026-06-30")
        )
        # A three-month block against the three before it.
        self.assertEqual(
            resolve_window(EDGE, {"calendarMonths": 3, "offsetMonths": 3}), ("2026-02-01", "2026-04-30")
        )
        # offsetMonths 0 is the unshifted block.
        self.assertEqual(
            resolve_window(EDGE, {"calendarMonths": 1, "offsetMonths": 0}), ("2026-07-01", "2026-07-31")
        )

    def test_crosses_the_year_boundary(self):
        self.assertEqual(resolve_window("2026-01-05", {"calendarMonths": 1}), ("2025-12-01", "2025-12-31"))
        self.assertEqual(resolve_window("2026-01-05", {"calendarMonths": 3}), ("2025-10-01", "2025-12-31"))
        self.assertEqual(
            resolve_window("2026-01-05", {"calendarMonths": 1, "offsetMonths": 1}), ("2025-11-01", "2025-11-30")
        )
        # 13 months back from December 2025 is November 2024 — the arithmetic
        # is month-index based, not a naive year -= 1.
        self.assertEqual(
            resolve_window("2026-01-05", {"calendarMonths": 1, "offsetMonths": 13}), ("2024-11-01", "2024-11-30")
        )

    def test_a_month_whose_last_day_is_on_record_is_complete(self):
        # Latest 2026-07-31: July IS complete, so "last month" is July itself.
        self.assertEqual(resolve_window("2026-07-31", {"calendarMonths": 1}), ("2026-07-01", "2026-07-31"))
        # One day earlier it is not.
        self.assertEqual(resolve_window("2026-07-30", {"calendarMonths": 1}), ("2026-06-01", "2026-06-30"))
        self.assertEqual(last_complete_month(Date(2026, 7, 31)), Date(2026, 7, 1))
        self.assertEqual(last_complete_month(Date(2026, 7, 30)), Date(2026, 6, 1))

    def test_february_lengths(self):
        self.assertEqual(resolve_window("2026-03-04", {"calendarMonths": 1}), ("2026-02-01", "2026-02-28"))
        self.assertEqual(resolve_window("2024-03-04", {"calendarMonths": 1}), ("2024-02-01", "2024-02-29"))

    def test_latest_may_carry_a_time(self):
        self.assertEqual(
            resolve_window("2026-08-08 00:00:00", {"calendarMonths": 1}), ("2026-07-01", "2026-07-31")
        )

    def test_shift_days_is_zero_for_a_month_window(self):
        # calendarMonths shifts in MONTHS; nothing may read it as a day offset.
        self.assertEqual(shift_days({"calendarMonths": 3, "offsetMonths": 2}), 0)

    def test_normalize_keeps_and_drops(self):
        self.assertEqual(normalize_date_range({"calendarMonths": 1}), {"calendarMonths": 1})
        self.assertEqual(
            normalize_date_range({"calendarMonths": "2", "offsetMonths": 1.0}),
            {"calendarMonths": 2, "offsetMonths": 1},
        )
        # A zero offset is dropped, as it is for the day-grain offsets.
        self.assertEqual(
            normalize_date_range({"calendarMonths": 1, "offsetMonths": 0}), {"calendarMonths": 1}
        )

    def test_rejects_bad_month_shapes(self):
        bad = [
            {"calendarMonths": 0},
            {"calendarMonths": -1},
            {"calendarMonths": 1.5},
            {"calendarMonths": True},
            {"offsetMonths": 1},
            {"calendarMonths": 1, "offsetMonths": -1},
            {"calendarMonths": 1, "lastNDays": 30},
            {"calendarMonths": 1, "mtd": True},
            {"calendarMonths": 1, "start": "2026-07-01"},
            {"calendarMonths": 1, "end": "2026-07-31"},
            {"calendarMonths": 1, "offsetDays": 30},
            {"calendarMonths": 1, "offsetPeriods": 1},
        ]
        for dr in bad:
            with self.subTest(dr=dr):
                with self.assertRaises(DateRangeError):
                    normalize_date_range(dr)


class WindowMetaTests(unittest.TestCase):
    """window_meta — what the executor echoes back as meta.window."""

    def test_plain_window_carries_no_flag(self):
        self.assertEqual(window_meta(EDGE, {"lastNDays": 7}), {"start": "2026-08-02", "end": "2026-08-08"})
        self.assertEqual(window_meta(EDGE, {"calendarMonths": 1}), {"start": "2026-07-01", "end": "2026-07-31"})
        # mtd ends AT the edge by construction, so it is never truncated.
        self.assertEqual(window_meta(EDGE, {"mtd": True}), {"start": "2026-08-01", "end": "2026-08-08"})

    def test_explicit_range_past_the_edge_is_flagged(self):
        # The 10-Sep failure, as the planner actually emitted it: the window
        # runs to 31 August but the data stops on the 8th.
        self.assertEqual(
            window_meta(EDGE, {"start": "2026-08-01", "end": "2026-08-31"}),
            {"start": "2026-08-01", "end": "2026-08-31", "truncatedToLatest": True, "latest": "2026-08-08"},
        )

    def test_a_range_ending_on_the_edge_is_not_truncated(self):
        self.assertEqual(
            window_meta(EDGE, {"start": "2026-08-01", "end": "2026-08-08"}),
            {"start": "2026-08-01", "end": "2026-08-08"},
        )

    def test_an_open_ended_range_is_not_truncated(self):
        # No end means "to the end of the data" — that is not overrunning it.
        self.assertEqual(window_meta(EDGE, {"start": "2026-08-01"}), {"start": "2026-08-01", "end": None})

    def test_no_range(self):
        self.assertIsNone(window_meta(EDGE, None))
        self.assertIsNone(window_meta(EDGE, {}))


class NormalizeTests(unittest.TestCase):
    def test_accepts_numeric_strings_and_integral_floats(self):
        self.assertEqual(normalize_date_range({"lastNDays": "1", "offsetDays": 7.0}), {"lastNDays": 1, "offsetDays": 7})

    def test_drops_zero_offsets(self):
        self.assertEqual(normalize_date_range({"lastNDays": 7, "offsetPeriods": 0, "offsetDays": 0}), {"lastNDays": 7})

    def test_rejects_bad_shapes(self):
        bad = [
            "yesterday",
            {"sameDayLastWeek": True},
            {"lastNDays": 0},
            {"lastNDays": 1.5},
            {"lastNDays": True},
            {"offsetDays": 7},
            {"lastNDays": 1, "offsetDays": -1},
            {"offsetPeriods": 1, "start": "2026-08-01"},
            {"mtd": True, "offsetDays": 7},
            {"mtd": True, "lastNDays": 1},
            {"lastNDays": 1, "start": "2026-08-01"},
            {"lastMonth": True},
            {"calendarMonths": 0},
            {"start": "08/01/2026"},
            {"start": "2026-13-40"},
            {"start": "2026-08-09", "end": "2026-08-08"},
        ]
        for dr in bad:
            with self.subTest(dr=dr):
                with self.assertRaises(DateRangeError):
                    normalize_date_range(dr)


if __name__ == "__main__":
    unittest.main()
