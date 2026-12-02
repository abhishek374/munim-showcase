"""The data incident register: per tenant, the time- and data-specific problems in its data.

A row says "this table's data for these days is not what it should be": a missing day (gap), a
day with fewer hours than it has (partial), a spike or drop on the daily total that the
history does not explain, an outage or late data. Static facts about a table ("Shopify's
funnel is wrong for GoKwik stores") are semantic-layer gotchas, not rows here.

Storage: one JSON file per tenant, `DATA_DIR/incidents/tenant=<id>.json` (tenancy.incidents_path),
written like the manifest (process lock, temp file + rename). The data service keeps every
other piece of per-tenant pull state this way (manifest.py) and has no database client; the
register is small (tens of rows) and only the data service writes it.

Row:
    id            stable for the row's life ("<table>:<kind>:<metric>:<first date_from>")
    tenant_id, source, table, metric (nullable), kind (gap|partial|spike|drop|outage|late)
    date_from, date_to (shop-local days, inclusive), grain (day|hour)
    magnitude     {observed, expected, pct, missing_units} of the worst day
    cause         nullable, words
    status        suspected | confirmed | explained | dismissed
    origin        detector | sync | human | answer (who first recorded it)
    set_by        {"status": who, "cause": who}: a "human" value is never overwritten by code
    evidence      {"days": {day: {observed, expected, ...}}, ...}
    first_seen, last_seen, resolved_at (ISO UTC)

Dedupe / merge: the natural key is (table, kind, metric) within the tenant's file. A new
finding that overlaps or touches (one day apart) a row with that key merges into it: the
range widens, `last_seen` moves, the worst magnitude is kept and the per-day evidence is
unioned. A finding that bridges two rows merges them into the older one. A resolved row it
overlaps is reopened rather than duplicated. `metric` is in the key (refinement of the
founder's (table, kind)): a bot-session spike and a human-session spike on sessions_daily are
two readings, and merging them would let the bot share's size stand for the sessions figure.

Re-check (`resolve_cleared`): after the detector re-reads a table, an open detector/sync row
of a key it checked whose days all lie in the checked range and none is still flagged gets
`resolved_at` (a gap that has since been filled). Status and cause stay as they were.
"""
from __future__ import annotations

import json
import os
import threading
from datetime import date, datetime, timedelta, timezone
from typing import Any, Iterable

from tenancy import check_tenant, incidents_path

KINDS = ("gap", "partial", "spike", "drop", "outage", "late")
STATUSES = ("suspected", "confirmed", "explained", "dismissed")
ORIGINS = ("detector", "sync", "human", "answer")
GRAINS = ("day", "hour")
# Rows code may resolve on a re-check; a human's or an answer's row stays until a person acts.
AUTO_ORIGINS = ("detector", "sync")

_lock = threading.Lock()


def _now_iso(now: datetime | None) -> str:
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _d(s: str) -> date:
    return date.fromisoformat(str(s)[:10])


def read(tenant_id: str) -> list[dict[str, Any]]:
    p = incidents_path(tenant_id)
    if not p.exists():
        return []
    doc = json.loads(p.read_text(encoding="utf-8"))
    return [r for r in doc.get("incidents", []) if r.get("tenant_id") == tenant_id]


def _write(tenant_id: str, rows: list[dict]) -> None:
    p = incidents_path(tenant_id)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    rows = sorted(rows, key=lambda r: (r["table"], r["kind"], r.get("metric") or "", r["date_from"]))
    tmp.write_text(json.dumps({"version": 1, "tenantId": tenant_id, "incidents": rows}, indent=2, sort_keys=True),
                   encoding="utf-8")
    os.replace(tmp, p)


def _update(tenant_id: str, fn):
    check_tenant(tenant_id)
    with _lock:
        rows = read(tenant_id)
        out = fn(rows)
        _write(tenant_id, rows)
        return out


def _key(r: dict) -> tuple:
    return (r["table"], r["kind"], r.get("metric"))


def _touches(r: dict, lo: date, hi: date) -> bool:
    return lo <= _d(r["date_to"]) + timedelta(days=1) and hi >= _d(r["date_from"]) - timedelta(days=1)


def severity(m: dict | None) -> tuple[float, float]:
    """Worse = a larger relative deviation, then more missing units."""
    m = m or {}
    pct = m.get("pct")
    return (abs(float(pct)) if pct is not None else 0.0, float(m.get("missing_units") or 0))


def _check(f: dict) -> None:
    if f.get("kind") not in KINDS:
        raise ValueError(f"unknown incident kind {f.get('kind')!r}")
    if f.get("grain", "day") not in GRAINS:
        raise ValueError(f"unknown grain {f.get('grain')!r}")
    if f.get("origin", "detector") not in ORIGINS:
        raise ValueError(f"unknown origin {f.get('origin')!r}")
    if f.get("status") is not None and f["status"] not in STATUSES:
        raise ValueError(f"unknown status {f.get('status')!r}")
    if _d(f["date_from"]) > _d(f["date_to"]):
        raise ValueError("date_from after date_to")


def _merge_into(row: dict, f: dict, now: str) -> None:
    row["date_from"] = min(row["date_from"], f["date_from"])
    row["date_to"] = max(row["date_to"], f["date_to"])
    row["last_seen"] = max(row.get("last_seen") or now, f.get("last_seen") or now)
    if severity(f.get("magnitude")) > severity(row.get("magnitude")):
        row["magnitude"] = f.get("magnitude")
    ev = dict(row.get("evidence") or {})
    new_ev = f.get("evidence") or {}
    days = {**(ev.get("days") or {}), **(new_ev.get("days") or {})}
    ev.update({k: v for k, v in new_ev.items() if k != "days"})
    if days:
        ev["days"] = dict(sorted(days.items()))
    row["evidence"] = ev
    row["resolved_at"] = None
    # code never overwrites what a person set; a person's finding overrides code
    set_by = row.setdefault("set_by", {"status": row.get("origin", "detector"), "cause": row.get("origin", "detector")})
    who = f.get("origin", "detector")
    for field in ("status", "cause"):
        if f.get(field) is None:
            continue
        if set_by.get(field) == "human" and who != "human":
            continue
        row[field] = f[field]
        set_by[field] = who
    if row.get("grain") == "day" and f.get("grain") == "hour":
        row["grain"] = "hour"


def _upsert(rows: list[dict], tenant_id: str, f: dict, now: str) -> dict:
    _check(f)
    lo, hi = _d(f["date_from"]), _d(f["date_to"])
    hits = [r for r in rows if _key(r) == (f["table"], f["kind"], f.get("metric")) and _touches(r, lo, hi)]
    # an open row first, the oldest of them; a resolved one is reopened only when no open row is there
    hits.sort(key=lambda r: (r.get("resolved_at") is not None, r.get("first_seen") or "", r["id"]))
    if hits:
        row = hits[0]
        for other in hits[1:]:                     # the finding bridged two rows: one row now
            _merge_into(row, {**other, "origin": other.get("origin", "detector")}, now)
            if (other.get("set_by") or {}).get("status") == "human":
                row["status"], row["set_by"]["status"] = other["status"], "human"
            if (other.get("set_by") or {}).get("cause") == "human":
                row["cause"], row["set_by"]["cause"] = other.get("cause"), "human"
            rows.remove(other)
        _merge_into(row, {**f, "last_seen": now}, now)
        return row
    origin = f.get("origin", "detector")
    row = {
        "id": f"{f['table']}:{f['kind']}:{f.get('metric') or '-'}:{f['date_from']}",
        "tenant_id": tenant_id, "source": f.get("source"), "table": f["table"], "metric": f.get("metric"),
        "kind": f["kind"], "date_from": f["date_from"], "date_to": f["date_to"], "grain": f.get("grain", "day"),
        "magnitude": f.get("magnitude"), "cause": f.get("cause"),
        "status": f.get("status") or "suspected", "origin": origin,
        "set_by": {"status": origin, "cause": origin},
        "evidence": f.get("evidence") or {}, "first_seen": now, "last_seen": now, "resolved_at": None,
    }
    rows.append(row)
    return row


def upsert(tenant_id: str, finding: dict, *, now: datetime | None = None) -> dict:
    return upsert_many(tenant_id, [finding], now=now)[0]


def upsert_many(tenant_id: str, findings: Iterable[dict], *, now: datetime | None = None) -> list[dict]:
    stamp = _now_iso(now)
    findings = list(findings)
    return _update(tenant_id, lambda rows: [dict(_upsert(rows, tenant_id, f, stamp)) for f in findings])


def resolve_cleared(tenant_id: str, checked: Iterable[tuple[str, str, str | None, str, str]], flagged: Iterable[dict],
                    *, now: datetime | None = None) -> list[str]:
    """`checked`: (table, kind, metric, from, to) the detector re-read; `flagged`: what it found.
    Open code rows of a checked key, inside its range, with no flagged day: resolved. Returns ids."""
    stamp = _now_iso(now)
    checked = list(checked)
    bad: dict[tuple, set[str]] = {}
    for f in flagged:
        days = set((f.get("evidence") or {}).get("days") or {})
        if not days:
            lo, hi = _d(f["date_from"]), _d(f["date_to"])
            days = {(lo + timedelta(days=i)).isoformat() for i in range((hi - lo).days + 1)}
        bad.setdefault((f["table"], f["kind"], f.get("metric")), set()).update(days)

    def fn(rows):
        done = []
        for r in rows:
            if r.get("resolved_at") or r.get("origin") not in AUTO_ORIGINS:
                continue
            for table, kind, metric, lo, hi in checked:
                if _key(r) != (table, kind, metric) or r["date_from"] < lo or r["date_to"] > hi:
                    continue
                days = set((r.get("evidence") or {}).get("days") or {}) or {r["date_from"], r["date_to"]}
                if not days & bad.get(_key(r), set()):
                    r["resolved_at"] = stamp
                    r["last_seen"] = stamp
                    done.append(r["id"])
                break
        return done
    return _update(tenant_id, fn)


def set_status(tenant_id: str, incident_id: str, *, status: str | None = None, cause: str | None = None,
               now: datetime | None = None) -> dict:
    """A person's verdict (and cause): kept against every later detector run."""
    if status is not None and status not in STATUSES:
        raise ValueError(f"unknown status {status!r}")

    def fn(rows):
        for r in rows:
            if r["id"] == incident_id:
                set_by = r.setdefault("set_by", {})
                if status is not None:
                    r["status"], set_by["status"] = status, "human"
                if cause is not None:
                    r["cause"], set_by["cause"] = cause, "human"
                r["last_seen"] = _now_iso(now)
                return dict(r)
        raise KeyError(incident_id)
    return _update(tenant_id, fn)


def for_export(tenant_id: str, *, now: datetime | None = None, recent_days: int = 30) -> list[dict]:
    """Open rows and rows resolved in the last `recent_days`; dismissed rows are left out."""
    cut = _now_iso((now or datetime.now(timezone.utc)) - timedelta(days=recent_days))
    return [r for r in read(tenant_id)
            if r.get("status") != "dismissed" and (not r.get("resolved_at") or r["resolved_at"] >= cut)]
