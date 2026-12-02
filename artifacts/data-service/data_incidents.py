"""The brand's data incidents: `<brand folder>/data_incidents.json`, written by d2c's exporter
beside capabilities.json (d2c services/data/models/munim/incidents_file.py).

Each incident says one d2c table's data for some days is not what it should be (a gap, a
partial day, a spike or drop the history does not explain), with the Munim tables it affects
and the worst day's figures. Ask (behind ASK_DATA_INCIDENT_NOTE) reads them through
GET /data/incidents to add a "Data note:" line to an answer whose window and tables overlap one.

Per brand: the file is read from the CURRENT request's brand folder (X-Munim-Brand), and a file
whose `brand_id` is not that brand's is ignored whole. Legacy mode (no brand folder), no file,
or a file that does not parse: no incidents, never an error. Re-read when the file changes
(size, mtime).
"""
from __future__ import annotations

import json
import re

import brand as _brand

FILE = "data_incidents.json"
KINDS = {"gap", "partial", "spike", "drop", "outage", "late"}
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_cache: dict[str, tuple[tuple[int, int], list[dict]]] = {}


def _clean(row) -> "dict | None":
    if not isinstance(row, dict) or row.get("kind") not in KINDS:
        return None
    lo, hi = row.get("date_from"), row.get("date_to")
    if not (isinstance(lo, str) and isinstance(hi, str) and _DAY.match(lo) and _DAY.match(hi) and lo <= hi):
        return None
    tables = [t for t in row.get("munim_tables") or [] if isinstance(t, str)]
    mag = row.get("magnitude") if isinstance(row.get("magnitude"), dict) else {}
    keep = ("id", "source", "table", "metric", "kind", "grain", "cause", "status", "origin", "resolved_at")
    return {**{k: row.get(k) for k in keep}, "date_from": lo, "date_to": hi, "munim_tables": tables,
            "magnitude": {k: mag.get(k) for k in ("observed", "expected", "pct", "missing_units", "unit", "day")}}


def incidents() -> list[dict]:
    """The current brand's incidents (dismissed ones dropped), or []."""
    b = _brand.current()
    if b is None:
        return []
    path = b.dir / FILE
    try:
        st = path.stat()
    except OSError:
        return []
    key, sig = str(path), (st.st_size, st.st_mtime_ns)
    hit = _cache.get(key)
    if hit and hit[0] == sig:
        return hit[1]
    rows: list[dict] = []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(doc, dict) and doc.get("brand_id") == b.brand_id:
            rows = [r for r in (_clean(x) for x in doc.get("incidents") or []) if r and r.get("status") != "dismissed"]
    except (OSError, ValueError):
        rows = []
    _cache[key] = (sig, rows)
    return rows
