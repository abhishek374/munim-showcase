"""
Static configuration — the flat per-store planning baseline and the store
attribute table the metric executor's `store_attr` spec kind reads
(schema.ts `stores` entity: sqft, staff_count, baseline_daily_sales).

Store identity, zone, sqft and staff also live in data/v3/dim_store.parquet (the
list the pulse / prompt endpoints serve); the copy here exists only so the
executor's store_attr path stays a pure in-memory lookup. BASELINE_SALES is a
business-set planning number with no v3 source — the ONLY baseline in this
file, and NOT the weekday-matched baseline_inr the boards compare against.

The editorial alert strings, slippage windows and the static hourly staffing
curve that used to live here backed the legacy /data/network/pulse and
/data/stores/{id}/hourly handlers (retired 8-Sep-2026); they were hand-written
demo copy, never data, and went with them.

Brand mode (MUNIM_BRAND_DIR set, see brand.py): the store table comes from
brand.json `stores` instead, and BASELINE_SALES from each store's optional
`baseline_daily_sales`. Read them through `stores()` / `baseline_sales()`;
the constants below are the LEGACY (PilotStore POS) values and stay as they are.
"""

import brand as _brand

STORES = [
    {"id": "s1",  "name": "Jayanagar",      "location": "Jayanagar 4th Block",         "zone": "South", "sqft": 1200, "staff": 6},
    {"id": "s2",  "name": "Koramangala",    "location": "Koramangala 5th Block",       "zone": "South", "sqft": 1400, "staff": 7},
    {"id": "s3",  "name": "Indiranagar",    "location": "100 Feet Road, Indiranagar",  "zone": "East",  "sqft": 1100, "staff": 6},
    {"id": "s4",  "name": "HSR Layout",     "location": "HSR Layout Sector 2",         "zone": "South", "sqft":  900, "staff": 5},
    {"id": "s5",  "name": "Whitefield",     "location": "ITPL Main Road, Whitefield",  "zone": "East",  "sqft": 1300, "staff": 6},
    {"id": "s6",  "name": "Malleshwaram",   "location": "11th Cross, Malleshwaram",    "zone": "North", "sqft": 1050, "staff": 5},
    {"id": "s7",  "name": "JP Nagar",       "location": "JP Nagar 7th Phase",          "zone": "South", "sqft":  980, "staff": 5},
    {"id": "s8",  "name": "Sadashivanagar", "location": "Palace Road, Sadashivanagar", "zone": "North", "sqft": 1150, "staff": 6},
    {"id": "s9",  "name": "Banashankari",   "location": "Banashankari 2nd Stage",      "zone": "South", "sqft":  870, "staff": 4},
    {"id": "s10", "name": "Yelahanka",      "location": "Yelahanka New Town",          "zone": "North", "sqft":  820, "staff": 4},
    {"id": "s11", "name": "Electronic City","location": "Electronic City Phase 1",     "zone": "South", "sqft": 1000, "staff": 5},
]

STORE_BY_ID = {s["id"]: s for s in STORES}

# Flat all-days planning baseline per store, INR/day (business-set).
BASELINE_SALES: dict[str, int] = {
    "s1": 145000, "s2": 178000, "s3": 162000, "s4": 112000, "s5": 134000,
    "s6":  98000, "s7": 105000, "s8": 125000, "s9":  88000, "s10": 79000, "s11": 96000,
}


def stores() -> list[dict]:
    """The store attribute table: brand.json `stores` when a brand is loaded
    (missing attributes are None), else the legacy STORES above."""
    b = _brand.current()
    if b is None:
        return STORES
    return [
        {
            "id": str(s["id"]),
            "name": str(s.get("name") or s["id"]),
            "location": s.get("location") or "",
            "zone": s.get("zone"),
            "sqft": s.get("sqft"),
            "staff": s.get("staff"),
        }
        for s in b.stores
    ]


def baseline_sales() -> dict[str, int]:
    """Flat planning baseline per store: brand.json `baseline_daily_sales`
    per store when a brand is loaded (absent = no baseline), else legacy."""
    b = _brand.current()
    if b is None:
        return BASELINE_SALES
    return {str(s["id"]): s["baseline_daily_sales"] for s in b.stores if s.get("baseline_daily_sales") is not None}
