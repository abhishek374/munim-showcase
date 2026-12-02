"""Shopify connector end to end on the fixture store: pull → raw → canonical → metric."""
import json
import os
from datetime import datetime, timezone
from pathlib import Path

import duckdb
import pytest

import metric_registry
import sync
from connectors.base import ConnectorAuthError, Creds
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, fixture_orders
from tenancy import TenantError, canonical_path, raw_stream_dir, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)   # fixed: goldens never read the wall clock
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
GOLDENS = Path(__file__).parent / "goldens"


def _canonical_rows(tenant):
    return duckdb.sql(f"SELECT COLUMNS(*)::VARCHAR FROM read_parquet('{sql_path(canonical_path(tenant, 'orders'))}') ORDER BY order_id").fetchall()


def test_pull_lands_raw_partitions_and_canonical(data_dir):
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    assert out["recordsPulled"] > 2000
    assert out["since"] is None                          # read_all_orders: the first pull is full history
    assert out["newCursor"] and out["newCursor"] <= "2026-09-21"
    parts = sorted(p.parent.name for p in raw_stream_dir("t_demo", "shopify", "orders").glob("dt=*/run=*.parquet"))
    assert parts[0] == "dt=2026-05-25" and parts[-1] == "dt=2026-09-20"
    t = out["tables"]["orders"]
    assert t["maxDate"] == "2026-09-20"
    # raw keeps the untouched payload; the token never lands anywhere on disk
    for f in data_dir.rglob("*.*"):
        assert FIXTURE_TOKEN.encode() not in f.read_bytes()


def test_repull_is_idempotent(data_dir):
    first = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    before = _canonical_rows("t_demo")
    sync.run_pull("t_demo", "shopify", "orders", CREDS, first["newCursor"], now=NOW)
    assert _canonical_rows("t_demo") == before          # same window twice → same canonical rows
    ids = [r[2] for r in before]
    assert len(ids) == len(set(ids))                     # one row per order despite two raw versions


def test_bad_token_is_needs_reauth(data_dir):
    with pytest.raises(ConnectorAuthError):
        sync.run_pull("t_demo", "shopify", "orders", Creds(FIXTURE_SHOP, "wrong"), None, now=NOW)


def test_tenant_isolation(data_dir):
    sync.run_pull("t_a", "shopify", "orders", CREDS, None, now=NOW)
    sync.run_pull("t_a", "shopify", "sessions", CREDS, None, now=NOW)
    for metric in metric_registry.REGISTRY:
        a = metric_registry.run(metric, "t_a", date_range={"lastNDays": 7})
        b = metric_registry.run(metric, "t_b", date_range={"lastNDays": 7})
        assert a["status"] == "ok" and a["value"] > 0, metric
        assert b["status"] == "not_computable", metric       # t_b has no data: never t_a's
        assert b["missing"] == metric_registry.REGISTRY[metric]["needs"][0]
    with pytest.raises(TenantError):
        metric_registry.run("net_sales", "../t_a", date_range={"lastNDays": 7})


def test_unsupported_dimension_is_refused(data_dir):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    out = metric_registry.run("net_sales", "t_demo", date_range={"lastNDays": 7}, dimensions=["utm_campaign"])
    assert out["status"] == "unsupported"


# The definitions changed on the founder's decision of 1-Oct-2026 (net sales now excludes
# tax and is before refunds; refunds and turnover are separate). A deliberate change
# re-captures with GOLDEN_CAPTURE=1 and says so in the commit.
@pytest.mark.parametrize("metric", ["net_sales", "turnover", "refunds"])
def test_sales_goldens(data_dir, metric):
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    out = metric_registry.run(metric, "t_demo", date_range={"lastNDays": 30}, dimensions=["day"])
    got = {"value": out["value"], "window": out["window"], "rows": out["rows"]}
    assert round(sum(r["value"] for r in out["rows"]), 2) == out["value"]
    golden = GOLDENS / f"{metric}.json"
    if os.environ.get("GOLDEN_CAPTURE") == "1":
        golden.parent.mkdir(exist_ok=True)
        golden.write_text(json.dumps(got, indent=1) + "\n")
    assert got == json.loads(golden.read_text()), f"{metric} moved: a deliberate change re-captures with GOLDEN_CAPTURE=1"


def test_net_sales_matches_an_independent_recompute(data_dir):
    """From the fixture payloads, not the SQL: every fixture line is GST-taxed and none is a
    gift card, so per order net sales = subtotal (after discounts, incl. tax) - total tax."""
    sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    out = metric_registry.run("net_sales", "t_demo", date_range={"lastNDays": 30}, dimensions=["day"])
    start, end = out["window"]["start"], out["window"]["end"]
    ist = timezone(__import__("datetime").timedelta(hours=5, minutes=30))
    total = 0.0
    for o in fixture_orders():
        day = datetime.fromisoformat(o["createdAt"].replace("Z", "+00:00")).astimezone(ist).date().isoformat()
        if o["test"] or o["cancelledAt"] or not (start <= day <= end):
            continue
        total += float(o["subtotalPriceSet"]["shopMoney"]["amount"]) - float(o["totalTaxSet"]["shopMoney"]["amount"])
    assert round(total, 2) == out["value"]


def test_without_read_all_orders_coverage_is_60_days_not_90(data_dir, monkeypatch):
    from connectors.shopify import fixture
    monkeypatch.setattr(fixture, "_SCOPES", [s for s in fixture._SCOPES if s != "read_all_orders"])
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=NOW)
    assert out["since"].startswith("2026-07-23")               # NOW - 60 days, not full history
    m = metric_registry.run("net_sales", "t_demo", date_range={"lastNDays": 90}, dimensions=["day"])
    assert m["window"]["clampedToCoverage"] is True
    assert m["rows"][0]["day"] == m["window"]["coverageStart"] == "2026-07-24"   # no zero-filled days 61-90
