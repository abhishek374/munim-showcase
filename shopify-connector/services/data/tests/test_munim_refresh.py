"""Munim refresh: the incremental export equals a full export, freshness, delivery.

The equality tests run on PilotStore's real synced data when it is on this machine
($MUNIM_REFRESH_DATA_DIR, else ../gg-data beside the repo) and skip otherwise. They build an
EARLIER state of that data (tests/munim_refresh_fixture.py: the orders created by then, the
refunds dated by then, the pull moved back), export it in full, export the CURRENT data
incrementally on top, and compare with a full export of the current data: every file Munim
reads is byte-identical or row-identical (doubles to 6 dp: Munim's customer_facts /
product_facts sum floats in a nondeterministic order, so two FULL runs differ in the last
bit too).

    cd services/data && python -m pytest tests/test_munim_refresh.py -q
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb
import httpx
import pytest

import tenancy
from models.munim import deliver, export, freshness, runlog, tables
from munim_refresh_fixture import snapshot_before

TENANT = "t_pilot"
REPO = Path(__file__).resolve().parents[3]
GG = Path(os.environ.get("MUNIM_REFRESH_DATA_DIR") or REPO.parent / "gg-data")
HAS_GG = (GG / "manifest" / f"tenant={TENANT}.json").exists()
needs_gg = pytest.mark.skipif(not HAS_GG, reason=f"no PilotStore data at {GG} (set MUNIM_REFRESH_DATA_DIR)")
try:
    export.munim_data_service()
    HAS_MUNIM = True
except export.MunimNotFound:
    HAS_MUNIM = False
needs_munim = pytest.mark.skipif(not HAS_MUNIM, reason="no Munim checkout (set MUNIM_REPO / MUNIM_PYTHON)")
IST = timezone(timedelta(hours=5, minutes=30))
NOW = datetime(2026, 10, 2, 12, 0, tzinfo=timezone.utc)


def _p(path: Path) -> str:
    return str(path).replace("\\", "/")


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def assert_same_export(a: Path, b: Path) -> dict[str, str]:
    """Every file Munim reads in v3 `a` equals the one in `b`; returns {file: 'bytes'|'rows'}.
    Munim's forecast_vintage/ is history, one file per forecast published: the incremental
    folder `a` also holds the earlier exports' vintages, so `b`'s must be a subset of `a`'s."""
    fa, fb = export.data_files(a), export.data_files(b)
    vint = {r for r in fa if r.startswith("forecast_vintage/")} - set(fb)
    fa = {r: p for r, p in fa.items() if r not in vint}
    assert set(fa) == set(fb), sorted(set(fa) ^ set(fb))
    con = duckdb.connect()
    how = {}
    for rel in sorted(fa):
        if _sha(fa[rel]) == _sha(fb[rel]):
            how[rel] = "bytes"
            continue
        pa, pb = _p(fa[rel]), _p(fb[rel])
        cols = con.execute(f"DESCRIBE SELECT * FROM '{pa}'").fetchall()
        sel = ", ".join(f'round("{c[0]}", 6)' if c[1] in ("DOUBLE", "FLOAT") else f'"{c[0]}"' for c in cols)
        diff = con.execute(f"SELECT (SELECT count(*) FROM (SELECT {sel} FROM '{pa}' EXCEPT ALL SELECT {sel} FROM '{pb}')) + "
                           f"(SELECT count(*) FROM (SELECT {sel} FROM '{pb}' EXCEPT ALL SELECT {sel} FROM '{pa}'))").fetchone()[0]
        assert diff == 0, f"{rel}: {diff} rows differ"
        how[rel] = "rows"
    return how


@pytest.fixture()
def use_dir(monkeypatch):
    def use(d: Path):
        monkeypatch.setattr(tenancy, "DATA_DIR", d)
    return use


def _scenario(tmp_path, use_dir, at: datetime, *, run_derived: bool, cost_bump: str | None = None):
    early = tmp_path / "early"
    snapshot_before(GG, early, TENANT, at, cost_bump=cost_bump)
    use_dir(early)
    first = export.export_brand(TENANT, tmp_path / "inc", run_derived=run_derived, now=NOW - timedelta(days=1))
    assert first["mode"] == "full"
    use_dir(GG)
    inc = export.export_brand(TENANT, tmp_path / "inc", run_derived=run_derived, now=NOW)
    ref = export.export_brand(TENANT, tmp_path / "full", run_derived=run_derived, now=NOW, incremental=False)
    assert ref["mode"] == "full"
    return inc, ref


# -- equality on PilotStore ---------------------------------------------------------------------
@needs_gg
def test_incremental_base_equals_full_with_a_cost_edit(tmp_path, use_dir):
    """One new day, a refund on an older order, and a unit cost edited since the last export
    (cogs on every line of that variant moves): base tables only, so it runs in seconds."""
    variant = duckdb.connect().execute(
        f"SELECT variant_id FROM read_parquet('{_p(GG / 'canonical' / f'tenant={TENANT}' / 'variants.parquet')}', "
        "hive_partitioning = false) WHERE unit_cost IS NOT NULL ORDER BY variant_id LIMIT 1").fetchone()[0]
    inc, ref = _scenario(tmp_path, use_dir, datetime(2026, 10, 1, 14, 0, tzinfo=IST), run_derived=False,
                         cost_bump=variant)
    assert inc["mode"] == "incremental", inc["fullReason"]
    assert any("variant" in w for w in inc["why"]), inc["why"]
    how = assert_same_export(tmp_path / "inc" / TENANT / "v3", tmp_path / "full" / TENANT / "v3")
    # the base tables are written by DuckDB from the same rows in the same order: identical bytes
    assert all(v == "bytes" for v in how.values()), how
    assert inc["tables"] == ref["tables"]


@needs_gg
@needs_munim
def test_incremental_equals_full_on_pilotstore_with_munims_derived_tables(tmp_path, use_dir):
    """A sync that brought one new day: base and Munim's derived tables (forecast, aggregates,
    facts) equal a full export; a re-run with nothing new leaves v3/ untouched."""
    inc, _ = _scenario(tmp_path, use_dir, datetime(2026, 10, 1, 14, 0, tzinfo=IST), run_derived=True)
    assert inc["mode"] == "incremental", inc["fullReason"]
    assert "sales_sku_day" in inc["changed"] and inc["swapped"]
    how = assert_same_export(tmp_path / "inc" / TENANT / "v3", tmp_path / "full" / TENANT / "v3")
    assert {k for k, v in how.items() if v == "rows"} <= {"customer_facts.parquet", "product_facts.parquet"}, how
    again = export.export_brand(TENANT, tmp_path / "inc", now=NOW + timedelta(minutes=5))
    assert again["mode"] == "unchanged" and not again["swapped"]


@needs_gg
def test_a_sync_inside_the_day_changes_nothing_munim_reads(tmp_path, use_dir):
    """Orders placed today are not exported (only complete days), so a second sync the same
    day rebuilds the settling window, finds the same bytes and keeps v3/ as it was."""
    inc, _ = _scenario(tmp_path, use_dir, datetime(2026, 10, 2, 6, 0, tzinfo=IST), run_derived=False)
    assert inc["mode"] == "incremental" and inc["changed"] == [] and not inc["swapped"]
    assert inc["cutoff"] == "2026-09-17"           # the 15-day settling window behind 1 Oct
    assert_same_export(tmp_path / "inc" / TENANT / "v3", tmp_path / "full" / TENANT / "v3")


@needs_gg
def test_full_rebuild_when_due_or_asked(tmp_path, use_dir):
    use_dir(GG)
    root = tmp_path / "out"
    assert export.export_brand(TENANT, root, run_derived=False, now=NOW)["mode"] == "full"
    assert export.export_brand(TENANT, root, run_derived=False, now=NOW)["mode"] == "unchanged"
    assert export.export_brand(TENANT, root, run_derived=False, now=NOW, full=True)["fullReason"] == "asked for"
    # no weekly full rebuild (4-Oct-2026): incremental is tested equal to full
    later = export.export_brand(TENANT, root, run_derived=False, now=NOW + timedelta(days=8))
    assert later["mode"] == "unchanged" and later["fullReason"] is None
    assert not hasattr(export, "FULL_EVERY")
    state = export.read_state(root / TENANT / "v3")
    assert state["mode"] == "full" and state["window"]["to"] == "2026-10-01"
    # the state lives in a dot folder Munim never reads as a table
    assert not any(".export" in rel for rel in export.data_files(root / TENANT / "v3"))


@needs_gg
def test_a_late_refund_outside_the_settling_window_reaches_the_export(tmp_path, use_dir):
    """Settling is 15 days, but a refund dated 25 Aug on an order of 31 Jul (25 days old) still
    reaches Munim incrementally: the orders stream is pulled by updated_at and the export
    rebuilds from the first month whose canonical rows changed, not just the window."""
    order = "7907011887420"
    inc, _ = _scenario(tmp_path, use_dir, datetime(2026, 8, 24, 14, 0, tzinfo=IST), run_derived=False)
    assert inc["mode"] == "incremental", inc["fullReason"]
    assert inc["cutoff"] <= "2026-07-31" < "2026-08-10"            # earlier than the 15-day window
    assert any("refund_lines changed" in w or "refund entered" in w for w in inc["why"]), inc["why"]
    assert_same_export(tmp_path / "inc" / TENANT / "v3", tmp_path / "full" / TENANT / "v3")
    fol = _p(tmp_path / "inc" / TENANT / "v3" / "fact_order_line.parquet")
    got = duckdb.sql(f"SELECT sum(refund_value_inr) FROM '{fol}' WHERE order_id = '{order}'").fetchone()[0]
    want = duckdb.sql(f"""SELECT sum(net_sales_refunded) FROM read_parquet('{_p(GG / 'canonical' / f'tenant={TENANT}' / 'refund_lines.parquet')}',
                          hive_partitioning = false) WHERE order_id = '{order}' AND NOT is_test""").fetchone()[0]
    assert got > 0 and abs(got - float(want)) < 0.005


def test_settling_days_config_over_default(monkeypatch, tmp_path):
    import settling

    monkeypatch.setattr(settling, "SETTINGS_FILE", tmp_path / "none.json")
    monkeypatch.delenv("TENANT_SETTINGS", raising=False)
    assert settling.orders_settling_days(TENANT) == (15, "default")
    monkeypatch.setenv("TENANT_SETTINGS", json.dumps({TENANT: {"settling_days": {"shopify/orders": 30}}}))
    assert settling.orders_settling_days(TENANT) == (30, "config")
    assert settling.orders_settling_days("t_other") == (15, "default")
    assert settling.settling_days(TENANT, "shopify/sessions", 3) == (3, "default")
    monkeypatch.setattr(settling, "policy_settling_days", lambda t, s: 21)   # the return-policy hook
    assert settling.orders_settling_days("t_other") == (21, "policy")
    assert settling.orders_settling_days(TENANT) == (30, "config")             # config still wins
    # freshness and the export's cutoff read the same days
    f = freshness.build({"streams": {"shopify/orders": {"settlingDays": 60, "lastPullAt": "2026-10-02T03:23:09Z"}},
                         "tables": {}}, window=("2026-01-01", "2026-10-01"), tz="Asia/Kolkata", settling_days=30)
    assert f["settling_from"] == "2026-09-02" and f["sources"]["shopify/orders"]["settlingDays"] == 30


# -- freshness --------------------------------------------------------------------------------
def test_freshness_from_the_manifest():
    m = {
        "streams": {
            "shopify/orders": {"lastPullAt": "2026-10-02T03:23:09Z", "lastAttemptAt": "2026-10-02T03:23:09Z",
                               "status": "fresh", "settlingDays": 60},
            "shopify/inventory_levels": {"lastPullAt": "2026-10-01T23:53:10Z", "status": "fresh", "settlingDays": 0},
            "shopify/sessions": {"lastPullAt": None, "status": "stale", "settlingDays": None},
        },
        "tables": {"orders": {"maxDate": "2026-10-02"}, "inventory_level_snapshot": {"maxDate": "2026-10-02"}},
    }
    f = freshness.build(m, window=("2023-10-11", "2026-10-01"), tz="Asia/Kolkata",
                        generated_at=datetime(2026, 10, 2, 4, 0, tzinfo=timezone.utc))
    assert f["data_through"] == "2026-10-02T00:00:00+05:30"     # complete days only: midnight after the last
    assert f["last_day"] == "2026-10-01" and f["last_sync_at"] == "2026-10-02T03:23:09Z"
    assert f["settling_from"] == "2026-08-03"
    o = f["sources"]["shopify/orders"]
    assert o["dataThrough"] == "2026-10-02T00:00:00+05:30" and o["lastDay"] == "2026-10-01"
    inv = f["sources"]["shopify/inventory_levels"]
    assert inv["dataThrough"] == "2026-10-01T23:53:10Z" and inv["lastDay"] == "2026-10-02"   # the stock as read
    assert f["sources"]["shopify/sessions"]["dataThrough"] is None and f["sources"]["shopify/sessions"]["status"] == "stale"
    assert f["table_sources"]["agg_trading_hour"] == "shopify/orders"


@needs_gg
def test_capabilities_carry_freshness(tmp_path, use_dir):
    use_dir(GG)
    export.export_brand(TENANT, tmp_path, run_derived=False, now=NOW)
    caps = json.loads((tmp_path / TENANT / "capabilities.json").read_text(encoding="utf-8"))
    assert caps["freshness"]["data_through"] == "2026-10-02T00:00:00+05:30"
    assert caps["freshness"]["sources"]["shopify/orders"]["lastPullAt"] == "2026-10-02T03:23:09Z"


# -- delivery ---------------------------------------------------------------------------------
def test_sigv4_matches_aws_documented_example():
    h = {"host": "examplebucket.s3.amazonaws.com", "range": "bytes=0-9",
         "x-amz-content-sha256": deliver.EMPTY_SHA, "x-amz-date": "20130524T000000Z"}
    auth = deliver.sign_v4("GET", "https://examplebucket.s3.amazonaws.com/test.txt", h, deliver.EMPTY_SHA,
                           access_key="AKIAIOSFODNN7EXAMPLE", secret_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                           region="us-east-1", amz_date="20130524T000000Z")
    assert auth.endswith("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41")


def _brand(tmp_path: Path) -> Path:
    b = tmp_path / "brands" / TENANT
    (b / "v3" / "sales_line").mkdir(parents=True)
    (b / "v3" / ".export").mkdir()
    (b / "v3" / "a.parquet").write_bytes(b"A")
    (b / "v3" / "sales_line" / "sales_line_2026-10.parquet").write_bytes(b"S")
    (b / "v3" / "manifest.json").write_text("{}")
    (b / "v3" / ".export" / "state.json").write_text("{}")
    (b / "brand.json").write_text('{"brand_id": "t_pilot"}')
    (b / "capabilities.json").write_text('{"freshness": {}}')
    (b / "owner_profile.json").write_text("{}")                    # someone else's: never delivered
    return b


def test_config_per_tenant_or_star():
    env = {"MUNIM_DELIVERY": json.dumps({"*": {"kind": "none"}, "t_x": {"kind": "folder", "path": "/m"}})}
    assert deliver.config_for("t_x", env)["kind"] == "folder"
    assert deliver.config_for("t_y", env)["kind"] == "none"
    assert deliver.config_for("t_y", {}) is None
    with pytest.raises(deliver.DeliveryError):
        deliver.config_for("t_x", {"MUNIM_DELIVERY": '{"t_x": {"kind": "ftp"}}'})


def test_folder_delivery_copies_only_the_exporters_entries(tmp_path):
    b = _brand(tmp_path)
    dest = tmp_path / "munim"
    (dest / TENANT).mkdir(parents=True)
    (dest / TENANT / "semantic_overlay.json").write_text("{}")   # Munim-side file: kept
    out = deliver.to_folder(TENANT, b, dest)
    got = sorted(p.relative_to(dest / TENANT).as_posix() for p in (dest / TENANT).rglob("*") if p.is_file())
    assert got == ["brand.json", "capabilities.json", "semantic_overlay.json", "v3/a.parquet", "v3/manifest.json",
                   "v3/sales_line/sales_line_2026-10.parquet"]
    assert out["files"] == 5


class FakeBucket:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.puts: list[str] = []

    def get(self, key):
        return self.objects.get(key)

    def head(self, key):
        return key in self.objects

    def put(self, key, body, content_type):
        self.objects[key] = body
        self.puts.append(key)


def test_s3_delivery_uploads_new_contents_then_the_pointer(tmp_path):
    b = _brand(tmp_path)
    bucket = FakeBucket()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    out = deliver.to_s3(TENANT, b, cfg, {}, store=bucket)
    assert out["uploaded"] == 5 and bucket.puts[-1] == "dev/t_pilot/current.json"   # the pointer goes last
    doc = json.loads(bucket.objects["dev/t_pilot/current.json"])
    assert sorted(doc["files"]) == ["brand.json", "capabilities.json", "v3/a.parquet", "v3/manifest.json",
                                    "v3/sales_line/sales_line_2026-10.parquet"]
    sha = doc["files"]["v3/a.parquet"]["sha256"]
    assert bucket.objects[f"dev/t_pilot/objects/{sha}"] == b"A"
    # same folder again: nothing to upload
    assert deliver.to_s3(TENANT, b, cfg, {}, store=bucket)["unchanged"] is True
    # one file changed: only its new content goes up, then the pointer
    (b / "v3" / "a.parquet").write_bytes(b"A2")
    bucket.puts.clear()
    out = deliver.to_s3(TENANT, b, cfg, {}, store=bucket)
    assert out["uploaded"] == 1 and len(bucket.puts) == 2 and bucket.puts[-1].endswith("current.json")


def _notes(b: Path) -> None:
    """The context builder's files beside the export: the current ones and their drafts."""
    (b / "semantic_overlay.json").write_text('{"version": 1, "gotchas": ["GoKwik is a checkout app"]}')
    (b / "semantic_overlay.draft.json").write_text('{"version": 1, "gotchas": ["[inferred] draft"]}')
    (b / "business_context.md").write_text("Status: REVIEWED\n# Business context\n")
    (b / "business_context.draft.md").write_text("Status: DRAFT, needs review\n")
    (b / ".context").mkdir()
    (b / ".context" / "overlay.last.json").write_text("{}")


def test_s3_delivery_publishes_the_current_notes_beside_the_pointer_never_drafts(tmp_path):
    b = _brand(tmp_path)
    bucket = FakeBucket()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    deliver.to_s3(TENANT, b, cfg, {}, store=bucket)
    _notes(b)
    bucket.puts.clear()
    out = deliver.to_s3(TENANT, b, cfg, {}, store=bucket)
    # current.json is unchanged: a Munim that predates notes never sees them (it would refuse them)
    assert out["unchanged"] is True
    doc = json.loads(bucket.objects["dev/t_pilot/current.json"])
    assert not any(k.startswith(("semantic_overlay", "business_context")) for k in doc["files"])
    notes = json.loads(bucket.objects["dev/t_pilot/notes.json"])
    assert notes["brand_id"] == TENANT and sorted(notes["files"]) == ["business_context.md", "semantic_overlay.json"]
    assert out["notes"] == {"files": ["business_context.md", "semantic_overlay.json"], "uploaded": 2, "unchanged": False}
    assert bucket.puts[-1] == "dev/t_pilot/notes.json"
    sha = notes["files"]["semantic_overlay.json"]["sha256"]
    assert b"checkout app" in bucket.objects[f"dev/t_pilot/objects/{sha}"]
    # unchanged notes: nothing goes up again
    bucket.puts.clear()
    assert deliver.to_s3(TENANT, b, cfg, {}, store=bucket)["notes"]["unchanged"] is True and bucket.puts == []


def test_a_failure_publishing_notes_never_fails_the_data_delivery(tmp_path):
    b = _brand(tmp_path)
    _notes(b)

    class Flaky(FakeBucket):
        def put(self, key, body, content_type):
            if "notes" in key or body.startswith(b'{"version": 1, "gotchas"'):
                raise deliver.DeliveryError("bucket said 500")
            super().put(key, body, content_type)

    bucket = Flaky()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    out = deliver.to_s3(TENANT, b, cfg, {}, store=bucket)
    assert "error" in out["notes"] and "dev/t_pilot/current.json" in bucket.objects


def test_a_brand_without_notes_delivers_none(tmp_path):
    b = _brand(tmp_path)
    (b / "semantic_overlay.draft.json").write_text("{}")   # a draft alone never travels
    assert not any(k.startswith(("semantic_overlay", "business_context")) for k in deliver.brand_files(b))


def test_a_broken_or_oversized_note_is_left_out(tmp_path, monkeypatch):
    b = _brand(tmp_path)
    (b / "semantic_overlay.json").write_text("{not json")
    (b / "business_context.md").write_text("Status: REVIEWED\n" + "x" * 64)
    monkeypatch.setitem(deliver.NOTE_MAX_BYTES, "business_context.md", 32)
    files = deliver.brand_files(b)
    assert "semantic_overlay.json" not in files and "business_context.md" not in files
    (b / "semantic_overlay.json").write_text("[1, 2]")                 # JSON, but not an object
    assert "semantic_overlay.json" not in deliver.brand_files(b)


def test_folder_delivery_backs_up_a_different_overlay_and_keeps_one_it_does_not_replace(tmp_path):
    b = _brand(tmp_path)
    dest = tmp_path / "munim"
    (dest / TENANT).mkdir(parents=True)
    (dest / TENANT / "semantic_overlay.json").write_text('{"gotchas": ["hand edit"]}')
    (dest / TENANT / "business_context.md").write_text("kept")
    (b / "semantic_overlay.json").write_text('{"gotchas": ["from d2c"]}')
    deliver.to_folder(TENANT, b, dest)
    assert json.loads((dest / TENANT / "semantic_overlay.json").read_text())["gotchas"] == ["from d2c"]
    backups = list((dest / TENANT / ".munim" / "overlay-backups").glob("*.json"))
    assert len(backups) == 1 and "hand edit" in backups[0].read_text()
    assert (dest / TENANT / "business_context.md").read_text() == "kept"   # not delivered: untouched
    deliver.to_folder(TENANT, b, dest)                                      # same bytes: no new backup
    assert len(list((dest / TENANT / ".munim" / "overlay-backups").glob("*.json"))) == 1


def test_reload_posts_with_the_bearer_token():
    seen = {}

    def handler(request: httpx.Request):
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"dataVersion": "v"})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    out = deliver.reload({"reloadUrl": "https://munim.test/api/brand/refresh"}, {"MUNIM_BRAND_REFRESH_TOKEN": "tok"},
                         TENANT, client=client)
    assert out == {"dataVersion": "v"} and seen == {"auth": "Bearer tok", "body": {"brandId": TENANT}}
    with pytest.raises(deliver.DeliveryError):
        deliver.reload({"reloadUrl": "https://munim.test/x"}, {}, TENANT, client=client)


# -- refresh (the API's call after a sync) ------------------------------------------------------
def test_refresh_exports_delivers_and_refuses_a_second_run_at_once(monkeypatch, tmp_path):
    from models.munim import refresh

    calls = []

    def fake_export(tenant_id, out_root=None, *, full=False, trigger=None, log_run=True):
        calls.append(("export", tenant_id, full))
        assert log_run is False and trigger == "sync"   # refresh logs the run itself, with the delivery
        if len(calls) == 1:   # while the first refresh runs, a second one is refused
            with pytest.raises(refresh.Busy):
                refresh.refresh(tenant_id)
        return {"tenantId": tenant_id, "path": str(tmp_path / tenant_id), "mode": "incremental", "fullReason": None,
                "cutoff": "2026-08-03", "changed": ["sales_sku_day"], "swapped": True, "seconds": {"total": 1.0},
                "window": {"from": "2023-10-11", "to": "2026-10-01"},
                "freshness": {"data_through": "2026-10-02T00:00:00+05:30", "last_day": "2026-10-01",
                              "last_sync_at": "2026-10-02T03:23:09Z"},
                "run": runlog.record(run_id="r1", tenant=tenant_id, trigger=trigger, status="ok", mode="incremental")}

    monkeypatch.setattr(export, "export_brand", fake_export)
    monkeypatch.setenv("MUNIM_BRANDS_ROOT", str(tmp_path))
    monkeypatch.setattr(deliver, "deliver", lambda tenant_id, path: {"kind": "none", "reload": None})
    out = refresh.refresh(TENANT)
    assert out["mode"] == "incremental" and out["delivered"] == {"kind": "none", "reload": None}
    assert out["freshness"]["data_through"] == "2026-10-02T00:00:00+05:30"
    assert calls == [("export", TENANT, False)]
    assert out["runId"] == "r1"
    rec = runlog.read(tmp_path / TENANT)[0]
    assert rec["status"] == "ok" and rec["delivery"] == {"kind": "none", "reload": None, "status": "ok", "error": None}


# -- the run log (v3/.export/runs.jsonl) -------------------------------------------------------
@needs_gg
def test_run_log_records_full_incremental_and_no_change(tmp_path, use_dir):
    _scenario(tmp_path, use_dir, datetime(2026, 10, 1, 14, 0, tzinfo=IST), run_derived=False)
    export.export_brand(TENANT, tmp_path / "inc", run_derived=False, now=NOW + timedelta(minutes=5))
    runs = runlog.read(tmp_path / "inc" / TENANT)
    assert [r["mode"] for r in runs] == ["no-change", "incremental", "full"]
    assert all(r["status"] == "ok" and r["error"] is None and r["trigger"] == "manual" for r in runs)
    assert all(set(r) == set(runlog.record()) for r in runs)
    inc = runs[1]
    assert inc["cutoff"] and inc["why"] and inc["window"] == {"from": inc["window"]["from"], "to": "2026-10-01"}
    assert inc["derived"]["status"] == "off" and runs[2]["full_reason"] == "no previous export state"
    fol = inc["tables"]["fact_order_line"]
    assert fol["changed"] and fol["kind"] == "base" and fol["max_date"] == "2026-10-01"
    assert fol["rows_after"] > fol["rows_before"] and 0 < fol["rows_replaced"] < fol["rows_after"]
    assert fol["bytes"] > 0 and fol["min_date"] < inc["cutoff"]
    unchanged = [t for t, v in inc["tables"].items() if not v["changed"]]
    assert unchanged and all(inc["tables"][t]["rows_replaced"] == 0 for t in unchanged)
    assert all(not v["changed"] and v["rows_before"] == v["rows_after"] for v in runs[0]["tables"].values())
    # the log is carried into each new v3/ and stays out of what Munim reads and what is delivered
    assert not any(".export" in rel for rel in export.data_files(tmp_path / "inc" / TENANT / "v3"))


@needs_gg
def test_a_failed_run_is_logged_and_the_live_export_kept(tmp_path, use_dir, monkeypatch):
    use_dir(GG)
    root = tmp_path / "out"
    export.export_brand(TENANT, root, run_derived=False, now=NOW)
    before = export.data_files(root / TENANT / "v3")

    def boom(*a, **kw):
        raise RuntimeError("disk full while writing fact_order_line")

    monkeypatch.setattr(tables, "build_base", boom)
    with pytest.raises(RuntimeError) as e:
        export.export_brand(TENANT, root, run_derived=False, now=NOW, full=True, trigger="full")
    assert e.value.run_record["status"] == "failed"
    last = runlog.read(root / TENANT)[0]
    assert last["status"] == "failed" and last["stage"] == "export" and last["trigger"] == "full"
    assert "disk full" in last["error"] and last["mode"] == "full" and last["full_reason"] == "asked for"
    assert last["finished_at"] and last["seconds"] is not None
    assert export.data_files(root / TENANT / "v3").keys() == before.keys()       # the live export is untouched


def test_run_log_is_bounded_and_newest_first(tmp_path):
    for i in range(7):
        runlog.append(tmp_path, runlog.record(run_id=f"r{i}"), max_runs=5)
    lines = runlog.log_path(tmp_path).read_text(encoding="utf-8").splitlines()
    assert [json.loads(ln)["run_id"] for ln in lines] == ["r2", "r3", "r4", "r5", "r6"]
    assert [r["run_id"] for r in runlog.read(tmp_path, limit=2)] == ["r6", "r5"]
    assert runlog.log_path(tmp_path).relative_to(tmp_path).as_posix() == "v3/.export/runs.jsonl"


def test_refresh_logs_a_failed_delivery(monkeypatch, tmp_path):
    from models.munim import refresh

    def fake_export(tenant_id, out_root=None, **kw):
        return {"tenantId": tenant_id, "path": str(tmp_path / tenant_id), "mode": "full", "fullReason": "asked for",
                "cutoff": None, "changed": [], "swapped": True, "seconds": {}, "window": {}, "freshness": {},
                "run": runlog.record(run_id="r9", tenant=tenant_id, trigger=kw["trigger"], status="ok", mode="full")}

    def bad_deliver(tenant_id, path):
        raise deliver.DeliveryError("bucket said 403")

    monkeypatch.setattr(export, "export_brand", fake_export)
    monkeypatch.setattr(deliver, "deliver", bad_deliver)
    with pytest.raises(deliver.DeliveryError):
        refresh.refresh(TENANT, full=True, out_root=tmp_path)
    rec = runlog.read(tmp_path / TENANT)[0]
    assert rec["status"] == "failed" and rec["stage"] == "deliver" and rec["trigger"] == "full"
    assert rec["delivery"]["status"] == "failed" and "403" in rec["delivery"]["error"]


def test_runs_route_is_tenant_scoped(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    import main

    monkeypatch.setenv("MUNIM_BRANDS_ROOT", str(tmp_path))
    runlog.append(tmp_path / TENANT, runlog.record(run_id="a", tenant=TENANT))
    runlog.append(tmp_path / "t_other", runlog.record(run_id="b", tenant="t_other"))
    c = TestClient(main.app)
    got = c.get("/internal/munim/runs", params={"tenant": TENANT, "limit": 5}).json()
    assert got["tenantId"] == TENANT and [r["run_id"] for r in got["runs"]] == ["a"]
    assert c.get("/internal/munim/runs", params={"tenant": "../t_other"}).status_code == 400
    assert c.get("/internal/munim/runs", params={"tenant": "t_nobody"}).json()["runs"] == []


def test_runs_route_pages_with_before(monkeypatch, tmp_path):
    """The refresh log pages with `before`: only runs that started before it, newest first."""
    from fastapi.testclient import TestClient

    import main

    monkeypatch.setenv("MUNIM_BRANDS_ROOT", str(tmp_path))
    for i, at in enumerate(["2026-10-05T08:00:00Z", "2026-10-05T09:00:00Z", "2026-10-05T10:00:00Z"]):
        runlog.append(tmp_path / TENANT, runlog.record(run_id=f"r{i}", tenant=TENANT, started_at=at))
    c = TestClient(main.app)
    ids = lambda **q: [r["run_id"] for r in c.get("/internal/munim/runs", params={"tenant": TENANT, **q}).json()["runs"]]
    assert ids() == ["r2", "r1", "r0"]
    assert ids(before="2026-10-05T09:00:00.000Z") == ["r0"]
    assert ids(before="2026-10-05T10:30:00Z", limit=1) == ["r2"]
