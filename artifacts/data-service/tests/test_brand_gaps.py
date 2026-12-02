"""Gaps the Shopify brand evaluation found, fixed in brand mode (MUNIM_BRAND_DIR) only.

d2c `Claude outputs/munim-brand-eval/report.md`:

1. Input metrics: a brand folder has no agg_stockout_day and no footfall rows.
   The frame tolerates both — avg bill, items per bill, new-SKU share and
   repeat-customer share compute; in-stock rate, footfall and store conversion
   are NOT_COMPUTABLE with an unblocker, never a 0 and never a 404.
2. Website sessions and conversion from Shopify's own session counts
   (native_session_funnel_hourly + orders), with the window clamped to the
   days the sessions cover (the table's, narrowed by capabilities.json's
   sessions_from..sessions_to) and the clamp echoed in meta.window.
3. days_of_cover with no window (or no sales at the stock-holding stores):
   NOT_COMPUTABLE, never a 500 from pd.Timestamp("None").

V3_DIR is fixed at import, so every brand case runs in a fresh process over a
small synthetic brand folder built here. Legacy is proved elsewhere and
unchanged: tests/test_goldens.py and the input-metrics tests run with no
MUNIM_BRAND_DIR.

    python -m pytest tests/test_brand_gaps.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent

ORDERS_FROM, LAST = date(2026, 8, 1), date(2026, 9, 20)       # 09-20 is a Sunday
SESSIONS_FROM_TABLE, SESSIONS_FROM_CAPS = date(2026, 9, 1), date(2026, 9, 5)
ORDER_HOURS = (9, 12, 18)                                   # three ₹1,000 orders a day
NEW_SKU_LAUNCH = date(2026, 9, 15)


def _days(a: date, b: date):
    return [a + timedelta(days=i) for i in range((b - a).days + 1)]


def _build(root: Path) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "short_name": "Acme",
        "timezone": "Asia/Kolkata", "source": "shopify",
        "stores": [{"id": "web", "name": "Online store", "type": "online"}],
    }), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "flags": {"has_sessions": True}, "metrics": {}, "tables": {},
        "sessions_from": SESSIONS_FROM_CAPS.isoformat(), "sessions_to": LAST.isoformat(), "sessions_days": 16,
    }), encoding="utf-8")

    days = _days(ORDERS_FROM, LAST)
    # 10 sessions, 2 cart sessions, 1 checkout session every hour, from 09-01.
    hours = [datetime(d.year, d.month, d.day, h) for d in _days(SESSIONS_FROM_TABLE, LAST) for h in range(24)]
    pd.DataFrame({
        "period_start": hours, "sessions": 10, "view_sessions": pd.array([None] * len(hours), dtype="Int64"),
        "sessions_with_cart_additions": 2, "sessions_that_reached_checkout": 1,
        "sessions_that_completed_checkout": 0, "segment_type": "overall", "segment_value": "overall",
        "shop_id": "t_acme",
    }).to_parquet(v3 / "native_session_funnel_hourly.parquet", index=False)

    lines = [{"order_id": f"o{d:%m%d}{h}", "sku_id": "A", "ordered_quantity": 2, "gross_sales_inr": 1000.0,
              "cogs_inr": 400.0, "discount_inr": 0.0, "net_sales_inr": 1000.0, "refunded_quantity": 0,
              "refund_value_inr": 0.0, "line_item_id": f"l{d:%m%d}{h}",
              "order_created_at": datetime(d.year, d.month, d.day, h), "order_date": d,
              "sales_channel": "online", "checkout_id": None, "client_id": None, "customer_id": "c1",
              "is_gift_card": False} for d in days for h in ORDER_HOURS]
    pd.DataFrame(lines).to_parquet(v3 / "fact_order_line.parquet", index=False)

    atd = []
    for d in days:
        for grain, sid in (("store", "web"), ("network", "NETWORK")):
            atd.append({"date": d, "net_sales_inr": 3000, "gross_sales_inr": 3000, "discount_inr": 0,
                        "cogs_inr": 1200, "units": 6, "bills": 3, "store_id": sid, "grain_level": grain})
    pd.DataFrame(atd).to_parquet(v3 / "agg_trading_day.parquet", index=False)

    ssd = []
    for d in days:
        new = d >= NEW_SKU_LAUNCH
        ssd.append({"date": d, "store_id": "web", "sku_id": "A", "units": 4 if new else 6,
                    "gross_sales_inr": 2000 if new else 3000, "discount_inr": 0,
                    "net_sales_inr": 2000 if new else 3000, "cogs_inr": 800})
        if new:
            ssd.append({"date": d, "store_id": "web", "sku_id": "B", "units": 2, "gross_sales_inr": 1000,
                        "discount_inr": 0, "net_sales_inr": 1000, "cogs_inr": 400})
    pd.DataFrame(ssd).to_parquet(v3 / "sales_sku_day.parquet", index=False)

    pd.DataFrame({"sku_id": ["A", "B"], "sku_name": ["Mug", "Cup"], "category": ["Mugs", "Mugs"],
                  "is_current": [True, True], "launch_date": [date(2026, 1, 1), NEW_SKU_LAUNCH],
                  "unit_cost": [200.0, 200.0]}).to_parquet(v3 / "dim_sku.parquet", index=False)
    pd.DataFrame({"store_id": ["web", "loc-1"], "store_name": ["Online store", "Warehouse"],
                  "store_type": ["online", "stocking"], "is_current": [True, True]}
                 ).to_parquet(v3 / "dim_store.parquet", index=False)
    pd.DataFrame({"customer_id": ["c1"] * len(days), "date": days, "sales": [3000] * len(days)}
                 ).to_parquet(v3 / "fact_customer_visit.parquet", index=False)
    pd.DataFrame({"customer_id": ["c1"], "first_purchase_date": [ORDERS_FROM]}
                 ).to_parquet(v3 / "dim_customer.parquet", index=False)
    # Written by the exporter with no rows: an online brand has no door counter.
    pd.DataFrame({"date": pd.Series(dtype="object"), "store_id": pd.Series(dtype="object"),
                  "hour": pd.Series(dtype="int64"), "bills": pd.Series(dtype="int64"),
                  "visitors": pd.Series(dtype="int64")}).to_parquet(v3 / "footfall.parquet", index=False)
    return root


_PROBE = r'''
import json, sys
from fastapi.testclient import TestClient
import main, metric_registry
from metrics import shopify_sessions

c = TestClient(main.app)
def metric(fn, dr=None, dims=None):
    body = {"spec": {"kind": "registry", "fn": fn}}
    if dr is not None: body["dateRange"] = dr
    if dims: body["dimension"] = dims
    r = c.post("/data/metric", json=body)
    return {"code": r.status_code, **r.json()}

out = {
  "inputs": {fn: metric(fn, {"lastNDays": 7}) for fn in
             ["avg_bill_value_v4", "items_per_bill", "new_sku_share_v4", "repeat_customer_share",
              "in_stock_rate", "footfall", "conversion_rate"]},
  "repeat_month": metric("repeat_customer_share", {"calendarMonths": 1}),
  "aov_week": metric("avg_bill_value_v4", {"lastNDays": 7}),
  "cover": [metric("days_of_cover"), metric("days_of_cover", {"lastNDays": 30})],
  "sessions7": metric("shopify_sessions", {"lastNDays": 7}),
  "sessions30": metric("shopify_sessions", {"lastNDays": 30}),
  "conv30": metric("shopify_website_conversion_rate", {"lastNDays": 30}),
  "cart30": metric("shopify_cart_to_purchase_rate", {"lastNDays": 30}),
  "checkout7": metric("shopify_checkout_sessions", {"lastNDays": 7}),
  "all": metric("shopify_sessions"),
  "august": metric("shopify_sessions", {"start": "2026-08-01", "end": "2026-08-31"}),
  "daily": metric("shopify_sessions", {"lastNDays": 2}, ["event_date"]),
  "by_device": metric("shopify_sessions", {"lastNDays": 2}, ["device_type"]),
  "band": shopify_sessions.stat_band(12),
  "band_http": c.get("/data/v3/web-flow/stat-band").json(),
}
print("@@" + json.dumps(out, default=str))
'''


@pytest.fixture(scope="module")
def probe(tmp_path_factory):
    root = _build(tmp_path_factory.mktemp("brand"))
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    line = next(l for l in r.stdout.splitlines() if l.startswith("@@"))
    return json.loads(line[2:])


# ── 1. input metrics ─────────────────────────────────────────────────────────

def test_trading_input_metrics_compute_without_agg_stockout_day(probe):
    i = probe["inputs"]
    # last 7 days 09-14..09-20: 21 bills, ₹21,000, 42 units; SKU B (launched 09-15) sells ₹1,000 a day on 6 of them.
    assert i["avg_bill_value_v4"]["status"] == "ok" and i["avg_bill_value_v4"]["value"] == pytest.approx(1000.0)
    assert i["items_per_bill"]["value"] == pytest.approx(2.0)
    assert i["new_sku_share_v4"]["value"] == pytest.approx(6000 / 21000 * 100)
    assert i["repeat_customer_share"]["value"] == pytest.approx(100.0)


@pytest.mark.parametrize("fn, unblocker", [
    ("in_stock_rate", "agg_stockout_day"),
    ("footfall", "door-counter"),
    ("conversion_rate", "door-counter"),
])
def test_missing_inputs_are_not_computable_with_an_unblocker(probe, fn, unblocker):
    r = probe["inputs"][fn]
    assert r["code"] == 200 and r["status"] == "NOT_COMPUTABLE"
    assert unblocker in r["unblockedBy"]


# ── 3. days_of_cover ─────────────────────────────────────────────────────────

def test_days_of_cover_is_not_computable_never_a_500(probe):
    for r in probe["cover"]:
        assert r["code"] == 200 and r["status"] == "NOT_COMPUTABLE"
        assert "stock-holding stores" in r["reason"]
        assert r["unblockedBy"] == "Sales recorded at the stores that hold the stock"


# ── 2. Shopify sessions ──────────────────────────────────────────────────────

def test_sessions_inside_the_coverage_are_not_clamped(probe):
    r = probe["sessions7"]
    assert r["value"] == 7 * 240
    assert r["meta"]["window"] == {"start": "2026-09-14", "end": "2026-09-20"}
    assert probe["checkout7"]["value"] == 7 * 24


def test_a_longer_window_is_clamped_to_the_capabilities_coverage(probe):
    # The table starts 09-01, capabilities.json says 09-05: the narrower one wins.
    r = probe["sessions30"]
    assert r["value"] == 16 * 240
    assert r["meta"]["window"] == {
        "start": "2026-09-05", "end": "2026-09-20", "clampedToCoverage": True,
        "requestedStart": "2026-08-22", "requestedEnd": "2026-09-20",
        "coverageFrom": "2026-09-05", "coverageTo": "2026-09-20",
    }


def test_conversion_divides_orders_by_sessions_over_the_same_days(probe):
    # 16 covered days × 3 orders ÷ 16 × 240 sessions — never 30 days of orders over 16 days of sessions.
    assert probe["conv30"]["value"] == pytest.approx(48 / 3840 * 100)
    assert probe["conv30"]["meta"]["window"]["clampedToCoverage"] is True
    assert probe["cart30"]["value"] == pytest.approx(48 / (16 * 48) * 100)


def test_no_window_is_the_whole_coverage_and_says_so(probe):
    r = probe["all"]
    assert r["value"] == 16 * 240
    assert r["meta"]["window"] == {"start": "2026-09-05", "end": "2026-09-20",
                                   "coverageFrom": "2026-09-05", "coverageTo": "2026-09-20"}


def test_a_window_outside_the_coverage_is_not_computable(probe):
    r = probe["august"]
    assert r["status"] == "NOT_COMPUTABLE"
    assert "2026-09-05 to 2026-09-20" in r["reason"]
    assert "Shopify" in r["unblockedBy"]


def test_daily_series_and_refused_slices(probe):
    assert probe["daily"]["series"] == [{"event_date": "2026-09-19", "value": 240.0},
                                        {"event_date": "2026-09-20", "value": 240.0}]
    assert probe["by_device"]["status"] == "NOT_COMPUTABLE"


def test_web_flow_stat_band_reads_shopify_sessions(probe):
    b = probe["band"]
    assert b["source"] == "shopify_sessions" and b["siteHealth"] is None
    assert b["date"] == "2026-09-20" and b["weekday"] == "Sunday" and b["hour"] == 12
    # Through 12:00: 13 hours × 10 sessions, the 09:00 and 12:00 orders.
    assert b["metrics"]["sessions"] == {"actual": 130.0, "baseline": 130.0}
    assert b["metrics"]["orders"] == {"actual": 2.0, "baseline": 2.0}
    assert b["metrics"]["net_sales"]["actual"] == 2000.0
    assert b["metrics"]["website_conversion_rate"]["actual"] == pytest.approx(2 / 130 * 100)
    assert b["metrics"]["online_aov"]["actual"] == pytest.approx(1000.0)
    # Baseline Sundays inside the coverage only (09-05 onward).
    assert b["coverage"]["baselineDays"] == ["2026-09-06", "2026-09-13"]
    assert probe["band_http"]["source"] == "shopify_sessions"


_PROBE_NO_CUSTOMERS = r'''
import json
from fastapi.testclient import TestClient
import main
c = TestClient(main.app)
out = {fn: c.post("/data/metric", json={"spec": {"kind": "registry", "fn": fn}, "dateRange": {"lastNDays": 7}}).json()
       for fn in ["avg_bill_value_v4", "repeat_customer_share"]}
print("@@" + json.dumps(out, default=str))
'''


def test_orders_without_customer_ids_still_feed_the_trading_inputs(tmp_path):
    root = _build(tmp_path / "brand")
    pd.DataFrame({"customer_id": pd.Series(dtype="object"), "date": pd.Series(dtype="object"),
                  "sales": pd.Series(dtype="int64")}).to_parquet(root / "v3" / "fact_customer_visit.parquet", index=False)
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR", "DATA_V3_DIR")}
    env.update({"MUNIM_BRAND_DIR": str(root), "PYTHONIOENCODING": "utf-8"})
    r = subprocess.run([sys.executable, "-c", _PROBE_NO_CUSTOMERS], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    out = json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])
    assert out["avg_bill_value_v4"]["value"] == pytest.approx(1000.0)
    assert out["repeat_customer_share"]["status"] == "NOT_COMPUTABLE"
    assert "Customer ids" in out["repeat_customer_share"]["unblockedBy"]


# ── 1b. input metrics over a calendar window (2-Oct, brand re-run) ───────────

def test_an_input_metric_computes_a_calendar_month_and_says_which(probe):
    # A calendar month used to fall through to the trailing-7-day default and
    # come back labelled as the month. It is now computed over the month and
    # the window it covered is echoed for the label.
    r = probe["repeat_month"]
    # c1 buys daily from 08-01 (its first ever): 30 of August's 31 visits are repeat.
    assert r["status"] == "ok" and r["value"] == pytest.approx(30 / 31 * 100)
    assert r["meta"]["window"] == {"start": "2026-08-01", "end": "2026-08-31"}


def test_a_plain_trailing_window_is_unchanged(probe):
    r = probe["aov_week"]
    assert r["value"] == pytest.approx(1000.0)
    assert r["meta"]["window"] is None  # echoed exactly as before
