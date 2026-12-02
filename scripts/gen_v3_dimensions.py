"""
Munim data model v3 — Phase 1, Stage A: dimensions.

Generates the dimensional foundation everything else hangs off:
  dim_date, dim_occasion, dim_store,
  dim_sku, dim_customer, dim_drop, bridge_drop_sku

Principles (see DATA-MODEL-v3.md):
  - The occasion calendar is REAL reference data, not synthetic.
  - dim_store and dim_sku are SCD2 — one real refit and a few
    re-categorisations exist so the SCD logic is exercised, not theoretical.
  - One seed, byte-identical output every run.

Run: python gen_dimensions.py [--out DIR]
"""
from __future__ import annotations

import argparse
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import write_table

SEED = 20260808
HISTORY_START = date(2025, 2, 1)
HISTORY_END = date(2026, 12, 31)   # extends past the sales window on purpose:
SALES_START = date(2025, 2, 15)    # forward dates are needed for occasion planning
SALES_END = date(2026, 8, 8)       # "today" for the dataset

# ── Occasions — REAL dates, verified against Karnataka govt holiday lists ─────
# Sources: cleartax Karnataka 2025 list; factoHR Karnataka 2026 list;
# Wikipedia (Raksha Bandhan). Lunar occasions shift 19-21 days year on year,
# which is the entire justification for days_to_occasion as the planner axis.
OCCASIONS = [
    # code,            year, date,             major, pre_days, post_days, source
    ("valentines",     2025, "2025-02-14", False,  10,  1, "fixed"),
    ("ugadi",          2025, "2025-03-30", True,   12,  2, "cleartax-ka-2025"),
    ("mothers_day",    2025, "2025-05-11", True,   14,  1, "2nd-sun-may"),
    ("fathers_day",    2025, "2025-06-15", False,  12,  1, "3rd-sun-jun"),
    ("friendship_day", 2025, "2025-08-03", True,   10,  1, "1st-sun-aug"),
    ("raksha_bandhan", 2025, "2025-08-09", True,   14,  2, "wikipedia"),
    ("independence",   2025, "2025-08-15", False,   7,  1, "fixed"),
    ("ganesh",         2025, "2025-08-27", True,   10,  2, "cleartax-ka-2025"),
    ("navami",         2025, "2025-10-01", False,   7,  1, "cleartax-ka-2025"),
    ("dussehra",       2025, "2025-10-02", True,   10,  2, "cleartax-ka-2025"),
    ("diwali",         2025, "2025-10-20", True,   18,  3, "cleartax-ka-2025"),
    ("rajyotsava",     2025, "2025-11-01", False,   5,  1, "cleartax-ka-2025"),
    ("christmas",      2025, "2025-12-25", True,   16,  2, "fixed"),
    ("new_year",       2026, "2026-01-01", False,   7,  2, "fixed"),
    ("sankranti",      2026, "2026-01-14", True,   10,  2, "factohr-ka-2026"),
    ("valentines",     2026, "2026-02-14", False,  10,  1, "fixed"),
    ("ugadi",          2026, "2026-03-19", True,   12,  2, "factohr-ka-2026"),
    ("mothers_day",    2026, "2026-05-10", True,   14,  1, "2nd-sun-may"),
    ("fathers_day",    2026, "2026-06-21", False,  12,  1, "3rd-sun-jun"),
    ("friendship_day", 2026, "2026-08-02", True,   10,  1, "1st-sun-aug"),
    ("independence",   2026, "2026-08-15", False,   7,  1, "fixed"),
    ("raksha_bandhan", 2026, "2026-08-28", True,   14,  2, "wikipedia+factohr"),
    ("ganesh",         2026, "2026-09-14", True,   10,  2, "factohr-ka-2026"),
    ("navami",         2026, "2026-10-20", False,   7,  1, "factohr-ka-2026"),
    ("dussehra",       2026, "2026-10-21", True,   10,  2, "factohr-ka-2026"),
    ("rajyotsava",     2026, "2026-11-01", False,   5,  1, "factohr-ka-2026"),
    ("diwali",         2026, "2026-11-10", True,   18,  3, "factohr-ka-2026"),
    ("christmas",      2026, "2026-12-25", True,   16,  2, "fixed"),
]

OCCASION_LABEL = {
    "valentines": "Valentine's Day", "ugadi": "Ugadi", "mothers_day": "Mother's Day",
    "fathers_day": "Father's Day", "friendship_day": "Friendship Day",
    "raksha_bandhan": "Raksha Bandhan", "independence": "Independence Day",
    "ganesh": "Ganesh Chaturthi", "navami": "Maha Navami / Ayudha Puja",
    "dussehra": "Vijayadashami", "diwali": "Deepavali", "rajyotsava": "Kannada Rajyotsava",
    "christmas": "Christmas", "new_year": "New Year", "sankranti": "Makar Sankranti",
}

# Additional public holidays that are not gifting occasions but affect footfall
OTHER_HOLIDAYS = {
    "2025-01-26": "Republic Day", "2025-05-01": "May Day",
    "2025-08-15": "Independence Day", "2025-10-02": "Gandhi Jayanti",
    "2026-01-26": "Republic Day", "2026-05-01": "May Day",
    "2026-08-15": "Independence Day", "2026-10-02": "Gandhi Jayanti",
}

# ── Stores ───────────────────────────────────────────────────────────────────
STORES = [
    # id, name, locality, zone, format, sqft, staff, open_date, catchment
    ("s1",  "Jayanagar",       "Jayanagar 4th Block",        "South", "high-street",   1200, 6, "2022-03-15", "residential"),
    ("s2",  "Koramangala",     "Koramangala 5th Block",      "South", "high-street",   1400, 7, "2021-08-01", "young-professional"),
    ("s3",  "Indiranagar",     "100 Feet Road, Indiranagar", "East",  "high-street",   1100, 6, "2021-11-20", "affluent"),
    ("s4",  "HSR Layout",      "HSR Layout Sector 2",        "South", "neighbourhood",  900, 5, "2023-01-10", "young-family"),
    ("s5",  "Whitefield",      "ITPL Main Road, Whitefield", "East",  "mall",          1300, 6, "2022-07-05", "tech-corridor"),
    ("s6",  "Malleshwaram",    "11th Cross, Malleshwaram",   "North", "high-street",   1050, 5, "2020-10-12", "traditional"),
    ("s7",  "JP Nagar",        "JP Nagar 7th Phase",         "South", "neighbourhood",  980, 5, "2023-05-22", "young-family"),
    ("s8",  "Sadashivanagar",  "Palace Road, Sadashivanagar","North", "high-street",   1150, 6, "2022-01-18", "affluent"),
    ("s9",  "Banashankari",    "Banashankari 2nd Stage",     "South", "neighbourhood",  870, 4, "2023-09-01", "residential"),
    ("s10", "Yelahanka",       "Yelahanka New Town",         "North", "neighbourhood",  820, 4, "2024-02-14", "residential"),
    ("s11", "Electronic City", "Electronic City Phase 1",    "South", "mall",          1000, 5, "2023-11-30", "tech-corridor"),
]
# SCD2 event: Whitefield expands mid-history. sales_per_sqft across this date
# is meaningless unless the dimension is versioned — which is the point.
STORE_REFIT = {"store_id": "s5", "valid_from": date(2025, 11, 1), "new_sqft": 1750, "new_staff": 8}

# ── SKU catalogue ────────────────────────────────────────────────────────────
CATEGORIES = {
    "Drinkware":            ("bottles-tumblers", 15, (349, 1499)),
    "Stationery & Diaries": ("stationery",       15, (149,  899)),
    "Home Decor":           ("decor",            15, (299, 2499)),
    "Candles & Fragrance":  ("candles",          15, (249, 1299)),
    "Bags & Totes":         ("bags",             15, (399, 1999)),
    "Greeting Cards":       ("cards",            15, ( 99,  499)),
    "Plushies & Soft Toys": ("plush",            15, (349, 1899)),
    "DIY & Craft Kits":     ("diy",              15, (299, 1599)),
}
IPS = ["Doraemon", "Hello Kitty", "Snoopy", "Studio Ghibli", "Disney", "Marvel", None, None, None, None]

NOUNS = {
    "Drinkware": ["Sipper Bottle", "Steel Tumbler", "Glass Carafe", "Travel Mug", "Insulated Flask"],
    "Stationery & Diaries": ["A5 Notebook", "Undated Planner", "Sticky Note Set", "Gel Pen Trio", "Desk Organiser"],
    "Home Decor": ["Ceramic Coaster Set", "Brass Lantern", "Photo Frame", "Terracotta Planter", "Wall Hanging"],
    "Candles & Fragrance": ["Soy Candle", "Reed Diffuser", "Wax Melt Set", "Room Spray", "Votive Trio"],
    "Bags & Totes": ["Canvas Tote", "Sling Bag", "Jute Shopper", "Weekend Duffle", "Laptop Sleeve"],
    "Greeting Cards": ["Card Box (12)", "Postcard Set", "Foil Card Pack", "Thank-You Cards (6)", "Pop-Up Card"],
    "Plushies & Soft Toys": ["Plush Toy (S)", "Plush Toy (L)", "Cushion Plush", "Keychain Plush", "Bolster Plush"],
    "DIY & Craft Kits": ["Resin Art Kit", "Candle Making Kit", "Embroidery Kit", "Paint-by-Number", "Terrarium Kit"],
}
ADJS = ["Pastel", "Monsoon", "Indigo", "Blossom", "Midnight", "Sunset", "Meadow", "Cocoa",
        "Sage", "Coral", "Ivory", "Mint", "Amber", "Rosewood", "Cloud"]

# Lifecycle archetypes — planted so specific tiles have something true to find
ARCHETYPES = ["hero", "steady", "steady", "slow_burner", "decaying_hero",
              "late_bloomer", "seasonal_spike", "doa"]
ARCHETYPE_W = [0.10, 0.30, 0.20, 0.15, 0.07, 0.05, 0.08, 0.05]

# SCD2 events on dim_sku — a handful of tracked-attribute changes so the
# is_current/valid_from/valid_to/change_reason machinery is actually
# exercised, mirroring STORE_REFIT above (previously every dim_sku row was
# is_current=True with no history at all — the columns existed but were
# never closed out). Tracked attributes are the ones that are genuinely
# slowly-changing for a fashion/gifting retailer: category (merchandising
# reclassification) and unit_cost/mrp/list_price (cost and price revisions).
# sku_id, sku_name, launch_date, vendor_id, character_ip etc. stay immutable
# identifiers — changing those would mean it's a different SKU, not a new
# version of the same one. Keyed by sku_id (computed the same way
# build_dim_sku derives it) so this survives catalogue reshuffles; each
# value is (change_date, fn(base_attrs) -> changed_attrs, change_reason).
# Six of 120 SKUs (~5%) — enough to exercise every join site, not so many
# that dim_sku stops looking like a mostly-static catalogue.
SKU_VERSION_EVENTS: dict[str, tuple[date, "callable", str]] = {
    "sku-bottles-tumblers-03": (
        date(2025, 7, 20),
        lambda b: {"unit_cost": int(round(b["unit_cost"] * 1.12))},
        "cost-revision",
    ),
    "sku-plush-05": (
        date(2025, 9, 15),
        lambda b: {"category": "DIY & Craft Kits", "category_id": "diy"},
        "recategorised",
    ),
    "sku-decor-06": (
        date(2025, 11, 1),
        lambda b: {"category": "Candles & Fragrance", "category_id": "candles"},
        "recategorised",
    ),
    "sku-bags-02": (
        date(2026, 7, 1),
        lambda b: {"mrp": b["mrp"] + 100, "list_price": b["list_price"] + 100,
                   "price_band": price_band(b["mrp"] + 100)},
        "price-revision",
    ),
    "sku-stationery-09": (
        date(2026, 6, 15),
        lambda b: {"unit_cost": int(round(b["unit_cost"] * 0.90))},
        "cost-revision",
    ),
    "sku-candles-10": (
        date(2026, 5, 5),
        lambda b: {"mrp": max(b["mrp"] - 50, 99), "list_price": max(b["list_price"] - 50, 99),
                   "price_band": price_band(max(b["mrp"] - 50, 99))},
        "price-revision",
    ),
}


def price_band(p: int) -> str:
    if p < 300: return "<300"
    if p < 700: return "300-699"
    if p < 1500: return "700-1499"
    return "1500+"


def build_dim_occasion() -> pd.DataFrame:
    rows = []
    for sk, (code, yr, dstr, major, pre, post, src) in enumerate(OCCASIONS, start=1):
        d = date.fromisoformat(dstr)
        rows.append({
            "occasion_sk": sk,
            "occasion_code": code,
            "year": yr,
            "occasion_name": OCCASION_LABEL[code],
            "occasion_date": d,
            "window_start": d - timedelta(days=pre),
            "window_end": d + timedelta(days=post),
            "pre_days": pre,
            "post_days": post,
            "is_major": major,
            "source": src,
        })
    return pd.DataFrame(rows)


def build_dim_date(occ: pd.DataFrame) -> pd.DataFrame:
    days = pd.date_range(HISTORY_START, HISTORY_END, freq="D")
    df = pd.DataFrame({"date": days})
    df["weekday"] = df.date.dt.day_name()
    df["weekday_num"] = df.date.dt.weekday
    df["is_weekend"] = df.weekday_num >= 5
    df["week_ending"] = (df.date + pd.to_timedelta(6 - df.weekday_num, unit="D")).dt.date
    df["month"] = df.date.dt.to_period("M").astype(str)
    df["quarter"] = df.date.dt.to_period("Q").astype(str)
    df["year"] = df.date.dt.year
    df["day_of_month"] = df.date.dt.day
    # Payday window — a real effect in Indian retail
    df["is_payday_window"] = df.day_of_month.isin(list(range(1, 4)) + list(range(25, 32)))

    hol = {date.fromisoformat(k): v for k, v in OTHER_HOLIDAYS.items()}
    for _, o in occ.iterrows():
        hol.setdefault(o.occasion_date, o.occasion_name)
    df["holiday_name"] = df.date.dt.date.map(hol)
    df["is_holiday"] = df.holiday_name.notna()

    # Occasion assignment. Windows can overlap (Friendship Day / Rakhi /
    # Independence Day all sit inside three weeks of August) — the nearest
    # MAJOR occasion wins, so days_to_occasion is never ambiguous.
    occ_id, occ_code, dto, phase = [], [], [], []
    for d in df.date.dt.date:
        best = None
        for _, o in occ.iterrows():
            if o.window_start <= d <= o.window_end:
                dist = abs((d - o.occasion_date).days)
                rank = (0 if o.is_major else 1, dist)
                if best is None or rank < best[0]:
                    best = (rank, o)
        if best is None:
            occ_id.append(pd.NA); occ_code.append(pd.NA); dto.append(pd.NA); phase.append(pd.NA)
        else:
            o = best[1]
            delta = (d - o.occasion_date).days
            occ_id.append(o.occasion_sk); occ_code.append(o.occasion_code); dto.append(delta)
            phase.append("peak" if delta == 0 else ("pre" if delta < 0 else "post"))
    df["occasion_sk"] = pd.array(occ_id, dtype="Int64")
    df["occasion_code"] = occ_code
    df["days_to_occasion"] = pd.array(dto, dtype="Int64")
    df["occasion_phase"] = phase
    df["date"] = df.date.dt.date
    return df.drop(columns=["weekday_num"])


def build_dim_store() -> pd.DataFrame:
    rows, sk = [], 0
    for (sid, name, loc, zone, fmt, sqft, staff, opened, catch) in STORES:
        if sid == STORE_REFIT["store_id"]:
            sk += 1
            rows.append(dict(store_sk=sk, store_id=sid, store_name=name, locality=loc, zone=zone,
                             store_format=fmt, sqft=sqft, staff_count=staff,
                             open_date=date.fromisoformat(opened), catchment=catch,
                             valid_from=HISTORY_START, valid_to=STORE_REFIT["valid_from"] - timedelta(days=1),
                             is_current=False, change_reason="initial"))
            sk += 1
            rows.append(dict(store_sk=sk, store_id=sid, store_name=name, locality=loc, zone=zone,
                             store_format=fmt, sqft=STORE_REFIT["new_sqft"], staff_count=STORE_REFIT["new_staff"],
                             open_date=date.fromisoformat(opened), catchment=catch,
                             valid_from=STORE_REFIT["valid_from"], valid_to=date(9999, 12, 31),
                             is_current=True, change_reason="refit-expansion"))
        else:
            sk += 1
            rows.append(dict(store_sk=sk, store_id=sid, store_name=name, locality=loc, zone=zone,
                             store_format=fmt, sqft=sqft, staff_count=staff,
                             open_date=date.fromisoformat(opened), catchment=catch,
                             valid_from=HISTORY_START, valid_to=date(9999, 12, 31),
                             is_current=True, change_reason="initial"))
    return pd.DataFrame(rows)


def build_dim_sku(rng: np.random.Generator) -> pd.DataFrame:
    # `sk` is the row-level surrogate key (sku_sk) — it advances once per ROW
    # emitted, so a versioned SKU (two rows) consumes two values. `biz_idx`
    # advances once per SKU (the business entity) and is what name/vendor
    # derive from, so a versioning event never perturbs the adjective/vendor
    # assignment of every SKU that comes after it in catalogue order — only
    # sku_sk (unused as a join key anywhere downstream) shifts.
    rows, sk, biz_idx = [], 0, 0
    for cat, (slug, n, (lo, hi)) in CATEGORIES.items():
        for i in range(n):
            biz_idx += 1
            ip = IPS[rng.integers(0, len(IPS))]
            noun = NOUNS[cat][i % len(NOUNS[cat])]
            adj = ADJS[(i * 3 + biz_idx) % len(ADJS)]
            name = f"{ip} {noun}" if ip else f"{adj} {noun}"
            mrp = int(rng.integers(lo, hi) // 10 * 10 + 9)
            cost = int(round(mrp * rng.uniform(0.38, 0.55)))
            # ~22% of the catalogue is drop merchandise; the rest evergreen
            is_evergreen = bool(rng.random() > 0.34)
            launch = SALES_START + timedelta(days=int(rng.integers(-400, 480)))
            if is_evergreen:
                launch = min(launch, SALES_START - timedelta(days=int(rng.integers(0, 200))))
            arch = ARCHETYPES[int(rng.choice(len(ARCHETYPES), p=ARCHETYPE_W))]
            occ_tag = None
            if not is_evergreen:
                occ_tag = ["raksha_bandhan", "diwali", "christmas", "valentines",
                           "friendship_day", "ganesh"][int(rng.integers(0, 6))]
            disc = None
            if rng.random() < 0.07:
                disc = launch + timedelta(days=int(rng.integers(120, 300)))
            sku_id = f"sku-{slug}-{i+1:02d}"
            base = dict(
                sku_id=sku_id, sku_name=name,
                category=cat, category_id=slug, subcategory=noun.lower().replace(" ", "-"),
                character_ip=ip, unit_cost=cost, mrp=mrp, list_price=mrp,
                price_band=price_band(mrp), is_evergreen=is_evergreen, occasion_tag=occ_tag,
                lifecycle_archetype=arch, launch_date=launch, discontinued_date=disc,
                vendor_id=f"v{(biz_idx % 12) + 1:02d}",
            )
            event = SKU_VERSION_EVENTS.get(sku_id)
            if event is None:
                sk += 1
                rows.append(dict(
                    sku_sk=sk, **base,
                    valid_from=HISTORY_START, valid_to=date(9999, 12, 31),
                    is_current=True, change_reason="initial",
                ))
            else:
                change_date, apply_fn, reason = event
                changed = dict(base)
                changed.update(apply_fn(base))
                sk += 1
                rows.append(dict(
                    sku_sk=sk, **base,
                    valid_from=HISTORY_START, valid_to=change_date - timedelta(days=1),
                    is_current=False, change_reason="initial",
                ))
                sk += 1
                rows.append(dict(
                    sku_sk=sk, **changed,
                    valid_from=change_date, valid_to=date(9999, 12, 31),
                    is_current=True, change_reason=reason,
                ))
    return pd.DataFrame(rows)


def build_dim_customer(rng: np.random.Generator, n: int = 45000) -> pd.DataFrame:
    store_ids = [s[0] for s in STORES]
    weights = np.array([s[5] for s in STORES], dtype=float)
    weights /= weights.sum()
    # Occasion-driven, NOT replenishment-driven. A large once-a-year segment is
    # exactly why occasion breadth beats RFM for this business — the data has
    # to actually exhibit it or the board is an assertion.
    segs = ["diwali_only", "rakhi_only", "multi_occasion", "occasional", "new"]
    seg_p = [0.26, 0.11, 0.30, 0.19, 0.14]
    seg = rng.choice(segs, size=n, p=seg_p)
    span = (SALES_END - HISTORY_START).days
    first = [HISTORY_START + timedelta(days=int(x)) for x in rng.integers(-500, span, size=n)]
    tier = rng.choice(["bronze", "silver", "gold"], size=n, p=[0.62, 0.29, 0.09])
    return pd.DataFrame({
        "customer_sk": np.arange(1, n + 1),
        "customer_id": [f"c{i:06d}" for i in range(1, n + 1)],
        "first_purchase_date": first,
        "home_store_id": rng.choice(store_ids, size=n, p=weights),
        "loyalty_tier": tier,
        "acquisition_channel": rng.choice(["store", "web", "campaign", "referral"],
                                          size=n, p=[0.58, 0.22, 0.14, 0.06]),
        "pincode": rng.integers(560001, 560104, size=n),
        "occasion_breadth_segment": seg,
        "is_reachable_whatsapp": rng.random(n) < 0.83,
    })


def build_dim_drop(occ: pd.DataFrame, sku: pd.DataFrame, rng: np.random.Generator):
    """Drops anchor to occasions — launch ahead of the window, close after."""
    plan = [
        ("d01", "Ugadi Festive Edit 2025",      "ugadi",          2025, 35),
        ("d02", "Summer Refresh 2025",           None,             2025, 45),
        ("d03", "Rakhi Gifting Range 2025",      "raksha_bandhan", 2025, 30),
        ("d04", "Ganesh Utsav Collection",       "ganesh",         2025, 25),
        ("d05", "Diwali Luxe 2025",              "diwali",         2025, 40),
        ("d06", "Winter Warmth 2025",            "christmas",      2025, 38),
        ("d07", "Sankranti & New Year 2026",     "sankranti",      2026, 30),
        ("d08", "Ugadi Festive Edit 2026",       "ugadi",          2026, 32),
        ("d09", "Monsoon Gifting Range",         None,             2026, 36),
        ("d10", "Rakhi Gifting Range 2026",      "raksha_bandhan", 2026, 34),
    ]
    rows, bridge = [], []
    # dim_sku is SCD2 — sku may carry two rows for a versioned SKU. The drop
    # assortment only cares about sku_id identity, so dedupe first: without
    # it, a duplicated sku_id could be drawn twice into the same drop
    # (replace=False dedupes by array POSITION, not value), and the pool's
    # size/order — which rng.choice's draw depends on — would silently
    # shift for every drop, making the whole assortment plan (and every
    # rng draw after it) diverge from a pre-SCD2 run for reasons that have
    # nothing to do with the SKUs that actually changed.
    pool = sku.drop_duplicates("sku_id").sku_id.tolist()
    for i, (did, name, code, yr, ndays) in enumerate(plan):
        if code:
            o = occ[(occ.occasion_code == code) & (occ.year == yr)].iloc[0]
            launch = o.occasion_date - timedelta(days=int(o.pre_days) + 12)
            end = o.occasion_date + timedelta(days=int(o.post_days) + 3)
            occ_sk = int(o.occasion_sk)
        else:
            launch = date(yr, 5, 1) if "Summer" in name else date(yr, 6, 20)
            end = launch + timedelta(days=ndays)
            occ_sk = None
        n_sku = int(rng.integers(18, 42))
        chosen = rng.choice(pool, size=n_sku, replace=False)
        status = "closed" if end < SALES_END else "active"
        rows.append(dict(drop_id=did, drop_name=name, occasion_sk=occ_sk, occasion_code=code,
                         launch_date=launch, range_end_date=end,
                         planned_range_days=(end - launch).days, status=status,
                         total_skus=n_sku,
                         buy_value_inr=int(rng.integers(9, 34) * 100000)))
        for s in chosen:
            bridge.append(dict(drop_id=did, sku_id=s,
                               units_planned=int(rng.integers(60, 420))))
    return pd.DataFrame(rows), pd.DataFrame(bridge)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="out")
    args = ap.parse_args()
    out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(SEED)

    occ = build_dim_occasion()
    dat = build_dim_date(occ)
    sto = build_dim_store()
    # dim_channel was published here until 8-Sep-2026 and read by nothing —
    # not the data service, not schema.ts, not the api-server. The two rows
    # were literals in this function; the channel split every board actually
    # uses is sales_sku_day.channel, not a dimension table.
    sku = build_dim_sku(rng)
    cus = build_dim_customer(rng)
    drp, bridge = build_dim_drop(occ, sku, rng)

    tables = {"dim_occasion": occ, "dim_date": dat, "dim_store": sto,
              "dim_sku": sku, "dim_customer": cus, "dim_drop": drp, "bridge_drop_sku": bridge}

    # One format since 8-Sep-2026: the small dims that were "hand-inspectable
    # CSV" are Parquet like everything else (docs/features/v3-table-dtypes.md),
    # so nothing here has to reason about what pd.read_csv would guess on the
    # way back — dim_date's nullable-Int64 days_to_occasion was already the
    # reason that reasoning was a trap.
    for name, df in tables.items():
        write_table(out, name, df)
        print(f"  {name:18s} {len(df):>7,} rows")
    print(f"\nWritten to {out.resolve()}")


if __name__ == "__main__":
    main()
