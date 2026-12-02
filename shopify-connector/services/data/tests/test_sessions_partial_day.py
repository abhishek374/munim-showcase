"""A partial day must never stick in the hourly sessions (PilotStore, 9-Oct-2026).

ShopifyQL labels a shop-local hour by its UTC instant: an IST store's 00:00 hour reads
"previous day 18:30Z". Read as local, every query for days [lo, hi] also returned hours
18-23 of lo - 1, and the latest run "owned" lo - 1 with 6 of its 24 hours (30 Sep and 1 Oct
kept 898 and 821 of 6,564 and 7,549 sessions). These tests pin the three guards: hours are
converted to the shop's day, a run owns only the days it marked, and the partition read the
old way is re-read in full by the next routine sync."""
import dataclasses
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import duckdb
import pytest

import sync
from connectors.base import Creds
from connectors.shopify import fixture, normalise, shopifyql
from connectors.shopify.connector import ShopifyConnector
from connectors.shopify.fixture import FIXTURE_SHOP, FIXTURE_TOKEN, FixtureTransport
from tenancy import canonical_path, sql_path

NOW = datetime(2026, 9, 21, 6, 0, tzinfo=timezone.utc)          # 11:30 IST, 21 Sep
CREDS = Creds(account_ref=FIXTURE_SHOP, secret=FIXTURE_TOKEN)
IST = ZoneInfo("Asia/Kolkata")


@pytest.fixture()
def transport(monkeypatch):
    t = FixtureTransport()
    monkeypatch.setitem(sync.CONNECTORS, "shopify", ShopifyConnector(fixture=t))
    return t


def _hours(tenant="t_demo"):
    """{day: (hours, sessions)} from canonical sessions_hourly."""
    path = sql_path(canonical_path(tenant, "sessions_hourly"))
    rows = duckdb.sql(f"SELECT day::VARCHAR, count(DISTINCT hour), sum(sessions) FROM read_parquet('{path}') "
                      "GROUP BY 1 ORDER BY 1").fetchall()
    return {d: (n, s) for d, n, s in rows}


def _expected(day: str) -> int:
    return sum(h[0] for h in fixture.fixture_sessions()[day]["hourly"])


def test_hour_labels_are_instants_read_in_the_shop_timezone():
    assert shopifyql._day_hour("2026-09-29T18:30:00Z", IST) == ("2026-09-30", 0)
    assert shopifyql._day_hour("2026-09-30T17:30:00Z", IST) == ("2026-09-30", 23)
    assert shopifyql._day_hour("2026-09-29T18:30:00", IST) == ("2026-09-30", 0)          # no offset: UTC
    assert shopifyql._day_hour("2026-09-30T00:00:00+05:30", IST) == ("2026-09-30", 0)
    assert shopifyql._day_hour("2026-09-30", IST) == ("2026-09-30", None)                # a day label as written
    assert shopifyql._day_hour("2026-09-29T18:30:00Z") == ("2026-09-29", 18)             # the old, naive reading
    assert shopifyql.hours_in_day(date(2026, 9, 30), IST) == 24
    assert shopifyql.hours_in_day(date(2026, 3, 8), ZoneInfo("America/New_York")) == 23


def test_every_past_day_keeps_all_its_hours_across_regular_and_live_pulls(data_dir, transport):
    """The PilotStore sequence: a backfill, a live pull (yesterday + today), then routine pulls
    whose windows start a day later each time. No day before today loses an hour."""
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=NOW + timedelta(hours=1), live=True)
    cursor = first["newCursor"]
    for hours in (6, 12):
        cursor = sync.run_pull("t_demo", "shopify", "sessions", CREDS, cursor, now=NOW + timedelta(hours=hours))["newCursor"]
    got = _hours()
    today = NOW.astimezone(IST).date().isoformat()
    assert min(got) == "2026-06-24"                                  # no stray day before the backfill depth
    for day, (n, sessions) in got.items():
        if day < today:
            assert n == 24, day
            assert sessions == _expected(day), day                    # the shop's local hours, not UTC ones


def test_a_run_owns_only_the_days_it_marked(data_dir):
    """Defence in depth in the window rule: a run that landed a row for a day it did not read
    (no `_marker`) never takes that day from the run that read it in full."""
    con = duckdb.connect()
    con.execute("CREATE TABLE raw_sessions (_run_id VARCHAR, _pulled_at VARCHAR, _cursor_value VARCHAR, "
                "source_id VARCHAR, payload VARCHAR, filename VARCHAR, file_row_number BIGINT)")
    n = iter(range(10_000))

    def put(run, day, key, payload):                                 # filename/row as sync's raw view has them
        con.execute("INSERT INTO raw_sessions VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [run, run, day, key, '{"_window":"hours","day":"%s"%s}' % (day, payload), f"run={run}.parquet", next(n)])

    put("r1", "2026-09-30", "hours|marker", ',"_marker":true')
    for h in range(24):
        put("r1", "2026-09-30", f"hours|2026-09-30|{h:02d}", f',"hour":{h},"sessions":10')
    put("r2", "2026-10-01", "hours|marker", ',"_marker":true')
    for h in range(18, 24):                                          # r2's stray rows for 30 Sep
        put("r2", "2026-09-30", f"hours|2026-09-30|{h:02d}", f',"hour":{h},"sessions":1')
    put("r2", "2026-10-01", "hours|2026-10-01|00", ',"hour":0,"sessions":5')
    put("r3", "2026-10-02", "x|2026-10-02", ',"sessions":7')         # no run ever marked 2 Oct: kept
    rows = con.execute(f"WITH latest AS ({normalise.latest('sessions', 'window', 'Asia/Kolkata')}) "
                       "SELECT _cursor_value, _run_id, count(*), sum(CAST(json_extract(p, '$.sessions') AS INT)) "
                       "FROM latest GROUP BY 1, 2 ORDER BY 1").fetchall()
    assert rows == [("2026-09-30", "r1", 24, 240), ("2026-10-01", "r2", 1, 5), ("2026-10-02", "r3", 1, 7)]


def test_rows_outside_the_days_read_are_dropped_and_short_days_noted(monkeypatch):
    real = fixture.answer_shopifyql

    def shopify(q, unknown=frozenset()):
        out = real(q, unknown)
        if "TIMESERIES hour" in q:
            rows = out["tableData"]["rows"]
            rows.append({**rows[0], "hour": "2026-09-01T10:00:00Z"})      # a day nobody asked for
            out["tableData"]["rows"] = [r for r in rows if not r["hour"].startswith("2026-09-15T0")]
        return out

    monkeypatch.setattr(fixture, "answer_shopifyql", shopify)
    p = next(x for x in shopifyql.PARTITIONS if x.name == "hours")
    got = list(shopifyql.pull_partition(FixtureTransport(), CREDS, p, date(2026, 9, 14), date(2026, 9, 20), tz="Asia/Kolkata"))
    days = {r["day"] for g in got for r in g.records}
    assert days == {f"2026-09-{d}" for d in range(14, 21)}
    notes = {k: v for g in got for k, v in g.notes.items()}
    assert "1 row(s)" in notes["sessions.hours.outside"]
    # 15 Sep 00:00-09:59 UTC are IST 15 Sep 05:30-15:30: ten of its hours missing
    assert "2026-09-15 (14 of 24 hours)" in notes["sessions.hours.incomplete"]


def test_today_is_not_called_incomplete(monkeypatch):
    p = next(x for x in shopifyql.PARTITIONS if x.name == "hours")
    got = list(shopifyql.pull_partition(FixtureTransport(), CREDS, p, date(2026, 9, 20), date(2026, 9, 21), tz="Asia/Kolkata"))
    assert not any("incomplete" in k for g in got for k in g.notes)


def test_hours_read_the_old_way_are_replaced_by_a_full_reread(data_dir, transport, monkeypatch):
    """Prod raw holds the partition under its old name, with UTC hours. It is ignored, and the
    next routine sync reads the renamed partition's full depth (90 days), not just 3 days."""
    new = shopifyql.PARTITIONS
    old = [dataclasses.replace(p, name="hourly") if p.name == "hours" else p for p in new]
    monkeypatch.setattr(shopifyql, "PARTITIONS", old)
    first = sync.run_pull("t_demo", "shopify", "sessions", CREDS, None, now=NOW)
    assert not canonical_path("t_demo", "sessions_hourly").exists() or _hours() == {}
    monkeypatch.setattr(shopifyql, "PARTITIONS", new)
    again = sync.run_pull("t_demo", "shopify", "sessions", CREDS, first["newCursor"], now=NOW + timedelta(hours=6))
    assert again["since"] == "2026-09-18T06:00:00Z"
    got = _hours()
    assert min(got) == "2026-06-24" and all(n == 24 for d, (n, _) in got.items() if d < "2026-09-21")
