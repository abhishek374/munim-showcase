"""Guard: no fact table is decoded into pandas. Not "rarely" — never.

This started as a two-table rule about `metrics/web_flow.py` (the 5GB incident
was fifteen separately decoded copies of `fact_web_event` held by a
per-column-list cache) and grew, table by table, into a service-wide one. It
was also, until 8-Sep-2026, CONDITIONAL: the runtime halves ran only under
`METRIC_ENGINE=duckdb`, because the pandas engine was still a supported mode
and under it every one of these decodes was correct behaviour.

The pandas engine is gone. So the conditions are gone with it, and the rule
this file states is simply the rule:

* **Static.** A `v3.get_table("fact_…")` / `_cache.get("fact_…")` anywhere in
  the service is an offence unless it is on ALLOWED below with a reason. The
  list has one entry left (fact_price_change, 209 rows). Every "documented
  pandas fallback" entry — the body a reduced read was compiled from, kept
  while both engines existed — was deleted along with the body.

* **Runtime.** `v3.PANDAS_ROW_LIMIT` now enforces the same rule from inside:
  `_V3Cache` REFUSES to load a table at or over 100,000 rows and says what to
  do instead. The tests below check it from the outside anyway, by walking
  the board catalog — an in-code refusal proves the loader is honest, a
  catalog pass proves nothing asks.

* **Fallbacks.** `engine.fallbacks()` must be EMPTY. It used to be a list of
  recorded, legitimate decisions ("this ran on pandas because ..."); with no
  pandas body to fall back to, an entry means a builder reached a degraded
  path that should have been deleted.

Run from artifacts/data-service:
    python -m pytest tests/test_no_fact_table_in_pandas.py -q
"""
import ast
import os
import re
import sys
import unittest

_HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HERE)

# `v3.get_table("fact_x")`, `get_table("fact_x")` AND `_cache.get("fact_x")` —
# v3.py reaches its own table cache by the third spelling, so a scan for the
# first two would have declared v3.py clean while it decoded fact_order_line.
_GET_TABLE = re.compile(r'(?:get_table|_cache\.get)\(\s*["\'](fact_[A-Za-z0-9_]+)["\']')
# Tables big enough that loading one just to COMPUTE a cache key is itself
# the bug: `sources=` folds `id(v3.get_table(t))` into the key, so a builder
# that never touches the table would still decode it. Use `file_sources=`
# (the file's own size/mtime, no data read) for these.
_BIG = ("fact_web_event", "fact_web_event_item", "fact_order_line")

# (module, exact source line) -> why this whole-table decode is allowed.
# ONE entry, and it is a table smaller than most of the CSV dimensions.
ALLOWED = {
    ("metrics/pricing.py", 'ph = _apply_filters(v3.get_table("fact_price_change"), filters)'):
        "fact_price_change is 209 rows — a reduced read would cost more than the decode it saves, "
        "and this module's other read (sales_sku_day, for one date) is now v3._sales_latest_date",
}

# Specs the engine must answer without decoding their table: one per fact_*
# table a `simple` spec in schema.ts names, with the windows it supports.
# fact_web_event_item is the child of fact_web_event and carries no date
# column of its own, so a dateRange on it is a 400.
FACT_SPECS = [
    ({"kind": "simple", "table": "fact_web_event", "aggregation": "COUNT_DISTINCT",
      "column": "munim_session_id",
      "filters": [{"column": "event_name", "op": "eq", "value": "session_start"}]},
     [None, {"lastNDays": 28}]),
    ({"kind": "simple", "table": "fact_web_event_item", "aggregation": "SUM", "column": "line_value",
      "filters": [{"column": "item_action", "op": "eq", "value": "purchase"}]},
     [None]),
    ({"kind": "simple", "table": "fact_order_line", "aggregation": "SUM", "column": "net_sales_inr"},
     [None, {"lastNDays": 28}]),
    ({"kind": "simple", "table": "fact_returns", "aggregation": "SUM", "column": "refund_value_inr"},
     [None, {"lastNDays": 28}]),
    ({"kind": "simple", "table": "fact_price_change", "aggregation": "COUNT", "column": "price_change_id"},
     [None, {"lastNDays": 28}]),
    ({"kind": "simple", "table": "fact_site_probe_minute", "aggregation": "AVG", "column": "response_time_ms"},
     [None, {"lastNDays": 28}]),
]


def _service_modules():
    for root, dirs, files in os.walk(_HERE):
        dirs[:] = [d for d in dirs if d not in ("tests", "scripts", "__pycache__", ".venv", "venv", ".pytest_cache")]
        for name in sorted(files):
            if name.endswith(".py"):
                path = os.path.join(root, name)
                yield os.path.relpath(path, _HERE).replace("\\", "/"), path


def _code_lines(path):
    """(lineno, stripped line) for every line that is neither a comment nor
    inside a docstring — parsed, not guessed, so a `get_table("fact_…")`
    mentioned in prose is never mistaken for a call."""
    with open(path, encoding="utf-8") as f:
        src = f.read()
    doc_lines = set()
    try:
        tree = ast.parse(src)
    except SyntaxError:  # pragma: no cover
        return []
    for node in ast.walk(tree):
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            for i in range(node.lineno, (node.end_lineno or node.lineno) + 1):
                doc_lines.add(i)
    out = []
    for i, raw in enumerate(src.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#") or i in doc_lines:
            continue
        out.append((i, line))
    return out


class NoFactTableInPandasTests(unittest.TestCase):
    def test_every_fact_table_decode_is_on_the_allowlist(self):
        offenders = []
        for rel, path in _service_modules():
            for lineno, line in _code_lines(path):
                if _GET_TABLE.search(line) and (rel, line) not in ALLOWED:
                    offenders.append(f"{rel}:{lineno}: {line}")
        self.assertEqual(
            offenders, [],
            "a whole-table decode of a fact_* table is a memory decision, not an accident — read it "
            "through DuckDB (engine.relation / sql_reduce.frame), or add an ALLOWED entry with the "
            "reason:\n" + "\n".join(offenders),
        )

    def test_every_allowlist_entry_still_exists(self):
        """A stale exemption is how an allowlist stops meaning anything."""
        present = set()
        for rel, path in _service_modules():
            for _, line in _code_lines(path):
                if _GET_TABLE.search(line):
                    present.add((rel, line))
        stale = sorted(k for k in ALLOWED if k not in present)
        self.assertEqual(stale, [], f"remove these ALLOWED entries — the call sites are gone: {stale}")

    def test_every_allowlist_entry_carries_a_reason(self):
        thin = [k for k, v in ALLOWED.items() if len((v or "").split()) < 4]
        self.assertEqual(thin, [], f"each exemption needs a real reason, not a placeholder: {thin}")

    def test_big_event_tables_are_never_declared_as_sources(self):
        """`sources=` loads the whole table to compute a cache key — for these
        three that is the very decode the engine exists to avoid, and it
        would happen on a builder whose body never reads the table."""
        offenders = []
        for lineno, line in _code_lines(os.path.join(_HERE, "metrics", "web_flow.py")):
            m = re.search(r"@_cached_frame\((.*)\)", line)
            if not m:
                continue
            src = re.search(r"\bsources=\(([^)]*)\)", m.group(1))
            if src and any(t in src.group(1) for t in _BIG):
                offenders.append(f"metrics/web_flow.py:{lineno}: {line}")
        self.assertEqual(offenders, [], f"declare {' / '.join(_BIG)} as file_sources=, never sources= "
                                        "(a sources entry loads the whole table just to compute a key):\n"
                                        + "\n".join(offenders))

    def test_routes_never_load_fact_web_event(self):
        offenders = [f"web_flow_routes.py:{n}: {l}"
                     for n, l in _code_lines(os.path.join(_HERE, "web_flow_routes.py"))
                     if 'get_table("fact_web_event' in l]
        self.assertEqual(offenders, [])


class TableCacheRefusesALargeTableTests(unittest.TestCase):
    """The rule, enforced from inside the loader rather than only observed.

    A row-count limit rather than a list of names: a table that grows past
    the line is caught the day it does, not the day someone notices the RSS.
    """

    def test_the_limit_is_a_row_count_and_it_refuses(self):
        import v3

        with self.assertRaises(v3.TableTooLargeForPandas) as ctx:
            v3.get_table("fact_web_event")
        message = str(ctx.exception)
        self.assertIn("100,000-row limit", message)
        self.assertIn("engine.relation", message, "the refusal must name the alternative")

    def test_the_small_tables_it_exists_for_still_load(self):
        import v3

        for table in ("dim_sku", "dim_store", "agg_trading_day", "footfall"):
            self.assertTrue(len(v3.get_table(table)) >= 0, table)


class MetricExecutorDecodesNoFactTableTests(unittest.TestCase):
    """The executor answers the fact-table specs from the files themselves."""

    def test_metric_executor_never_puts_a_fact_table_in_the_v3_cache(self):
        import engine
        import main
        import v3

        with v3._cache._lock:
            for key in [k for k in list(v3._cache._frames) if k.startswith("fact_")]:
                v3._cache._frames.pop(key, None)
                v3._cache._loaded_at.pop(key, None)
                v3._cache._file_signatures.pop(key, None)

        engine.reset_fallbacks()
        for spec, windows in FACT_SPECS:
            for date_range in windows:
                main._run_spec(spec, [], [], date_range)

        loaded = sorted(k for k in v3._cache._frames if k.startswith("fact_"))
        self.assertEqual(
            loaded, [],
            f"the executor decoded {loaded} into pandas; fallbacks: {engine.fallbacks()}",
        )
        self.assertEqual(engine.fallbacks(), [], "a spec reached a degraded path")


class BoardCatalogPassTests(unittest.TestCase):
    """The whole-service exit condition, as a test rather than a hope.

    Walks all 48 endpoints the api-server materializes (board-catalog.ts plus
    the two web-flow shapes `scripts/mem_probe.py`'s default pass carries) and
    asserts that

      * no v3 table over LARGE_TABLE_ROWS rows ended up decoded into pandas —
        the six that used to be (inventory_snapshot 748,440; sales_sku_day
        545,772; fact_order_line 620,705; customer_visits 1,024,736;
        forecast_sku_day 470,540; fact_site_probe_minute 518,400) plus any
        future one, since the rule is a row count and not a list of names;
      * nothing recorded a fallback.

    The `_V3Cache` guard would now RAISE rather than let one through, so the
    first assertion is belt and braces — but it is the assertion that survives
    someone relaxing the guard, and it is cheap.
    """

    LARGE_TABLE_ROWS = 100_000
    CATALOG_TS = os.path.join(os.path.dirname(_HERE), "api-server", "src", "features",
                              "materializations", "board-catalog.ts")
    # The two shapes mem_probe's default pass walks that board-catalog.ts does
    # not carry — kept so "the catalog pass" means one thing here, in
    # scripts/goldens.py and in `mem_probe --catalog`.
    EXTRAS = ("web-flow/product-opportunities?days=30", "web-flow/journeys?days=7")

    def setUp(self):
        if not os.path.exists(self.CATALOG_TS):
            self.skipTest("board-catalog.ts not found")

    def _endpoints(self):
        with open(self.CATALOG_TS, encoding="utf-8") as f:
            src = f.read()
        pairs = re.findall(r'\{ path: "([^"]+)", query: "([^"]*)" \}', src)
        keys = [f"{p}?{q}" if q else p for p, q in pairs] + list(self.EXTRAS)
        out, seen = [], set()
        for key in keys:
            if key not in seen:
                seen.add(key)
                out.append(key)
        return out

    def test_a_full_catalog_pass_decodes_no_large_table_and_records_no_fallback(self):
        import engine
        import main
        import v3
        from fastapi.testclient import TestClient
        from metrics import web_flow as web

        with v3._cache._lock:
            v3._cache._frames.clear()
            v3._cache._loaded_at.clear()
            v3._cache._file_signatures.clear()
        with web._frame_cache_lock:
            web._frame_cache.clear()
        engine.reset_fallbacks()

        client = TestClient(main.app)
        endpoints = self._endpoints()
        statuses = {key: client.get("/data/v3/" + key).status_code for key in endpoints}

        self.assertEqual({s for s in statuses.values()}, {200},
                         {k: v for k, v in statuses.items() if v != 200})
        with v3._cache._lock:
            decoded = sorted(((len(df), name) for name, df in v3._cache._frames.items()), reverse=True)
        large = [f"{name} ({rows:,} rows)" for rows, name in decoded if rows > self.LARGE_TABLE_ROWS]
        self.assertEqual(
            large, [],
            f"a {len(endpoints)}-endpoint board-catalog pass decoded {large}. Read the table "
            f"through a reduced statement (sql_reduce.frame) instead. Everything decoded: "
            f"{[(n, f'{r:,}') for r, n in decoded]}. Fallbacks: {engine.fallbacks()}",
        )
        self.assertEqual(engine.fallbacks(), [],
                         f"a builder reached a degraded path during the catalog pass: {engine.fallbacks()}")


if __name__ == "__main__":
    unittest.main()
