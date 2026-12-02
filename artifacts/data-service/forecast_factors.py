"""Forecast factors — which demand drivers a tenant's data can actually support.

The forecast engine (`forecast_engine.py`) never assumes a driver exists. This
stage looks at the data folder (and, for a brand, its `capabilities.json`) and
returns one entry per factor with a status:

    used         the data is there and the engine uses it
    absent       no table / no rows for it (the slot stays empty)
    unreliable   the data exists but the export marks it untrustworthy
    too_short    present, but not enough history to estimate it honestly
    not_modelled present and reliable, but deliberately not a model input
                 (the note says why — usually "not known ahead of the day")

Every factor has a KIND, which decides how the engine may use it:

    calendar     known for future dates (weekday, occasions, holidays, payday,
                 month). A regressor at forecast time.
    driver       a business driver only known after the day (sessions, spend,
                 discounts, launches, stock-outs). Used two ways: (1) to CLEAN
                 history — its effect is estimated and removed before the
                 level and weekday shape are read, so a promo day or a stock-out
                 does not move the baseline; at forecast time it is held at its
                 trailing norm unless a plan for it exists; (2) sessions only:
                 forecast on its own and used as an ensemble member
                 (sales = sessions forecast x value-per-session forecast).
    structure    level and trend — always on when there is any history.

Deterministic, pandas only.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd

# How much history each factor needs before the engine will estimate it.
MIN_DAYS_LEVEL = 14
MIN_DAYS_WEEKDAY = 28
MIN_DAYS_SESSIONS = 56          # sessions member: its own weekday + level model needs 8 weeks
MIN_DAYS_ANNUAL = 730           # month-of-year needs two full years of material sales
MIN_DAYS_DRIVER = 56


@dataclass
class Factor:
    name: str
    kind: str
    status: str
    source: str
    note: str = ""

    def as_dict(self) -> dict:
        return {"name": self.name, "kind": self.kind, "status": self.status,
                "source": self.source, "note": self.note}


@dataclass
class FactorReport:
    factors: "list[Factor]" = field(default_factory=list)

    def used(self, name: str) -> bool:
        return any(f.name == name and f.status == "used" for f in self.factors)

    def as_list(self) -> "list[dict]":
        return [f.as_dict() for f in self.factors]

    def table(self) -> str:
        rows = ["| factor | kind | status | source | note |", "|---|---|---|---|---|"]
        rows += [f"| {f.name} | {f.kind} | {f.status} | {f.source} | {f.note} |" for f in self.factors]
        return "\n".join(rows)


def _read(data: Path, name: str, columns=None) -> "pd.DataFrame | None":
    p = data / f"{name}.parquet"
    if not p.exists():
        return None
    try:
        return pd.read_parquet(p, columns=columns)
    except Exception:
        return None


def capabilities(data: Path) -> dict:
    """A brand folder's capabilities.json (one level above v3/), else {}."""
    for p in (data / "capabilities.json", data.parent / "capabilities.json"):
        if p.exists():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                return {}
    return {}


def _material_days(daily: pd.Series) -> int:
    """Days since sales became material: the first day whose trailing 7-day mean
    reaches 5% of the last 28 days' mean. A store that sold Rs 200 a day for a
    year before it grew 100x has not got a year of usable seasonality."""
    if daily.empty:
        return 0
    recent = daily.tail(28).mean()
    if recent <= 0:
        return 0
    m7 = daily.rolling(7, min_periods=1).mean()
    hit = np.flatnonzero(m7.to_numpy() >= 0.05 * recent)
    return int(len(daily) - hit[0]) if len(hit) else 0


def daily_sessions(data: Path) -> "pd.Series | None":
    """Sessions per day from ShopifyQL's hourly funnel ('overall' rows), or None."""
    s = _read(data, "native_session_funnel_hourly")
    if s is None or s.empty or "sessions" not in s.columns:
        return None
    if "segment_type" in s.columns:
        s = s[s["segment_type"].astype(str) == "overall"]
    if s.empty:
        return None
    d = pd.to_datetime(s["period_start"]).dt.normalize()
    out = s.groupby(d)["sessions"].sum().astype(float)
    out.index.name = "date"
    return out[out > 0]


def detect(data: Path, daily_net: pd.Series) -> FactorReport:
    """The factor report for one data folder. `daily_net` is network net sales
    by day (dense, zero-filled), the series every factor is judged against."""
    caps = capabilities(data)
    flags = caps.get("flags", {}) if isinstance(caps, dict) else {}
    last = daily_net.index.max() if len(daily_net) else None
    hist = int((daily_net > 0).sum())
    material = _material_days(daily_net)
    rep = FactorReport()
    add = rep.factors.append

    add(Factor("level_trend", "structure", "used" if hist >= MIN_DAYS_LEVEL else "too_short",
               "sales_sku_day", f"{hist} selling days"))
    add(Factor("weekday", "calendar", "used" if hist >= MIN_DAYS_WEEKDAY else "too_short",
               "sales_sku_day", "weekday shape from the last 16 weeks, recency-weighted"))

    dd = _read(data, "dim_date")
    occ = _read(data, "dim_occasion")
    if dd is None or occ is None or occ.empty or "days_to_occasion" not in dd.columns:
        add(Factor("occasions", "calendar", "absent", "dim_date + dim_occasion", "no occasion calendar"))
    else:
        dmax = pd.to_datetime(dd["date"].astype(str)).max()
        ahead = (dmax - last).days if last is not None else 0
        add(Factor("occasions", "calendar", "used" if ahead >= 28 else "too_short", "dim_date + dim_occasion",
                   f"Indian occasion calendar, {occ['occasion_code'].nunique()} occasions; "
                   f"calendar runs {ahead} days past the last sale"))
    for name, col in (("holiday", "is_holiday"), ("payday", "is_payday_window")):
        ok = dd is not None and col in dd.columns and bool(dd[col].astype(bool).any())
        add(Factor(name, "calendar", "used" if ok else "absent", f"dim_date.{col}", ""))
    add(Factor("month", "calendar", "used" if material >= MIN_DAYS_ANNUAL else "too_short", "dim_date.month",
               f"{material} days of material sales; month-of-year needs {MIN_DAYS_ANNUAL}"))

    # sessions — the founder's rule: forecast them on their own when there is a history
    sess = daily_sessions(data)
    if sess is None:
        why = "no sessions export" if not flags.get("has_sessions", True) or flags == {} else "sessions table empty"
        add(Factor("sessions", "driver", "absent", "native_session_funnel_hourly",
                   why + " (PilotStore: ShopifyQL throttle fix pending a prod release)"))
    else:
        n = int(len(sess))
        fresh = last is None or (last - sess.index.max()).days <= 2
        st = "used" if n >= MIN_DAYS_SESSIONS and fresh else "too_short"
        add(Factor("sessions", "driver", st, "native_session_funnel_hourly",
                   f"{n} days ({sess.index.min().date()} to {sess.index.max().date()}); "
                   "forecast on their own, x value per session, as an ensemble member"))

    fcv = _read(data, "fact_customer_visit", ["date", "seg"])
    if fcv is None or fcv.empty:
        add(Factor("customer_mix", "driver", "absent", "fact_customer_visit", ""))
    else:
        add(Factor("customer_mix", "driver", "not_modelled", "fact_customer_visit.seg",
                   "fresh vs repeat share is only known after the day and carries no lead; "
                   "kept for diagnostics"))

    spend = _read(data, "fact_meta_ad_day", ["date", "spend_inr"])
    if spend is None or spend.empty:
        add(Factor("marketing_spend", "driver", "absent", "fact_meta_ad_day",
                   "slot ready: daily spend cleans history; a spend plan would make it a regressor"))
    else:
        n = pd.to_datetime(spend["date"].astype(str)).nunique()
        add(Factor("marketing_spend", "driver", "used" if n >= MIN_DAYS_DRIVER else "too_short",
                   "fact_meta_ad_day.spend_inr", f"{n} days; cleans history, held at its 28-day norm ahead"))

    add(Factor("discounts", "driver", "used" if hist >= MIN_DAYS_DRIVER else "too_short",
               "sales_sku_day.discount_inr", "discount share of gross by day; cleans history"))
    add(Factor("launches", "driver", "used" if hist >= MIN_DAYS_DRIVER else "too_short",
               "sales_sku_day first sale",
               "new-SKU share of units cleans history; a new SKU starts at its category launch rate"))

    pc = _read(data, "fact_price_change")
    if pc is None or pc.empty:
        add(Factor("price_changes", "driver", "absent", "fact_price_change", "no price-change history"))
    else:
        add(Factor("price_changes", "driver", "not_modelled", "fact_price_change",
                   f"{len(pc)} changes; SKU revenue is valued at the trailing realised price, "
                   "so a price change reaches the rupee forecast within weeks; elasticity is not modelled"))

    so = _read(data, "agg_stockout_day")
    if flags.get("stock_reliable") is False:
        add(Factor("stockouts", "driver", "unreliable", "inventory", "capabilities.json: stock_reliable = false"))
    elif so is None or so.empty:
        add(Factor("stockouts", "driver", "absent", "agg_stockout_day", ""))
    else:
        add(Factor("stockouts", "driver", "used", "agg_stockout_day",
                   "stock-out share of ranged SKUs cleans history"))
    return rep
