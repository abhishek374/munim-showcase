"""`data_incidents.json` in the Munim brand folder, beside capabilities.json.

The register's open rows and rows resolved in the last 30 days (incidents.for_export), each
with the Munim tables it affects (`munim_tables`), so Munim's Ask can say "Data note: ..." only
for an answer that read one of them over an overlapping window. Per-day evidence stays in d2c;
the file carries the worst day's magnitude, which is all the note states.

Written by export.py only while DATA_INCIDENT_REGISTER is on (default off = prod). Folder
delivery only for now: the bucket delivery (deliver.py) does not carry it yet, because a Munim
whose install predates it refuses an unknown path in current.json (follow-up: deliver it under
notes.json like the semantic notes).
"""
from __future__ import annotations

from datetime import datetime, timezone

import incidents

FILE = "data_incidents.json"
VERSION = 1

# d2c canonical table -> the Munim tables (and Ask semantic tables) built from it.
# fact_web_event: in brand mode Ask's session metrics keep that table name (shopify-sessions.ts).
MUNIM_TABLES: dict[str, list[str]] = {
    "orders": ["fact_order", "fact_order_line", "native_sales_hourly", "sales_line", "sales_sku_day"],
    "sessions_daily": ["fact_web_event", "native_session_funnel_daily", "native_visitors"],
    "sessions_hourly": ["fact_web_event", "native_session_funnel_hourly"],
}

FIELDS = ("id", "source", "table", "metric", "kind", "date_from", "date_to", "grain", "magnitude", "cause",
          "status", "origin", "first_seen", "last_seen", "resolved_at")


def build(tenant_id: str, *, now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    rows = []
    for r in incidents.for_export(tenant_id, now=now):
        if r.get("tenant_id") != tenant_id:
            continue
        rows.append({**{k: r.get(k) for k in FIELDS}, "munim_tables": MUNIM_TABLES.get(r["table"], [r["table"]])})
    return {"version": VERSION, "brand_id": tenant_id,
            "generated_at": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "incidents": rows}
