"""Munim exporter on the fixture store: contract with Munim's readers, Munim's own
build_derived.py, the cross-golden against the metric registry, and tenant isolation.

Tests that need Munim (build_derived.py, the live reference schema) skip when no Munim
checkout is found (MUNIM_REPO, or the sibling `../Analytics Platform/Munim`).
"""
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import duckdb
import pytest

import metric_registry
import sync
import tenancy
from connectors.base import Creds
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN
from models.munim import capabilities, contract, export, tables, targets
from tenancy import sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)   # fixed: never the wall clock
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
STREAMS = ["orders", "products", "locations", "inventory_levels", "customers", "sessions"]
BASE = set(tables.EMPTY_TABLES) | {
    "fact_order_line", "sales_sku_day", "sales_line", "native_sales_hourly", "dim_sku", "dim_vendor",
    "sku_channel_availability", "sku_attribute", "sku_cohort", "dim_store", "inventory_snapshot", "fact_returns",
    "fact_customer_visit", "dim_occasion", "dim_date", "business_targets", "inventory_targets", "native_session_funnel_hourly",
}


def _munim():
    try:
        return export.munim_data_service()
    except export.MunimNotFound:
        return None


MUNIM = _munim()
needs_munim = pytest.mark.skipif(MUNIM is None, reason="no Munim checkout (set MUNIM_REPO / MUNIM_PYTHON)")


@pytest.fixture(scope="module")
def synced(tmp_path_factory):
    """The fixture store synced once into a private DATA_DIR (never the dev data folder)."""
    root = tmp_path_factory.mktemp("data")
    old = tenancy.DATA_DIR
    tenancy.DATA_DIR = root
    try:
        for s in STREAMS:
            sync.run_pull("t_demo", "shopify", s, CREDS, None, now=NOW)
        yield root
    finally:
        tenancy.DATA_DIR = old


@pytest.fixture()
def data(synced, monkeypatch):
    monkeypatch.setattr(tenancy, "DATA_DIR", synced)
    return synced


@pytest.fixture(scope="module")
def exported(synced):
    old = tenancy.DATA_DIR
    tenancy.DATA_DIR = synced
    try:
        out = export.export_brand("t_demo", synced / "brands", run_derived=MUNIM is not None, now=NOW)
    finally:
        tenancy.DATA_DIR = old
    return out


def _v3(exported) -> Path:
    return Path(exported["path"]) / "v3"


def _rows(sql: str):
    return duckdb.sql(sql).fetchall()


def _src(v3: Path, table: str) -> str:
    return f"read_parquet('{sql_path(v3 / f'{table}.parquet')}')"


# -- contract ---------------------------------------------------------------------------------
def test_base_tables_match_munims_columns_and_types(exported):
    v3 = _v3(exported)
    written = set(contract.table_sources(v3))
    assert BASE <= written
    ref = json.loads(contract.SCHEMA_FILE.read_text(encoding="utf-8"))
    base_ref = {t: cols for t, cols in ref.items() if t in BASE}
    assert contract.check(v3, base_ref) == []
    # every base table Munim has a file for is written (or deliberately left out: no Shopify source)
    left_out = {"agg_attribute_day", "agg_campaign", "agg_stockout_day", "bridge_client_customer", "comms_send",
                "dim_campaign", "fact_site_probe_minute", "fact_web_event", "fact_web_event_item", "native_search_daily",
                # Munim's Meta Ads sample (28-Sep): no Meta connector in the export yet
                "bridge_order_meta_ad", "dim_meta_ad", "fact_meta_ad_day"}
    if MUNIM is None:   # Munim's build_derived.py writes these from the base tables
        left_out |= set(capabilities.MUNIM_DERIVED) & set(ref)
    assert set(ref) - written == left_out


@needs_munim
def test_reference_schema_snapshot_is_current():
    live = MUNIM[0].parents[1] / "data" / "v3"
    if not live.exists():
        pytest.skip("Munim checkout has no data/v3")
    assert contract.schema_of(live) == json.loads(contract.SCHEMA_FILE.read_text(encoding="utf-8")), \
        "Munim's tables changed: refresh with `python -m models.munim.contract --munim-v3 <Munim>/data/v3`"


@needs_munim
def test_munim_metric_map_is_current():
    """The vendored copy of Munim's metric map (every metric and what it reads) matches Munim's
    semantic/metric_sources.json — so a metric Munim adds is assessed from the data, not missing."""
    live = MUNIM[0].parents[1] / "artifacts" / "data-service" / "semantic" / "metric_sources.json"
    if not live.exists():
        pytest.skip("Munim checkout has no semantic/metric_sources.json")
    assert json.loads(live.read_text(encoding="utf-8")) == json.loads(
        capabilities.MUNIM_METRICS_FILE.read_text(encoding="utf-8")),         "Munim's metrics changed: refresh with `python -m models.munim.contract --munim-semantic <Munim>/artifacts/data-service/semantic`"


@needs_munim
def test_build_derived_runs_clean(exported):
    v3 = _v3(exported)
    report = exported["buildDerived"]
    for t in ("agg_trading_day", "agg_trading_hour", "agg_trading_period", "agg_store_league_day",
              "dim_customer", "agg_inventory_day"):
        assert t in report
    assert (v3 / "manifest.json").exists()
    days = (date.fromisoformat(exported["window"]["to"]) - date.fromisoformat(exported["window"]["from"])).days + 1
    # web store row + web channel row + network row per day; no physical stores
    assert _rows(f"SELECT count(*) FROM {_src(v3, 'agg_trading_day')}")[0][0] == 3 * days
    assert _rows(f"SELECT count(*) FROM {_src(v3, 'agg_trading_hour')}")[0][0] > 0
    assert _rows(f"SELECT count(*) FROM {_src(v3, 'agg_inventory_day')}")[0][0] > 0
    # the aggregates Munim built carry its types too (an empty table's dtypes are pandas', not ours)
    ref = json.loads(contract.SCHEMA_FILE.read_text(encoding="utf-8"))
    agg = {t: c for t, c in ref.items() if t not in BASE and t != "agg_store_league_day"}
    assert contract.check(v3, agg) == []


# -- one computation ----------------------------------------------------------------------------
@needs_munim
def test_cross_golden_net_sales_by_day(exported, data):
    v3 = _v3(exported)
    w = exported["window"]
    out = metric_registry.run("net_sales", "t_demo", date_range={"start": w["from"], "end": w["to"]}, dimensions=["day"])
    d2c = {r["day"]: r["value"] for r in out["rows"]}
    store = dict(_rows(f"SELECT date::VARCHAR, net_sales_inr FROM {_src(v3, 'agg_trading_day')} "
                       "WHERE grain_level = 'store' AND store_id = 'web'"))
    network = dict(_rows(f"SELECT date::VARCHAR, net_sales_inr FROM {_src(v3, 'agg_trading_day')} "
                         "WHERE grain_level = 'network'"))
    lines = dict(_rows(f"SELECT order_date::VARCHAR, round(sum(net_sales_inr), 2) FROM {_src(v3, 'fact_order_line')} GROUP BY 1"))
    assert set(d2c) == set(store) == set(lines)
    for day, v in d2c.items():
        assert lines[day] == v, day                       # Munim's fact: to the paisa
        assert abs(store[day] - v) <= 0.5, day            # agg_trading_day is BIGINT rupees: one rounding per day
        assert network[day] == store[day], day            # one store: network = web


@needs_munim
def test_cross_golden_bills_are_orders(exported, data):
    v3 = _v3(exported)
    w = exported["window"]
    orders = dict(_rows(f"""SELECT order_date::VARCHAR, count(*) FROM read_parquet('{sql_path(tenancy.canonical_path('t_demo', 'orders'))}')
                           WHERE NOT is_test AND cancelled_at IS NULL AND order_date BETWEEN '{w['from']}' AND '{w['to']}' GROUP BY 1"""))
    bills = dict(_rows(f"SELECT date::VARCHAR, bills FROM {_src(v3, 'agg_trading_day')} WHERE grain_level = 'network'"))
    assert bills == orders


def test_line_money_identities(exported):
    v3 = _v3(exported)
    bad = _rows(f"""SELECT count(*) FROM {_src(v3, 'fact_order_line')}
                    WHERE abs(gross_sales_inr - discount_inr - net_sales_inr) > 0.001""")[0][0]
    assert bad == 0                                        # gross ex-tax - discount ex-tax = net, every line
    ret = _rows(f"SELECT sum(qty), round(sum(refund_value_inr), 2) FROM {_src(v3, 'fact_returns')} "
                "WHERE source = 'Shopify refund'")[0]
    fol = _rows(f"SELECT sum(refunded_quantity), round(sum(refund_value_inr), 2) FROM {_src(v3, 'fact_order_line')}")[0]
    assert ret == fol and ret[0] > 0                       # returns tie out to the order lines' refund columns


@needs_munim
def test_forecast_is_munims_and_reconciles(exported):
    # the forecast tables come from Munim's build_derived.py (forecast_engine.py),
    # not the export; SKU rows add up to the store row; 30 forward days (Munim forecast v3,
    # 28 before it), never more than the export's FORECAST_DAYS
    v3 = _v3(exported)
    method = _rows(f"SELECT any_value(method) FROM {_src(v3, 'forecast_sku_day')}")[0][0]
    assert method == "munim-local-ensemble"
    diff = _rows(f"""SELECT max(abs(s.v - f.forecast_net_sales_inr)) FROM
                     (SELECT date, horizon, sum(forecast_net_sales_inr) v FROM {_src(v3, 'forecast_sku_day')} GROUP BY 1, 2) s
                     JOIN {_src(v3, 'forecast_store_day')} f USING (date, horizon)""")[0][0]
    assert diff < 0.01
    forward = _rows(f"SELECT count(*) FROM {_src(v3, 'forecast_store_day')} WHERE horizon = 'forward'")[0][0]
    assert forward in (28, tables.FORECAST_DAYS)


@needs_munim
def test_dim_date_rule_matches_munims_calendar():
    live = MUNIM[0].parents[1] / "data" / "v3" / "dim_date.parquet"
    if not live.exists():
        pytest.skip("Munim checkout has no data/v3")
    theirs = duckdb.sql(f"SELECT * FROM read_parquet('{sql_path(live)}') ORDER BY date").fetchall()
    # the RULE, over Munim's own occasions (our calendar adds occasions Munim's lacks)
    occ = duckdb.sql(f"SELECT * FROM read_parquet('{sql_path(live.parent / 'dim_occasion.parquet')}')").df()
    ours = tables.dim_date_rows(theirs[0][0], theirs[-1][0], occasions=occ.to_dict("records"))
    assert [tuple(r) for r in ours] == [tuple(r) for r in theirs]


# Deliberate departures from Munim's own calendar (docs/architecture/munim-export.md "Occasions"):
# Deepavali is Lakshmi Puja, as in 2025 (Munim's 2026 row is Karnataka's Balipadyami holiday).
DEPARTS_FROM_MUNIM = {("diwali", 2026)}


@needs_munim
def test_occasions_agree_with_munims_calendar():
    live = MUNIM[0].parents[1] / "data" / "v3" / "dim_occasion.parquet"
    if not live.exists():
        pytest.skip("Munim checkout has no data/v3")
    theirs = {(c, int(y)): str(d)[:10] for c, y, d in
              duckdb.sql(f"SELECT occasion_code, year, occasion_date FROM read_parquet('{sql_path(live)}')").fetchall()}
    ours = {(r["occasion_code"], int(r["year"])): r["occasion_date"] for r in tables._csv_rows("dim_occasion")}
    assert {k for k in theirs if ours.get(k) != theirs[k]} == DEPARTS_FROM_MUNIM


def test_occasion_calendar_covers_13_months_and_every_code_in_2027():
    rows = tables._csv_rows("dim_occasion")
    codes = {r["occasion_code"] for r in rows}
    in_2027 = {r["occasion_code"] for r in rows if r["occasion_date"].startswith("2027")}
    assert codes == in_2027, codes - in_2027
    assert len({r["occasion_sk"] for r in rows}) == len(rows)
    for r in rows:
        d, ws, we = (date.fromisoformat(r[k]) for k in ("occasion_date", "window_start", "window_end"))
        assert (d - ws).days == int(r["pre_days"]) and (we - d).days == int(r["post_days"]), r
    # 13+ months past a last sale on 1 Oct 2026, to a month end, inside the covered calendar
    end = tables.calendar_end(date(2026, 10, 1))
    assert end == date(2027, 11, 30) and end <= tables.occasion_calendar_end()
    # a stale calendar caps dim_date (Munim then averages the uncovered months) at no less
    # than the daily forecast's days
    assert tables.calendar_end(date(2028, 6, 1)) == date(2028, 7, 1)
    assert tables.calendar_end(date(2027, 3, 1)) == tables.occasion_calendar_end()


def test_secret_santa_owns_the_december_gifting_season():
    """Secret Santa (major, 8-31 Dec, peak 20 Dec; PilotStore Dec 2025) overlaps Christmas
    (major) and New Year (minor): the nearest MAJOR occasion wins, so Christmas keeps 23-27
    Dec, Secret Santa the rest of December, New Year only 1-3 Jan."""
    for y in (2025, 2026, 2027):
        rows = {r[0]: r[12] for r in tables.dim_date_rows(date(y, 12, 1), date(y + 1, 1, 5))}
        owner = lambda d: rows[date(y, 12, d)] if d <= 31 else rows[date(y + 1, 1, d - 31)]
        assert [owner(d) for d in range(7, 9)] == [None, "secret_santa"]
        assert {owner(d) for d in range(8, 23)} == {"secret_santa"}
        assert {owner(d) for d in range(23, 28)} == {"christmas"}
        assert {owner(d) for d in range(28, 32)} == {"secret_santa"}
        assert {owner(d) for d in range(32, 35)} == {"new_year"}
    peak = [r for r in tables.dim_date_rows(date(2025, 12, 20), date(2025, 12, 20))][0]
    assert peak[12:] == ("secret_santa", 0, "peak")


def test_unseen_occasion_cap():
    """Munim forecast v3's monthly forecast fails on an occasion code in dim_date that the
    sales history + the daily forecast's days never show: dim_date stops before it."""
    full = tables.calendar_end(date(2026, 10, 1))
    # a year and more of history (PilotStore: sales from May 2024): every code seen, 13 months
    assert tables.unseen_occasion_cap(date(2024, 5, 1), date(2026, 10, 1), full) == full
    # four months of history: stops the day before Deepavali 2026 first owns a day
    short = tables.unseen_occasion_cap(date(2026, 6, 1), date(2026, 9, 20), full)
    assert short == date(2026, 10, 23) and short >= date(2026, 9, 20) + timedelta(days=tables.FORECAST_DAYS)


def test_dim_date_reaches_the_calendar_end(exported):
    v3 = _v3(exported)
    first_sale, last_sale = _rows(f"SELECT min(order_date), max(order_date) FROM {_src(v3, 'fact_order_line')}")[0]
    last = _rows(f"SELECT max(date) FROM {_src(v3, 'dim_date')}")[0][0]
    to = date.fromisoformat(exported["window"]["to"])
    assert last == tables.unseen_occasion_cap(first_sale, last_sale, tables.calendar_end(to))
    assert (last - to).days >= tables.FORECAST_DAYS
    occ = dict(_rows(f"SELECT occasion_code || '-' || year, occasion_date FROM {_src(v3, 'dim_occasion')}"))
    assert occ["diwali-2026"] == "2026-11-08" and occ["secret_santa-2026"] == "2026-12-20"


# -- capabilities ----------------------------------------------------------------------------------
def test_capabilities_and_brand_files(exported):
    root = Path(exported["path"])
    brand = json.loads((root / "brand.json").read_text(encoding="utf-8"))
    assert brand["brand_id"] == "t_demo" and brand["shop_domain"] == FIXTURE_SHOP
    assert "website" in brand and brand["website"] is None     # primaryDomain is not pulled yet
    assert brand["stores"] == [{"id": "web", "name": "Online store", "type": "online"}]
    assert "reviewed_questions" not in brand      # no reviewed preset list: Munim keeps today's presets
    cap = json.loads((root / "capabilities.json").read_text(encoding="utf-8"))
    assert cap["brand_id"] == "t_demo" and cap["generated_at"] == "2026-09-21T06:00:00Z"
    assert cap["flags"] == {"stock_reliable": False, "has_physical_stores": False, "has_sessions": True,
                            "has_customer_ids": True, "has_forecast": True, "has_targets": False}
    assert 0 < cap["cost_coverage"] < 0.95                  # two fixture products have no cost
    m = cap["metrics"]
    assert m["v4_trading_day.net_sales"] == {"status": "yes"}
    assert m["v4_trading_day.gross_margin_pct"]["status"] == "no"   # margin would read high
    assert m["v4_trading_day.mtd_pace"]["status"] == "no"           # no targets
    # stock not reliable: every inventory-stock metric is off, so the Inventory & Cash board hides
    stock = [k for k in m if k.startswith(("v4_inventory_current.", "v4_inventory_snapshot."))]
    assert stock and all(m[k]["status"] == "no" and "Stock counts are not reliable" in m[k]["unblocker"] for k in stock)
    assert cap["tables"]["inventory_snapshot"] is False
    # every metric in the subset sheet AND every metric Munim registers is stated (6-Oct-2026:
    # a metric the sheet does not list is assessed from the data, never blocked as unlisted);
    # `no` always says why, in words and as a reason code
    sheet = capabilities.load_subset()
    munim = {k for k, v in capabilities.munim_metrics().items() if v.get("kind") != "not_computable"}
    assert munim and set(m) == {r["metric"] for r in sheet} | munim
    assert all(v["status"] in ("yes", "partial", "no") for v in m.values())
    assert all(v.get("unblocker") for v in m.values() if v["status"] == "no")
    codes = {"data_missing", "cost_missing", "data_quality", "history_short", "not_listed"}
    assert all(v.get("reason") in codes for v in m.values() if v["status"] == "no")
    assert m["v4_inventory_snapshot.days_of_cover"]["reason"] == "data_quality"
    assert m["v4_trading_day.gross_margin_pct"]["reason"] == "cost_missing"
    # an unlisted metric whose tables have data is available, marked auto, and the review says so
    auto = [k for k, v in m.items() if v.get("auto")]
    assert auto and set(cap["review"]["auto_available"]) == {k for k in auto if m[k]["status"] in ("yes", "partial")}
    assert sum(cap["review"]["blocked"].values()) == sum(1 for v in m.values() if v["status"] == "no")


def test_stock_reliable_unblocks_stock_metrics(exported):
    facts = capabilities.tenant_facts(_v3(exported)) | {"cost_coverage": 1.0, "snapshot_days": 60}
    rows = {r["metric"]: r for r in capabilities.load_subset()}
    on = capabilities.metric_status(rows["v4_inventory_snapshot.days_of_cover"], facts, stock_reliable=True)
    off = capabilities.metric_status(rows["v4_inventory_snapshot.days_of_cover"], facts, stock_reliable=False)
    assert on["status"] == "partial" and off["status"] == "no"
    no_sessions = capabilities.metric_status(rows["fact_web_event.sessions"], facts | {"has_sessions": False}, False)
    assert no_sessions["status"] == "no" and "sessions" in no_sessions["unblocker"]


def test_no_metric_is_offered_over_a_table_the_export_lacks(exported):
    """yes/partial only when every table the metric reads was written with rows (Munim would
    otherwise offer it and fail with "unknown table")."""
    v3 = _v3(exported)
    cap = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))
    written = {t: _rows(f"SELECT count(*) FROM {src}")[0][0] for t, src in contract.table_sources(v3).items()}
    for metric, v in cap["metrics"].items():
        sources = capabilities.metric_sources(metric)
        assert sources is not None, f"{metric}: its Munim table is not mapped"
        if v["status"] in ("yes", "partial"):
            assert all(written.get(t) for t in sources), (metric, [t for t in sources if not written.get(t)])
    over = capabilities.METRIC_SOURCES_OVERRIDE
    assert all(cap["metrics"][m]["status"] == "no" for m in cap["metrics"]
               if m.startswith("fact_web_event.") and m not in over)
    assert cap["tables"]["fact_web_event"] is False and cap["tables"]["fact_web_event_item"] is False
    assert cap["metrics"]["fact_order_line.web_kpi_baseline"]["status"] == "no"   # reads fact_web_event
    # sessions are present, and their coverage is stated
    assert cap["flags"]["has_sessions"] is True and cap["sessions_days"] > 0
    assert cap["sessions_from"] <= cap["sessions_to"] == "2026-09-20"


def test_occasion_breadth_segment_comes_from_the_orders(exported):
    """dim_customer.occasion_breadth_segment (7-Oct-2026): from each customer's orders in the major
    occasion windows of data/dim_occasion.csv, never a blanket 'unknown'; the cohort metrics that
    split the active base by it are offered."""
    v3 = _v3(exported)
    segs = dict(_rows(f"SELECT occasion_breadth_segment, count(*) FROM {_src(v3, 'dim_customer')} GROUP BY 1"))
    assert set(segs) <= {"new", "diwali_only", "rakhi_only", "multi_occasion", "occasional"} and segs
    cap = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))
    for m in ("diwali_only_cohort", "rakhi_only_cohort", "multi_occasion_cohort"):
        assert cap["metrics"][f"customer_cohorts.{m}"]["status"] in ("yes", "partial"), m


def test_daily_sessions_cover_the_whole_history_with_segments(exported):
    """native_session_funnel_daily (6-Oct-2026): the day totals Shopify keeps for the whole
    history, plus referrer / device / landing-page rows; capabilities.json's sessions_from is
    the day table's first day, and the hourly window is stated separately."""
    v3 = _v3(exported)
    src = _src(v3, "native_session_funnel_daily")
    seg = dict(_rows(f"SELECT segment_type, count(*) FROM {src} GROUP BY 1"))
    assert set(seg) == {"overall", "referrer_source", "device_type", "landing_page_path"}
    d_lo, d_hi = _rows(f"SELECT min(period_start)::DATE, max(period_start)::DATE FROM {src} WHERE segment_type = 'overall'")[0]
    h_lo = _rows(f"SELECT min(period_start)::DATE FROM {_src(v3, 'native_session_funnel_hourly')}")[0][0]
    assert d_lo <= h_lo
    # within one segment type the rows partition the day's sessions
    gap = _rows(f"""SELECT max(abs(o.s - g.s) / o.s) FROM
        (SELECT period_start, sum(sessions) s FROM {src} WHERE segment_type = 'overall' GROUP BY 1) o JOIN
        (SELECT period_start, sum(sessions) s FROM {src} WHERE segment_type = 'device_type' GROUP BY 1) g USING (period_start)""")[0][0]
    assert gap is None or gap < 0.05
    cap = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))
    assert cap["sessions_from"] == d_lo.isoformat() and cap["sessions_to"] == d_hi.isoformat()
    assert cap["sessions_hourly_from"] == h_lo.isoformat()
    assert cap["tables"]["native_session_funnel_daily"] is True


@needs_munim
def test_input_and_session_metrics_from_brand_tables(exported):
    """Munim feat/brand-gaps computes input metrics without agg_stockout_day and the session
    funnel from native_session_funnel_hourly."""
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    for k in ("avg_bill_value", "items_per_bill", "new_sku_share"):
        assert m[f"v4_input_metrics.{k}"] == {"status": "yes"}, k
    assert m["v4_input_metrics.repeat_customer_share"]["status"] == "partial"
    for k in ("sessions", "cart_sessions", "checkout_sessions", "website_conversion_rate", "cart_to_purchase_rate"):
        assert m[f"fact_web_event.{k}"]["status"] == "partial", k
    # Web Flow "Why net sales moved": the identity from Shopify sessions + orders (20-Nov-2026)
    for k in ("net_sales_identity", "net_sales_gap_contribution"):
        assert m[f"fact_order_line.{k}"]["status"] == "partial", k
    for k in ("footfall", "conversion_rate", "in_stock_rate"):
        assert m[f"v4_input_metrics.{k}"]["status"] == "no", k
    assert m["fact_web_event.purchase_sessions"]["status"] == "no"           # not in the override: no source


def test_customers_came_back_needs_customer_ids(exported):
    """Munim's customers_came_back (fix/brand-eval-findings) is listed explicitly, so the
    brand's capabilities decide it rather than Munim's flag fallback."""
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    key = "v4_customer_day.customers_came_back"
    assert m[key] == {"status": "partial", "note": "Of one window's customers, how many bought again in the next window. Protected level 1"}
    assert capabilities.metric_sources(key) == ("fact_customer_visit", "dim_customer")
    facts = capabilities.tenant_facts(_v3(exported))
    row = {r["metric"]: r for r in capabilities.load_subset()}[key]
    off = capabilities.metric_status(row, facts | {"has_customer_ids": False}, stock_reliable=False)
    assert off["status"] == "no" and "customer ids" in off["unblocker"]
    facts["written"] = {t: n for t, n in facts["written"].items() if t != "dim_customer"}
    off = capabilities.metric_status(row, facts, stock_reliable=False)
    assert off["status"] == "no" and "dim_customer" in off["unblocker"]


def test_order_lines_carry_the_orders_discount_codes_and_utm(exported, data):
    """Munim's derived order_facts / customer_facts read an order's codes and UTM off
    fact_order_line (Munim 2-Oct joins); every line of an order carries its order's values."""
    v3 = _v3(exported)
    orders = sql_path(tenancy.canonical_path("t_demo", "orders"))
    bad = _rows(f"""
        WITH f AS (SELECT DISTINCT order_id, discount_code, discount_codes, utm_source, utm_medium
                   FROM {_src(v3, 'fact_order_line')})
        SELECT count(*) FROM f JOIN read_parquet('{orders}') o USING (order_id)
        WHERE f.discount_code IS DISTINCT FROM NULLIF(trim(o.discount_codes[1]), '')
           OR f.discount_codes IS DISTINCT FROM NULLIF(array_to_string(o.discount_codes, ','), '')
           OR f.utm_source IS DISTINCT FROM NULLIF(trim(o.utm_source), '')
           OR f.utm_medium IS DISTINCT FROM NULLIF(trim(o.utm_medium), '')""")[0][0]
    assert bad == 0
    one_per_order = _rows(f"""SELECT max(n) FROM (SELECT order_id, count(DISTINCT coalesce(utm_source, '-')) n
                              FROM {_src(v3, 'fact_order_line')} GROUP BY 1)""")[0][0]
    assert one_per_order == 1
    assert _rows(f"SELECT count(utm_source) FROM {_src(v3, 'fact_order_line')}")[0][0] > 0   # the fixture tags orders


def test_dim_sku_carries_the_product_title(exported, data):
    v3 = _v3(exported)
    products = sql_path(tenancy.canonical_path("t_demo", "products"))
    bad = _rows(f"""SELECT count(*) FROM {_src(v3, 'dim_sku')} s JOIN read_parquet('{products}') p USING (product_id)
                    WHERE s.product_title IS DISTINCT FROM p.product_title""")[0][0]
    assert bad == 0
    assert _rows(f"SELECT count(*) FROM {_src(v3, 'dim_sku')} WHERE product_title IS NULL")[0][0] == 0


def test_dim_sku_images_variant_first_then_product(exported):
    v3 = _v3(exported)
    rows = {r[0]: r[1:] for r in _rows(f"SELECT sku_name, image_path, product_image FROM {_src(v3, 'dim_sku')}")}
    cdn = "https://cdn.shopify.com/s/files/1/0601/0000/0001/files/"
    # the variant's own image for the SKU; the product's featured image for the product
    assert rows["Cotton Kurta - M"] == (cdn + "cotton-kurta-m.jpg", cdn + "cotton-kurta.jpg")
    # no variant image: the SKU shows its product's
    assert rows["Silk Saree - Free"] == (cdn + "silk-saree.jpg", cdn + "silk-saree.jpg")
    # no featured image: the product's picture is its first variant's own, for every SKU of it
    assert rows["Linen Shirt - M"] == (cdn + "linen-shirt-m.jpg", cdn + "linen-shirt-m.jpg")
    assert rows["Linen Shirt - L"] == (cdn + "linen-shirt-m.jpg", cdn + "linen-shirt-m.jpg")
    # no image anywhere: '' for image_path (Munim's "no image"; NULL breaks its movers), NULL product_image
    assert rows["Old Season Kurta - M"] == ("", None)
    assert _rows(f"SELECT count(*) FROM {_src(v3, 'dim_sku')} WHERE image_path IS NULL")[0][0] == 0
    # product grain: one picture per product
    assert _rows(f"""SELECT max(n) FROM (SELECT product_id, count(DISTINCT coalesce(product_image, '-')) n
                     FROM {_src(v3, 'dim_sku')} GROUP BY 1)""")[0][0] == 1


def test_category_and_vendor_labels_are_normalised():
    """One spelling per label (PilotStore, 2-Oct-2026: Bottle/bottle, Soft Toys/Soft Toy/
    soft toy, a vendor with a trailing space). Case and whitespace always merge; a plural
    merges only into a singular that is itself a label; the most common spelling wins."""
    con = duckdb.connect()
    con.execute("CREATE TEMP TABLE sku (sku_id VARCHAR, category VARCHAR, vendor VARCHAR)")
    con.executemany("INSERT INTO sku VALUES (?, ?, ?)", [
        ("1", "Bottle", "PilotStore Retail Pvt. Ltd. "), ("2", "Bottle", "PilotStore Retail Pvt. Ltd."),
        ("3", "bottle", "PilotStore Retail Pvt. Ltd."), ("4", "Soft Toys", "Acme"), ("5", "Soft Toy", "acme"),
        ("6", "soft toy", None), ("7", "Soft Toys", " Acme"), ("8", "Socks", None), ("9", "Glass", None),
        ("10", "Glas", None), ("11", None, None), ("12", "  Bag   Charm ", None), ("13", "bag charm", "  "),
    ])
    tables.normalise_labels(con, "sku", "category", merge_plurals=True)
    tables.normalise_labels(con, "sku", "vendor", merge_plurals=False)
    got = dict(con.execute("SELECT sku_id, category FROM sku").fetchall())
    assert {got[k] for k in ("1", "2", "3")} == {"Bottle"}            # case: the commoner spelling
    assert {got[k] for k in ("4", "5", "6", "7")} == {"Soft Toys"}     # plural into an existing singular
    assert got["8"] == "Socks"                                         # a lone plural is left alone
    assert (got["9"], got["10"]) == ("Glass", "Glas")                  # "ss" is never stripped
    assert got["11"] is None
    assert got["12"] == got["13"] == "Bag Charm"                       # whitespace collapsed, then case
    vendors = dict(con.execute("SELECT sku_id, vendor FROM sku").fetchall())
    assert {vendors[k] for k in ("1", "2", "3")} == {"PilotStore Retail Pvt. Ltd."}
    assert {vendors[k] for k in ("4", "5", "7")} == {"Acme"}
    assert vendors["13"] is None                                       # blank is no vendor, not ""


def test_plurals_with_es_and_ies_merge_into_their_singular():
    """PilotStore, 4-Oct-2026: category_std still had "lunch boxes" beside "Lunch Box", and the
    tags "DIY kits" beside "DIY kit" — the plural merge only stripped a single "s". -ies, -es
    and -s all merge (case too) into a singular that is itself a label; the commonest
    spelling names the group."""
    con = duckdb.connect()
    con.execute("CREATE TEMP TABLE sku (sku_id VARCHAR, category VARCHAR)")
    con.executemany("INSERT INTO sku VALUES (?, ?)", [
        ("1", "Lunch Box"), ("2", "Lunch Box"), ("3", "lunch boxes"),
        ("4", "DIY kits"), ("5", "DIY kit"), ("6", "DIY Kit"), ("7", "DIY kits"), ("8", "diy kits"),
        ("9", "Accessories"), ("10", "Accessory"), ("11", "Dresses"), ("12", "Dress"),
        ("13", "Shoes"), ("14", "Shoe"), ("15", "Boxes"), ("16", "Glasses"),
    ])
    tables.normalise_labels(con, "sku", "category", merge_plurals=True)
    got = dict(con.execute("SELECT sku_id, category FROM sku").fetchall())
    assert {got[k] for k in ("1", "2", "3")} == {"Lunch Box"}           # -es, and the commoner spelling
    assert {got[k] for k in ("4", "5", "6", "7", "8")} == {"DIY kits"}   # case + -s; 2 of 5 spell it so
    assert {got[k] for k in ("9", "10")} == {"Accessories"} or {got[k] for k in ("9", "10")} == {"Accessory"}
    assert len({got["9"], got["10"]}) == 1                              # -ies -> -y
    assert len({got["11"], got["12"]}) == 1                             # -es on an "ss" word
    assert len({got["13"], got["14"]}) == 1                             # -s where -es is not a label
    assert (got["15"], got["16"]) == ("Boxes", "Glasses")               # lone plurals left alone


def test_tags_merge_their_plural_twins(exported):
    """sku_attribute's tag values use the same rule: one spelling per tag."""
    v3 = _v3(exported)
    twins = _rows(f"""
        WITH t AS (SELECT DISTINCT lower(value_text) AS k FROM {_src(v3, 'sku_attribute')} WHERE attribute_code = 'tag')
        SELECT count(*) FROM t a JOIN t b ON a.k = b.k || 's' OR a.k = b.k || 'es'
                                       OR (a.k LIKE '%ies' AND left(a.k, length(a.k) - 3) || 'y' = b.k)""")[0][0]
    assert twins == 0
    dup = _rows(f"""SELECT count(*) FROM (SELECT sku_id, value_text, count(*) n FROM {_src(v3, 'sku_attribute')}
                    WHERE attribute_code = 'tag' GROUP BY 1, 2) WHERE n > 1""")[0][0]
    assert dup == 0


# -- orders, discounts and the Total sales breakdown (4-Oct-2026) ---------------------------------
def test_fact_order_ties_out_to_lines_and_to_shopifys_order_total(exported, data):
    v3 = _v3(exported)
    orders = sql_path(tenancy.canonical_path("t_demo", "orders"))
    lines = _rows(f"""SELECT count(DISTINCT order_id), round(sum(net_sales_inr), 2), round(sum(discount_inr), 2),
                             round(sum(gross_sales_inr), 2) FROM {_src(v3, 'fact_order_line')}""")[0]
    orders_row = _rows(f"""SELECT count(*), round(sum(net_sales_inr), 2), round(sum(discount_inr), 2),
                                  round(sum(gross_sales_inr), 2) FROM {_src(v3, 'fact_order')}""")[0]
    assert orders_row == lines                                    # one row per counted order, same money
    # net + shipping (ex tax) + tax = what Shopify says the customer paid
    off = _rows(f"""SELECT count(*) FROM {_src(v3, 'fact_order')} f JOIN read_parquet('{orders}') o USING (order_id)
                    WHERE abs(f.total_sales_inr - CAST(o.total AS DOUBLE)) > 0.02""")[0][0]
    assert off == 0
    pm = dict(_rows(f"SELECT payment_method, count(*) FROM {_src(v3, 'fact_order')} GROUP BY 1"))
    assert pm.get("cod", 0) > 0 and pm.get("prepaid", 0) > 0     # the fixture has both
    assert _rows(f"SELECT DISTINCT sales_channel FROM {_src(v3, 'fact_order')} WHERE source_name = 'web'") == [("Online Store",)]
    free = _rows(f"SELECT count(*) FROM {_src(v3, 'fact_order')} WHERE is_free_shipping AND NOT has_shipping")[0][0]
    assert free == 0


def test_sales_channel_names_known_apps_and_never_guesses():
    con = duckdb.connect()
    expr = tables._channel_sql("s")
    got = dict(con.execute(f"SELECT s, {expr} FROM (VALUES ('web'), ('pos'), ('401083564033'), ('12345'), "
                           f"('shopify_draft_order'), (''), (NULL), ('buy_button')) t(s)").fetchall())
    assert got["web"] == "Online Store" and got["pos"] == "Point of Sale"
    assert got["401083564033"] == "GoKwik checkout" and got["12345"] == "App 12345"
    assert got["shopify_draft_order"] == "Draft Orders" and got[""] == "Unknown" and got[None] == "Unknown"
    assert got["buy_button"] == "buy_button"


def test_discount_allocations_add_up_to_the_line_discounts(exported):
    v3 = _v3(exported)
    lines = _rows(f"SELECT round(sum(discount_inr), 2) FROM {_src(v3, 'fact_order_line')}")[0][0]
    alloc = _rows(f"""SELECT round(sum(allocated_ex_tax_inr) FILTER (WHERE target_type <> 'shipping_line'), 2),
                             count(*) FILTER (WHERE code IS NOT NULL AND code_key <> upper(trim(code)))
                      FROM {_src(v3, 'fact_order_discount')}""")[0]
    assert alloc[0] == lines and alloc[1] == 0
    kinds = {r[0] for r in _rows(f"SELECT DISTINCT discount_kind FROM {_src(v3, 'fact_order_discount')}")}
    assert kinds <= {"percentage", "fixed_amount", "free_shipping", "manual", "automatic", "script"} and kinds


def test_returns_carry_the_refunded_tax(exported, data):
    v3 = _v3(exported)
    rl = sql_path(tenancy.canonical_path("t_demo", "refund_lines"))
    got = _rows(f"""SELECT count(*) FROM {_src(v3, 'fact_returns')} f JOIN read_parquet('{rl}') r
                    ON r.refund_line_id = f.return_id WHERE abs(f.refund_tax_inr - CAST(coalesce(r.tax, 0) AS DOUBLE)) > 0.005""")[0][0]
    assert got == 0


def test_shopify_metric_keys_are_listed(exported):
    """Munim's Shopify metrics (feat/shopify-metrics) are stated in capabilities.json."""
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    for key in ("fact_order.gross_sales", "fact_order.returns", "fact_order.total_sales", "fact_order.sales_breakdown",
                "fact_order.order_share", "fact_order.order_return_rate", "fact_order.free_shipping_order_share",
                "fact_order_discount.codes_used", "fact_order_discount.new_codes", "fact_order_discount.discount_value",
                "fact_returns.product_unit_return_rate", "sales_sku_day.abc_net_sales", "fact_order_line.cost_coverage"):
        assert m[key]["status"] in ("yes", "partial"), (key, m[key])
    for key in ("fact_order.returning_customer_rate", "fact_order.first_time_customers",
                "customer_cohorts.new_customers", "customer_cohorts.repeat_customers"):
        assert m[key]["status"] == "partial", (key, m[key])          # identified customers only
    assert m["customer_cohorts.diwali_only_cohort"]["status"] == "yes"  # segments from the orders (7-Oct-2026)


def test_every_unblocker_stands_alone_in_plain_words(exported):
    """Munim shows an unblocker to the owner in a refusal: never "as above", never a code."""
    import re
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    bad = {k: v for k, v in m.items() for text in (v.get("unblocker") or "", v.get("note") or "")
           if re.search(r"(?i)\bas above\b|\bditto\b|\bsee above\b|same as above|\[[A-Z]+\]", text)}
    assert bad == {}
    assert all(len(v["unblocker"].strip()) > 3 for v in m.values() if v["status"] == "no")
    assert capabilities.plain_words("[FOOT]") == "Needs a door counter at each store"
    assert capabilities.plain_words("store sqft [POS]") == "Store sqft; needs a point-of-sale system"
    assert "[" not in capabilities.plain_words("[PIX][PG]")


def _tagged_copy(data, tmp_path, monkeypatch):
    """The fixture's canonical files in tmp_path, with two orders tagged Refund_credited by
    GoKwik: one Shopify has no refund for, one it has refunded (Shopify's refund must win)."""
    for f in (data / "canonical" / "tenant=t_demo").glob("*.parquet"):
        dst = tmp_path / f.relative_to(data)
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(f.read_bytes())
    for f in (data / "manifest").glob("*"):
        dst = tmp_path / f.relative_to(data)
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(f.read_bytes())
    orders = sql_path(tenancy.canonical_path("t_demo", "orders"))
    refunded = sql_path(tenancy.canonical_path("t_demo", "refund_lines"))
    # an unrefunded order whose last update is inside the window, and a refunded one
    plain = _rows(f"""SELECT order_id FROM read_parquet('{orders}') o WHERE NOT is_test AND cancelled_at IS NULL
                      AND order_id NOT IN (SELECT order_id FROM read_parquet('{refunded}'))
                      AND order_date BETWEEN '2026-08-01' AND '2026-09-10' ORDER BY order_id LIMIT 1""")[0][0]
    refund = _rows(f"SELECT order_id FROM read_parquet('{refunded}') ORDER BY order_id LIMIT 1")[0][0]
    out = tmp_path / tenancy.canonical_path("t_demo", "orders").relative_to(data)
    duckdb.sql(f"""COPY (SELECT * REPLACE (
                       CASE WHEN order_id IN ('{plain}', '{refund}') THEN list_append(tags, 'Refund_credited') ELSE tags END AS tags,
                       CASE WHEN order_id = '{plain}' THEN TIMESTAMPTZ '2026-09-12 10:00:00+00' ELSE updated_at END AS updated_at)
                   FROM read_parquet('{orders}')) TO '{sql_path(out)}' (FORMAT parquet)""")
    monkeypatch.setattr(tenancy, "DATA_DIR", tmp_path)
    return plain, refund


def test_gokwik_refund_tag_counts_as_a_full_return_once(data, tmp_path, monkeypatch):
    """Founder decision 4-Oct-2026: an order GoKwik tagged Refund_credited, with no Shopify
    refund, is fully returned (every line, its net value), dated on the order's updated_at and
    marked 'GoKwik'; an order Shopify did refund is never counted twice."""
    plain, refund = _tagged_copy(data, tmp_path, monkeypatch)
    out = export.export_brand("t_demo", tmp_path / "brands", run_derived=False, now=NOW, full=True)
    v3 = Path(out["path"]) / "v3"
    gk = _rows(f"""SELECT order_id, count(*), sum(qty), round(sum(refund_value_inr), 2), min(return_date), min(date_basis)
                   FROM {_src(v3, 'fact_returns')} WHERE source = 'GoKwik' GROUP BY 1""")
    lines = _rows(f"""SELECT count(*), sum(ordered_quantity), round(sum(net_sales_inr), 2)
                      FROM {_src(v3, 'fact_order_line')} WHERE order_id = '{plain}'""")[0]
    assert [g[0] for g in gk] == [plain]                                # the refunded order is not added
    assert gk[0][1:4] == lines and gk[0][4] == "2026-09-12"
    assert gk[0][5].startswith("order updated_at")
    shop = _rows(f"SELECT count(*) FROM {_src(v3, 'fact_returns')} WHERE order_id = '{refund}' AND source = 'GoKwik'")[0][0]
    assert shop == 0
    cap = json.loads((Path(out["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    assert "GoKwik refunded" in cap["fact_order.returns"]["note"] and "Includes 1 orders" in cap["fact_order.returns"]["note"]
    # Munim batch-3: the day GoKwik refunds start (first GoKwik-gateway order or tagged return, the earlier)
    first_gw = _rows(f"SELECT min(CAST(order_date AS DATE)) FROM {_src(v3, 'fact_order')} WHERE lower(payment_gateway) LIKE '%gokwik%'")[0][0]
    since = min(d for d in (first_gw, date(2026, 9, 12)) if d is not None).isoformat()
    assert cap["fact_order.returns"]["since"] == since and cap["fact_returns.return_value_inr"]["since"] == since
    assert {k for k, v in cap.items() if "since" in v} <= capabilities._RETURN_VALUE


def test_product_type_facet_only_when_it_differs_from_category(exported):
    v3 = _v3(exported)
    key = tables._label_key
    same = _rows(f"""SELECT count(*) FROM {_src(v3, 'sku_attribute')} a JOIN {_src(v3, 'dim_sku')} d USING (sku_id)
                     WHERE a.attribute_code = 'product_type' AND {key('a.value_text')} = {key('d.category')}""")[0][0]
    assert same == 0
    # PilotStore's remaining twins after the two merges: one label each
    con = duckdb.connect()
    for x, y in (("Kids bags", "kids bag"), ("Gifting", "gifting"), ("Lunch Boxes", "lunch box"), ("Accessories", "accessory")):
        assert con.execute(f"SELECT {key(repr(x))} = {key(repr(y))}").fetchone()[0], (x, y)
    assert not con.execute(f"SELECT {key(repr('Mugs'))} = {key(repr('Bottle'))}").fetchone()[0]


def test_canonical_written_before_images_exports_without_them(data, tmp_path, monkeypatch):
    """Canonical files from before image_url (a tenant not yet re-synced) still export:
    the missing column reads as NULL rather than failing."""
    for table in ("products", "variants"):
        src = tenancy.canonical_path("t_demo", table)
        old = tmp_path / src.relative_to(data)
        old.parent.mkdir(parents=True, exist_ok=True)
        duckdb.sql(f"COPY (SELECT * EXCLUDE (image_url) FROM read_parquet('{sql_path(src)}')) "
                   f"TO '{sql_path(old)}' (FORMAT parquet)")
    for f in (data / "canonical" / "tenant=t_demo").glob("*.parquet"):
        dst = tmp_path / f.relative_to(data)
        if not dst.exists():
            dst.write_bytes(f.read_bytes())
    monkeypatch.setattr(tenancy, "DATA_DIR", tmp_path)
    con, present = tables.open_tenant("t_demo")
    assert {"products", "variants"} <= present
    assert con.execute("SELECT count(*), count(image_url) FROM c_variants").fetchone() == (14, 0)
    assert con.execute("SELECT count(*), count(image_url) FROM c_products").fetchone() == (8, 0)


@needs_munim
def test_munim_builds_customer_and_product_facts_from_the_export(exported):
    """Munim's build_derived.py (feat/customer-order-product-facts) turns the export into
    customer_facts and product_facts; their figures tie out to the export's own orders."""
    v3 = _v3(exported)
    if "customer_facts" not in (exported["buildDerived"] or ""):
        pytest.skip("this Munim checkout predates customer_facts")
    cf, fol = _src(v3, "customer_facts"), _src(v3, "fact_order_line")
    sl = f"read_parquet('{sql_path(v3)}/sales_line/*.parquet')"
    n_cust = _rows(f"SELECT count(DISTINCT customer_id) FROM {sl} WHERE customer_id IS NOT NULL")[0][0]
    assert _rows(f"SELECT count(*) FROM {cf}")[0][0] == n_cust
    # the first order's code / UTM are the earliest order's (by created_at), customer by customer
    bad = _rows(f"""
        WITH o AS (SELECT order_id, any_value(customer_id) c, min(order_created_at) ts,
                          any_value(discount_code) code, any_value(utm_source) utm FROM {fol}
                   WHERE customer_id IS NOT NULL GROUP BY 1),
             first AS (SELECT * FROM o QUALIFY row_number() OVER (PARTITION BY c ORDER BY ts, order_id) = 1)
        SELECT count(*) FROM first f JOIN {cf} x ON x.customer_id = f.c
        WHERE x.first_order_id <> f.order_id
           OR x.first_order_utm_source IS DISTINCT FROM f.utm
           OR x.first_order_has_discount_code <> (f.code IS NOT NULL)::INT""")[0][0]
    assert bad == 0
    # censoring: a 60-day flag only where 60 days were observed
    assert _rows(f"SELECT count(*) FROM {cf} WHERE repeat_within_60d IS NOT NULL AND days_observed < 60")[0][0] == 0
    pf = _src(v3, "product_facts")
    assert _rows(f"SELECT count(*) FROM {pf} WHERE product_title IS NULL")[0][0] == 0
    assert _rows(f"SELECT sum(product_units_to_date) FROM {pf}")[0][0] == _rows(f"SELECT sum(qty) FROM {sl}")[0][0]


@needs_munim
def test_forecast_v3_metrics_are_listed(exported):
    """Munim feat/forecast-v3: accuracy by days ahead and the monthly forecast are listed
    (missing = no in Munim), yes when build_derived wrote their tables."""
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    keys = [k for k in m if k.startswith(("forecast_lead_accuracy.", "forecast_outlook."))
            and k not in capabilities.ORDERS_FORECAST]        # the orders ones: the test below
    assert len(keys) == 12
    written = capabilities.tenant_facts(_v3(exported))["written"]
    for k in keys:
        if all(written.get(t) for t in capabilities.metric_sources(k)):
            assert m[k] == {"status": "yes"}, k
        else:
            assert m[k]["status"] == "no" and "The export has no" in m[k]["unblocker"], k
    if written.get("forecast_month"):        # a Munim with forecast v3
        assert m["forecast_outlook.forecast_month_net_sales"] == {"status": "yes"}
        assert m["forecast_lead_accuracy.forecast_live_scored_days"] == {"status": "yes"}
    facts = capabilities.tenant_facts(_v3(exported)) | {"has_forecast": False, "written": {}}
    row = {r["metric"]: r for r in capabilities.load_subset()}["forecast_outlook.forecast_month_net_sales"]
    off = capabilities.metric_status(row, facts, stock_reliable=False)
    assert off["status"] == "no" and "forecast_month" in off["unblocker"]


@needs_munim
def test_orders_forecast_metrics_are_listed(exported):
    """Munim feat/forecast-orders (4-Oct): the orders forecast, AOV and their accuracy in
    orders are listed (missing = no in Munim), yes when build_derived wrote their tables."""
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    keys = sorted(capabilities.ORDERS_FORECAST)
    assert len(keys) == 12 and all(k in m for k in keys)
    written = capabilities.tenant_facts(_v3(exported))["written"]
    for k in keys:
        if all(written.get(t) for t in capabilities.metric_sources(k)):
            assert m[k] == {"status": "yes"}, k
        else:
            assert m[k]["status"] == "no" and "The export has no" in m[k]["unblocker"], k
    assert capabilities.metric_sources("forecast_accuracy.forecast_orders_wape") == (
        "forecast_network_day", "forecast_store_day", "agg_trading_day")
    if written.get("forecast_network_horizon") and written.get("agg_trading_day"):
        assert m["forecast_lead_accuracy.forecast_orders_horizon_wape"] == {"status": "yes"}
        assert m["forecast_outlook.forecast_orders"] == {"status": "yes"}


@needs_munim
def test_join_and_basket_metrics_are_listed(exported):
    m = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))["metrics"]
    for key in ("order_lines.attach_rate", "order_lines.category_co_occurrence", "order_lines.aov_with_category",
                "order_facts.order_count", "product_facts.launch_units_30d"):
        assert m[key]["status"] in ("yes", "partial"), key
    assert capabilities.metric_sources("order_lines.attach_rate")[-1] == "sales_line"
    facts = capabilities.tenant_facts(_v3(exported))
    row = {r["metric"]: r for r in capabilities.load_subset()}["customer_facts.repeat_rate_60d"]
    off = capabilities.metric_status(row, facts | {"has_customer_ids": False}, stock_reliable=False)
    assert off["status"] == "no" and "customer ids" in off["unblocker"]


def test_session_metrics_need_sessions(exported):
    facts = capabilities.tenant_facts(_v3(exported)) | {"has_sessions": False}
    rows = {r["metric"]: r for r in capabilities.load_subset()}
    for k in ("fact_web_event.sessions", "fact_web_event.website_conversion_rate", "fact_order_line.net_sales_identity"):
        out = capabilities.metric_status(rows[k], facts, stock_reliable=False)
        assert out["status"] == "no" and "sessions" in out["unblocker"], k
    # the day-grain metrics read native_session_funnel_daily (the whole history), not the hourly table
    facts["written"] = {t: n for t, n in facts["written"].items() if t != "native_session_funnel_daily"}
    out = capabilities.metric_status(rows["fact_web_event.sessions"], facts | {"has_sessions": True}, False)
    assert out["status"] == "no" and "native_session_funnel_daily" in out["unblocker"]


# -- delivery ------------------------------------------------------------------------------------------
FOREIGN = {   # files other workstreams own inside the brand folder
    "semantic_overlay.json": b'{"version": 1, "marker": "overlay"}',
    "business_context.md": b"reviewed context marker\n",
    "owner_profile.json": b'{"version": 1, "answers": {"team_size": "marker"}, "files": {"targets_file": null}}',
    "uploads/targets.csv": b"month,target\n2026-09,4000000\n",
    "business_targets.json": b'{"marker": "munim brand mode"}',
    "profile_prefill.json": b'{"marker": "prefill"}',
    "business_context.draft.md": b"draft marker\n",
    "semantic_overlay.draft.json": b'{"marker": "draft overlay"}',
    ".context/cache/search-1.json": b'{"marker": "paid-for cache"}',
}


def test_reexport_touches_only_v3_brand_and_capabilities(data):
    root = data / "atomic"
    brand = root / "t_demo"
    for rel, body in FOREIGN.items():
        (brand / rel).parent.mkdir(parents=True, exist_ok=True)
        (brand / rel).write_bytes(body)
    stale = brand / "v3" / "stale.parquet"
    stale.parent.mkdir(parents=True, exist_ok=True)
    stale.write_bytes(b"old export")
    for _ in range(2):
        export.export_brand("t_demo", root, run_derived=False, now=NOW)
        for rel, body in FOREIGN.items():
            assert (brand / rel).read_bytes() == body, rel             # byte-identical, never moved
        assert not stale.exists()                                       # v3 replaced as a whole
        assert (brand / "v3" / "fact_order_line.parquet").exists()
        assert json.loads((brand / "brand.json").read_text(encoding="utf-8"))["brand_id"] == "t_demo"
        cap = json.loads((brand / "capabilities.json").read_text(encoding="utf-8"))
        assert cap["flags"]["has_targets"] is False   # business_targets.json is KPI floors, not sales targets
        assert [p.name for p in root.iterdir() if p.name.startswith(".")] == []   # no .tmp-/.old- left
        assert sorted(p.name for p in brand.iterdir() if p.name.startswith(".")) == [".context"]


def test_full_rebuild_keeps_munims_forecast_vintages(data, monkeypatch):
    """forecast_vintage/ is Munim's append-only record of the forecasts it published (live
    accuracy is scored on it); no rebuild can recreate it, so a full rebuild carries it over."""
    root = data / "vintage"
    export.export_brand("t_demo", root, run_derived=False, now=NOW)
    seen = []

    def fake_build_derived(v3_dir, **kw):
        vint = v3_dir / "forecast_vintage"
        seen.append(sorted(p.name for p in vint.glob("*.parquet")) if vint.exists() else [])
        vint.mkdir(exist_ok=True)
        out = vint / f"forecast_vintage_2026-09-{20 + len(seen)}.parquet"
        duckdb.sql(f"COPY (SELECT 'network' AS level, {len(seen)} AS n) TO '{sql_path(out)}' (FORMAT parquet)")
        return "fake"

    monkeypatch.setattr(export, "run_build_derived", fake_build_derived)
    export.export_brand("t_demo", root, run_derived=True, now=NOW)            # derived step changed: full
    export.export_brand("t_demo", root, run_derived=True, now=NOW, full=True)
    assert seen == [[], ["forecast_vintage_2026-09-21.parquet"]]
    v3 = root / "t_demo" / "v3"
    assert sorted(p.name for p in (v3 / "forecast_vintage").iterdir()) == [
        "forecast_vintage_2026-09-21.parquet", "forecast_vintage_2026-09-22.parquet"]
    assert "forecast_vintage" in contract.table_sources(v3)


# -- the owner's targets upload (contract 3b) ---------------------------------------------------------
def _profile(brand: Path, targets_file):
    brand.mkdir(parents=True, exist_ok=True)
    (brand / "owner_profile.json").write_text(json.dumps(
        {"version": 1, "answers": {}, "files": {"targets_file": targets_file, "marketing_budget_file": None}}),
        encoding="utf-8")


def _export_targets(root: Path):
    out = export.export_brand("t_demo", root, run_derived=False, now=NOW)
    v3 = Path(out["path"]) / "v3"
    cap = json.loads((Path(out["path"]) / "capabilities.json").read_text(encoding="utf-8"))
    rows = _rows(f"SELECT store_id, month, target_inr FROM {_src(v3, 'targets')} ORDER BY month")
    return cap, rows, duckdb.sql(f"DESCRIBE SELECT * FROM {_src(v3, 'targets')}").fetchall()


def test_targets_csv_upload_becomes_munims_targets_table(data):
    brand = data / "tgt_csv" / "t_demo"
    (brand / "uploads").mkdir(parents=True)
    (brand / "uploads" / "targets_file.csv").write_text(
        "Month,Store,Target Net Sales\n2026-09,web,\"₹40,00,000\"\nOct 2026,,4500000.4\n\n", encoding="utf-8")
    _profile(brand, "uploads/targets_file.csv")
    cap, rows, schema = _export_targets(data / "tgt_csv")
    assert rows == [("web", "2026-09", 4000000), ("web", "2026-10", 4500000)]
    assert [(c[0], c[1]) for c in schema] == [("store_id", "VARCHAR"), ("month", "VARCHAR"), ("target_inr", "BIGINT")]
    assert cap["flags"]["has_targets"] is True and cap["targets_parse_error"] is None
    assert cap["targets_file"] == "uploads/targets_file.csv"
    assert cap["metrics"]["targets.target"]["status"] == "partial"
    template = Path(__file__).resolve().parents[3] / "docs" / "architecture" / "targets-template.csv"
    assert targets.parse(template)                                      # the shipped template parses


def test_targets_xlsx_upload(data):
    openpyxl = pytest.importorskip("openpyxl")
    brand = data / "tgt_xlsx" / "t_demo"
    (brand / "uploads").mkdir(parents=True)
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["month", "target_net_sales"])
    ws.append([datetime(2026, 9, 1), 3900000])
    ws.append(["2026-10", 4100000])
    wb.save(brand / "uploads" / "targets_file.xlsx")
    _profile(brand, "uploads/targets_file.xlsx")
    cap, rows, _ = _export_targets(data / "tgt_xlsx")
    assert rows == [("web", "2026-09", 3900000), ("web", "2026-10", 4100000)]
    assert cap["flags"]["has_targets"] is True


def test_bad_targets_file_is_kept_as_context_only(data):
    brand = data / "tgt_bad" / "t_demo"
    (brand / "uploads").mkdir(parents=True)
    body = b"quarter,plan\nQ3,lots\n"
    (brand / "uploads" / "targets_file.csv").write_bytes(body)
    _profile(brand, "uploads/targets_file.csv")
    cap, rows, _ = _export_targets(data / "tgt_bad")
    assert rows == [] and cap["flags"]["has_targets"] is False
    assert "month" in cap["targets_parse_error"]
    assert cap["metrics"]["targets.target"]["status"] == "no"
    assert (brand / "uploads" / "targets_file.csv").read_bytes() == body  # never moved or rewritten


def test_no_targets_file_and_business_targets_json_alone(data):
    brand = data / "tgt_none" / "t_demo"
    brand.mkdir(parents=True)
    (brand / "business_targets.json").write_text('{"input_avg_bill_min_inr": 650}', encoding="utf-8")
    cap, rows, _ = _export_targets(data / "tgt_none")
    assert rows == [] and cap["flags"]["has_targets"] is False
    assert cap["targets_file"] is None and cap["targets_parse_error"] is None
    _profile(brand, None)                                               # profile saved, no upload
    cap, rows, _ = _export_targets(data / "tgt_none")
    assert rows == [] and cap["flags"]["has_targets"] is False and cap["targets_parse_error"] is None


# -- tenancy -----------------------------------------------------------------------------------------
def test_export_reads_only_its_own_tenant(data, monkeypatch):
    # A second tenant's canonical orders, with an outsized sale, sit beside t_demo's.
    other = tenancy.canonical_path("t_other", "orders")
    other.parent.mkdir(parents=True, exist_ok=True)
    src = sql_path(tenancy.canonical_path("t_demo", "orders"))
    duckdb.sql(f"COPY (SELECT * REPLACE ('t_other' AS tenant_id, net_sales * 1000 AS net_sales) FROM read_parquet('{src}')) "
               f"TO '{sql_path(other)}' (FORMAT parquet)")
    seen = []
    real = tables.canonical_path
    monkeypatch.setattr(tables, "canonical_path", lambda t, table: (seen.append(t), real(t, table))[1])
    out = export.export_brand("t_demo", data / "iso", run_derived=False, now=NOW)
    assert set(seen) == {"t_demo"}
    v3 = Path(out["path"]) / "v3"
    total = _rows(f"SELECT round(sum(net_sales_inr), 2) FROM {_src(v3, 'fact_order_line')}")[0][0]
    w = out["window"]
    d2c = metric_registry.run("net_sales", "t_demo", date_range={"start": w["from"], "end": w["to"]})
    assert total == d2c["value"]
    # a tenant with no synced orders gets no folder, never another tenant's
    with pytest.raises(ValueError):
        export.export_brand("t_nobody", data / "iso", run_derived=False, now=NOW)
    assert not (data / "iso" / "t_nobody").exists()
    with pytest.raises(tenancy.TenantError):
        export.export_brand("../t_demo", data / "iso", run_derived=False)


def test_shopify_web_detail_tables_and_their_metrics(exported):
    """7-Oct-2026: the session steps, search clicks, page speed and visitor windows ShopifyQL keeps
    are exported, and the 14 Pixel-named metrics they feed are available — except the two that
    need a session's purchase: the fixture store's checkout records ~3% of orders (GoKwik)."""
    v3 = _v3(exported)
    for t in ("native_session_flags_daily", "native_search_funnel_daily", "native_web_vitals_daily", "native_visitors"):
        assert _rows(f"SELECT count(*) FROM {_src(v3, t)}")[0][0] > 0, t
    # the flags add back to the funnel's day totals
    diff = _rows(f"""SELECT max(abs(f.s - d.sessions)) FROM
                     (SELECT period_start, sum(sessions) s FROM {_src(v3, 'native_session_flags_daily')} GROUP BY 1) f
                     JOIN {_src(v3, 'native_session_funnel_daily')} d USING (period_start)
                     WHERE d.segment_type = 'overall'""")[0][0]
    assert diff == 0
    cap = json.loads((Path(exported["path"]) / "capabilities.json").read_text(encoding="utf-8"))
    assert cap["checkout_tracked_share"] < capabilities.CHECKOUT_TRACKED_MIN
    m = cap["metrics"]
    fed = ["viewing_sessions", "session_to_view_rate", "view_to_cart_rate", "journey_event_reach",
           "search_query_sessions", "search_to_cart_rate", "search_post_search_view_rate", "unique_clients",
           "mobile_page_load_percentile", "mobile_page_load_p75_by_period",
           "mobile_interaction_latency_percentile", "mobile_interaction_latency_median_by_period"]
    for k in fed:
        assert m[f"fact_web_event.{k}"]["status"] in ("yes", "partial"), k
    for k in ("journey_event_purchase_rate", "search_to_purchase_rate"):
        e = m[f"fact_web_event.{k}"]
        assert e["status"] == "no" and e["reason"] == "data_quality" and "off Shopify" in e["unblocker"], k
