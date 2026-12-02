"""Freshness (d2c brand contract §1 "freshness"): unsynced time is never ₹0.

d2c writes `freshness` into the brand's capabilities.json on every refresh:
`data_through` is the instant up to which the sales are complete. brand.py reads
it (re-read when the file changes); hourly/today and products/status cut at the
hours that have BOTH happened and been synced, and mark an hour that happened
after data_through `unsynced` (actual None, not 0).

No capabilities.json, or one without the block, is today's behaviour exactly:
the legacy cases below assert the old response shape.

V3_DIR is fixed at import, so the endpoint cases run in a fresh process over a
small synthetic brand folder.

    python -m pytest tests/test_brand_freshness.py -q
"""
import json
import os
import subprocess
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))

import brand  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")
BRAND = {"version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "short_name": "Acme",
         "timezone": "Asia/Kolkata", "source": "shopify",
         "stores": [{"id": "web", "name": "Online store", "type": "online"}]}


def _caps(data_through: "str | None") -> dict:
    doc = {"version": 1, "brand_id": "t_acme", "flags": {}, "metrics": {}, "tables": {}}
    if data_through:
        doc["freshness"] = {"version": 1, "timezone": "Asia/Kolkata", "data_through": data_through,
                            "last_day": "2026-09-20", "last_sync_at": "2026-09-21T03:23:09Z",
                            "sources": {"shopify/orders": {"lastPullAt": "2026-09-21T03:23:09Z",
                                                           "dataThrough": data_through}}}
    return doc


@pytest.fixture
def brand_dir(tmp_path, monkeypatch):
    (tmp_path / "v3").mkdir()
    (tmp_path / "brand.json").write_text(json.dumps(BRAND), encoding="utf-8")
    monkeypatch.setenv("MUNIM_BRAND_DIR", str(tmp_path))
    brand.reset_cache()
    yield tmp_path
    brand.reset_cache()


# ── brand.freshness() ─────────────────────────────────────────────────────────

def test_legacy_has_no_freshness(monkeypatch):
    monkeypatch.delenv("MUNIM_BRAND_DIR", raising=False)
    brand.reset_cache()
    assert brand.freshness() is None


def test_no_file_or_no_block_is_todays_behaviour(brand_dir):
    assert brand.freshness() is None                         # no capabilities.json
    (brand_dir / "capabilities.json").write_text(json.dumps(_caps(None)), encoding="utf-8")
    assert brand.freshness() is None                         # an older exporter: no block
    (brand_dir / "capabilities.json").write_text('{"freshness": {"data_through": "not a date"}}', encoding="utf-8")
    assert brand.freshness() is None                         # unreadable block: never a crash


def test_freshness_reads_and_follows_a_refresh(brand_dir):
    caps = brand_dir / "capabilities.json"
    caps.write_text(json.dumps(_caps("2026-09-21T00:00:00+05:30")), encoding="utf-8")
    f = brand.freshness()
    assert f.data_through == datetime(2026, 9, 21, tzinfo=IST) and f.last_day == "2026-09-20"
    assert f.as_of() == {"dataThrough": "2026-09-21T00:00:00+05:30", "lastDay": "2026-09-20",
                         "lastSyncAt": "2026-09-21T03:23:09Z", "timezone": "Asia/Kolkata"}
    # a refresh replaces the file: picked up without a restart
    time.sleep(0.01)
    caps.write_text(json.dumps(_caps("2026-09-22T00:00:00+05:30")), encoding="utf-8")
    os.utime(caps, ns=(time.time_ns(), time.time_ns() + 1_000_000))
    assert brand.freshness().data_through == datetime(2026, 9, 22, tzinfo=IST)


def test_synced_and_happened_hours():
    f = brand.Freshness(data_through=datetime(2026, 9, 20, 14, 0, tzinfo=IST), last_day="2026-09-19",
                        last_sync_at=None, timezone="Asia/Kolkata")
    assert f.synced_hours("2026-09-19") == 24
    assert f.synced_hours("2026-09-20") == 14
    assert f.synced_hours("2026-09-21") == 0
    now = datetime(2026, 9, 20, 18, 30, tzinfo=IST)
    assert f.happened_hours("2026-09-19", now) == 24
    assert f.happened_hours("2026-09-20", now) == 18
    assert f.happened_hours("2026-09-21", now) == 0
    assert f.unsynced_from(now) == "2026-09-20T14:00:00+05:30"
    assert f.unsynced_from(datetime(2026, 9, 20, 13, 0, tzinfo=IST)) is None


# ── hourly/today and products/status over a brand folder ──────────────────────

def _build(root: Path, last: date, data_through: "str | None") -> None:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps(BRAND), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps(_caps(data_through)), encoding="utf-8")
    days = [last - timedelta(days=i) for i in range(70)][::-1]
    hour_rows, day_rows, fc_rows = [], [], []
    for d in days:
        for h in range(24):
            hour_rows.append({"date": d, "hour": h, "store_id": "web", "grain_level": "store",
                              "net_sales_inr": 1000.0, "bills": 1})
        day_rows.append({"date": d, "store_id": "web", "grain_level": "store", "net_sales_inr": 24000,
                         "forecast_net_sales_inr": 24000.0})
        fc_rows.append({"date": d, "store_id": "web", "forecast_units": 24.0, "lower_80_units": 20.0,
                        "upper_80_units": 28.0})
    pd.DataFrame(hour_rows).to_parquet(v3 / "agg_trading_hour.parquet", index=False)
    pd.DataFrame(day_rows).to_parquet(v3 / "agg_trading_day.parquet", index=False)
    pd.DataFrame(fc_rows).to_parquet(v3 / "forecast_store_day.parquet", index=False)
    pd.DataFrame([{"store_sk": 1, "store_id": "web", "store_name": "Online store", "store_type": "online",
                   "is_current": True}]).to_parquet(v3 / "dim_store.parquet", index=False)


_PROBE = """
import json, sys
sys.path.insert(0, %r)
import v3
r = v3.v3_hourly_today(now_hour=%d)
all_ = r["channels"]["all"]
print(json.dumps({k: r.get(k) for k in ("date", "nowHour", "asOf", "dayComplete", "requestedHour", "notSyncedFrom")}
                 | {"actual": [h["actual"] for h in all_["hours"]],
                    "unsynced": [h.get("unsynced") for h in all_["hours"]],
                    "soldSoFar": all_["soldSoFar"]}, default=str))
"""


def _hourly(root: Path, now_hour: int) -> dict:
    env = {**os.environ, "MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"}
    out = subprocess.run([sys.executable, "-c", _PROBE % (str(_SERVICE), now_hour)], cwd=_SERVICE, env=env,
                         capture_output=True, text=True, timeout=300)
    assert out.returncode == 0, out.stderr[-3000:]
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_a_synced_past_day_is_shown_whole_not_cut_at_the_wall_clock(tmp_path):
    """The usual brand case: the export holds complete days, the latest is yesterday,
    and it is 03:00 now. Before: the day was cut at 03:00, so it read ~₹3,000 'so far'.
    Now: the day happened and is synced in full — 24 hours of actuals."""
    _build(tmp_path, date(2026, 9, 20), "2026-09-21T00:00:00+05:30")
    r = _hourly(tmp_path, 3)
    assert r["nowHour"] == 24 and r["dayComplete"] is True and r["requestedHour"] == 3
    assert r["asOf"]["dataThrough"] == "2026-09-21T00:00:00+05:30"
    assert all(a == 1000.0 for a in r["actual"]) and not any(r["unsynced"])
    assert r["soldSoFar"] == 24000.0


def test_without_freshness_the_response_is_unchanged(tmp_path):
    _build(tmp_path, date(2026, 9, 20), None)
    r = _hourly(tmp_path, 3)
    assert r["nowHour"] == 3 and r["asOf"] is None and r["dayComplete"] is None
    assert r["actual"][:3] == [1000.0] * 3 and r["actual"][3:] == [None] * 21
    assert r["unsynced"] == [None] * 24                      # no `unsynced` key at all
    assert r["soldSoFar"] == 3000.0


def test_hours_after_data_through_are_unsynced_never_zero(tmp_path):
    """A part day in the data (synced to 10:00), 23:00 on the same day: 10:00-22:00
    happened but are not synced — None and `unsynced`, never ₹0."""
    today = datetime.now(IST).date()
    _build(tmp_path, today, datetime(today.year, today.month, today.day, 10, tzinfo=IST).isoformat())
    r = _hourly(tmp_path, 23)
    assert r["nowHour"] == 10 and r["dayComplete"] is False
    assert r["actual"][:10] == [1000.0] * 10 and r["actual"][10:] == [None] * 14
    assert r["unsynced"][:10] == [False] * 10
    assert r["unsynced"][10:23] == [True] * 13 and r["unsynced"][23] is False   # 23:00 is in progress
    assert r["soldSoFar"] == 10000.0
