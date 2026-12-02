"""
Input metrics board endpoint — GET /data/v3/inputs/scorecard.

The founder's framing: the OUTPUT is profit per store; the INPUTS are the
questions a store owner asks every day (enough stock of what sells, enough
variety/freshness, are the same customers coming back, are we pacing to
target). This endpoint presents the ONE computation in
metrics/input_metrics.compute_metric_table() — current value, weekday-matched
baseline, business_targets.csv target, the best physical store's own current
value, status vs baseline and vs target (within/watch/attention), and the
rupee gap vs target where one is honestly derivable — per physical store plus
a NETWORK row. Ask Munim's registry functions (metric_registry.py) read the
SAME table, so a board number and an Ask answer about it can never disagree.
"""
from __future__ import annotations

import math

import pandas as pd
from fastapi import APIRouter, Query

import v3
from metrics import input_metrics as _inputs
from metrics import inventory as _inv

inputs_router = APIRouter(prefix="/data/v3/inputs", tags=["v3-inputs"])

# vs-baseline bands: the board design law's own delta thresholds
# (docs/BOARD-DESIGN-GUIDELINES.md — warn <= -3%, bad <= -8%).
BASELINE_WATCH_PCT = -3.0
BASELINE_ATTENTION_PCT = -8.0
# vs-target bands: the Store Scorecard / mtd_pace convention already in
# business_targets.csv (mtd_pace_watch_pct=90, mtd_pace_attention_pct=80),
# generalised from "% of pace" to "% of target" for a metric with a real
# target rather than a 100%-is-on-plan pace.
TARGET_WATCH_PCT = 90.0
TARGET_ATTENTION_PCT = 80.0

# metric key -> (target_key in business_targets.csv, "higher-is-better" direction)
_TARGET_KEYS = {
    "footfall": "input_footfall_min_daily",
    "conversion_rate": "input_conversion_rate_min_pct",
    "avg_bill": "input_avg_bill_min_inr",
    "items_per_bill": "input_items_per_bill_min",
    "in_stock_rate": "stockout_rate_max_pct",  # inverted below (100 - lte X)
    "new_sku_share": "input_new_sku_share_band",
    "repeat_customer_share": "input_repeat_customer_share_min_pct",
}

_METRIC_LABELS = {
    "footfall": "Footfall",
    "conversion_rate": "Conversion",
    "avg_bill": "Average bill",
    "items_per_bill": "Items per bill",
    "in_stock_rate": "In-stock rate on sellers",
    "new_sku_share": "New-SKU share of sales",
    "repeat_customer_share": "Repeat-customer share",
}


def _clean_num(v):
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return None if not math.isfinite(f) else f


def _band_vs_baseline(current, baseline):
    current, baseline = _clean_num(current), _clean_num(baseline)
    if current is None or baseline is None or baseline == 0:
        return None
    delta_pct = (current - baseline) / abs(baseline) * 100
    if delta_pct <= BASELINE_ATTENTION_PCT:
        return "attention"
    if delta_pct <= BASELINE_WATCH_PCT:
        return "watch"
    return "within"


def _target_spec(target_key: str):
    t = v3.get_table("business_targets")
    row = t[t.target_key == target_key]
    if row.empty:
        return None
    r = row.iloc[0]
    value_high = r.get("value_high")
    return {
        "comparator": str(r.comparator),
        "value": float(r.value),
        "valueHigh": float(value_high) if pd.notna(value_high) else None,
    }


def _target_ratio(current, spec, *, invert_lte_as_floor: bool = False, scale: float = 1.0):
    """current's position vs target, as a % (100 = exactly at target).
    invert_lte_as_floor=True turns a 'stockout_rate <= X%' ceiling into the
    equivalent 'in_stock_rate >= 100-X%' floor before comparing. scale
    converts a PER-DAY target (business_targets.csv's footfall row) into the
    window's own scale (target x days) — footfall is a volume, summed over
    the window, and every other input here is a ratio the window doesn't
    change the scale of, so scale defaults to 1.0 for those."""
    current = _clean_num(current)
    if current is None or spec is None:
        return None, None
    comparator, lo, hi = spec["comparator"], spec["value"] * scale, (
        spec["valueHigh"] * scale if spec["valueHigh"] is not None else None
    )
    if invert_lte_as_floor and comparator == "lte":
        lo, comparator = 100.0 - lo, "gte"
    if comparator == "gte":
        target_display = lo
        ratio = (current / lo * 100) if lo else None
    elif comparator == "lte":
        target_display = lo
        ratio = (lo / current * 100) if current else None
    elif comparator == "band":
        target_display = lo  # the floor edge is the meaningful "target" to display
        if lo <= current <= hi:
            ratio = 100.0
        elif current < lo:
            ratio = (current / lo * 100) if lo else None
        else:
            ratio = (hi / current * 100) if current else None
    else:
        target_display, ratio = None, None
    return target_display, ratio


def _band_vs_target(ratio):
    if ratio is None or not math.isfinite(ratio):
        return None
    if ratio < TARGET_ATTENTION_PCT:
        return "attention"
    if ratio < TARGET_WATCH_PCT:
        return "watch"
    return "within"


def _rupee_gap(metric: str, row: dict, target_display, lost_sales_by_store: dict) -> float | None:
    """₹ gross-profit gap vs target: shortfall in the metric's own natural
    unit x the window's own sales volume x the window's own margin — the
    same 'gap x volume x margin' shape for every metric, using each metric's
    real denominator rather than a generic proxy. Floored at 0 (exceeding
    target is not a gap). None when the target or an input is missing."""
    current = _clean_num(row.get(f"{metric}_current"))
    margin_pct = _clean_num(row.get("margin_pct_current"))
    if current is None or target_display is None or margin_pct is None:
        return None
    margin = margin_pct / 100

    if metric == "footfall":
        # target_display is already window-scaled (per-day target x days) —
        # see _target_ratio's scale param, passed as `days` at the call site.
        shortfall_visitors = max(0.0, target_display - current)
        conv = _clean_num(row.get("conversion_rate_current")) or 0.0
        avg_bill = _clean_num(row.get("avg_bill_current")) or 0.0
        return round(shortfall_visitors * (conv / 100) * avg_bill * margin, 0)

    if metric == "conversion_rate":
        shortfall_pp = max(0.0, target_display - current)
        visitors = _clean_num(row.get("footfall_current")) or 0.0
        avg_bill = _clean_num(row.get("avg_bill_current")) or 0.0
        return round((shortfall_pp / 100) * visitors * avg_bill * margin, 0)

    if metric == "avg_bill":
        shortfall_inr = max(0.0, target_display - current)
        bills = _clean_num(row.get("bills_current")) or 0.0
        return round(shortfall_inr * bills * margin, 0)

    if metric == "items_per_bill":
        shortfall_units = max(0.0, target_display - current)
        bills = _clean_num(row.get("bills_current")) or 0.0
        units = _clean_num(row.get("units_current")) or 0.0
        net_sales = _clean_num(row.get("net_sales_current")) or 0.0
        avg_unit_price = (net_sales / units) if units else 0.0
        return round(shortfall_units * bills * avg_unit_price * margin, 0)

    if metric == "in_stock_rate":
        # Reuses the Inventory board's own stockout_lost_sales estimate
        # (revenue foregone to stock-outs) rather than re-deriving a second
        # way — one computation, sliced to this store, turned into a ₹
        # margin figure the same way every other gap here is.
        revenue_foregone = lost_sales_by_store.get(row["store_id"], 0.0)
        return round(revenue_foregone * margin, 0)

    if metric == "new_sku_share":
        shortfall_pp = max(0.0, target_display - current)
        net_sales = _clean_num(row.get("net_sales_current")) or 0.0
        return round((shortfall_pp / 100) * net_sales * margin, 0)

    if metric == "repeat_customer_share":
        if row["store_id"] != "NETWORK":
            return None
        shortfall_pp = max(0.0, target_display - current)
        net_sales = _clean_num(row.get("net_sales_current")) or 0.0
        return round((shortfall_pp / 100) * net_sales * margin, 0)

    return None


@inputs_router.get("/scorecard")
def v3_inputs_scorecard(days: int = Query(7, ge=1, le=90)):
    table, start, end = _inputs.compute_metric_table(days)
    table = table.copy()
    table["days_window"] = days

    # compute_metric_table's column names are the underlying series names
    # (conversion, repeat_share); align them to the _TARGET_KEYS/_METRIC_LABELS
    # keys used throughout this endpoint (conversion_rate, repeat_customer_share).
    table = table.rename(columns={
        "conversion_current": "conversion_rate_current", "conversion_baseline": "conversion_rate_baseline",
        "repeat_share_current": "repeat_customer_share_current", "repeat_share_baseline": "repeat_customer_share_baseline",
    })

    lost_sales_rows = _inv.stockout_lost_sales(dimension=["store_id"], date_range={"lastNDays": days}) or []
    lost_sales_by_store = {r["store_id"]: (r.get("value") or 0.0) for r in lost_sales_rows}
    network_lost_sales = _inv.stockout_lost_sales(date_range={"lastNDays": days}) or 0.0
    lost_sales_by_store["NETWORK"] = network_lost_sales

    names = v3._store_names()
    names["NETWORK"] = "Network"

    metrics_order = list(_TARGET_KEYS.keys())
    rows_out = []
    for r in table.itertuples():
        row = r._asdict() if hasattr(r, "_asdict") else dict(zip(table.columns, r))
        store_id = row["store_id"]
        inputs_out = {}
        for metric in metrics_order:
            current = _clean_num(row.get(f"{metric}_current"))
            baseline = _clean_num(row.get(f"{metric}_baseline"))
            spec = _target_spec(_TARGET_KEYS[metric])
            target_display, ratio = _target_ratio(
                current, spec,
                invert_lte_as_floor=(metric == "in_stock_rate"),
                scale=float(days) if metric == "footfall" else 1.0,
            )
            own_best_series = table[table.store_id != "NETWORK"][f"{metric}_current"]
            own_best = _clean_num(own_best_series.max()) if len(own_best_series) else None
            inputs_out[metric] = {
                "label": _METRIC_LABELS[metric],
                "current": current,
                "baseline": baseline,
                "target": _clean_num(target_display),
                "ownBest": own_best,
                "statusVsBaseline": _band_vs_baseline(current, baseline),
                "statusVsTarget": _band_vs_target(ratio),
                "gapInr": _clean_num(_rupee_gap(metric, row, target_display, lost_sales_by_store)),
            }
        rows_out.append({
            "storeId": store_id,
            "storeName": names.get(store_id, store_id),
            "isNetwork": store_id == "NETWORK",
            "inputs": inputs_out,
        })

    # NETWORK row first, then stores by network... keep NETWORK first, stores alphabetical by name.
    rows_out.sort(key=lambda r: (0 if r["isNetwork"] else 1, r["storeName"]))

    return {
        "start": start,
        "end": end,
        "days": days,
        "metrics": [{"key": m, "label": _METRIC_LABELS[m]} for m in metrics_order],
        "rows": rows_out,
        "gaps": [
            "Repeat-customer share is network-only: fact_customer_visit.parquet carries no store_id, so a "
            "customer's visit cannot be honestly attributed to one physical store. It is also a revenue "
            "share, not a bills share — the visits table records summed sales per customer-day, not a bill "
            "count.",
            "Footfall, average bill and items-per-bill targets are demo defaults (business_targets.csv, "
            "input_* rows), not scaled by store size or footprint — retune once real per-store norms exist.",
        ],
    }
