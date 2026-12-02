"""Live (hourly): the light pull and today's part day beside the settled Munim export.

docs/architecture/munim-export.md "Live (hourly)". The light pull runs on the fixture store;
the live slice runs on PilotStore's real synced data when it is on this machine
($MUNIM_REFRESH_DATA_DIR, else ../gg-data beside the repo) and skips otherwise.

    cd services/data && python -m pytest tests/test_munim_live.py -q
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb
import pytest

import manifest
import metric_registry
import sync
import tenancy
from connectors.base import Creds
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN
from models.munim import export, live, refresh

TENANT = "t_pilot"
REPO = Path(__file__).resolve().parents[3]
GG = Path(os.environ.get("MUNIM_REFRESH_DATA_DIR") or REPO.parent / "gg-data")
HAS_GG = (GG / "manifest" / f"tenant={TENANT}.json").exists()
needs_gg = pytest.mark.skipif(not HAS_GG, reason=f"no PilotStore data at {GG} (set MUNIM_REFRESH_DATA_DIR)")
NOW = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
FIX_NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)


def _p(path: Path) -> str:
    return str(path).replace("\\", "/")


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


# -- the light pull (fixture store) -----------------------------------------------------------
def test_live_pull_reads_the_last_day_and_leaves_the_regular_bookkeeping(data_dir):
    first = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=FIX_NOW)
    before = manifest.read("t_demo")["streams"]["shopify/orders"]
    later = FIX_NOW + timedelta(hours=1)
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, first["newCursor"], now=later, live=True)
    assert out["live"] is True and out["newCursor"] == first["newCursor"]       # the cursor never moves
    assert out["since"] == (later - sync.LIVE_LOOKBACK).strftime("%Y-%m-%dT%H:%M:%SZ")
    s = manifest.read("t_demo")["streams"]["shopify/orders"]
    for k in ("lastPullAt", "lastRunId", "status", "lastWindow", "settlingDays"):
        assert s[k] == before[k], k                                           # the regular pull's, as they were
    assert s["lastLivePullAt"] == later.strftime("%Y-%m-%dT%H:%M:%SZ") and s["lastLiveRunId"] == out["runId"]
    # landed like any pull: the raw has the live run, canonical still one row per order
    raw = tenancy.raw_stream_dir("t_demo", "shopify", "orders")
    assert any(raw.glob(f"dt=*/run={out['runId']}*.parquet")) == (out["recordsPulled"] > 0)
    orders = tenancy.sql_path(tenancy.canonical_path("t_demo", "orders"))
    n, distinct = duckdb.sql(f"SELECT count(*), count(DISTINCT order_id) FROM '{orders}'").fetchone()
    assert n == distinct


def test_live_pull_waits_for_the_regular_backfill_and_refuses_other_streams(data_dir):
    out = sync.run_pull("t_demo", "shopify", "orders", CREDS, None, now=FIX_NOW, live=True)
    assert out["skipped"] == "not pulled in full yet" and out["recordsPulled"] == 0
    assert "shopify/orders" not in (manifest.read("t_demo").get("streams") or {})
    with pytest.raises(ValueError):
        sync.run_pull("t_demo", "shopify", "products", CREDS, "x", now=FIX_NOW, live=True)


def test_pull_route_passes_live_and_refuses_a_stream_without_one(data_dir):
    from fastapi.testclient import TestClient

    import main

    c = TestClient(main.app)
    body = {"tenantId": "t_demo", "accountRef": FIXTURE_SHOP, "secret": FIXTURE_TOKEN}
    first = c.post("/connectors/shopify/pull", json={**body, "stream": "orders"}).json()
    got = c.post("/connectors/shopify/pull", json={**body, "stream": "orders", "cursor": first["newCursor"],
                                                    "live": True}).json()
    assert got["live"] is True and got["newCursor"] == first["newCursor"]
    r = c.post("/connectors/shopify/pull", json={**body, "stream": "products", "cursor": "x", "live": True})
    assert r.status_code == 400


# -- the live slice (PilotStore) ----------------------------------------------------------------
@pytest.fixture()
def gg(tmp_path, monkeypatch):
    """A copy of PilotStore's canonical tables and manifest (the live step rewrites the
    manifest's pull times in these tests), exported once without Munim's derived step."""
    if not HAS_GG:
        pytest.skip(f"no PilotStore data at {GG}")
    data = tmp_path / "data"
    shutil.copytree(GG / "canonical" / f"tenant={TENANT}", data / "canonical" / f"tenant={TENANT}")
    (data / "manifest").mkdir(parents=True)
    shutil.copy2(GG / "manifest" / f"tenant={TENANT}.json", data / "manifest" / f"tenant={TENANT}.json")
    monkeypatch.setattr(tenancy, "DATA_DIR", data)
    root = tmp_path / "brands"
    export.export_brand(TENANT, root, run_derived=False, now=NOW)
    return root


def _pulled(at: str | None, *, live_at: str | None = None) -> None:
    def f(m):
        s = m["streams"]["shopify/orders"]
        if at:
            s["lastPullAt"] = at
        if live_at:
            s["lastLivePullAt"] = live_at
    manifest.update(TENANT, f)


def _settled_files(v3: Path) -> dict[str, str]:
    return {p.relative_to(v3).as_posix(): _sha(p) for p in sorted(v3.rglob("*"))
            if p.is_file() and not p.name.startswith(live.SALES) and not p.name.startswith(live.SESSIONS)}


@needs_gg
def test_live_slice_is_todays_part_day_to_the_last_whole_hour(gg):
    """The last pull was 2 Oct 08:53 IST: the settled export ends on 1 Oct, the live slice holds
    2 Oct 00:00-08:00 (08:00-08:53 is a part hour: not shown), and nothing settled moves."""
    brand = gg / TENANT
    v3 = brand / "v3"
    settled = _settled_files(v3)
    caps_before = json.loads((brand / "capabilities.json").read_text(encoding="utf-8"))
    out = live.publish(TENANT, gg, now=NOW)
    block = out["live"]
    assert block["from"] == "2026-10-02T00:00:00+05:30" and block["through"] == "2026-10-02T08:00:00+05:30"
    assert block["day"] == "2026-10-02" and block["pulled_at"] == "2026-10-02T03:23:09Z"
    rows = duckdb.sql(f"SELECT period_start, store_id FROM '{_p(v3 / 'live_sales_hourly.parquet')}'").fetchall()
    assert rows and len(rows) == block["tables"]["live_sales_hourly"]
    assert all(datetime(2026, 10, 2) <= r[0] < datetime(2026, 10, 2, 8) and r[1] == "web" for r in rows)
    # the settled export is untouched: every other file byte for byte, capabilities except freshness.live
    assert _settled_files(v3) == settled
    caps = json.loads((brand / "capabilities.json").read_text(encoding="utf-8"))
    assert caps["freshness"]["live"] == block
    assert caps["freshness"]["data_through"] == caps_before["freshness"]["data_through"]
    assert {k: v for k, v in caps.items() if k != "freshness"} == {k: v for k, v in caps_before.items() if k != "freshness"}
    # the run log says what happened
    rec = out["run"]
    assert rec["mode"] == "live" and rec["status"] == "ok" and rec["changed"] == ["live_sales_hourly"]


@needs_gg
def test_live_slice_equals_the_registry_once_the_hour_has_passed(gg):
    """One computation: with the live edge after every pulled order (09:00), today's live net
    sales equal the d2c registry's net sales for the day, to the paisa, and its columns are
    native_sales_hourly's (plus store_id)."""
    _pulled(None, live_at="2026-10-02T03:31:00Z")                    # 09:01 IST
    block = live.publish(TENANT, gg, now=NOW)["live"]
    assert block["through"] == "2026-10-02T09:00:00+05:30"
    v3 = gg / TENANT / "v3"
    total = duckdb.sql(f"SELECT round(sum(net_sales_inr), 2) FROM '{_p(v3 / 'live_sales_hourly.parquet')}'").fetchone()[0]
    out = metric_registry.run("net_sales", TENANT, date_range={"start": "2026-10-02", "end": "2026-10-02"},
                              dimensions=["day"])
    assert out["status"] == "ok"
    assert round(float(out["rows"][0]["value"]), 2) == float(total)
    cols = lambda f: [c[:2] for c in duckdb.sql(f"DESCRIBE SELECT * FROM '{_p(v3 / f)}'").fetchall()]  # noqa: E731
    assert cols("live_sales_hourly.parquet") == cols("native_sales_hourly.parquet") + [("store_id", "VARCHAR")]


@needs_gg
def test_no_hour_after_the_settled_edge_drops_the_slice(gg):
    live.publish(TENANT, gg, now=NOW)
    v3 = gg / TENANT / "v3"
    assert (v3 / "live_sales_hourly.parquet").exists()
    # a later regular export has caught up with the pull: nothing after data_through
    caps = json.loads((gg / TENANT / "capabilities.json").read_text(encoding="utf-8"))
    caps["freshness"]["data_through"] = "2026-10-02T09:00:00+05:30"
    export._json(gg / TENANT / "capabilities.json", caps)
    out = live.publish(TENANT, gg, now=NOW)
    assert out["live"] is None and not (v3 / "live_sales_hourly.parquet").exists()
    assert "live" not in json.loads((gg / TENANT / "capabilities.json").read_text(encoding="utf-8"))["freshness"]


@needs_gg
def test_live_refresh_delivers_and_shares_the_refresh_lock(gg, tmp_path, monkeypatch):
    dest = tmp_path / "munim"
    monkeypatch.setenv("MUNIM_DELIVERY", json.dumps({"*": {"kind": "folder", "path": str(dest)}}))
    out = refresh.live_refresh(TENANT, out_root=gg)
    assert out["mode"] == "live" and out["delivered"]["kind"] == "folder"
    assert (dest / TENANT / "v3" / "live_sales_hourly.parquet").exists()
    got = json.loads((dest / TENANT / "capabilities.json").read_text(encoding="utf-8"))
    assert got["freshness"]["live"]["through"] == "2026-10-02T08:00:00+05:30"
    runs = [json.loads(x) for x in (gg / TENANT / "v3" / ".export" / "runs.jsonl").read_text(encoding="utf-8").splitlines()]
    assert runs[-1]["mode"] == "live" and runs[-1]["delivery"]["status"] == "ok"
    lock = refresh._running[TENANT]
    lock.acquire()
    try:
        with pytest.raises(refresh.Busy):
            refresh.live_refresh(TENANT, out_root=gg)
    finally:
        lock.release()


def test_live_route_before_any_export_and_tenant_scoped(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    import main

    monkeypatch.setenv("MUNIM_BRANDS_ROOT", str(tmp_path))
    c = TestClient(main.app)
    r = c.post("/internal/munim/live", json={"tenantId": TENANT})
    assert r.status_code == 422 and r.json()["code"] == "not_ready"
    assert c.post("/internal/munim/live", json={"tenantId": "../t_other"}).status_code == 400


def test_live_day_hours():
    block = {"through": "2026-10-02T08:00:00+05:30"}
    assert live.live_day_hours(block, "2026-10-01") == 24
    assert live.live_day_hours(block, "2026-10-02") == 8
    assert live.live_day_hours(block, "2026-10-03") == 0
    assert live.live_day_hours(None, "2026-10-02") == 0
