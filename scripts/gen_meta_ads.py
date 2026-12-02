"""
Munim data model v3 — Meta Ads (sample): dim_meta_ad, fact_meta_ad_day, bridge_order_meta_ad.

Why: the public live demo (d2c-analytics-agent, "GG Gifts" sample store) leads with "where is
ad money burning". Munim had no ad-platform data at all — its only "campaigns" are CRM sends
(dim_campaign / comms_send). These three tables add a Meta Ads account for the web store.

RECONCILIATION DECISION (read before changing anything here):
Nothing that already exists is touched. The Meta side is laid on top of the committed web
journey, never the other way round:

  * Every web session whose utm_source is 'instagram' (fact_web_event, the 120-day Pixel
    window) is the landing of a Meta ad click. Each such session is given ONE ad
    (utm_content = ad_id), and every purchase in that session inherits the ad. So
    bridge_order_meta_ad is a one-way derivation from fact_web_event's purchase rows:
    its order_ids are exactly the instagram-session purchases, each order once.
  * Attributed sales are therefore REAL orders: agg_meta_ad_day (a SQL view, v3.SQL_VIEWS)
    joins the bridge to fact_order_line. The generator never writes a sales figure of its own.
  * What the generator does invent is the Meta-side record: daily spend, impressions, link
    clicks, and Meta's OWN purchase count/value (fact_meta_ad_day). Spend follows each
    adset's attributed demand divided by a planned return-on-ad-spend profile, so some
    adsets sit below breakeven for stretches; Meta's own purchase count over-reports the
    joined orders (view-through and modelled conversions), which is the point the product
    makes: judge ads on joined orders, not on Meta's count.

Deterministic: SEED below, no wall clock. Only rng draws, all after the inputs are read.

Run (writes to a scratch dir; copy the three files into data/v3 after reviewing the log):
    python scripts/gen_meta_ads.py --data data/v3 --out <scratch>
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

SEED = 20260928
ATTRIBUTION_UTM_SOURCE = "instagram"

# campaign_id, campaign_name, campaign_type, adsets:
#   (adset_id, adset_name, promoted_category, session_share, roas_plan)
# roas_plan: list of (from_day_index, planned attributed-net-sales ÷ spend). Day 0 is the
# first Pixel day. Breakeven for this store is ~1.95 (1 ÷ ~51% gross margin): the plans put
# two adsets below it for the last weeks and one sliding under it, the rest profitable.
CAMPAIGNS = [
    ("mc_prospecting", "Prospecting · Gifting", "prospecting", [
        ("mas_broad_drinkware", "Broad · Drinkware", "Drinkware", 0.19, [(0, 2.3), (80, 1.45)]),
        ("mas_int_decor", "Interest · Home décor", "Home Decor", 0.12, [(0, 2.6)]),
        ("mas_lal3_buyers", "Lookalike 3% · Purchasers", None, 0.18, [(0, 3.1), (108, 1.7)]),
        ("mas_int_journal", "Interest · Journaling and stationery", "Stationery & Diaries", 0.10, [(0, 2.4), (95, 1.75)]),
    ]),
    ("mc_retargeting", "Retargeting", "retargeting", [
        ("mas_rt7_viewed", "Retarget 7d · Viewed product", None, 0.14, [(0, 4.2)]),
        ("mas_rt30_cart", "Retarget 30d · Added to cart", None, 0.08, [(0, 3.4)]),
    ]),
    ("mc_advantage", "Advantage+ shopping · Catalogue", "advantage_plus", [
        ("mas_adv_catalogue", "Advantage+ · Catalogue", None, 0.19, [(0, 2.25), (70, 2.05)]),
    ]),
]
# Each adset runs two creatives: the launch ad all window, a refresh from REFRESH_DAY that
# takes REFRESH_SHARE of the adset's traffic after it launches.
REFRESH_DAY = 60
REFRESH_SHARE = 0.6
CREATIVES = [("Carousel", "Reel"), ("Static", "UGC video"), ("Reel", "Carousel")]
# Meta's own purchase count ÷ joined orders, by campaign type (view-through + modelled).
META_OVERCOUNT = {"prospecting": 1.45, "retargeting": 1.25, "advantage_plus": 1.6}
CTR = {"prospecting": (0.009, 0.015), "retargeting": (0.018, 0.026), "advantage_plus": (0.011, 0.017)}
CLICKS_PER_SESSION = 1.18   # Meta counts link clicks that never become a Pixel session
SPEND_NOISE = 0.08          # lognormal sigma on daily spend
SPEND_SMOOTH_DAYS = 7       # spend follows a centred 7-day mean of demand, not each day's spike


def log(m: str) -> None:
    print(m, flush=True)


def build_dim() -> pd.DataFrame:
    rows = []
    for ci, (cid, cname, ctype, adsets) in enumerate(CAMPAIGNS):
        for ai, (asid, asname, cat, _share, _plan) in enumerate(adsets):
            first, second = CREATIVES[(ci + ai) % len(CREATIVES)]
            for k, (fmt, day) in enumerate([(first, 0), (second, REFRESH_DAY)]):
                rows.append({
                    "ad_id": f"{asid.replace('mas_', 'mad_')}_{k + 1}",
                    "ad_name": f"{asname.split(' · ')[-1]} · {fmt}",
                    "adset_id": asid, "adset_name": asname,
                    "campaign_id": cid, "campaign_name": cname, "campaign_type": ctype,
                    "promoted_category": cat, "launch_day": day,
                })
    return pd.DataFrame(rows)


def plan_at(plan: list[tuple[int, float]], day: np.ndarray) -> np.ndarray:
    out = np.full(day.shape, plan[0][1], dtype=float)
    for start, value in plan[1:]:
        out[day >= start] = value
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data/v3")
    ap.add_argument("--out", required=True, help="scratch directory; never data/v3 directly")
    a = ap.parse_args()
    data, out = Path(a.data), Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    log("loading instagram sessions and purchases from fact_web_event…")
    ev = pd.read_parquet(data / "fact_web_event.parquet",
                         columns=["event_name", "event_date", "munim_session_id", "utm_source", "order_id"])
    ig = ev[ev.utm_source == ATTRIBUTION_UTM_SOURCE]
    sessions = (ig[ig.event_name == "session_start"][["munim_session_id", "event_date"]]
                .drop_duplicates("munim_session_id").sort_values(["event_date", "munim_session_id"])
                .reset_index(drop=True))
    purchases = (ig[(ig.event_name == "purchase") & ig.order_id.notna()][["order_id", "munim_session_id", "event_date"]]
                 .drop_duplicates("order_id").reset_index(drop=True))
    day0 = pd.Timestamp(ev.event_date.min())
    days = pd.date_range(day0, pd.Timestamp(ev.event_date.max()), freq="D")
    del ev, ig
    fol = pd.read_parquet(data / "fact_order_line.parquet", columns=["order_id", "net_sales_inr"])
    order_ns = fol.groupby("order_id", observed=True).net_sales_inr.sum()
    del fol
    log(f"  {len(sessions):,} instagram sessions, {len(purchases):,} purchases, {days[0].date()} → {days[-1].date()}")

    rng = np.random.default_rng(SEED)
    dim = build_dim()

    # ── sessions → adset → ad (utm_content) ──────────────────────────────────
    adsets = [(cid, ctype, a) for cid, _n, ctype, lst in CAMPAIGNS for a in lst]
    shares = np.array([a[3] for _c, _t, a in adsets])
    shares = shares / shares.sum()
    s_day = (pd.to_datetime(sessions.event_date) - day0).dt.days.to_numpy()
    s_adset = rng.choice(len(adsets), size=len(sessions), p=shares)
    refreshed = (s_day >= REFRESH_DAY) & (rng.random(len(sessions)) < REFRESH_SHARE)
    sessions["adset_id"] = [adsets[i][2][0] for i in s_adset]
    sessions["ad_id"] = [f"{asid.replace('mas_', 'mad_')}_{2 if r else 1}" for asid, r in zip(sessions.adset_id, refreshed)]
    sessions["date"] = pd.to_datetime(sessions.event_date)

    bridge = purchases.merge(sessions[["munim_session_id", "ad_id"]], on="munim_session_id", how="left")
    assert bridge.ad_id.notna().all(), "every instagram purchase must come from an instagram session_start"
    bridge = bridge.rename(columns={"munim_session_id": "session_id", "event_date": "attributed_date"})
    bridge["attributed_date"] = pd.to_datetime(bridge.attributed_date)
    bridge["match_key"] = "utm_content"
    bridge = bridge[["order_id", "ad_id", "session_id", "attributed_date", "match_key"]].sort_values("order_id").reset_index(drop=True)
    assert bridge.order_id.is_unique, "an order is attributed to one ad at most"
    assert bridge.order_id.isin(order_ns.index).all(), "bridge orders must exist in fact_order_line"

    # ── Meta-side daily record per ad ─────────────────────────────────────────
    grid = pd.MultiIndex.from_product([dim.ad_id, days], names=["ad_id", "date"]).to_frame(index=False)
    grid = grid.merge(dim[["ad_id", "adset_id", "campaign_type", "launch_day"]], on="ad_id")
    grid["day"] = (grid.date - day0).dt.days
    grid = grid[grid.day >= grid.launch_day].reset_index(drop=True)

    sess_n = sessions.groupby(["ad_id", "date"]).size().rename("sessions")
    bridge["ns"] = bridge.order_id.map(order_ns).astype(float)
    att = bridge.groupby(["ad_id", "attributed_date"]).agg(orders=("order_id", "size"), ns=("ns", "sum"))
    att.index = att.index.set_names(["ad_id", "date"])
    grid = grid.join(sess_n, on=["ad_id", "date"]).join(att, on=["ad_id", "date"]).fillna({"sessions": 0, "orders": 0, "ns": 0.0})

    plans = {a[0]: a[4] for _c, _t, a in adsets}
    grid["roas_plan"] = 0.0
    for asid, plan in plans.items():
        m = grid.adset_id == asid
        grid.loc[m, "roas_plan"] = plan_at(plan, grid.loc[m, "day"].to_numpy())
    grid = grid.sort_values(["ad_id", "date"]).reset_index(drop=True)
    demand = grid.groupby("ad_id").ns.transform(lambda s: s.rolling(SPEND_SMOOTH_DAYS, center=True, min_periods=1).mean())
    noise = rng.lognormal(0.0, SPEND_NOISE, len(grid))
    grid["spend_inr"] = np.maximum(np.round(demand / grid.roas_plan * noise), 300).astype("int64")

    ctr_lo = grid.campaign_type.map(lambda t: CTR[t][0]).to_numpy()
    ctr_hi = grid.campaign_type.map(lambda t: CTR[t][1]).to_numpy()
    ctr = rng.uniform(ctr_lo, ctr_hi)
    grid["link_clicks"] = np.round(grid.sessions * CLICKS_PER_SESSION + rng.poisson(2, len(grid))).astype("int64")
    grid["impressions"] = np.round(grid.link_clicks / ctr).astype("int64")
    over = grid.campaign_type.map(META_OVERCOUNT).to_numpy()
    grid["meta_purchases"] = rng.poisson(grid.orders.to_numpy() * over).astype("int64")
    aov = np.where(grid.orders > 0, grid.ns / grid.orders.clip(lower=1), 0.0)
    grid["meta_purchase_value_inr"] = np.round(grid.meta_purchases * aov * rng.uniform(0.95, 1.05, len(grid))).astype("int64")

    fact = grid[["date", "ad_id", "spend_inr", "impressions", "link_clicks", "meta_purchases", "meta_purchase_value_inr"]]
    keys = set(zip(fact.ad_id, fact.date))
    assert all(k in keys for k in zip(bridge.ad_id, bridge.attributed_date)), "every attributed order falls on a spend day of its ad"
    assert (fact.spend_inr > 0).all()

    # Dates go to disk as DATE, like fact_order_line.order_date (not timestamps).
    dim = dim.assign(launch_date=(day0 + pd.to_timedelta(dim.launch_day, unit="D")).dt.date).drop(columns="launch_day")
    bridge = bridge.drop(columns="ns").assign(attributed_date=bridge.attributed_date.dt.date)
    fact = fact.assign(date=fact.date.dt.date)

    # ── report ───────────────────────────────────────────────────────────────
    by = grid.groupby("adset_id").agg(spend=("spend_inr", "sum"), ns=("ns", "sum"), orders=("orders", "sum"), meta=("meta_purchases", "sum"))
    by["roas"] = (by.ns / by.spend).round(2)
    last30 = grid[grid.date > days[-1] - pd.Timedelta(days=30)].groupby("adset_id").agg(spend=("spend_inr", "sum"), ns=("ns", "sum"))
    by["roas_30d"] = (last30.ns / last30.spend).round(2)
    log(f"  spend ₹{grid.spend_inr.sum():,} · attributed net sales ₹{grid.ns.sum():,.0f} · ROAS {grid.ns.sum() / grid.spend_inr.sum():.2f}")
    log(f"  Meta's own purchases {grid.meta_purchases.sum():,} vs joined orders {int(grid.orders.sum()):,}")
    log(by.to_string())

    dim.to_parquet(out / "dim_meta_ad.parquet", index=False)
    fact.to_parquet(out / "fact_meta_ad_day.parquet", index=False)
    bridge.to_parquet(out / "bridge_order_meta_ad.parquet", index=False)
    log(f"wrote dim_meta_ad ({len(dim)}), fact_meta_ad_day ({len(fact):,}), bridge_order_meta_ad ({len(bridge):,}) to {out}")


if __name__ == "__main__":
    main()
