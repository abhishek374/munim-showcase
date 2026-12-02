"""Shopify streams beyond order headers, on the fixture store: lines, refunds, returns,
bulk backfill, products, inventory snapshots, locations, shipping rules, customers,
query cost, protected-data degradation, modes and capability gating."""
from datetime import datetime, timedelta, timezone

import duckdb
import pytest

import manifest
import metric_registry
import sync
from connectors.base import ConnectorError, Creds
from connectors.shopify import bulk, connector as shopify_connector, fixture, queries
from connectors.shopify.connector import STREAMS, ShopifyConnector
from connectors.shopify.cost import MAX_QUERY_COST, requested_cost
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport
from tenancy import canonical_path, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
ORDER_TABLES = ["orders", "order_lines", "order_discounts", "shipping_lines", "refunds", "refund_lines", "returns", "return_lines"]
ALL_STREAMS = [s.name for s in STREAMS]


@pytest.fixture()
def transport(monkeypatch):
    """A fresh fixture transport per test (so call logs and settings never leak)."""
    t = FixtureTransport()
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    return t


def _resume(tenant, stream="orders"):
    """Make a tenant look already synced with the current payload version, so a cursor
    passed in is honoured instead of triggering a re-backfill."""
    version = next(s.version for s in STREAMS if s.name == stream)
    manifest.update(tenant, lambda m: m.setdefault("streams", {}).setdefault(f"shopify/{stream}", {}).update(version=version))


def _rows(tenant, table):
    return duckdb.sql(f"SELECT COLUMNS(* EXCLUDE (tenant_id))::VARCHAR FROM read_parquet('{sql_path(canonical_path(tenant, table))}', hive_partitioning = false) ORDER BY ALL").fetchall()


def _q(tenant, table, sql):
    return duckdb.sql(sql.replace("{T}", f"read_parquet('{sql_path(canonical_path(tenant, table))}', hive_partitioning = false)")).fetchall()


# -- cost --------------------------------------------------------------------------
def test_every_document_fits_shopifys_cost_cap_at_its_page_size(data_dir, transport):
    for doc, first in [(queries.orders(True), shopify_connector.ORDERS_PAGE),
                       (queries.orders(False), shopify_connector.ORDERS_PAGE),
                       (queries.LOCATIONS, shopify_connector.LOCATIONS_PAGE),
                       (queries.DELIVERY_PROFILES, shopify_connector.PROFILES_PAGE),
                       (queries.FREE_SHIPPING_DISCOUNTS, shopify_connector.DISCOUNTS_PAGE),
                       (queries.CUSTOMERS, shopify_connector.CUSTOMERS_PAGE),
                       (queries.DELIVERY_PROFILE, None), (queries.SHOP, None)]:
        assert requested_cost(doc, {"first": first}) <= MAX_QUERY_COST
    # nested connections multiply: 5 lines per order make an order cost ~160, so ~5 a page
    assert 3 <= shopify_connector.ORDERS_PAGE <= 10
    # and the whole sync never sent Shopify a query over the cap
    for s in ALL_STREAMS:
        sync.run_pull("t_demo", "shopify", s, CREDS, None, now=NOW)
    sync.run_pull("t_demo", "shopify", "orders", CREDS, "2026-09-01T00:00:00Z", now=NOW)
    assert transport.calls and max(c for _, c in transport.calls) <= MAX_QUERY_COST
    assert {"OrderDetails", "Orders", "BulkRun", "BulkStatus"} <= {op for op, _ in transport.calls}


def test_an_over_cost_page_is_halved_not_failed(data_dir, transport, monkeypatch):
    monkeypatch.setattr(shopify_connector, "ORDERS_PAGE", 50)       # 50 x ~160 points: refused
    _resume("t_demo")
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, "2026-09-10T00:00:00Z", now=NOW)
    assert out["recordsPulled"] > 0
    sizes = [c for op, c in transport.calls if op == "Orders"]
    assert sizes[0] > MAX_QUERY_COST and sizes[-1] <= MAX_QUERY_COST and sizes == sorted(sizes, reverse=True)


# -- orders: bulk backfill, paged increments, details -------------------------------------
def test_bulk_backfill_and_paged_pull_give_identical_tables(data_dir, transport, monkeypatch):
    sync.run_pull("t_bulk", "shopify", "orders", CREDS, None, now=NOW)
    assert any(op == "BulkRun" for op, _ in transport.calls)
    transport.calls.clear()
    monkeypatch.setattr(shopify_connector, "BULK_AFTER_DAYS", 10_000)
    _resume("t_paged")
    sync.run_pull("t_paged", "shopify", "orders", CREDS, "2020-01-03T00:00:00Z", now=NOW)
    assert not any(op == "BulkRun" for op, _ in transport.calls)
    for table in ORDER_TABLES:
        assert _rows("t_bulk", table) == _rows("t_paged", table), table


def test_incremental_pull_rereads_only_the_overlap(data_dir, transport):
    first = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    transport.calls.clear()
    later = NOW + timedelta(days=1)
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, first["newCursor"], now=later)
    since = datetime.fromisoformat(out["since"].replace("Z", "+00:00"))
    cursor = datetime.fromisoformat(first["newCursor"].replace("Z", "+00:00"))
    assert cursor - since == timedelta(days=2)                    # overlap_days, not settling_days (15)
    assert out["recordsPulled"] < 200 < first["recordsPulled"]     # never a full re-pull
    assert not any(op == "BulkRun" for op, _ in transport.calls)
    m = manifest.read("t_demo")
    assert m["tables"]["orders"]["settlingDays"] == 15 and m["tables"]["orders"]["pullLookbackDays"] == 2
    assert m["streams"]["shopify/orders"]["settlingSource"] == "default"
    assert m["tables"]["orders"]["coverageStart"] == "2026-05-25"  # the backfill's coverage survives


def test_order_detail_lines_refunds_and_returns(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    # big baskets (more lines than one page) keep every line
    big = _q("t_demo", "orders", "SELECT max(line_count) FROM {T}")[0][0]
    assert big > queries.LINES_PER_ORDER
    # lines reconcile to the header: line net sales + line tax = subtotal for every order
    bad = _q("t_demo", "orders", "SELECT count(*) FROM {T} WHERE net_sales + line_tax <> subtotal")[0][0]
    assert bad == 0
    # refunds are dated when processed; their lines sum to the refund less refunded shipping
    rows = _q("t_demo", "refunds", "SELECT count(*), count(*) FILTER (WHERE refund_date > order_date), "
                                   "count(*) FILTER (WHERE NOT has_line_detail) FROM {T}")[0]
    assert rows[0] > 100 and rows[1] > 50 and rows[2] == 0
    lines = _q("t_demo", "refund_lines", "SELECT count(*), sum(quantity), count(*) FILTER (WHERE line_id IS NULL) FROM {T}")[0]
    assert lines[0] >= rows[0] and lines[2] == 0
    ret = _q("t_demo", "return_lines", "SELECT count(*), min(reason), count(*) FILTER (WHERE line_id IS NULL) FROM {T}")[0]
    assert ret[0] > 0 and ret[1] == "size-too-small" and ret[2] == 0
    disc = _q("t_demo", "order_discounts", "SELECT min(code), min(discount_type), min(value), sum(allocated_amount) FROM {T}")[0]
    hdr = _q("t_demo", "orders", "SELECT sum(discounts) FROM {T}")[0][0]
    assert disc[:3] == ("SAVE10", "code", 10) and disc[3] == hdr
    ship = _q("t_demo", "shipping_lines", "SELECT count(*), count(DISTINCT order_id) FROM {T}")[0]
    assert ship[0] == ship[1] > 2000
    # customer id only; never a name, email, phone or address
    cols = [c[0] for c in duckdb.sql(f"DESCRIBE SELECT * FROM read_parquet('{sql_path(canonical_path('t_demo', 'orders'))}')").fetchall()]
    assert "customer_id" in cols and not any(x in c for c in cols for x in ("email", "phone", "address", "first_name"))
    assert _q("t_demo", "orders", "SELECT count(*) FILTER (WHERE customer_id IS NULL) FROM {T}")[0][0] == 0


def test_refused_customer_ids_degrade_instead_of_failing(data_dir, transport):
    transport.deny_customer = True
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    assert out["recordsPulled"] > 2000 and "customer_id" in out["notes"]
    assert _q("t_demo", "orders", "SELECT count(*) FILTER (WHERE customer_id IS NOT NULL) FROM {T}")[0][0] == 0
    assert "protected customer data" in manifest.read("t_demo")["streams"]["shopify/orders"]["notes"]["customer_id"]
    inc = sync.run_pull("t_demo", "shopify", "orders", CREDS, out["newCursor"], now=NOW)   # paged path too
    assert "customer_id" in inc["notes"]
    cust = sync.run_pull("t_demo", "shopify", "customers", CREDS, None, now=NOW)
    assert cust["recordsPulled"] == 0 and "customers" in cust["notes"]


def test_a_payload_version_bump_rebackfills(data_dir, transport):
    first = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    manifest.update("t_demo", lambda m: m["streams"]["shopify/orders"].update(version=1))   # raw from the old query
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, first["newCursor"], now=NOW)
    assert out["since"] is None and out["recordsPulled"] == first["recordsPulled"]


# -- catalog, stock, locations, shipping, customers ------------------------------------------
def test_products_and_variants_full_refresh(data_dir, transport, monkeypatch):
    sync.run_pull("t_demo", "shopify", "products", CREDS, None, now=NOW)
    v = _q("t_demo", "variants", "SELECT count(*), count(*) FILTER (WHERE unit_cost IS NULL), count(*) FILTER (WHERE unit_cost = 0), "
                                 "count(*) FILTER (WHERE inventory_policy = 'continue'), count(DISTINCT inventory_item_id) FROM {T}")[0]
    assert v == (14, 5, 0, 2, 14)                   # no cost entered stays NULL, never 0 (margin would read 100%)
    assert _q("t_demo", "products", "SELECT count(*), count(*) FILTER (WHERE status = 'archived') FROM {T}")[0] == (8, 1)
    # images: the featured media's preview URL, NULL (never '') when the product has none
    imgs = dict(_q("t_demo", "products", "SELECT product_title, image_url FROM {T}"))
    assert imgs["Silk Saree"].endswith("/silk-saree.jpg") and imgs["Linen Shirt"] is None
    assert sum(u is None for u in imgs.values()) == 2
    # a variant's OWN image only: NULL when it has none, even if its product has one
    vimgs = {(p, t): u for p, t, u in _q("t_demo", "variants", "SELECT product_title, variant_title, image_url FROM {T}")}
    assert vimgs[("Cotton Kurta", "M")].endswith("/cotton-kurta-m.jpg")
    assert vimgs[("Linen Shirt", "M")].endswith("/linen-shirt-m.jpg") and vimgs[("Linen Shirt", "L")] is None
    assert vimgs[("Silk Saree", "Free")] is None
    assert sum(u is not None for u in vimgs.values()) == 4
    # full refresh: a product deleted in Shopify disappears from the next run
    keep = fixture.fixture_products()[1:]
    monkeypatch.setattr(fixture, "fixture_products", lambda: keep)
    sync.run_pull("t_demo", "shopify", "products", CREDS, None, now=NOW + timedelta(days=1))
    assert _q("t_demo", "products", "SELECT count(*) FROM {T}")[0][0] == 7


def test_products_raw_without_image_fields_normalise_to_null(data_dir, transport, monkeypatch):
    """Raw landed by the query before images (no featuredMedia / image keys at all)."""
    real = fixture.fixture_products

    def bare():
        out = []
        for p in real():
            p = {k: v for k, v in p.items() if k != "featuredMedia"}
            p["variants"] = {"nodes": [{k: v for k, v in x.items() if k != "image"} for x in p["variants"]["nodes"]]}
            out.append(p)
        return tuple(out)
    monkeypatch.setattr(fixture, "fixture_products", bare)
    sync.run_pull("t_demo", "shopify", "products", CREDS, None, now=NOW)
    assert _q("t_demo", "products", "SELECT count(*), count(image_url) FROM {T}")[0] == (8, 0)
    assert _q("t_demo", "variants", "SELECT count(*), count(image_url) FROM {T}")[0] == (14, 0)


def test_inventory_snapshots_accumulate_by_day(data_dir, transport):
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW)
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(hours=1))   # same day: replaces
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(days=1))
    days = _q("t_demo", "inventory_level_snapshot", "SELECT snapshot_date::VARCHAR, count(*) FROM {T} GROUP BY 1 ORDER BY 1")
    assert days == [("2026-09-21", 23), ("2026-09-22", 23)]
    neg = _q("t_demo", "inventory_level_snapshot", "SELECT min(available), count(*) FILTER (WHERE on_hand = 0) FROM {T}")[0]
    assert neg[0] < 0 and neg[1] >= 2
    t = manifest.read("t_demo")["tables"]["inventory_level_snapshot"]
    assert t["coverageStart"] == "2026-09-21" and t["mode"] == "snapshot"


def test_snapshot_syncs_append_new_days_and_match_a_full_rebuild(data_dir, transport):
    """Each sync re-parses only from the newest built day on, and keeps the older days as
    built: deleting an old day's raw does not lose that day. A full rebuild reads raw only."""
    snap = "inventory_level_snapshot"
    for days in range(3):
        sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(days=days))
    before = _rows("t_demo", snap)
    raw = sync.raw_stream_dir("t_demo", "shopify", "inventory_levels")
    for f in sorted(raw.glob("dt=*"))[0].glob("*.parquet"):  # the first day's raw is gone...
        f.unlink()
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(days=3))
    after = _rows("t_demo", snap)
    days = [d for d, in _q("t_demo", snap, "SELECT DISTINCT snapshot_date::VARCHAR FROM {T} ORDER BY 1")]
    assert days == ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"]   # ...but its day is kept
    assert set(before) <= set(after)

    tz = sync.CONNECTORS["shopify"].test(CREDS).timezone or "UTC"
    sync.rebuild_canonical("t_demo", "shopify", "inventory_levels", tz, full=True)
    assert _rows("t_demo", snap) == [r for r in after if r[1] != "2026-09-21"]   # source, snapshot_date, ...


def test_a_changed_snapshot_query_rebuilds_every_day(data_dir, transport, monkeypatch):
    """A table built by a different query (new SQL, or another timezone) is rebuilt from all
    raw, never appended to: old days must not keep the old logic."""
    for days in range(2):
        sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(days=days))
    old_total = _q("t_demo", "inventory_level_snapshot", "SELECT sum(available) FROM {T}")[0][0]
    real = shopify_connector.ShopifyConnector.normalise

    def doubled(self, stream, **kw):
        out = real(self, stream, **kw)
        if stream == "inventory_levels":
            out = {k: v.replace("AS available", "* 2 AS available", 1) for k, v in out.items()}
        return out

    monkeypatch.setattr(shopify_connector.ShopifyConnector, "normalise", doubled)
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW + timedelta(days=2))
    old_days = _q("t_demo", "inventory_level_snapshot",
                  "SELECT sum(available) FROM {T} WHERE snapshot_date < DATE '2026-09-23'")[0][0]
    assert old_days == 2 * old_total                         # the two old days were rebuilt too


def test_locations_shipping_rules_and_customers(data_dir, transport):
    for s in ("locations", "shipping_config", "customers"):
        sync.run_pull("t_demo", "shopify", s, CREDS, None, now=NOW)
    assert _q("t_demo", "locations", "SELECT count(*), count(*) FILTER (WHERE fulfills_online_orders) FROM {T}")[0] == (2, 1)
    rules = _q("t_demo", "shipping_rules", "SELECT rule_kind, name, rate, min_subtotal, max_subtotal FROM {T} ORDER BY rule_kind, name")
    assert ("delivery_method", "Free shipping", 0, 999, None) in rules
    assert ("delivery_method", "Standard", 79, None, 998.99) in [tuple(float(x) if hasattr(x, "as_tuple") else x for x in r) for r in rules]
    assert any(r[0] == "free_shipping_automatic" and r[3] == 1499 for r in rules)
    c = _q("t_demo", "customers", "SELECT count(*), max(number_of_orders), min(created_date)::VARCHAR FROM {T}")[0]
    assert c[0] > 1000 and c[1] >= 2


def test_a_stream_without_its_scope_is_skipped_and_said_so(data_dir, transport, monkeypatch):
    monkeypatch.setattr(fixture, "_SCOPES", [s for s in fixture._SCOPES if s != "read_inventory"])
    out = sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW)
    assert out["recordsPulled"] == 0 and "read_inventory" in out["skipped"]
    assert manifest.read("t_demo")["streams"]["shopify/inventory_levels"]["status"] == "skipped"


# -- tenancy ---------------------------------------------------------------------------------
def test_every_new_table_is_tenant_scoped(data_dir, transport):
    for s in ALL_STREAMS:
        sync.run_pull("t_a", "shopify", s, CREDS, None, now=NOW)
    tables = [t for s in STREAMS for t in s.canonical]
    for table in tables:
        assert canonical_path("t_a", table).exists(), table
        assert not canonical_path("t_b", table).exists(), table
        assert _q("t_a", table, "SELECT DISTINCT tenant_id FROM {T}") in ([("t_a",)], []), table
    assert all(str(p).count("tenant=t_a") == 1 for p in data_dir.rglob("*.parquet"))


# -- capability gating -------------------------------------------------------------------------
def test_metrics_needing_a_missing_source_or_stream_are_not_computable(data_dir, transport, monkeypatch):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    fn = lambda *a, **k: {"value": 0.0}   # noqa: E731  must never be reached
    monkeypatch.setitem(metric_registry.REGISTRY, "sessions", {
        "fn": fn, "unit": "count", "formula": "web pixel sessions", "needs": [{"source": "shopify", "stream": "web_pixel_events"}]})
    monkeypatch.setitem(metric_registry.REGISTRY, "roas", {
        "fn": fn, "unit": "ratio", "formula": "ad return", "needs": [{"source": "shopify", "stream": "orders"}, {"source": "meta", "stream": "ads_insights"}]})
    s = metric_registry.run("sessions", "t_demo")
    assert s["status"] == "not_computable" and s["missing"] == {"source": "shopify", "stream": "web_pixel_events"} and "value" not in s
    r = metric_registry.run("roas", "t_demo")
    assert r["status"] == "not_computable" and r["missing"]["source"] == "meta" and r["unblocker"].startswith("Connect Meta Ads")
    monkeypatch.setattr(fixture, "_SCOPES", [x for x in fixture._SCOPES if x != "read_inventory"])
    sync.run_pull("t_demo", "shopify", "inventory_levels", CREDS, None, now=NOW)
    monkeypatch.setitem(metric_registry.REGISTRY, "stock", {
        "fn": fn, "unit": "count", "formula": "units", "needs": [{"source": "shopify", "stream": "inventory_levels"}]})
    st = metric_registry.run("stock", "t_demo")
    assert st["status"] == "not_computable" and "read_inventory" in st["unblocker"]


# -- bulk plumbing ---------------------------------------------------------------------------
class _Seq:
    def __init__(self, statuses):
        self.statuses = list(statuses)
        self.slept = []

    def execute(self, creds, query, variables):
        if "bulkOperationRunQuery" in query:
            return {"data": {"bulkOperationRunQuery": {"bulkOperation": {"id": "gid://shopify/BulkOperation/9"}, "userErrors": []}}}
        return {"data": {"bulkOperation": self.statuses.pop(0)}}

    def download(self, url):
        yield '{"id":"gid://shopify/Order/1"}'
        yield '{"id":"gid://shopify/LineItem/2","__parentId":"gid://shopify/Order/1"}'

    def sleep(self, s):
        self.slept.append(s)


def test_bulk_polls_until_done_then_nests_children():
    t = _Seq([{"status": "CREATED"}, {"status": "RUNNING"}, {"status": "COMPLETED", "url": "https://x/y"}])
    out = list(bulk.nest(bulk.run(t, CREDS, "{ orders { edges { node { id } } } }"), {"gid://shopify/LineItem/": "lineItems"}))
    assert out == [{"id": "gid://shopify/Order/1", "lineItems": {"nodes": [{"id": "gid://shopify/LineItem/2"}]}}]
    assert t.slept == [1.0, 2.0]


def test_bulk_failure_and_orphans_are_errors_not_silence():
    with pytest.raises(ConnectorError, match="failed"):
        list(bulk.run(_Seq([{"status": "FAILED", "errorCode": "INTERNAL_SERVER_ERROR"}]), CREDS, "{ x }"))
    assert list(bulk.run(_Seq([{"status": "COMPLETED", "url": None}]), CREDS, "{ x }")) == []
    with pytest.raises(ConnectorError, match="parent"):
        list(bulk.nest(iter([{"id": "gid://shopify/LineItem/2", "__parentId": "gid://shopify/Order/404"}]), {"gid://shopify/LineItem/": "lineItems"}))


def test_orders_landed_by_the_old_query_are_rebackfilled(data_dir, transport):
    """Prod tenants synced before 1-Oct-2026 have header-only raw and a manifest without
    `streams`. Their next sync (cursor kept by the API) must re-read full history, so
    every order gets its lines; the old raw stays (append-only) and simply loses."""
    old = [{k: v for k, v in o.items() if k not in ("lineItems", "shippingLines", "refunds", "returns", "customer")}
           for o in fixture.fixture_orders()]
    sync.land("t_old", "shopify", "orders", "20260921T000000-aaaaaa", "2026-09-21T00:00:00Z",
              [(o["id"], o["updatedAt"], o) for o in old])
    manifest.update("t_old", lambda m: m.setdefault("tables", {}).update(
        orders={"maxDate": "2026-09-20", "coverageStart": "2026-06-23", "source": "shopify", "stream": "orders"}))
    out = sync.run_pull("t_old", "shopify", "orders", CREDS, "2026-09-20T18:00:00Z", now=NOW)
    assert out["since"] is None
    assert _q("t_old", "orders", "SELECT count(*), count(*) FILTER (WHERE NOT has_line_detail OR net_sales IS NULL) FROM {T}")[0] == (len(old), 0)
    assert manifest.read("t_old")["tables"]["orders"]["coverageStart"] == "2026-05-25"
    assert metric_registry.run("net_sales", "t_old", date_range={"lastNDays": 30})["status"] == "ok"
