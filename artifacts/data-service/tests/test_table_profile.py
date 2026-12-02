"""table_profile.py — the runtime twin of scripts/profile_table.py and the
backing for GET /data/v3/profile/<table> (agent-profile-table, 16-Sep-2026).

Reads the real data/v3 (same convention as test_pulse_v3.py): a plain
file-backed table with a real date axis, a partitioned table large enough to
trigger the sampling bound, a derived table with no file of its own, and an
unknown name. Also checks the summaries-only contract: nothing in the output
is a raw row.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import main  # noqa: E402
import table_profile  # noqa: E402
from fastapi import HTTPException  # noqa: E402


def _assert_no_raw_rows(case: unittest.TestCase, p: dict) -> None:
    """Every column's summary is bounded metadata, never a row dump."""
    case.assertIn("columns", p)
    for col in p["columns"]:
        case.assertNotIn("rows", col)
        case.assertNotIn("values", col)
        top = col.get("topValues")
        if top is not None:
            case.assertLessEqual(len(top), table_profile.TOP_MAX)
            for v in top:
                case.assertEqual(set(v.keys()), {"value", "count"})


class DeclaredTableWithDateAxis(unittest.TestCase):
    """agg_trading_day: small (8,100 rows, well under LARGE_TABLE_ROWS), a
    real DATE column, a low-cardinality string dimension (grain_level)."""

    @classmethod
    def setUpClass(cls):
        cls.p = table_profile.profile("agg_trading_day", top=5)

    def test_shape(self):
        self.assertEqual(self.p["table"], "agg_trading_day")
        self.assertGreater(self.p["rows"], 0)
        self.assertFalse(self.p["sampled"])
        self.assertNotIn("sampleNote", self.p)

    def test_date_axis(self):
        self.assertEqual(self.p["dateColumn"], "date")
        self.assertIsNotNone(self.p["dateMin"])
        self.assertIsNotNone(self.p["dateMax"])
        self.assertIsInstance(self.p["missingDays"], int)
        self.assertGreaterEqual(self.p["missingDays"], 0)

    def test_column_classes_and_top_values_capped(self):
        by_name = {c["name"]: c for c in self.p["columns"]}
        self.assertEqual(by_name["date"]["class"], "date")
        self.assertEqual(by_name["net_sales_inr"]["class"], "metric")
        self.assertIn("min", by_name["net_sales_inr"])
        self.assertIn("median", by_name["net_sales_inr"])
        self.assertIn("max", by_name["net_sales_inr"])
        grain_level = by_name["grain_level"]
        self.assertEqual(grain_level["class"], "dimension")
        self.assertLessEqual(len(grain_level.get("topValues", [])), 5)  # top=5 was asked
        self.assertIn("grain_level", self.p["dimensions"])

    def test_null_rate_and_distinct_present_on_every_column(self):
        for col in self.p["columns"]:
            self.assertIn("nullRate", col)
            self.assertGreaterEqual(col["nullRate"], 0.0)
            self.assertLessEqual(col["nullRate"], 1.0)
            self.assertIn("distinct", col)

    def test_no_raw_rows(self):
        _assert_no_raw_rows(self, self.p)

    def test_top_is_clamped_to_top_max_even_if_asked_higher(self):
        p = table_profile.profile("agg_trading_day", top=999)
        by_name = {c["name"]: c for c in p["columns"]}
        self.assertLessEqual(len(by_name["grain_level"].get("topValues", [])), table_profile.TOP_MAX)


class PartitionedTableIsSampled(unittest.TestCase):
    """sales_line: 4.8M rows across monthly partitions — well over
    LARGE_TABLE_ROWS, so column stats must be windowed, and the response
    must say so."""

    @classmethod
    def setUpClass(cls):
        cls.p = table_profile.profile("sales_line", top=5)

    def test_sampled_and_disclosed(self):
        self.assertGreater(self.p["rows"], table_profile.LARGE_TABLE_ROWS)
        self.assertTrue(self.p["sampled"])
        self.assertIn("sampleNote", self.p)
        self.assertIn(str(table_profile.SAMPLE_WINDOW_DAYS), self.p["sampleNote"])

    def test_row_count_is_the_true_total_not_the_sample(self):
        # rows must be the manifest's full-history count, unaffected by the
        # windowed scan the column stats below it are computed over.
        import manifest as _manifest
        import v3 as _v3

        entry = _manifest.load(_v3.V3_DIR)["tables"]["sales_line"]
        self.assertEqual(self.p["rows"], entry["rows"])

    def test_date_axis_still_spans_full_history_despite_sampling(self):
        # The date axis (min/max/missing-days) is read off the FULL table,
        # not the sampled window — it should span ~18 months, not 90 days.
        self.assertEqual(self.p["dateColumn"], "date")
        span_days = (
            __import__("datetime").date.fromisoformat(str(self.p["dateMax"])[:10])
            - __import__("datetime").date.fromisoformat(str(self.p["dateMin"])[:10])
        ).days
        self.assertGreater(span_days, table_profile.SAMPLE_WINDOW_DAYS)

    def test_no_raw_rows(self):
        _assert_no_raw_rows(self, self.p)


class DerivedTableWithNoFile(unittest.TestCase):
    """drop_sellthrough: v3._DERIVED, no Parquet file of its own — must
    resolve through engine.relation()'s registered-pandas-frame path, not a
    read_parquet(), and must not be in the manifest (file-backed tables
    only)."""

    def test_profiles_without_a_file(self):
        p = table_profile.profile("drop_sellthrough", top=5)
        self.assertEqual(p["table"], "drop_sellthrough")
        self.assertGreaterEqual(p["rows"], 0)
        self.assertIsInstance(p["columns"], list)
        self.assertGreater(len(p["columns"]), 0)

    def test_not_in_the_manifest(self):
        import manifest as _manifest
        import v3 as _v3

        entry = _manifest.load(_v3.V3_DIR)
        self.assertNotIn("drop_sellthrough", entry["tables"])


class UnknownTableName(unittest.TestCase):
    def test_profile_raises_profile_error(self):
        with self.assertRaises(table_profile.ProfileError):
            table_profile.profile("not_a_real_table_at_all")

    def test_route_turns_it_into_a_clean_404(self):
        with self.assertRaises(HTTPException) as ctx:
            main.v3_profile_table("not_a_real_table_at_all", top=8)
        self.assertEqual(ctx.exception.status_code, 404)


class TableNamesRoute(unittest.TestCase):
    def test_lists_manifest_tables_sorted(self):
        names = main.v3_table_names()
        self.assertEqual(names, sorted(names))
        self.assertIn("dim_store", names)
        self.assertIn("agg_trading_day", names)
        self.assertIn("sales_line", names)
        # A derived table with no file is not a manifest entry — it needs no
        # discovery line, since a name the semantic layer already knows
        # (schema.ts's realSource for the legacy-named tables) is reachable
        # through describe_table already.
        self.assertNotIn("drop_sellthrough", names)


if __name__ == "__main__":
    unittest.main()
