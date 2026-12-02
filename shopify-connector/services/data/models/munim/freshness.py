"""capabilities.json `freshness`: how far each source's data in the export reaches.

Contract: .agents/specs/munim-brand-contract.md §1 ("freshness") and
docs/architecture/munim-export.md "Freshness". Munim greys or notes every hour and day after
`data_through` as "not synced yet" instead of showing it as ₹0, and stamps boards, pulse
cards and Ask answers with "Data as of".

    "freshness": {
      "version": 1, "generated_at": "...Z", "timezone": "Asia/Kolkata",
      "data_through": "2026-10-02T00:00:00+05:30",   # sales: complete up to (not incl.) this instant
      "last_day": "2026-10-01",                      # the last complete shop-local day exported
      "last_sync_at": "2026-10-02T03:23:09Z",        # the orders pull it came from
      "settling_from": "2026-08-03",                 # days from here on may still change (refunds)
      "sources": { "shopify/orders": { "lastPullAt", "lastAttemptAt", "status", "dataThrough",
                                        "lastDay", "settlingDays" }, ... },
      "table_sources": { "fact_order_line": "shopify/orders", ... } }

Everything comes from the d2c manifest (manifest.py: per stream lastPullAt / status /
settlingDays, per table maxDate) and the export window; no clock is read except the
`generated_at` the caller passes.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

VERSION = 1

# Which source's freshness governs a Munim v3 table (base and derived). A table not listed
# follows the sales (`data_through`).
TABLE_SOURCES = {
    **{t: "shopify/orders" for t in (
        "fact_order_line", "sales_sku_day", "sales_line", "native_sales_hourly", "fact_returns",
        "fact_order", "fact_order_discount",
        "fact_customer_visit", "agg_trading_day", "agg_trading_hour", "agg_trading_period",
        "agg_store_league_day", "customer_facts", "product_facts", "forecast_sku_day",
        "forecast_store_day", "forecast_network_day")},
    "inventory_snapshot": "shopify/inventory_levels",
    "agg_inventory_day": "shopify/inventory_levels",
    "native_session_funnel_hourly": "shopify/sessions",
    "native_session_funnel_daily": "shopify/sessions",
    **{t: "shopify/sessions" for t in ("native_session_flags_daily", "native_search_funnel_daily",
                                        "native_web_vitals_daily", "native_visitors")},
    # the live slice (live.py): today's part day, beside the settled tables
    "live_sales_hourly": "shopify/orders",
    "live_session_funnel_hourly": "shopify/sessions",
    "dim_sku": "shopify/products",
    "sku_attribute": "shopify/products",
    "sku_channel_availability": "shopify/products",
    "dim_customer": "shopify/customers",
    "dim_store": "shopify/locations",
}

# Streams whose rows are dated (the exported days stop at the window's last day); the others
# are the state of the shop when they were read.
_DATED = {"shopify/orders": "orders", "shopify/sessions": "sessions_hourly"}


def _midnight_after(day: str, zone: ZoneInfo) -> str:
    return datetime.combine(date.fromisoformat(day) + timedelta(days=1), time(0), zone).isoformat()


def build(m: dict, *, window: tuple[str, str], tz: str, generated_at: datetime | None = None,
          settling_days: int | None = None) -> dict:
    """`m` is the tenant's d2c manifest; `window` the export's (first, last) complete day;
    `settling_days` the tenant's orders settling days now (settling.py), which replace the
    manifest's (written at the last sync) so `settling_from` matches the export's cutoff."""
    zone = ZoneInfo(tz)
    _, end = window
    streams = m.get("streams") or {}
    tables = m.get("tables") or {}
    sources: dict[str, dict] = {}
    for key, s in sorted(streams.items()):
        entry = {
            "lastPullAt": s.get("lastPullAt"), "lastAttemptAt": s.get("lastAttemptAt"),
            "status": s.get("status"), "settlingDays": s.get("settlingDays"),
            "dataThrough": None, "lastDay": None,
        }
        if key in _DATED:
            max_date = (tables.get(_DATED[key]) or {}).get("maxDate")
            # the export carries complete days only, up to the window's last day
            last = min(filter(None, [max_date, end])) if max_date else None
            if last and s.get("lastPullAt"):
                entry["lastDay"] = last
                entry["dataThrough"] = _midnight_after(last, zone)
        elif s.get("lastPullAt"):
            # a snapshot / full read: the shop as it was when read
            entry["dataThrough"] = s["lastPullAt"]
            snap = (tables.get("inventory_level_snapshot") or {}).get("maxDate") if key == "shopify/inventory_levels" else None
            entry["lastDay"] = snap
        sources[key] = entry
    orders = sources.get("shopify/orders") or {}
    if settling_days is not None and orders:
        orders["settlingDays"] = settling_days
    settling = (settling_days if settling_days is not None else orders.get("settlingDays")) or 0
    when = (generated_at or datetime.now(timezone.utc)).astimezone(timezone.utc).replace(microsecond=0)
    return {
        "version": VERSION,
        "generated_at": when.isoformat().replace("+00:00", "Z"),
        "timezone": tz,
        "data_through": _midnight_after(end, zone),
        "last_day": end,
        "last_sync_at": orders.get("lastPullAt"),
        "settling_from": ((date.fromisoformat(end) - timedelta(days=settling - 1)).isoformat()
                          if settling > 0 else None),
        "sources": sources,
        "table_sources": dict(sorted(TABLE_SOURCES.items())),
    }
