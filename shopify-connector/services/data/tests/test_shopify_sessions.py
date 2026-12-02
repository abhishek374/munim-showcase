"""Store visits from ShopifyQL `sessions` on the fixture store: the window mode (re-read the
last days, latest run owns a day), the human filter, days never summed from hours, the
breakdown tables, refusals that skip instead of fail, tenancy, the visit metrics and the
stream cadence the API scheduler reads."""
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import pytest

import main
import manifest
import metric_registry
import sync
from connectors.base import Creds
from connectors.shopify import fixture, shopifyql
from connectors.shopify.connector import STREAMS, ShopifyConnector
from connectors.shopify.cost import MAX_QUERY_COST, requested_cost
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport
from tenancy import canonical_path, raw_stream_dir, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
LATER = datetime(2026, 9, 21, 12, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
TABLES = ["sessions_daily", "sessions_hourly", "sessions_landing_daily", "sessions_channel_daily",
          "sessions_flags_daily", "search_funnel_daily", "web_vitals_daily", "visitors_windows"]
GOLDENS = Path(__file__).parent / "goldens"


def _use(monkeypatch, **kw) -> FixtureTransport:
    t = FixtureTransport(**kw)
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    return t


@pytest.fixture()
def transport(monkeypatch):
    return _use(monkeypatch)


def _q(tenant, table, sql):
    return duckdb.sql(sql.replace("{T}", f"read_parquet('{sql_path(canonical_path(tenant, table))}', hive_partitioning = false)")).fetchall()


def _all(tenant, table):
    return duckdb.sql(f"SELECT COLUMNS(*)::VARCHAR FROM read_parquet('{sql_path(canonical_path(tenant, table))}', hive_partitioning = false) ORDER BY ALL").fetchall()


def test_backfill_lands_every_table_with_humans_only(data_dir, transport):
    out = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert set(out["tables"]) == set(TABLES)
    assert out["tables"]["sessions_daily"]["minDate"] == "2025-09-22"          # 365 days of day totals
    assert out["tables"]["sessions_hourly"]["minDate"] == "2026-06-24"         # 90 days of hours; 35 of breakdowns
    assert out["tables"]["sessions_landing_daily"]["minDate"] == "2026-08-18"
    # every sessions query but the bot count filters humans (search_conversions and
    # web_performance have no such dimension)
    for q in transport.shopifyql:
        if q.startswith("FROM sessions"):
            assert ("WHERE human_or_bot_session = 'human'" in q) != ("SHOW sessions TIMESERIES day" in q), q
    day = fixture.fixture_sessions()["2026-09-15"]
    row = _q("t_demo", "sessions_daily", "SELECT sessions, sessions_with_cart_additions, all_sessions, bot_sessions, pageviews "
                                         "FROM {T} WHERE day = DATE '2026-09-15'")[0]
    assert row == (day["funnel"][0], day["funnel"][1], day["all_sessions"], day["all_sessions"] - day["funnel"][0], day["pageviews"])
    assert manifest.read("t_demo")["streams"]["shopify/sessions"]["status"] == "fresh"


def test_days_are_pulled_as_days_never_summed_from_hours(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    daily = dict(_q("t_demo", "sessions_daily", "SELECT day::VARCHAR, sessions FROM {T} WHERE day >= DATE '2026-09-01'"))
    hourly = dict(_q("t_demo", "sessions_hourly", "SELECT day::VARCHAR, sum(sessions) FROM {T} WHERE day >= DATE '2026-09-01' GROUP BY 1"))
    # a session crossing an hour counts in both hours: the hours over-count the day
    assert all(hourly[d] > daily[d] for d in daily if daily[d])
    assert _q("t_demo", "sessions_hourly", "SELECT min(hour), max(hour), count(DISTINCT hour_start_local) FROM {T} WHERE day = DATE '2026-09-15'")[0] == (0, 23, 24)


def test_breakdowns_partition_the_day(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    for table in ("sessions_landing_daily", "sessions_channel_daily"):
        diff = _q("t_demo", table, f"""SELECT count(*) FROM (SELECT day, sum(sessions) s FROM {{T}} GROUP BY day) b
            JOIN read_parquet('{sql_path(canonical_path("t_demo", "sessions_daily"))}') d USING (day) WHERE b.s <> d.sessions""")
        assert diff == [(0,)], table
    paid = _q("t_demo", "sessions_landing_daily", "SELECT count(*) FROM {T} WHERE utm_content = '12021115' AND landing_page_path = '/products/silk-saree'")
    assert paid[0][0] > 0                                                         # landing page x Meta ad id
    assert _q("t_demo", "sessions_channel_daily", "SELECT DISTINCT device_type FROM {T} ORDER BY 1") == [("desktop",), ("mobile",)]


def test_incremental_rereads_three_days_and_is_idempotent(data_dir, transport):
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    before = {t: _all("t_demo", t) for t in TABLES}
    manifest.update("t_demo", lambda m: None)
    transport.shopifyql.clear()
    again = sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=LATER)
    assert again["since"] == "2026-09-18T06:00:00Z"
    # visitor windows are read whole every pull (a distinct count over the trailing days)
    windows = [q for q in transport.shopifyql if q.startswith("FROM sessions SHOW online_store_visitors ")]
    sinces = {q.split(" SINCE ")[1][:10] for q in transport.shopifyql if q not in windows}
    assert len(windows) == len(shopifyql.VISITOR_WINDOWS)
    # daily, all, hourly, 4 days x 2 breakdowns, then flags, search and vitals (one chunk each)
    assert min(sinces) == "2026-09-18" and len(transport.shopifyql) - len(windows) == 2 + 1 + 4 + 4 + 3
    assert {t: _all("t_demo", t) for t in TABLES} == before                     # same figures: nothing double counted


def test_a_restated_day_replaces_the_old_rows_even_when_empty(data_dir, transport, monkeypatch):
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    real = fixture.answer_shopifyql

    def restated(q, unknown=frozenset()):
        out = real(q, unknown)
        if "GROUP BY landing_page_type" in q and "SINCE 2026-09-19" in q:
            out["tableData"]["rows"] = []                                         # Shopify now says: nothing that day
        if "TIMESERIES day" in q and "WHERE" in q:
            for r in out["tableData"]["rows"]:
                if r["day"] == "2026-09-19":
                    r["sessions"] -= 100                                           # bots reclassified
        return out

    monkeypatch.setattr(fixture, "answer_shopifyql", restated)
    old = _q("t_demo", "sessions_daily", "SELECT sessions FROM {T} WHERE day = DATE '2026-09-19'")[0][0]
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=LATER)
    assert _q("t_demo", "sessions_daily", "SELECT sessions FROM {T} WHERE day = DATE '2026-09-19'")[0][0] == old - 100
    assert _q("t_demo", "sessions_landing_daily", "SELECT count(*) FROM {T} WHERE day = DATE '2026-09-19'")[0][0] == 0
    assert _q("t_demo", "sessions_landing_daily", "SELECT count(*) FROM {T} WHERE day = DATE '2026-09-17'")[0][0] > 0  # outside the re-read: kept
    runs = {f.name.split("-")[0] for f in raw_stream_dir("t_demo", "shopify", "sessions").glob("dt=2026-09-19/run=*.parquet")}
    assert len(runs) == 2                                                         # raw is append-only: both runs kept


def test_refused_shopifyql_skips_the_stream_and_says_why(data_dir, monkeypatch):
    _use(monkeypatch, deny_shopifyql=True)
    out = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert out["recordsPulled"] == 0 and "protected customer data level 2" in out["skipped"]
    s = manifest.read("t_demo")["streams"]["shopify/sessions"]
    assert s["status"] == "skipped" and "Level 2" in s["notes"]["access"]
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)            # orders are unaffected
    r = metric_registry.run("orders_per_session", "t_demo", date_range={"lastNDays": 7})
    assert r["status"] == "not_computable" and r["missing"] == {"source": "shopify", "stream": "sessions"} and "value" not in r
    assert "level 2" in r["unblocker"]
    # The onboarding screens explain the gap from the coverage listing, for this tenant only.
    cov = {s["name"]: s for s in main.coverage("shopify", main.TenantIn(tenantId="t_demo"))["streams"]}
    assert cov["sessions"]["status"] == "skipped" and "Level 2" in cov["sessions"]["notes"]["access"]
    assert cov["orders"]["status"] == "fresh"
    assert main.coverage("shopify", main.TenantIn(tenantId="t_other"))["streams"] == []


def test_unknown_columns_and_dimensions_degrade_with_a_note(data_dir, monkeypatch):
    _use(monkeypatch, shopifyql_unknown=frozenset({"pageviews", "session_device_type"}))
    out = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert "pageviews" in out["notes"]["sessions.daily"] and "session_device_type" in out["notes"]["sessions.channel"]
    assert _q("t_demo", "sessions_daily", "SELECT count(*), count(pageviews), count(bounce_rate) FROM {T}")[0] == (365, 0, 0)
    assert _q("t_demo", "sessions_channel_daily", "SELECT count(*) FROM {T}") == [(0,)]
    assert _q("t_demo", "sessions_landing_daily", "SELECT count(*) > 0 FROM {T}") == [(True,)]


def test_the_day_totals_failing_fails_the_stream(data_dir, monkeypatch):
    _use(monkeypatch, shopifyql_unknown=frozenset({"sessions_with_cart_additions"}))
    with pytest.raises(shopifyql.ParseError):
        sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert manifest.read("t_demo")["streams"]["shopify/sessions"]["status"] == "stale"


def test_new_tables_are_tenant_scoped(data_dir, transport):
    sync.run_pull("t_a", "shopify", "sessions", CREDS, None, now=NOW)
    sync.run_pull("t_a", "shopify", "orders", CREDS, None, now=NOW)
    for table in TABLES:
        assert not canonical_path("t_b", table).exists(), table
        assert _q("t_a", table, "SELECT DISTINCT tenant_id, source FROM {T}") == [("t_a", "shopify")], table
    for m in ("sessions", "cart_sessions", "orders_per_session", "cart_to_order_rate"):
        assert metric_registry.run(m, "t_a", date_range={"lastNDays": 7})["status"] == "ok", m
        b = metric_registry.run(m, "t_b", date_range={"lastNDays": 7})
        assert b["status"] == "not_computable" and b["missing"]["stream"] == "sessions", m


def test_orders_per_session_is_orders_over_human_sessions(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    out = metric_registry.run("orders_per_session", "t_demo", date_range={"lastNDays": 7}, dimensions=["day"])
    orders = sum(1 for o in fixture.fixture_orders() if not o["test"] and not o["cancelledAt"]
                 and out["window"]["start"] <= datetime.fromisoformat(o["createdAt"].replace("Z", "+00:00")).astimezone(fixture._IST).date().isoformat() <= out["window"]["end"])
    sessions = sum(v["funnel"][0] for d, v in fixture.fixture_sessions().items() if out["window"]["start"] <= d <= out["window"]["end"])
    assert out["inputs"] == {"numerator": orders, "denominator": sessions}
    assert out["value"] == round(orders / sessions * 100, 2) and 0.5 < out["value"] < 2   # ~1%, not Shopify's ~0.03%
    assert out["window"]["end"] == "2026-09-20"                                   # the earlier data edge of the two tables
    unsupported = metric_registry.run("sessions", "t_demo", dimensions=["utm_source"])
    assert unsupported["status"] == "unsupported"


@pytest.mark.parametrize("metric", ["sessions", "orders_per_session"])
def test_visit_goldens(data_dir, transport, metric):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    out = metric_registry.run(metric, "t_demo", date_range={"lastNDays": 30}, dimensions=["day"])
    got = {"value": out["value"], "window": out["window"], "rows": out["rows"]}
    golden = GOLDENS / f"{metric}.json"
    if os.environ.get("GOLDEN_CAPTURE") == "1":
        golden.write_text(json.dumps(got, indent=1) + "\n")
    assert got == json.loads(golden.read_text()), f"{metric} moved: a deliberate change re-captures with GOLDEN_CAPTURE=1"


def test_rows_as_lists_and_the_document_cost(monkeypatch):
    class T:
        def execute(self, creds, q, v):
            return {"data": {"shopifyqlQuery": {"parseErrors": [], "tableData": {
                "columns": [{"name": "day"}, {"name": "sessions"}], "rows": [["2026-09-01", "12"]]}}}}
    assert shopifyql.run(T(), CREDS, "FROM sessions SHOW sessions") == [{"day": "2026-09-01", "sessions": "12"}]
    assert requested_cost(shopifyql.SHOPIFYQL, {}) <= MAX_QUERY_COST


def test_streams_carry_their_cadence():
    every = {s["name"]: s["everyHours"] for s in main.streams("shopify")["streams"]}
    assert every == {"orders": 6, "products": 24, "locations": 24, "inventory_levels": 24,
                     "shipping_config": 24, "customers": 24, "sessions": 6, "discounts": 24, "shop_policies": 24}
    assert [s.name for s in STREAMS][0] == "orders"                               # the core stream stays first


def test_session_flags_search_vitals_and_visitor_windows(data_dir, transport):
    """The steps sessions took (flags), the search funnel, page speed by device and distinct
    visitors over whole windows (7-Oct-2026): the flags add back to the day's funnel."""
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    day = fixture.fixture_sessions()["2026-09-15"]
    s, c, k, m = day["funnel"]
    flags = _q("t_demo", "sessions_flags_daily", """SELECT sum(sessions), sum(sessions) FILTER (WHERE added_to_cart),
                  sum(sessions) FILTER (WHERE started_checkout), sum(sessions) FILTER (WHERE completed_checkout)
                  FROM {T} WHERE day = DATE '2026-09-15'""")[0]
    assert flags == (s, c, k, m)
    assert _q("t_demo", "sessions_flags_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2026-06-24",)]   # 90 days to 21 Sep
    search = _q("t_demo", "search_funnel_daily", "SELECT sessions_with_searches, search_sessions_with_clicks FROM {T} "
                                                 "WHERE day = DATE '2026-09-15'")[0]
    assert search == (round(s * 0.08), round(round(s * 0.08) * 0.6))
    vit = dict(_q("t_demo", "web_vitals_daily", "SELECT device_type, lcp_p75_ms FROM {T} WHERE day = DATE '2026-09-15'"))
    assert vit == {"Mobile": 1360.0, "Desktop": 1105.0}
    vis = dict(_q("t_demo", "visitors_windows", "SELECT window_days, online_store_visitors FROM {T}"))
    assert set(vis) == set(shopifyql.VISITOR_WINDOWS)
    assert _q("t_demo", "visitors_windows", "SELECT DISTINCT window_end::VARCHAR FROM {T}") == [("2026-09-20",)]
    seven = sum(round(fixture.fixture_sessions()[f"2026-09-{d:02d}"]["funnel"][0] * 0.9) for d in range(14, 21))
    assert vis[7] == round(seven * 0.8)
    assert _q("t_demo", "sessions_daily", "SELECT online_store_visitors FROM {T} WHERE day = DATE '2026-09-15'") == [(round(s * 0.9),)]


def test_a_dataset_shopify_refuses_skips_only_its_partition(data_dir, monkeypatch):
    _use(monkeypatch, shopifyql_unknown=frozenset({"lcp_p50_ms", "session_viewed_collection"}))
    out = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert "lcp_p50_ms" in out["notes"]["sessions.vitals"]
    assert "session_viewed_collection" in out["notes"]["sessions.flags"]
    assert _q("t_demo", "search_funnel_daily", "SELECT count(*) > 0 FROM {T}") == [(True,)]
    assert _q("t_demo", "sessions_daily", "SELECT count(*) FROM {T}") == [(365,)]


def test_a_partition_added_after_the_first_backfill_reads_its_full_depth(data_dir, monkeypatch):
    """A store synced before the flags / search / page-speed pulls existed (here: Shopify refuses
    them on the first run) gets their whole history on its next routine sync, while the
    partitions it already has re-read only the recent days."""
    _use(monkeypatch, shopifyql_unknown=frozenset({"session_viewed_collection", "sessions_with_searches", "lcp_p50_ms"}))
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert _q("t_demo", "sessions_flags_daily", "SELECT count(*) FROM {T}") == [(0,)]
    t = _use(monkeypatch)
    again = sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=LATER)
    assert again["since"] == "2026-09-18T06:00:00Z"
    assert _q("t_demo", "sessions_flags_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2026-06-24",)]   # 90 days
    assert _q("t_demo", "web_vitals_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2026-06-24",)]
    assert _q("t_demo", "search_funnel_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2025-09-22",)]    # 365 days
    # the partitions read the first time re-read only from the cursor's overlap
    daily = [q for q in t.shopifyql if q.startswith("FROM sessions SHOW sessions, ") and "TIMESERIES day" in q
             and "GROUP BY" not in q]
    assert daily and all(q.split(" SINCE ")[1][:10] >= "2026-09-18" for q in daily)


def test_a_partition_read_only_for_recent_days_fills_its_depth_once(data_dir, monkeypatch):
    """PilotStore on 7-Oct-2026: the new pulls first landed through a routine sync that read only
    the recent days, so they were 'read' but held 4 days. The next sync reads each such
    partition's full depth once; the sync after that re-reads only the recent days again."""
    _use(monkeypatch, shopifyql_unknown=frozenset({"session_viewed_collection", "sessions_with_searches", "lcp_p50_ms"}))
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    _use(monkeypatch)
    real = sync._windows_read
    monkeypatch.setattr(sync, "_windows_read", lambda *a: None)          # the connector before the fix
    second = sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=LATER)
    assert _q("t_demo", "sessions_flags_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2026-09-18",)]
    monkeypatch.setattr(sync, "_windows_read", real)
    third = sync.run_pull("t_demo", "shopify", "sessions", CREDS, second["newCursor"],
                          now=datetime(2026, 9, 21, 18, 0, tzinfo=timezone.utc))
    assert _q("t_demo", "sessions_flags_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2026-06-24",)]
    assert _q("t_demo", "search_funnel_daily", "SELECT min(day)::VARCHAR FROM {T}") == [("2025-09-22",)]
    t = _use(monkeypatch)
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, third["newCursor"], now=datetime(2026, 9, 21, 20, 0, tzinfo=timezone.utc))
    sinces = {q.split(" SINCE ")[1][:10] for q in t.shopifyql if not q.startswith("FROM sessions SHOW online_store_visitors ")}
    assert min(sinces) >= "2026-09-18"                                     # filled: back to the routine re-read


def test_the_session_step_query_runs_on_the_api_version_that_has_it(data_dir, transport):
    """ShopifyQL serves session_viewed_product & co. from Admin API 2026-10; 2026-07 answers
    'Column not found' (PilotStore's prod sync, 7-Oct-2026). Only that query moves version."""
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    ql = [v for op, v in transport.versions if op == "ShopifyQL"]
    assert ql.count(shopifyql.FLAGS_VERSION) == len([q for q in transport.shopifyql if "session_viewed_product" in q])
    assert set(ql) == {None, shopifyql.FLAGS_VERSION}
    assert _q("t_demo", "sessions_flags_daily", "SELECT count(*) > 0 FROM {T}") == [(True,)]
