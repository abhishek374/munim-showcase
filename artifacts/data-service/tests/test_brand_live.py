"""Live (d2c munim-export.md "Live"): today's part day, hourly, on the live surfaces only.

d2c writes `freshness.live` into capabilities.json and v3/live_sales_hourly.parquet
(+ live_session_funnel_hourly.parquet) beside the settled export: the hours from
`data_through` up to (not including) `live.through`, a whole hour. brand.py reads the block;
hourly/today and the Web Flow stat band play the live day as "today", cut at the hours the
slice covers; every settled table still ends at `data_through`. An hour after the live edge
is `unsynced`, never ₹0.

The endpoint cases run in a fresh process over small synthetic brand folders (V3_DIR is
fixed at import), built by the freshness and brand-gaps tests' own builders.

    python -m pytest tests/test_brand_live.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import brand  # noqa: E402
from test_brand_freshness import _build as build_hourly  # noqa: E402
from test_brand_gaps import _build as build_sessions  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")


def _with_live(root: Path, *, data_through: str, last_day: str, through: str, sessions_through: "str | None" = None):
    caps_path = root / "capabilities.json"
    caps = json.loads(caps_path.read_text(encoding="utf-8"))
    sources = {"shopify/orders": {"pulledAt": "x", "through": through}}
    if sessions_through:
        sources["shopify/sessions"] = {"pulledAt": "x", "through": sessions_through}
    caps["freshness"] = {"version": 1, "timezone": "Asia/Kolkata", "data_through": data_through,
                         "last_day": last_day, "last_sync_at": "2026-09-21T04:40:00Z",
                         "live": {"version": 1, "day": through[:10], "from": data_through, "through": through,
                                  "sources": sources}}
    caps_path.write_text(json.dumps(caps), encoding="utf-8")


def _live_sales(root: Path, day: date, hours, value: float) -> None:
    pd.DataFrame({
        "period_start": [datetime(day.year, day.month, day.day, h) for h in hours],
        "orders": 1, "ordered_quantity": 2, "gross_sales_inr": value, "discount_inr": 0.0,
        "net_sales_inr": value, "sales_channel": "online", "store_id": "web",
    }).to_parquet(root / "v3" / "live_sales_hourly.parquet", index=False)


def _run(root: Path, code: str) -> dict:
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", code], cwd=str(_SERVICE), env=env, capture_output=True,
                       text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


# ── brand.freshness() ─────────────────────────────────────────────────────────

def test_live_block_extends_the_synced_edge_only():
    settled = datetime(2026, 9, 21, tzinfo=IST)
    through, day = brand._live({"through": "2026-09-21T10:00:00+05:30"}, settled, "Asia/Kolkata")
    assert through == datetime(2026, 9, 21, 10, tzinfo=IST) and day == "2026-09-21"
    assert brand._live({"through": "2026-09-21T00:00:00+05:30"}, settled, "Asia/Kolkata") == (None, None)
    assert brand._live({"through": "nonsense"}, settled, "Asia/Kolkata") == (None, None)
    assert brand._live(None, settled, "Asia/Kolkata") == (None, None)
    # through 00:00 the next day: the slice reaches the whole of the 21st
    assert brand._live({"through": "2026-09-22T00:00:00+05:30"}, settled, "Asia/Kolkata")[1] == "2026-09-21"

    f = brand.Freshness(data_through=settled, last_day="2026-09-20", last_sync_at=None, timezone="Asia/Kolkata",
                        live_through=through, live_day=day)
    assert f.synced_hours("2026-09-21") == 0 and f.live_hours("2026-09-21") == 10
    assert f.live_hours("2026-09-20") == 24 and f.live_hours("2026-09-22") == 0
    assert f.unsynced_from(datetime(2026, 9, 21, 15, tzinfo=IST)) == "2026-09-21T10:00:00+05:30"
    assert f.unsynced_from(datetime(2026, 9, 21, 9, tzinfo=IST)) is None
    assert f.as_of()["liveThrough"] == "2026-09-21T10:00:00+05:30" and f.as_of()["liveDay"] == "2026-09-21"
    plain = brand.Freshness(data_through=settled, last_day="2026-09-20", last_sync_at=None, timezone="Asia/Kolkata")
    assert "liveThrough" not in plain.as_of() and plain.live_hours("2026-09-21") == plain.synced_hours("2026-09-21")


# ── hourly/today ──────────────────────────────────────────────────────────────

_HOURLY = """
import json, v3
r = v3.v3_hourly_today(now_hour=23)
a = r["channels"]["all"]
print("@@" + json.dumps({k: r.get(k) for k in ("date", "nowHour", "asOf", "dayComplete", "notSyncedFrom", "live")}
                        | {"actual": [h["actual"] for h in a["hours"]], "unsynced": [h.get("unsynced") for h in a["hours"]],
                           "soldSoFar": a["soldSoFar"], "yesterdaySoFar": a["yesterdaySoFar"], "plan": a["plan"],
                           "expectedByNow": a["expectedByNow"], "index": a["index"]}, default=str))
"""


def _hourly_brand(root: Path) -> Path:
    build_hourly(root, date(2026, 9, 20), "2026-09-21T00:00:00+05:30")
    # the derived forecast carries the day's net sales plan, and runs past the settled data
    days = pd.date_range("2026-07-13", "2026-10-20").date
    pd.DataFrame({"date": days, "store_id": "web", "forecast_units": 24.0, "lower_80_units": 20.0,
                  "upper_80_units": 28.0, "forecast_net_sales_inr": 24000.0}
                 ).to_parquet(root / "v3" / "forecast_store_day.parquet", index=False)
    return root


def test_hourly_today_plays_the_live_day_cut_at_the_live_edge(tmp_path):
    """Settled to 20 Sep (₹1,000 an hour), live to 21 Sep 10:00 (₹500 an hour): today is the
    21st, cut at 10:00; later hours are unsynced (None), never ₹0; yesterday's same hours
    and the forecast's plan for the 21st are the yardsticks."""
    root = _hourly_brand(tmp_path)
    _live_sales(root, date(2026, 9, 21), range(10), 500.0)
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T10:00:00+05:30")
    r = _run(root, _HOURLY)
    assert r["date"] == "2026-09-21" and r["nowHour"] == 10 and r["dayComplete"] is False
    assert r["live"] == {"day": "2026-09-21", "through": "2026-09-21T10:00:00+05:30"}
    assert r["asOf"]["liveThrough"] == "2026-09-21T10:00:00+05:30"
    assert r["asOf"]["dataThrough"] == "2026-09-21T00:00:00+05:30"      # the settled edge is unchanged
    assert r["actual"][:10] == [500.0] * 10 and r["actual"][10:] == [None] * 14
    assert r["unsynced"][:10] == [False] * 10 and r["unsynced"][10:] == [True] * 14
    assert r["soldSoFar"] == 5000.0 and r["yesterdaySoFar"] == 10000.0
    assert r["plan"] == 24000.0 and r["expectedByNow"] == pytest.approx(10000.0)
    assert r["index"] == pytest.approx(0.5)
    assert r["notSyncedFrom"] == "2026-09-21T10:00:00+05:30"


def test_an_hour_with_no_live_row_before_the_edge_is_a_real_zero(tmp_path):
    root = _hourly_brand(tmp_path)
    _live_sales(root, date(2026, 9, 21), [0, 2], 500.0)            # nothing sold at 01:00
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T03:00:00+05:30")
    r = _run(root, _HOURLY)
    assert r["nowHour"] == 3 and r["actual"][:3] == [500.0, 0.0, 500.0] and r["actual"][3] is None


def test_without_the_live_file_or_a_usable_block_it_is_the_settled_day(tmp_path):
    root = _hourly_brand(tmp_path)
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T10:00:00+05:30")                 # block, but no file
    r = _run(root, _HOURLY)
    assert r["date"] == "2026-09-20" and r["nowHour"] == 24 and r["live"] is None
    _live_sales(root, date(2026, 9, 21), range(10), 500.0)
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T00:00:00+05:30")                 # file, but no hour after the edge
    r = _run(root, _HOURLY)
    assert r["date"] == "2026-09-20" and r["live"] is None and "liveThrough" not in r["asOf"]


# ── the Web Flow stat band (Web Live Watch) ───────────────────────────────────

_BAND = """
import json
from metrics import shopify_sessions
print("@@" + json.dumps(shopify_sessions.stat_band(15), default=str))
"""


def test_stat_band_reads_the_live_day_against_the_same_hours_of_earlier_weekdays(tmp_path):
    """Settled sessions end Sunday 20 Sep (10 an hour; orders at 09, 12, 18). Live: Monday
    21 Sep, sessions 20 an hour to 10:00, one ₹1,500 order at 09:00. The band is cut at the
    live edge (10 whole hours, not the wall clock's 15), against the same hours of Mondays
    7 and 14 Sep."""
    root = build_sessions(tmp_path / "brand")
    d = date(2026, 9, 21)
    hours = [datetime(d.year, d.month, d.day, h) for h in range(10)]
    pd.DataFrame({
        "period_start": hours, "sessions": 20, "view_sessions": pd.array([None] * 10, dtype="Int64"),
        "sessions_with_cart_additions": 4, "sessions_that_reached_checkout": 2,
        "sessions_that_completed_checkout": 0, "segment_type": "overall", "segment_value": "overall",
        "shop_id": "t_acme",
    }).to_parquet(root / "v3" / "live_session_funnel_hourly.parquet", index=False)
    _live_sales(root, d, [9], 1500.0)
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T10:00:00+05:30", sessions_through="2026-09-21T10:00:00+05:30")
    b = _run(root, _BAND)
    assert b["date"] == "2026-09-21" and b["weekday"] == "Monday" and b["hour"] == 10
    assert b["live"] == {"day": "2026-09-21", "through": "2026-09-21T10:00:00+05:30"}
    assert b["metrics"]["sessions"] == {"actual": 200.0, "baseline": 100.0}
    assert b["metrics"]["orders"] == {"actual": 1.0, "baseline": 1.0}
    assert b["metrics"]["net_sales"] == {"actual": 1500.0, "baseline": 1000.0}
    assert b["coverage"]["baselineDays"] == ["2026-09-07", "2026-09-14"]


def test_stat_band_without_live_sessions_is_unchanged(tmp_path):
    root = build_sessions(tmp_path / "brand")
    _live_sales(root, date(2026, 9, 21), [9], 1500.0)              # sales only: no live sessions
    _with_live(root, data_through="2026-09-21T00:00:00+05:30", last_day="2026-09-20",
               through="2026-09-21T10:00:00+05:30")
    b = _run(root, _BAND)
    assert b["date"] == "2026-09-20" and b["hour"] == 15 and "live" not in b
