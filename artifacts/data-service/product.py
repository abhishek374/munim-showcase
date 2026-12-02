"""
Munim Data Service — Product Catalogue board endpoints.

Ports scripts/build_board_product.py (the generator that produced the
signed-off Products & Drops mockup) into JSON endpoints, card by card. Every
number comes from the data/v3 star schema — the SAME universe as the Sales
board (two-universe rule: see v3.py's docstring; never mix in a data/ number).

Computed here, never fabricated: a window with no ranged SKUs or no forecast
returns null for that ratio, which the tile renders as "—". Endpoints:
  /catalog — stat band (4 catalog KPIs) + catalog pulse (7 days + agg/totals),
             split all / physical / online.
"""
import math
import threading

import numpy as np
import pandas as pd
from fastapi import APIRouter

import brand as _brand
import sql_reduce
from display_names import catalogue_labels, short_label
from v3 import get_table, heavy, _v3_path

prod_router = APIRouter(prefix="/data/v3/product", tags=["v3-product"])


def _window(ssd: "pd.DataFrame", a, b, kind=None) -> "pd.DataFrame":
    m = (ssd["_d"] >= a) & (ssd["_d"] <= b)
    if kind:
        m &= ssd["kind"] == kind
    return ssd[m]


def _units_by_sku(ssd, a, b, kind=None) -> "pd.Series":
    return _window(ssd, a, b, kind).groupby("sku_id")["units"].sum()


def _n_or_none(v):
    return None if v is None or (isinstance(v, float) and pd.isna(v)) else float(v)


# ── shared load + prep (mirrors build_board_product.load()) ────────────────────
# Memoised the same way v3.py's _inventory_base() is: every one of this
# board's 7 endpoints called _base() on every request, each re-copying and
# re-typing sales_sku_day (500K+ rows) from scratch — a materialization burst
# for the Product board (7 endpoints refreshed together for one dataVersion)
# paid this ~0.15s build 7 times instead of once. Keyed on each source file's
# (size, mtime), same signature shape as _inventory_base — invalidates
# exactly when the underlying data actually changes, not on a fixed timer.
_BASE_TABLES = ("sales_sku_day", "dim_store", "dim_sku", "sku_channel_availability", "forecast_sku_day")
_base_cache: dict[str, object] = _brand.scoped(lambda: {"key": None, "value": None})  # per brand
_base_lock = threading.Lock()


# ── the two facts, reduced ───────────────────────────────────────────────────
# This board's `ssd` and `fsku` are read over the WHOLE tracked window (SKU
# maturity's first-sale date, the demand calendar's occasion windows a year
# back), so there is no trailing window to cut them down to. What there is, is
# a grain: not one row per (day, STORE, SKU) but one per (day, kind, SKU) —
# every use below is a sum or a `units > 0` test within one channel kind, and
# store_id itself is read exactly once, to derive `kind`. 545,772 rows become
# 103,536 and 470,540 become ~78,000, at a sixth of the columns.
#
# `units` is >= 1 in every row of sales_sku_day, so "sold at least one at some
# store" and "the day's sum is positive" are the same test — which is what
# lets `active`, `first_sale` and `% catalogue sold` survive the rollup.
def _kind_case(stype: dict) -> "tuple[str, list]":
    """`CASE store_id WHEN ? THEN ? ... END`, the SQL of `store_id.map(stype)`.

    Values travel as bindings, and a store the dimension does not name maps to
    SQL NULL — the same NaN `.map()` would have produced, and the same row,
    not a dropped one."""
    pairs = [(str(k), str(v)) for k, v in stype.items() if isinstance(v, str)]
    if not pairs:
        return "NULL", []
    return ("CASE store_id " + "WHEN ? THEN ? " * len(pairs) + "END",
            [x for pair in pairs for x in pair])


def _sales_by_sku_kind(stype: dict) -> pd.DataFrame:
    case, params = _kind_case(stype)
    return sql_reduce.frame("product sales by sku-kind", "sales_sku_day", lambda ssd: (f"""
        SELECT CAST(date AS VARCHAR) AS date, sku_id, {case} AS kind,
               CAST(sum(units) AS BIGINT) AS units,
               CAST(sum(net_sales_inr) AS BIGINT) AS net_sales_inr,
               CAST(sum(cogs_inr) AS BIGINT) AS cogs_inr
        FROM read_parquet({ssd}) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    """, params))


def _forecast_by_sku_kind(stype: dict) -> pd.DataFrame:
    case, params = _kind_case(stype)
    return sql_reduce.frame("product forecast by sku-kind", "forecast_sku_day", lambda f: (f"""
        SELECT CAST(date AS VARCHAR) AS date, sku_id, {case} AS kind,
               CAST(sum(forecast_net_sales_inr) AS BIGINT) AS forecast_net_sales_inr,
               sum(lower_80_units) AS lower_80_units,
               sum(upper_80_units) AS upper_80_units
        FROM read_parquet({f}) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    """, params))


def _base_signature() -> tuple:
    sig = []
    for table in _BASE_TABLES:
        path = _v3_path(table)
        stat = None
        if path is not None:
            try:
                st = path.stat()
                stat = (st.st_size, st.st_mtime_ns)
            except OSError:
                stat = None
        sig.append((table, stat))
    return tuple(sig)


def _base() -> dict:
    with _base_lock:
        key = _base_signature()
        if _base_cache["key"] == key:
            return _base_cache["value"]  # type: ignore[return-value]

        # get_table() no longer returns a defensive copy (T4) — every table this
        # function assigns a derived column onto (._d, .kind, ._l, .lf, .lt) must
        # copy first, or the extra column would leak into the shared v3 cache and
        # be visible to every other endpoint reading that table.
        sto = get_table("dim_store")
        sto_cur = sto[sto["is_current"]].copy() if "is_current" in sto.columns else sto
        stype = dict(zip(sto_cur["store_id"], sto_cur["store_type"]))
        phys = sorted(sto_cur[sto_cur["store_type"] == "physical"]["store_id"])
        online = sorted(sto_cur[sto_cur["store_type"] == "online"]["store_id"])
        ssd = _sales_by_sku_kind(stype)
        ssd["_d"] = pd.to_datetime(ssd["date"])
        # dim_sku is SCD2 (valid_from/valid_to/is_current/change_reason) — a
        # handful of SKUs now carry a closed-out historical row alongside their
        # current one. Every consumer below treats `sku` as "one row per SKU"
        # (dict(zip(sku_id, ...)) lookups, `for sid in sku["sku_id"]`, len(sku)
        # as a catalogue size, merges keyed on sku_id) so an unfiltered load
        # would double-list and double-count those SKUs everywhere this frame
        # is used. Filter to the current version, same as every dim_sku read in
        # v3.py.
        sku = get_table("dim_sku").copy()
        sku = sku[sku["is_current"].astype(bool)]
        sku["_l"] = pd.to_datetime(sku["launch_date"])
        sca = get_table("sku_channel_availability").copy()
        sca["lf"] = pd.to_datetime(sca["listed_from"])
        sca["lt"] = pd.to_datetime(sca["listed_to"])
        fsku = _forecast_by_sku_kind(stype)
        fsku["_d"] = pd.to_datetime(fsku["date"])
        # Shared across every caller until the signature changes — a handler
        # that needs to assign a column onto d["ssd"]/d["sku"]/... in place
        # must .copy() it first (no caller currently does; every existing
        # transform below builds a new frame via boolean-mask/groupby/merge).
        result = {"ssd": ssd, "D": ssd["_d"].max(), "stype": stype, "phys": phys,
                  "online": online, "sku": sku, "sca": sca, "fsku": fsku}
        _base_cache["key"] = key
        _base_cache["value"] = result
        return result


def _ranged(d: dict, a, b=None, store_ids=None) -> set:
    """SKUs purchasable somewhere (or in store_ids) at ANY point in [a, b].

    b defaults to a, which gives the point-in-time "ranged on this date" set.
    Over a window the listing period has to OVERLAP [a, b] rather than merely
    cover its last day: a SKU that sold on the 3rd and delisted on the 10th is
    in the numerator for a month window, so it has to be in the denominator
    too. Anchoring on b alone was what let % catalogue sold exceed 100%.
    """
    b = a if b is None else b
    sca = d["sca"]
    m = sca["is_purchasable"] & (sca["lf"] <= b) & (sca["lt"].isna() | (sca["lt"] >= a))
    if store_ids is not None:
        m &= sca["store_id"].isin(store_ids)
    return set(sca[m]["sku_id"])


def _top_n_to_share(g: "pd.Series", share: float = 0.8) -> int:
    """Count of top SKUs (by sales) needed to reach `share` of the total."""
    g = g.sort_values(ascending=False)
    tot = g.sum()
    if tot <= 0:
        return 0
    cum = g.cumsum() / tot
    return int((cum < share).sum()) + 1


def _new_sku_share(d: dict, w: "pd.DataFrame", on_date) -> float:
    """Sales share of SKUs launched within 30 days of on_date."""
    sku = d["sku"]
    new_ids = set(sku[sku["_l"] > on_date - pd.Timedelta(days=30)]["sku_id"])
    tot = w["net_sales_inr"].sum()
    if tot <= 0:
        return 0.0
    return float(w[w["sku_id"].isin(new_ids)]["net_sales_inr"].sum() / tot * 100)


def _day_metrics(d: dict, a, b, kind=None) -> dict:
    """One window's worth of the stat-band / catalog-pulse metrics."""
    ssd = d["ssd"]
    m = (ssd["_d"] >= a) & (ssd["_d"] <= b)
    if kind:
        m &= ssd["kind"] == kind
    w = ssd[m]
    sales = float(w["net_sales_inr"].sum())
    days = (b - a).days + 1
    active = int(w[w["units"] > 0]["sku_id"].nunique())
    store_ids = d["phys"] if kind == "physical" else (d["online"] if kind == "online" else None)
    rng = _ranged(d, a, b, store_ids)
    pct_sold = (active / len(rng) * 100) if rng else None
    g = w.groupby("sku_id")["net_sales_inr"].sum()
    n80 = _top_n_to_share(g) if len(g) else 0
    nshare = _new_sku_share(d, w, b)
    exp = d["fsku"]
    exp = exp[(exp["_d"] >= a) & (exp["_d"] <= b)]
    if kind:
        # `kind` is carried on the frame (see _base) rather than re-mapped from
        # store_id per call: the reduced read has already rolled stores up.
        exp = exp[exp["kind"] == kind]
    expected = float(exp["forecast_net_sales_inr"].sum())
    vs = ((sales / expected - 1) * 100) if expected else None
    return {"sales": sales, "days": days, "active": active, "ranged": len(rng),
            "pctSold": pct_sold, "n80": n80, "newSkuShare": nshare,
            "expected": expected, "vs": vs}


def _pulse_windows(d: dict, kind) -> dict:
    """7 daily rows, then an averages-and-totals section (per the mockup)."""
    D = d["D"]
    daily = []
    for i in range(7):
        dd = D - pd.Timedelta(days=i)
        # isDay / isWeekend are computed here, not sniffed from the label in the
        # renderer: the board colours % sold and SKUs-to-80 against a PER-DAY
        # target, and picks the weekday or weekend figure per row. Both facts are
        # properties of the window, so they travel with it.
        daily.append({"label": dd.strftime("%Y-%m-%d"), "note": "yesterday" if i == 0 else "",
                      "perDay": False, "isDay": True,
                      "isWeekend": dd.day_name() in ("Saturday", "Sunday"),
                      **_day_metrics(d, dd, dd, kind)})
    m0 = D.replace(day=1)
    prev_end = m0 - pd.Timedelta(days=1)
    m1 = prev_end.replace(day=1)

    def row(label, note, mm, per_day):
        return {"label": label, "note": note, "perDay": per_day,
                "isDay": False, "isWeekend": False, **mm}

    aggregates = [
        row("7-day average", "per day", _day_metrics(d, D - pd.Timedelta(days=6), D, kind), True),
        row("30-day average", "per day", _day_metrics(d, D - pd.Timedelta(days=29), D, kind), True),
        row(f"{D.strftime('%B')} so far", "avg per day", _day_metrics(d, m0, D, kind), True),
        row(f"{D.strftime('%B')} · total", f"{(D - m0).days + 1} of {D.days_in_month} days",
            _day_metrics(d, m0, D, kind), False),
        row(f"{m1.strftime('%B')} · total", "full month", _day_metrics(d, m1, prev_end, kind), False),
    ]
    return {"daily": daily, "aggregates": aggregates}


def _clean(obj):
    """NaN/±inf → None, recursively — those are not JSON-compliant and would 500."""
    if isinstance(obj, dict):
        return {k: _clean(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_clean(v) for v in obj]
    if isinstance(obj, float) and not math.isfinite(obj):
        return None
    return obj


# The catalogue breadth targets are the design partner's — an 11-store chain
# ranging ~2,000 SKUs a store. A brand folder carries no targets of its own for
# these, and the chain's "≥30% of ranged SKUs sold a day" painted a 4,078-SKU
# online catalogue red every day (PilotStore, 4-Oct-2026: 4–6%). So a brand gets
# no targets — and the board and the pulse card draw no verdict colour.
LEGACY_CATALOG_TARGETS = {"pctSoldWeekday": 30, "pctSoldWeekend": 35, "skusTo80": 60, "newSkuShare": [8, 15]}


def _catalog_targets():
    """The catalogue targets the stat band and catalog pulse judge against:
    the legacy chain's in legacy mode, none (null) for a brand."""
    return None if _brand.current() is not None else dict(LEGACY_CATALOG_TARGETS)


@prod_router.get("/catalog")
@heavy
def product_catalog():
    d = _base()
    D = d["D"]
    is_weekend = D.day_name() in ("Saturday", "Sunday")
    m = _day_metrics(d, D, D)
    mv = _day_metrics(d, D, D, "physical")
    mw = _day_metrics(d, D, D, "online")
    newest_age = int((D - d["sku"]["_l"].max()).days)
    return _clean({
        "latest": D.strftime("%Y-%m-%d"),
        "isWeekend": is_weekend,
        "targets": _catalog_targets(),
        "statBand": {
            "sales": {"value": m["sales"], "vs": m["vs"], "retail": mv["sales"], "web": mw["sales"]},
            "pctSold": {"value": m["pctSold"], "active": m["active"], "ranged": m["ranged"]},
            "skusTo80": {"value": m["n80"]},
            "newSkuShare": {"value": m["newSkuShare"], "newestAgeDays": newest_age},
        },
        "pulse": {name: _pulse_windows(d, kind)
                  for name, kind in (("all", None), ("physical", "physical"), ("online", "online"))},
    })


# ── /top-sellers (component: ranked_action_list) ────────────────────────────────
@prod_router.get("/top-sellers")
@heavy
def product_top_sellers():
    """Ranked by units in the chosen window × channel — 9 panes, paged on the
    frontend. Ports build_board_product.card_top_sellers."""
    d = _base()
    D = d["D"]
    ssd = d["ssd"]
    label = catalogue_labels(d["sku"])
    # the raw title for the pulse contribution rows, which tell shared names apart themselves
    name = dict(zip(d["sku"]["sku_id"], d["sku"]["sku_name"]))
    cat = dict(zip(d["sku"]["sku_id"], d["sku"]["category"]))
    price = dict(zip(d["sku"]["sku_id"], d["sku"]["list_price"]))
    image = dict(zip(d["sku"]["sku_id"], d["sku"]["image_path"])) if "image_path" in d["sku"].columns else {}
    ranks = [("yday", D, D), ("d7", D - pd.Timedelta(days=6), D), ("d30", D - pd.Timedelta(days=29), D)]
    chans = [("all", None), ("physical", "physical"), ("online", "online")]
    panes: dict[str, dict] = {}
    for rk, a, b in ranks:
        for ck, kind in chans:
            uy = _units_by_sku(ssd, D, D, kind)
            u7 = _units_by_sku(ssd, D - pd.Timedelta(days=6), D, kind)
            u30 = _units_by_sku(ssd, D - pd.Timedelta(days=29), D, kind)
            uwin = _units_by_sku(ssd, a, b, kind)
            wall = _units_by_sku(ssd, a, b, None)          # own units all channels, same window
            wonline = _units_by_sku(ssd, a, b, "online")   # own web units, same window
            g = uwin[uwin > 0].sort_values(ascending=False)
            tot = float(g.sum())
            rows = []
            webshares = []
            for i, sid in enumerate(g.index):
                own_total = float(wall.get(sid, 0))
                own_web = float(wonline.get(sid, 0))
                ws = (own_web / own_total * 100) if own_total else None
                if ws is not None:
                    webshares.append(ws)
                rows.append({
                    "rank": i + 1, "name": label[str(sid)], "cat": cat.get(sid, ""),
                    "image": image.get(sid) or None,
                    "unitsYest": int(uy.get(sid, 0)),
                    "pctUnits": (float(g[sid]) / tot * 100) if tot else 0,
                    "u7": int(u7.get(sid, 0)), "u30": int(u30.get(sid, 0)),
                    "webShare": ws, "price": _n_or_none(price.get(sid)),
                })
            n = len(g)
            sel = list(g.index)
            avg = {
                "unitsYest": float(g.mean()) if n else 0,
                "pctUnits": (100 / n) if n else 0,
                "u7": float(u7[u7.index.isin(sel)].mean()) if n else 0,
                "u30": float(u30[u30.index.isin(sel)].mean()) if n else 0,
                "webShare": float(np.mean(webshares)) if webshares else 0,
                "price": float(np.mean([price.get(s) for s in sel if pd.notna(price.get(s))])) if n else 0,
            }
            panes[f"{rk}|{ck}"] = {"rows": rows, "average": avg, "nSelling": n}
    return _clean({"latest": D.strftime("%Y-%m-%d"), "totalSkus": int(d["sku"].shape[0]), "panes": panes,
                   "contrib": _contribution(d, name, cat,
                                            dict(zip(d["sku"]["sku_id"], d["sku"]["subcategory"])))})


# ── the contribution cards' rows (Product pulse cards 3-5) ──────────────────────
# Net sales, not units x list price, and shares of the WHOLE catalogue's net
# sales, not of the rows listed: the pulse cards used to rebuild both in the
# API server from the units panes above (2-Oct-2026, PilotStore: "Socks - Sushi"
# read 5.3% of the listed rows against 5.4% of the day). One computation, here.
CONTRIB_TOP = 9
# The move a gainer/decliner must clear. ₹10k was sized for the eleven-store
# chain, where 1% of an average day is far above it, so the floor there stays
# ₹10k; a smaller business gets 1% of its own average day (the 7 days before
# the latest), rounded to ₹100 and never below ₹100 — otherwise its gainers and
# decliners are permanently empty.
GAIN_FLOOR_MAX = 10_000
GAIN_FLOOR_SHARE = 0.01
GAIN_FLOOR_MIN = 100


def gain_floor(avg_day_sales: float) -> int:
    """The rupee move a SKU must clear to be listed as a gainer or decliner."""
    scaled = round(max(avg_day_sales, 0.0) * GAIN_FLOOR_SHARE / 100) * 100
    return int(min(GAIN_FLOOR_MAX, max(GAIN_FLOOR_MIN, scaled)))


def _contribution(d: dict, name: dict, cat: dict, sub: dict) -> dict:
    """Yesterday against the average day of the 7 days BEFORE it (the cards'
    stated window), all channels. Every SKU that sold in either window gets a
    row; the three lists are the cards' selections of those rows. `subcategory`
    rides along so a card can tell apart two SKUs that share a name (a Shopify
    brand: two products with one title, told apart only by their handle)."""
    D = d["D"]
    ssd = d["ssd"]
    a7, b7 = D - pd.Timedelta(days=7), D - pd.Timedelta(days=1)

    def net(a, b, kind=None) -> "pd.Series":
        return _window(ssd, a, b, kind).groupby("sku_id")["net_sales_inr"].sum().astype(float)

    y_all, y_web = net(D, D), net(D, D, "online")
    w_all, w_web = net(a7, b7) / 7.0, net(a7, b7, "online") / 7.0
    y_tot, w_tot = float(y_all.sum()), float(w_all.sum())
    floor = gain_floor(w_tot)

    rows = []
    for sid in sorted(set(y_all.index) | set(w_all.index)):
        yv, wv = float(y_all.get(sid, 0.0)), float(w_all.get(sid, 0.0))
        if yv == 0 and wv == 0:
            continue
        rows.append({
            "skuId": str(sid), "name": name.get(sid, sid), "cat": cat.get(sid, ""),
            "subcategory": sub.get(sid) if isinstance(sub.get(sid), str) else None,
            "netYest": yv, "netPrior7Day": wv,
            "shareYest": (yv / y_tot * 100) if y_tot else 0.0,
            "sharePrior7": (wv / w_tot * 100) if w_tot else 0.0,
            "deltaPct": (yv / wv - 1) * 100 if wv else None,
            "deltaNet": yv - wv,
            "webYest": (float(y_web.get(sid, 0.0)) / yv * 100) if yv else None,
            "webPrior7": (float(w_web.get(sid, 0.0)) / wv * 100) if wv else None,
        })
    top = sorted((r for r in rows if r["netYest"] > 0), key=lambda r: (-r["netYest"], r["skuId"]))[:CONTRIB_TOP]
    gainers = sorted((r for r in rows if r["deltaNet"] >= floor),
                     key=lambda r: (-r["deltaNet"], r["skuId"]))[:CONTRIB_TOP]
    decliners = sorted((r for r in rows if r["deltaNet"] <= -floor),
                       key=lambda r: (r["deltaNet"], r["skuId"]))[:CONTRIB_TOP]
    return {
        "window7": [a7.strftime("%Y-%m-%d"), b7.strftime("%Y-%m-%d")],
        "netYest": y_tot, "netPrior7Day": w_tot,
        "top": CONTRIB_TOP, "gainFloor": floor,
        "contributors": top, "gainers": gainers, "decliners": decliners,
    }


# ── /winners-losers (component: sectioned_table, two modes) ─────────────────────
def _classify_skus(d: dict) -> list:
    """One classification per SKU: quadrant (fixed on the 30-day forecast band),
    velocity deltas for all three windows, contribution, GM contribution,
    retail/web split, unit price. Ports build_board_product.classify_skus, with
    the per-window groupbys precomputed once (not per-SKU) for speed."""
    D, ssd, sku, fsku = d["D"], d["ssd"], d["sku"], d["fsku"]
    names = dict(zip(sku["sku_id"], sku["sku_name"]))
    cat = dict(zip(sku["sku_id"], sku["category"]))
    price = dict(zip(sku["sku_id"], sku["list_price"]))
    images = dict(zip(sku["sku_id"], sku["image_path"]))

    w30 = _window(ssd, D - pd.Timedelta(days=29), D)
    # The band covers the SAME 30 days as the actual it is compared with
    # (w30: D-29 … D). It used to start a day later (29 days of band against
    # 30 days of sales), which tipped SKUs over the top of their band — on
    # PilotStore 3 of 145 "Emerging" were inside it (4-Oct-2026).
    f30 = fsku[(fsku["_d"] >= D - pd.Timedelta(days=29)) & (fsku["_d"] <= D)]
    band = f30.groupby("sku_id").agg(lo=("lower_80_units", "sum"), hi=("upper_80_units", "sum"))
    act = w30.groupby("sku_id")["units"].sum()
    sales30 = w30.groupby("sku_id")["net_sales_inr"].sum()
    cogs30 = w30.groupby("sku_id")["cogs_inr"].sum()
    tot_sales = float(sales30.sum())
    tot_gp = float((sales30 - cogs30.reindex(sales30.index, fill_value=0)).sum())
    g = sales30.sort_values(ascending=False)
    high_contrib = set(g.index[:_top_n_to_share(g)])
    web30 = w30[w30["kind"] == "online"].groupby("sku_id")["net_sales_inr"].sum()
    ret30 = w30[w30["kind"] == "physical"].groupby("sku_id")["net_sales_inr"].sum()

    def sums(a, b):
        w = _window(ssd, a, b).groupby("sku_id")
        return w["units"].sum(), w["net_sales_inr"].sum()

    yb_u, yb_v = sums(D - pd.Timedelta(days=7), D - pd.Timedelta(days=1))   # yday base (÷7)
    _, yc_v = sums(D, D)
    _, d7c_v = sums(D - pd.Timedelta(days=6), D)
    d7p_u, d7p_v = sums(D - pd.Timedelta(days=13), D - pd.Timedelta(days=7))
    _, d30c_v = sums(D - pd.Timedelta(days=29), D)
    d30p_u, d30p_v = sums(D - pd.Timedelta(days=59), D - pd.Timedelta(days=30))

    def vel(sid, rk):
        if rk == "yday":
            bu, bv, cv = yb_u.get(sid, 0) / 7, yb_v.get(sid, 0) / 7, yc_v.get(sid, 0)
        elif rk == "d7":
            bu, bv, cv = d7p_u.get(sid, 0), d7p_v.get(sid, 0), d7c_v.get(sid, 0)
        else:
            bu, bv, cv = d30p_u.get(sid, 0), d30p_v.get(sid, 0), d30c_v.get(sid, 0)
        if bu < 20 and bv < 2000:   # min-base gate: one stray sale can't spike a dead SKU
            return None
        return ((cv / bv - 1) * 100) if bv else None

    ranged_today = _ranged(d, D)
    # The catalogue-wide label (dim_sku.display_name): one name per SKU on every list.
    label = catalogue_labels(sku)
    out = []
    for sid in sku["sku_id"]:
        a = float(act.get(sid, 0))
        lo, hi = band["lo"].get(sid, np.nan), band["hi"].get(sid, np.nan)
        if pd.isna(lo) or pd.isna(hi):
            status = "steady"
        elif a > hi:
            status = "accel"
        elif a < lo:
            status = "decl"
        else:
            status = "steady"
        if (a == 0) and (sid in ranged_today):
            quad = "Dormant"
        elif status == "accel":
            quad = "Winner" if sid in high_contrib else "Emerging"
        elif status == "decl":
            quad = "Protect" if sid in high_contrib else "Exit?"
        else:
            quad = "Steady"
        s30 = float(sales30.get(sid, 0))
        gp = s30 - float(cogs30.get(sid, 0))
        rv, wv = float(ret30.get(sid, 0)), float(web30.get(sid, 0))
        out.append({
            "sku": sid, "name": label[str(sid)], "cat": cat.get(sid, ""),
            "image": images.get(sid),
            "quad": quad, "s30": s30,
            "gmContrib": (gp / tot_gp * 100) if tot_gp else 0,
            "contrib": (s30 / tot_sales * 100) if tot_sales else 0,
            "split": (f"{rv / (rv + wv) * 100:.0f} / {wv / (rv + wv) * 100:.0f}" if (rv + wv) else "—"),
            "price": _n_or_none(price.get(sid)),
            "vel": {rk: vel(sid, rk) for rk in ("yday", "d7", "d30")},
            # ADDITIVE (24-Nov-2026): the 30 days before, in rupees, so a card can
            # say "₹31.1k, down from ₹68.4k" instead of a velocity percentage.
            "s30Prior": float(d30p_v.get(sid, 0)),
        })
    return out


@prod_router.get("/winners-losers")
@heavy
def product_winners_losers():
    d = _base()
    return _clean({
        "latest": d["D"].strftime("%Y-%m-%d"),
        "rows": _classify_skus(d),
        "velLabels": {"yday": "yest vs own 7d avg", "d7": "last 7d vs prior 7d", "d30": "last 30d vs prior 30d"},
    })


# ── /sku-maturity (component: dual_table) ───────────────────────────────────────
# A cohort reads "ahead of" / "behind" the catalogue curve only past this many
# percentage points at its milestone; inside it the tile says "in line with
# the catalogue's usual curve". The exceptions card uses the SAME edge, so the
# action can never call "behind" a cohort its own tile calls "in line"
# (4-Oct-2026: a 25-SKU cohort 3.2 points behind was flagged while the tile
# read it as in line).
COHORT_CURVE_EDGE_PP = 8


def _forecast_days(ws, we, fmax):
    """Days of the window [ws, we] the forecast reaches (it ends at fmax)."""
    if pd.isna(fmax) or fmax < ws:
        return 0
    return (min(we, fmax) - ws).days + 1


def _is_opportunity(up, covered_days):
    """An occasion is an opportunity only when last year's window ran above its
    baseline and the forecast covers some of this year's window."""
    return up is not None and up > 0 and covered_days > 0


def _worst_behind_cohort(pane):
    """The cohort furthest behind the whole-catalogue curve, among those the
    maturity tile itself reads as behind (gap <= -COHORT_CURVE_EDGE_PP); None
    when every cohort is in line or ahead."""
    worst = None
    for r in pane["cohorts"]:
        if r.get("gap") is not None and r["gap"] <= -COHORT_CURVE_EDGE_PP and (worst is None or r["gap"] < worst["gap"]):
            k = r["milestoneKey"]
            worst = {"label": r["label"], "note": r["note"], "n": r["n"], "key": k,
                     "val": r[k], "base": pane["whole"][k], "gap": r["gap"]}
    return worst


def _cohort_gap(r):
    """First available milestone (D5, else D15, else D30) — for the 'ahead/behind
    the catalogue curve' read AND the exceptions card, from one source."""
    for k in ("d5", "d15", "d30"):
        if r.get(k) is not None:
            return k
    return None


def _maturity_pane(D, sku_base, ssd_full, cohorts_meta, cutoff, data_start, kind):
    ssd = ssd_full if kind is None else ssd_full[ssd_full["kind"] == kind]
    first_sale = ssd[ssd["units"] > 0].groupby("sku_id")["_d"].min()
    sku = sku_base.copy()
    # An empty pane (no sale in this channel — a Shopify brand has no
    # physical channel) maps to all-NaT; pandas 3 refuses Series.map with an
    # empty datetime mapping (it tries a float64 cast).
    sku["first_sale"] = (sku["sku_id"].map(first_sale) if len(first_sale)
                         else pd.Series(pd.NaT, index=sku.index, dtype=first_sale.dtype))
    sku["age_days"] = (D - sku["_l"]).dt.days

    def milestone(subset, N):
        elig = subset[(subset["age_days"] >= N) & (subset["_l"] >= data_start)]
        if not len(elig):
            return None
        hit = elig[elig["first_sale"].notna() & ((elig["first_sale"] - elig["_l"]).dt.days <= N)]
        return len(hit) / len(elig) * 100

    def cohort_row(label, note, subset):
        n = len(subset)
        d0, d5, d15, d30 = (milestone(subset, N) for N in (0, 5, 15, 30))
        till = (subset["first_sale"].notna().sum() / n * 100) if n else None
        w = ssd[ssd["sku_id"].isin(set(subset["sku_id"]))]
        ut = float(w["units"].sum())
        web = (float(w[w["kind"] == "online"]["units"].sum()) / ut * 100) if ut else None
        price = float(subset["list_price"].mean()) if n else None
        return {"label": label, "note": note, "n": n, "nMeas": int((subset["_l"] >= data_start).sum()),
                "d0": d0, "d5": d5, "d15": d15, "d30": d30, "till": till, "web": web, "price": price}

    whole = cohort_row("Whole catalogue", f"all {len(sku)} SKUs, by their own launch date", sku)
    mile_ref = {"d5": whole["d5"], "d15": whole["d15"], "d30": whole["d30"]}
    cohorts = []
    for m in cohorts_meta[cohorts_meta["_cd"] >= cutoff].itertuples():
        subset = sku[sku["cohort_id"] == m.cohort_id]
        note = (f"{m.drop_name} · drop launch" if m.source == "drop_launch"
                else f"{len(subset)} SKU{'s' if len(subset) != 1 else ''} launched within 7 days of each other")
        r = cohort_row(m.cohort_label, note, subset)
        k = _cohort_gap(r)
        gap = (r[k] - mile_ref[k]) if (k and mile_ref.get(k) is not None) else None
        r["read"] = ("still maturing" if k is None else
                     "" if gap is None else
                     f"ahead of the catalogue's {k.upper()} curve" if gap >= COHORT_CURVE_EDGE_PP else
                     f"behind the catalogue's {k.upper()} curve" if gap <= -COHORT_CURVE_EDGE_PP else
                     "in line with the catalogue's usual curve")
        r["milestoneKey"] = k
        r["gap"] = gap
        cohorts.append(r)

    # new-SKU contribution by age
    buckets = (("d1", 0, 0), ("new", 1, 7), ("m1", 8, 15), ("m2", 16, 30), ("old", 31, None))
    lmap = dict(zip(sku["sku_id"], sku["_l"]))

    def age_row(label, note, a, b):
        w = _window(ssd, a, b).copy()
        if not len(w):
            return {"win": label, "note": note, "buckets": {}, "webShare": None}
        w["age"] = (w["_d"] - w["sku_id"].map(lmap)).dt.days
        tot = float(w["units"].sum())
        out = {}
        for key, lo, hi in buckets:
            m = w["age"] >= lo
            if hi is not None:
                m &= w["age"] <= hi
            sub = w[m]
            out[key] = (float(sub["units"].sum()) / tot * 100) if tot else None
        # ONE web share for the row's whole window, not one per age bucket. The
        # tile already has an Overall/Retail/Website filter, so five per-bucket
        # web columns restated the filter five times; this is the web share of
        # the same window the Window column names. Within a channel pane it reads
        # as that pane implies — 0% on retail, 100% on website.
        web = (float(w[w["kind"] == "online"]["units"].sum()) / tot * 100) if tot else None
        return {"win": label, "note": note, "buckets": out, "webShare": web}

    m0 = D.replace(day=1); m0e = m0 - pd.Timedelta(days=1); m1 = m0e.replace(day=1); m1e = m1 - pd.Timedelta(days=1); m2 = m1e.replace(day=1)
    age_rows = [age_row(dd.strftime("%Y-%m-%d"), "yesterday" if i == 0 else "", dd, dd)
                for i, dd in enumerate(D - pd.Timedelta(days=k) for k in range(3))]
    age_rows += [
        age_row("Last 7 days", "1–7 days ago", D - pd.Timedelta(days=6), D),
        age_row("8–15 days ago", "", D - pd.Timedelta(days=14), D - pd.Timedelta(days=7)),
        age_row("16–30 days ago", "", D - pd.Timedelta(days=29), D - pd.Timedelta(days=15)),
        age_row("Last 30 days", "", D - pd.Timedelta(days=29), D),
        age_row(m1.strftime("%B"), "full month", m1, m0e),
        age_row(m2.strftime("%B"), "full month", m2, m1e),
    ]
    return {"whole": whole, "cohorts": cohorts, "ageRows": age_rows}


@prod_router.get("/sku-maturity")
@heavy
def product_sku_maturity():
    d = _base()
    D = d["D"]
    ssd = d["ssd"]
    data_start = ssd["_d"].min()
    sku = d["sku"].merge(
        get_table("sku_cohort")[["sku_id", "cohort_id"]].drop_duplicates("sku_id"), on="sku_id", how="left")
    coh = get_table("sku_cohort").copy()
    coh["_cd"] = pd.to_datetime(coh["cohort_date"])
    cohorts_meta = (coh[["cohort_id", "_cd", "cohort_label", "source", "drop_name"]]
                    .drop_duplicates("cohort_id").sort_values("_cd", ascending=False))
    cutoff = D - pd.DateOffset(months=3)
    n_hidden = int((cohorts_meta["_cd"] < cutoff).sum())
    panes = {name: _maturity_pane(D, sku, ssd, cohorts_meta, cutoff, data_start, kind)
             for name, kind in (("all", None), ("physical", "physical"), ("online", "online"))}
    n_pre = int((sku["_l"] < data_start).sum())
    # worst-gap recent cohort vs the whole-catalogue curve (all channels) — for exceptions
    worst = None
    for r in panes["all"]["cohorts"]:
        if r.get("gap") is not None and r["gap"] < 0 and (worst is None or r["gap"] < worst["gap"]):
            worst = {"label": r["label"], "note": r["note"], "n": r["n"],
                     "key": r["milestoneKey"], "val": r[r["milestoneKey"]], "gap": r["gap"]}
    return _clean({
        "latest": D.strftime("%Y-%m-%d"),
        "dataStart": data_start.strftime("%Y-%m-%d"),
        "nSku": int(d["sku"].shape[0]), "nPreWindow": n_pre, "nHidden": n_hidden,
        "panes": panes, "worstCohort": worst,
    })


# ── /attributes (component: sectioned_table, faceted per-dimension) ─────────────
_ATTR_DIMS = [
    ("__category__", "Category"), ("__priceband__", "Price band"),
    ("colour_family", "Colour"), ("brand_ip", "Character / IP"),
    ("material_class", "Material"), ("size_class", "Size"),
    ("utility", "Utility"), ("breakability", "Breakability"),
    ("giftability", "Giftability"), ("personalisable", "Personalisable"),
    ("gender_skew", "Gender skew"),
]

# Labels for the attribute codes a Shopify brand's exporter writes.
_ATTR_LABELS = {"product_type": "Product type", "vendor": "Vendor", "tag": "Tag",
                "variant_option": "Option", "option": "Option"}


def _attr_dims(sa) -> list[tuple[str, str]]:
    """The facets the attribute card shows. Legacy: the fixed _ATTR_DIMS
    (PilotStore's nine attribute codes). A brand folder: category and price band,
    then the codes its sku_attribute actually carries, in sorted order."""
    if _brand.current() is None:
        return _ATTR_DIMS
    codes = sorted({str(c) for c in sa["attribute_code"].dropna().unique()}) if len(sa) else []
    return _ATTR_DIMS[:2] + [(c, _ATTR_LABELS.get(c, c.replace("_", " ").capitalize())) for c in codes]


def _attr_value_map(d, sa, code):
    if code == "__category__":
        return dict(zip(d["sku"]["sku_id"], d["sku"]["category"]))
    if code == "__priceband__":
        return dict(zip(d["sku"]["sku_id"], d["sku"]["price_band"]))
    sub = sa[sa["attribute_code"] == code]
    return dict(zip(sub["sku_id"], sub["value_text"]))


def _attr_table(d, sa, inv_d, stock_share, names, code, label, unit_mode):
    D, ssd = d["D"], d["ssd"]
    vmap = _attr_value_map(d, sa, code)
    metric = "net_sales_inr" if unit_mode == "value" else "units"

    def share(a, b):
        w = _window(ssd, a, b).copy()
        w["attr"] = w["sku_id"].map(vmap)
        tot = float(w[metric].sum())
        g = w.groupby("attr")[metric].sum()
        return (g / tot * 100) if tot else pd.Series(dtype=float)

    sy, s7, s15, s30 = (share(a, b) for a, b in (
        (D, D), (D - pd.Timedelta(days=6), D), (D - pd.Timedelta(days=14), D), (D - pd.Timedelta(days=29), D)))
    wy = _window(ssd, D, D).copy(); wy["attr"] = wy["sku_id"].map(vmap)
    unitsy = wy.groupby("attr")["units"].sum()
    w30 = _window(ssd, D - pd.Timedelta(days=29), D).copy(); w30["attr"] = w30["sku_id"].map(vmap)
    units30 = w30.groupby("attr")["units"].sum()
    sales30 = w30.groupby("attr")["net_sales_inr"].sum()
    values = [v for v in sorted(set(vmap.values()) - {None, np.nan},
                                key=lambda v: -(s30.get(v, 0) if hasattr(s30, "get") else 0)) if isinstance(v, str)]
    rows = []
    for v in values:
        ss = stock_share.get(v, 0)
        idx = (s30.get(v, 0) / ss * 100) if ss else None
        skus_here = [s for s, vv in vmap.items() if vv == v]
        by_sku = w30[w30["sku_id"].isin(skus_here)].groupby("sku_id")["net_sales_inr"].sum()
        own_tot = float(by_sku.sum())
        top5 = by_sku.sort_values(ascending=False).head(5)
        rows.append({
            "value": v, "unitsYest": int(unitsy.get(v, 0)),
            "shareYest": float(sy.get(v, 0)), "share7": float(s7.get(v, 0)),
            "share15": float(s15.get(v, 0)), "share30": float(s30.get(v, 0)),
            "units30": int(units30.get(v, 0)), "sales30": float(sales30.get(v, 0)),
            "index": (float(idx) if idx is not None and np.isfinite(idx) else None),
            "topSkus": [{"name": names.get(s, str(s)), "sharePct": (float(sv) / own_tot * 100) if own_tot else 0, "sales": float(sv)}
                        for s, sv in top5.items()],
        })
    return {"code": code, "label": label, "nValues": len(values),
            "unitsTot": int(w30["units"].sum()), "salesTot": float(w30["net_sales_inr"].sum()), "rows": rows}


@prod_router.get("/attributes")
@heavy
def product_attributes():
    d = _base()
    D = d["D"]
    names = catalogue_labels(d["sku"])
    sa = get_table("sku_attribute")
    # Capital per SKU on ONE snapshot day — the only thing this card wants from
    # a 748,440-row fact, and the whole network (no store split on this card).
    inv_d = sql_reduce.frame("product attributes snapshot", "inventory_snapshot", lambda inv: (f"""
        SELECT sku_id, CAST(sum(stock_value_inr) AS BIGINT) AS stock_value_inr
        FROM read_parquet({inv}) WHERE snapshot_date = CAST(? AS DATE)
        GROUP BY 1 ORDER BY 1
    """, [D.strftime("%Y-%m-%d")]))
    attr_dims = _attr_dims(sa)
    dims = {}
    for mode in ("count", "value"):
        tables = []
        for code, label in attr_dims:
            vmap = _attr_value_map(d, sa, code)
            stock = inv_d.assign(attr=inv_d["sku_id"].map(vmap))
            stot = float(stock["stock_value_inr"].sum())
            stock_share = (stock.groupby("attr")["stock_value_inr"].sum() / stot * 100) if stot else pd.Series(dtype=float)
            tables.append(_attr_table(d, sa, inv_d, stock_share, names, code, label, mode))
        dims[mode] = tables
    return _clean({"latest": D.strftime("%Y-%m-%d"), "nDims": len(attr_dims), "dims": dims})


# ── /demand-calendar (component: row_drill_panel) ───────────────────────────────
_RAMP_OFFSETS = (-21, -14, -7, -3, 0)


def _net_per_day(ssd, a, b):
    w = _window(ssd, a, b)
    n = (b - a).days + 1
    return (float(w["net_sales_inr"].sum()) / n) if n else 0.0


def _uplift_vs_baseline(ssd, ws, we, base_days=14):
    perday = _net_per_day(ssd, ws, we)
    base = _net_per_day(ssd, ws - pd.Timedelta(days=base_days), ws - pd.Timedelta(days=1))
    up = ((perday / base - 1) * 100) if base else None
    return up, base


def _ramp_bars(ssd, occ_date, base_perday):
    vals = []
    for t in _RAMP_OFFSETS:
        v = _net_per_day(ssd, occ_date + pd.Timedelta(days=t), occ_date + pd.Timedelta(days=t))
        vals.append(((v / base_perday - 1) * 100) if base_perday else 0)
    maxv = max(vals + [1])
    bars = [{"t": ("peak" if t == 0 else f"T{t}"),
             "v": up, "h": (max(4, min(52, int(52 * max(up, 0) / maxv))) if maxv > 0 else 4)}
            for t, up in zip(_RAMP_OFFSETS, vals)]
    return bars, vals


def _ramp_start_label(vals):
    peak = max(vals) if vals else 0
    if peak <= 0:
        return "gradual"
    for t, v in zip(_RAMP_OFFSETS, vals):
        if v >= 0.3 * peak:
            return "peak" if t == 0 else f"T{t}"
    return f"T{_RAMP_OFFSETS[0]}"


def _cat_uplift(ssd, cat_map, ws, we, base_days=14):
    w = _window(ssd, ws, we).copy(); w["cat"] = w["sku_id"].map(cat_map)
    bw = _window(ssd, ws - pd.Timedelta(days=base_days), ws - pd.Timedelta(days=1)).copy()
    bw["cat"] = bw["sku_id"].map(cat_map)
    nd = (we - ws).days + 1
    cur = w.groupby("cat")["net_sales_inr"].sum() / nd
    base = bw.groupby("cat")["net_sales_inr"].sum() / base_days
    out = []
    for c in set(cur.index) | set(base.index):
        ba = float(base.get(c, 0))
        if ba < 200:
            continue
        out.append((c, (float(cur.get(c, 0)) / ba - 1) * 100))
    out.sort(key=lambda x: -x[1])
    return out


def _occ_detail(ssd, cat_map, names, ws, we, occ_date, base_perday):
    cats = _cat_uplift(ssd, cat_map, ws, we)[:4]
    g = _window(ssd, ws, we).groupby("sku_id")["units"].sum().sort_values(ascending=False).head(4)
    bars, _ = _ramp_bars(ssd, occ_date, base_perday)
    return {
        "cats": [{"name": c, "uplift": v} for c, v in cats],
        "topSkus": [{"name": names.get(s, s), "units": int(u)} for s, u in g.items()],
        "rampBars": bars,
        "prepare": {"leadCat": cats[0][0] if cats else None, "leadUplift": cats[0][1] if cats else None},
    }


@prod_router.get("/demand-calendar")
@heavy
def product_demand_calendar():
    d = _base()
    D, ssd = d["D"], d["ssd"]
    names = catalogue_labels(d["sku"])
    cat_map = dict(zip(d["sku"]["sku_id"], d["sku"]["category"]))
    docc = get_table("dim_occasion").copy()
    for c, col in (("_occ", "occasion_date"), ("_ws", "window_start"), ("_we", "window_end")):
        docc[c] = pd.to_datetime(docc[col])

    # AHEAD (next ~145 days, vs prior-year comparable)
    af = docc[docc["_occ"] > D].sort_values("_occ").copy()
    af["days_out"] = (af["_occ"] - D).dt.days
    af = af[af["days_out"] <= 145]
    ahead, nearest = [], None
    for _, o in af.iterrows():
        prior = docc[(docc["occasion_code"] == o["occasion_code"]) & (docc["year"] == o["year"] - 1)]
        row = {"daysOut": int(o["days_out"]), "name": o["occasion_name"], "peak": o["_occ"].strftime("%Y-%m-%d"),
               "rampStarts": "gradual", "lastComparable": "—",
               "whatWorked": "first tracked year — no prior-year comparable in this data window",
               "signal": "no comparable year", "signalTone": "mut", "drill": None}
        if len(prior):
            p = prior.iloc[0]
            up, base = _uplift_vs_baseline(ssd, p["_ws"], p["_we"])
            cats = _cat_uplift(ssd, cat_map, p["_ws"], p["_we"])
            row["whatWorked"] = ", ".join(f"{c} {v:+.0f}%" for c, v in cats[:2]) if cats else "no clear signal"
            _, vals = _ramp_bars(ssd, p["_occ"], base)
            row["rampStarts"] = _ramp_start_label(vals)
            row["signal"], row["signalTone"] = (
                ("stock ahead of the ramp", "neg") if (up is not None and up >= 40)
                else ("review range depth", "warn") if (up is not None and up >= 15)
                else ("steady, no special buy", "mut"))
            row["lastComparable"] = f"{o['occasion_code']} '{int(p['year']) % 100:02d}"
            row["drill"] = _occ_detail(ssd, cat_map, names, p["_ws"], p["_we"], p["_occ"], base)
            if nearest is None:
                wd = (o["_we"] - o["_ws"]).days + 1
                # Only the days the forecast reaches are priced, against as many days just gone.
                covered = _forecast_days(o["_ws"], o["_we"], d["fsku"]["_d"].max() if len(d["fsku"]) else pd.NaT)
                fwd = float(d["fsku"][(d["fsku"]["_d"] >= o["_ws"]) & (d["fsku"]["_d"] <= o["_we"])]["forecast_net_sales_inr"].sum()) if covered else None
                recent = float(_window(ssd, D - pd.Timedelta(days=covered - 1), D)["net_sales_inr"].sum()) if covered else 0.0
                nearest = {"name": o["occasion_name"], "daysOut": int(o["days_out"]), "windowDays": wd,
                           "fwdDays": covered,
                           "fwdTotal": fwd, "vsRecent": ((fwd / recent - 1) * 100) if (recent and fwd is not None) else None,
                           "up": up, "worked": row["whatWorked"], "signal": row["signal"]}
        ahead.append(row)

    # BEHIND (occasions + drops, last ~95 days)
    behind = []
    bf = docc[docc["_occ"] <= D].copy()
    bf["days_ago"] = (D - bf["_occ"]).dt.days
    bf = bf[bf["days_ago"] <= 95].sort_values("days_ago")
    for _, o in bf.iterrows():
        we_c = min(o["_we"], D)
        up, base = _uplift_vs_baseline(ssd, o["_ws"], we_c)
        cats = _cat_uplift(ssd, cat_map, o["_ws"], we_c)
        headline = ((f"{up:+.0f}% uplift vs baseline" if up is not None else "no baseline signal")
                    + (f"; {cats[0][0]} led at {cats[0][1]:+.0f}%" if cats else ""))
        status = "closed" if o["_we"] < D else "read so far"
        behind.append({"kind": "occasion", "labelWhen": f"{int(o['days_ago'])}d ago", "name": o["occasion_name"],
                       "type": "occasion", "window": f"{o['_ws'].strftime('%d %b')} → {o['_we'].strftime('%d %b')}",
                       "headline": headline, "status": status, "statusTone": "mut" if status == "closed" else "warn",
                       "drill": _occ_detail(ssd, cat_map, names, o["_ws"], we_c, o["_occ"], base)})
    ddrop = get_table("dim_drop")
    bdrop = get_table("bridge_drop_sku")
    for dr in ddrop.itertuples():
        launch, end = pd.Timestamp(dr.launch_date), pd.Timestamp(dr.range_end_date)
        if end < D - pd.Timedelta(days=95) or launch > D:
            continue
        end_c = min(end, D)
        skus_here = set(bdrop[bdrop["drop_id"] == dr.drop_id]["sku_id"])
        w = _window(ssd, launch, end_c)
        units_sold = int(w[w["sku_id"].isin(skus_here)]["units"].sum())
        planned = int(bdrop[bdrop["drop_id"] == dr.drop_id]["units_planned"].sum())
        days_live = (end_c - launch).days + 1
        window_days = (end - launch).days + 1
        status = "live" if end >= D else "closed"
        behind.append({"kind": "drop", "labelWhen": "live" if status == "live" else f"{(D - end).days}d ago",
                       "name": dr.drop_name, "type": "drop",
                       "window": f"{launch.strftime('%d %b')} → {'running' if status == 'live' else end.strftime('%d %b')}",
                       "headline": f"day {days_live} of {window_days} · {units_sold} units sold network-wide for these {len(skus_here)} SKUs (not a sell-through rate)",
                       "status": status, "statusTone": "warn" if status == "live" else "mut",
                       "drill": {"cohort": {"skus": len(skus_here), "planned": planned, "sold": units_sold}}})
    return _clean({"latest": D.strftime("%Y-%m-%d"), "ahead": ahead, "behind": behind, "nearestSignal": nearest})


def _is_deleted_cat(c) -> bool:
    return not isinstance(c, str) or not c.strip() or c.strip().lower().startswith("deleted")


def _family_of(sid, sku: "pd.DataFrame", rows: list) -> "dict | None":
    """The other listings of the same product (identical `sku_name`), with
    their 30-day sales now and before, or None when there are none or they
    sold nothing in either window."""
    if "sku_name" not in sku.columns:
        return None
    raw = dict(zip(sku["sku_id"].astype(str), sku["sku_name"]))
    name = raw.get(str(sid))
    if not isinstance(name, str) or not name.strip():
        return None
    others = [r for r in rows if str(r["sku"]) != str(sid) and raw.get(str(r["sku"])) == name]
    now = sum(r["s30"] for r in others)
    before = sum(r.get("s30Prior", 0.0) for r in others)
    if not others or (now <= 0 and before <= 0):
        return None
    top = max(others, key=lambda r: r["s30"] - r.get("s30Prior", 0.0))
    return {"name": name, "listings": len(others), "s30": now, "s30Prior": before,
            "top": {"name": top["name"], "shortName": short_label(top["name"]), "s30": top["s30"], "s30Prior": top.get("s30Prior", 0.0)}}


# ── /exceptions — "What needs you today" (component: summary_queue) ──────────────
@prod_router.get("/exceptions")
@heavy
def product_exceptions():
    """Every number is this board's own, computed the same way the source card
    computes it (classify_skus, the cohort maturity gap, the nearest occasion) —
    so the exceptions panel can never disagree with the card it points at."""
    d = _base()
    D, ssd = d["D"], d["ssd"]
    sku = d["sku"]
    items = []

    # 1 — worst declining SKU (red)
    rows = _classify_skus(d)
    disc = set(sku[sku["discontinued_date"].notna() & (pd.to_datetime(sku["discontinued_date"]) <= D)]["sku_id"])
    protect = sorted((r for r in rows if r["quad"] == "Protect" and r["sku"] not in disc), key=lambda r: -r["s30"])
    exitq = sorted((r for r in rows if r["quad"] == "Exit?" and r["sku"] not in disc), key=lambda r: -r["s30"])
    worst = protect[0] if protect else (exitq[0] if exitq else None)
    outside = True
    if worst is None:
        outside = False
        cands = [r for r in rows if r["sku"] not in disc and r["vel"]["d30"] is not None and r["vel"]["d30"] < 0]
        cands.sort(key=lambda r: r["s30"] * abs(r["vel"]["d30"]), reverse=True)
        worst = cands[0] if cands else None
    if worst is not None:
        vel_rk = next((rk for rk in ("d30", "d7", "yday") if worst["vel"][rk] is not None), None)
        # skuId is ADDITIVE (4-Sep, HANDOFF §18.3): the api-server's
        # actions-across-boards scan merges this item with Inventory & Cash's
        # items on the same physical SKU by id — names are not unique. The
        # board tile ignores it.
        item = {"tone": "neg", "type": "decliningSku", "name": worst["name"], "skuId": worst["sku"], "outside": outside,
                "s30": worst["s30"], "contrib": worst["contrib"],
                "vel": (worst["vel"][vel_rk] if vel_rk else None), "velKey": vel_rk,
                # ADDITIVE (24-Nov-2026, plain-language cards): the short name a
                # person would say, and the 30 days before in rupees.
                "shortName": short_label(worst["name"]), "s30Prior": worst["s30Prior"]}
        # The same product under other listings (same sku_name, a re-listing —
        # PilotStore's Batman #4380 lost sales while #8668 gained them). Facts
        # only: the card says buyers MAY have moved; it never claims it.
        fam = _family_of(worst["sku"], sku, rows)
        if fam:
            item["family"] = fam
        items.append(item)

    # 2 — worst-gap recent cohort behind the whole-catalogue curve (amber):
    # only a cohort the maturity tile itself reads as "behind" (past the edge).
    ss = ssd["_d"].min()
    sku_c = sku.merge(get_table("sku_cohort")[["sku_id", "cohort_id"]].drop_duplicates("sku_id"), on="sku_id", how="left")
    coh = get_table("sku_cohort").copy(); coh["_cd"] = pd.to_datetime(coh["cohort_date"])
    cmeta = (coh[["cohort_id", "_cd", "cohort_label", "source", "drop_name"]]
             .drop_duplicates("cohort_id").sort_values("_cd", ascending=False))
    pane = _maturity_pane(D, sku_c, ssd, cmeta, D - pd.DateOffset(months=3), ss, None)
    worst_c = _worst_behind_cohort(pane)
    if worst_c:
        # ADDITIVE (2-Oct-2026): the cohort's members and launch date, so the
        # actions scan can investigate the cohort's own sales (sales_sku_day
        # filtered to these SKUs). The board tile ignores both.
        meta = cmeta[cmeta["cohort_label"] == worst_c["label"]].head(1)
        if len(meta):
            cid = meta["cohort_id"].iloc[0]
            worst_c["cohortDate"] = meta["_cd"].iloc[0].strftime("%Y-%m-%d")
            worst_c["skuIds"] = sorted(str(s) for s in sku_c[sku_c["cohort_id"] == cid]["sku_id"])
        items.append({"tone": "warn", "type": "behindCohort", **worst_c})

    # 3 — nearest upcoming occasion with a real prior-year signal (green): last
    # year's window ran ABOVE its baseline (an occasion that lowered sales is
    # no opportunity — PilotStore's Maha Navami ran −30.6%, 4-Oct-2026), and the
    # forecast covers at least one day of this year's window (fwdDays says how
    # many; a window past the horizon is never priced as if covered).
    docc = get_table("dim_occasion").copy()
    for c, col in (("_occ", "occasion_date"), ("_ws", "window_start"), ("_we", "window_end")):
        docc[c] = pd.to_datetime(docc[col])
    cat_map = dict(zip(sku["sku_id"], sku["category"]))
    af = docc[docc["_occ"] > D].sort_values("_occ")
    af = af[(af["_occ"] - D).dt.days <= 145]
    fmax = d["fsku"]["_d"].max() if len(d["fsku"]) else pd.NaT
    for _, o in af.iterrows():
        prior = docc[(docc["occasion_code"] == o["occasion_code"]) & (docc["year"] == o["year"] - 1)]
        if not len(prior):
            continue
        p = prior.iloc[0]
        up, _ = _uplift_vs_baseline(ssd, p["_ws"], p["_we"])
        wd = (o["_we"] - o["_ws"]).days + 1
        covered = _forecast_days(o["_ws"], o["_we"], fmax)
        if not _is_opportunity(up, covered):
            continue
        # A category the catalogue no longer has ("Deleted product") is no lead to act on.
        cats = [c for c in _cat_uplift(ssd, cat_map, p["_ws"], p["_we"]) if not _is_deleted_cat(c[0])]
        worked = ", ".join(f"{c} {v:+.0f}%" for c, v in cats[:2]) if cats else "no clear signal"
        fwd = float(d["fsku"][(d["fsku"]["_d"] >= o["_ws"]) & (d["fsku"]["_d"] <= o["_we"])]["forecast_net_sales_inr"].sum())
        # Like for like: the forecast's covered days against as many days just gone.
        recent = float(_window(ssd, D - pd.Timedelta(days=covered - 1), D)["net_sales_inr"].sum())
        items.append({"tone": "pos", "type": "opportunity", "name": o["occasion_name"],
                      "daysOut": int((o["_occ"] - D).days), "windowDays": wd, "fwdTotal": fwd,
                      # ADDITIVE (4-Oct-2026): how many of the window's days the forecast covers.
                      "fwdDays": covered,
                      "vsRecent": ((fwd / recent - 1) * 100) if recent else None, "up": up, "worked": worked})
        break

    return _clean({"latest": D.strftime("%Y-%m-%d"), "items": items})
