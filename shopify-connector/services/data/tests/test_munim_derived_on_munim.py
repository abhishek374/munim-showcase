"""Derived on Munim: without a Munim checkout here (d2c's prod image) the export writes the base
tables only, names what changed in the delivery, and writes capabilities.json for Munim to
finish once its own build_derived.py has run (export.py "Derived on Munim").

    cd services/data && python -m pytest tests/test_munim_derived_on_munim.py -q

The equality of the capabilities with a local build needs a Munim checkout (MUNIM_REPO /
MUNIM_PYTHON) and skips without one; the changed-list test runs on PilotStore's data when present
(MUNIM_REFRESH_DATA_DIR).
"""
from __future__ import annotations

import json
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb
import httpx
import pytest

import sync
import tenancy
from connectors.base import Creds
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN
from models.munim import capabilities, deliver, export, refresh, runlog
from tenancy import sql_path
from test_munim_refresh import GG, HAS_GG, IST, NOW as GG_NOW, TENANT as GG_TENANT, FakeBucket, _scenario

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)
STREAMS = ["orders", "products", "locations", "inventory_levels", "customers", "sessions"]
needs_gg = pytest.mark.skipif(not HAS_GG, reason=f"no PilotStore data at {GG} (set MUNIM_REFRESH_DATA_DIR)")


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
        creds = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
        for s in STREAMS:
            sync.run_pull("t_demo", "shopify", s, creds, None, now=NOW)
        yield root
    finally:
        tenancy.DATA_DIR = old


@pytest.fixture()
def no_munim(monkeypatch, tmp_path):
    """No Munim checkout on this machine, as in d2c's prod image."""
    monkeypatch.setenv("MUNIM_REPO", str(tmp_path / "no-munim"))
    monkeypatch.delenv("MUNIM_PYTHON", raising=False)


@pytest.fixture()
def deferred(synced, no_munim, monkeypatch, tmp_path):
    monkeypatch.setattr(tenancy, "DATA_DIR", synced)
    out = export.export_brand("t_demo", tmp_path / "brands", now=NOW)   # run_derived "auto"
    return out


def _caps(brand_dir: Path) -> dict:
    return json.loads((brand_dir / "capabilities.json").read_text(encoding="utf-8"))


def _rows(v3: Path, tables) -> dict[str, int]:
    out = {}
    con = duckdb.connect()
    for t in tables:
        f, d = v3 / f"{t}.parquet", v3 / t
        if f.exists():
            out[t] = con.execute(f"SELECT count(*) FROM read_parquet('{sql_path(f)}')").fetchone()[0]
        elif d.is_dir() and any(d.glob("*.parquet")):
            out[t] = con.execute(f"SELECT count(*) FROM read_parquet('{sql_path(d)}/*.parquet')").fetchone()[0]
    return out


# -- the export -------------------------------------------------------------------------------
def test_without_munim_the_export_writes_base_tables_only(deferred, no_munim):
    assert export.resolve_derived("auto") == export.DEFERRED
    with pytest.raises(export.MunimNotFound):
        export.munim_data_service()
    brand = Path(deferred["path"])
    written = export.present_tables(brand / "v3")
    assert written and not written & set(capabilities.MUNIM_DERIVED), written & set(capabilities.MUNIM_DERIVED)
    assert not (brand / "v3" / "manifest.json").exists()          # Munim's build_derived.py writes it
    assert {"fact_order_line", "sales_sku_day", "dim_sku", "dim_customer", "sales_line"} <= written
    assert export.read_state(brand / "v3")["derived"] == export.DEFERRED
    assert deliver.derived_mode(brand) == "munim"
    run = runlog.read(brand)[0]
    assert run["status"] == "ok" and run["derived"]["status"] == "deferred"
    assert run["derived"]["note"] == "derived: deferred to Munim" and run["derived"]["ran"] is False
    assert deferred["buildDerived"] is None


def test_switching_to_local_is_a_full_rebuild(deferred, synced, monkeypatch):
    monkeypatch.setattr(tenancy, "DATA_DIR", synced)
    again = export.export_brand("t_demo", Path(deferred["path"]).parent, run_derived=False, now=NOW)
    assert again["mode"] == "full" and again["fullReason"] == "derived step changed"


def test_deferred_capabilities_are_pending_for_munim(deferred):
    caps = _caps(Path(deferred["path"]))
    d = caps["derived"]
    assert d["by"] == "munim" and d["status"] == "pending" and d["tables"] == list(capabilities.MUNIM_DERIVED)
    assert caps["flags"]["has_forecast"] is True                   # until Munim's build says otherwise
    # every metric a derived table (or the forecast) can change is listed with its parts
    assert "v4_trading_day.net_sales" in d["metrics"] and "v4_trading_day.forecast_net_sales" in d["metrics"]
    assert "fact_order_line.net_sales" not in d["metrics"]         # base tables only
    parts = d["metrics"]["v4_trading_day.forecast_net_sales"]
    assert parts["sources"] == ["agg_trading_day"] and parts["forecast_gap"] == "Needs 14 days of orders"
    # the pending statuses are what Munim's step gives when every derived table has rows
    full_rows = {t: 1 for t in capabilities.MUNIM_DERIVED}
    assert capabilities.apply_derived(caps, full_rows)["metrics"] == caps["metrics"]
    # and Munim downgrades what its build left empty
    no_fcst = {t: (0 if t.startswith("forecast_") else 1) for t in capabilities.MUNIM_DERIVED}
    after = capabilities.apply_derived(caps, no_fcst)
    assert after["flags"]["has_forecast"] is False and after["derived"]["status"] == "built"
    assert after["metrics"]["v4_trading_day.forecast_net_sales"] == {"status": "no", "unblocker": "Needs 14 days of orders", "reason": "history_short", "reasons": ["history_short"]}
    assert after["metrics"]["v4_trading_day.net_sales"] == caps["metrics"]["v4_trading_day.net_sales"]
    assert capabilities.apply_derived(after, {}) == after          # applied once only


@needs_munim
def test_capabilities_after_munims_step_equal_a_local_build(synced, monkeypatch, tmp_path):
    """The deferred capabilities.json, finished with the row counts of the derived tables
    Munim's build_derived.py writes, equals the one written when the build runs here: with
    every derived table, and with the forecast tables empty (a store too young to forecast)."""
    monkeypatch.setattr(tenancy, "DATA_DIR", synced)
    local = export.export_brand("t_demo", tmp_path / "local", run_derived=True, now=NOW)
    deferred = export.export_brand("t_demo", tmp_path / "def", run_derived=export.DEFERRED, now=NOW)
    caps_local, caps_def = _caps(Path(local["path"])), _caps(Path(deferred["path"]))
    v3 = Path(local["path"]) / "v3"
    rows = _rows(v3, capabilities.MUNIM_DERIVED)
    assert rows.get("agg_trading_day") and rows.get("forecast_store_day")
    done = capabilities.apply_derived(caps_def, rows)
    for key in ("flags", "metrics", "tables", "cost_coverage", "history_days", "data_window"):
        assert done[key] == caps_local[key], key

    # forecast tables written empty: the local build and Munim's step agree on that too
    empty_v3 = tmp_path / "empty" / "v3"
    shutil.copytree(v3, empty_v3)
    con = duckdb.connect()
    for t in capabilities.MUNIM_DERIVED:
        f = empty_v3 / f"{t}.parquet"
        if t.startswith("forecast_") and f.exists():
            con.execute(f"COPY (SELECT * FROM read_parquet('{sql_path(f)}') LIMIT 0) TO '{sql_path(f)}.tmp' (FORMAT parquet)")
            Path(f"{f}.tmp").replace(f)
    shutil.rmtree(empty_v3 / "forecast_vintage", ignore_errors=True)
    want = capabilities.build("t_demo", empty_v3, stock_reliable=False, tables=local["tables"],
                              generated_at=NOW)
    got = capabilities.apply_derived(caps_def, _rows(empty_v3, capabilities.MUNIM_DERIVED))
    assert got["flags"] == want["flags"] and got["metrics"] == want["metrics"]


def test_compose_is_metric_status():
    """metric_status is compose over assess: the split Munim's step reuses changes no status."""
    facts = {"written": {"agg_trading_day": 5}, "has_sessions": False, "has_customer_ids": True,
             "has_targets": False, "has_forecast": False, "history_days": 20, "snapshot_days": 0,
             "stocking_locations": 1, "cost_coverage": 0.97}
    for row in capabilities.load_subset():
        got = capabilities.metric_status(row, facts, stock_reliable=False)
        assert got["status"] in ("yes", "partial", "no")
    row = {"metric": "v4_trading_day.forecast_net_sales", "shopify": "yes", "data_needed": "", "note": ""}
    assert capabilities.metric_status(row, facts, False) == {"status": "no", "unblocker": "Needs 14 days of orders", "reason": "history_short", "reasons": ["history_short"]}
    assert capabilities.metric_status(row, facts | {"written": {}}, False) == {
        "status": "no", "unblocker": "The export has no agg_trading_day; Needs 14 days of orders",
        "reason": "data_missing", "reasons": ["data_missing", "history_short"]}


# -- the delivery -----------------------------------------------------------------------------
def test_changed_tables_between_pointers():
    a = {"v3/x.parquet": {"sha256": "1"}, "v3/sales_line/sales_line_2026-09.parquet": {"sha256": "2"},
         "capabilities.json": {"sha256": "3"}, "v3/gone.parquet": {"sha256": "4"}}
    b = {"v3/x.parquet": {"sha256": "1"}, "v3/sales_line/sales_line_2026-09.parquet": {"sha256": "9"},
         "capabilities.json": {"sha256": "8"}, "v3/new.parquet": {"sha256": "5"}}
    assert deliver.changed_tables(b, {"files": a}) == ["gone", "new", "sales_line"]
    assert deliver.changed_tables(b, None) is None


def test_s3_pointer_says_derived_on_munim_and_what_changed(deferred, tmp_path):
    brand = Path(deferred["path"])
    bucket = FakeBucket()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    deliver.to_s3("t_demo", brand, cfg, {}, store=bucket)
    first = json.loads(bucket.objects["dev/t_demo/current.json"])
    assert first["derived"] == "munim" and first["changed"] is None and first["previous_export_id"] is None
    assert not any(deliver._table(p) in capabilities.MUNIM_DERIVED for p in first["files"])
    # a later export that rewrote one table: only it is named
    f = brand / "v3" / "dim_vendor.parquet"
    duckdb.connect().execute(f"COPY (SELECT * FROM read_parquet('{sql_path(f)}') LIMIT 0) TO '{sql_path(f)}.tmp' (FORMAT parquet)")
    Path(f"{f}.tmp").replace(f)
    deliver.to_s3("t_demo", brand, cfg, {}, store=bucket)
    second = json.loads(bucket.objects["dev/t_demo/current.json"])
    assert second["changed"] == ["dim_vendor"] and second["previous_export_id"] == first["export_id"]


def test_a_folder_delivery_cannot_defer(deferred):
    env = {"MUNIM_DELIVERY": json.dumps({"*": {"kind": "folder", "path": "/m"}})}
    with pytest.raises(deliver.DeliveryError, match="MUNIM_REPO"):
        deliver.deliver("t_demo", Path(deferred["path"]), env=env)


@needs_gg
def test_pilot_incremental_names_the_changed_base_tables(tmp_path, monkeypatch):
    """A sync that brought a new day, exported without Munim: the delivery names exactly the
    tables the export rewrote, which is what Munim passes to build_derived.py --changed."""
    monkeypatch.setenv("MUNIM_REPO", str(tmp_path / "no-munim"))
    monkeypatch.delenv("MUNIM_PYTHON", raising=False)

    def use(d):
        monkeypatch.setattr(tenancy, "DATA_DIR", d)

    bucket = FakeBucket()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    early = tmp_path / "early"
    from munim_refresh_fixture import snapshot_before

    snapshot_before(GG, early, GG_TENANT, datetime(2026, 10, 1, 14, 0, tzinfo=IST))
    use(early)
    first = export.export_brand(GG_TENANT, tmp_path / "inc", now=GG_NOW - timedelta(days=1))
    assert first["mode"] == "full"
    deliver.to_s3(GG_TENANT, tmp_path / "inc" / GG_TENANT, cfg, {}, store=bucket)
    use(GG)
    inc = export.export_brand(GG_TENANT, tmp_path / "inc", now=GG_NOW)
    assert inc["mode"] == "incremental" and "sales_sku_day" in inc["changed"]
    deliver.to_s3(GG_TENANT, tmp_path / "inc" / GG_TENANT, cfg, {}, store=bucket)
    doc = json.loads(bucket.objects[f"dev/{GG_TENANT}/current.json"])
    assert doc["derived"] == "munim" and doc["changed"] == inc["changed"]
    assert not set(doc["changed"]) & set(capabilities.MUNIM_DERIVED)


# -- waiting for Munim's build ------------------------------------------------------------------
def test_reload_waits_for_munims_build_and_the_run_log_keeps_it():
    calls = []

    def handler(request: httpx.Request):
        calls.append((request.method, request.url.path))
        if request.method == "POST":
            return httpx.Response(202, json={"runId": "b1", "status": "running"})
        n = sum(1 for m, _ in calls if m == "GET")
        return httpx.Response(200, json={"runId": "b1", "status": "running" if n < 3 else "ok",
                                         "derived": {"ran": True, "seconds": 41.2}})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    deliver.BUILD_POLL_S, old = 0.0, deliver.BUILD_POLL_S
    try:
        out = deliver.reload({"reloadUrl": "https://munim.test/api/brand/refresh"},
                             {"MUNIM_BRAND_REFRESH_TOKEN": "tok"}, "t_demo", client=client)
    finally:
        deliver.BUILD_POLL_S = old
    assert out["runId"] == "b1" and out["build"]["status"] == "ok"
    assert calls[1:] == [("GET", "/api/brand/refresh/b1")] * 3
    rec = runlog.record(run_id="r1", status="ok")
    refresh._record_delivery(rec, {"kind": "s3", "reload": out})
    assert rec["status"] == "ok" and rec["munim_build"]["derived"]["seconds"] == 41.2
    failed = runlog.record(run_id="r2", status="ok")
    refresh._record_delivery(failed, {"kind": "s3", "reload": {"build": {"status": "failed", "error": "boom"}}})
    assert failed["status"] == "failed" and failed["stage"] == "munim-build" and "boom" in failed["error"]


def test_a_status_endpoint_that_keeps_failing_gives_unknown():
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(502)))
    got = deliver.wait_for_build("https://munim.test/api/brand/refresh", "tok", "b1", client=client,
                                 poll_s=0, sleep=lambda s: None)
    assert got["status"] == "unknown" and "502" in got["error"]
