"""One call per thing `metric_sql.py` has to get right.

This is what `tests/test_duckdb_parity.py` became. That file ran each of these
cases on both engines and asserted the answers matched; the pandas engine was
retired on 8-Sep-2026, so the comparison has nothing to compare to. The CASES
list survived it because the COVERAGE is the value, not the second engine: a
compiler change that breaks the derived `month`, the occasion exclusion, the
nullable-integer dimension cast or a one-hop join should fail on a named
feature here, not somewhere inside a board body.

Three assertions per case now, where there used to be one:

  * the answer equals the committed golden (`scripts/goldens.py --capture`,
    taken from the last build where the two engines agreed);
  * no fallback was recorded — with no pandas body behind it, a fallback
    means a degraded path that should have been deleted;
  * a case that used to be a documented REFUSAL (a CSV table, a derived
    table) answers, because `engine.relation` resolves every v3 table now.

The full sweep is gone with the harness. The wide net that replaced it is
`tests/test_goldens.py`: 48 catalog bodies byte for byte, a 60-call metric
grid, and 768 registry calls.

Run from artifacts/data-service:
    python -m pytest tests/test_metric_compiler.py -q
"""
import sys
from pathlib import Path

import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_SERVICE / "scripts"))

import engine  # noqa: E402
import goldens  # noqa: E402
import main  # noqa: E402
import metric_sql  # noqa: E402


@pytest.mark.slow
def test_every_compiler_feature_matches_its_golden():
    failures = goldens.check_compiler()
    assert not failures, "compiler answers moved:\n  " + "\n  ".join(failures)


def test_the_engine_is_duckdb_and_the_env_var_no_longer_switches_it(monkeypatch):
    """METRIC_ENGINE is accepted and ignored for one release.

    Rejecting it would turn a stale Fly config into a boot failure during the
    exact window someone would use to roll back — see
    engine.warn_if_engine_pinned. The contract is that setting it changes
    NOTHING, which is what this asserts.
    """
    assert engine.ENGINE_NAME == "duckdb"
    assert not hasattr(engine, "use_duckdb"), "the engine switch is gone; delete the caller too"
    assert not hasattr(engine, "engine_name"), "the engine switch is gone; delete the caller too"

    spec = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM",
            "column": "net_sales_inr",
            "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}
    unset = main._run_spec(spec, [], [], {"lastNDays": 7})
    monkeypatch.setenv("METRIC_ENGINE", "pandas")
    assert main._run_spec(spec, [], [], {"lastNDays": 7}) == unset
    assert engine.status()["engine"] == "duckdb"


# ── includeZeros: the entities a grouped result cannot contain ───────────────
# 9-Sep-2026: "which active SKUs sold nothing at all in the last 30 days?"
# planned dimension:["sku_id"] on sku_units, got 113 rows of a 120-SKU
# catalogue (a SKU with no sales has no row) and nothing in the payload said
# the list was a subset. The answer named three SKUs from an unrelated metric
# as the complete answer; the truth was seven. These pin the primitive that
# can express the question.
_UNITS = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}


def _sku_ground_truth(window_days: int = 30) -> set:
    """The zero-sales SKUs computed independently of the compiler — one raw
    statement over the two Parquet files, so this test cannot agree with a
    bug in the thing it is testing."""
    latest = main._metric_latest_day("sales_sku_day")
    start = (main.Date.fromisoformat(latest) - main.timedelta(days=window_days - 1)).isoformat()
    sql = f"""
        WITH pop AS (SELECT DISTINCT sku_id FROM {engine.relation('dim_sku')}
                     WHERE CAST(is_current AS BOOLEAN)),
             sold AS (SELECT DISTINCT sku_id FROM {engine.relation('sales_sku_day')}
                      WHERE substr(CAST(date AS VARCHAR), 1, 10) BETWEEN ? AND ?)
        SELECT pop.sku_id FROM pop LEFT JOIN sold USING (sku_id) WHERE sold.sku_id IS NULL
    """
    return set(engine.run_sql(sql, [start, latest])["sku_id"].tolist())


def test_include_zeros_returns_the_whole_roster_and_flags_the_entities_with_no_rows():
    rows = main._run_spec(_UNITS, ["sku_id"], [], {"lastNDays": 30}, include_zeros=True)
    plain = main._run_spec(_UNITS, ["sku_id"], [], {"lastNDays": 30})

    roster = {r["sku_id"] for r in rows}
    assert roster == set(_sku_ground_truth()) | {r["sku_id"] for r in plain}
    zero = {r["sku_id"] for r in rows if r["_noRows"]}
    assert zero == _sku_ground_truth()
    assert zero, "the fixture must actually contain SKUs with no sales, or this proves nothing"

    # SUM of no rows IS zero — that is arithmetic, so the cell is filled.
    assert all(r["value"] == 0 for r in rows if r["_noRows"])
    # Every row carries the flag: a ragged key set is rejected downstream.
    assert all("_noRows" in r for r in rows)
    # The rows that DO have data are untouched by the completion.
    by_id = {r["sku_id"]: r["value"] for r in rows}
    assert all(by_id[r["sku_id"]] == r["value"] for r in plain)

    meta = main._population_meta(main._DIMENSION_POPULATIONS["sku_id"], ["sku_id"], [], rows)
    assert meta["total"] == len(rows)
    assert meta["withNoRows"] == len(zero)
    assert meta["withData"] == len(plain)
    assert meta["table"] == "dim_sku"


def test_include_zeros_does_not_change_an_ordinary_dimensioned_call():
    """The control: the same call without the flag must be byte-identical to
    what it always returned — same rows, same keys, no marker."""
    plain = main._run_spec(_UNITS, ["sku_id"], [], {"lastNDays": 30})
    assert plain and all(set(r) == {"sku_id", "value"} for r in plain)


def test_include_zeros_fills_a_missing_average_with_null_not_zero():
    """0 is the truth for SUM/COUNT and a lie for AVG/MEDIAN/MAX — nobody
    measured an average for an entity with no observations."""
    avg = dict(_UNITS, aggregation="AVG")
    rows = main._run_spec(avg, ["sku_id"], [], {"lastNDays": 30}, include_zeros=True)
    missing = [r for r in rows if r["_noRows"]]
    assert missing and all(r["value"] is None for r in missing)


def test_population_filters_narrow_the_roster_not_the_measurement():
    cards = main._run_spec(
        _UNITS, ["sku_id"], [], {"lastNDays": 30}, include_zeros=True,
        population_filters=[{"column": "category", "op": "eq", "value": "Greeting Cards"}],
    )
    every = main._run_spec(_UNITS, ["sku_id"], [], {"lastNDays": 30}, include_zeros=True)
    assert 0 < len(cards) < len(every)
    assert {r["sku_id"] for r in cards} <= {r["sku_id"] for r in every}
    # Same measurement, just fewer entities in the roster.
    every_by_id = {r["sku_id"]: r["value"] for r in every}
    assert all(every_by_id[r["sku_id"]] == r["value"] for r in cards)


def test_include_zeros_completes_the_store_roster_including_web():
    rows = main._run_spec(_UNITS, ["store_id"], [], {"lastNDays": 30}, include_zeros=True)
    assert "web" in {r["store_id"] for r in rows}


@pytest.mark.parametrize("payload,expected", [
    ({"dimension": ["sku_id", "store_id"], "includeZeros": True}, "exactly one dimension"),
    ({"dimension": [], "includeZeros": True}, "exactly one dimension"),
    ({"dimension": ["date"], "includeZeros": True}, "not available for dimension"),
    ({"dimension": ["sku_id"],
      "populationFilters": [{"column": "category", "op": "eq", "value": "x"}]},
     "only apply with includeZeros"),
    ({"dimension": ["sku_id"], "includeZeros": True,
      "populationFilters": [{"column": "not_a_column", "op": "eq", "value": "x"}]},
     "unknown filter column"),
])
def test_include_zeros_refuses_loudly_rather_than_guessing(payload, expected):
    """Every refusal names the fix. Guessing a roster for an undeclared
    dimension would recreate exactly the bug this feature closes."""
    from fastapi import HTTPException

    body = {"spec": _UNITS, "dateRange": {"lastNDays": 30}, **payload}
    with pytest.raises(HTTPException) as e:
        main.compute_metric(body)
    assert e.value.status_code == 400
    assert expected in str(e.value.detail)


def test_include_zeros_refuses_a_ratio_and_a_baseline_window():
    from fastapi import HTTPException

    ratio = {"kind": "ratio", "numerator": dict(_UNITS, column="net_sales_inr"), "denominator": _UNITS}
    for spec, expected in [(ratio, "only supported for a simple metric"),
                           (dict(_UNITS, baselineWindow=7), "baselineWindow")]:
        with pytest.raises(HTTPException) as e:
            main.compute_metric({"spec": spec, "dimension": ["sku_id"],
                                 "dateRange": {"lastNDays": 30}, "includeZeros": True})
        assert expected in str(e.value.detail), spec


def test_the_endpoint_echoes_the_population_so_the_answer_can_state_the_denominator():
    """The half of the fix that is not SQL: returning all 120 rows is worth
    nothing if the caller still cannot tell the result is complete."""
    body = main.compute_metric({"spec": _UNITS, "dimension": ["sku_id"],
                                "dateRange": {"lastNDays": 30}, "includeZeros": True})
    pop = body["meta"]["population"]
    assert pop["dimension"] == "sku_id" and pop["table"] == "dim_sku"
    assert pop["withData"] + pop["withNoRows"] == pop["total"] == len(body["series"])
    assert pop["withNoRows"] == len(_sku_ground_truth())
    # And an ordinary call still carries no population key at all.
    plain = main.compute_metric({"spec": _UNITS, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    assert "population" not in plain["meta"]


def test_every_declared_population_is_readable_and_text_keyed():
    """An entry in the registry is a claim that this table IS the roster of
    the entity. A claim that does not resolve is worse than no entry."""
    for dim, pop in main._DIMENSION_POPULATIONS.items():
        schema = engine.table_schema(pop["table"])
        assert schema is not None, f"{dim}: {pop['table']} has no relation"
        assert pop["column"] in schema, f"{dim}: {pop['table']}.{pop['column']} missing"
        assert str(schema[pop["column"]]).startswith("VARCHAR"), dim
        for f in pop.get("filters") or []:
            assert f["column"] in schema, f"{dim}: roster filter on a missing column"


def test_a_relation_exists_for_every_kind_of_v3_table():
    """The change that closed 190 of the 253 executor fallbacks: a Parquet
    fact, a Parquet dimension, a registered derived frame and a SQL-defined
    derived view are all just relations.

    `dim_sku` was the CSV case here until 8-Sep-2026, when
    `scripts/csv_to_parquet.py` converted the last thirteen CSVs and DuckDB
    started reading them directly instead of copying their pandas frames in.
    What is left on the registered path is v3.py's own derived frames."""
    import v3

    for table in ("agg_trading_day",        # a published Parquet file
                  "dim_sku",                # a Parquet dimension, read directly
                  "agg_customer_week",      # a derived frame, registered
                  "campaign_send"):         # a derived VIEW, never materialised
        rel = engine.relation(table)
        assert rel, table
        assert engine.table_schema(table), table
    assert "campaign_send" in v3.SQL_VIEWS
    assert engine.is_registered("agg_customer_week")
    assert not engine.is_registered("dim_sku")
    assert not engine.is_registered("agg_trading_day")


def test_a_breakdown_reports_the_rows_its_null_keys_dropped():
    """The live 8-Sep case: `COUNT_DISTINCT(sku_id) BY character_ip` answers
    six groups totalling 68 of a 120-SKU catalog, because 52 SKUs have no
    character_ip and grouping cannot place a blank key.

    Dropping them is the right answer; dropping them silently made the six
    groups look like the whole catalog, and a share off that total reads 19%
    where the truth is 11%. So the compiler now says what it left out, and
    `68 + nullDropped.value` must reconcile with the undimensioned total.
    """
    spec = {"kind": "simple", "table": "dim_sku",
            "aggregation": "COUNT_DISTINCT", "column": "sku_id"}
    stats = {}
    rows = main._run_spec(spec, ["character_ip"], [], None, stats=stats)
    shown = sum(r["value"] for r in rows)
    dropped = stats["nullDropped"]
    assert dropped["value"] == 52
    assert dropped["byDimension"] == {"character_ip": dropped["rows"]}
    assert shown + dropped["value"] == main._run_spec(spec, [], [], None)


def test_a_breakdown_with_no_null_keys_reports_nothing():
    """The disclosure must be absent, not zero — a "0 excluded" line on every
    answer is noise, and noise is what gets ignored when it matters."""
    stats = {}
    main._run_spec(
        {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM",
         "column": "net_sales_inr",
         "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]},
        ["store_id"], [], {"lastNDays": 7}, stats=stats)
    assert stats == {}


def test_the_null_key_probe_costs_nothing_unless_the_caller_asks():
    """Only compute_metric passes `stats`; the per-day baseline loop and the
    board builders must not pay for a probe nobody reads."""
    spec = {"kind": "simple", "table": "dim_sku",
            "aggregation": "COUNT_DISTINCT", "column": "sku_id"}
    with_probe = main._run_spec(spec, ["character_ip"], [], None, stats={})
    assert main._run_spec(spec, ["character_ip"], [], None) == with_probe


def test_a_table_over_the_row_limit_is_never_registered_into_duckdb():
    """`engine.registered_view` copies a frame into DuckDB's own memory. That
    is fine for a 126-row dimension and is the whole problem for a fact, so
    the same 100,000-row limit applies there as in _V3Cache."""
    with pytest.raises(engine.TooLargeForPandas):
        engine.registered_view("fact_web_event")


# ── rank by period-over-period change (topKByChange) ─────────────────────────
_SKU_UNITS = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}
_SKU_AVG_UNITS = {"kind": "simple", "table": "sales_sku_day", "aggregation": "AVG", "column": "units"}


def _truth(agg: str, join: str, order_sql: str, k: int):
    """The ranking, written independently of the compiler: two windowed
    aggregates over the raw relation, joined on the key, ordered by the delta.
    Anchored on the same latest day the executor anchors on, so the two are
    answering the same question rather than two different 30-day windows."""
    from datetime import date as D, timedelta as TD

    rel = engine.relation("sales_sku_day")
    latest = engine.run_sql(
        f"SELECT max(substr(CAST(date AS VARCHAR),1,10)) AS m FROM {rel}")["m"].iloc[0]
    end = D.fromisoformat(str(latest))
    cur = ((end - TD(days=29)).isoformat(), end.isoformat())
    pri = ((end - TD(days=59)).isoformat(), (end - TD(days=30)).isoformat())
    zero = "coalesce({}, 0)" if join == "FULL OUTER JOIN" else "{}"
    c_v, p_v = zero.format("c.v"), zero.format("p.v")
    sql = f"""
      WITH c AS (SELECT sku_id, {agg}(units) v FROM {rel}
                 WHERE substr(CAST(date AS VARCHAR),1,10) BETWEEN ? AND ? GROUP BY 1),
           p AS (SELECT sku_id, {agg}(units) v FROM {rel}
                 WHERE substr(CAST(date AS VARCHAR),1,10) BETWEEN ? AND ? GROUP BY 1)
      SELECT coalesce(c.sku_id, p.sku_id) AS sku_id,
             {c_v} AS cur, {p_v} AS pri, {c_v} - {p_v} AS ch
      FROM c {join} p ON c.sku_id = p.sku_id
      ORDER BY {order_sql}, 1 LIMIT {k}"""
    out = engine.run_sql(sql, [cur[0], cur[1], pri[0], pri[1]])
    return [(r.sku_id, float(r.cur), float(r.pri), float(r.ch)) for r in out.itertuples()]


def _ranked(spec, direction="increase", k=5):
    call = {"compareOffsetDays": 30, "direction": direction, "k": k}
    rows = main._run_spec(spec, ["sku_id"], [], {"lastNDays": 30}, top_k_by_change=call)
    return [(r["sku_id"], r["value"], r["prior"], r["change"]) for r in rows]


@pytest.mark.parametrize("direction,order_sql", [
    ("increase", "ch DESC"),
    ("decrease", "ch ASC"),
    ("absolute", "abs(ch) DESC"),
])
def test_top_k_by_change_matches_an_independent_two_window_query(direction, order_sql):
    """The whole point: the delta AND the ranking come from the engine, and
    they are the same numbers a hand-written two-window query gives."""
    assert _ranked(_SKU_UNITS, direction) == _truth("sum", "FULL OUTER JOIN", order_sql, 5)


def test_each_rows_value_is_what_the_same_call_without_ranking_returns():
    """`value` must BE the metric over this window — otherwise the comparison
    is between the metric and a re-derivation of it."""
    plain = {r["sku_id"]: r["value"]
             for r in main._run_spec(_SKU_UNITS, ["sku_id"], [], {"lastNDays": 30})}
    prior = {r["sku_id"]: r["value"]
             for r in main._run_spec(_SKU_UNITS, ["sku_id"], [], {"lastNDays": 30, "offsetDays": 30})}
    for sku, value, pri, change in _ranked(_SKU_UNITS, k=10):
        assert value == plain.get(sku, 0.0), sku
        assert pri == prior.get(sku, 0.0), sku
        assert change == value - pri, sku


def test_a_sum_entity_missing_from_one_window_counts_as_zero_there():
    """A SKU that stopped selling entirely is the biggest decliner, not an
    absentee — see metric_sql._ZERO_FILL_AGGS."""
    vanished = [r for r in _ranked(_SKU_UNITS, "decrease", k=20) if r[1] == 0.0]
    if not vanished:
        pytest.skip("no SKU vanished between these two windows in this data build")
    sku, _value, pri, change = vanished[0]
    assert pri > 0 and change == -pri
    rel = engine.relation("sales_sku_day")
    n = engine.run_sql(f"SELECT count(*) AS n FROM {rel} WHERE sku_id = ?", [sku])["n"].iloc[0]
    assert n > 0, "the SKU has rows, just none in the current window"


def test_an_average_entity_missing_from_one_window_is_excluded_instead():
    """There is no zero average. Those entities drop out rather than dominate
    the ranking with a meaningless "rose from nothing"."""
    ranked = {r[0] for r in _ranked(_SKU_AVG_UNITS, "decrease", k=100)}
    vanished = {r[0] for r in _ranked(_SKU_UNITS, "decrease", k=100) if r[1] == 0.0}
    assert not (ranked & vanished)
    assert _ranked(_SKU_AVG_UNITS, "increase", k=5) == _truth("avg", "JOIN", "ch DESC", 5)


@pytest.mark.parametrize("call,message", [
    ({"compareOffsetDays": 30, "k": 5, "direction": "up"}, "direction must be one of"),
    ({"compareOffsetDays": 30, "k": 0}, "k must be >= 1"),
    ({"compareOffsetDays": 0, "k": 5}, "compareOffsetDays must be >= 1"),
    ({"k": 5}, "compareOffsetDays is required"),
    ({"compareOffsetDays": 30, "k": 5, "pct": True}, "unknown key"),
])
def test_a_malformed_rank_request_is_a_400_naming_the_fix(call, message):
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"],
                             "dateRange": {"lastNDays": 30}, "topKByChange": call})
    assert message in str(e.value.detail)


def test_ranking_a_ratio_or_an_undimensioned_call_says_so_instead_of_ignoring_the_field():
    from fastapi import HTTPException

    ratio = {"kind": "ratio",
             "numerator": {"kind": "simple", "table": "sales_sku_day",
                           "aggregation": "SUM", "column": "net_sales_inr"},
             "denominator": _SKU_UNITS}
    ok = {"compareOffsetDays": 30, "direction": "increase", "k": 5}
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": ratio, "dimension": ["sku_id"],
                             "dateRange": {"lastNDays": 30}, "topKByChange": ok})
    assert "only supported for single-column" in str(e.value.detail)
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": _SKU_UNITS, "dateRange": {"lastNDays": 30}, "topKByChange": ok})
    assert "needs a dimension" in str(e.value.detail)
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"], "topKByChange": ok})
    assert "needs a dateRange" in str(e.value.detail)


def test_the_comparison_window_is_echoed_back_as_real_dates():
    from datetime import date as D, timedelta as TD

    body = main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"],
                                "dateRange": {"lastNDays": 30},
                                "topKByChange": {"compareOffsetDays": 30, "k": 3}})
    win, cmp_win = body["meta"]["window"], body["meta"]["compareWindow"]
    assert D.fromisoformat(cmp_win["start"]) == D.fromisoformat(win["start"]) - TD(days=30)
    assert D.fromisoformat(cmp_win["end"]) == D.fromisoformat(win["end"]) - TD(days=30)
    assert len(body["series"]) == 3


def _client():
    from fastapi.testclient import TestClient  # noqa: PLC0415

    import main  # noqa: PLC0415

    return TestClient(main.app)


def test_latest_only_reads_the_latest_snapshot_not_the_sum_of_snapshots():
    """`latestOnly` = the rows of the maximum day inside the window. Without it
    a windowed SUM over inventory_snapshot adds every snapshot in the window."""
    import duckdb  # noqa: PLC0415

    import engine  # noqa: PLC0415
    import v3  # noqa: PLC0415

    if v3.table_path("inventory_snapshot") is None:
        pytest.skip("no inventory_snapshot in this checkout")
    snap = engine.parquet_from("inventory_snapshot")
    con = duckdb.connect()
    latest_total, latest_day = con.execute(
        f"SELECT sum(stock_value_inr), max(snapshot_date) FROM {snap} "
        f"WHERE snapshot_date = (SELECT max(snapshot_date) FROM {snap})").fetchone()
    week_total = con.execute(
        f"SELECT sum(stock_value_inr) FROM {snap} "
        f"WHERE snapshot_date > (SELECT max(snapshot_date) FROM {snap}) - INTERVAL 7 DAY").fetchone()[0]
    assert week_total > latest_total  # the trap: several snapshots summed

    c = _client()
    spec = {"kind": "simple", "table": "inventory_snapshot", "aggregation": "SUM", "column": "stock_value_inr", "latestOnly": True}
    r = c.post("/data/metric", json={"spec": spec, "dateRange": {"lastNDays": 7}}).json()
    assert r["status"] == "ok" and r["value"] == pytest.approx(float(latest_total))
    r = c.post("/data/metric", json={"spec": spec}).json()
    assert r["status"] == "ok" and r["value"] == pytest.approx(float(latest_total))
    # by store: each store's latest-snapshot total
    r = c.post("/data/metric", json={"spec": spec, "dimension": ["store_id"], "dateRange": {"lastNDays": 7}}).json()
    per_store = {row[0]: row[1] for row in con.execute(
        f"SELECT store_id, sum(stock_value_inr) FROM {snap} WHERE snapshot_date = DATE '{latest_day}' GROUP BY 1").fetchall()}
    assert {x["store_id"]: x["value"] for x in r["series"]} == pytest.approx(per_store)
    # an earlier window picks THAT window's latest snapshot, not today's
    r = c.post("/data/metric", json={"spec": spec, "dateRange": {"start": "2026-06-01", "end": "2026-06-30"}}).json()
    june_latest = con.execute(
        f"SELECT sum(stock_value_inr) FROM {snap} WHERE snapshot_date = "
        f"(SELECT max(snapshot_date) FROM {snap} WHERE snapshot_date <= DATE '2026-06-30')").fetchone()[0]
    assert r["value"] == pytest.approx(float(june_latest))


def test_latest_only_reconciles_the_aged_stock_alternate_with_the_aggregate():
    """The stage-1 alternate that had to be removed: aged stock value on the
    raw snapshot equals the aggregate's 60+ bucket once latestOnly scopes it."""
    import v3  # noqa: PLC0415

    if v3.table_path("inventory_snapshot") is None or v3.table_path("agg_inventory_day") is None:
        pytest.skip("no inventory tables in this checkout")
    c = _client()
    agg = c.post("/data/metric", json={"spec": {"kind": "simple", "table": "agg_inventory_day", "aggregation": "SUM",
                                                "column": "stock_value_inr", "filters": [{"column": "age_bucket", "op": "eq", "value": "60+"}]}}).json()
    raw = c.post("/data/metric", json={"spec": {"kind": "simple", "table": "inventory_snapshot", "aggregation": "SUM",
                                                "column": "stock_value_inr", "latestOnly": True,
                                                "filters": [{"column": "days_since_last_sale", "op": "gt", "value": 60}]}}).json()
    assert agg["status"] == "ok" and raw["status"] == "ok"
    assert raw["value"] == pytest.approx(agg["value"])
    for dims in (["store_id"],):
        a = c.post("/data/metric", json={"spec": {"kind": "simple", "table": "agg_inventory_day", "aggregation": "SUM", "column": "stock_value_inr",
                                                  "filters": [{"column": "age_bucket", "op": "eq", "value": "60+"}]}, "dimension": dims}).json()
        b = c.post("/data/metric", json={"spec": {"kind": "simple", "table": "inventory_snapshot", "aggregation": "SUM", "column": "stock_value_inr",
                                                  "latestOnly": True, "filters": [{"column": "days_since_last_sale", "op": "gt", "value": 60}]}, "dimension": dims}).json()
        assert {x["store_id"]: x["value"] for x in b["series"]} == pytest.approx({x["store_id"]: x["value"] for x in a["series"]})


# ── the derived `week` dimension ─────────────────────────────────────────────
# 10-Sep-2026: "weekly net sales by store for the last 8 weeks with the weekday
# baseline" had no week grain to plan against, so the planner fetched 56
# store-day rows and the answer model rolled them into weeks in prose — numbers
# the review gate could not trace and a tile that could not be attached. `week`
# closes that: one expression over the table's own date column, projected into
# the base scan like any other column (metric_sql, next to the derived
# `month`), labelling each row with the SATURDAY its week ends on.
#
# The rule itself is pinned in tests/test_virtual_dims_dates.py — Python
# against SQL against the pandas spelling the weekly tables were published
# with. These are the COMPILER's half: that the label composes with the other
# dimensions, the windows and the baseline twins, and that a week cut by the
# window edge is reported rather than dropped.
_WEEKLY = {"kind": "simple", "table": "agg_trading_day", "aggregation": "SUM",
           "column": "net_sales_inr",
           "filters": [{"column": "grain_level", "op": "eq", "value": "store"}]}

_SATURDAY = 5


def _week_of(day: str) -> str:
    from virtual_dims.dates import week_ending  # noqa: PLC0415

    return week_ending(day)


def _weeks_from_days(date_rows: list) -> dict:
    """The week series computed OUTSIDE the compiler, from its own day series
    — so this cannot agree with a bug in the thing it is testing."""
    out: dict = {}
    for r in date_rows:
        w = _week_of(r["date"])
        out[w] = out.get(w, 0.0) + r["value"]
    return out


def test_week_buckets_exactly_the_days_the_same_window_returns():
    """Sum over weeks == the day total for the same window, week by week and
    in total. Nothing is dropped at a boundary and nothing is double-counted."""
    window = {"lastNDays": 56}
    weeks = main._run_spec(_WEEKLY, ["week"], [], window)
    days = main._run_spec(_WEEKLY, ["date"], [], window)
    scalar = main._run_spec(_WEEKLY, [], [], window)

    assert weeks, "the fixture must have trading days in this window"
    assert {r["week"]: r["value"] for r in weeks} == pytest.approx(_weeks_from_days(days))
    assert sum(r["value"] for r in weeks) == pytest.approx(scalar)
    assert sum(r["value"] for r in weeks) == pytest.approx(sum(r["value"] for r in days))


def test_every_week_label_is_the_saturday_that_ends_it_and_the_series_sorts():
    from datetime import date as D, timedelta as TD  # noqa: PLC0415

    weeks = main._run_spec(_WEEKLY, ["week"], [], {"lastNDays": 120})
    labels = [r["week"] for r in weeks]
    assert labels == sorted(labels), "an ISO week-ending label must sort in calendar order"
    assert all(D.fromisoformat(w).weekday() == _SATURDAY for w in labels), labels
    # Consecutive weeks are exactly 7 days apart — no gap, no duplicate bucket.
    assert all(D.fromisoformat(b) - D.fromisoformat(a) == TD(days=7)
               for a, b in zip(labels, labels[1:]))


def test_week_composes_with_store_id_which_is_the_board_question():
    """"weekly net sales by store" = dimension ["week", "store_id"] — ONE call,
    grouped in SQL, not a day series added up in prose."""
    window = {"lastNDays": 56}
    grid = main._run_spec(_WEEKLY, ["week", "store_id"], [], window)
    weeks = main._run_spec(_WEEKLY, ["week"], [], window)
    stores = main._run_spec(_WEEKLY, ["store_id"], [], window)

    assert len(grid) == len(weeks) * len(stores)
    assert {r["week"] for r in grid} == {r["week"] for r in weeks}
    assert {r["store_id"] for r in grid} == {r["store_id"] for r in stores}

    per_week: dict = {}
    per_store: dict = {}
    for r in grid:
        per_week[r["week"]] = per_week.get(r["week"], 0.0) + r["value"]
        per_store[r["store_id"]] = per_store.get(r["store_id"], 0.0) + r["value"]
    assert per_week == pytest.approx({r["week"]: r["value"] for r in weeks})
    assert per_store == pytest.approx({r["store_id"]: r["value"] for r in stores})


def test_an_eight_week_window_returns_eight_rows_per_store():
    """The board question's shape: 8 weeks x every store, each store present in
    every week it traded."""
    grid = main._run_spec(_WEEKLY, ["week", "store_id"], [], {"lastNDays": 56})
    weeks = sorted({r["week"] for r in grid})
    assert len(weeks) == 8, weeks
    per_store: dict = {}
    for r in grid:
        per_store.setdefault(r["store_id"], set()).add(r["week"])
    assert per_store and all(v == set(weeks) for v in per_store.values())


def test_a_week_cut_by_the_window_edge_is_still_reported_with_the_days_it_has():
    """The documented behaviour: the label is a property of the ROW's date, so
    the window narrows which days are there, never which bucket a day is in.
    An 8-week ask whose window does not start on a Sunday therefore comes back
    with a PARTIAL first week — which the answer must say, rather than reading
    it as a full week that collapsed."""
    from datetime import date as D, timedelta as TD  # noqa: PLC0415

    latest = main._metric_latest_day("agg_trading_day")
    # Start mid-week on purpose, so week one is missing its earlier days.
    start = D.fromisoformat(latest) - TD(days=55)
    while start.weekday() == 6:  # a Sunday would make week one complete
        start += TD(days=1)
    window = {"start": start.isoformat(), "end": latest}

    weeks = main._run_spec(_WEEKLY, ["week"], [], window)
    days = main._run_spec(_WEEKLY, ["date"], [], window)
    assert weeks[0]["week"] == _week_of(start.isoformat())

    # The partial week is the sum of ONLY the days inside the window …
    assert {r["week"]: r["value"] for r in weeks} == pytest.approx(_weeks_from_days(days))
    assert len([r for r in days if _week_of(r["date"]) == weeks[0]["week"]]) < 7
    # … and strictly less than the same week measured over its full seven days.
    full = main._run_spec(_WEEKLY, ["week"], [], {
        "start": (D.fromisoformat(weeks[0]["week"]) - TD(days=6)).isoformat(),
        "end": weeks[0]["week"],
    })
    assert full[0]["week"] == weeks[0]["week"]
    assert weeks[0]["value"] < full[0]["value"]


def test_week_composes_with_the_offset_baseline_twin():
    """The baseline half of the board question: the same call over a window
    shifted back. Same buckets, earlier dates, and the two never overlap."""
    from datetime import date as D, timedelta as TD  # noqa: PLC0415

    window = {"lastNDays": 56}
    now = main._run_spec(_WEEKLY, ["week", "store_id"], [], window)
    prior = main._run_spec(_WEEKLY, ["week", "store_id"], [], {**window, "offsetDays": 56})

    now_weeks = sorted({r["week"] for r in now})
    prior_weeks = sorted({r["week"] for r in prior})
    assert len(prior_weeks) == len(now_weeks) == 8
    assert not set(now_weeks) & set(prior_weeks)
    assert prior_weeks[-1] < now_weeks[0]
    # The shift is exactly the window length, so the buckets line up 1:1.
    assert all(D.fromisoformat(a) - D.fromisoformat(b) == TD(days=56)
               for a, b in zip(now_weeks, prior_weeks))
    assert {r["store_id"] for r in prior} == {r["store_id"] for r in now}


def test_week_works_as_a_filter_and_matches_that_weeks_row():
    weeks = main._run_spec(_WEEKLY, ["week"], [], {"lastNDays": 56})
    target = weeks[-2]
    one = main._run_spec(_WEEKLY, [], [{"column": "week", "op": "eq", "value": target["week"]}],
                         {"lastNDays": 56})
    assert one == pytest.approx(target["value"])


def test_week_on_a_table_with_no_date_column_is_a_clean_400_not_a_guess():
    from fastapi import HTTPException  # noqa: PLC0415

    spec = {"kind": "simple", "table": "dim_store", "aggregation": "COUNT", "column": "store_id"}
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": spec, "dimension": ["week"]})
    assert e.value.status_code == 400
    assert "week" in str(e.value.detail)


# ── rawSpec guards (16-Sep-2026): row cap, query timeout, safe division ──────
# Background: a rawSpec (the Ask dictionary-miss escape hatch, metric-tool.ts)
# had none of the three protections a hand-reviewed dictionary metric gets for
# free: a grouped result with no topK had no LIMIT anywhere, one slow ad-hoc
# query could block the whole single-process data service, and there was no
# way to express A / B with a zero guard. `raw: true` on the /data/metric body
# (set only by metric-tool.ts's executeOne when the call carried a rawSpec) is
# what turns these on; a dictionary metric call never sets it and must be
# byte-for-byte unaffected — several tests below pin exactly that.
_SKU_UNITS_RAW = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}


def test_rawspec_row_cap_truncates_orders_by_value_desc_and_reports_the_true_total(monkeypatch):
    monkeypatch.setattr(metric_sql, "RAWSPEC_MAX_ROWS", 5)
    body = main.compute_metric({"spec": _SKU_UNITS_RAW, "dimension": ["sku_id"],
                                "dateRange": {"lastNDays": 30}, "raw": True})
    assert len(body["series"]) == 5
    assert body["meta"]["truncated"] is True
    assert body["meta"]["totalRows"] > 5
    values = [r["value"] for r in body["series"]]
    assert values == sorted(values, reverse=True), "the cap must keep the BIGGEST groups, not an arbitrary prefix"

    # The uncapped ground truth's top 5 (by value) is exactly what the capped
    # call returned — the cap is a LIMIT on a value-ordered query, not a
    # different computation.
    full = main.compute_metric({"spec": _SKU_UNITS_RAW, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    top5_uncapped = sorted(full["series"], key=lambda r: r["value"], reverse=True)[:5]
    assert [r["sku_id"] for r in body["series"]] == [r["sku_id"] for r in top5_uncapped]
    assert body["meta"]["totalRows"] == len(full["series"])


def test_rawspec_row_cap_is_a_noop_below_the_cap(monkeypatch):
    monkeypatch.setattr(metric_sql, "RAWSPEC_MAX_ROWS", 100_000)
    body = main.compute_metric({"spec": _SKU_UNITS_RAW, "dimension": ["sku_id"],
                                "dateRange": {"lastNDays": 30}, "raw": True})
    assert "truncated" not in body["meta"], "a 0-truncation result must stay silent — noise gets ignored"


def test_a_dictionary_metric_grouped_call_is_never_capped_or_reordered(monkeypatch):
    """The control every guard above needs: `raw` unset must leave a
    dictionary metric's grouped behavior byte-for-byte what it always was —
    key order, no cap, no meta.truncated — even with a tiny RAWSPEC_MAX_ROWS."""
    monkeypatch.setattr(metric_sql, "RAWSPEC_MAX_ROWS", 1)
    spec = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}
    body = main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    assert len(body["series"]) > 1
    assert "truncated" not in body["meta"]
    keys = [r["sku_id"] for r in body["series"]]
    assert keys == sorted(keys), "unflagged calls keep the key-ordered result, not value-ordered"


def test_rawspec_row_cap_leaves_a_call_with_topk_alone(monkeypatch):
    """preAggregate.topK already bounds its own groups via its own LIMIT —
    the row cap must not double up on top of it or change its order."""
    monkeypatch.setattr(metric_sql, "RAWSPEC_MAX_ROWS", 2)
    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "gross_sales_inr",
        "preAggregate": {"groupBy": ["sku_id"], "topK": {"column": "units", "aggregation": "SUM", "direction": "desc", "k": 5}},
    }
    body = main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}, "raw": True})
    assert len(body["series"]) == 5, "topK's own k, not RAWSPEC_MAX_ROWS, bounds the result"
    assert "truncated" not in body["meta"]


def test_rawspec_query_timeout_is_a_clear_400_and_leaves_the_service_usable(monkeypatch):
    from fastapi import HTTPException  # noqa: PLC0415

    monkeypatch.setattr(main, "RAWSPEC_TIMEOUT_S", 0.001)
    spec = {"kind": "simple", "table": "sales_sku_day", "aggregation": "AVG", "column": "gross_sales_inr"}
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 300}, "raw": True})
    assert e.value.status_code == 400
    assert "narrow the window, filter, or use topK" in str(e.value.detail)

    # The interrupted cursor is its OWN cursor (engine.run_sql opens one per
    # call) — the shared connection, and this same table's schema cache, must
    # both still work for the next call.
    monkeypatch.setattr(main, "RAWSPEC_TIMEOUT_S", 20.0)
    body = main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 7}, "raw": True})
    assert body["status"] == "ok" and len(body["series"]) > 0


def test_rawspec_timeout_never_applies_to_a_dictionary_metric_call(monkeypatch):
    """`is_raw` gates the whole `time_budget` — a board/pulse tile re-running
    a reviewed metric every refresh must never start 400ing because
    RAWSPEC_TIMEOUT_S happens to be tuned tight for someone else's ad-hoc
    query."""
    monkeypatch.setattr(main, "RAWSPEC_TIMEOUT_S", 0.0000001)
    spec = {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"}
    body = main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    assert body["status"] == "ok" and len(body["series"]) > 0


def test_divide_by_matches_an_independent_two_call_division(monkeypatch):
    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "gross_sales_inr",
        "divideBy": {"column": "units", "aggregation": "SUM"},
    }
    got = main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}, "raw": True})
    num = main.compute_metric({"spec": {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "gross_sales_inr"},
                               "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    den = main.compute_metric({"spec": {"kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units"},
                               "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    num_by = {r["sku_id"]: r["value"] for r in num["series"]}
    den_by = {r["sku_id"]: r["value"] for r in den["series"]}
    assert len(got["series"]) == len(num["series"])
    for row in got["series"]:
        expected = num_by[row["sku_id"]] / den_by[row["sku_id"]] if den_by[row["sku_id"]] else None
        if expected is None:
            assert row["value"] is None
        else:
            assert row["value"] == pytest.approx(expected)


def test_divide_by_zero_denominator_is_null_never_infinity_or_an_error():
    """An empty group (no rows at all) is the deterministic way to force
    both sides to 0/None on real data — the SAME NULLIF guard covers a
    nonzero numerator over a zero denominator, verified directly in SQL
    below."""
    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units",
        "divideBy": {"column": "discount_inr", "aggregation": "SUM"},
    }
    body = main.compute_metric({
        "spec": spec, "dateRange": {"lastNDays": 30},
        "filters": [{"column": "sku_id", "op": "eq", "value": "definitely-not-a-real-sku-id"}],
        "raw": True,
    })
    assert body["value"] is None

    # Direct SQL check of the NULLIF pattern the compiler emits (metric_sql's
    # `_measure_expr`) — a nonzero numerator over a zero denominator.
    import pandas as pd  # noqa: PLC0415

    out = engine.run_sql(
        "SELECT coalesce(sum(num), 0) / NULLIF(coalesce(sum(den), 0), 0) AS ratio "
        "FROM (VALUES (10, 0), (5, 0)) AS t(num, den)"
    )
    assert pd.isna(out["ratio"].iloc[0]), "NULLIF(0,0) must read as no-denominator, never Infinity"


@pytest.mark.parametrize("extra,expected", [
    ({"preAggregate": {"groupBy": ["store_id"], "aggregation": "AVG"}}, "preAggregate"),
])
def test_divide_by_rejects_preaggregate(extra, expected):
    from fastapi import HTTPException  # noqa: PLC0415

    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units",
        "divideBy": {"column": "gross_sales_inr", "aggregation": "SUM"}, **extra,
    }
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": spec, "dateRange": {"lastNDays": 30}})
    assert e.value.status_code == 400
    assert "divideBy" in str(e.value.detail) and expected in str(e.value.detail)


def test_divide_by_rejects_include_zeros():
    from fastapi import HTTPException  # noqa: PLC0415

    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units",
        "divideBy": {"column": "gross_sales_inr", "aggregation": "SUM"},
    }
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": spec, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}, "includeZeros": True})
    assert e.value.status_code == 400
    assert "divideBy" in str(e.value.detail)


def test_divide_by_unknown_column_is_a_400_naming_the_column():
    from fastapi import HTTPException  # noqa: PLC0415

    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "units",
        "divideBy": {"column": "not_a_real_column", "aggregation": "SUM"},
    }
    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": spec, "dateRange": {"lastNDays": 30}})
    assert e.value.status_code == 400
    assert "not_a_real_column" in str(e.value.detail)


def test_divide_by_works_with_a_scalar_no_dimension_call():
    spec = {
        "kind": "simple", "table": "sales_sku_day", "aggregation": "SUM", "column": "gross_sales_inr",
        "divideBy": {"column": "units", "aggregation": "SUM"},
    }
    body = main.compute_metric({"spec": spec, "dateRange": {"lastNDays": 30}, "raw": True})
    assert isinstance(body["value"], float) and body["value"] > 0



def test_an_explicit_comparison_window_overrides_the_shift():
    """4-Oct-2026 (PilotStore J17): a calendar month ranks against the WHOLE
    previous month — 1-30 Sep vs 1-31 Aug — which no single day offset gives.
    `prior` is the metric over exactly that window, and it is echoed back."""
    from datetime import date as D, timedelta as TD

    plain = main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30}})
    win = plain["meta"]["window"]
    end = D.fromisoformat(win["start"]) - TD(days=1)
    cw = {"start": (end - TD(days=40)).isoformat(), "end": end.isoformat()}
    body = main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30},
                                "topKByChange": {"compareOffsetDays": 30, "k": 10, "compareWindow": cw}})
    assert body["meta"]["compareWindow"] == cw
    prior = {r["sku_id"]: r["value"] for r in main._run_spec(_SKU_UNITS, ["sku_id"], [], {"start": cw["start"], "end": cw["end"]})}
    for r in body["series"]:
        assert r["prior"] == prior.get(r["sku_id"], 0.0), r["sku_id"]
        assert r["change"] == r["value"] - r["prior"]


@pytest.mark.parametrize("cw,message", [
    ({"start": "2026-08-01"}, "must be {start, end}"),
    ({"start": "2026-08-31", "end": "2026-08-01"}, "must not be after its end"),
    ({"start": "Aug", "end": "2026-08-31"}, "must be ISO"),
])
def test_a_malformed_comparison_window_is_a_400(cw, message):
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as e:
        main.compute_metric({"spec": _SKU_UNITS, "dimension": ["sku_id"], "dateRange": {"lastNDays": 30},
                             "topKByChange": {"compareOffsetDays": 30, "k": 5, "compareWindow": cw}})
    assert message in str(e.value.detail)
