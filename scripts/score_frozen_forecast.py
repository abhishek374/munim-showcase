"""Score a FROZEN forecast vintage against the actuals that came after it.

The frozen forward test (4-Oct-2026): the forecast Munim published on
3-Oct-2026 for PilotStore (origin 2026-10-01, the last day of sales it saw; 28
days ahead, engine 3.0.0) was saved untouched, with a checksum, on 4-Oct —
before any of its target days were in the data. In November, once October's
sales have settled, this script scores it — the one test no backtest can
fake, because nothing about the forecast could have been tuned on the days it
is scored on.

    # once, when it is published: freeze it (vintage + sha256 sidecar)
    python scripts/score_frozen_forecast.py freeze --data <v3 holding the published tables> \\
        --published-on 2026-10-03 --out <brand>/forecast_frozen/pilotstore_published_2026-10-03.parquet

    # in November: score it
    python scripts/score_frozen_forecast.py score \\
        --frozen C:/munim-brands-v2/t_pilot/forecast_frozen/pilotstore_published_2026-10-03.parquet \\
        --data   C:/munim-brands-v2/t_pilot/v3 \\
        --out    "<d2c repo>/Claude outputs/forecast-v3/frozen-score"

Inputs:
  --frozen  the frozen vintage (a forecast_vintage partition: network, store
            and SKU forward rows with origin_date, days_ahead and the bands)
            and its .json sidecar (sha256 — the script refuses a file whose
            checksum does not match)
  --data    a v3 folder whose sales_sku_day covers the target days (and the
            history before the origin, for the naive baselines)

What it reports (Markdown + JSON in --out):
  network   WAPE, bias, MAPE and 80% band coverage over every scored day, by
            days-ahead bucket (1-7, 8-14, 15-21, 22-28/30), and the 28-day
            TOTAL against the actual total;
  baselines the same days forecast by naive rules fixed at the same origin:
            the last week repeated, the last 7 days' mean, the median of the
            last four same weekdays — so "beat naive" is judged on the frozen
            days too;
  SKUs      per-SKU WAPE (units) over the scored days: median for the top 10
            by net sales, the bottom 10 (3+ selling days) and the rest; the
            SKU 80% band coverage; units forecast for SKUs that sold nothing.

It scores only days on or before the data's last day of sales, and says how
many of the vintage's days that is. Sales settle (refunds, cancellations):
run it at least 7 days after the last target day, i.e. after ~5-Nov-2026 for
the 3-Oct vintage.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np
import pandas as pd

TOP_N = 10
MIN_SALE_DAYS = 3
BUCKETS = ((1, 7), (8, 14), (15, 21), (22, 30))


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify(frozen: Path) -> dict:
    side = frozen.with_suffix(".json")
    if not side.exists():
        raise SystemExit(f"no checksum sidecar {side.name}: a frozen vintage must come with one")
    meta = json.loads(side.read_text(encoding="utf-8"))
    got = sha256(frozen)
    if got != meta.get("sha256"):
        raise SystemExit(f"checksum mismatch: {frozen.name} is not the frozen file ({got[:12]} != {meta.get('sha256', '')[:12]})")
    return meta


def _scores(f: np.ndarray, a: np.ndarray, lo=None, hi=None) -> dict:
    f, a = np.asarray(f, float), np.asarray(a, float)
    sa = a.sum()
    out = {"days": int(len(a)), "actual": round(float(sa), 2), "forecast": round(float(f.sum()), 2),
           "wape": round(float(np.abs(f - a).sum() / sa * 100), 2) if sa > 0 else None,
           "bias": round(float((f - a).sum() / sa * 100), 2) if sa > 0 else None}
    nz = a > 0
    out["mape"] = round(float((np.abs(f[nz] - a[nz]) / a[nz]).mean() * 100), 2) if nz.any() else None
    if lo is not None and hi is not None:
        lo, hi = np.asarray(lo, float), np.asarray(hi, float)
        ok = np.isfinite(lo) & np.isfinite(hi)
        out["band"] = round(float(((a[ok] >= lo[ok] - 1e-6) & (a[ok] <= hi[ok] + 1e-6)).mean() * 100), 1) if ok.any() else None
    return out


def score(frozen: Path, data: Path) -> dict:
    meta = verify(frozen)
    v = pd.read_parquet(frozen)
    v["date"] = pd.to_datetime(v["date"].astype(str))
    origin = pd.Timestamp(str(v["origin_date"].iloc[0]))
    ssd = pd.read_parquet(data / "sales_sku_day.parquet", columns=["date", "sku_id", "units", "net_sales_inr"])
    ssd["date"] = pd.to_datetime(ssd["date"].astype(str))
    ssd["sku_id"] = ssd["sku_id"].astype(str)
    last = ssd["date"].max()
    daily = ssd.groupby("date")["net_sales_inr"].sum()
    idx = pd.date_range(min(daily.index.min(), origin - pd.Timedelta(days=35)), max(last, origin), freq="D")
    daily = daily.reindex(idx, fill_value=0.0)

    net = v[v["level"].astype(str) == "network"].sort_values("date")
    scored = net[net["date"] <= last]
    out = {"frozen": meta, "origin": str(origin.date()), "data_last_day": str(last.date()),
           "vintage_days": int(len(net)), "scored_days": int(len(scored)),
           "complete": bool(len(scored) == len(net))}
    if scored.empty:
        out["note"] = "no target day has happened in this data yet"
        return out
    a = daily.reindex(scored["date"]).to_numpy(float)
    f = scored["forecast_net_sales_inr"].to_numpy(float)
    lo = scored["lower_80_net_sales_inr"].to_numpy(float) if scored["lower_80_net_sales_inr"].notna().any() else None
    hi = scored["upper_80_net_sales_inr"].to_numpy(float) if scored["upper_80_net_sales_inr"].notna().any() else None
    # bands: the frozen 3-Oct vintage carries unit bands only (net bands came in
    # engine 3.1.0) — score units against units then
    units_band = None
    if lo is None:
        au = ssd.groupby("date")["units"].sum().reindex(scored["date"], fill_value=0.0).to_numpy(float)
        units_band = _scores(scored["forecast_units"].to_numpy(float), au,
                             scored["lower_80_units"].to_numpy(float), scored["upper_80_units"].to_numpy(float))["band"]

    # naive baselines fixed at the origin
    hist = daily[daily.index <= origin]
    o_dates = scored["date"]
    k = np.ceil(((o_dates - origin).dt.days.to_numpy()) / 7.0).astype(int)
    last_week = np.array([hist.get(d - pd.Timedelta(days=7 * kk), 0.0) for d, kk in zip(o_dates, k)])
    mean7 = np.full(len(a), float(hist.tail(7).mean()))
    med4 = np.array([np.median([hist.get(d - pd.Timedelta(days=7 * (kk + j)), 0.0) for j in range(4)])
                     for d, kk in zip(o_dates, k)])
    out["network"] = {"engine": _scores(f, a, lo, hi), "last_week": _scores(last_week, a),
                      "mean_7d": _scores(mean7, a), "weekday_median_4": _scores(med4, a)}
    if units_band is not None:
        out["network"]["engine"]["band_units"] = units_band
    h = scored["days_ahead"].to_numpy(int)
    out["by_days_ahead"] = []
    for lo_h, hi_h in BUCKETS:
        m = (h >= lo_h) & (h <= hi_h)
        if m.any():
            out["by_days_ahead"].append({"days": f"{lo_h}-{hi_h}", "engine": _scores(f[m], a[m]),
                                         "last_week": _scores(last_week[m], a[m]), "mean_7d": _scores(mean7[m], a[m])})
    out["total"] = {"forecast": round(float(f.sum()), 2), "actual": round(float(a.sum()), 2),
                    "error_pct": round(float((f.sum() - a.sum()) / a.sum() * 100), 2) if a.sum() > 0 else None,
                    "last_28d_actual_before_origin": round(float(hist.tail(28).sum()), 2)}

    # SKUs (units, summed over stores)
    sk = v[v["level"].astype(str) == "sku"]
    sk = sk[sk["date"] <= last]
    if len(sk):
        F = sk.groupby(["date", "sku_id"], observed=True)[["forecast_units", "lower_80_units", "upper_80_units"]].sum()
        A = ssd[(ssd["date"] > origin) & (ssd["date"] <= scored["date"].max())]
        A = A.groupby(["date", "sku_id"])[["units", "net_sales_inr"]].sum()
        j = F.join(A, how="outer").fillna(0.0).reset_index()
        g = j.groupby("sku_id").agg(units=("units", "sum"), fcst=("forecast_units", "sum"),
                                    net=("net_sales_inr", "sum"))
        j["ae"] = (j["forecast_units"] - j["units"]).abs()
        j["inside"] = (j["units"] >= j["lower_80_units"] - 1e-6) & (j["units"] <= j["upper_80_units"] + 1e-6)
        g["abs_err"] = j.groupby("sku_id")["ae"].sum()
        g["sale_days"] = j[j["units"] > 0].groupby("sku_id").size().reindex(g.index, fill_value=0)
        sold = g[g["units"] > 0].sort_values(["net"], ascending=False)
        sold["wape"] = sold["abs_err"] / sold["units"] * 100
        top = sold.head(TOP_N)
        rest_pool = sold.iloc[TOP_N:]
        bottom = rest_pool[rest_pool["sale_days"] >= MIN_SALE_DAYS].sort_values("net").head(TOP_N)
        rest = sold.drop(index=top.index.union(bottom.index))
        live = j[j["forecast_units"] > 0]
        out["sku"] = {
            "skus_sold": int(len(sold)),
            "top10_median_wape": round(float(top["wape"].median()), 1) if len(top) else None,
            "bottom10_median_wape": round(float(bottom["wape"].median()), 1) if len(bottom) else None,
            "rest_median_wape": round(float(rest["wape"].median()), 1) if len(rest) else None,
            "pooled_wape": round(float(sold["abs_err"].sum() / sold["units"].sum() * 100), 1),
            "band_coverage": round(float(live["inside"].mean() * 100), 1) if len(live) else None,
            "phantom_skus": int(((g["units"] <= 0) & (g["fcst"] > 0)).sum()),
            "phantom_units": round(float(g.loc[(g["units"] <= 0) & (g["fcst"] > 0), "fcst"].sum()), 1),
        }
    return out


def md(r: dict) -> str:
    f = lambda x, nd=1: "–" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{nd}f}"
    fz = r["frozen"]
    L = [f"# Frozen forward test — forecast published {fz.get('published_on')} (origin {r['origin']})", "",
         f"- Engine: `{fz.get('method')}` {fz.get('model_version')}; file sha256 `{fz.get('sha256', '')[:16]}…` verified.",
         f"- Data through {r['data_last_day']}: {r['scored_days']} of {r['vintage_days']} days scored"
         + ("" if r.get("complete") else " (PARTIAL — re-run when every target day has settled)") + ".", ""]
    if "network" not in r:
        return "\n".join(L + [r.get("note", ""), ""])
    n = r["network"]
    band = n["engine"].get("band")
    L += ["## Network (net sales)", "", "| method | WAPE | bias | MAPE | 80% band |", "|---|---:|---:|---:|---:|"]
    for k, lab in (("engine", "**engine (frozen)**"), ("last_week", "last week repeated"), ("mean_7d", "7-day mean"),
                   ("weekday_median_4", "median of 4 same weekdays")):
        s = n[k]
        b = f"{f(s.get('band'), 0)}%" if k == "engine" and band is not None else (
            f"{f(s.get('band_units'), 0)}% (units)" if k == "engine" and s.get("band_units") is not None else "")
        L.append(f"| {lab} | {f(s['wape'])} | {f(s['bias'])} | {f(s['mape'])} | {b} |")
    L += ["", "## By days ahead (WAPE)", "", "| days ahead | days | engine | last week | 7-day mean |", "|---|---:|---:|---:|---:|"]
    for b in r["by_days_ahead"]:
        L.append(f"| {b['days']} | {b['engine']['days']} | {f(b['engine']['wape'])} | {f(b['last_week']['wape'])} | {f(b['mean_7d']['wape'])} |")
    t = r["total"]
    L += ["", f"**Total over the scored days:** forecast ₹{t['forecast']:,.0f} vs actual ₹{t['actual']:,.0f} "
          f"({f(t['error_pct'])}%). The 28 days before the origin sold ₹{t['last_28d_actual_before_origin']:,.0f}.", ""]
    if "sku" in r:
        s = r["sku"]
        L += ["## SKUs (units)", "",
              f"- {s['skus_sold']} SKUs sold. Median WAPE: top 10 {f(s['top10_median_wape'])}%, bottom 10 "
              f"{f(s['bottom10_median_wape'])}%, the rest {f(s['rest_median_wape'])}%; pooled {f(s['pooled_wape'])}%.",
              f"- SKU-day 80% band coverage: {f(s['band_coverage'])}%.",
              f"- {s['phantom_skus']} SKUs were forecast ({f(s['phantom_units'])} units) and sold nothing.", ""]
    return "\n".join(L)


def freeze(data: Path, published_on: str, out: Path) -> dict:
    """Write the forecast published in `data` (its forecast_*_day forward rows)
    as a frozen vintage at `out`, with a sha256 sidecar. Never overwrites."""
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "artifacts" / "data-service"))
    import derived_forecast  # noqa: PLC0415

    if out.exists():
        raise SystemExit(f"{out} exists: a frozen vintage is never overwritten")
    tables = {t: pd.read_parquet(data / f"{t}.parquet")
              for t in ("forecast_network_day", "forecast_store_day", "forecast_sku_day")}
    v = derived_forecast.vintage_frame(tables, published_on)
    out.parent.mkdir(parents=True, exist_ok=True)
    v.to_parquet(out, index=False)
    meta = {"origin_date": str(v["origin_date"].iloc[0]), "published_on": published_on,
            "method": str(v["method"].iloc[0]), "model_version": str(v["model_version"].iloc[0]),
            "days_ahead": int(v["days_ahead"].max()), "rows": int(len(v)),
            "levels": {str(k): int(n) for k, n in v.groupby("level", observed=True).size().items()},
            "source": str(data), "sha256": sha256(out),
            "score_after": str((pd.Timestamp(str(v["date"].max())) + pd.Timedelta(days=7)).date())}
    out.with_suffix(".json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    return meta


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    fz = sub.add_parser("freeze", help="freeze the forecast a v3 folder publishes now")
    fz.add_argument("--data", required=True, type=Path)
    fz.add_argument("--published-on", required=True)
    fz.add_argument("--out", required=True, type=Path)
    sc = sub.add_parser("score", help="score a frozen vintage against later actuals")
    sc.add_argument("--frozen", required=True, type=Path)
    sc.add_argument("--data", required=True, type=Path)
    sc.add_argument("--out", required=True, type=Path)
    a = ap.parse_args()
    if a.cmd == "freeze":
        print(json.dumps(freeze(a.data, a.published_on, a.out), indent=1))
        return 0
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    r = score(a.frozen, a.data)
    a.out.mkdir(parents=True, exist_ok=True)
    stem = f"frozen_{r['origin']}"
    (a.out / f"{stem}.json").write_text(json.dumps(r, indent=1, default=float), encoding="utf-8")
    (a.out / f"{stem}.md").write_text(md(r), encoding="utf-8")
    print(md(r))
    return 0


if __name__ == "__main__":
    sys.exit(main())
