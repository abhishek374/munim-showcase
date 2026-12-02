"""The L0 read: each visible board's headline figures by day, and the anomaly
gate's reading of each one.

Behind GET /data/l0, which the API's token route (routes/l0-read.ts) forwards
to the daily anomaly brief (d2c .claude/skills/daily-anomaly-deep-dive). Nothing
is computed here: the Sales rows are agg_trading_day's network rows (the board's
/trading/day), Web Flow's are shopify_sessions.daily (its stat band's function),
Product Catalogue's are product._day_metrics one day at a time (its stat band
and pulse), and the flags are anomaly_gate.evaluate over those series.

A window ends on `as_of` so a past day can be replayed. Figures always read the
current data, so a replayed day shows today's settled numbers, not what the
board said then.
"""
from __future__ import annotations

from datetime import date as Date, timedelta

import pandas as pd

import anomaly_gate as gate
import brand as _brand
import product
import v3
from metrics import shopify_sessions

# Enough for the gate's 8 backtest windows over its 28- and 56-day pools.
HISTORY_DAYS = 200
WINDOWS = (1, 7)

# (board slug, field, label, gate profile, ratio parts).
L0S = (
    ("network-pulse", "netSales", "Net sales", {"kind": "amount"}, None),
    ("network-pulse", "bills", "Orders", {"kind": "count"}, None),
    ("network-pulse", "atv", "Average order value", {"kind": "ratio"}, ("netSales", "bills")),
    ("network-pulse", "units", "Units sold", {"kind": "count"}, None),
    ("web-flow", "sessions", "Sessions", {"kind": "count"}, None),
    ("web-flow", "conversion", "Conversion", {"kind": "rate", "minDenominator": 30}, ("webOrders", "sessions")),
    ("web-flow", "webAov", "Web order value", {"kind": "ratio"}, ("webNetSales", "webOrders")),
    ("product-catalogue", "active", "SKUs sold", {"kind": "average"}, None),
    ("product-catalogue", "pctSold", "Catalogue sold", {"kind": "average"}, None),
    ("product-catalogue", "n80", "SKUs to 80% of sales", {"kind": "average"}, None),
    ("product-catalogue", "newSkuShare", "New-SKU share", {"kind": "ratio"}, ("newSkuSales", "catalogueSales")),
)


def _sales(start: str, end: str) -> dict[str, dict]:
    df = v3._cache.get("agg_trading_day")
    df = df[(df.grain_level == "network") & (df.date >= start) & (df.date <= end)]
    return {r.date: {"netSales": float(r.net_sales_inr), "bills": float(r.bills), "units": float(r.units),
                     "atv": None if pd.isna(r.atv) else float(r.atv)} for r in df.itertuples()}


def _web(start: str, end: str) -> dict[str, dict]:
    lo, hi = shopify_sessions.session_coverage()
    out: dict[str, dict] = {}
    for r in shopify_sessions.daily(max(lo, start), min(hi, end)).itertuples():
        out[r.date] = {"sessions": r.sessions, "webOrders": r.orders, "webNetSales": r.net_sales,
                       "conversion": r.orders / r.sessions * 100 if r.sessions else None,
                       "webAov": r.net_sales / r.orders if r.orders else None}
    return out


def _catalogue(start: str, end: str) -> dict[str, dict]:
    d = product._base()
    out: dict[str, dict] = {}
    for ts in pd.date_range(start, min(pd.Timestamp(end), d["D"])):
        m = product._day_metrics(d, ts, ts)
        out[ts.strftime("%Y-%m-%d")] = {
            "catalogueSales": m["sales"], "active": m["active"], "ranged": m["ranged"], "pctSold": m["pctSold"],
            "n80": m["n80"], "newSkuShare": m["newSkuShare"], "newSkuSales": m["sales"] * m["newSkuShare"] / 100,
        }
    return out


def _series(rows: dict[str, dict], field: str) -> dict[str, float]:
    return {d: float(r[field]) for d, r in rows.items() if r.get(field) is not None}


def _gate(rows, board, field, label, profile_in, parts, end, n, excluded) -> dict:
    """One gate reading, built as POST /data/anomaly-gate builds it (regimes on, as prod runs)."""
    start = (Date.fromisoformat(end) - timedelta(days=n - 1)).isoformat()
    profile = gate.Profile.from_payload({"seasonality": "weekly", "backtestWindows": 8, **profile_in}, excluded)
    if parts:
        num, den = _series(rows, parts[0]), _series(rows, parts[1])
        scope = {"num": num, "den": den}
        if profile.kind == "ratio":
            scope["value"] = gate._ratio_series(num, den)
    else:
        scope = {"value": _series(rows, field)}
    regime = gate.apply_regime(scope, start, end, profile, True)
    row = gate.evaluate(scope=scope, groups=None, start=start, end=end, profile=profile)["scope"]
    base = row.get("baseline") or {}
    # The gate reads these two as fractions; the boards show percentages.
    scale = 100 if field in ("conversion", "newSkuShare") else 1
    return {
        "board": board, "field": field, "label": label, "windowDays": n, "start": start, "end": end,
        "observed": None if row.get("observed") is None else row["observed"] * scale,
        "expected": None if row.get("expected") is None else row["expected"] * scale,
        "deviationPct": row.get("deviationPct"), "flagged": bool(row.get("flagged")), "test": row.get("test"),
        "volume": row.get("volume"), "baseline": base.get("chosen"), "bandPct": base.get("noiseBandPct"),
        "regimeStart": regime["start"] if regime and regime.get("applied") else None,
    }


def read(as_of: str | None, days: int, excluded: set[str]) -> dict:
    trading = v3._cache.get("agg_trading_day")
    latest = trading[trading.grain_level == "network"].date.max()
    end = min(as_of, latest) if as_of else latest
    start = (Date.fromisoformat(end) - timedelta(days=HISTORY_DAYS)).isoformat()
    rows: dict[str, dict] = {}
    for part in (_sales(start, end), _web(start, end), _catalogue(start, end)):
        for d, r in part.items():
            rows.setdefault(d, {}).update(r)
    rows = dict(sorted(rows.items()))
    fresh = _brand.freshness()
    return product._clean({
        "brand": _brand.current_id(),
        "latest": latest,
        "asOf": end,
        "settlingFrom": fresh.raw.get("settling_from") if fresh else None,
        "days": [{"date": d, **r} for d, r in list(rows.items())[-days:]],
        "readings": [_gate(rows, b, f, lab, prof, parts, end, n, excluded) for b, f, lab, prof, parts in L0S for n in WINDOWS],
    })
