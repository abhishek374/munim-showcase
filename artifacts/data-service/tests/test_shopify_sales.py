"""Shopify-comparable metrics (metrics/shopify_sales.py, 4-Oct-2026) on a hand-built brand
folder — the golden for each registry function: every expected number below is worked out
by hand from the rows in `_build`.

V3_DIR is fixed at import, so the brand folder runs in a fresh process.

    python -m pytest tests/test_shopify_sales.py -q
"""
import json
import os
import subprocess
import sys
from datetime import date, datetime
from pathlib import Path

import pandas as pd
import pytest

_SERVICE = Path(__file__).resolve().parent.parent
D = date.fromisoformat

# order, day, customer, channel, payment, gross, discount, net, shipping, tax
ORDERS = [
    ("o5", "2026-08-20", "c3", "Online Store", "prepaid", 400.0, 0.0, 400.0, 40.0, 72.0),
    ("o1", "2026-09-01", "c1", "Online Store", "prepaid", 1000.0, 100.0, 900.0, 50.0, 162.0),
    ("o2", "2026-09-05", "c2", "GoKwik checkout", "cod", 500.0, 0.0, 500.0, 0.0, 90.0),
    ("o3", "2026-09-12", "c1", "GoKwik checkout", "prepaid", 2000.0, 200.0, 1800.0, 0.0, 324.0),
    ("o4", "2026-09-20", None, "Online Store", "prepaid", 300.0, 0.0, 300.0, 40.0, 54.0),
]
# order, sku, qty, net, cogs
LINES = [("o5", "s2", 2, 400.0, None), ("o1", "s1", 2, 900.0, 300.0), ("o2", "s2", 1, 500.0, None),
         ("o3", "s1", 4, 1800.0, 600.0), ("o4", "s3", 1, 300.0, None)]
# return, order, sku, day, qty, value, tax, reason_code, reason_detail
RETURNS = [("r2", "o5", "s2", "2026-08-25", 2, 400.0, 72.0, "size_issue", "size-too-small"),
           ("r1", "o1", "s1", "2026-09-15", 1, 450.0, 81.0, "other", None),
           # GoKwik refunded o2 itself (tag Refund_credited): the whole order, dated on its update
           ("gk-o2", "o2", "s2", "2026-09-18", 1, 500.0, 90.0, "other", None)]
# order, day, type, code
CODES = [("o5", "2026-08-20", "code", "AUG"), ("o1", "2026-09-01", "code", "SAVE10"),
         ("o3", "2026-09-12", "code", "save10"), ("o3", "2026-09-12", "code", "NEW200"),
         ("o2", "2026-09-05", "manual", None)]
SEPT = {"start": "2026-09-01", "end": "2026-09-20"}


def _build(root: Path) -> Path:
    v3 = root / "v3"
    v3.mkdir(parents=True)
    (root / "brand.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "display_name": "Acme Gifts", "source": "shopify",
        "stores": [{"id": "web", "name": "Online store", "type": "online"}]}), encoding="utf-8")
    (root / "capabilities.json").write_text(json.dumps({
        "version": 1, "brand_id": "t_acme", "flags": {"has_customer_ids": True}, "metrics": {}, "tables": {},
        "freshness": {"version": 1, "data_through": "2026-09-21T00:00:00+05:30", "last_day": "2026-09-20",
                      "timezone": "Asia/Kolkata", "settling_from": "2026-09-10"}}), encoding="utf-8")
    pd.DataFrame([{
        "order_id": o, "order_date": D(d), "order_created_at": datetime.fromisoformat(d + "T10:00:00"),
        "customer_id": c, "sales_channel": ch, "payment_method": pm, "gross_sales_inr": g, "discount_inr": dc,
        "net_sales_inr": n, "shipping_inr": s, "tax_inr": t, "total_sales_inr": n + s + t,
        "has_shipping": True, "is_free_shipping": s == 0} for o, d, c, ch, pm, g, dc, n, s, t in ORDERS
    ]).to_parquet(v3 / "fact_order.parquet", index=False)
    day = {o: d for o, d, *_ in ORDERS}
    pd.DataFrame([{"order_id": o, "sku_id": k, "ordered_quantity": q, "net_sales_inr": n, "cogs_inr": c,
                   "order_date": D(day[o]), "is_gift_card": False} for o, k, q, n, c in LINES]
                 ).to_parquet(v3 / "fact_order_line.parquet", index=False)
    pd.DataFrame([{"return_id": r, "order_id": o, "sku_id": k, "store_id": "web", "return_date": d, "qty": q,
                   "refund_value_inr": v, "refund_tax_inr": t, "reason_code": rc, "reason_detail": rd,
                   "source": "GoKwik tag" if r.startswith("gk-") else "Shopify refund"}
                  for r, o, k, d, q, v, t, rc, rd in RETURNS]).to_parquet(v3 / "fact_returns.parquet", index=False)
    pd.DataFrame([{"sku_id": f"s{i}", "sku_name": f"Item {i}", "product_id": f"p{i}", "product_title": f"Product {i}",
                   "category": "Gifts", "is_current": True} for i in (1, 2, 3)]).to_parquet(v3 / "dim_sku.parquet", index=False)
    ssd = {}
    for o, k, q, n, _ in LINES:
        key = (day[o], k)
        ssd[key] = ssd.get(key, 0.0) + n
    pd.DataFrame([{"date": D(d), "store_id": "web", "sku_id": k, "net_sales_inr": v} for (d, k), v in ssd.items()]
                 ).to_parquet(v3 / "sales_sku_day.parquet", index=False)
    pd.DataFrame([{"order_id": o, "order_date": D(d), "discount_index": i, "discount_type": t,
                   "code": c, "code_key": c.upper() if c else None, "allocated_ex_tax_inr": 10.0}
                  for i, (o, d, t, c) in enumerate(CODES)]).to_parquet(v3 / "fact_order_discount.parquet", index=False)
    return root


_PROBE = r'''
import json
import metric_registry
from metrics import coverage
from metrics.errors import MetricUnsupported

def run(fn, dims=None, dr=None):
    coverage.reset()
    try:
        v, _ = metric_registry.run(fn, dimension=dims, filters=None, date_range=dr)
        return {"value": v, "window": coverage.take()}
    except MetricUnsupported as e:
        return {"refused": type(e).__name__, "reason": str(e)}

SEPT = %s
print("@@" + json.dumps({
    "breakdown": run("shopify_sales_breakdown", None, SEPT),
    "total": run("shopify_total_sales", None, SEPT),
    "returns_by_date": run("shopify_returns", ["date"], SEPT),
    "net_by_channel": run("shopify_net_sales", ["sales_channel"], SEPT),
    "share": run("shopify_order_share", ["payment_method"], SEPT),
    "share_scalar": run("shopify_order_share", None, SEPT),
    "return_rate": run("shopify_order_return_rate", None, SEPT),
    "return_rate_pm": run("shopify_order_return_rate", ["payment_method"], SEPT),
    "returning": run("shopify_returning_customer_rate", None, SEPT),
    "returning_rows": run("shopify_returning_customers", ["month"], SEPT),
    "unit_rate": run("shopify_product_unit_return_rate", None, SEPT),
    "unit_rate_all": run("shopify_product_unit_return_rate", None, None),
    "unit_rate_products": run("shopify_product_unit_return_rate", ["product_id"], None),
    "abc_count": run("shopify_abc_sku_count", ["abc_grade"], None),
    "abc_skus": run("shopify_abc_net_sales", ["sku_id"], None),
    "new_codes": run("shopify_new_discount_codes", ["date"], SEPT),
    "new_codes_scalar": run("shopify_new_discount_codes", None, SEPT),
    "cost": run("shopify_cost_coverage", None, SEPT),
    "with_cost": run("shopify_net_sales_with_cost", None, SEPT),
}, default=str))
''' % json.dumps(SEPT)


def _run(probe: str, env_brand: "Path | None") -> dict:
    env = {k: v for k, v in os.environ.items() if k not in ("MUNIM_BRAND_DIR",)}
    env["PYTHONIOENCODING"] = "utf-8"
    if env_brand:
        env["MUNIM_BRAND_DIR"] = str(env_brand)
    r = subprocess.run([sys.executable, "-c", probe], cwd=str(_SERVICE), env=env,
                       capture_output=True, text=True, timeout=300, encoding="utf-8")
    assert r.returncode == 0, r.stderr[-3000:]
    return json.loads(next(l for l in r.stdout.splitlines() if l.startswith("@@"))[2:])


@pytest.fixture(scope="module")
def probe(tmp_path_factory):
    return _run(_PROBE, _build(tmp_path_factory.mktemp("brand")))


def test_total_sales_breakdown_dates_each_component_as_shopify_does(probe):
    rows = {r["component"]: r["value"] for r in probe["breakdown"]["value"]}
    # sales on the order day (o1..o4); returns r1 (15 Sep) and the GoKwik-tagged o2 (18 Sep) on
    # their own days; r2 (25 Aug) is outside
    assert rows == {"gross_sales": 3800.0, "discounts": 300.0, "returns": 950.0, "net_sales": 3500.0,
                    "shipping_charges": 90.0, "taxes": 459.0,            # 630 charged - 81 - 90 refunded
                    "total_sales": 3099.0}                               # 3800 - 300 - 950 + 90 + 459
    assert [r["component"] for r in probe["breakdown"]["value"]] == [
        "gross_sales", "discounts", "returns", "net_sales", "shipping_charges", "taxes", "total_sales"]
    assert probe["total"]["value"] == 3099.0
    assert probe["total"]["window"] == {"start": "2026-09-01", "end": "2026-09-20",
                                        "settlingFrom": "2026-09-10", "settling": True}


def test_returns_are_a_settling_column_by_refund_day(probe):
    by_day = {r["date"]: r for r in probe["returns_by_date"]["value"]}
    assert by_day["2026-09-15"] == {"date": "2026-09-15", "value": 450.0, "settling": True}
    assert by_day["2026-09-18"]["value"] == 500.0                      # the GoKwik-tagged order
    assert by_day["2026-09-01"]["value"] == 0.0 and by_day["2026-09-01"]["settling"] is False


def test_sales_channel_and_cod_vs_prepaid(probe):
    assert {r["sales_channel"]: r["value"] for r in probe["net_by_channel"]["value"]} == {
        "GoKwik checkout": 2300.0, "Online Store": 1200.0}
    share = {r["payment_method"]: r for r in probe["share"]["value"]}
    assert share["cod"]["value"] == 25.0 and share["prepaid"]["value"] == 75.0
    assert share["cod"]["aov"] == 500.0 and share["prepaid"]["aov"] == 1000.0
    assert probe["share_scalar"]["refused"] == "MetricUnsupported"


def test_order_return_rate_is_an_order_cohort(probe):
    assert probe["return_rate"]["value"] == 50.0                       # o1 (Shopify) and o2 (GoKwik) of o1..o4
    rr = {r["payment_method"]: r for r in probe["return_rate_pm"]["value"]}
    assert rr["prepaid"]["returned_orders"] == 1 and rr["cod"]["value"] == 100.0


def test_returning_customer_rate_for_the_period(probe):
    assert probe["returning"]["value"] == 50.0                         # c1 came back (o3), c2 did not; guest o4 out
    [row] = probe["returning_rows"]["value"]
    assert (row["customers"], row["returning_customers"], row["first_time_customers"]) == (2, 1, 2)
    assert row["history_from"] == "2026-08-20"


def test_product_return_rate_in_units(probe):
    assert probe["unit_rate"]["value"] == 25.0                         # 2 returned of 8 sold in September
    assert probe["unit_rate_all"]["value"] == 40.0                     # 4 of 10
    p2 = next(r for r in probe["unit_rate_products"]["value"] if r["product_id"] == "p2")
    assert (p2["units_sold"], p2["returned_units"], p2["top_reasons"], p2["reasons_recorded_pct"]) [:3] == (3, 3, "size_issue (2), other (1)")
    assert round(p2["reasons_recorded_pct"], 2) == 66.67
    assert p2["product_title"] == "Product 2"
    assert probe["unit_rate_products"]["value"][0]["product_id"] == "p2"   # ranked by returned units


def test_abc_grade_last_28_days(probe):
    # 24 Aug - 20 Sep: s1 2700 (77.1%, A), s2 500 (starts at 77.1%, A), s3 300 (starts at 91.4%, B)
    assert {r["abc_grade"]: r["value"] for r in probe["abc_count"]["value"]} == {"A": 2, "B": 1, "C": 0}
    assert [(r["sku_id"], r["abc_grade"]) for r in probe["abc_skus"]["value"]] == [("s1", "A"), ("s2", "A"), ("s3", "B")]
    assert probe["abc_count"]["window"]["start"] == "2026-08-24"


def test_new_discount_codes_compare_case_insensitively(probe):
    assert [(r["date"], r["codes"]) for r in probe["new_codes"]["value"]] == [
        ("2026-09-01", "SAVE10"), ("2026-09-12", "NEW200")]           # 'save10' on 12 Sep is not new
    assert probe["new_codes_scalar"]["value"] == 2.0


def test_cost_coverage(probe):
    assert probe["cost"]["value"] == 77.14                              # 2700 of 3500
    assert probe["with_cost"]["value"] == 2700.0


def test_legacy_refuses_with_the_export_it_needs():
    out = _run(r'''
import json, metric_registry
from metrics.errors import MetricUnsupported
try:
    metric_registry.run("shopify_total_sales")
    print("@@" + json.dumps({"ok": True}))
except MetricUnsupported as e:
    print("@@" + json.dumps({"refused": type(e).__name__, "by": getattr(e, "unblocked_by", None)}))
''', None)
    assert out["refused"] == "MetricNotComputable" and "fact_order" in out["by"]
