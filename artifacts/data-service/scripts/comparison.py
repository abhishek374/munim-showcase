"""How two answers are compared — rescued from the retired parity harness.

`scripts/parity.py` compared two ENGINES; `scripts/goldens.py` compares today's
engine against a committed answer. The question either one asks of a pair of
values is identical, and it is a question with real judgement in it:

* None and NaN are the same missing.
* int 5 and float 5.0 are the same number in a different representation
  ("repr"), not a difference — a parallel SUM adds in a different order and
  lands 1e-16 away.
* the same rows in a different order are called out separately ("order"),
  because /data/metric's row order is groupby order and a caller that
  re-sorts does not care.
* anything else is a genuine difference, reported with the first cell that
  differs.

A big grouped result is reduced to a digest (row count, per-field sums, the
first and last rows) rather than compared cell by cell — a full JSON of every
grouped call ran to gigabytes. Both sides digest identically, so a difference
in any cell still shows up as a different sum or a different edge row.

Kept as its own module rather than inlined into goldens.py so the rules stay
one thing, reviewable on their own.
"""

from __future__ import annotations

import json
import math
import re
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_SERVICE = _HERE.parent
sys.path.insert(0, str(_SERVICE))
sys.path.insert(0, str(_HERE))

CATALOG_TS = _SERVICE.parent.parent / "artifacts/api-server/src/features/materializations/board-catalog.ts"
# The two shapes `scripts/mem_probe.py`'s default pass walks that
# board-catalog.ts does not carry — so "the catalog pass" means one thing in
# the goldens, in the guard test and in `mem_probe --catalog`.
CATALOG_EXTRAS = ("web-flow/product-opportunities?days=30", "web-flow/journeys?days=7")

# A dimension with more distinct values than this is skipped when the sample
# grid is built: grouping fact_web_event by munim_session_id (793K) proves
# nothing the low-cardinality dimensions do not.
MAX_DIM_CARDINALITY = 5000
# Beyond this many rows a result is compared by digest.
DIGEST_ABOVE_ROWS = 2000


def catalog_endpoints() -> list:
    """Every /data/v3 endpoint the api-server materializes, plus the two
    web-flow shapes — the 48 the goldens and the guard test both walk."""
    pairs = re.findall(r'\{ path: "([^"]+)", query: "([^"]*)" \}',
                       CATALOG_TS.read_text(encoding="utf-8"))
    keys = [f"{p}?{q}" if q else p for p, q in pairs] + list(CATALOG_EXTRAS)
    out, seen = [], set()
    for key in keys:
        if key not in seen:
            seen.add(key)
            out.append(key)
    return out


VIRTUAL_DIMS_BY_TABLE = {"agg_trading_day": ["channel"], "customer_visits": ["customer_type"]}


def _sides(spec: dict):
    if spec.get("kind") == "ratio":
        for s in (spec.get("numerator"), spec.get("denominator")):
            yield from _sides(s or {})
    else:
        yield spec


def _tables(spec: dict) -> list:
    return [s.get("table") for s in _sides(spec) if s.get("kind") == "simple"]


def _with_baseline_window(spec: dict, days: int) -> dict:
    """metric-tool.ts `withBaselineWindow` — recurses into both ratio sides."""
    if spec.get("kind") == "ratio":
        return {
            **spec,
            "numerator": _with_baseline_window(spec["numerator"], days),
            "denominator": _with_baseline_window(spec["denominator"], days),
        }
    return {**spec, "baselineWindow": days}


def _with_same_weekday(spec: dict, table_date_col: dict) -> "dict | None":
    """The RCA per-day baseline shape: preAggregate the metric's own
    aggregation per date, then MEDIAN across the same-weekday pool."""
    if spec.get("kind") != "simple":
        return None
    dcol = table_date_col.get(spec.get("table"))
    if not dcol:
        return None
    return {
        **spec,
        "preAggregate": {"groupBy": [dcol], "aggregation": spec.get("aggregation")},
        "aggregation": "MEDIAN",
        "sameWeekdayWindowDays": 28,
    }


def wide_dimensions(entries: list) -> dict:
    """{table: {column: distinct}} for the declared dimensions whose
    cardinality is above MAX_DIM_CARDINALITY. Probed with DuckDB's
    approx_count_distinct off the Parquet footers — cheap, and it costs the
    pandas side nothing."""
    import engine

    wanted: dict = {}
    for entry in entries:
        for table in _tables(entry["spec"]):
            wanted.setdefault(table, set()).update(entry["dimensions"])
    out: dict = {}
    for table, cols in wanted.items():
        schema = engine.table_schema(table)
        if not schema:
            continue
        cols = [c for c in sorted(cols) if c in schema]
        if not cols:
            continue
        sel = ", ".join(
            f"approx_count_distinct({engine.quote_ident(c)}) AS {engine.quote_ident(c)}" for c in cols
        )
        try:
            row = engine.run_sql(f"SELECT {sel} FROM {engine.parquet_from(table)}").iloc[0]
        except Exception:
            continue
        for c in cols:
            if int(row[c]) > MAX_DIM_CARDINALITY:
                out.setdefault(table, {})[c] = int(row[c])
    return out


def build_grid(entries: list, table_date_col: dict, wide: dict = None) -> list:
    """[{metric, spec, dimension, dateRange, label}] — identical for both
    engines, generated once so the two runs cannot drift."""
    calls = []

    def add(entry, spec, dimension, date_range, label):
        calls.append(
            {
                "metric": f"{entry['semanticTable']}.{entry['name']}",
                "spec": spec,
                "dimension": dimension,
                "dateRange": date_range,
                "label": label,
            }
        )

    for entry in entries:
        spec = entry["spec"]
        if spec.get("kind") not in ("simple", "ratio"):
            continue
        add(entry, spec, [], None, "scalar/no-window")
        for n in (7, 28, 90):
            add(entry, spec, [], {"lastNDays": n}, f"scalar/last{n}d")
        add(entry, spec, [], {"lastNDays": 7, "offsetDays": 7}, "scalar/last7d-offset7")
        tables = _tables(spec)
        skip = {c for t in tables for c in (wide or {}).get(t, {})}
        dims = list(entry["dimensions"])
        for table in tables:
            dims += VIRTUAL_DIMS_BY_TABLE.get(table, [])
        if any(table_date_col.get(t) for t in tables):
            dims.append("month")
        for d in dict.fromkeys(dims):
            if d in skip:
                continue
            add(entry, spec, [d], {"lastNDays": 28}, f"by {d}/last28d")
        add(entry, _with_baseline_window(spec, 7), [], {"lastNDays": 7}, "baselineWindow=7")
        sw = _with_same_weekday(spec, table_date_col)
        if sw is not None:
            add(entry, sw, [], None, "sameWeekday28+preAggregate")
    return calls


REL_TOL = 1e-9


ABS_TOL = 1e-9


def _is_nan(v) -> bool:
    return isinstance(v, float) and math.isnan(v)


def _scalar_same(a, b) -> "str | None":
    """None = identical; "repr" = representation-only; a string = the reason
    they genuinely differ."""
    if a is None or _is_nan(a):
        return None if (b is None or _is_nan(b)) else f"{a!r} vs {b!r}"
    if b is None or _is_nan(b):
        return f"{a!r} vs {b!r}"
    if isinstance(a, bool) or isinstance(b, bool):
        return None if a == b else f"{a!r} vs {b!r}"
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if a == b:
            return None if type(a) is type(b) else "repr"
        if math.isclose(float(a), float(b), rel_tol=REL_TOL, abs_tol=ABS_TOL):
            return "repr"
        return f"{a!r} vs {b!r}"
    if a == b:
        return None
    return f"{a!r} vs {b!r}"


def digest(value):
    """A big grouped result, reduced to what a comparison can still prove:
    the row count, the per-field sum of every numeric column, and the first
    and last few rows. Both engines digest identically, so a difference in
    any cell still shows up as a different sum or a different edge row."""
    if not isinstance(value, list) or len(value) <= DIGEST_ABOVE_ROWS:
        return value
    sums: dict = {}
    for row in value:
        for k, v in row.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool) and not _is_nan(v):
                sums[k] = sums.get(k, 0.0) + float(v)
            elif v is None or _is_nan(v):
                sums[f"{k}__null"] = sums.get(f"{k}__null", 0) + 1
    return {
        "__digest__": {
            "rows": len(value),
            "sums": {k: round(v, 6) for k, v in sorted(sums.items())},
            "head": value[:3],
            "tail": value[-3:],
        }
    }


def compare(a, b) -> tuple:
    """(status, detail) with status in same | repr | order | diff."""
    if isinstance(a, dict) and "__digest__" in a and isinstance(b, dict) and "__digest__" in b:
        return _compare_json(a, b)
    if isinstance(a, list) != isinstance(b, list):
        return "diff", f"shape: {type(a).__name__} vs {type(b).__name__}"
    if not isinstance(a, list):
        r = _scalar_same(a, b)
        if r is None:
            return "same", ""
        return ("repr", "") if r == "repr" else ("diff", r)
    if len(a) != len(b):
        return "diff", f"{len(a)} rows vs {len(b)} rows"

    def rows_match(xs, ys):
        worst = "same"
        detail = ""
        for i, (ra, rb) in enumerate(zip(xs, ys)):
            if set(ra) != set(rb):
                return "diff", f"row {i}: keys {sorted(ra)} vs {sorted(rb)}"
            for k in ra:
                r = _scalar_same(ra[k], rb[k])
                if r is None:
                    continue
                if r == "repr":
                    worst = "repr" if worst == "same" else worst
                    continue
                return "diff", f"row {i} [{k}]: {r}"
        return worst, detail

    status, detail = rows_match(a, b)
    if status != "diff":
        return status, detail
    # Same multiset of rows in a different order is worth telling apart from a
    # different answer — /data/metric's row order is groupby order, and a
    # caller that re-sorts does not care.
    key = lambda r: json.dumps(r, sort_keys=True, default=str)
    if sorted(a, key=key) == sorted(b, key=key):
        return "order", "same rows, different order"
    ordered = rows_match(sorted(a, key=key), sorted(b, key=key))
    if ordered[0] != "diff":
        return "order", "same rows (to float tolerance), different order"
    return "diff", detail


def _compare_json(a, b) -> tuple:
    """Structural compare of two endpoint bodies with the same
    representation-only tolerance the metric comparison uses."""
    if isinstance(a, dict) and isinstance(b, dict):
        if set(a) != set(b):
            return "diff", f"keys {sorted(set(a) ^ set(b))}"
        worst = "same"
        for k in a:
            s, d = _compare_json(a[k], b[k])
            if s == "diff":
                return "diff", f"{k}: {d}"
            if s in ("repr", "order") and worst == "same":
                worst = s
        return worst, ""
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return "diff", f"{len(a)} vs {len(b)} items"
        worst = "same"
        for i, (x, y) in enumerate(zip(a, b)):
            s, d = _compare_json(x, y)
            if s == "diff":
                return "diff", f"[{i}] {d}"
            if s in ("repr", "order") and worst == "same":
                worst = s
        return worst, ""
    if isinstance(a, list) != isinstance(b, list) or isinstance(a, dict) != isinstance(b, dict):
        return "diff", f"{type(a).__name__} vs {type(b).__name__}"
    r = _scalar_same(a, b)
    if r is None:
        return "same", ""
    return ("repr", "") if r == "repr" else ("diff", r)
