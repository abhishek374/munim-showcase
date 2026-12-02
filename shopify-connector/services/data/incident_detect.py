"""The incident detector: reads a tenant's dated canonical tables after a sync and records what
looks wrong in the register (incidents.py).

Per registered table (CHECKS; adding a table is one line):
- gap      a day inside the table's range with no rows (or a zero total) where the history says
           a zero is not plausible (trailing median >= `min_expected`, i.e. P(0) < 1e-4 under
           Poisson); for an hourly table, a day with no hours at all
- partial  an hourly table's past day with fewer hours than the day has (23 / 24 / 25)
- spike / drop  a daily total far from its trailing history: robust z (median / MAD, the
           ported `anomaly_stats.robust_z` of Munim's data service) >= Z_FLAG, AND a ratio to the
           median beyond SPIKE_RATIO / DROP_RATIO, with at least MIN_HISTORY prior days of the last
           BASELINE_DAYS (gap and partial days never enter a baseline)
- bot      where the table counts bot units (`bot`), a bot spike on the same test, recorded as
           a spike on metric `bot_sessions` with each day's bot share in the evidence
Consecutive flagged days become one finding; the register merges findings across runs.

Also: a sync note saying Shopify returned fewer hours than a day has (`sessions.<partition>.
incomplete`, from the fix/sessions-partial-day branch) becomes a confirmed `partial` row.

Run after a regular pull (sync.py, behind DATA_INCIDENT_REGISTER; default off = prod) and by
hand (`python -m incident_detect --tenant <id>`). It never raises into a sync.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import statistics
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import duck

import incidents
from tenancy import canonical_path, check_tenant, sql_path

FLAG_ENV = "DATA_INCIDENT_REGISTER"
Z_FLAG = 4.0
SPIKE_RATIO = 1.3
DROP_RATIO = 0.7
MIN_HISTORY = 14
BASELINE_DAYS = 28
MAD_TO_SIGMA = 1.4826


def enabled() -> bool:
    return os.environ.get(FLAG_ENV, "off").strip().lower() in ("1", "on", "true", "yes")


@dataclass(frozen=True)
class Check:
    table: str
    date_col: str
    value: str                       # SQL aggregate per day ("count(*)", "sum(sessions)")
    metric: str
    kinds: tuple[str, ...] = ("gap", "spike", "drop")
    hour_col: str | None = None      # hourly table: gap / partial by hours present
    bot: str | None = None           # SQL aggregate of bot units per day
    source: str = "shopify"
    min_expected: float = 9.0        # gap: the trailing median a zero day must beat


# One line per dated canonical table. Orders: no spike check (a sale day is business, not data).
CHECKS: list[Check] = [
    Check("orders", "order_date", "count(*)", "orders", kinds=("gap", "drop")),
    Check("sessions_daily", "day", "sum(sessions)", "sessions", bot="sum(bot_sessions)"),
    Check("sessions_hourly", "day", "sum(sessions)", "sessions", kinds=("gap", "partial"), hour_col="hour"),
]


def robust_z(x: float, history: list[float]) -> tuple[float | None, float]:
    """(z, scale) of x against history by median / MAD; MAD 0 falls back to the mean absolute
    deviation x 1.2533 (Munim anomaly_stats.robust_z). Fewer than 3 points: (None, 0)."""
    hist = [float(h) for h in history if h is not None and math.isfinite(float(h))]
    if len(hist) < 3:
        return None, 0.0
    med = statistics.median(hist)
    scale = MAD_TO_SIGMA * statistics.median([abs(h - med) for h in hist])
    if scale == 0.0:
        scale = statistics.fmean([abs(h - med) for h in hist]) * 1.2533
    if scale == 0.0:
        return (0.0 if x == med else math.copysign(float("inf"), x - med)), 0.0
    return (x - med) / scale, scale


def hours_in_day(day: date, tz: str) -> int:
    z = ZoneInfo(tz or "UTC")
    nxt = day + timedelta(days=1)
    a = datetime(day.year, day.month, day.day, tzinfo=z).astimezone(timezone.utc)
    b = datetime(nxt.year, nxt.month, nxt.day, tzinfo=z).astimezone(timezone.utc)
    return round((b - a).total_seconds() / 3600)


def _pct(obs: float, exp: float) -> float | None:
    return round((obs - exp) / exp * 100, 1) if exp else None


def _daily(con, path: Path, c: Check) -> list[tuple[date, float, int | None, float | None]]:
    """[(day, value, hours present, bot units)] for every day from the table's first to last."""
    hours = f"count(DISTINCT {c.hour_col})" if c.hour_col else "NULL"
    bot = c.bot or "NULL"
    rows = con.execute(f"""
        WITH t AS (SELECT CAST("{c.date_col}" AS DATE) AS d, {c.value} AS v, {hours} AS h, {bot} AS b
                   FROM read_parquet('{sql_path(path)}') WHERE "{c.date_col}" IS NOT NULL GROUP BY 1),
        r AS (SELECT CAST(x AS DATE) AS d FROM range((SELECT min(d) FROM t), (SELECT max(d) FROM t) + INTERVAL 1 DAY,
                                                    INTERVAL 1 DAY) AS g(x))
        SELECT r.d, COALESCE(t.v, 0), CASE WHEN t.d IS NULL THEN 0 ELSE t.h END, t.b FROM r LEFT JOIN t USING (d) ORDER BY 1
    """).fetchall()
    return [(d, float(v or 0), None if h is None else int(h), None if b is None else float(b)) for d, v, h, b in rows]


def _runs(days: list[date]) -> list[list[date]]:
    out: list[list[date]] = []
    for d in sorted(days):
        if out and d - out[-1][-1] == timedelta(days=1):
            out[-1].append(d)
        else:
            out.append([d])
    return out


def _finding(c: Check, kind: str, metric: str, ev: dict[date, dict], grain: str, unit: str) -> list[dict]:
    """One finding per run of consecutive days; magnitude = the worst day."""
    out = []
    for run in _runs(list(ev)):
        worst = max(run, key=lambda d: incidents.severity(ev[d]))
        w = ev[worst]
        out.append({
            "source": c.source, "table": c.table, "metric": metric, "kind": kind, "grain": grain,
            "date_from": run[0].isoformat(), "date_to": run[-1].isoformat(), "origin": "detector",
            "magnitude": {"observed": w["observed"], "expected": w["expected"], "pct": w["pct"],
                          "missing_units": w.get("missing_units"), "unit": unit, "day": worst.isoformat()},
            "evidence": {"days": {d.isoformat(): ev[d] for d in run}, "test": w.get("test")},
        })
    return out


def _spikes(series: list[tuple[date, float]], excluded: set[date], kinds: tuple[str, ...]) -> dict[str, dict[date, dict]]:
    out: dict[str, dict[date, dict]] = {"spike": {}, "drop": {}}
    vals = dict(series)
    for d, x in series:
        if d in excluded:
            continue
        hist = [vals[d - timedelta(days=k)] for k in range(1, BASELINE_DAYS + 1)
                if (d - timedelta(days=k)) in vals and (d - timedelta(days=k)) not in excluded]
        if len(hist) < MIN_HISTORY:
            continue
        z, _ = robust_z(x, hist)
        med = statistics.median(hist)
        if z is None or med <= 0:
            continue
        rec = {"observed": round(x), "expected": round(med), "pct": _pct(x, med),
               "missing_units": None, "test": f"robust z {z:.1f} vs {len(hist)} prior days"}
        if "spike" in kinds and z >= Z_FLAG and x >= SPIKE_RATIO * med:
            out["spike"][d] = rec
        elif "drop" in kinds and z <= -Z_FLAG and x <= DROP_RATIO * med:
            out["drop"][d] = {**rec, "missing_units": round(med - x)}
    return out


def detect_table(con, path: Path, c: Check, *, tz: str, today: date) -> tuple[list[dict], list[tuple]]:
    """(findings, checked keys) for one table. `today`: the shop's current day (never judged)."""
    if c.bot:
        cols = {r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{sql_path(path)}')").fetchall()}
        if not set(re.findall(r"[a-z_]+", c.bot)) - {"sum", "count"} <= cols:
            c = replace(c, bot=None)                 # no bot column in this table: no bot check
    rows = [r for r in _daily(con, path, c) if r[0] < today]
    if not rows:
        return [], []
    lo, hi = rows[0][0].isoformat(), rows[-1][0].isoformat()
    findings: list[dict] = []
    gap: dict[date, dict] = {}
    part: dict[date, dict] = {}
    series = [(d, v) for d, v, _, _ in rows]
    vals = dict(series)
    if c.hour_col:
        for d, v, h, _ in rows:
            full = hours_in_day(d, tz)
            if h == 0 and "gap" in c.kinds:
                gap[d] = {"observed": 0, "expected": full, "pct": -100.0, "missing_units": full, "unit": "hours"}
            elif h is not None and h < full and "partial" in c.kinds:
                part[d] = {"observed": h, "expected": full, "pct": _pct(h, full), "missing_units": full - h,
                           c.metric: round(v)}
    elif "gap" in c.kinds:
        for d, v, _, _ in rows:
            hist = [vals[d - timedelta(days=k)] for k in range(1, BASELINE_DAYS + 1) if (d - timedelta(days=k)) in vals]
            hist = [h for h in hist if h > 0]
            if v == 0 and len(hist) >= 3 and statistics.median(hist) >= c.min_expected:
                med = statistics.median(hist)
                gap[d] = {"observed": 0, "expected": round(med), "pct": -100.0, "missing_units": round(med),
                          "test": f"zero against a median of {med:.0f} ({len(hist)} prior days)"}
    findings += _finding(c, "gap", c.metric, gap, "hour" if c.hour_col else "day", "hours" if c.hour_col else c.metric)
    findings += _finding(c, "partial", c.metric, part, "hour", "hours")
    checked = [(c.table, k, c.metric, lo, hi) for k in c.kinds if k in ("gap", "partial", "spike", "drop")]
    flags = _spikes(series, set(gap) | set(part), c.kinds)
    for kind in ("spike", "drop"):
        findings += _finding(c, kind, c.metric, flags[kind], "day", c.metric)
    if c.bot:
        bots = [(d, b) for d, _, _, b in rows if b is not None]
        bflags = _spikes(bots, set(gap) | set(part), ("spike",))["spike"]
        for d, rec in bflags.items():
            total = vals.get(d, 0) + rec["observed"]
            rec["bot_share_pct"] = round(rec["observed"] / total * 100, 1) if total else None
            rec["human_sessions"] = round(vals.get(d, 0))
        findings += _finding(c, "spike", "bot_sessions", bflags, "day", "bot_sessions")
        checked.append((c.table, "spike", "bot_sessions", lo, hi))
    return findings, checked


_INCOMPLETE = re.compile(r"^sessions\.[a-z_]+\.incomplete$")
_DAY_HOURS = re.compile(r"(\d{4}-\d{2}-\d{2}) \((\d+) of (\d+) hours\)")


def from_notes(notes: dict[str, str] | None) -> list[dict]:
    """A sync note that Shopify returned fewer hours than a day has -> a confirmed partial row."""
    out = []
    for key, text in (notes or {}).items():
        if not _INCOMPLETE.match(key or ""):
            continue
        for day, got, full in _DAY_HOURS.findall(str(text)):
            got, full = int(got), int(full)
            out.append({
                "source": "shopify", "table": "sessions_hourly", "metric": "sessions", "kind": "partial",
                "grain": "hour", "date_from": day, "date_to": day, "origin": "sync", "status": "confirmed",
                "magnitude": {"observed": got, "expected": full, "pct": _pct(got, full), "missing_units": full - got,
                              "unit": "hours", "day": day},
                "evidence": {"days": {day: {"observed": got, "expected": full, "missing_units": full - got}},
                             "note": {key: text}},
            })
    return out


def run(tenant_id: str, *, tables: list[str] | None = None, tz: str = "UTC", now: datetime | None = None,
        notes: dict[str, str] | None = None) -> dict:
    """Detect over the tenant's registered tables (all, or `tables`), record and re-check."""
    check_tenant(tenant_id)
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(ZoneInfo(tz or "UTC")).date()
    findings: list[dict] = from_notes(notes)
    checked: list[tuple] = []
    con = duck.connect()
    try:
        for c in CHECKS:
            if tables is not None and c.table not in tables:
                continue
            path = canonical_path(tenant_id, c.table)
            if not path.exists():
                continue
            f, k = detect_table(con, path, c, tz=tz, today=today)
            findings += f
            checked += k
    finally:
        con.close()
    rows = incidents.upsert_many(tenant_id, findings, now=now) if findings else []
    resolved = incidents.resolve_cleared(tenant_id, checked, findings, now=now) if checked else []
    return {"findings": len(findings), "rows": [r["id"] for r in rows], "resolved": resolved}


def after_sync(tenant_id: str, *, tables: list[str], tz: str, notes: dict | None, now: datetime | None = None) -> dict | None:
    """sync.py's hook: off unless DATA_INCIDENT_REGISTER is on; never raises into the sync."""
    if not enabled():
        return None
    try:
        return run(tenant_id, tables=tables, tz=tz, now=now, notes=notes)
    except Exception as e:                       # the register must never fail a pull
        return {"error": type(e).__name__}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--tz", default="UTC")
    args = ap.parse_args(argv)
    print(json.dumps(run(args.tenant, tz=args.tz), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
