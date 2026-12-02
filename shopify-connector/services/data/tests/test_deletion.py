"""Privacy deletion (Shopify shop/redact, uninstall, customers/redact) on fixture tenants.

The rule under test: deleting or redacting tenant A never changes one byte of any other
tenant, including a tenant whose id starts with A's (t_a vs t_ab)."""
import hashlib
from datetime import datetime, timezone

import duckdb
import pytest
from fastapi.testclient import TestClient

import deletion
import main
import manifest
import sync
import tenancy
from connectors.base import Creds
from connectors.shopify.connector import ShopifyConnector
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport
from tenancy import canonical_path, raw_stream_dir, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)


@pytest.fixture()
def stores(data_dir, monkeypatch):
    """Three fixture tenants with orders and customers, and a Munim brand folder each."""
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=FixtureTransport()))
    monkeypatch.delenv("MUNIM_BRANDS_ROOT", raising=False)
    for t in ("t_a", "t_ab", "t_b"):
        for stream in ("orders", "customers"):
            sync.run_pull(t, "shopify", stream, CREDS, None, now=NOW)
        brand = data_dir / "munim" / "brands" / t
        (brand / "v3").mkdir(parents=True)
        # The exporter's table holds customer ids, as the real dim_customer does.
        duckdb.sql(f"COPY (SELECT customer_id FROM read_parquet('{sql_path(canonical_path(t, 'customers'))}')) "
                   f"TO '{sql_path(brand / 'v3' / 'dim_customer.parquet')}' (FORMAT parquet)")
        # Owner-entered files the exporter never rebuilds.
        (brand / "uploads").mkdir()
        (brand / "uploads" / "deck.pdf").write_bytes(b"%PDF owner " + t.encode())
        for name in ("owner_profile.json", "business_targets.json", "semantic_overlay.json"):
            (brand / name).write_text('{"owner": "%s"}' % t, encoding="utf-8")
        (brand / "business_context.md").write_text(f"# {t}\nReviewed by a person.\n", encoding="utf-8")
    (data_dir / "munim" / "brands" / ".t_a.tmp-ab12").mkdir()
    (data_dir / "munim" / "brands" / ".t_ab.tmp-cd34").mkdir()
    return data_dir


def _snapshot(root, tenant):
    """Every file belonging to `tenant` (by exact path segment) → its SHA-256."""
    out = {}
    for f in root.rglob("*"):
        if not f.is_file():
            continue
        rel = f.relative_to(root).as_posix()
        parts = rel.split("/")
        if f"tenant={tenant}" in parts or f"tenant={tenant}.json" in parts or tenant in parts or f".{tenant}.tmp-cd34" in parts:
            out[rel] = hashlib.sha256(f.read_bytes()).hexdigest()
    return out


def _q(tenant, table, sql):
    return duckdb.sql(sql.replace("{T}", f"read_parquet('{sql_path(canonical_path(tenant, table))}')")).fetchall()


def test_delete_tenant_removes_everything_it_holds_and_says_what(stores):
    before_ab, before_b = _snapshot(stores, "t_ab"), _snapshot(stores, "t_b")
    assert before_ab and before_b
    out = deletion.delete_tenant("t_a")
    paths = {d["path"] for d in out["deleted"]}
    assert {"raw/tenant=t_a", "canonical/tenant=t_a", "manifest/tenant=t_a.json",
            "munim/brands/t_a", "munim/brands/.t_a.tmp-ab12"} == paths
    assert all(d["files"] >= 0 and d["bytes"] >= 0 for d in out["deleted"])
    assert not any("t_a" in p.relative_to(stores).as_posix().replace("t_ab", "") for p in stores.rglob("*"))
    # Isolation: the neighbour whose id starts with t_a, and an unrelated tenant, are byte-identical.
    assert _snapshot(stores, "t_ab") == before_ab
    assert _snapshot(stores, "t_b") == before_b
    assert (stores / "munim" / "brands" / ".t_ab.tmp-cd34").is_dir()
    # A second delete (a repeated job) finds nothing and is not an error.
    assert deletion.delete_tenant("t_a")["deleted"] == []


def test_redact_customer_removes_it_from_raw_and_canonical_only_for_that_tenant(stores):
    cid = _q("t_a", "customers", "SELECT customer_id FROM {T} ORDER BY number_of_orders DESC, customer_id LIMIT 1")[0][0]
    n_orders = _q("t_a", "orders", f"SELECT count(*) FROM {{T}} WHERE customer_id = '{cid}'")[0][0]
    total_orders = _q("t_a", "orders", "SELECT count(*) FROM {T}")[0][0]
    total_customers = _q("t_a", "customers", "SELECT count(*) FROM {T}")[0][0]
    assert n_orders >= 2
    before_ab, before_b = _snapshot(stores, "t_ab"), _snapshot(stores, "t_b")

    out = deletion.redact_customers("t_a", [f"gid://shopify/Customer/{cid}"])
    assert out["customerRows"] >= 1 and out["orderRows"] >= n_orders
    assert {"orders", "customers"} <= set(out["canonicalRebuilt"])
    assert out["munimV3Removed"] == ["munim/brands/t_a/v3"]

    # The brand folder keeps everything the owner entered; only the exported tables went.
    brand = stores / "munim" / "brands" / "t_a"
    for name in ("owner_profile.json", "business_targets.json", "semantic_overlay.json", "business_context.md", "uploads/deck.pdf"):
        assert (brand / name).is_file(), name
    assert (brand / "owner_profile.json").read_text(encoding="utf-8") == '{"owner": "t_a"}'
    assert (brand / "business_context.md").read_text(encoding="utf-8") == "# t_a\nReviewed by a person.\n"
    exported = list(brand.rglob("*.parquet"))
    assert not exported or duckdb.sql(
        f"SELECT count(*) FROM read_parquet({[sql_path(p) for p in exported]}) WHERE customer_id = '{cid}'").fetchone()[0] == 0

    assert _q("t_a", "customers", f"SELECT count(*) FROM {{T}} WHERE customer_id = '{cid}'")[0][0] == 0
    assert _q("t_a", "customers", "SELECT count(*) FROM {T}")[0][0] == total_customers - 1
    assert _q("t_a", "orders", f"SELECT count(*) FROM {{T}} WHERE customer_id = '{cid}'")[0][0] == 0
    assert _q("t_a", "orders", "SELECT count(*) FROM {T}")[0][0] == total_orders   # the sale stays; only the link goes
    for stream in ("orders", "customers"):
        raw = f"read_parquet('{sql_path(raw_stream_dir('t_a', 'shopify', stream))}/dt=*/run=*.parquet', hive_partitioning = false)"
        left = duckdb.sql(f"SELECT count(*) FROM {raw} WHERE payload LIKE '%Customer/{cid}\"%' "
                          f"OR source_id LIKE '%Customer/{cid}' OR payload LIKE '%\"legacyResourceId\":\"{cid}\"%'").fetchone()[0]
        assert left == 0, stream
    assert manifest.read("t_a")["tables"]["customers"]["rows"] == total_customers - 1
    # Same customer id at the other tenants: untouched.
    assert _snapshot(stores, "t_ab") == before_ab
    assert _snapshot(stores, "t_b") == before_b
    assert _q("t_b", "customers", f"SELECT count(*) FROM {{T}} WHERE customer_id = '{cid}'")[0][0] == 1


def test_a_running_sync_makes_deletion_wait(stores):
    lock = sync._tenant_locks["t_a/shopify/orders"]
    lock.acquire()
    try:
        with pytest.raises(deletion.Busy):
            deletion.delete_tenant("t_a")
    finally:
        lock.release()
    assert (stores / "raw" / "tenant=t_a").is_dir()


def test_bad_ids_are_refused(stores):
    with pytest.raises(tenancy.TenantError):
        deletion.delete_tenant("../t_b")
    with pytest.raises(tenancy.TenantError):
        deletion.redact_customers("t_a", ["1 OR 1=1"])


def test_endpoints_need_the_internal_token(stores, monkeypatch):
    monkeypatch.setattr(main, "INTERNAL_TOKEN", "s3cret")
    c = TestClient(main.app)
    assert c.post("/tenants/delete", json={"tenantId": "t_a"}).status_code == 403
    assert (stores / "raw" / "tenant=t_a").is_dir()
    r = c.post("/tenants/delete", json={"tenantId": "t_a"}, headers={"x-internal-token": "s3cret"})
    assert r.status_code == 200 and r.json()["deleted"]
    r = c.post("/tenants/redact-customers", json={"tenantId": "t_b", "customerIds": ["1"]}, headers={"x-internal-token": "s3cret"})
    assert r.status_code == 200 and r.json()["customerRows"] == 0
    assert c.post("/tenants/delete", json={"tenantId": "../x"}, headers={"x-internal-token": "s3cret"}).status_code == 400
