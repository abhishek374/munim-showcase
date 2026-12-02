"""The data incident register (incidents.py), its detector (incident_detect.py) and the
Munim export file (models/munim/incidents_file.py)."""
import json
from datetime import date, datetime, timedelta, timezone

import duckdb
import pytest

import incident_detect
import incidents
import tenancy
from models.munim import export, incidents_file

NOW = datetime(2026, 10, 5, 6, 0, tzinfo=timezone.utc)
LATER = NOW + timedelta(hours=6)


def _f(kind="gap", lo="2026-09-30", hi="2026-09-30", table="sessions_hourly", metric="sessions", **kw):
    days = {}
    d = date.fromisoformat(lo)
    while d <= date.fromisoformat(hi):
        days[d.isoformat()] = {"observed": 6, "expected": 24}
        d += timedelta(days=1)
    base = {"source": "shopify", "table": table, "metric": metric, "kind": kind, "date_from": lo, "date_to": hi,
            "grain": "hour", "origin": "detector", "evidence": {"days": days},
            "magnitude": {"observed": 6, "expected": 24, "pct": -75.0, "missing_units": 18, "unit": "hours"}}
    return {**base, **kw}


# -- register: merge / dedupe ---------------------------------------------------------------

def test_same_finding_twice_is_one_row(data_dir):
    incidents.upsert("t_a", _f(), now=NOW)
    incidents.upsert("t_a", _f(), now=LATER)
    rows = incidents.read("t_a")
    assert len(rows) == 1
    assert rows[0]["first_seen"] == "2026-10-05T06:00:00Z" and rows[0]["last_seen"] == "2026-10-05T12:00:00Z"


def test_adjacent_and_overlapping_findings_merge_and_keep_the_worst(data_dir):
    incidents.upsert("t_a", _f(lo="2026-09-30", hi="2026-09-30"), now=NOW)
    worse = _f(lo="2026-10-01", hi="2026-10-01",
               magnitude={"observed": 2, "expected": 24, "pct": -91.7, "missing_units": 22, "unit": "hours"})
    incidents.upsert("t_a", worse, now=LATER)
    [row] = incidents.read("t_a")
    assert (row["date_from"], row["date_to"]) == ("2026-09-30", "2026-10-01")
    assert row["magnitude"]["observed"] == 2
    assert set(row["evidence"]["days"]) == {"2026-09-30", "2026-10-01"}
    # a day two apart is another incident; a finding bridging both merges them into one row
    incidents.upsert("t_a", _f(lo="2026-10-03", hi="2026-10-03"), now=LATER)
    assert len(incidents.read("t_a")) == 2
    incidents.upsert("t_a", _f(lo="2026-10-02", hi="2026-10-02"), now=LATER)
    [row] = incidents.read("t_a")
    assert (row["date_from"], row["date_to"]) == ("2026-09-30", "2026-10-03")


def test_key_is_table_kind_metric(data_dir):
    incidents.upsert("t_a", _f(kind="partial"), now=NOW)
    incidents.upsert("t_a", _f(kind="gap"), now=NOW)
    incidents.upsert("t_a", _f(kind="spike", table="sessions_daily", metric="sessions"), now=NOW)
    incidents.upsert("t_a", _f(kind="spike", table="sessions_daily", metric="bot_sessions"), now=NOW)
    assert len(incidents.read("t_a")) == 4


def test_human_status_and_cause_survive_the_detector(data_dir):
    row = incidents.upsert("t_a", _f(kind="spike", table="sessions_daily", lo="2026-09-15", hi="2026-09-16"), now=NOW)
    incidents.set_status("t_a", row["id"], status="confirmed", cause="bot traffic", now=NOW)
    incidents.upsert("t_a", _f(kind="spike", table="sessions_daily", lo="2026-09-16", hi="2026-09-17",
                               status="suspected", cause="detector guess"), now=LATER)
    [row] = incidents.read("t_a")
    assert row["status"] == "confirmed" and row["cause"] == "bot traffic"
    assert row["date_to"] == "2026-09-17"
    # a dismissed row stays dismissed, and is not exported
    incidents.set_status("t_a", row["id"], status="dismissed", now=LATER)
    incidents.upsert("t_a", _f(kind="spike", table="sessions_daily", lo="2026-09-15", hi="2026-09-15"), now=LATER)
    assert incidents.read("t_a")[0]["status"] == "dismissed"
    assert incidents.for_export("t_a", now=LATER) == []


def test_bad_values_are_refused(data_dir):
    with pytest.raises(ValueError):
        incidents.upsert("t_a", _f(kind="weird"), now=NOW)
    with pytest.raises(ValueError):
        incidents.upsert("t_a", _f(lo="2026-10-02", hi="2026-10-01"), now=NOW)


# -- detector -------------------------------------------------------------------------------

def _write(tenant, table, sql):
    p = tenancy.canonical_path(tenant, table)
    p.parent.mkdir(parents=True, exist_ok=True)
    duckdb.sql(f"COPY ({sql}) TO '{tenancy.sql_path(p)}' (FORMAT parquet)")


def _sessions(tenant, *, partial=(), missing=(), spike=None, bots=None, filled=False):
    """45 days of sessions from 21 Aug: ~6,000 a day over 24 hours; `partial` days keep 6 hours."""
    start = date(2026, 8, 21)
    hourly, daily = [], []
    for i in range(45):
        d = start + timedelta(days=i)
        if d.isoformat() in missing:
            continue
        hours = range(18, 24) if (d.isoformat() in partial and not filled) else range(24)
        total = 6000 + (i % 7) * 40 + (10000 if spike and d.isoformat() in spike else 0)
        for h in hours:
            hourly.append(f"(DATE '{d}', {h}, {total // 24})")
        bot = 150 + (i % 5) * 5 + (20000 if bots and d.isoformat() in bots else 0)
        daily.append(f"(DATE '{d}', {total}, {bot})")
    _write(tenant, "sessions_hourly", f"SELECT * FROM (VALUES {','.join(hourly)}) v(day, hour, sessions)")
    _write(tenant, "sessions_daily", f"SELECT * FROM (VALUES {','.join(daily)}) v(day, sessions, bot_sessions)")


def _rows(tenant):
    return {(r["table"], r["kind"], r["metric"], r["date_from"], r["date_to"]): r for r in incidents.read(tenant)}


def test_detector_finds_partial_days_gaps_spikes_and_bot_spikes(data_dir):
    _sessions("t_a", partial=("2026-09-30", "2026-10-01"), missing=("2026-09-25",),
              spike=("2026-09-15", "2026-09-16"), bots=("2026-09-13", "2026-09-14", "2026-09-15"))
    incident_detect.run("t_a", tz="Asia/Kolkata", now=NOW)
    rows = _rows("t_a")
    part = rows[("sessions_hourly", "partial", "sessions", "2026-09-30", "2026-10-01")]
    assert part["magnitude"]["observed"] == 6 and part["magnitude"]["expected"] == 24
    assert ("sessions_hourly", "gap", "sessions", "2026-09-25", "2026-09-25") in rows
    assert ("sessions_daily", "gap", "sessions", "2026-09-25", "2026-09-25") in rows
    spike = rows[("sessions_daily", "spike", "sessions", "2026-09-15", "2026-09-16")]
    assert spike["magnitude"]["observed"] > 2 * spike["magnitude"]["expected"]
    bot = rows[("sessions_daily", "spike", "bot_sessions", "2026-09-13", "2026-09-15")]
    assert bot["evidence"]["days"]["2026-09-13"]["bot_share_pct"] > 70
    # the day in progress (5 Oct) and ordinary days are never flagged
    assert not any(r["date_to"] >= "2026-10-05" for r in rows.values())
    assert len(rows) == 5
    # a second run adds nothing
    incident_detect.run("t_a", tz="Asia/Kolkata", now=LATER)
    assert len(incidents.read("t_a")) == 5


def test_a_filled_gap_is_resolved_on_the_next_run(data_dir):
    _sessions("t_a", partial=("2026-09-30",))
    incident_detect.run("t_a", tz="UTC", now=NOW)
    [row] = incidents.read("t_a")
    assert row["kind"] == "partial" and row["resolved_at"] is None
    _sessions("t_a", partial=("2026-09-30",), filled=True)
    out = incident_detect.run("t_a", tz="UTC", now=LATER)
    assert out["resolved"] == [row["id"]]
    assert incidents.read("t_a")[0]["resolved_at"] == "2026-10-05T12:00:00Z"
    # recently resolved rows still go to Munim; a month later they do not
    assert len(incidents.for_export("t_a", now=LATER)) == 1
    assert incidents.for_export("t_a", now=LATER + timedelta(days=31)) == []


def test_orders_gap_only_where_a_zero_is_implausible(data_dir):
    days = [date(2026, 9, 1) + timedelta(days=i) for i in range(30)]
    rows = [f"('o{d}{k}', DATE '{d}')" for d in days if d != date(2026, 9, 20) for k in range(12)]
    _write("t_a", "orders", f"SELECT * FROM (VALUES {','.join(rows)}) v(id, order_date)")
    incident_detect.run("t_a", now=NOW)
    assert list(_rows("t_a")) == [("orders", "gap", "orders", "2026-09-20", "2026-09-20")]
    # a small store with ~1 order a day: a zero day is ordinary
    rows = [f"('o{d}', DATE '{d}')" for d in days if d.day % 3]
    _write("t_b", "orders", f"SELECT * FROM (VALUES {','.join(rows)}) v(id, order_date)")
    incident_detect.run("t_b", now=NOW)
    assert incidents.read("t_b") == []


def test_sync_note_of_an_incomplete_day_becomes_a_confirmed_row():
    notes = {"sessions.hours.incomplete": "Shopify returned fewer hours than the day has for 2026-09-30 (6 of 24 hours), "
                                          "2026-10-01 (6 of 24 hours); the day totals are read separately",
             "sessions.landing.truncated": "Only the top 1000 rows"}
    found = incident_detect.from_notes(notes)
    assert [(f["date_from"], f["status"], f["origin"], f["magnitude"]["missing_units"]) for f in found] == [
        ("2026-09-30", "confirmed", "sync", 18), ("2026-10-01", "confirmed", "sync", 18)]


def test_after_sync_is_off_by_default(data_dir, monkeypatch):
    monkeypatch.delenv(incident_detect.FLAG_ENV, raising=False)
    _sessions("t_a", partial=("2026-09-30",))
    assert incident_detect.after_sync("t_a", tables=["sessions_hourly"], tz="UTC", notes={}, now=NOW) is None
    assert not tenancy.incidents_path("t_a").exists()
    monkeypatch.setenv(incident_detect.FLAG_ENV, "on")
    out = incident_detect.after_sync("t_a", tables=["sessions_hourly"], tz="UTC", notes={}, now=NOW)
    assert out["findings"] == 1


# -- tenancy ------------------------------------------------------------------------------

def test_one_tenant_never_sees_or_touches_another(data_dir):
    _sessions("t_a", partial=("2026-09-30",))
    _sessions("t_ab")
    incident_detect.run("t_a", now=NOW)
    incident_detect.run("t_ab", now=NOW)
    assert len(incidents.read("t_a")) == 1 and incidents.read("t_ab") == []
    assert incidents_file.build("t_ab", now=NOW)["incidents"] == []
    # a row written into the wrong tenant's file is never read as that tenant's
    p = tenancy.incidents_path("t_ab")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"incidents": incidents.read("t_a")}), encoding="utf-8")
    assert incidents.read("t_ab") == []
    with pytest.raises(tenancy.TenantError):
        incidents.read("../t_a")
    assert tenancy.incidents_path("t_a") in tenancy.tenant_paths("t_a")
    assert tenancy.incidents_path("t_ab") not in tenancy.tenant_paths("t_a")


# -- the Munim file -------------------------------------------------------------------------

def test_export_file_written_only_with_the_flag_on(data_dir, monkeypatch, tmp_path):
    _sessions("t_a", partial=("2026-09-30",))
    incident_detect.run("t_a", now=NOW)
    brand = tmp_path / "brands" / "t_a"
    brand.mkdir(parents=True)
    monkeypatch.delenv(incident_detect.FLAG_ENV, raising=False)
    export._write_incidents("t_a", brand, NOW)
    assert not (brand / "data_incidents.json").exists()
    monkeypatch.setenv(incident_detect.FLAG_ENV, "on")
    export._write_incidents("t_a", brand, NOW)
    doc = json.loads((brand / "data_incidents.json").read_text(encoding="utf-8"))
    assert doc["brand_id"] == "t_a" and doc["version"] == 1
    [inc] = doc["incidents"]
    assert inc["munim_tables"] == ["fact_web_event", "native_session_funnel_hourly"]
    assert (inc["kind"], inc["date_from"], inc["magnitude"]["observed"]) == ("partial", "2026-09-30", 6)
    assert "evidence" not in inc and "tenant_id" not in inc


# -- delivery: data_incidents.json rides notes.json ---------------------------------------------

def _delivered_brand(tmp_path):
    from test_munim_refresh import _brand
    b = _brand(tmp_path)
    (b / "data_incidents.json").write_text(json.dumps(
        {"version": 1, "brand_id": "t_pilot", "incidents": [{"id": "x", "kind": "partial"}]}), encoding="utf-8")
    return b


def test_s3_delivery_carries_incidents_in_notes_json_never_current_json(tmp_path):
    from models.munim import deliver
    from test_munim_refresh import FakeBucket
    b = _delivered_brand(tmp_path)
    bucket = FakeBucket()
    cfg = {"kind": "s3", "endpoint": "https://example.test", "bucket": "x", "prefix": "dev"}
    deliver.to_s3("t_pilot", b, cfg, {}, store=bucket)
    current = json.loads(bucket.objects["dev/t_pilot/current.json"])
    assert "data_incidents.json" not in current["files"]          # an older Munim would refuse it there
    notes = json.loads(bucket.objects["dev/t_pilot/notes.json"])
    assert sorted(notes["files"]) == ["data_incidents.json"]
    sha = notes["files"]["data_incidents.json"]["sha256"]
    assert json.loads(bucket.objects[f"dev/t_pilot/objects/{sha}"])["incidents"][0]["id"] == "x"
    # an older Munim reads only the names it knows from notes.json: nothing of ours is among them
    assert not set(notes["files"]) & {"semantic_overlay.json", "business_context.md"}
    # a file that is not a JSON object is not delivered
    (b / "data_incidents.json").write_text("[1, 2]", encoding="utf-8")
    deliver.to_s3("t_pilot", b, cfg, {}, store=bucket)
    assert json.loads(bucket.objects["dev/t_pilot/notes.json"])["files"] == {}


def test_folder_delivery_copies_incidents_without_a_backup(tmp_path):
    from models.munim import deliver
    b = _delivered_brand(tmp_path)
    dest = tmp_path / "munim"
    deliver.to_folder("t_pilot", b, dest)
    (b / "data_incidents.json").write_text('{"version": 1, "brand_id": "t_pilot", "incidents": []}', encoding="utf-8")
    deliver.to_folder("t_pilot", b, dest)
    assert json.loads((dest / "t_pilot" / "data_incidents.json").read_text())["incidents"] == []
    assert not (dest / "t_pilot" / ".munim" / "overlay-backups").exists()


# -- marking an incident (internal endpoint) ----------------------------------------------------

def test_internal_endpoint_marks_only_this_tenants_incident(data_dir, monkeypatch):
    from fastapi.testclient import TestClient
    import main
    monkeypatch.setattr(main, "INTERNAL_TOKEN", "s3cret")
    a = incidents.upsert("t_a", _f(), now=NOW)
    b = incidents.upsert("t_b", _f(), now=NOW)            # the same id in another tenant
    assert a["id"] == b["id"]
    c = TestClient(main.app)
    body = {"tenantId": "t_a", "id": a["id"], "status": "confirmed", "cause": "partial pull (6 of 24 hours)"}
    assert c.post("/internal/incidents/status", json=body).status_code == 403
    h = {"x-internal-token": "s3cret"}
    r = c.post("/internal/incidents/status", json=body, headers=h)
    assert r.status_code == 200 and r.json()["incident"]["status"] == "confirmed"
    assert incidents.read("t_b")[0]["status"] == "suspected" and incidents.read("t_b")[0]["cause"] is None
    # an id t_c does not hold: 404, nothing written for t_c
    assert c.post("/internal/incidents/status", json={**body, "tenantId": "t_c"}, headers=h).status_code == 404
    assert incidents.read("t_c") == []
    assert c.post("/internal/incidents/status", json={**body, "status": "weird"}, headers=h).status_code == 400
    assert c.post("/internal/incidents/status", json={"tenantId": "t_a", "id": a["id"]}, headers=h).status_code == 400
    assert c.post("/internal/incidents/status", json={**body, "tenantId": "../t_a"}, headers=h).status_code in (400, 422, 500)
    listed = c.get("/internal/incidents", params={"tenant": "t_b"}, headers=h).json()
    assert listed["tenantId"] == "t_b" and [r["status"] for r in listed["incidents"]] == ["suspected"]
    # the detector keeps the person's verdict
    incidents.upsert("t_a", _f(status="suspected"), now=LATER)
    assert incidents.read("t_a")[0]["status"] == "confirmed"
