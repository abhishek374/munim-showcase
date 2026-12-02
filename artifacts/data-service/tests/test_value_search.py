"""value_search.py — GET /data/v3/values/search (agent-value-discovery, 16-Sep-2026).

Reads the real data/v3 (same convention as test_table_profile.py). Covers the
five cases the task asked for — a misspelling, a partial name, a duplicate
name resolving to several ids, no match, and a low-cardinality column — plus
the SCD2 (`is_current`) and determinism guarantees the module docstring
promises, and a probe confirming the DuckDB build this repo pins actually
ships `jaro_winkler_similarity` (the module's docstring cites this file for
that confirmation).
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import main  # noqa: E402 — registers DATA_V3_DIR etc. before engine/v3 read it
import engine  # noqa: E402
import value_search  # noqa: E402


class DuckDbSimilarityFunctionsShip(unittest.TestCase):
    """The scoring functions value_search.py depends on actually exist in
    this project's pinned duckdb==1.5.5 — a version bump that dropped or
    renamed one of these should fail loudly here, not as a 500 on the
    endpoint the first time a real question hits it."""

    def test_jaro_winkler_similarity_and_strip_accents_exist(self):
        df = engine.run_sql("SELECT jaro_winkler_similarity('koramangla', 'koramangala') AS s")
        self.assertGreater(df["s"].iloc[0], 0.9)
        df = engine.run_sql("SELECT strip_accents('Décor') AS s")
        self.assertEqual(df["s"].iloc[0], "Decor")
        df = engine.run_sql("SELECT contains(lower('Belly Pot Candle - Pink'), lower('belly pot')) AS s")
        self.assertTrue(bool(df["s"].iloc[0]))


class Misspelling(unittest.TestCase):
    """"How did Koramangla do last week?" — the discovery-5 bank's own
    example. A single missing letter must resolve to exactly one confident
    candidate, the real store, with its store_id."""

    def test_single_confident_candidate(self):
        r = value_search.search("dim_store", "store_name", "Koramangla", k=5)
        self.assertEqual(r["idColumn"], "store_id")
        self.assertTrue(r["isCurrentOnly"])  # dim_store is SCD2
        self.assertGreaterEqual(len(r["candidates"]), 1)
        top = r["candidates"][0]
        self.assertEqual(top["value"], "Koramangala")
        self.assertEqual(top["id"], "s2")
        self.assertGreater(top["score"], 0.9)
        # Confidently ahead of the next candidate — the caller's "exactly
        # one above the bar" decision needs real separation, not a coin flip.
        if len(r["candidates"]) > 1:
            self.assertGreater(top["score"] - r["candidates"][1]["score"], 0.2)


class PartialName(unittest.TestCase):
    """A partial SKU name that is a real substring of several current SKUs —
    must come back as SEVERAL tied, high-scoring candidates, not one guess."""

    def test_partial_name_matches_several_skus(self):
        r = value_search.search("dim_sku", "sku_name", "Belly Pot Candle", k=10)
        self.assertEqual(r["idColumn"], "sku_id")
        values = {c["value"] for c in r["candidates"]}
        self.assertIn("Belly Pot Candle - Pink", values)
        matching = [c for c in r["candidates"] if c["value"] == "Belly Pot Candle - Pink"]
        # dim_sku has 3 current SKUs named exactly this (verified against
        # data/v3 on 16-Sep) — every one must come back, each with its own id.
        self.assertEqual(len(matching), 3)
        ids = {c["id"] for c in matching}
        self.assertEqual(len(ids), 3)
        for c in matching:
            self.assertGreater(c["score"], 0.9)


class DuplicateNameSeveralIds(unittest.TestCase):
    """An EXACT name shared by two different current SKUs — both must come
    back tied at the top score, not silently collapsed to one."""

    def test_exact_duplicate_name_returns_both_ids(self):
        r = value_search.search("dim_sku", "sku_name", "Scented Fruits Candles", k=5)
        top_value_rows = [c for c in r["candidates"] if c["score"] == 1.0]
        self.assertEqual(len(top_value_rows), 2)
        ids = {c["id"] for c in top_value_rows}
        self.assertEqual(len(ids), 2)
        for c in top_value_rows:
            self.assertEqual(c["value"], "Scented Fruits Candles")


class NoMatch(unittest.TestCase):
    def test_nonsense_query_returns_no_candidates(self):
        r = value_search.search("dim_store", "store_name", "glorbnaxfoo", k=5)
        self.assertEqual(r["candidates"], [])
        self.assertEqual(r["truncated"], False)


class LowCardinalityColumn(unittest.TestCase):
    """dim_store.store_name is exactly the low-cardinality shape
    column-values.generated.ts already covers — the endpoint must still work
    for it (part 3 of the task: distinct_values points EVERY column at this
    endpoint, not only high-cardinality ones), and an exact query is a
    same-value top hit."""

    def test_exact_value_scores_1(self):
        r = value_search.search("dim_store", "store_name", "Jayanagar", k=3)
        self.assertEqual(r["candidates"][0]["value"], "Jayanagar")
        self.assertEqual(r["candidates"][0]["score"], 1.0)
        self.assertEqual(r["candidates"][0]["id"], "s1")


class AllValues(unittest.TestCase):
    """A small column lists every stored value, most rows first (2-Oct J6: the
    caller resolves "instagram" to a stored `ig`, or names what exists); a
    high-cardinality one does not."""

    def test_small_column_lists_every_value_by_rows(self):
        r = value_search.search("dim_store", "store_name", "glorbnaxfoo", k=5)
        self.assertEqual(r["candidates"], [])
        names = [v["value"] for v in r["allValues"]]
        self.assertIn("Jayanagar", names)
        self.assertEqual(len(names), len(set(names)))
        rows = [v["rows"] for v in r["allValues"]]
        self.assertEqual(rows, sorted(rows, reverse=True))

    def test_large_column_does_not(self):
        n = engine.run_sql(f"SELECT COUNT(DISTINCT sku_name) c FROM {engine.relation('dim_sku')} WHERE is_current").iloc[0, 0]
        r = value_search.search("dim_sku", "sku_name", "candle", k=5)
        if int(n) > value_search.ALL_VALUES_MAX:
            self.assertIsNone(r["allValues"])


class ScdCurrentOnly(unittest.TestCase):
    """dim_sku is SCD2 with 6 historical (non-current) rows alongside 120
    current ones (verified against data/v3 on 16-Sep) — a search must never
    resolve to a superseded row."""

    def test_historical_rows_excluded(self):
        src = engine.relation("dim_sku")
        total_rows = engine.run_sql(f"SELECT COUNT(*) c FROM {src}").iloc[0, 0]
        current_rows = engine.run_sql(f"SELECT COUNT(*) c FROM {src} WHERE is_current").iloc[0, 0]
        self.assertGreater(int(total_rows), int(current_rows))  # the fixture actually has history to exclude
        r = value_search.search("dim_sku", "sku_name", "Belly Pot Candle", k=50)
        # every id returned must be a CURRENT sku_id
        current_ids = set(engine.run_sql(f"SELECT sku_id FROM {src} WHERE is_current")["sku_id"])
        for c in r["candidates"]:
            self.assertIn(c["id"], current_ids)


class Determinism(unittest.TestCase):
    def test_same_query_same_ranking_twice(self):
        a = value_search.search("dim_sku", "sku_name", "candle", k=10)
        b = value_search.search("dim_sku", "sku_name", "candle", k=10)
        self.assertEqual(a["candidates"], b["candidates"])


class Errors(unittest.TestCase):
    def test_unknown_table(self):
        with self.assertRaises(value_search.ValueSearchError):
            value_search.search("not_a_real_table", "x", "y")

    def test_unknown_column(self):
        with self.assertRaises(value_search.ValueSearchError):
            value_search.search("dim_store", "not_a_real_column", "y")

    def test_empty_query(self):
        with self.assertRaises(value_search.ValueSearchError):
            value_search.search("dim_store", "store_name", "   ")


class Describe(unittest.TestCase):
    """describe() — the disc-02 case: 3 current dim_sku rows sharing the
    exact sku_name 'Belly Pot Candle - Pink', distinguished only by
    subcategory/list_price/character_ip/discontinued_date/occasion_tag."""

    def test_belly_pot_candle_skus(self):
        rows = value_search.describe("dim_sku", "sku_id", ["sku-candles-01", "sku-candles-08", "sku-candles-15"])
        by_id = {r["id"]: r for r in rows}
        self.assertEqual(set(by_id), {"sku-candles-01", "sku-candles-08", "sku-candles-15"})
        self.assertEqual(by_id["sku-candles-01"]["subcategory"], "soy-candle")
        self.assertEqual(by_id["sku-candles-01"]["list_price"], 669)
        self.assertIsNone(by_id["sku-candles-01"]["character_ip"])
        self.assertIsNone(by_id["sku-candles-01"]["discontinued_date"])
        self.assertEqual(by_id["sku-candles-08"]["subcategory"], "wax-melt-set")
        self.assertEqual(by_id["sku-candles-08"]["list_price"], 1089)
        self.assertEqual(by_id["sku-candles-08"]["character_ip"], "Hello Kitty")
        self.assertEqual(by_id["sku-candles-15"]["subcategory"], "votive-trio")
        self.assertEqual(by_id["sku-candles-15"]["list_price"], 259)
        self.assertIsNotNone(by_id["sku-candles-15"]["discontinued_date"])
        self.assertEqual(by_id["sku-candles-15"]["occasion_tag"], "diwali")

    def test_a_stale_or_typo_id_is_just_absent_never_an_error(self):
        rows = value_search.describe("dim_sku", "sku_id", ["sku-candles-01", "not-a-real-sku-id"])
        self.assertEqual([r["id"] for r in rows], ["sku-candles-01"])

    def test_empty_ids_returns_empty_no_query_at_all(self):
        self.assertEqual(value_search.describe("dim_sku", "sku_id", []), [])

    def test_a_table_with_no_declared_describe_columns_raises(self):
        with self.assertRaises(value_search.DescribeError):
            value_search.describe("dim_store", "store_id", ["s2"])

    def test_unknown_id_column_raises(self):
        with self.assertRaises(value_search.DescribeError):
            value_search.describe("dim_sku", "not_a_real_column", ["sku-candles-01"])


class RouteWiring(unittest.TestCase):
    """The FastAPI route itself, through main.py's TestClient-free direct
    call — status codes for the unknown-table (404) vs malformed-request
    (400) cases the module raises for."""

    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        cls.client = TestClient(main.app)

    def test_ok(self):
        r = self.client.get("/data/v3/values/search", params={"table": "dim_store", "column": "store_name", "query": "Koramangla"})
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["candidates"][0]["value"], "Koramangala")

    def test_unknown_table_is_404(self):
        r = self.client.get("/data/v3/values/search", params={"table": "nope", "column": "x", "query": "y"})
        self.assertEqual(r.status_code, 404)

    def test_unknown_column_is_400(self):
        r = self.client.get("/data/v3/values/search", params={"table": "dim_store", "column": "nope", "query": "y"})
        self.assertEqual(r.status_code, 400)

    def test_missing_query_param_is_422(self):
        r = self.client.get("/data/v3/values/search", params={"table": "dim_store", "column": "store_name"})
        self.assertEqual(r.status_code, 422)  # FastAPI's own required-param validation

    def test_describe_ok(self):
        r = self.client.get("/data/v3/values/describe", params={"table": "dim_sku", "idColumn": "sku_id", "ids": "sku-candles-01,sku-candles-08,sku-candles-15"})
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(len(body["candidates"]), 3)

    def test_describe_table_with_no_allowlist_is_404(self):
        r = self.client.get("/data/v3/values/describe", params={"table": "dim_store", "idColumn": "store_id", "ids": "s2"})
        self.assertEqual(r.status_code, 404)

    def test_describe_missing_ids_is_400(self):
        r = self.client.get("/data/v3/values/describe", params={"table": "dim_sku", "idColumn": "sku_id", "ids": "   "})
        self.assertEqual(r.status_code, 400)


if __name__ == "__main__":
    unittest.main()
