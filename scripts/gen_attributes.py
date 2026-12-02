"""
Munim — SKU attribute model.

The problem with attr_1 / attr_2 / attr_3
-----------------------------------------
Positional attribute columns break immediately: attr_1 would be "animal" for a
plush toy and "capacity" for a bottle. You cannot group by attr_1 across the
catalogue and get anything meaningful.

The fix is a controlled REGISTRY plus a long (EAV) value table, with attributes
split into two scopes:

  UNIVERSAL  - defined identically for every SKU in the catalogue, so they can
               be grouped across the whole business. colour, price band,
               brand/IP, material class, utility, breakability, giftability,
               size class, personalisable.
  CATEGORY   - only meaningful inside one category. animal_type for plush,
               capacity_ml for drinkware, ruling for stationery.

Universal attributes are what the Product board slices by, because they are the
only ones comparable across categories. Category attributes power the drill-in
once you are already inside a category.

Every attribute declares its allowed values, so "Blue" and "blue" cannot both
exist and silently split a group.

Outputs: sku_attribute, agg_attribute_day
Run: python gen_attributes.py --out out
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd

from _tables import read_table, write_table

SEED = 20260808

# ── Attribute registry ───────────────────────────────────────────────────────
# scope: universal = every SKU has it; category = only that category's SKUs.
UNIVERSAL = {
    "colour_family":   ["Pastel", "Bright", "Monochrome", "Earthy", "Metallic", "Multi"],
    "brand_ip":        ["Doraemon", "Hello Kitty", "Snoopy", "Studio Ghibli", "Disney",
                        "Marvel", "House brand"],
    "material_class":  ["Ceramic", "Glass", "Steel", "Plastic", "Paper", "Textile",
                        "Wood", "Wax", "Mixed"],
    "size_class":      ["Pocket", "Small", "Medium", "Large", "Oversized"],
    "utility":         ["Utility", "Decorative", "Consumable"],
    "breakability":    ["Breakable", "Sturdy"],
    "giftability":     ["Self-use", "Casual gift", "Occasion gift", "Premium gift"],
    "personalisable":  ["Yes", "No"],
    "gender_skew":     ["Neutral", "Female-skew", "Male-skew", "Kids"],
}

CATEGORY_ATTRS = {
    "Plushies & Soft Toys": {
        "animal_type": ["Bear", "Cat", "Dog", "Bunny", "Panda", "Dinosaur", "Character"],
        "fill_material": ["Polyfill", "Bean", "Memory foam"],
        "washable": ["Machine", "Spot only"],
    },
    "Drinkware": {
        "capacity_ml": ["350", "500", "750", "1000"],
        "insulated": ["Yes", "No"],
        "lid_type": ["Screw", "Flip", "Sipper", "None"],
    },
    "Stationery & Diaries": {
        "page_count": ["80", "120", "160", "240"],
        "ruling": ["Ruled", "Dotted", "Blank", "Grid"],
        "binding": ["Spiral", "Perfect", "Hardbound"],
    },
    "Candles & Fragrance": {
        "scent_family": ["Floral", "Woody", "Citrus", "Spice", "Fresh"],
        "burn_hours": ["12", "24", "40", "60"],
    },
    "Bags & Totes": {
        "carry_style": ["Shoulder", "Crossbody", "Hand", "Backpack"],
        "closure": ["Zip", "Magnetic", "Open", "Drawstring"],
    },
    "Home Decor": {
        "placement": ["Tabletop", "Wall", "Floor", "Shelf"],
        "finish": ["Matte", "Glossy", "Textured", "Antique"],
    },
    "Greeting Cards": {
        "pack_size": ["1", "6", "8", "12"],
        "finish": ["Foil", "Matte", "Embossed", "Watercolour"],
    },
    "DIY & Craft Kits": {
        "skill_level": ["Beginner", "Intermediate", "Advanced"],
        "age_band": ["6+", "10+", "14+", "Adult"],
        "session_time": ["Under 1h", "1-3h", "3h+"],
    },
}

# Plausible material by category, so the data is not nonsensical
MATERIAL_BY_CAT = {
    "Drinkware": ["Steel", "Glass", "Plastic", "Ceramic"],
    "Stationery & Diaries": ["Paper"],
    "Home Decor": ["Ceramic", "Wood", "Glass", "Mixed"],
    "Candles & Fragrance": ["Wax", "Glass"],
    "Bags & Totes": ["Textile"],
    "Greeting Cards": ["Paper"],
    "Plushies & Soft Toys": ["Textile"],
    "DIY & Craft Kits": ["Mixed"],
}
BREAKABLE_MATERIALS = {"Ceramic", "Glass", "Wax"}
UTILITY_BY_CAT = {
    "Drinkware": "Utility", "Stationery & Diaries": "Utility", "Bags & Totes": "Utility",
    "Home Decor": "Decorative", "Plushies & Soft Toys": "Decorative",
    "Candles & Fragrance": "Consumable", "Greeting Cards": "Consumable",
    "DIY & Craft Kits": "Decorative",
}


def build_registry() -> pd.DataFrame:
    rows = []
    for code, vals in UNIVERSAL.items():
        rows.append(dict(attribute_code=code, label=code.replace("_", " ").title(),
                         scope="universal", applies_to_category=None,
                         value_type="enum", allowed_values="|".join(vals),
                         is_analyzable=True,
                         use_when=f"Comparable across the whole catalogue. Group by {code} "
                                  f"to compare performance across categories."))
    for cat, attrs in CATEGORY_ATTRS.items():
        for code, vals in attrs.items():
            rows.append(dict(attribute_code=code, label=code.replace("_", " ").title(),
                             scope="category", applies_to_category=cat,
                             value_type="enum", allowed_values="|".join(vals),
                             is_analyzable=True,
                             use_when=f"Only meaningful within {cat}. Never group by this "
                                      f"across categories — it is undefined elsewhere."))
    return pd.DataFrame(rows)


def build_values(sku: pd.DataFrame, rng) -> pd.DataFrame:
    rows = []
    for _, s in sku.iterrows():
        cat = s.category
        mat = rng.choice(MATERIAL_BY_CAT.get(cat, ["Mixed"]))
        vals = {
            "colour_family": rng.choice(UNIVERSAL["colour_family"],
                                        p=[.28, .18, .14, .16, .09, .15]),
            "brand_ip": s.character_ip if pd.notna(s.character_ip) else "House brand",
            "material_class": mat,
            "size_class": rng.choice(UNIVERSAL["size_class"], p=[.14, .3, .32, .18, .06]),
            "utility": UTILITY_BY_CAT.get(cat, "Decorative"),
            "breakability": "Breakable" if mat in BREAKABLE_MATERIALS else "Sturdy",
            "giftability": rng.choice(UNIVERSAL["giftability"], p=[.18, .34, .32, .16]),
            "personalisable": rng.choice(["Yes", "No"], p=[.22, .78]),
            "gender_skew": rng.choice(UNIVERSAL["gender_skew"], p=[.46, .3, .1, .14]),
        }
        for code, v in vals.items():
            rows.append(dict(sku_id=s.sku_id, attribute_code=code, scope="universal",
                             value_text=str(v)))
        for code, allowed in CATEGORY_ATTRS.get(cat, {}).items():
            rows.append(dict(sku_id=s.sku_id, attribute_code=code, scope="category",
                             value_text=str(rng.choice(allowed))))
    return pd.DataFrame(rows)


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", default="out")
    out = Path(ap.parse_args().out); rng = np.random.default_rng(SEED)

    # dim_sku is SCD2 — build_values below does one rng-driven draw per row
    # it iterates, so an unfiltered load would (a) draw two, possibly
    # conflicting, attribute sets for a versioned SKU and (b) shift the rng
    # sequence for every SKU that follows it in the file, changing attribute
    # assignment for unrelated SKUs on every regeneration. Keep exactly the
    # original ("initial") row per SKU, matching gen_facts.py's dim_sku load
    # — SKU attributes here aren't modelled as time-varying either.
    sku = read_table(out, "dim_sku")
    sku = sku[sku["change_reason"] == "initial"].reset_index(drop=True)
    # `build_registry()` is the attribute registry itself — 9 universal + 20
    # category-scoped attributes, all of it literals in this file. It was
    # published as `dim_attribute.csv` until 8-Sep-2026 and never read by
    # anything: not the data service, not schema.ts, not the api-server. The
    # registry is code, not data, so it is no longer written to the served
    # directory. If the planned Attributes card (.agents/specs/boards/README.md)
    # needs it as a table, publish it here with
    # `write_table(out, "dim_attribute", build_registry())`.
    reg = build_registry()
    val = build_values(sku, rng); write_table(out, "sku_attribute", val)
    print(f"  attribute registry {len(reg)} attributes (not published) "
          f"({(reg.scope=='universal').sum()} universal, {(reg.scope=='category').sum()} category)")
    print(f"  sku_attribute {len(val):,} values over {val.sku_id.nunique()} SKUs")

    # ── agg_attribute_day: performance by UNIVERSAL attribute ────────────────
    # Only universal attributes roll up across the catalogue. Category-scoped
    # ones are excluded here by construction — grouping "animal_type" across
    # bottles and notebooks is meaningless, so the aggregate cannot express it.
    ssd = pd.read_parquet(out / "sales_sku_day.parquet")
    uni = val[val.scope == "universal"]
    j = ssd.merge(uni[["sku_id", "attribute_code", "value_text"]], on="sku_id")
    agg = j.groupby(["date", "attribute_code", "value_text"], as_index=False).agg(
        units=("units", "sum"), net_sales_inr=("net_sales_inr", "sum"),
        cogs_inr=("cogs_inr", "sum"), skus=("sku_id", "nunique"))
    agg["gross_margin_pct"] = ((1 - agg.cogs_inr / agg.net_sales_inr) * 100).round(1)
    agg.to_parquet(out / "agg_attribute_day.parquet", index=False)
    print(f"  agg_attribute_day {len(agg):,} rows")

    # quick read: which attribute values over-index on sales share
    last90 = agg[agg.date >= agg.date.max() - pd.Timedelta(days=90).to_pytimedelta()]
    tot = last90.net_sales_inr.sum() / last90.attribute_code.nunique()
    top = (last90.groupby(["attribute_code", "value_text"], as_index=False)
                 .net_sales_inr.sum())
    top["share_pct"] = (top.net_sales_inr / tot * 100).round(1)
    print("\n  top values by 90d sales share, per attribute:")
    for code, g in top.groupby("attribute_code"):
        b = g.nlargest(1, "net_sales_inr").iloc[0]
        print(f"    {code:16s} {b.value_text:14s} {b.share_pct:5.1f}%")


if __name__ == "__main__":
    main()
