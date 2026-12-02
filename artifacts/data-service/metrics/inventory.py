"""
v4 inventory metric functions — Inventory & Cash board.

Every function reuses the board's own base (`v3._inventory_base`) and shared
definitions (`v3.frozen_rows`, `v3.stockout_rows`, `v3._compute_transfers`), so
the tile and Ask compute one number, never two. Parameterised by dimension and
filters; slice a metric, never duplicate it per value.
"""
from __future__ import annotations

import sys
from datetime import date as Date, timedelta

import pandas as pd

import sql_reduce
import v3
from date_window import resolve_window

from metrics.errors import MetricNotComputable, MetricUnsupported


def _apply_filters(df: pd.DataFrame, filters, allow_missing: bool = False) -> pd.DataFrame:
    """Apply call-time filters, failing closed on a column this frame lacks.

    allow_missing=True is for the SECOND frame of a two-frame metric (e.g. the
    sales side of a turns ratio, which has no age_bucket): the other frame is
    responsible for that column, and the caller has already checked it exists
    on at least one. It is never a licence to ignore a filter nothing honours.
    """
    for f in filters or []:
        col, op, val = f.get("column"), f.get("op"), f.get("value")
        if col not in df.columns:
            if allow_missing:
                continue
            raise MetricUnsupported(
                f"cannot filter by {col!r} — not a column of this metric's data "
                f"(available: {', '.join(sorted(df.columns))})"
            )
        if op == "eq":
            df = df[df[col] == val]
        elif op == "in":
            df = df[df[col].isin(val if isinstance(val, list) else [val])]
        elif op == "gte":
            df = df[df[col] >= val]
        elif op == "lte":
            df = df[df[col] <= val]
        elif op == "gt":
            df = df[df[col] > val]
        elif op == "lt":
            df = df[df[col] < val]
    return df


def _check_dims(df: pd.DataFrame, dimension) -> list:
    """Requested dimensions, or a refusal if this frame cannot provide one.

    Dropping an unrecognised dimension is the same silent failure as dropping
    a filter: "dead stock by campaign" would quietly return the ungrouped
    network total, which reads as an answer. Refuse instead.
    """
    dims = [d for d in (dimension or []) if d in df.columns]
    missing = [d for d in (dimension or []) if d not in df.columns]
    if missing:
        raise MetricUnsupported(
            f"cannot group by {', '.join(repr(d) for d in missing)} — not a column of this "
            f"metric's data (available: {', '.join(sorted(df.columns))})"
        )
    return dims


def _emit_sum(df: pd.DataFrame, value_col: str, dimension):
    dims = _check_dims(df, dimension)
    if dims:
        g = df.groupby(dims, as_index=False)[value_col].sum()
        return [
            {**{d: r[d] for d in dims}, "value": float(r[value_col])}
            for _, r in g.iterrows()
        ]
    return float(df[value_col].sum()) if len(df) else None


def _emit_count(df: pd.DataFrame, dimension):
    dims = _check_dims(df, dimension)
    if dims:
        g = df.groupby(dims, as_index=False).size()
        return [
            {**{d: r[d] for d in dims}, "value": float(r["size"])}
            for _, r in g.iterrows()
        ]
    return float(len(df))


def capital_in_stock(dimension=None, filters=None, date_range=None):
    m, _ = v3._inventory_base()
    return _emit_sum(_apply_filters(m, filters), "stock_value_inr", dimension)


def frozen_capital(dimension=None, filters=None, date_range=None):
    m, _ = v3._inventory_base()
    return _emit_sum(_apply_filters(v3.frozen_rows(m), filters), "stock_value_inr", dimension)


def transfer_freeable(dimension=None, filters=None, date_range=None):
    m, _ = v3._inventory_base()
    t = v3._compute_transfers(m)
    if not len(t):
        return 0.0
    # The transfer table only has from_store_id/to_store_id — a plain
    # "store_id" filter/dimension used to be silently dropped (not a
    # recognised column), so every store's filtered call returned the
    # unfiltered network total. "store_id" here means the store the cash is
    # freed FROM — the transfer's source, whose surplus stock is what's
    # moving out — so alias it onto from_store_id.
    t = t.assign(store_id=t["from_store_id"])
    return _emit_sum(_apply_filters(t, filters), "value_released_inr", dimension)


def stockouts_on_sellers(dimension=None, filters=None, date_range=None):
    m, _ = v3._inventory_base()
    return _emit_count(_apply_filters(v3.stockout_rows(m), filters), dimension)


def stockout_risk_per_day(dimension=None, filters=None, date_range=None):
    m, _ = v3._inventory_base()
    outs = _apply_filters(v3.stockout_rows(m), filters).copy()
    outs["risk_inr"] = outs.vel15 * outs.list_price
    return _emit_sum(outs, "risk_inr", dimension)


# ── stock-out lost sales — HANDOFF-actions-across-boards.md §19.3 ─────────────
# A stock-out's revenue effect is NOT a slice of net sales (so RCA's filtered
# re-measure / contributionPct cannot honestly produce a share for it), but it
# can be estimated a different, physically-grounded way: this store's OWN
# in-stock sell-through for the SKU (same store's recent history, never a
# network average) × the days it sat at zero × the price it realises here.
# Assumptions stated wherever it renders: demand on a zero-stock day is
# displaced, not substituted to another SKU or store; sell-through on the
# zero days would have matched the in-stock days. An estimate, never a
# verified cause.
STOCKOUT_VELOCITY_LOOKBACK_DAYS = 28  # in-stock history read before the window
STOCKOUT_MIN_INSTOCK_DAYS = 7         # fewer in-stock days → velocity not estimable

_LOST_SALES_ROW_COLS = [
    "store_id", "store_name", "sku_id", "sku_name", "category",
    "zero_days", "instock_days", "velocity_per_day", "price_inr", "value",
]


def _lost_sales_scope(start: str, end: str, hist_start: str, phys) -> pd.DataFrame:
    """zero_days + in-stock velocity inputs per (store, SKU), in one statement.

    The pandas body this replaces read BOTH 700K-row facts whole to answer a
    question about ~35 snapshot days. `instock` joins the raw sales rows rather
    than a pre-aggregate on purpose: sales_sku_day is unique on
    (date, store_id, sku_id), so the join is 1:1 and `instock_days` is a row
    count either way — but pre-aggregating would silently change that if the
    fact ever gained a second row per key.
    """
    ids, params = sql_reduce.in_list(sorted(phys))
    return sql_reduce.frame("stockout lost sales scope", ("inventory_snapshot", "sales_sku_day"),
                            lambda inv, ssd: (f"""
        WITH scope AS (
            SELECT substr(CAST(snapshot_date AS VARCHAR), 1, 10) AS day,
                   store_id, sku_id, qty_on_hand
            FROM read_parquet({inv})
            WHERE snapshot_date >= CAST(? AS DATE) AND snapshot_date <= CAST(? AS DATE)
              AND store_id IN {ids}
        ), zero AS (
            SELECT store_id, sku_id, CAST(count(*) AS BIGINT) AS zero_days
            FROM scope WHERE day >= ? AND qty_on_hand = 0 GROUP BY 1, 2
        ), sales AS (
            SELECT substr(CAST(date AS VARCHAR), 1, 10) AS day, store_id, sku_id, units, net_sales_inr
            FROM read_parquet({ssd})
            WHERE date >= CAST(? AS DATE) AND date <= CAST(? AS DATE)
        ), instock AS (
            SELECT s.store_id, s.sku_id, CAST(count(*) AS BIGINT) AS instock_days,
                   CAST(sum(coalesce(sa.units, 0)) AS DOUBLE) AS units,
                   CAST(sum(coalesce(sa.net_sales_inr, 0)) AS DOUBLE) AS rupees
            FROM scope s LEFT JOIN sales sa
              ON sa.day = s.day AND sa.store_id = s.store_id AND sa.sku_id = s.sku_id
            WHERE s.qty_on_hand > 0 GROUP BY 1, 2
        )
        SELECT z.store_id, z.sku_id, z.zero_days, i.instock_days, i.units, i.rupees
        FROM zero z LEFT JOIN instock i ON i.store_id = z.store_id AND i.sku_id = z.sku_id
        ORDER BY z.store_id, z.sku_id
    """, [hist_start, end, *params, start, hist_start, end]))


def _stockout_lost_sales_rows(date_range) -> tuple[pd.DataFrame, tuple[str, str]]:
    """One row per SKU × physical store that sat at zero on hand on at least one
    snapshot day of the window, with the estimate's inputs beside the value.

    Selling gate is v3.STOCKOUT_MIN_VELOCITY (the board's own "ranged and
    selling" rule): a SKU this store does not sell is not a lost sale when it
    is out. Rows with fewer than STOCKOUT_MIN_INSTOCK_DAYS in-stock days keep
    their zero_days but carry no velocity/price/value — listed, not estimated.
    """
    sku = v3.get_table("dim_sku")
    sku = sku[sku.is_current.astype(bool)]
    phys = v3._phys_store_ids()
    names = v3._store_names()

    latest = v3._snapshot_latest_date()
    window = resolve_window(latest, date_range or {"lastNDays": 7})
    start, end = window if window else (latest, latest)
    start = start or (Date.fromisoformat(end) - timedelta(days=6)).isoformat()
    end = end or latest
    hist_start = (Date.fromisoformat(start) - timedelta(days=STOCKOUT_VELOCITY_LOOKBACK_DAYS)).isoformat()

    rows = _lost_sales_scope(start, end, hist_start, phys)
    if rows.empty:
        return pd.DataFrame(columns=_LOST_SALES_ROW_COLS), (start, end)
    rows["instock_days"] = rows.instock_days.fillna(0).astype(int)
    rows = rows.merge(sku[["sku_id", "sku_name", "category", "list_price"]], on="sku_id", how="left")
    enough = rows.instock_days >= STOCKOUT_MIN_INSTOCK_DAYS
    rows["velocity_per_day"] = (rows.units / rows.instock_days).where(enough)
    realized = (rows.rupees / rows.units).where(rows.units > 0)
    rows["price_inr"] = realized.fillna(rows.list_price).where(enough)
    # Not a seller at this store → not a lost sale (board gate, guideline 1.4).
    rows = rows[rows.velocity_per_day.isna() | (rows.velocity_per_day > v3.STOCKOUT_MIN_VELOCITY)].copy()
    rows["value"] = rows.velocity_per_day * rows.zero_days * rows.price_inr
    rows["store_name"] = rows.store_id.map(lambda s: names.get(s, s))
    return rows[_LOST_SALES_ROW_COLS].reset_index(drop=True), (start, end)


def stockout_lost_sales(dimension=None, filters=None, date_range=None):
    """Estimated revenue foregone to stock-outs in the window (default: the
    latest 7 snapshot days), physical stores.

    Per SKU × store: in-stock sell-through (units/day on days with stock, over
    the 28 days before the window plus the window's own in-stock days) × days
    at zero on hand × realised price at that store (list price when the SKU
    never sold there in the history) — summed. Filter/group by store_id,
    sku_id, category. Grouped by sku_id the rows carry zero_days,
    instock_days, velocity_per_day and price_inr so the estimate can be shown
    with its inputs; grouped coarser they carry skus and zero_days totals.
    """
    rows, _ = _stockout_lost_sales_rows(date_range)
    rows = _apply_filters(rows, filters)
    dims = _check_dims(rows, dimension)
    if not dims:
        return float(rows.value.fillna(0).sum())
    sku_grain = "sku_id" in dims or "sku_name" in dims
    out = []
    for key, g in rows.groupby(dims, sort=True):
        keys = key if isinstance(key, tuple) else (key,)
        row = {**{d: k for d, k in zip(dims, keys)}, "value": _num(g.value.fillna(0).sum())}
        row["zero_days"] = int(g.zero_days.sum())
        if sku_grain:
            r = g.iloc[0]
            row["sku_name"] = r.sku_name
            row["store_name"] = r.store_name
            row["instock_days"] = int(r.instock_days)
            row["velocity_per_day"] = _num(r.velocity_per_day) if pd.notna(r.velocity_per_day) else None
            row["price_inr"] = _num(r.price_inr) if pd.notna(r.price_inr) else None
            row["estimable"] = bool(pd.notna(r.value))
        else:
            row["skus"] = int(len(g))
        out.append(row)
    return out


# ── working-capital ratios ────────────────────────────────────────────────────
# These used to call the board tile's endpoint and read a finished scalar off
# the result. That made them unfilterable AND ungroupable: a store-scoped call
# silently returned the network number (dead_stock_value answered Rs 98.8L for
# every store in the chain). They now compute over the same frames the tile
# uses, through _apply_filters/_emit_*, so a slice is honoured or refused —
# never ignored. Parity holds because the inputs are v3's own memoised frames
# and shared predicates, not a second implementation of the rules.
def _num(x):
    return None if x is None else float(x)


def dead_stock_value(dimension=None, filters=None, date_range=None):
    """Dead capital — store-dead (transfer) + network-dead (markdown/kill).
    Group by dead_kind for the split (matches the dead-stock tile's two sections),
    or by store_id/sku_id/category, or filter to any of them.

    Structurally a subset of frozen_capital, not a coincidence: the dead predicate
    is `(qty_on_hand > 0) & (days_since_last_sale >= dead_floor) & (vel30 < 0.03)`
    — the middle clause is frozen_rows()'s entire definition, ANDed with two further
    restrictions. dead_stock_value can therefore never exceed frozen_capital by construction.
    """
    m, _ = v3._inventory_base()
    # dead_rows on the FULL frame — netVel30 ("moves anywhere?") is a network
    # fact, so it must be computed before any store filter narrows the frame.
    return _emit_sum(_apply_filters(v3.dead_rows(m), filters), "stock_value_inr", dimension)


def return_exposure_value(dimension=None, filters=None, date_range=None):
    """Return-driven inventory exposure — refund cost (money already paid out)
    plus the rupee value of returns disposed 'restock' (capital that went back
    onto the shelf instead of exiting via writeoff/RTV), trailing 28 days.

    Reuses v3.return_exposure_rows() — the SAME per-SKU frame the
    inventory-aging:return-exposure board card reads — so a slice here can
    never disagree with the card. Group by sku_id/category, or filter to
    stuck=True for the "piling back up" subset only.
    """
    df = v3.return_exposure_rows()
    return _emit_sum(_apply_filters(df, filters), "exposure_inr", dimension)


def _window_frames(date_range=None, days=7):
    """The (inventory, sales) pair for the trailing window the working-capital
    ratios are defined over — physical stores only, matching the scorecard.

    Returns (inv_win, ssd_win, n_days). Default window is the latest 7 days,
    which is the row _scorecard_latest_week used to read.
    """
    phys = v3._phys_store_ids()
    latest = _physical_sales_latest_date(phys)
    if latest is None:
        # No sale on record at a stock-holding store, so there is no day for
        # the window to end on — a brand whose stock sits at locations while
        # its orders are booked to the online store, or a network with no
        # physical stores at all. Refused (NOT_COMPUTABLE), never a parse
        # error: this used to be pd.Timestamp("None") and a 500.
        raise MetricNotComputable(
            "no sales are recorded at the stock-holding stores, so there is no window "
            "to measure stock against sales over",
            "Sales recorded at the stores that hold the stock")
    n = int((date_range or {}).get("lastNDays") or days)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()

    # Every COLUMN survives the reduced read — a filter or dimension here can
    # name any of them — but only the window's DAYS do: 7 to 30 days of two
    # facts that hold 540, which is the whole difference between ~10,000 rows
    # and 1.3 million.
    inv_win = _physical_snapshot_rows(phys, start, latest)
    ssd_win = _physical_sales_rows(phys, start, latest)
    return inv_win, ssd_win, (ssd_win.date.nunique() or 1)


def _physical_sales_latest_date(phys) -> "str | None":
    """max(date) of sales_sku_day over the PHYSICAL network — the anchor the
    working-capital ratios' window ends at. Deliberately not the whole fact's
    max: the web store can record a day the shops did not. None when no
    physical store has a sale on record (or there is no physical store)."""
    if not phys:
        return None
    ids, params = sql_reduce.in_list(sorted(phys))
    out = sql_reduce.frame("physical sales latest date", "sales_sku_day", lambda ssd: (
        f"SELECT CAST(max(date) AS VARCHAR) AS d FROM read_parquet({ssd}) WHERE store_id IN {ids}", params))
    d = out.iloc[0]["d"]
    return None if d is None or (isinstance(d, float) and pd.isna(d)) else str(d)[:10]


def _physical_snapshot_rows(phys, start: str, end: str) -> pd.DataFrame:
    ids, params = sql_reduce.in_list(sorted(phys))
    return sql_reduce.frame("physical snapshot window", "inventory_snapshot", lambda inv: (f"""
        SELECT substr(CAST(snapshot_date AS VARCHAR), 1, 10) AS snapshot_date, store_id, sku_id,
               qty_on_hand, unit_cost, stock_value_inr, days_since_last_sale
        FROM read_parquet({inv})
        WHERE store_id IN {ids} AND snapshot_date >= CAST(? AS DATE) AND snapshot_date <= CAST(? AS DATE)
        ORDER BY snapshot_date, store_id, sku_id
    """, [*params, start, end]))


def _physical_sales_rows(phys, start: str, end: str) -> pd.DataFrame:
    ids, params = sql_reduce.in_list(sorted(phys))
    return sql_reduce.frame("physical sales window", "sales_sku_day", lambda ssd: (f"""
        SELECT substr(CAST(date AS VARCHAR), 1, 10) AS date, store_id, sku_id, units,
               gross_sales_inr, discount_inr, net_sales_inr, cogs_inr
        FROM read_parquet({ssd})
        WHERE store_id IN {ids} AND date >= CAST(? AS DATE) AND date <= CAST(? AS DATE)
        ORDER BY date, store_id, sku_id
    """, [*params, start, end]))


def _ratio_by(dimension, filters, date_range, fn, days=7):
    """Run one working-capital ratio, grouped by `dimension` or as a scalar.

    `fn(inv_win, ssd_win, n_days)` returns the ratio for one slice. Grouping
    re-runs it per group rather than dividing sums of ratios, which would be
    wrong. Filters are applied to both frames and must be honoured by at least
    one of them — an unknown column raises inside _apply_filters.
    """
    inv_win, ssd_win, n_days = _window_frames(date_range, days)
    # `category` lives on the SKU, not on either daily frame: carry it onto both
    # (from the same base frame every Inventory & Cash tile reads) so a ratio
    # can be read per category — the grain the cover band is judged at on the
    # actions look-back scan. Same merge inventory_to_sales_index makes.
    if "category" in (dimension or []) or any(f.get("column") == "category" for f in (filters or [])):
        m, _ = v3._inventory_base()
        sku_cat = m[["sku_id", "category"]].drop_duplicates("sku_id")
        if "category" not in inv_win.columns:
            inv_win = inv_win.merge(sku_cat, on="sku_id", how="left")
        if "category" not in ssd_win.columns:
            ssd_win = ssd_win.merge(sku_cat, on="sku_id", how="left")
    inv_win = _apply_filters(inv_win, filters)
    ssd_win = _apply_filters(ssd_win, filters, allow_missing=True)

    dims = [d for d in (dimension or []) if d in inv_win.columns and d in ssd_win.columns]
    if not dims:
        if dimension:
            raise MetricUnsupported(
                f"{', '.join(dimension)} is not a dimension of this metric "
                f"(available: {', '.join(sorted(set(inv_win.columns) & set(ssd_win.columns)))})"
            )
        return _num(fn(inv_win, ssd_win, n_days))

    out = []
    for key, inv_g in inv_win.groupby(dims, as_index=False, sort=True):
        keys = key if isinstance(key, tuple) else (key,)
        mask = pd.Series(True, index=ssd_win.index)
        for d, k in zip(dims, keys):
            mask &= ssd_win[d] == k
        v = fn(inv_g, ssd_win[mask], n_days)
        out.append({**dict(zip(dims, keys)), "value": _num(v)})
    return out


def _avg_inv(inv_win):
    s = inv_win.groupby("snapshot_date").stock_value_inr.sum()
    return float(s.mean()) if len(s) else None


def days_of_cover(dimension=None, filters=None, date_range=None):
    """Days of cover — average inventory ÷ trailing daily COGS."""
    def f(inv_win, ssd_win, n_days):
        avg, cogs = _avg_inv(inv_win), float(ssd_win.cogs_inr.sum())
        daily = cogs / n_days
        return avg / daily if (avg and daily) else None
    return _ratio_by(dimension, filters, date_range, f)


def turns(dimension=None, filters=None, date_range=None):
    """Annualised inventory turns — COGS × (365/window) ÷ average inventory."""
    def f(inv_win, ssd_win, n_days):
        avg, cogs = _avg_inv(inv_win), float(ssd_win.cogs_inr.sum())
        return (cogs * (365 / n_days)) / avg if avg else None
    return _ratio_by(dimension, filters, date_range, f)


def gmroi(dimension=None, filters=None, date_range=None):
    """GMROI — annualised gross margin ÷ average inventory at cost."""
    def f(inv_win, ssd_win, n_days):
        avg = _avg_inv(inv_win)
        margin = float(ssd_win.net_sales_inr.sum()) - float(ssd_win.cogs_inr.sum())
        return (margin * (365 / n_days)) / avg if avg else None
    return _ratio_by(dimension, filters, date_range, f)


def aged_pct(dimension=None, filters=None, date_range=None):
    """Share of stock value aged past 60 days, on the window's last snapshot."""
    def f(inv_win, ssd_win, n_days):
        if inv_win.empty:
            return None
        last = inv_win[inv_win.snapshot_date == inv_win.snapshot_date.max()]
        total = float(last.stock_value_inr.sum())
        aged = float(last[last.days_since_last_sale >= 60].stock_value_inr.sum())
        return aged / total * 100 if total else None
    return _ratio_by(dimension, filters, date_range, f)


def avg_stock_age_days(dimension=None, filters=None, date_range=None):
    """Value-weighted average days_since_last_sale over on-hand stock, on the
    window's last snapshot — freshness proxy (no receipt date exists in the
    data). Reuses v3._value_weighted_age, the same helper the stat-band tile
    and scorecard call, so this can never disagree with the board."""
    def f(inv_win, ssd_win, n_days):
        if inv_win.empty:
            return None
        last = inv_win[inv_win.snapshot_date == inv_win.snapshot_date.max()]
        return v3._value_weighted_age(last[last.qty_on_hand > 0])
    return _ratio_by(dimension, filters, date_range, f)


def inventory_to_sales_index(dimension=None, filters=None, date_range=None):
    """Inventory-to-sales index by category (>100 over-stocked, <100 starved).

    Inventory share ÷ sales share × 100. Shares are of the FILTERED universe,
    so "the index by category for one store" compares that store's categories
    against each other, which is the question a store filter is asking.
    """
    m, _ = v3._inventory_base()
    m = _apply_filters(m, filters)
    _, ssd_win, _n = _window_frames(date_range, 7)
    ssd_win = _apply_filters(ssd_win, filters, allow_missing=True)
    if "category" not in ssd_win.columns:
        ssd_win = ssd_win.merge(
            m[["sku_id", "category"]].drop_duplicates("sku_id"), on="sku_id", how="left"
        )

    dims = [d for d in (dimension or ["category"]) if d in m.columns]
    if not dims:
        raise MetricUnsupported("inventory_to_sales_index groups by category (or another column on both frames)")
    inv_tot, sales_tot = float(m.stock_value_inr.sum()), float(ssd_win.net_sales_inr.sum())
    if not inv_tot or not sales_tot:
        return []
    inv_g = m.groupby(dims, as_index=False).stock_value_inr.sum()
    sales_g = ssd_win.groupby(dims, as_index=False).net_sales_inr.sum()
    j = inv_g.merge(sales_g, on=dims, how="left").fillna({"net_sales_inr": 0.0})
    return [
        {**{d: r[d] for d in dims},
         "value": _num((r.stock_value_inr / inv_tot) / (r.net_sales_inr / sales_tot) * 100)
         if r.net_sales_inr else None}
        for _, r in j.iterrows()
    ]


def stockout_rate(dimension=None, filters=None, date_range=None):
    """Share of ranged, selling SKU×store pairs sitting at zero on hand.

    Reads agg_stockout_day — the persisted daily ranged/stocked-out counts that
    the scorecard's own "gaps" note said were missing. Before that table existed
    this was a latest-snapshot proxy reported for every period, and it could not
    be sliced at all.
    """
    so = v3.get_table("agg_stockout_day")
    phys = v3._phys_store_ids()
    so = so[so.store_id.isin(phys)]
    latest = str(so.date.max())
    n = int((date_range or {}).get("lastNDays") or 1)
    start = (pd.Timestamp(latest) - pd.Timedelta(days=n - 1)).date().isoformat()
    so = _apply_filters(so[(so.date >= start) & (so.date <= latest)], filters)

    def rate(df):
        ranged = float(df.ranged_skus.sum())
        return float(df.stockout_skus.sum()) / ranged * 100 if ranged else None

    dims = [d for d in (dimension or []) if d in so.columns]
    if dimension and not dims:
        raise MetricUnsupported(
            f"{', '.join(dimension)} is not a dimension of stockout_rate "
            f"(available: {', '.join(c for c in so.columns if c not in ('ranged_skus', 'stockout_skus'))})"
        )
    if not dims:
        return _num(rate(so))
    return [{**{d: k for d, k in zip(dims, (key if isinstance(key, tuple) else (key,)))},
             "value": _num(rate(g))}
            for key, g in so.groupby(dims, sort=True)]
