"""The forecast tables, published by Munim's derived build — one engine, both modes.

    forecast_sku_day          store x SKU x day: units, 80% band, net sales
    forecast_store_day        store x day: the SKU rows summed, with the store's own
                              band (units and, since 4-Oct-2026, net sales)
    forecast_network_day      day: the store rows summed, with the network's own band
    forecast_network_horizon  origin x days ahead (1..30): the network forecast every
                              past day had for each of the next 30 days — the
                              backtest replayed at every lead time, which "accuracy
                              by days ahead" scores (4-Oct-2026)
    forecast_month            month x series (network, channels): the current year
                              by month and the next 12 months (forecast_monthly.py)
    forecast_month_backtest   the monthly projection's rolling-origin backtest
                              (month-end origins, 1..12 months ahead)
    forecast_vintage/         every published forward forecast, append-only, one
                              partition per origin day (forecast_vintage_<origin>):
                              network, store and SKU rows with publish date and
                              days ahead. Written by `append_vintage` after the
                              tables above, never rewritten — what live accuracy
                              by days ahead is scored on.

Built by `forecast_engine.run` from sales_sku_day + dim_date + dim_occasion +
dim_sku (+ whatever drivers `forecast_factors.detect` finds). Until 3-Oct-2026
legacy data got these from `scripts/forecast_model.py` (LightGBM, outside the data
service) and brand folders got the d2c exporter's "expected sales"; now
`scripts/build_derived.py` writes them for both, BEFORE the Sales aggregates
(agg_trading_day and friends read forecast_sku_day).

Rows, per `horizon`:
  backtest  every past day's forecast as made the evening before (origin = the
            previous day, 1 day ahead) — what the accuracy tile scores.
  forward   the 30 days after the last day of sales, made at that day.

Orders and AOV (4-Oct-2026): with order data (footfall bills for physical
stores, distinct online orders for `web` — the agg_trading_day.bills count),
the store, network and horizon tables also carry `forecast_orders` with its own
80% band (`lower_80_orders` / `upper_80_orders`), and the network and horizon
tables `forecast_aov_inr`, the AOV forecast (network net sales per order).
Orders are not split to SKUs. The published net sales stay the DIRECT net-sales
forecast: orders x AOV was backtested against it and did not beat it
(forecast_engine.Config.revenue, docs/features/forecast-engine.md).

Coherence is exact: SKU rows are the store forecast split by SKU shares, the
store row is the sum of its SKU rows, the network row the sum of store rows.
The 80% bands are NOT sums (a sum of quantiles is not a quantile of the sum):
each grain carries its own conformal band.
"""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import pandas as pd

import brand as _brand
import forecast_engine as fe
import forecast_monthly as fm

TABLES = ("forecast_sku_day", "forecast_store_day", "forecast_network_day", "forecast_network_horizon",
          "forecast_month", "forecast_month_backtest")
# Everything the engine reads, so an incremental build reruns the forecast when
# any of it changes (moved here from build_derived.READS_TOO on feat/data-freshness,
# 4-Oct-2026: the dependency is declared in one place). The last six are read
# only when present: Shopify purchasability (forward SKU rows), the sessions
# member, and the driver / factor-detection tables (forecast_factors.detect).
_INPUTS = ("sales_sku_day", "dim_date", "dim_occasion", "dim_sku",
           "sku_channel_availability", "native_session_funnel_hourly", "fact_customer_visit",
           "fact_meta_ad_day", "fact_price_change", "agg_stockout_day",
           # orders (4-Oct-2026): the agg_trading_day.bills count, from its own sources
           "footfall", "fact_order_line")
SOURCES = {t: _INPUTS for t in TABLES}
SOURCES["forecast_month"] = _INPUTS + ("dim_store",)
SOURCES["forecast_month_backtest"] = _INPUTS + ("dim_store",)
VINTAGE_TABLE = "forecast_vintage"
PRICE_SOURCE = "share_of_store_forecast"

_cache: dict = _brand.scoped(dict)  # per brand


def _round_to(x: np.ndarray, total: float, step: float) -> np.ndarray:
    """Round each value to `step` so the rounded values sum to `total` rounded to
    `step` (largest remainder). Plain rounding dropped every SKU worth under half
    a rupee and let the SKU sum drift below the store forecast (Gemini review)."""
    units = np.floor(x / step + 1e-9)
    want = int(round(total / step))
    short = want - int(units.sum())
    if short > 0 and len(x):
        rem = x / step - units
        units[np.argsort(-rem, kind="mergesort")[:min(short, len(x))]] += 1
    return units * step


def repo_v3_default(service_dir: Path) -> Path:
    """The checkout's data/v3 (two levels above the data service), used only when DATA_V3_DIR
    is unset. Prod runs the service at /app, which has no repo above it: Path('/app').parents[1]
    raises IndexError, so the default falls back to the service dir instead of crashing (it
    used to be evaluated eagerly as os.getenv's default, failing every brand build on prod)."""
    parents = Path(service_dir).parents
    return (parents[1] if len(parents) > 1 else Path(service_dir)) / "data" / "v3"


def _data_dir() -> Path:
    return Path(os.environ.get("DATA_V3_DIR") or repo_v3_default(Path(__file__).resolve().parent))


def _key(data: Path) -> tuple:
    p = data / "sales_sku_day.parquet"
    st = p.stat()
    return (str(data.resolve()), st.st_mtime_ns, st.st_size)


def result(data: "Path | None" = None) -> fe.Result:
    data = Path(data or _data_dir())
    k = _key(data)
    if k not in _cache:
        _cache.clear()
        _cache[k] = fe.run(data)
    return _cache[k]


def frames(res: fe.Result) -> "dict[str, pd.DataFrame]":
    inp = res.inputs
    idx, org = inp.idx, res.origins
    T = len(idx)
    last_i = len(org) - 1
    assert org[last_i] == T - 1, "the last origin must be the last day of sales"
    bt = np.arange(last_i)                              # origins with a next day in history
    sku_rows, store_rows = [], []
    has_o = res.has_orders
    nan_ob = np.full((len(org), fe.H, 2), np.nan)
    for s in inp.stores:
        sk = res.sku_frames[s]
        ids = np.asarray(sk["ids"], object)
        Pu, Pn = res.paths[(s, "units")], res.paths[(s, "net")]
        Bu, Bn_s = res.bands[(s, "units")], res.bands[(s, "net")]
        Po = res.paths[(s, "orders")] if has_o else np.full((len(org), fe.H), np.nan)
        Bo = res.bands.get((s, "orders"), nan_ob) if has_o else nan_ob
        edges, mult = fe.sku_band_ratios(res, s)
        for kind, rows, hs in (("backtest", bt, [1]), ("forward", np.array([last_i]), list(range(1, fe.H + 1)))):
            for i in rows:
                su, sn = sk["share_units"][i], sk["share_net"][i]
                if kind == "forward" and inp.purchasable:
                    # forward only: SKUs Shopify says cannot be bought now get no demand
                    buy = np.array([inp.purchasable.get(x, True) for x in ids], bool)
                    if su[buy].sum() >= 0.5:
                        su = np.where(buy, su, 0.0)
                        sn = np.where(buy, sn, 0.0)
                        su = su / max(su.sum(), 1e-12)
                        sn = sn / max(sn.sum(), 1e-12) if sn.sum() > 0 else sn
                live = (su > 0) | (sn > 0)
                if not live.any():
                    continue
                for h in hs:
                    fu, fn = Pu[i, h - 1], Pn[i, h - 1]
                    if not (np.isfinite(fu) and np.isfinite(fn)):
                        continue
                    d = idx[0] + pd.Timedelta(days=int(org[i]) + h)
                    # whole rupees and hundredths of a unit; the SKU rows sum to the
                    # store forecast exactly (largest remainder)
                    u = _round_to(su[live] * fu, fu, 0.01)
                    n = _round_to(sn[live] * fn, fn, 1.0)
                    b = np.clip(np.digitize(su[live] * fu, edges) - 1, 0, len(edges) - 2)
                    m = mult[i] if np.isfinite(mult[i]).any() else np.full((len(edges) - 1, 2), np.nan)
                    lo = np.round(np.where(np.isfinite(m[b, 0]), u * m[b, 0], 0.0), 2)
                    hi = np.round(np.where(np.isfinite(m[b, 1]), u * m[b, 1], u * 3 + 1), 2)
                    sku_rows.append(pd.DataFrame({
                        "date": d.date(), "store_id": s, "sku_id": ids[live], "horizon": kind,
                        "forecast_units": u, "lower_80_units": np.minimum(lo, u), "upper_80_units": np.maximum(hi, u),
                        "forecast_net_sales_inr": n}))
                    bl, bh = Bu[i, h - 1]
                    nl, nh = Bn_s[i, h - 1]
                    fo = Po[i, h - 1]
                    ol, oh = Bo[i, h - 1]
                    fin = lambda v: float(v) if np.isfinite(v) else np.nan  # noqa: E731
                    store_rows.append((d.date(), s, kind, float(u.sum()), float(n.sum()),
                                       fin(bl), fin(bh), fin(nl), fin(nh), fin(fo), fin(ol), fin(oh)))
    fsd = pd.concat(sku_rows, ignore_index=True)
    fsd["method"] = fe.METHOD
    fsd["model_version"] = fe.MODEL_VERSION
    fsd["price_source"] = PRICE_SOURCE
    fsd = fsd.sort_values(["date", "store_id", "sku_id"], kind="mergesort").reset_index(drop=True)
    # repeated labels as categories: Parquet stores them dictionary-encoded, which
    # halves the file (the legacy table is ~650K rows), and reads back the same
    for c in ("store_id", "sku_id", "horizon", "method", "model_version", "price_source"):
        fsd[c] = fsd[c].astype("category")
    order_cols = ["forecast_orders", "lower_80_orders", "upper_80_orders"]
    fst = pd.DataFrame(store_rows, columns=["date", "store_id", "horizon", "forecast_units",
                                            "forecast_net_sales_inr", "lower_80_units", "upper_80_units",
                                            "lower_80_net_sales_inr", "upper_80_net_sales_inr"] + order_cols)
    if not has_o:
        fst = fst.drop(columns=order_cols)
    fst["forecast_units"] = fst["forecast_units"].round(3)
    fst["forecast_net_sales_inr"] = fst["forecast_net_sales_inr"].round(2)
    fst = fst.sort_values(["date", "store_id"], kind="mergesort").reset_index(drop=True)
    net = fst.groupby(["date", "horizon"], as_index=False)[["forecast_units", "forecast_net_sales_inr"]].sum()
    if has_o:
        # a store without order counts has no orders forecast: the network sums the rest
        no = fst.groupby(["date", "horizon"])["forecast_orders"].sum(min_count=1)
        net["forecast_orders"] = no.reindex(list(zip(net["date"], net["horizon"]))).to_numpy()

    def by_row(arr_of_origin) -> list:
        """(date, horizon) -> value from an (O, H, ...) network array."""
        m = {}
        for i in bt:
            m[((idx[0] + pd.Timedelta(days=int(org[i]) + 1)).date(), "backtest")] = arr_of_origin[i, 0]
        for h in range(1, fe.H + 1):
            m[((idx[0] + pd.Timedelta(days=int(org[last_i]) + h)).date(), "forward")] = arr_of_origin[last_i, h - 1]
        return [m.get(k) for k in zip(net["date"], net["horizon"])]

    # the network band: its own conformal band when there are several stores;
    # with one store the store's band IS the network's
    band_cols = ["lower_80_units", "upper_80_units", "lower_80_net_sales_inr", "upper_80_net_sales_inr"]
    meas_bands = [("units", band_cols[:2]), ("net", band_cols[2:])]
    if has_o:
        band_cols = band_cols + order_cols[1:]
        meas_bands.append(("orders", order_cols[1:]))
    if len(inp.stores) > 1:
        for meas, (lo_c, hi_c) in meas_bands:
            vals = by_row(res.bands[("NETWORK", meas)])
            net[lo_c] = [v[0] if v is not None else np.nan for v in vals]
            net[hi_c] = [v[1] if v is not None else np.nan for v in vals]
    else:
        one = fst.set_index(["date", "horizon"])[band_cols]
        net = net.join(one, on=["date", "horizon"])
    for c in band_cols:
        nd = 2 if c.endswith("_inr") else 3
        fst[c] = fst[c].round(nd)
        net[c] = net[c].astype(float).round(nd)
    net["forecast_units"] = net["forecast_units"].round(3)
    net["forecast_net_sales_inr"] = net["forecast_net_sales_inr"].round(2)
    extra = []
    if has_o:
        fst["forecast_orders"] = fst["forecast_orders"].round(3)
        net["forecast_orders"] = net["forecast_orders"].astype(float).round(3)
        # the AOV forecast (network net sales per order, its own series)
        aov = by_row(res.paths[("NETWORK", "aov")])
        net["forecast_aov_inr"] = np.round(np.array([np.nan if v is None else v for v in aov], float), 2)
        extra = order_cols + ["forecast_aov_inr"]
        band_cols = [c for c in band_cols if c not in order_cols]
    net = net[["date", "horizon", "forecast_units", "forecast_net_sales_inr"] + band_cols + extra]
    net = net.sort_values("date", kind="mergesort").reset_index(drop=True)
    return {"forecast_sku_day": fsd, "forecast_store_day": fst, "forecast_network_day": net,
            "forecast_network_horizon": horizon_frame(res)}


def horizon_frame(res: fe.Result) -> pd.DataFrame:
    """The network forecast every origin had for each of its next H days, with
    the network's own 80% bands (net sales and units). One row per origin x
    days ahead."""
    inp, org = res.inputs, res.origins
    idx = inp.idx
    Pn, Pu = res.paths[("NETWORK", "net")], res.paths[("NETWORK", "units")]
    Bn, Bu = res.bands[("NETWORK", "net")], res.bands[("NETWORK", "units")]
    O = len(org)
    h = np.tile(np.arange(1, fe.H + 1), O)
    oi = np.repeat(np.arange(O), fe.H)
    ok = np.isfinite(Pn[oi, h - 1])
    oi, h = oi[ok], h[ok]
    origin = idx[0] + pd.to_timedelta(org[oi], unit="D")
    df = pd.DataFrame({
        "origin_date": origin.date, "date": (origin + pd.to_timedelta(h, unit="D")).date,
        "days_ahead": h.astype("int16"),
        "forecast_net_sales_inr": np.round(Pn[oi, h - 1], 2),
        "lower_80_net_sales_inr": np.round(Bn[oi, h - 1, 0], 2),
        "upper_80_net_sales_inr": np.round(Bn[oi, h - 1, 1], 2),
        "forecast_units": np.round(Pu[oi, h - 1], 3),
        "lower_80_units": np.round(Bu[oi, h - 1, 0], 3),
        "upper_80_units": np.round(Bu[oi, h - 1, 1], 3),
    })
    if res.has_orders:
        Po, Bo, Pa = res.paths[("NETWORK", "orders")], res.bands[("NETWORK", "orders")], res.paths[("NETWORK", "aov")]
        df["forecast_orders"] = np.round(Po[oi, h - 1], 3)
        df["lower_80_orders"] = np.round(Bo[oi, h - 1, 0], 3)
        df["upper_80_orders"] = np.round(Bo[oi, h - 1, 1], 3)
        df["forecast_aov_inr"] = np.round(Pa[oi, h - 1], 2)
    df["method"] = pd.Categorical([fe.METHOD] * len(df))
    df["model_version"] = pd.Categorical([fe.MODEL_VERSION] * len(df))
    return df.sort_values(["origin_date", "days_ahead"], kind="mergesort").reset_index(drop=True)


def monthly(res: fe.Result, data: Path) -> "dict[str, pd.DataFrame]":
    mr = fm.run_all(res, data)
    rows = mr.rows.copy()
    bt = mr.backtest.copy()
    for c in ("actual_orders", "forecast_orders", "expected_orders", "lower_80_orders", "upper_80_orders",
              "same_month_last_year_orders"):
        if c in rows.columns:
            rows[c] = rows[c].astype(float).round(2)
    if len(bt):
        for c in ("forecast_net_sales_inr", "actual_net_sales_inr", "run_rate_inr", "seasonal_naive_inr",
                  "lower_80_net_sales_inr", "upper_80_net_sales_inr",
                  "forecast_orders", "actual_orders", "run_rate_orders", "seasonal_naive_orders",
                  "lower_80_orders", "upper_80_orders"):
            if c in bt.columns:
                bt[c] = bt[c].astype(float).round(2)
        bt["method"] = fm.METHOD
        bt["model_version"] = fm.MODEL_VERSION
    return {"forecast_month": rows, "forecast_month_backtest": bt}


# ── vintages: every published forward forecast, append-only ─────────────────
def vintage_frame(tables: "dict[str, pd.DataFrame]", published_on: str) -> pd.DataFrame:
    """One published forecast as a vintage: the forward rows of the network,
    store and SKU tables, long, with the origin (the last day of sales the
    forecast saw), the publish date and the days ahead. Works on tables read
    back from disk as well as on freshly built frames (the frozen vintage of
    3-Oct-2026 was made from the tables published that day)."""
    net = tables["forecast_network_day"]
    fwd = net[net["horizon"].astype(str) == "forward"]
    if fwd.empty:
        raise ValueError("no forward rows to store as a vintage")
    first = pd.to_datetime(fwd["date"].astype(str)).min()
    origin = (first - pd.Timedelta(days=1)).normalize()
    parts = []
    for level, t, keys in (("network", "forecast_network_day", []),
                           ("store", "forecast_store_day", ["store_id"]),
                           ("sku", "forecast_sku_day", ["store_id", "sku_id"])):
        f = tables.get(t)
        if f is None:
            continue
        f = f[f["horizon"].astype(str) == "forward"].copy()
        if f.empty:
            continue
        d = pd.to_datetime(f["date"].astype(str))
        out = pd.DataFrame({"date": d.dt.date.to_numpy(),
                            "days_ahead": ((d - origin).dt.days).astype("int16").to_numpy()})
        out.insert(0, "published_on", pd.Timestamp(published_on).date())
        out.insert(0, "origin_date", origin.date())
        out["level"] = level
        out["store_id"] = f["store_id"].astype(str).to_numpy() if "store_id" in keys else ""
        out["sku_id"] = f["sku_id"].astype(str).to_numpy() if "sku_id" in keys else ""
        for c in ("forecast_units", "forecast_net_sales_inr", "lower_80_units", "upper_80_units",
                  "lower_80_net_sales_inr", "upper_80_net_sales_inr",
                  # orders and AOV (4-Oct-2026; NaN on a folder without order data)
                  "forecast_orders", "lower_80_orders", "upper_80_orders", "forecast_aov_inr"):
            out[c] = f[c].astype(float).to_numpy() if c in f.columns else np.nan
        out["method"] = str(f["method"].iloc[0]) if "method" in f.columns else fe.METHOD
        out["model_version"] = str(f["model_version"].iloc[0]) if "model_version" in f.columns else "?"
        parts.append(out)
    v = pd.concat(parts, ignore_index=True)
    # the network and store tables carry no method column: take the SKU table's
    sku = v[v["level"] == "sku"]
    if len(sku):
        v["method"] = str(sku["method"].iloc[0])
        v["model_version"] = str(sku["model_version"].iloc[0])
    for c in ("level", "store_id", "sku_id", "method", "model_version"):
        v[c] = v[c].astype("category")
    return v


def vintage_path(data: Path, origin: str) -> Path:
    return Path(data) / VINTAGE_TABLE / f"{VINTAGE_TABLE}_{origin}.parquet"


def append_vintage(data: Path, published_on: "str | None" = None, tables: "dict | None" = None) -> "Path | None":
    """Store today's published forecast as a vintage, once per origin.

    Append-only: if a vintage for this origin already exists it is left as it
    is (the first forecast published from a day's data is the one scored), and
    nothing is ever rewritten or deleted. `published_on` is the wall-clock date
    of the publish (metadata only — every window is anchored on the data).
    Returns the new partition, or None when this origin was already stored."""
    import datetime as _dt

    data = Path(data)
    if tables is None:
        tables = {t: pd.read_parquet(data / f"{t}.parquet")
                  for t in ("forecast_network_day", "forecast_store_day", "forecast_sku_day")
                  if (data / f"{t}.parquet").exists()}
    v = vintage_frame(tables, published_on or _dt.date.today().isoformat())
    origin = str(v["origin_date"].iloc[0])
    path = vintage_path(data, origin)
    if path.exists():
        return None
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    v.to_parquet(tmp, index=False)
    os.replace(tmp, path)
    return path


def build(table: str, data: "Path | None" = None) -> pd.DataFrame:
    if table not in TABLES:
        raise KeyError(f"derived_forecast: unknown table {table!r}")
    data = Path(data or _data_dir())
    res = result(data)
    if table in ("forecast_month", "forecast_month_backtest"):
        key = ("monthly",) + _key(data)
        if key not in _cache:
            _cache[key] = monthly(res, data)
        return _cache[key][table]
    key = ("frames",) + _key(data)
    if key not in _cache:
        _cache[key] = frames(res)
    return _cache[key][table]
